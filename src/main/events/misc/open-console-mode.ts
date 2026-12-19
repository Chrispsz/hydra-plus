import { app } from "electron";

import { db, levelKeys } from "@main/level";
import { openConsoleMode } from "@main/services/console-mode";
import type { UserPreferences } from "@types";

import { registerEvent } from "../register-event";

/**
 * Opens Modo Console (Archcraft Elite's elite-bigpicture, Steam's Big
 * Picture as the portable fallback). By default the Hydra instance quits
 * right after — freeing its memory for the session — but the renderer can
 * already reflect the state change because the child was spawned detached.
 */
export const openConsoleModeEvent = async () => {
  const result = openConsoleMode();

  if (!result.launched) {
    return result;
  }

  const userPreferences = await db
    .get<string, UserPreferences | null>(levelKeys.userPreferences, {
      valueEncoding: "json",
    })
    .catch(() => null);

  if (userPreferences?.quitOnConsoleModeLaunch === false) {
    return result;
  }

  setTimeout(() => {
    app.quit();
  }, 500);

  return result;
};

registerEvent("openConsoleMode", openConsoleModeEvent);
