import { registerEvent } from "../register-event";
import { launchedGamePids, logger, Wine } from "@main/services";
import { execFile } from "node:child_process";
import sudo from "sudo-prompt";
import { app } from "electron";
import { gamesSublevel, levelKeys } from "@main/level";
import { GameShop } from "@types";
import path from "node:path";
import { NativeAddon } from "@main/services/native-addon";
import { processReferencesExecutable } from "@main/services/linux-process-match";
import { isWindowsBatchFile } from "@main/helpers/windows-batch-command";
import { buildKillCommand } from "@main/helpers/kill-command";
import "@/main/helpers/node-util-compat";

const getKillCommand = (pid: number) => buildKillCommand(pid);

export type ElevatedKillResult =
  | "elevated"
  | "cancelled"
  | "unavailable"
  | "failed";

/**
 * `sudo-prompt` is the only escalation path we ship. It is loaded with
 * the Node 24 `util` compatibility shim, but any failure it raises
 * (no polkit agent, user dismissed the prompt, binary missing) must be
 * reported as a result instead of rejecting the whole IPC call.
 */
export const runElevatedKill = async (
  pid: number
): Promise<ElevatedKillResult> => {
  const command = getKillCommand(pid);

  return new Promise<ElevatedKillResult>((resolve) => {
    let settled = false;
    const settle = (result: ElevatedKillResult) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    try {
      sudo.exec(
        command,
        { name: app.getName() },
        (
          error?: Error | null,
          _stdout?: string | Buffer,
          stderr?: string | Buffer
        ) => {
          if (!error) return settle("elevated");

          const stderrText = stderr ? String(stderr) : "";
          const message = `${error?.message ?? error}${stderrText ? `: ${stderrText}` : ""}`;
          const cancelled =
            /cancel|dismiss|not authorized|no session|126/i.test(message);
          const unavailable =
            /pkexec|kdesudo|Unable to find|isObject|isFunction/i.test(message);

          logger.warn("Elevated kill did not terminate the process", {
            pid,
            reason: cancelled
              ? "cancelled"
              : unavailable
                ? "unavailable"
                : "failed",
            errorName: error?.name ?? "UnknownError",
          });

          return settle(
            cancelled ? "cancelled" : unavailable ? "unavailable" : "failed"
          );
        }
      );
    } catch (error) {
      logger.error("Elevated kill could not be started", {
        pid,
        errorName: error instanceof Error ? error.name : "UnknownError",
      });
      settle("unavailable");
    }
  });
};

export type TerminatePidResult =
  | "terminated"
  | "already-gone"
  | ElevatedKillResult;

/**
 * Terminates one pid. `process.kill` only throws for processes we are not
 * allowed to signal (EPERM) or that already exited (ESRCH). Only the first
 * case deserves an escalation prompt: a gone process is the outcome we
 * wanted, and prompting for it used to surface a TypeError from
 * sudo-prompt instead of a clean result.
 */
export const terminatePid = async (
  pid: number
): Promise<TerminatePidResult> => {
  try {
    process.kill(pid);
    return "terminated";
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;

    if (code === "ESRCH") {
      return "already-gone";
    }

    if (code !== "EPERM") {
      logger.warn("Failed to signal process", {
        pid,
        errorCode: code ?? "Unknown",
      });
      return "failed";
    }

    logger.info("Process needs elevation to be terminated", { pid });
    return runElevatedKill(pid);
  }
};

const closeGame = async (
  _event: Electron.IpcMainInvokeEvent,
  shop: GameShop,
  objectId: string
) => {
  const processes = await NativeAddon.listProcesses();

  const game = await gamesSublevel.get(levelKeys.game(shop, objectId));

  if (!game) return;

  const launchedPid = launchedGamePids.get(levelKeys.game(shop, objectId));
  const trackingPaths = game.trackingExecutablePaths?.filter(Boolean) ?? [];
  const targetPaths =
    game.executablePath && !isWindowsBatchFile(game.executablePath)
      ? [game.executablePath, ...trackingPaths]
      : trackingPaths;

  const gameProcesses = processes.filter((runningProcess) => {
    const matchesTargetPath = targetPaths.some((targetPath) => {
      if (process.platform === "linux") {
        return processReferencesExecutable(
          {
            cwd: runningProcess.cwd,
            exe: runningProcess.exe,
            appImagePath: runningProcess.environ?.APPIMAGE,
          },
          targetPath
        );
      }

      return runningProcess.exe === targetPath;
    });

    if (matchesTargetPath) return true;

    return (
      process.platform === "linux" &&
      runningProcess.pid === launchedPid &&
      processReferencesExecutable(
        {
          cwd: runningProcess.cwd,
          exe: runningProcess.exe,
          appImagePath: runningProcess.environ?.APPIMAGE,
        },
        game.executablePath ?? ""
      )
    );
  });

  const linuxFallbackProcess =
    process.platform === "linux" &&
    !gameProcesses.length &&
    game.executablePath?.toLowerCase().endsWith(".exe")
      ? processes.find((runningProcess) => {
          const processCwd = runningProcess.cwd?.toLowerCase();
          const gameDirectory = path
            .dirname(game.executablePath!)
            .toLowerCase();

          if (!processCwd || processCwd !== gameDirectory) {
            return false;
          }

          const expectedPrefix = Wine.getEffectivePrefixPath(
            game.winePrefixPath,
            game.objectId
          )?.toLowerCase();
          const processPrefix =
            runningProcess.environ?.STEAM_COMPAT_DATA_PATH?.toLowerCase();

          if (
            expectedPrefix &&
            processPrefix &&
            processPrefix !== expectedPrefix
          ) {
            return false;
          }

          return runningProcess.exe?.toLowerCase().includes("wine") ?? false;
        })
      : null;

  const fallbackProcesses = linuxFallbackProcess ? [linuxFallbackProcess] : [];
  const processesToClose = gameProcesses.length
    ? gameProcesses
    : fallbackProcesses;

  for (const processToClose of processesToClose) {
    if (process.platform === "win32") {
      // process.kill() only terminates the root process on Windows, so
      // taskkill /T runs directly; elevation stays as the last resort.
      execFile(
        "taskkill",
        ["/PID", String(processToClose.pid), "/T", "/F"],
        (error) => {
          if (!error) return;
          runElevatedKill(processToClose.pid);
        }
      );
      continue;
    }

    await terminatePid(processToClose.pid);
  }
};

registerEvent("closeGame", closeGame);
