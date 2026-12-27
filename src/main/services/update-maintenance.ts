import { app, session } from "electron";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { logsPath } from "@main/constants";
import { db, levelKeys } from "@main/level";
import { removeOutdatedAppImages } from "@main/helpers/linux-desktop-integration";
import { logger } from "./logger";
import { cleanupPortableUpdateCache } from "./portable-updater";

const LOG_RETENTION_MS = 14 * 24 * 60 * 60 * 1000;

/**
 * Regenerable Electron cache directories inside userData. Removing them is
 * always safe — Electron recreates them on demand — and keeps the install
 * lean the way a clean install would, without touching any user data.
 */
const REGENERABLE_CACHE_DIRS = [
  "Code Cache",
  "GPUCache",
  "DawnGraphiteCache",
  "DawnWebGPUCache",
  "DawnCache",
  "ShaderCache",
];

/** The GPU-related subset, purgeable on demand at runtime. */
const GPU_CACHE_DIRS = [
  "GPUCache",
  "DawnGraphiteCache",
  "DawnWebGPUCache",
  "DawnCache",
  "ShaderCache",
];

/**
 * Purges the regenerable GPU/shader caches. A corrupted cache is the
 * classic cause of a GPU process that dies in a fast crash loop, so this
 * is the self-heal for the crash-storm guard in index.ts.
 */
export const purgeGpuCaches = async (): Promise<number> => {
  const userData = app.getPath("userData");
  let freedBytes = 0;

  for (const dir of GPU_CACHE_DIRS) {
    freedBytes +=
      (await deleteDirectoryWithSize(path.join(userData, dir)).catch(
        () => 0
      )) || 0;
  }

  logger.warn(
    `GPU caches purged (${(freedBytes / 1024 / 1024).toFixed(2)} MB freed)`
  );
  return freedBytes;
};

const isLevelNotFound = (error: unknown): boolean =>
  error instanceof Error &&
  (error as NodeJS.ErrnoException).code === "LEVEL_NOT_FOUND";

const directorySize = async (dir: string): Promise<number> => {
  let total = 0;

  const walk = async (current: string): Promise<void> => {
    const entries = await fs.promises
      .readdir(current, { withFileTypes: true })
      .catch(() => []);

    for (const entry of entries) {
      const entryPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        await walk(entryPath);
        continue;
      }

      const stat = await fs.promises.stat(entryPath).catch(() => undefined);
      total += stat?.size ?? 0;
    }
  };

  await walk(dir);
  return total;
};

const deleteDirectoryWithSize = async (dir: string): Promise<number> => {
  const exists = await fs.promises
    .stat(dir)
    .then(() => true)
    .catch(() => false);

  if (!exists) return 0;

  const size = await directorySize(dir);
  await fs.promises.rm(dir, { recursive: true, force: true });
  return size;
};

/**
 * Purges the electron-updater staging cache on Linux
 * (~/.cache/hydra-plus-updater). It only holds staged differential downloads
 * of PREVIOUS versions — after a successful install they are pure garbage,
 * and a stale cache is exactly what makes the next differential update
 * corrupt or oversized. electron-updater re-creates the directory on demand.
 */
const purgeLinuxUpdaterCache = async (): Promise<number> => {
  if (process.platform !== "linux") return 0;

  const cacheBase =
    process.env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache");
  return deleteDirectoryWithSize(
    path.join(cacheBase, "hydra-plus-updater")
  ).catch(() => 0);
};

const pruneOldLogs = async (): Promise<number> => {
  let freedBytes = 0;

  const entries = await fs.promises
    .readdir(logsPath)
    .catch(() => [] as string[]);

  const cutoff = Date.now() - LOG_RETENTION_MS;

  for (const entry of entries) {
    const entryPath = path.join(logsPath, entry);
    const stat = await fs.promises.stat(entryPath).catch(() => undefined);

    if (!stat || stat.isDirectory()) continue;
    if (stat.mtimeMs >= cutoff) continue;

    freedBytes += stat.size;
    await fs.promises.rm(entryPath, { force: true }).catch(() => undefined);
  }

  return freedBytes;
};

/**
 * Runs once per new app version: purges every regenerable cache (HTTP cache,
 * GPU/Code caches, staged-update leftovers, stale logs) and compacts the
 * on-disk database. Each update therefore starts from a clean runtime —
 * "almost like a clean install" — while library, preferences, saves and all
 * other user data stay untouched.
 */
export const runPostUpdateMaintenance = async (): Promise<void> => {
  const currentVersion = app.getVersion();

  // "No record" means a true fresh install; a failed read (database not
  // open, transient LevelDB lock) must NOT be classified as one — that
  // would purge caches and compact the database of a live instance on a
  // mere startup hiccup, as the diagnostics dossier showed.
  let previousVersion: string | null;
  try {
    previousVersion = await db.get<string, string>(levelKeys.lastVersionSeen, {
      valueEncoding: "utf8",
    });
  } catch (error) {
    if (isLevelNotFound(error)) {
      previousVersion = null;
    } else {
      logger.warn(
        "Post-update maintenance skipped: could not read the previous version",
        error
      );
      return;
    }
  }

  if (previousVersion === currentVersion) return;

  logger.info(
    `Post-update maintenance: ${previousVersion ?? "fresh install"} -> ${currentVersion}`
  );

  let freedBytes = 0;

  try {
    await session.defaultSession.clearCache();
  } catch (error) {
    logger.warn("Failed to clear HTTP cache", error);
  }

  const userData = app.getPath("userData");
  for (const dir of REGENERABLE_CACHE_DIRS) {
    freedBytes += await deleteDirectoryWithSize(path.join(userData, dir)).catch(
      () => 0
    );
  }

  await cleanupPortableUpdateCache();
  freedBytes += await pruneOldLogs().catch(() => 0);
  freedBytes += await purgeLinuxUpdaterCache();

  // Leftover versioned AppImages next to the running one (manual browser
  // downloads from the pre-in-app-updater era) are pure garbage after the
  // update; the file currently in use is never touched.
  freedBytes += await removeOutdatedAppImages(logger).catch(() => 0);

  // The local notifications feature was removed; older installs may still
  // carry its sublevel. Best-effort one-time-per-version wipe.
  try {
    await db.sublevel("localNotifications", { valueEncoding: "json" }).clear();
  } catch (error) {
    logger.warn("Failed to clear local notifications data", error);
  }

  // The download-source health probe system was removed in 4.15.0 (it
  // measured catalog feed hosts, not the real downloads, and structurally
  // never answered for torrents). Older installs still carry its sublevel
  // with stale ranged-GET probe scores; best-effort one-time-per-version
  // wipe so the picker's history is the only source of truth.
  try {
    await db
      .sublevel("downloadSourceHealth", { valueEncoding: "json" })
      .clear();
  } catch (error) {
    logger.warn("Failed to clear download-source health probes", error);
  }

  try {
    await db.compactRange("\u0000", "\uffff");
  } catch (error) {
    logger.warn("Failed to compact database", error);
  }

  await db.put<string, string>(levelKeys.lastVersionSeen, currentVersion, {
    valueEncoding: "utf8",
  });

  logger.info(
    `Post-update maintenance done (${(freedBytes / 1024 / 1024).toFixed(2)} MB of caches freed)`
  );
};
