import { ASSETS_PATH } from "@main/constants";
import { getGameAssets } from "@main/events/catalogue/get-game-assets";
import { getDirectorySize } from "@main/events/helpers/get-directory-size";
import {
  findGameExecutableInFolder,
  findGenericGameExecutableInFolder,
} from "@main/helpers/find-game-executable";
import { updateGameExecutablePath } from "@main/helpers/update-executable-path";
import { db, downloadsSublevel, gamesSublevel, levelKeys } from "@main/level";
import { FILE_EXTENSIONS_TO_EXTRACT, removeSymbolsFromName } from "@shared";
import type { ExtractionFailure, GameShop, UserPreferences } from "@types";
import axios from "axios";
import fs from "node:fs";
import path from "node:path";
import { ExtractionProgress, SevenZip } from "./7zip";
import {
  resolveResetStatus,
  shouldAbortProgressRewrite,
  shouldSkipRegistryRewrite,
} from "./download/download-registry-guards";
import { getPathType } from "./extraction-path";
import { listArchiveFiles } from "./archive-entry";
import { getWindowsVbsPath } from "@main/helpers/shortcut-launch";
import { GameExecutables } from "./game-executables";
import { logger } from "./logger";
import { deleteArchiveFile } from "@main/events/library/delete-archive";
import { SystemPath } from "./system-path";
import { WindowManager } from "./window-manager";
import { runAutomaticCloudSaveSync } from "./cloud-save";

// Heavy image/shortcut packages load on first use: icon conversion and
// shortcut creation are rare operations, and pulling sharp + png-to-ico +
// create-desktop-shortcuts into every boot cost real parse time.
const getSharp = async () => (await import("sharp")).default;
const getPngToIco = async () => (await import("png-to-ico")).default;
const getCreateDesktopShortcut = async () =>
  (await import("create-desktop-shortcuts")).default;

const PROGRESS_THROTTLE_MS = 1000;

const MAX_ARCHIVE_EXTRACTION_PASSES = 2;

export class GameFilesManager {
  private lastProgressUpdateTime = 0;
  private lastProgressUpdateValue = 0;

  constructor(
    private readonly shop: GameShop,
    private readonly objectId: string
  ) {}

  private get gameKey() {
    return levelKeys.game(this.shop, this.objectId);
  }

  private updateExtractionProgress(progress: number, force = false) {
    const now = Date.now();

    if (!force && now - this.lastProgressUpdateTime < PROGRESS_THROTTLE_MS) {
      return;
    }

    if (!force && progress < this.lastProgressUpdateValue) {
      return;
    }

    this.lastProgressUpdateValue = progress;
    this.lastProgressUpdateTime = now;

    WindowManager.sendToAppWindows(
      "on-extraction-progress",
      this.shop,
      this.objectId,
      progress
    );
  }

  private async resetExtractingState() {
    const download = await downloadsSublevel.get(this.gameKey);

    if (!download) return;

    if (shouldSkipRegistryRewrite(download)) {
      // The download was cancelled/removed while the extraction was
      // running: rewriting the registry would resurrect it in the list.
      logger.log(
        `[GameFilesManager] Skipping state reset for removed download ${this.objectId}`
      );
      return;
    }

    const status = resolveResetStatus(download);

    await downloadsSublevel.put(this.gameKey, {
      ...download,
      status,
      queued: false,
      extracting: false,
    });
    WindowManager.sendDownloadsUpdated();
  }

  private async setExtractionFailedState(
    error: unknown,
    targetPath?: string,
    failure: ExtractionFailure | null = null
  ) {
    logger.error(
      `[GameFilesManager] Extraction failed for ${this.objectId}${targetPath ? ` at ${targetPath}` : ""}`,
      error
    );

    await this.resetExtractingState();

    WindowManager.sendToAppWindows(
      "on-extraction-failed",
      this.shop,
      this.objectId,
      failure
    );

    this.lastProgressUpdateTime = 0;
    this.lastProgressUpdateValue = 0;
  }

  async failExtraction(error: unknown, targetPath?: string) {
    await this.setExtractionFailedState(error, targetPath);
  }

  async failMissingExtractionSource(targetPath?: string) {
    await this.setExtractionFailedState(
      new Error("No downloaded file was found to extract"),
      targetPath,
      { reason: "file-not-found" }
    );
  }

  async handleUnsupportedExtraction(
    filePath: string,
    { notify }: { notify: boolean }
  ) {
    const format = path.extname(filePath).toLowerCase();

    if (notify) {
      await this.setExtractionFailedState(
        new Error(`Unsupported extraction format "${format}" for ${filePath}`),
        filePath,
        format ? { reason: "unsupported-format", format } : null
      );
    } else {
      logger.info(
        `[GameFilesManager] Skipped extracting unsupported file ${filePath}`
      );
      await this.resetExtractingState();
    }

    await this.searchAndBindExecutable();
  }

  private readonly handleProgress = (progress: ExtractionProgress) => {
    this.updateExtractionProgress(progress.percent / 100);
  };

  private async extractArchivePass(
    directoryPath: string,
    filesToExtract: string[],
    pass: number,
    extractedFiles: Set<string>
  ): Promise<boolean> {
    let completedFiles = 0;
    for (const file of filesToExtract) {
      const filePath = path.join(directoryPath, file);
      try {
        const result = await SevenZip.extractFile(
          {
            filePath,
            cwd: path.dirname(filePath),
            passwords: ["online-fix.me", "steamrip.com"],
          },
          (progress) => {
            const passProgress =
              (completedFiles + progress.percent / 100) / filesToExtract.length;
            this.updateExtractionProgress(
              (pass + passProgress) / MAX_ARCHIVE_EXTRACTION_PASSES
            );
          }
        );

        if (!result.success) {
          await this.setExtractionFailedState(
            new Error(`7zip returned unsuccessful extraction for ${file}`),
            filePath
          );
          return false;
        }
        completedFiles++;
        extractedFiles.add(file);
        this.updateExtractionProgress(
          (pass + completedFiles / filesToExtract.length) /
            MAX_ARCHIVE_EXTRACTION_PASSES,
          true
        );
      } catch (error) {
        await this.setExtractionFailedState(error, filePath);
        return false;
      }
    }
    return true;
  }

  private async finishArchiveExtraction(
    directoryPath: string,
    outerArchivePath: string | undefined,
    compressedFiles: Set<string>,
    extractedFiles: Set<string>
  ): Promise<void> {
    if (extractedFiles.size === 0) return;
    this.updateExtractionProgress(1, true);

    // The caller applies the user's retention preference to the outer archive.
    if (outerArchivePath) return;

    const archivePaths = [...compressedFiles]
      .map((file) => path.join(directoryPath, file))
      .filter((archivePath) => fs.existsSync(archivePath));

    if (archivePaths.length > 0) {
      const [download, userPreferences] = await Promise.all([
        downloadsSublevel.get(this.gameKey),
        db.get<string, UserPreferences | null>(levelKeys.userPreferences, {
          valueEncoding: "json",
        }),
      ]);

      const shouldDelete =
        download?.automaticallyDeleteArchiveFiles ??
        userPreferences?.deleteArchiveFilesAfterExtractionByDefault ??
        true;

      if (shouldDelete) {
        for (const archivePath of archivePaths) {
          await deleteArchiveFile(archivePath);
        }
      } else {
        WindowManager.sendToAppWindows(
          "on-archive-deletion-prompt",
          archivePaths
        );
      }
    }
  }

  async extractFilesInDirectory(
    directoryPath: string,
    outerArchivePath?: string
  ): Promise<boolean> {
    let pathType: Awaited<ReturnType<typeof getPathType>>;
    try {
      pathType = await getPathType(directoryPath);
    } catch (error) {
      await this.setExtractionFailedState(error, directoryPath);
      return false;
    }

    if (pathType === "missing") {
      await this.failMissingExtractionSource(directoryPath);
      return false;
    }

    if (pathType !== "directory") {
      await this.setExtractionFailedState(
        new Error(
          `Expected extraction directory but got "${pathType}" for ${directoryPath}`
        ),
        directoryPath
      );
      return false;
    }

    const compressedFiles = new Set<string>();
    const extractedFiles = new Set<string>();

    // Only process archives at the extraction root. Archives in game subfolders
    // may be runtime assets and must remain intact.
    for (let pass = 0; pass < MAX_ARCHIVE_EXTRACTION_PASSES; pass++) {
      let archives: string[];
      try {
        archives = await listArchiveFiles(
          directoryPath,
          FILE_EXTENSIONS_TO_EXTRACT
        );
      } catch (error) {
        await this.setExtractionFailedState(error, directoryPath);
        return false;
      }

      archives.forEach((file) => compressedFiles.add(file));
      const filesToExtract = archives.filter(
        (file) =>
          !extractedFiles.has(file) &&
          (/part1\.rar$/i.test(file) || !/part\d+\.rar$/i.test(file))
      );

      if (filesToExtract.length === 0) continue;

      if (pass === 0) this.updateExtractionProgress(0, true);

      if (
        !(await this.extractArchivePass(
          directoryPath,
          filesToExtract,
          pass,
          extractedFiles
        ))
      ) {
        return false;
      }
    }

    await this.finishArchiveExtraction(
      directoryPath,
      outerArchivePath,
      compressedFiles,
      extractedFiles
    );
    return true;
  }

  async setExtractionComplete() {
    const [download, game] = await Promise.all([
      downloadsSublevel.get(this.gameKey),
      gamesSublevel.get(this.gameKey),
    ]);

    if (!download) return;

    if (shouldSkipRegistryRewrite(download)) {
      // The download was cancelled/removed while the extraction was
      // running: do not resurrect its registry entry.
      logger.log(
        `[GameFilesManager] Skipping completion for removed download ${this.objectId}`
      );
      return;
    }

    await downloadsSublevel.put(this.gameKey, {
      ...download,
      extracting: false,
    });
    WindowManager.sendDownloadsUpdated();

    // Calculate and store the installed size
    if (game && download.folderName) {
      const gamePath = path.join(download.downloadPath, download.folderName);

      try {
        const installedSizeInBytes = await getDirectorySize(gamePath);

        await gamesSublevel.put(this.gameKey, {
          ...game,
          installedSizeInBytes,
        });
      } catch (error) {
        // The installed size is cosmetic: failing to compute or persist it
        // must not condemn an otherwise successful extraction.
        logger.warn(
          `[GameFilesManager] Failed to compute installed size for ${this.objectId}`,
          error
        );
      }
    }

    WindowManager.sendToAppWindows(
      "on-extraction-complete",
      this.shop,
      this.objectId
    );

    this.lastProgressUpdateTime = 0;
    this.lastProgressUpdateValue = 0;

    await this.searchAndBindExecutable();
  }

  async searchAndBindExecutable(): Promise<void> {
    try {
      const [download, game] = await Promise.all([
        downloadsSublevel.get(this.gameKey),
        gamesSublevel.get(this.gameKey),
      ]);

      if (!download || !game) {
        logger.log(
          `[GameFilesManager] No download/game record to bind an executable for ${this.objectId}`
        );
        return;
      }

      if (game.executablePath) {
        logger.log(
          `[GameFilesManager] Game ${this.objectId} already has an executable path`
        );
        return;
      }

      // The catalogue is lazy-loaded: give it one chance to arrive before
      // deciding whether this game is simply not listed in it.
      await GameExecutables.ensureLoaded();

      const executables = GameExecutables.getExecutablesForGame(this.objectId);

      if (!download.folderName) {
        logger.log(
          `[GameFilesManager] Download ${this.objectId} has no folder name; skipping executable search`
        );
        return;
      }

      const gameFolderPath = path.join(
        download.downloadPath,
        download.folderName
      );

      if (!fs.existsSync(gameFolderPath)) {
        logger.log(
          `[GameFilesManager] Game folder ${gameFolderPath} is gone; skipping executable search`
        );
        return;
      }

      let foundExePath: string | null = null;

      if (executables && executables.length > 0) {
        foundExePath = await findGameExecutableInFolder(
          gameFolderPath,
          executables
        );
      }

      if (!foundExePath) {
        // Games missing from the catalogue (indie titles, new releases) fall
        // back to a generic scan instead of failing silently.
        foundExePath = await findGenericGameExecutableInFolder(
          gameFolderPath,
          game.title,
          process.platform
        );
      }

      if (!foundExePath) {
        logger.log(
          `[GameFilesManager] No executable found for "${game.title}" (${this.objectId}) in ${gameFolderPath}`
        );
        return;
      }

      logger.info(
        `[GameFilesManager] Auto-detected executable for ${this.objectId}: ${foundExePath}`
      );

      const updatedGame = updateGameExecutablePath(game, foundExePath);

      await gamesSublevel.put(this.gameKey, { ...updatedGame });
      void runAutomaticCloudSaveSync(
        this.objectId,
        this.shop,
        "environment-changed"
      );

      WindowManager.sendToAppWindows("on-library-batch-complete");

      await this.createDesktopShortcutForGame(game.title);
    } catch (err) {
      logger.error(
        `[GameFilesManager] Error searching for executable: ${this.objectId}`,
        err
      );
    }
  }

  private isValidHttpUrl(url: string | null | undefined): url is string {
    return !!url && (url.startsWith("http://") || url.startsWith("https://"));
  }

  private isIcoUrl(url: string): boolean {
    return url.toLowerCase().endsWith(".ico");
  }

  private async downloadGameIcon(): Promise<string | null> {
    if (this.shop === "custom") {
      return null;
    }

    const iconDir = path.join(ASSETS_PATH, `${this.shop}-${this.objectId}`);
    const iconPath = path.join(iconDir, "icon.ico");

    try {
      if (fs.existsSync(iconPath)) {
        return iconPath;
      }
    } catch {
      // Ignore fs errors
    }

    const game = await gamesSublevel.get(this.gameKey);
    const assets = await getGameAssets(this.objectId, this.shop);

    const iconUrls = [
      assets?.iconUrl,
      game?.iconUrl,
      assets?.coverImageUrl,
    ].filter(this.isValidHttpUrl);

    if (iconUrls.length === 0) {
      logger.warn(
        `[GameFilesManager] No valid icon URLs found for: ${this.objectId}`
      );
      return null;
    }

    fs.mkdirSync(iconDir, { recursive: true });

    for (const iconUrl of iconUrls) {
      try {
        logger.log(
          `[GameFilesManager] Trying to download icon from: ${iconUrl}`
        );
        const response = await axios.get(iconUrl, {
          responseType: "arraybuffer",
          timeout: 30_000,
        });
        const imageBuffer = Buffer.from(response.data);

        // If source is already ICO, use it directly
        if (this.isIcoUrl(iconUrl)) {
          fs.writeFileSync(iconPath, imageBuffer);
          logger.log(`[GameFilesManager] Copied ICO directly to: ${iconPath}`);
          return iconPath;
        }

        // Convert to square PNG (256x256 is standard for ICO), then to ICO
        const sharp = await getSharp();
        const pngToIco = await getPngToIco();

        const pngBuffer = await sharp(imageBuffer)
          .resize(256, 256, { fit: "cover" })
          .png()
          .toBuffer();
        const icoBuffer = await pngToIco(pngBuffer);
        fs.writeFileSync(iconPath, icoBuffer);

        logger.log(
          `[GameFilesManager] Successfully created icon at: ${iconPath}`
        );
        return iconPath;
      } catch (error) {
        logger.warn(
          `[GameFilesManager] Failed to convert icon from ${iconUrl}:`,
          error
        );
      }
    }

    logger.error(
      `[GameFilesManager] Failed to download/convert icon from any source: ${this.objectId}`
    );
    return null;
  }

  private createUrlShortcut(
    shortcutPath: string,
    url: string,
    iconPath?: string | null
  ): boolean {
    try {
      fs.mkdirSync(path.dirname(shortcutPath), { recursive: true });

      if (fs.existsSync(shortcutPath)) {
        fs.unlinkSync(shortcutPath);
      }

      let content = `[InternetShortcut]\nURL=${url}\n`;

      if (iconPath) {
        content += `IconFile=${iconPath}\nIconIndex=0\n`;
      }

      fs.writeFileSync(shortcutPath, content);
      return true;
    } catch (error) {
      logger.error(
        `[GameFilesManager] Failed to create URL shortcut: ${this.objectId}`,
        error
      );
      return false;
    }
  }

  private deleteShortcutIfExists(shortcutPath: string) {
    try {
      if (fs.existsSync(shortcutPath)) {
        fs.unlinkSync(shortcutPath);
      }
    } catch (error) {
      logger.warn(
        `[GameFilesManager] Failed to delete existing shortcut: ${shortcutPath}`,
        error
      );
    }
  }

  private buildRunDeepLink() {
    const query = new URLSearchParams({
      shop: this.shop,
      objectId: this.objectId,
    });

    return `hydralauncher://run?${query.toString()}`;
  }

  private quoteLinuxExecArg(value: string) {
    return `"${value.replaceAll('"', '\\"')}"`;
  }

  private getShortcutArguments(deepLink: string) {
    const deepLinkArgument =
      process.platform === "linux"
        ? this.quoteLinuxExecArg(deepLink)
        : deepLink;

    if (process.defaultApp && process.argv.length >= 2) {
      const appEntry = path.resolve(process.argv[1]);
      const appEntryArgument =
        process.platform === "linux"
          ? this.quoteLinuxExecArg(appEntry)
          : appEntry;

      return `${appEntryArgument} ${deepLinkArgument}`;
    }

    return deepLinkArgument;
  }

  private async createWindowsShortcut(
    shortcutName: string,
    outputPath: string,
    deepLink: string,
    iconPath?: string | null
  ): Promise<boolean> {
    fs.mkdirSync(outputPath, { recursive: true });

    const linkPath = path.join(outputPath, `${shortcutName}.lnk`);
    const urlPath = path.join(outputPath, `${shortcutName}.url`);

    this.deleteShortcutIfExists(linkPath);
    this.deleteShortcutIfExists(urlPath);

    const windowVbsPath = getWindowsVbsPath();

    const createDesktopShortcut = await getCreateDesktopShortcut();

    const nativeShortcutCreated = createDesktopShortcut({
      windows: {
        filePath: process.execPath,
        arguments: deepLink,
        name: shortcutName,
        outputPath,
        icon: iconPath ?? process.execPath,
        VBScriptPath: windowVbsPath,
      },
    });

    if (nativeShortcutCreated) {
      return true;
    }

    return this.createUrlShortcut(
      urlPath,
      deepLink,
      iconPath ?? process.execPath
    );
  }

  private async createDesktopShortcutForGame(gameTitle: string): Promise<void> {
    try {
      const supportsShortcutPref =
        process.platform === "win32" || process.platform === "linux";

      if (supportsShortcutPref) {
        const userPreferences = await db.get<string, UserPreferences | null>(
          levelKeys.userPreferences,
          { valueEncoding: "json" }
        );

        const shouldCreateDownloadShortcuts =
          userPreferences?.createStartMenuShortcut ?? true;

        if (!shouldCreateDownloadShortcuts) {
          return;
        }
      }

      const shortcutName =
        removeSymbolsFromName(gameTitle).trim() || this.objectId;
      const deepLink = this.buildRunDeepLink();
      const shortcutArguments = this.getShortcutArguments(deepLink);
      const iconPath = await this.downloadGameIcon();

      if (process.platform === "win32") {
        const desktopSuccess = await this.createWindowsShortcut(
          shortcutName,
          SystemPath.getPath("desktop"),
          deepLink,
          iconPath
        );

        if (desktopSuccess) {
          logger.info(
            `[GameFilesManager] Created desktop shortcut for ${this.objectId}`
          );
        }

        const startMenuPath = path.join(
          SystemPath.getPath("appData"),
          "Microsoft",
          "Windows",
          "Start Menu",
          "Programs"
        );

        const startMenuSuccess = await this.createWindowsShortcut(
          shortcutName,
          startMenuPath,
          deepLink,
          iconPath
        );

        if (startMenuSuccess) {
          logger.info(
            `[GameFilesManager] Created Start Menu shortcut for ${this.objectId}`
          );
        }
      } else {
        const windowVbsPath = getWindowsVbsPath();

        const options = {
          filePath: process.execPath,
          arguments: shortcutArguments,
          name: shortcutName,
          outputPath: SystemPath.getPath("desktop"),
          icon: iconPath ?? undefined,
        };

        const createDesktopShortcut = await getCreateDesktopShortcut();

        const desktopSuccess = createDesktopShortcut({
          windows: { ...options, VBScriptPath: windowVbsPath },
          linux: options,
          osx: options,
        });

        if (desktopSuccess) {
          logger.info(
            `[GameFilesManager] Created desktop shortcut for ${this.objectId}`
          );
        }
      }
    } catch (err) {
      logger.error(
        `[GameFilesManager] Error creating desktop shortcut: ${this.objectId}`,
        err
      );
    }
  }

  async extractDownloadedFile() {
    const [download, game] = await Promise.all([
      downloadsSublevel.get(this.gameKey),
      gamesSublevel.get(this.gameKey),
    ]);

    if (!download || !game) return false;

    if (!download.folderName) {
      await this.failMissingExtractionSource();
      return false;
    }

    const filePath = path.join(download.downloadPath, download.folderName);

    if (!fs.existsSync(filePath)) {
      await this.failMissingExtractionSource(filePath);
      return false;
    }

    const archivePath = path.parse(download.folderName);
    const extractedFolderName = path.join(archivePath.dir, archivePath.name);
    const extractionPath = path.join(
      download.downloadPath,
      extractedFolderName
    );

    this.updateExtractionProgress(0, true);

    try {
      const result = await SevenZip.extractFile(
        {
          filePath,
          outputPath: extractionPath,
          passwords: ["online-fix.me", "steamrip.com"],
        },
        this.handleProgress
      );

      if (result.success) {
        const extractedNestedArchives = await this.extractFilesInDirectory(
          extractionPath,
          filePath
        );

        if (!extractedNestedArchives) {
          return false;
        }

        if (fs.existsSync(extractionPath) && fs.existsSync(filePath)) {
          const userPreferences = await db.get<string, UserPreferences | null>(
            levelKeys.userPreferences,
            { valueEncoding: "json" }
          );

          const shouldDelete =
            download.automaticallyDeleteArchiveFiles ??
            userPreferences?.deleteArchiveFilesAfterExtractionByDefault ??
            true;

          if (shouldDelete) {
            await deleteArchiveFile(filePath);
          } else {
            WindowManager.sendToAppWindows("on-archive-deletion-prompt", [
              filePath,
            ]);
          }
        }

        const currentDownload = await downloadsSublevel.get(this.gameKey);

        if (shouldAbortProgressRewrite(currentDownload)) {
          // The download was cancelled/removed (or its registry purged)
          // while the extraction was running: abort silently instead of
          // resurrecting the record with stale data.
          logger.log(
            `[GameFilesManager] Download ${this.objectId} was removed during extraction; skipping registry update`
          );
          return true;
        }

        await downloadsSublevel.put(this.gameKey, {
          ...download,
          folderName: extractedFolderName,
        });

        await this.setExtractionComplete();
      } else {
        await this.setExtractionFailedState(
          new Error("7zip returned unsuccessful extraction"),
          filePath
        );
        return false;
      }
    } catch (err) {
      await this.setExtractionFailedState(err, filePath);
      return false;
    }

    return true;
  }
}
