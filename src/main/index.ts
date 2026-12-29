// Node 24 (Electron 41) removed `util.isObject`/`isFunction`, which bundled
// dependencies like sudo-prompt still call. Importing the shim at the very
// top of the main entry patches them for EVERY consumer, not just the
// module that historically broke (closeGame).
import "@main/helpers/node-util-compat";

import {
  app,
  BrowserWindow,
  crashReporter,
  net,
  powerMonitor,
  protocol,
} from "electron";
import updater from "electron-updater";
import i18n from "i18next";
import path from "node:path";
import url from "node:url";
import { electronApp, optimizer } from "@electron-toolkit/utils";
import {
  logger,
  clearGamesPlaytime,
  WindowManager,
  HydraApi,
  Lock,
  SevenZip,
  PowerSaveBlockerManager,
  DownloadManager,
  DownloadOrchestrator,
  cleanupPortableUpdateCache,
  runPostUpdateMaintenance,
  purgeGpuCaches,
} from "@main/services";
import resources from "@locales";
import { TorrentService } from "./services/torrent-service";
import { db, gamesSublevel, levelKeys } from "./level";
import { ensureDatabaseOpen } from "./level/level";
import { GameShop, UserPreferences } from "@types";
import { launchGame } from "./helpers";
import { refreshPortableShortcutLauncher } from "./helpers/shortcut-launch";
import { cleanupStaleAppImageMounts } from "./helpers/cleanup-stale-appimage-mounts";
import { syncLinuxDesktopEntry } from "./helpers/linux-desktop-integration";
import { loadState, startDownloadEngine } from "./main";
import { NativeAddon } from "./services/native-addon";

crashReporter.start({
  uploadToServer: false,
});

const { autoUpdater } = updater;

// Empty-string CI variables (unset GitHub vars expand to "") must not
// override the defaults — ?? alone lets them through and breaks the feed.
const updateFeedOwner = import.meta.env.MAIN_VITE_UPDATE_OWNER || "Chrispsz";
const updateFeedRepo = import.meta.env.MAIN_VITE_UPDATE_REPO || "hydra-plus";

autoUpdater.setFeedURL({
  provider: "github",
  owner: updateFeedOwner,
  repo: updateFeedRepo,
});

autoUpdater.logger = logger;

const gotTheLock = app.requestSingleInstanceLock();
if (!gotTheLock) app.quit();

if (process.platform !== "linux") {
  app.commandLine.appendSwitch("--no-sandbox");
} else {
  app.commandLine.appendSwitch("ozone-platform-hint", "auto");
}

i18n.init({
  resources,
  lng: "pt-BR",
  fallbackLng: "en",
  interpolation: {
    escapeValue: false,
  },
});

const PROTOCOL = "hydralauncher";

// Register the custom schemes as privileged so the renderer can fetch them
// (supportFetchAPI) and use the results on a canvas without tainting it
// (corsEnabled). Must run before the app is ready.
protocol.registerSchemesAsPrivileged([
  {
    scheme: "local",
    privileges: { supportFetchAPI: true, corsEnabled: true, stream: true },
  },
  {
    scheme: "gradient",
    privileges: { supportFetchAPI: true, corsEnabled: true },
  },
]);

if (process.defaultApp) {
  if (process.argv.length >= 2) {
    app.setAsDefaultProtocolClient(PROTOCOL, process.execPath, [
      path.resolve(process.argv[1]),
    ]);
  }
} else {
  app.setAsDefaultProtocolClient(PROTOCOL);
}

const initializeApp = async () => {
  // First line of every session. The diagnostics dossier concatenates log
  // files across versions; without this banner, an error logged by a
  // version that already fixed the problem keeps looking current in every
  // future dump ("old problems never resolved").
  logger.log(
    `[Startup] Hydra Plus ${app.getVersion()} booting (Electron ${process.versions.electron}, ${process.platform} ${process.arch})`
  );

  // Make the LevelDB provably open before maintenance, loadState or any
  // early DB consumer runs. classic-level defers operations during its lazy
  // open and surfaces open failures as bare "Database is not open" errors
  // on every caller; the retries absorb LevelDB LOCK contention with a
  // previous instance that is still exiting.
  try {
    await ensureDatabaseOpen();
  } catch {
    // Keep booting: the failure was already logged with full details and a
    // launcher without persisted state is more useful than no launcher.
  }

  refreshPortableShortcutLauncher();
  electronApp.setAppUserModelId("gg.hydraplus.launcher");

  // Smart OTA: remove staged update leftovers from previous sessions.
  void cleanupPortableUpdateCache();

  // Previous instances that never fully exited keep their AppImage mounts
  // alive in /tmp; release the ones no live process refers to anymore.
  void cleanupStaleAppImageMounts().catch((error) => {
    logger.error("Failed to clean stale AppImage mounts", error);
  });

  // electron-updater renames the AppImage on every update and unlinks the
  // previous file; desktop entries created by AppImageLauncher keep
  // pointing at the dead path, so heal them on every boot.
  void syncLinuxDesktopEntry(logger).catch((error) => {
    logger.error("Failed to sync the Linux desktop entry", error);
  });

  // After every new version: purge regenerable caches + compact the database
  // (clean-install freshness, user data untouched). No-op on normal boots.
  void runPostUpdateMaintenance();

  logger.info("Crash dumps directory", app.getPath("crashDumps"));

  protocol.handle("local", (request) => {
    const filePath = request.url.slice("local:".length);
    return net.fetch(url.pathToFileURL(decodeURI(filePath)).toString());
  });

  protocol.handle("gradient", (request) => {
    const gradientCss = decodeURIComponent(
      request.url.slice("gradient:".length)
    );

    // Parse gradient CSS safely without regex to prevent ReDoS
    let direction = "45deg";
    let color1 = "#4a90e2";
    let color2 = "#7b68ee";

    // Simple string parsing approach - more secure than regex
    if (
      gradientCss.startsWith("linear-gradient(") &&
      gradientCss.endsWith(")")
    ) {
      const content = gradientCss.slice(16, -1); // Remove "linear-gradient(" and ")"
      const parts = content.split(",").map((part) => part.trim());

      if (parts.length >= 3) {
        direction = parts[0];
        color1 = parts[1];
        color2 = parts[2];
      }
    }

    let x1 = "0%",
      y1 = "0%",
      x2 = "100%",
      y2 = "100%";

    if (direction === "to right") {
      y2 = "0%";
    } else if (direction === "to bottom") {
      x2 = "0%";
    } else if (direction === "45deg") {
      y1 = "100%";
      y2 = "0%";
    } else if (direction === "225deg") {
      x1 = "100%";
      x2 = "0%";
    } else if (direction === "315deg") {
      x1 = "100%";
      y1 = "100%";
      x2 = "0%";
      y2 = "0%";
    }
    // Note: "135deg" case removed as it uses all default values

    const svgContent = `
      <svg xmlns="http://www.w3.org/2000/svg" width="400" height="300" viewBox="0 0 400 300">
        <defs>
          <linearGradient id="grad" x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}">
            <stop offset="0%" style="stop-color:${color1};stop-opacity:1" />
            <stop offset="100%" style="stop-color:${color2};stop-opacity:1" />
          </linearGradient>
        </defs>
        <rect width="100%" height="100%" fill="url(#grad)" />
      </svg>
    `;

    return new Response(svgContent, {
      headers: { "Content-Type": "image/svg+xml" },
    });
  });

  try {
    await loadState();
  } catch (error) {
    logger.error("Failed to load app state during startup", error);
  }

  // Suspend can outlive the 60s stall watchdog; resume downloads right away
  powerMonitor.on("resume", () => {
    DownloadOrchestrator.onNetworkStatusChanged({
      online: true,
      switched: true,
    });
  });

  // Only pt-BR and English ship with the app; anything else stored by an
  // older version falls back to Portuguese (the default language).
  const storedLanguage = await db
    .get<string, string>(levelKeys.language, {
      valueEncoding: "utf8",
    })
    .catch(() => null);

  const language =
    storedLanguage === "en" || storedLanguage === "pt-BR"
      ? storedLanguage
      : "pt-BR";

  if (language) i18n.changeLanguage(language);

  // Check if starting from a "run" deep link - don't show main window in that case
  const deepLinkArg = process.argv.find((arg) =>
    arg.startsWith("hydralauncher://")
  );
  const isRunDeepLink = deepLinkArg?.startsWith("hydralauncher://run");

  if (!process.argv.includes("--hidden") && !isRunDeepLink) {
    WindowManager.createMainWindow();
  }

  WindowManager.createSystemTray(language);

  if (deepLinkArg) {
    handleDeepLinkPath(deepLinkArg);
  }

  // The window is already painted: now bring up the torrent engine, resume
  // interrupted downloads and start the background loops. A torrent resume
  // that has to scan files never blocks seeing the launcher again.
  try {
    await startDownloadEngine();
  } catch (error) {
    logger.error("Failed to start the download engine during startup", error);
  }
};

app.on("browser-window-created", (_, window) => {
  optimizer.watchWindowShortcuts(window);
});

// Chromium's GPU process is the one child whose fast crash loop (a native
// SIGSEGV inside the graphics stack, e.g. RADV/Wayland) kills the UI. A
// corrupted GPU/shader cache is the classic self-recurring cause, so on a
// crash storm the caches are purged (they regenerate) and the log says so;
// if the storm persists the user can boot the AppImage with --disable-gpu.
const GPU_CRASH_STORM_WINDOW_MS = 60_000;
const GPU_CRASH_STORM_THRESHOLD = 3;
const gpuCrashTimestamps: number[] = [];

app.on("child-process-gone", (_event, details) => {
  logger.error("Child process gone", {
    type: details.type,
    reason: details.reason,
    exitCode: details.exitCode,
    serviceName: details.serviceName,
    name: details.name,
  });

  if (details.type !== "GPU" || details.reason !== "crashed") return;

  const now = Date.now();
  gpuCrashTimestamps.push(now);
  while (
    gpuCrashTimestamps.length &&
    now - gpuCrashTimestamps[0] > GPU_CRASH_STORM_WINDOW_MS
  ) {
    gpuCrashTimestamps.shift();
  }

  if (gpuCrashTimestamps.length < GPU_CRASH_STORM_THRESHOLD) return;

  gpuCrashTimestamps.length = 0;
  logger.error(
    "GPU process crashed repeatedly — purging GPU caches; if it keeps happening, launch the AppImage with --disable-gpu"
  );
  void purgeGpuCaches().catch((error) => {
    logger.warn("Failed to purge GPU caches after a crash storm", error);
  });
});

let lastRendererReloadAt = 0;

app.on("render-process-gone", (_event, webContents, details) => {
  logger.error("Render process gone", {
    reason: details.reason,
    exitCode: details.exitCode,
  });

  // The 4.15.4 logs caught one renderer SIGSEGV (exitCode 139): the window
  // survives with a dead surface until the app is restarted. Reload the
  // crashed main window so the UI comes back on its own. The cooldown keeps
  // a crash loop from turning into a reload loop.
  if (details.reason !== "crashed" && details.reason !== "oom") return;
  if (webContents.isDestroyed()) return;

  const mainWindow = WindowManager.mainWindow;
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (webContents !== mainWindow.webContents) return;

  const now = Date.now();
  if (now - lastRendererReloadAt < 30_000) return;
  lastRendererReloadAt = now;

  logger.warn("Reloading the main window after a renderer crash");
  mainWindow.webContents.reload();
});

const handleRunGame = async (shop: GameShop, objectId: string) => {
  const gameKey = levelKeys.game(shop, objectId);
  const game = await gamesSublevel.get(gameKey);

  if (!game) {
    logger.error("Game not found", { shop, objectId });
    return;
  }

  const userPreferences = await db.get<string, UserPreferences | null>(
    levelKeys.userPreferences,
    { valueEncoding: "json" }
  );

  // Only open main window if setting is disabled
  if (!userPreferences?.hideToTrayOnGameStart) {
    WindowManager.createMainWindow();
  }

  if (!game.executablePath) {
    logger.error("Game has no executable path", { shop, objectId });
    return;
  }

  await launchGame({
    shop,
    objectId,
    executablePath: game.executablePath,
    launchOptions: game.launchOptions,
  });
};

const handleDeepLinkPath = (uri?: string) => {
  if (!uri) return;

  try {
    const url = new URL(uri);

    if (url.host === "auth") {
      void HydraApi.handleExternalAuth(uri).catch((error) => {
        logger.error("Failed to handle external auth", error);
      });

      return;
    }

    if (url.host === "run") {
      const shop = url.searchParams.get("shop") as GameShop | null;
      const objectId = url.searchParams.get("objectId");

      if (shop && objectId) {
        void handleRunGame(shop, objectId).catch((error) => {
          logger.error("Failed to launch game from deep link", error);
          WindowManager.createMainWindow();
        });
      }

      return;
    }

    if (url.host === "install-source") {
      WindowManager.redirect(`settings${url.search}`);
      return;
    }
  } catch (error) {
    logger.error("Error handling deep link", uri, error);
  }
};

app.on("second-instance", (_event, commandLine) => {
  const deepLink = commandLine.find((arg) =>
    arg.startsWith("hydralauncher://")
  );

  // Check if this is a "run" deep link - don't show main window in that case
  const isRunDeepLink = deepLink?.startsWith("hydralauncher://run");

  if (!isRunDeepLink) {
    if (WindowManager.mainWindow) {
      if (WindowManager.mainWindow.isMinimized())
        WindowManager.mainWindow.restore();

      WindowManager.mainWindow.focus();
    } else {
      WindowManager.createMainWindow();
    }
  }

  handleDeepLinkPath(deepLink);
});

app.on("open-url", (_event, url) => {
  handleDeepLinkPath(url);
});

// Quit when all windows are closed, except on macOS. There, it's common
// for applications and their menu bar to stay active until the user quits
// explicitly with Cmd + Q.
app.on("window-all-closed", () => {
  WindowManager.clearMainWindow();

  if (process.platform !== "darwin") {
    app.quit();
  }
});

let canAppBeClosed = false;
let isAppClosing = false;

app.on("before-quit", async (e) => {
  // Window close handlers must let a real quit pass through instead of
  // re-hiding the window into the tray.
  WindowManager.markQuitting();

  if (!canAppBeClosed) {
    e.preventDefault();
    if (isAppClosing) return;
    isAppClosing = true;

    // The graceful path awaits external services. If any of them hangs,
    // pre-4.13.8 instances stayed alive forever after quitting: the
    // process held its /tmp/.mount_hydra_* mount next to the freshly
    // updated AppImage, burning RAM and CPU as a ghost second instance.
    // The watchdog makes the exit deterministic.
    const shutdownWatchdog = setTimeout(() => {
      logger.error("Graceful shutdown timed out; forcing exit");
      app.exit(0);
    }, 10_000);

    DownloadOrchestrator.cancelPendingPreparations();
    PowerSaveBlockerManager.reset();
    try {
      await DownloadManager.pauseDownload();
    } catch (error) {
      logger.error("Could not save active download before quitting", error);
    }
    // Stop any in-flight 7z extraction so quitting never leaves an
    // orphaned 7zzs process chewing disk IO.
    SevenZip.cancelActiveExtraction();

    const results = await Promise.allSettled([
      Lock.releaseLock(),
      TorrentService.shutdown(),
      clearGamesPlaytime(),
      NativeAddon.dispose(),
    ]);
    for (const result of results) {
      if (result.status === "rejected") {
        logger.error("Application shutdown cleanup failed", result.reason);
      }
    }
    clearTimeout(shutdownWatchdog);
    canAppBeClosed = true;
    app.quit();
  }
});

app.on("will-quit", () => {
  logger.info("Application will quit");

  // Second watchdog: will-quit was reached, so nothing else is supposed to
  // run — but the native addon's worker threads used to keep the event loop
  // from draining after this point (the 4.13.6 orphan). If the process is
  // still alive a second later, the exit is forced. In the normal path the
  // timer dies with the process and never fires.
  setTimeout(() => {
    logger.error("Process still alive after will-quit; forcing exit");
    app.exit(0);
  }, 1_500);
});

app.on("activate", () => {
  // On OS X it's common to re-create a window in the app when the
  // dock icon is clicked and there are no other windows open.
  if (BrowserWindow.getAllWindows().length === 0) {
    WindowManager.createMainWindow();
  }
});

// Some Electron APIs can only be used after initialization finishes.
// Top-level await blocks Electron startup when running through electron-vite.
app.once("ready", () => {
  // A second instance must not run startup: its requestSingleInstanceLock()
  // bid already lost and app.quit() is pending. Running initializeApp anyway
  // raced the live instance for the LevelDB (every deferred operation then
  // failed with "Database is not open"), misclassified the post-update
  // maintenance as a fresh install and flashed an empty window before the
  // quit completed.
  if (!gotTheLock) return;

  void initializeApp();
});

// In this file you can include the rest of your app's specific main process
// code. You can also put them in separate files and import them here.
