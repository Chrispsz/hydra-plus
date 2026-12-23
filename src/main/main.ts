import { downloadsSublevel } from "./level/sublevels/downloads";
import { orderBy } from "lodash-es";
import { Downloader } from "@shared";
import { levelKeys, db } from "./level";
import { refreshGlobalTrackersUrlCache } from "@main/helpers";
import { type Download, type UserPreferences } from "../types";
import path from "node:path";
import fs from "node:fs";
import {
  SystemPath,
  CommonRedistManager,
  DownloadManager,
  HydraApi,
  syncProfileLibraryFromApi,
  startMainLoop,
  Ludusavi,
  Lock,
  DownloadSourcesChecker,
  DownloadOrchestrator,
  Wine,
  WindowManager,
  logger,
  migrateCloudSaveAutomaticSyncDefaults,
} from "@main/services";
import { migrateDownloadSources } from "./helpers/migrate-download-sources";
import { getDirSize } from "./services/download/helpers";
import { watchSteamLibraries } from "./services/steam-integration/steam-install-watcher";
import { seedDefaultDownloadSources } from "./helpers/seed-default-download-sources";
import { defaultDownloadsPath } from "@main/constants";

const hasMissingSeedFiles = async (download: Download): Promise<boolean> => {
  if (!download.folderName) return false;

  const downloadTargetPath = path.join(
    download.downloadPath,
    download.folderName
  );

  if (!fs.existsSync(downloadTargetPath)) {
    return true;
  }

  const expectedSize = download.selectedFilesSize ?? download.fileSize ?? 0;

  if (expectedSize <= 0) {
    return false;
  }

  const currentSize = await getDirSize(downloadTargetPath);
  return currentSize < expectedSize;
};

/**
 * Verify every seed candidate on disk (a full directory walk per seed)
 * and resume the intact ones. This is pure disk I/O with no bearing on
 * the first paint, so it runs after the launcher window is up — boot no
 * longer waits on it.
 */
const resumeSeedingAfterStartup = async () => {
  const normalizedDownloads = await downloadsSublevel
    .values()
    .all()
    .then((games) => orderBy(games, "timestamp", "desc"));

  const downloadsToSeed: Download[] = [];

  for (const game of normalizedDownloads) {
    if (
      !game.shouldSeed ||
      game.downloader !== Downloader.Torrent ||
      game.progress !== 1 ||
      game.status !== "seeding" ||
      game.uri === null
    ) {
      continue;
    }

    if (!(await hasMissingSeedFiles(game))) {
      downloadsToSeed.push(game);
      continue;
    }

    const gameKey = levelKeys.game(game.shop, game.objectId);
    const expectedSize = game.selectedFilesSize ?? game.fileSize ?? 0;
    let progress = game.progress;

    if (game.folderName) {
      const downloadTargetPath = path.join(game.downloadPath, game.folderName);
      const currentSize = fs.existsSync(downloadTargetPath)
        ? await getDirSize(downloadTargetPath)
        : 0;
      progress =
        expectedSize > 0
          ? Math.min(currentSize / expectedSize, 1)
          : game.progress;
    }

    await downloadsSublevel.put(gameKey, {
      ...game,
      status: "paused",
      shouldSeed: false,
      queued: false,
      pinnedToHero: false,
      progress,
    });

    logger.warn(
      `[Startup] Seed files missing for ${gameKey}; seeding was disabled`
    );
  }

  for (const seedDownload of downloadsToSeed) {
    await DownloadManager.resumeSeeding(seedDownload).catch((error) => {
      logger.error("[DownloadManager] Failed to resume seeding", error);
    });
  }

  await DownloadManager.applyDownloadSpeedLimit();
};

export const loadState = async () => {
  await Lock.acquireLock();
  await migrateCloudSaveAutomaticSyncDefaults();

  const userPreferences = await db.get<string, UserPreferences | null>(
    levelKeys.userPreferences,
    {
      valueEncoding: "json",
    }
  );

  // One-shot migration: pre-v4.2.0 installs persisted the old opt-in
  // default (enableAutoInstall=false) and never saw the AppImage in-place
  // updater — their update banner always degraded to the releases page.
  // Flip them once to the opt-out default; an explicit uncheck afterwards
  // is respected forever.
  if (
    userPreferences?.enableAutoInstall === false &&
    userPreferences.autoInstallDefaultMigrated !== true
  ) {
    await db.put<string, UserPreferences>(
      levelKeys.userPreferences,
      {
        ...userPreferences,
        enableAutoInstall: true,
        autoInstallDefaultMigrated: true,
      },
      { valueEncoding: "json" }
    );

    logger.log(
      "[Startup] Migrated legacy auto-install preference to the enabled default"
    );
  }

  // One-shot close-behavior migration. The v4.13.x key meant "quit on
  // close" (default false = stay alive in the tray). v4.14.0 inverts the
  // semantics: keepRunningInBackground (default false = close exits the
  // launcher). Explicit choices are preserved; installs that never
  // touched the old toggle get the new default — close = exit.
  if (
    userPreferences?.closeBehaviorMigrated !== true &&
    typeof userPreferences?.preferQuitInsteadOfHiding === "boolean"
  ) {
    await db.put<string, UserPreferences>(
      levelKeys.userPreferences,
      {
        ...userPreferences,
        keepRunningInBackground: !userPreferences.preferQuitInsteadOfHiding,
        preferQuitInsteadOfHiding: undefined,
        closeBehaviorMigrated: true,
      },
      { valueEncoding: "json" }
    );

    logger.log("[Startup] Migrated legacy close-behavior preference", {
      keepRunningInBackground: !userPreferences.preferQuitInsteadOfHiding,
    });
  }

  Wine.syncUserPreferences(userPreferences);

  // Ensure the default games library directory exists so fresh installs
  // have a clean, dedicated place to install games (~/Games/Hydra).
  if (!userPreferences?.downloadsPath) {
    await fs.promises
      .mkdir(defaultDownloadsPath, { recursive: true })
      .catch(() => undefined);
  }

  await import("./events");

  // Gofile's guest token is now warmed lazily on the first gofile download
  // (authorize() is self-sufficient) instead of spending a network round
  // trip on every boot.

  if (
    userPreferences?.appendGlobalTrackersUrl &&
    userPreferences?.globalTrackersUrl
  ) {
    refreshGlobalTrackersUrlCache().catch((err) =>
      logger.warn("Failed to refresh global tracker URL cache on startup", err)
    );
  }

  void watchSteamLibraries();

  await HydraApi.setupApi();

  void migrateDownloadSources();

  // First-run: curated download sources so search works out of the box.
  void seedDefaultDownloadSources();

  // Signed-in users get their game catalogue synced over on boot. The
  // per-account download-sources sync was removed: the endpoint answers
  // 403 feature/feature-not-enabled for every account on every boot and
  // sources are managed locally (plus the explicit settings sync button).
  void syncProfileLibraryFromApi();

  // Check for new download options on startup (if enabled)
  void DownloadSourcesChecker.checkForChanges();
};

/**
 * Heavy, UI-independent download machinery. Runs right after the window is
 * shown so first paint never waits on the torrent engine, download
 * bootstrap or an interrupted-download resume (which can scan files).
 */
export const startDownloadEngine = async () => {
  const downloadToResume =
    await DownloadOrchestrator.bootstrapDownloadsOnStartup();

  // Initialize the torrent engine with no seeds: the seeding set is
  // resolved after the window is up (see resumeSeedingAfterStartup), so
  // scanning every seed folder never delays the first paint.
  await DownloadManager.initializeTorrentService([]);

  if (downloadToResume) {
    const resume =
      downloadToResume.downloader === Downloader.Torrent
        ? DownloadOrchestrator.resumeTorrentOnStartup(downloadToResume)
        : DownloadManager.startDownload(downloadToResume);
    await resume.catch(async (err) => {
      logger.error("Failed to auto-resume download:", err);
    });
  }

  WindowManager.sendDownloadsUpdated();

  startMainLoop();

  // Disk-heavy, UI-independent startup work runs after the launcher has
  // painted. Ludusavi copies its config + binary to the user data folder
  // here too — pure file copies with no bearing on the first paint (the
  // periodic cloud-save loop only fires a minute from now).
  void (async () => {
    Ludusavi.copyConfigFileToUserData();
    Ludusavi.copyBinaryToUserData();
    await resumeSeedingAfterStartup();
  })();

  if (process.platform === "win32") {
    // Fire-and-forget, but never let a network hiccup become an unhandled
    // rejection on every startup.
    CommonRedistManager.downloadCommonRedist().catch((error) =>
      logger.warn("Common redist download failed", error)
    );
  }

  SystemPath.checkIfPathsAreAvailable();
};
