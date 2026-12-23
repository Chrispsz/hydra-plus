import { downloadSourcesSublevel } from "@main/level";
import { HydraApi } from "@main/services/hydra-api";
import { logger } from "@main/services/logger";
import { DownloadSource } from "@types";

// The migration is fired on boot and awaited by the download sources
// check, so share a single run between both callers instead of posting
// the same sources twice concurrently.
let migrationInFlight: Promise<void> | null = null;

const migrateDownloadSourcesOnce = async () => {
  const downloadSources = downloadSourcesSublevel.iterator();

  for await (const [key, value] of downloadSources) {
    if (!value.isRemote) {
      try {
        const downloadSource = await HydraApi.post<DownloadSource>(
          "/download-sources",
          { url: value.url }
        );

        await downloadSourcesSublevel.put(downloadSource.id, {
          ...downloadSource,
          isRemote: true,
          createdAt: new Date().toISOString(),
        });

        await downloadSourcesSublevel.del(key);
      } catch (error) {
        // One rejected url must not abort the remaining sources. The
        // logger's redaction hook already replaces axios errors (whose
        // config carries the bearer token) with a secret-free summary.
        logger.error(`Failed to migrate download source ${key}:`, error);
      }
    }
  }
};

export const migrateDownloadSources = async () => {
  if (migrationInFlight) return migrationInFlight;

  migrationInFlight = migrateDownloadSourcesOnce().finally(() => {
    migrationInFlight = null;
  });

  return migrationInFlight;
};
