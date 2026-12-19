import { spawn, spawnSync } from "node:child_process";

import { logger } from "./logger";

/**
 * Modo Console: hands the living room screen over to a full controller UI
 * and gets out of the way. Archcraft Elite ships `elite-bigpicture`; any
 * other distro falls back to Steam's own Big Picture mode. The Hydra
 * instance can then quit itself (freeing its memory) — the integration is
 * decoupled: nothing here assumes the big-picture binary is ours, and the
 * fallback works on any Linux distro with Steam installed.
 */

const ELITE_BIG_PICTURE = "elite-bigpicture";
const ELITE_BIG_PICTURE_ARGS = ["--source", "hydra"];
const STEAM_BIG_PICTURE = "steam";
const STEAM_BIG_PICTURE_ARGS = ["-gamepadui", "-nochatui", "-nofriendsui"];

export type ConsoleModeTarget =
  | "elite-bigpicture"
  | "steam-big-picture"
  | "unavailable";

export interface ConsoleModeLaunchResult {
  launched: boolean;
  target: ConsoleModeTarget;
}

const isCommandAvailable = (command: string) => {
  const result = spawnSync("/bin/sh", ["-c", `command -v ${command}`], {
    stdio: "ignore",
    shell: false,
  });

  return !result.error && result.status === 0;
};

const spawnDetached = (command: string, args: string[]) => {
  const child = spawn(command, args, {
    detached: true,
    stdio: "ignore",
    shell: false,
  });

  child.once("error", (error) => {
    logger.error("Console mode process failed to start", {
      command,
      errorName: error instanceof Error ? error.name : "UnknownError",
    });
  });

  // The big-picture session owns the process from here on.
  child.unref();
  return child.pid ?? null;
};

export const openConsoleMode = (): ConsoleModeLaunchResult => {
  if (process.platform !== "linux") {
    return { launched: false, target: "unavailable" };
  }

  if (isCommandAvailable(ELITE_BIG_PICTURE)) {
    spawnDetached(ELITE_BIG_PICTURE, ELITE_BIG_PICTURE_ARGS);
    logger.info("Console mode opened via Archcraft Elite", {
      command: ELITE_BIG_PICTURE,
    });
    return { launched: true, target: "elite-bigpicture" };
  }

  if (isCommandAvailable(STEAM_BIG_PICTURE)) {
    spawnDetached(STEAM_BIG_PICTURE, STEAM_BIG_PICTURE_ARGS);
    logger.info("Console mode opened via Steam Big Picture (fallback)", {
      command: STEAM_BIG_PICTURE,
    });
    return { launched: true, target: "steam-big-picture" };
  }

  logger.warn("Console mode requested but no big-picture session is installed");
  return { launched: false, target: "unavailable" };
};
