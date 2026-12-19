import { app } from "electron";
import path from "node:path";
import { SystemPath } from "./services/system-path";

/**
 * Default games library directory.
 * Deliberately NOT the OS "Downloads" folder: games are large, folder-polluting
 * content. Fresh installs point to a dedicated per-user games directory.
 * Existing user preferences are never overridden.
 */
export const defaultDownloadsPath = path.join(
  SystemPath.getPath("home"),
  "Games",
  "Hydra"
);

// Boot-safety: the API URL can be absent in local/unconfigured builds
// (.env.example ships it empty and the file itself is optional) — a missing
// value must degrade to "not staging", never throw at module load and brick
// the packaged app before a single window opens.
export const isStaging =
  import.meta.env.MAIN_VITE_API_URL?.includes("staging") ?? false;

export const windowsStartMenuPath = path.join(
  SystemPath.getPath("appData"),
  "Microsoft",
  "Windows",
  "Start Menu",
  "Programs"
);

export const publicProfilePath = "C:/Users/Public";

export const levelDatabasePath = path.join(
  SystemPath.getPath("userData"),
  `hydra-db${isStaging ? "-staging" : ""}`
);

export const commonRedistPath = path.join(
  SystemPath.getPath("userData"),
  "CommonRedist"
);

export const logsPath = path.join(
  SystemPath.getPath("userData"),
  `logs${isStaging ? "-staging" : ""}`
);

export const screenshotsPath = path.join(
  SystemPath.getPath("userData"),
  "Screenshots"
);

export const backupsPath = path.join(SystemPath.getPath("userData"), "Backups");

export const appVersion = app.getVersion() + (isStaging ? "-staging" : "");

export const ASSETS_PATH = path.join(SystemPath.getPath("userData"), "Assets");

export const INTERVALS = {
  processWatcher: 2_000,
  // Cadence when no game is running: the scan only needs to notice an
  // externally started game, not track it tick by tick.
  processWatcherIdle: 12_000,
  downloadWatcher: 2_000,
  seedStatusWatcher: 2_000,
  updateChecker: 60_000 * 50, // 50 minutes
  powerSaveBlockerSync: 20_000,
  cloudSavePeriodicSync: 60_000, // tick every minute; honors the user's interval
};

export const DECKY_PLUGINS_LOCATION = path.join(
  SystemPath.getPath("home"),
  "homebrew",
  "plugins"
);

export const HYDRA_DECKY_PLUGIN_LOCATION = path.join(
  DECKY_PLUGINS_LOCATION,
  "Hydra"
);
