import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * Minimal logging surface injected by the Electron callers: importing the
 * real logger here (electron-log) would break the ts-node test chains, the
 * same constraint the download engine solves with the `onRangeLog` hook.
 */
export interface DesktopIntegrationLogger {
  info: (...args: unknown[]) => void;
  warn: (...args: unknown[]) => void;
}

/**
 * AppImage auto-update integration with the Linux desktop environment.
 *
 * electron-updater replaces the AppImage under a NEW versioned file name
 * (hydra-plus-4.15.2.AppImage) and unlinks the previous one — so a desktop
 * entry created by an integration tool (AppImageLauncher and friends) keeps
 * pointing at a file that no longer exists, and the launcher stops opening
 * from the menu until the entry is fixed by hand.
 *
 * `syncLinuxDesktopEntry` heals those entries on every boot: it rewrites
 * any `Exec=` / `TryExec=` token that launches a hydra-plus AppImage to the
 * currently running AppImage, preserving every other argument (`--no-sandbox`,
 * `%U`, …). `removeOutdatedAppImages` complements it after a version change
 * by deleting leftover versioned copies (manual downloads from the era the
 * updater only opened the browser) — never the file currently in use.
 */

const HYDRA_APPIMAGE_TOKEN = /hydra-plus[^/\\]*\.AppImage$/i;

const desktopEntryDirs = (): string[] => {
  const dataHome =
    process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share");
  return [path.join(dataHome, "applications")];
};

const isHydraAppImageToken = (token: string): boolean =>
  HYDRA_APPIMAGE_TOKEN.test(token);

/**
 * Rewrites a single `Exec=` / `TryExec=` line when it launches a hydra-plus
 * AppImage that is not the currently running one. Returns null when the
 * line should be left untouched.
 */
export const rewriteEntryLine = (
  line: string,
  currentAppImage: string
): string | null => {
  const prefix = /^(Exec|TryExec)\s*=\s*/.exec(line)?.[0];
  if (!prefix) return null;

  const rest = line.slice(prefix.length);
  const tokens = rest.split(/\s+/).filter(Boolean);
  if (!tokens.some(isHydraAppImageToken)) return null;

  const rewritten = tokens
    .map((token) =>
      isHydraAppImageToken(token) && token !== currentAppImage
        ? currentAppImage
        : token
    )
    .join(" ");

  if (rewritten === rest) return null;
  return `${prefix}${rewritten}`;
};

export const syncLinuxDesktopEntry = async (
  logger: DesktopIntegrationLogger
): Promise<boolean> => {
  if (process.platform !== "linux") return false;

  const currentAppImage = process.env.APPIMAGE;
  if (!currentAppImage) return false;

  let updatedAny = false;

  for (const dir of desktopEntryDirs()) {
    const entries = await fs.promises
      .readdir(dir, { withFileTypes: true })
      .catch(() => [] as fs.Dirent[]);

    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".desktop")) continue;

      const entryPath = path.join(dir, entry.name);
      const text = await fs.promises
        .readFile(entryPath, "utf-8")
        .catch(() => null);
      if (!text) continue;

      const lines = text.split("\n");
      let changed = false;
      const rewrittenLines = lines.map((line) => {
        const rewritten = rewriteEntryLine(line, currentAppImage);
        if (rewritten !== null) changed = true;
        return rewritten ?? line;
      });

      if (!changed) continue;

      // Atomic swap: a torn .desktop breaks menu integration until the
      // next successful write.
      const tempPath = `${entryPath}.hydra-tmp`;
      try {
        await fs.promises.writeFile(tempPath, rewrittenLines.join("\n"), {
          mode: 0o644,
        });
        await fs.promises.rename(tempPath, entryPath);
        updatedAny = true;
        logger.info(
          "Desktop entry updated to the current AppImage",
          entryPath,
          currentAppImage
        );
      } catch (error) {
        logger.warn("Failed to update desktop entry", entryPath, error);
        await fs.promises.rm(tempPath, { force: true }).catch(() => {});
      }
    }
  }

  return updatedAny;
};

/** Only versioned copies (`hydra-plus-<semver>.AppImage`) are candidates. */
const OUTDATED_APPIMAGE_NAME = /^hydra-plus-\d+(?:\.\d+)*\.AppImage$/;

/**
 * Deletes leftover versioned AppImages sitting next to the running one
 * (electron-updater already unlinks the previous version itself; this only
 * removes manual copies accumulated over time). The running AppImage and
 * anything that is not a versioned hydra-plus AppImage are never touched.
 */
export const removeOutdatedAppImages = async (
  logger: DesktopIntegrationLogger
): Promise<number> => {
  if (process.platform !== "linux") return 0;

  const currentAppImage = process.env.APPIMAGE;
  if (!currentAppImage) return 0;

  const dir = path.dirname(currentAppImage);
  const entries = await fs.promises
    .readdir(dir, { withFileTypes: true })
    .catch(() => [] as fs.Dirent[]);

  let freedBytes = 0;

  for (const entry of entries) {
    if (!entry.isFile() || !OUTDATED_APPIMAGE_NAME.test(entry.name)) continue;

    const entryPath = path.join(dir, entry.name);
    if (path.resolve(entryPath) === path.resolve(currentAppImage)) continue;

    const size = await fs.promises
      .stat(entryPath)
      .then((stat) => stat.size)
      .catch(() => 0);

    try {
      await fs.promises.rm(entryPath, { force: true });
      freedBytes += size;
      logger.info("Removed outdated AppImage copy", entryPath);
    } catch (error) {
      logger.warn("Failed to remove outdated AppImage copy", entryPath, error);
    }
  }

  return freedBytes;
};

/**
 * Best-effort desktop integration snapshot for the diagnostics dossier:
 * without it, a stale .desktop pointing at an unlinked AppImage is
 * invisible in every dump.
 */
export const describeLinuxDesktopIntegration = (): string[] => {
  if (process.platform !== "linux") return [];

  const lines = [
    `  appimage: ${process.env.APPIMAGE ?? "(not running from an AppImage)"}`,
  ];

  const entryPath = path.join(desktopEntryDirs()[0], "hydra-plus.desktop");
  lines.push(`  desktop_entry: ${entryPath}`);

  try {
    const text = fs.readFileSync(entryPath, "utf-8");
    const execLine = text
      .split("\n")
      .find((line) => /^Exec\s*=/.test(line))
      ?.trim();
    lines.push(`  desktop_exec: ${execLine ?? "(no Exec line)"}`);
  } catch {
    lines.push("  desktop_exec: (missing or unreadable)");
  }

  return lines;
};
