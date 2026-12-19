import { sleep } from "@main/helpers";
import { DownloadManager } from "./download";
import { gamesPlaytime, watchProcesses } from "./process-watcher";
import { getTrackedGamesRunning } from "./game-running-state";
import { UpdateManager } from "./update-manager";
import { runPeriodicCloudSaveSync } from "./cloud-save/periodic-sync";
import { INTERVALS } from "@main/constants";
import { PowerSaveBlockerManager } from "./power-save-blocker";
import { logger } from "./logger";

const wrapInLoop = (fn: () => unknown, getInterval: () => number) => {
  const loop = async () => {
    // eslint-disable-next-line no-constant-condition
    while (true) {
      try {
        await fn();
      } catch (error) {
        logger.error(
          `Error in loop: ${error instanceof Error ? error.stack : String(error)}`
        );
      }

      await sleep(getInterval());
    }
  };
  loop();
};

/**
 * Full process enumeration (cmdline, cwd, environ of every PID) is the
 * most expensive recurring operation in the launcher. While a game is
 * running it drives playtime tracking and exit detection at the regular
 * cadence; when nothing is running it only needs to notice a game that
 * started externally, so it walks a slower idle cadence instead of
 * burning CPU on the desktop every two seconds.
 */
const getProcessWatcherInterval = () =>
  getTrackedGamesRunning().length > 0
    ? INTERVALS.processWatcher
    : INTERVALS.processWatcherIdle;

export const startMainLoop = async () => {
  wrapInLoop(() => watchProcesses(), getProcessWatcherInterval);
  wrapInLoop(
    () => DownloadManager.watchDownloads(),
    () => INTERVALS.downloadWatcher
  );
  wrapInLoop(
    () => DownloadManager.getSeedStatus(),
    () => INTERVALS.seedStatusWatcher
  );
  wrapInLoop(
    () => UpdateManager.checkForUpdates(),
    () => INTERVALS.updateChecker
  );
  wrapInLoop(
    () => runPeriodicCloudSaveSync(),
    () => INTERVALS.cloudSavePeriodicSync
  );

  wrapInLoop(
    () => {
      PowerSaveBlockerManager.syncState({
        downloadActive: DownloadManager.hasActiveDownload(),
        compatibilityGameActive:
          PowerSaveBlockerManager.hasRunningCompatibilityGame(
            gamesPlaytime.keys()
          ),
      });
    },
    () => INTERVALS.powerSaveBlockerSync
  );
};
