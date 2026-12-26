import updater, { UpdateInfo } from "electron-updater";
import { logger, WindowManager } from "@main/services";
import { AppUpdaterEvent, UserPreferences } from "@types";
import { app } from "electron";
import { db, levelKeys } from "@main/level";

const { autoUpdater } = updater;
const sendEventsForDebug = false;

export class UpdateManager {
  private static mockValuesForDebug() {
    this.sendEvent({ type: "update-available", info: { version: "3.3.1" } });
    this.sendEvent({ type: "update-downloaded" });
  }

  private static sendEvent(event: AppUpdaterEvent) {
    WindowManager.mainWindow?.webContents.send("autoUpdaterEvent", event);
  }

  private static async isAutoInstallEnabled() {
    if (process.platform === "darwin") return false;
    if (process.platform === "win32") {
      return process.env.PORTABLE_EXECUTABLE_FILE == null;
    }

    if (process.platform === "linux") {
      const userPreferences = await db.get<string, UserPreferences | null>(
        levelKeys.userPreferences,
        {
          valueEncoding: "json",
        }
      );

      // AppImage updates replace the file in place, keeping settings and
      // logins — enabled by default so updates are one click.
      return userPreferences?.enableAutoInstall !== false;
    }

    return false;
  }

  /**
   * Manual in-app download of the pending update. Used when the user kept
   * the background auto-download off: the banner's "download now" button
   * calls this instead of opening the browser. electron-updater verifies
   * the sha512 from latest-linux.yml before accepting the staged file, so
   * the download is checksum-verified the same way the automatic flow is.
   *
   * Progress and completion still arrive through the existing
   * "autoUpdaterEvent" channel ("update-download-progress" /
   * "update-downloaded"), which the listeners above already forward.
   */
  public static async downloadUpdate() {
    if (!app.isPackaged) {
      throw new Error("update_download_unavailable_in_dev");
    }

    return autoUpdater.downloadUpdate();
  }

  public static async checkForUpdates() {
    // Windows portable: electron-updater cannot replace a portable exe (its
    // quitAndInstall is a no-op there) — the built-in portable updater owns
    // the whole flow. Skip electron-updater entirely to avoid duplicate
    // checks and bogus install prompts.
    if (
      process.platform === "win32" &&
      process.env.PORTABLE_EXECUTABLE_FILE != null
    ) {
      return false;
    }

    autoUpdater
      .removeAllListeners()
      .on("update-available", (info: UpdateInfo) => {
        this.sendEvent({ type: "update-available", info });
      })
      .on("download-progress", (progress: { percent?: number }) => {
        const percent =
          typeof progress?.percent === "number"
            ? Math.min(100, Math.round(progress.percent))
            : 0;
        this.sendEvent({ type: "update-download-progress", percent });
      })
      .on("update-downloaded", () => {
        this.sendEvent({ type: "update-downloaded" });
      })
      // Without this listener a failed download (404, sha512 mismatch,
      // network) left the banner waiting forever with no feedback — the
      // user just assumed OTA was broken and went manual.
      .on("error", (error: Error) => {
        logger.warn("Auto update error", error);
        this.sendEvent({
          type: "update-error",
          message: error?.message ?? String(error),
        });
      });

    const isAutoInstallAvailable = await this.isAutoInstallEnabled();

    if (app.isPackaged) {
      autoUpdater.autoDownload = isAutoInstallAvailable;
      autoUpdater
        .checkForUpdates()
        .then((result) => {
          // Stringify the fields that matter — `${result}` logs a useless
          // "[object Object]" (visible across whole diagnostics dossiers).
          logger.log("Check for updates result", {
            isUpdateAvailable: result?.isUpdateAvailable,
            version: result?.updateInfo?.version,
          });
        })
        .catch((error) => {
          logger.warn("Check for updates failed", error);
        });
    } else if (sendEventsForDebug) {
      this.mockValuesForDebug();
    }

    return isAutoInstallAvailable;
  }
}
