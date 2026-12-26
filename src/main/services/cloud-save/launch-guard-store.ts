import type { GameShop } from "@types";
import { db } from "@main/level";

import {
  clearCloudSaveLaunchGuard,
  consumeCloudSaveLaunchGuard,
  setCloudSaveLaunchGuard,
  type CloudSaveLaunchGuard,
} from "./launch-guard";

/**
 * LevelDB-backed mirror of the in-memory launch guard map.
 *
 * The in-memory guard lives in `launch-guard.ts` and dies with the process —
 * which meant that any launcher restart while the game was still running
 * (most commonly: accepting an OTA "restart and install") lost the guard and
 * the post-exit upload was refused with `missing_launch_guard`.
 *
 * This store persists the same record so a restarted launcher can still
 * authorize the post-exit upload. It is deliberately best-effort: a failed
 * LevelDB read/write must never break launching a game, it only means we fall
 * back to the old behaviour (upload skipped).
 *
 * TTL: a guard older than 24h is considered stale (the session that created
 * it is long gone) and is discarded instead of consumed.
 */

const GUARD_SUBLEVEL = "cloudSaveLaunchGuards";
const GUARD_TTL_MS = 24 * 60 * 60 * 1000;

const guardKey = (objectId: string, shop: GameShop) =>
  JSON.stringify([shop, objectId]);

const guardsSublevel = () =>
  db.sublevel<string, CloudSaveLaunchGuard>(GUARD_SUBLEVEL, {
    valueEncoding: "json",
  });

export const persistCloudSaveLaunchGuard = async (
  objectId: string,
  shop: GameShop,
  guard: CloudSaveLaunchGuard
): Promise<void> => {
  try {
    await guardsSublevel().put(guardKey(objectId, shop), guard);
  } catch {
    // Best-effort: the in-memory guard still works for this session.
  }
};

export const readPersistedCloudSaveLaunchGuard = async (
  objectId: string,
  shop: GameShop
): Promise<CloudSaveLaunchGuard | null> => {
  try {
    const guard = await guardsSublevel().get(guardKey(objectId, shop));
    if (!guard) return null;

    const createdAtMs = Date.parse(guard.createdAt);
    if (
      !Number.isFinite(createdAtMs) ||
      Date.now() - createdAtMs > GUARD_TTL_MS
    ) {
      await deletePersistedCloudSaveLaunchGuard(objectId, shop);
      return null;
    }

    return guard;
  } catch {
    return null;
  }
};

export const deletePersistedCloudSaveLaunchGuard = async (
  objectId: string,
  shop: GameShop
): Promise<void> => {
  try {
    await guardsSublevel().del(guardKey(objectId, shop));
  } catch {
    // Best-effort.
  }
};

/**
 * Sets the guard in memory AND in LevelDB — use everywhere a guard is
 * created, so a launcher restart (OTA "restart and install") keeps the
 * post-exit upload authorized.
 */
export const setCloudSaveLaunchGuardPersisted = async (
  objectId: string,
  shop: GameShop,
  guard: CloudSaveLaunchGuard
): Promise<void> => {
  setCloudSaveLaunchGuard(objectId, shop, guard);
  await persistCloudSaveLaunchGuard(objectId, shop, guard);
};

/** Clears both stores — use wherever a launch is aborted or restarted. */
export const clearCloudSaveLaunchGuardPersisted = async (
  objectId: string,
  shop: GameShop
): Promise<void> => {
  clearCloudSaveLaunchGuard(objectId, shop);
  await deletePersistedCloudSaveLaunchGuard(objectId, shop);
};

/**
 * Consumes the guard for the post-exit upload: the in-memory map first,
 * falling back to the persisted record when the launcher restarted while
 * the game was still running (OTA install quitAndInstall).
 */
export const consumeCloudSaveLaunchGuardWithFallback = async (
  objectId: string,
  shop: GameShop
): Promise<CloudSaveLaunchGuard | null> => {
  const inMemoryGuard = consumeCloudSaveLaunchGuard(objectId, shop);
  if (inMemoryGuard) return inMemoryGuard;

  const persistedGuard = await readPersistedCloudSaveLaunchGuard(
    objectId,
    shop
  );
  if (persistedGuard) {
    await deletePersistedCloudSaveLaunchGuard(objectId, shop);
  }
  return persistedGuard;
};
