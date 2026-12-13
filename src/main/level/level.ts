import { levelDatabasePath } from "@main/constants";
import { logger } from "@main/services/logger";
import { ClassicLevel } from "classic-level";

export const db = new ClassicLevel(levelDatabasePath, {
  valueEncoding: "json",
});

const OPEN_ATTEMPTS = 3;
const RETRY_DELAY_MS = 1_000;

/**
 * Makes the LevelDB provably open before callers touch it.
 *
 * classic-level opens lazily in the constructor and silently defers every
 * operation while that open is in flight. When the open fails — most
 * commonly LevelDB LOCK contention with a previous instance that is still
 * shutting down — every deferred operation then fails with a bare
 * "Database is not open" (app state, maintenance, notifications clear,
 * compaction, cloud sync all at once), which is what the diagnostics
 * dossier showed as repeated startup errors.
 *
 * Awaiting open() here makes the failure explicit at a single point, and
 * the retries absorb a transient lock while the previous process exits.
 * A previously failed open leaves the status as "closed", and open() can
 * simply be called again.
 */
export const ensureDatabaseOpen = async (): Promise<void> => {
  for (let attempt = 1; attempt <= OPEN_ATTEMPTS; attempt++) {
    try {
      // No-op when already open; awaits the in-flight lazy open otherwise.
      await db.open();
      return;
    } catch (error) {
      if (attempt === OPEN_ATTEMPTS) {
        logger.error(
          `Database failed to open after ${OPEN_ATTEMPTS} attempts`,
          error
        );
        throw error;
      }

      logger.warn(
        `Database failed to open (attempt ${attempt}/${OPEN_ATTEMPTS}) — retrying in ${RETRY_DELAY_MS} ms`,
        error
      );
      await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS));
    }
  }
};
