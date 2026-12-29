import { withDownloadActivation } from "./download-activation";
import { configureRangeStateDirectory } from "./range-download-state";
import { updateGameRecord } from "@main/services/game-record-updater";
import {
  Downloader,
  DownloadError,
  FILE_EXTENSIONS_TO_EXTRACT,
  resolveArchiveOrgFile,
} from "@shared";
import { WindowManager } from "../window-manager";
import { SystemPath } from "../system-path";
import type { Download, DownloadProgress, Game, UserPreferences } from "@types";
import {
  GofileApi,
  DatanodesApi,
  MediafireApi,
  PixelDrainApi,
  FuckingFastApi,
  RootzApi,
  VikingFileApi,
} from "../hosters";
import { TorrentService } from "../torrent-service";
import {
  LibtorrentPayload,
  LibtorrentStatus,
  PauseDownloadPayload,
  isQueueVerifyCandidate,
  isVerifyingStatus,
} from "./types";
import { calculateETA, getDirSize } from "./helpers";
import { extractDownloadFilename } from "./download-filename";
import path from "node:path";
import fs from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import os from "node:os";
import { logger } from "../logger";
import { db, downloadsSublevel, gamesSublevel, levelKeys } from "@main/level";
import { GameFilesManager } from "../game-files-manager";
import { JsHttpDownloader } from "./js-http-downloader";
import {
  clampProgress,
  isRetryableHttpStatus,
} from "./js-http-downloader-helpers";
import { getDirectorySize } from "@main/events/helpers/get-directory-size";
import {
  getDownloadLayoutStateRecord,
  getNextQueuedDownloadFromLayout,
  setDownloadLayoutQueues,
} from "../download-layout-state";
import { shouldFinalizeDownload } from "./download-completion";
import { recordDownloadHostSuccess } from "./download-host-stats";
import { describeErrorCause } from "@main/helpers/download-error-handler";
import { browserUserAgent } from "@main/helpers/browser-user-agent";
import {
  DISK_SPACE_CHECK_INTERVAL_MS,
  getDownloadDiskSpace,
} from "./disk-space";
import {
  QUEUE_VERIFY_MAX_ENTRIES,
  QUEUE_VERIFY_TTL_MS,
  clearVerifyAttempt,
  getQueueVerifySig,
  isVerifyAttemptFresh,
  recordVerifyAttempt,
} from "./download-queue-verify";

configureRangeStateDirectory(
  path.join(SystemPath.getPath("userData"), "DownloadRanges")
);

const PREFLIGHT_MAX_ATTEMPTS = 3;
const PREFLIGHT_RETRY_DELAY_MS = 1000;
const PREFLIGHT_TIMEOUT_MS = 15_000;
const TORRENT_START_TIMEOUT_MS = 10_000;
const SELECTIVE_TORRENT_START_TIMEOUT_MS = 60_000;
const SELECTIVE_TORRENT_METADATA_TIMEOUT_MS = 60_000;

interface JsDownloadOptions {
  url: string;
  savePath: string;
  filename?: string;
  headers?: Record<string, string>;
  allowParallelRanges?: boolean;
  parallelRangeConnections?: number;
  probeUnboundedRange?: boolean;
  totalSize?: number;
}

interface PreparedJsDownload {
  uri: string;
  resolvedAt: number;
  options: JsDownloadOptions;
}

export class DownloadManager {
  private static downloadingGameId: string | null = null;
  private static jsDownloader: JsHttpDownloader | null = null;
  private static usingJsDownloader = false;
  private static isPreparingDownload = false;
  private static maxDownloadSpeedBytesPerSecond: number | null = null;
  private static startGeneration = 0;
  private static preparationController: AbortController | null = null;
  private static orphanedDownloadCandidate: {
    downloadKey: string;
    generation: number;
  } | null = null;
  private static lastDiskSpaceCheck: {
    downloadKey: string;
    timestamp: number;
  } | null = null;
  private static queueHeldForDiskSpace = false;
  private static lastQueueRetry = 0;
  private static readonly queueVerifyAttempts = new Map<
    string,
    { at: number; sig: string }
  >();
  private static readonly preparedJsDownloads = new Map<
    string,
    PreparedJsDownload
  >();
  private static readonly PREPARED_JS_DOWNLOAD_TTL_MS = 120_000;

  public static hasActiveDownload() {
    return this.downloadingGameId !== null;
  }

  public static hasRunningDownload(downloadId: string): boolean {
    return (
      this.downloadingGameId === downloadId &&
      !this.isPreparingDownload &&
      (!this.usingJsDownloader || this.jsDownloader !== null)
    );
  }

  public static get isJsDownloadActive(): boolean {
    return (
      this.usingJsDownloader &&
      this.jsDownloader !== null &&
      this.downloadingGameId !== null
    );
  }

  public static getActiveDownloadId(): string | null {
    return this.downloadingGameId;
  }

  public static notifyReconnecting(value: boolean): void {
    if (this.usingJsDownloader && this.jsDownloader) {
      this.jsDownloader.setReconnecting(value);
    }
  }

  public static reconnectActiveDownload(): void {
    if (this.usingJsDownloader && this.jsDownloader) {
      this.jsDownloader.reconnect();
    }
  }

  public static isActiveDownloadReconnecting(): boolean {
    return (
      this.usingJsDownloader &&
      this.jsDownloader !== null &&
      this.jsDownloader.getDownloadStatus()?.isReconnecting === true
    );
  }

  private static extractFilename(
    url: string,
    originalUrl?: string
  ): string | undefined {
    return extractDownloadFilename(url, originalUrl);
  }

  private static sanitizeFilename(filename: string): string {
    return filename.replaceAll(/[<>:"/\\|?*]/g, "_");
  }

  private static resolveFilename(
    resumingFilename: string | undefined,
    originalUrl: string,
    downloadUrl: string
  ): string | undefined {
    if (resumingFilename) return resumingFilename;

    const extracted =
      this.extractFilename(originalUrl, downloadUrl) ||
      this.extractFilename(downloadUrl);

    return extracted ? this.sanitizeFilename(extracted) : undefined;
  }

  private static buildDownloadOptions(
    url: string,
    savePath: string,
    filename: string | undefined,
    headers?: Record<string, string>
  ) {
    return {
      url,
      savePath,
      filename,
      headers,
    };
  }

  private static parseGofileUri(uri: string) {
    let normalizedUri = uri.trim();

    if (
      !normalizedUri.startsWith("http://") &&
      !normalizedUri.startsWith("https://")
    ) {
      normalizedUri = `https://${normalizedUri}`;
    }

    try {
      const parsed = new URL(normalizedUri);
      const id = parsed.pathname.split("/").filter(Boolean).pop() || "";
      const password = parsed.searchParams.get("password") || undefined;

      return {
        id,
        password,
      };
    } catch {
      const id =
        normalizedUri.split("?")[0].split("/").filter(Boolean).pop() || "";
      return {
        id,
        password: undefined,
      };
    }
  }

  private static logResolvedUrl(url: string): void {
    let sanitizedUrl = url;

    try {
      const parsedUrl = new URL(url);
      sanitizedUrl = `${parsedUrl.origin}${parsedUrl.pathname}`;
    } catch {
      sanitizedUrl = url.replace(/[?#].*$/, "");
    }

    logger.log(`[DownloadManager] Resolved URL: ${sanitizedUrl}`);
  }

  private static createDownloadPayload(
    directUrl: string,
    originalUrl: string,
    downloadId: string,
    savePath: string
  ) {
    const filename =
      this.extractFilename(originalUrl, directUrl) ||
      this.extractFilename(directUrl);
    const sanitizedFilename = filename
      ? this.sanitizeFilename(filename)
      : undefined;

    if (sanitizedFilename) {
      logger.log(`[DownloadManager] Using filename: ${sanitizedFilename}`);
    } else {
      logger.log(
        `[DownloadManager] No filename extracted, downloader will use default`
      );
    }

    return {
      action: "start" as const,
      game_id: downloadId,
      url: directUrl,
      save_path: savePath,
      out: sanitizedFilename,
      allow_multiple_connections: true,
    };
  }

  private static isHttpDownloader(downloader: Downloader): boolean {
    return downloader !== Downloader.Torrent;
  }

  private static normalizeDownloadSpeedLimit(
    value?: number | null
  ): number | null {
    if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
      return null;
    }

    return Math.floor(value);
  }

  private static async getPersistedDownloadSpeedLimit() {
    const userPreferences = await db.get<string, UserPreferences | null>(
      levelKeys.userPreferences,
      { valueEncoding: "json" }
    );

    return this.normalizeDownloadSpeedLimit(
      userPreferences?.maxDownloadSpeedBytesPerSecond
    );
  }

  public static async applyDownloadSpeedLimit(
    value?: number | null
  ): Promise<void> {
    const normalizedLimit =
      value === undefined
        ? await this.getPersistedDownloadSpeedLimit()
        : this.normalizeDownloadSpeedLimit(value);

    this.maxDownloadSpeedBytesPerSecond = normalizedLimit;
    this.jsDownloader?.setMaxDownloadSpeedBytesPerSecond(normalizedLimit);

    await TorrentService.call("action", {
      action: "set_download_limit",
      max_download_speed_bytes_per_second: normalizedLimit,
    }).catch((error) => {
      logger.error(
        "[DownloadManager] Failed to update torrent download speed limit:",
        error
      );
    });
  }

  private static async getPersistedNetworkInterface() {
    const userPreferences = await db.get<string, UserPreferences | null>(
      levelKeys.userPreferences,
      { valueEncoding: "json" }
    );

    return userPreferences?.torrentNetworkInterface ?? null;
  }

  private static resolveNetworkInterfaceBinding(name: string | null): string {
    if (!name) return "";

    const addresses = os.networkInterfaces()[name] ?? [];
    const usable = addresses.filter(
      (address) =>
        !address.internal &&
        !(
          address.family === "IPv6" &&
          address.address.toLowerCase().startsWith("fe80")
        )
    );

    if (usable.length === 0) return name;

    return usable.map((address) => address.address).join(",");
  }

  public static async applyNetworkInterface(
    value?: string | null
  ): Promise<void> {
    const networkInterface =
      value ?? (await this.getPersistedNetworkInterface());

    await TorrentService.call("action", {
      action: "set_network_interface",
      interface: this.resolveNetworkInterfaceBinding(networkInterface),
    }).catch((error) => {
      logger.error(
        "[DownloadManager] Failed to update torrent network interface:",
        error
      );
    });
  }

  public static async initializeTorrentService(downloadsToSeed: Download[]) {
    await TorrentService.initialize();

    await this.applyNetworkInterface();

    for (const seedDownload of downloadsToSeed) {
      await this.resumeSeeding(seedDownload).catch((error) => {
        logger.error("[DownloadManager] Failed to resume seeding", error);
      });
    }

    await this.applyDownloadSpeedLimit();
  }

  private static async getDownloadStatusFromJs(): Promise<DownloadProgress | null> {
    if (!this.downloadingGameId) return null;

    const downloadId = this.downloadingGameId;
    const generation = this.startGeneration;
    const downloader = this.jsDownloader;
    const isCurrent = () =>
      this.startGeneration === generation &&
      this.downloadingGameId === downloadId &&
      this.jsDownloader === downloader;

    // Return a "preparing" status while fetching download options
    if (this.isPreparingDownload) {
      try {
        const download = await downloadsSublevel.get(downloadId);
        if (!download || !isCurrent()) return null;

        return {
          numPeers: 0,
          numSeeds: 0,
          downloadSpeed: 0,
          timeRemaining: -1,
          isDownloadingMetadata: true, // Use this to indicate "preparing"
          isCheckingFiles: false,
          progress: 0,
          gameId: downloadId,
          download,
        };
      } catch {
        return null;
      }
    }

    if (!this.jsDownloader) return null;

    const status = this.jsDownloader.getDownloadStatus();
    if (!status) return null;

    try {
      const download = await downloadsSublevel.get(downloadId);
      if (!download || !isCurrent()) return null;

      const { bytesDownloaded, fileSize, folderName } = status;
      const downloadSpeed = status.downloadSpeed;
      const progress = clampProgress(status.progress);

      const effectiveFileSize = fileSize > 0 ? fileSize : download.fileSize;

      const updatedDownload = {
        ...download,
        bytesDownloaded,
        fileSize: effectiveFileSize,
        progress,
        folderName,
        status:
          status.status === "complete"
            ? ("complete" as const)
            : ("active" as const),
      };

      if (status.status === "active" || status.status === "complete") {
        // Persist only on change — this runs every poll tick.
        const unchanged =
          download.bytesDownloaded === bytesDownloaded &&
          download.progress === progress &&
          download.status === updatedDownload.status &&
          download.fileSize === effectiveFileSize;

        if (!unchanged) {
          await downloadsSublevel.put(downloadId, updatedDownload);
        }
      }

      if (!isCurrent()) return null;

      return {
        numPeers: 0,
        numSeeds: 0,
        downloadSpeed,
        timeRemaining: calculateETA(
          effectiveFileSize ?? 0,
          bytesDownloaded,
          downloadSpeed
        ),
        isDownloadingMetadata: false,
        isCheckingFiles: false,
        isReconnecting: status.isReconnecting,
        isRecovering: status.isRecovering,
        recoveryProgress: status.recoveryProgress,
        progress,
        gameId: downloadId,
        download: updatedDownload,
      };
    } catch (err) {
      logger.error("[DownloadManager] Error getting JS download status:", err);
      return null;
    }
  }

  private static async getDownloadStatusFromRpc(): Promise<DownloadProgress | null> {
    const downloadId = this.downloadingGameId;
    const generation = this.startGeneration;
    if (!downloadId || this.isPreparingDownload) return null;

    const isCurrent = () =>
      this.downloadingGameId === downloadId &&
      this.startGeneration === generation;

    let response: { data: LibtorrentPayload | null };

    try {
      response = await TorrentService.call<LibtorrentPayload | null>("status");
    } catch (error) {
      logger.error("[DownloadManager] Torrent status poll failed", error);
      return null;
    }

    if (response.data === null || !isCurrent()) return null;

    try {
      const {
        progress,
        numPeers,
        numSeeds,
        downloadSpeed,
        bytesDownloaded,
        fileSize,
        folderName,
        status,
      } = response.data;

      const isDownloadingMetadata =
        status === LibtorrentStatus.DownloadingMetadata;
      const isCheckingFiles = isVerifyingStatus(status);

      const download = await downloadsSublevel.get(downloadId);
      if (!isCurrent()) return null;

      let updatedDownload = download;

      if (!isDownloadingMetadata && !isCheckingFiles) {
        if (!download) return null;

        const effectiveFileSize =
          fileSize > 0
            ? fileSize
            : (download.selectedFilesSize ?? download.fileSize ?? 0);

        updatedDownload = {
          ...download,
          bytesDownloaded,
          fileSize: effectiveFileSize,
          progress,
          folderName,
          status: "active",
        };

        await downloadsSublevel.put(downloadId, updatedDownload);
        if (!isCurrent()) return null;
      }

      return {
        numPeers,
        numSeeds,
        downloadSpeed,
        timeRemaining: calculateETA(
          fileSize > 0
            ? fileSize
            : (download?.selectedFilesSize ?? download?.fileSize ?? 0),
          bytesDownloaded,
          downloadSpeed
        ),
        isDownloadingMetadata,
        isCheckingFiles,
        progress,
        gameId: downloadId,
        download: updatedDownload,
      } as DownloadProgress;
    } catch {
      return null;
    }
  }

  private static async getDownloadStatus(): Promise<DownloadProgress | null> {
    if (this.usingJsDownloader) {
      return this.getDownloadStatusFromJs();
    }
    return this.getDownloadStatusFromRpc();
  }

  private static async cancelOrphanedDownload(downloadKey: string) {
    if (
      this.orphanedDownloadCandidate?.downloadKey !== downloadKey ||
      this.orphanedDownloadCandidate.generation !== this.startGeneration
    ) {
      this.orphanedDownloadCandidate = {
        downloadKey,
        generation: this.startGeneration,
      };
      return;
    }

    this.orphanedDownloadCandidate = null;

    logger.warn(
      `[DownloadManager] Download entry for ${downloadKey} no longer exists, cancelling orphaned download`
    );

    await this.cancelDownload(downloadKey);
  }

  public static async watchDownloads() {
    const activeDownloadKey = this.downloadingGameId;
    const generation = this.startGeneration;

    // Idle shortcut: with no active download and no disk-space queue
    // there is nothing to supervise, so skip the status round-trips.
    // The 2s tick stays for when a download actually starts.
    if (!activeDownloadKey && !this.queueHeldForDiskSpace) {
      return;
    }

    if (activeDownloadKey) {
      const activeDownload = await downloadsSublevel.get(activeDownloadKey);

      if (!activeDownload) {
        await this.cancelOrphanedDownload(activeDownloadKey);
        return;
      }
    }

    this.orphanedDownloadCandidate = null;

    if (this.queueHeldForDiskSpace) {
      await this.retryQueueHeldForDiskSpace();
    }

    const status = await this.getDownloadStatus();
    if (!status || generation !== this.startGeneration) return;

    const { gameId, progress } = status;
    const [download, game] = await Promise.all([
      downloadsSublevel.get(gameId),
      gamesSublevel.get(gameId),
    ]);

    if (!download || !game || generation !== this.startGeneration) return;

    if (!status.isCheckingFiles && !status.isDownloadingMetadata) {
      const live = status.download
        ? {
            bytesDownloaded: status.download.bytesDownloaded,
            fileSize: status.download.fileSize,
          }
        : undefined;

      if (await this.haltDownloadIfStorageIsFull(download, game, gameId, live))
        return;
    }

    if (generation !== this.startGeneration) return;

    this.sendProgressUpdate(progress, status, game);

    if (
      shouldFinalizeDownload({
        usingJsDownloader: this.usingJsDownloader,
        isCheckingFiles: status.isCheckingFiles,
        isDownloadingMetadata: status.isDownloadingMetadata,
        progress,
        downloadStatus: download.status,
      })
    ) {
      await this.handleDownloadCompletion(download, game, gameId);
    }
  }

  private static async retryQueueHeldForDiskSpace() {
    const now = Date.now();

    if (now - this.lastQueueRetry < DISK_SPACE_CHECK_INTERVAL_MS) return;

    this.lastQueueRetry = now;

    await this.processNextQueuedDownload();
  }

  private static async haltDownloadIfStorageIsFull(
    download: Download,
    game: Game,
    downloadKey: string,
    live?: { bytesDownloaded?: number | null; fileSize?: number | null }
  ) {
    if (download.progress >= 1) return false;

    const now = Date.now();

    if (
      this.lastDiskSpaceCheck?.downloadKey === downloadKey &&
      now - this.lastDiskSpaceCheck.timestamp < DISK_SPACE_CHECK_INTERVAL_MS
    ) {
      return false;
    }

    this.lastDiskSpaceCheck = { downloadKey, timestamp: now };

    const diskSpace = await getDownloadDiskSpace(download, live);

    if (!diskSpace) {
      logger.error(
        `[DownloadManager] Failed to read free space for ${download.downloadPath}`
      );
      return false;
    }

    if (diskSpace.hasEnoughSpace) return false;

    logger.warn(
      `[DownloadManager] Halting ${downloadKey}: ${download.downloadPath} has ${diskSpace.freeBytes} bytes free, ${diskSpace.requiredBytes} needed`
    );

    this.lastDiskSpaceCheck = null;

    await this.pauseDownload(downloadKey);
    WindowManager.sendToAppWindows("on-download-progress", null);

    await downloadsSublevel.put(downloadKey, {
      ...download,
      status: "error",
      queued: false,
      pinnedToHero: false,
      extracting: false,
    });

    const downloads = await downloadsSublevel.values().all();
    const layoutState = await getDownloadLayoutStateRecord();
    await setDownloadLayoutQueues(
      downloads,
      layoutState.queueOrder.filter((id) => id !== downloadKey),
      [
        downloadKey,
        ...layoutState.pausedOrder.filter((id) => id !== downloadKey),
      ]
    );

    WindowManager.sendDownloadsUpdated();
    WindowManager.sendToAppWindows("on-download-halted", game.title);

    await this.processNextQueuedDownload();

    return true;
  }

  private static sendProgressUpdate(
    progress: number,
    status: DownloadProgress,
    game: Game
  ) {
    if (WindowManager.mainWindow) {
      WindowManager.mainWindow.setProgressBar(progress === 1 ? -1 : progress);
    }

    WindowManager.sendToAppWindows(
      "on-download-progress",
      structuredClone({ ...status, game })
    );
  }

  private static async handleDownloadCompletion(
    download: Download,
    game: Game,
    gameId: string
  ) {
    // Real download outcome for the host ranking: this URI just completed.
    // Magnet URIs are ignored by the recorder (no HTTP host).
    void recordDownloadHostSuccess(
      download.uri,
      download.fileSize ?? 0,
      Date.now() - download.timestamp
    ).catch(() => {});

    const userPreferences = await db.get<string, UserPreferences | null>(
      levelKeys.userPreferences,
      { valueEncoding: "json" }
    );

    const shouldSeed = await this.updateDownloadStatus(
      download,
      gameId,
      userPreferences?.seedAfterDownloadComplete
    );

    // Calculate installer size in background
    if (download.folderName) {
      const installerPath = path.join(
        download.downloadPath,
        download.folderName
      );

      getDirectorySize(installerPath).then(async (installerSizeInBytes) => {
        const currentGame = await gamesSublevel.get(gameId);
        if (!currentGame) return;

        await updateGameRecord(gameId, {
          installerSizeInBytes,
        });
      });
    }

    if (download.automaticallyExtract) {
      const shouldPauseSeedingForExtraction =
        shouldSeed && download.downloader === Downloader.Torrent;

      if (shouldPauseSeedingForExtraction) {
        await this.cancelDownload(gameId);

        void this.handleExtraction(download, game).finally(() => {
          this.resumeSeeding(download).catch((error) => {
            logger.error(
              "[DownloadManager] Failed to resume seeding after extraction",
              error
            );
          });
        });
      } else {
        void this.handleExtraction(download, game);
      }
    } else {
      const gameFilesManager = new GameFilesManager(game.shop, game.objectId);
      gameFilesManager.searchAndBindExecutable();
    }

    await this.processNextQueuedDownload();
  }

  private static async updateDownloadStatus(
    download: Download,
    gameId: string,
    shouldSeed?: boolean
  ): Promise<boolean> {
    const shouldExtract = download.automaticallyExtract;
    const isSelectiveTorrent =
      download.downloader === Downloader.Torrent &&
      Array.isArray(download.fileIndices) &&
      download.fileIndices.length > 0;

    if (
      shouldSeed &&
      download.downloader === Downloader.Torrent &&
      !isSelectiveTorrent
    ) {
      await downloadsSublevel.put(gameId, {
        ...download,
        status: "seeding",
        shouldSeed: true,
        queued: false,
        pinnedToHero: false,
        extracting: shouldExtract,
      });
      WindowManager.sendDownloadsUpdated();

      return true;
    } else {
      await downloadsSublevel.put(gameId, {
        ...download,
        status: "complete",
        shouldSeed: false,
        queued: false,
        pinnedToHero: false,
        extracting: shouldExtract,
      });
      WindowManager.sendDownloadsUpdated();
      await this.cancelDownload(gameId);

      return false;
    }
  }

  private static async handleExtraction(download: Download, game: Game) {
    const gameFilesManager = new GameFilesManager(game.shop, game.objectId);
    const extractionPath = download.folderName
      ? path.join(download.downloadPath, download.folderName)
      : null;

    if (!extractionPath || !fs.existsSync(extractionPath)) {
      await gameFilesManager
        .failMissingExtractionSource(extractionPath ?? undefined)
        .catch((error) => {
          logger.error(
            "[DownloadManager] Failed to persist extraction failure state",
            error
          );
        });
      return;
    }

    const extractionStats = fs.statSync(extractionPath);

    if (
      extractionStats.isFile() &&
      FILE_EXTENSIONS_TO_EXTRACT.some((ext) =>
        download.folderName?.toLowerCase().endsWith(ext)
      )
    ) {
      await gameFilesManager.extractDownloadedFile().catch((error) => {
        logger.error(
          "[DownloadManager] Failed to extract downloaded file",
          error
        );
        return gameFilesManager.failExtraction(error).catch((failError) => {
          logger.error(
            "[DownloadManager] Failed to persist extraction failure state",
            failError
          );
        });
      });
    } else if (extractionStats.isDirectory()) {
      await gameFilesManager
        .extractFilesInDirectory(extractionPath)
        .then(async (success) => {
          if (success) {
            await gameFilesManager.setExtractionComplete();
          }
        })
        .catch((error) => {
          logger.error(
            "[DownloadManager] Failed to extract files in directory",
            error
          );
          return gameFilesManager.failExtraction(error).catch((failError) => {
            logger.error(
              "[DownloadManager] Failed to persist extraction failure state",
              failError
            );
          });
        });
    } else if (extractionStats.isFile()) {
      await gameFilesManager
        .handleUnsupportedExtraction(extractionPath, { notify: false })
        .catch((error) => {
          logger.error(
            "[DownloadManager] Failed to handle unsupported extraction format",
            error
          );
        });
    } else {
      await gameFilesManager
        .failExtraction(
          new Error(
            `Invalid extraction source type for "${download.folderName ?? "unknown"}"`
          )
        )
        .catch((error) => {
          logger.error(
            "[DownloadManager] Failed to persist extraction failure state",
            error
          );
        });
    }
  }

  private static async shouldBypassQueueHoldForVerify(
    download: Download
  ): Promise<boolean> {
    if (!isQueueVerifyCandidate(download)) return false;
    const key = levelKeys.game(download.shop, download.objectId);
    const sig = await getQueueVerifySig(
      path.join(download.downloadPath, download.folderName)
    );
    if (!sig) return false;
    const now = Date.now();
    const prev = this.queueVerifyAttempts.get(key);
    if (isVerifyAttemptFresh(prev, sig, now, QUEUE_VERIFY_TTL_MS)) return false;
    recordVerifyAttempt(
      this.queueVerifyAttempts,
      key,
      sig,
      now,
      QUEUE_VERIFY_MAX_ENTRIES
    );
    return true;
  }

  public static clearQueueVerifyAttempt(
    download: Pick<Download, "shop" | "objectId">
  ): void {
    clearVerifyAttempt(
      this.queueVerifyAttempts,
      levelKeys.game(download.shop, download.objectId)
    );
  }

  private static async processNextQueuedDownload() {
    const failure = await withDownloadActivation(() =>
      this.activateNextQueueItem()
    );
    if (failure)
      await this.handleRuntimeDownloadError(
        failure.downloadId,
        failure.error,
        failure.generation
      );
  }

  private static async shouldHoldQueuedDownload(nextItemOnQueue: Download) {
    const diskSpace = await getDownloadDiskSpace(nextItemOnQueue);

    if (diskSpace && !diskSpace.hasEnoughSpace) {
      if (await this.shouldBypassQueueHoldForVerify(nextItemOnQueue)) {
        logger.log(
          `[DownloadManager] Allowing queued ${nextItemOnQueue.shop}:${nextItemOnQueue.objectId} to verify existing files before disk check`
        );
      } else {
        if (!this.queueHeldForDiskSpace) {
          logger.warn(
            `[DownloadManager] Keeping the queue on hold: ${nextItemOnQueue.downloadPath} has ${diskSpace.freeBytes} bytes free, ${diskSpace.requiredBytes} needed`
          );
          WindowManager.sendDownloadsUpdated();
        }

        this.queueHeldForDiskSpace = true;
        return true;
      }
    }
    return false;
  }

  private static async activateNextQueueItem(): Promise<
    { downloadId: string; error: unknown; generation: number } | undefined
  > {
    // Seeding torrents may yield the slot; live HTTP transfers may not.
    if (
      this.downloadingGameId &&
      (this.usingJsDownloader || this.isPreparingDownload)
    )
      return;
    const generation = this.startGeneration;
    const previousDownloadId = this.downloadingGameId;
    const isCurrent = () =>
      this.startGeneration === generation &&
      this.downloadingGameId === previousDownloadId;
    const downloads = await downloadsSublevel.values().all();
    if (downloads.some((download) => download.status === "active"))
      return undefined;
    const layoutState = await getDownloadLayoutStateRecord();
    if (!isCurrent()) return;
    const nextItemOnQueue = getNextQueuedDownloadFromLayout(
      downloads,
      layoutState
    );

    if (nextItemOnQueue) {
      if (await this.shouldHoldQueuedDownload(nextItemOnQueue))
        return undefined;

      this.queueHeldForDiskSpace = false;

      if (!isCurrent()) return;

      const nextDownloadId = levelKeys.game(
        nextItemOnQueue.shop,
        nextItemOnQueue.objectId
      );
      const activeDownload: Download = {
        ...nextItemOnQueue,
        status: "active",
        queued: false,
        pinnedToHero: false,
        extracting: false,
        extractionProgress: 0,
      };

      await downloadsSublevel.put(nextDownloadId, activeDownload);
      WindowManager.sendDownloadsUpdated();

      try {
        await this.resumeDownload(activeDownload);
      } catch (error) {
        return {
          downloadId: nextDownloadId,
          error,
          generation: this.startGeneration,
        };
      }
    } else {
      if (!isCurrent()) return;
      this.queueHeldForDiskSpace = false;
      this.downloadingGameId = null;
      this.usingJsDownloader = false;
      this.jsDownloader = null;
    }
    return undefined;
  }

  private static getErrorMessage(error: unknown) {
    if (error instanceof Error) return error.message;
    if (typeof error === "string") return error;

    try {
      return JSON.stringify(error) ?? "Unknown error";
    } catch {
      return "Unknown error";
    }
  }

  static async handleRuntimeDownloadError(
    downloadId: string,
    error: unknown,
    generation = this.startGeneration
  ) {
    const isCurrent = () =>
      this.startGeneration === generation &&
      (!this.downloadingGameId || this.downloadingGameId === downloadId);
    if (!isCurrent()) {
      const message = this.getErrorMessage(error);
      logger.warn(
        `[DownloadManager] Ignoring stale download error for ${downloadId}: ${message}`
      );
      return;
    }

    const message = this.getErrorMessage(error);
    logger.error(
      `[DownloadManager] Download failed for ${downloadId}: ${message}`,
      error
    );

    if (!isCurrent()) return;

    this.downloadingGameId = null;
    this.isPreparingDownload = false;
    this.usingJsDownloader = false;
    this.jsDownloader = null;
    WindowManager.mainWindow?.setProgressBar(-1);
    WindowManager.sendToAppWindows("on-download-progress", null);

    try {
      const download = await downloadsSublevel.get(downloadId);
      if (!isCurrent()) return;
      if (download) {
        await downloadsSublevel.put(downloadId, {
          ...download,
          status: "error",
          queued: false,
          pinnedToHero: false,
          extracting: false,
        });
        if (!isCurrent()) return;

        const downloads = await downloadsSublevel.values().all();
        if (!isCurrent()) return;
        const layoutState = await getDownloadLayoutStateRecord();
        if (!isCurrent()) return;
        await setDownloadLayoutQueues(
          downloads,
          layoutState.queueOrder.filter((id) => id !== downloadId),
          [
            downloadId,
            ...layoutState.pausedOrder.filter((id) => id !== downloadId),
          ]
        );
      }
    } catch (persistError) {
      logger.error(
        `[DownloadManager] Failed to persist download error for ${downloadId}`,
        persistError
      );
    }

    if (!isCurrent()) return;
    WindowManager.sendDownloadsUpdated();
    await this.processNextQueuedDownload();
  }

  private static seedSizeCache = new Map<
    string,
    { size: number; at: number }
  >();
  private static readonly SEED_SIZE_CACHE_TTL_MS = 60_000;

  /** Drops cached seed sizes for a download so deleted games stop growing the map. */
  private static evictSeedSizeCache(downloadKey: string) {
    const prefix = `${downloadKey}:`;

    for (const cacheKey of this.seedSizeCache.keys()) {
      if (cacheKey.startsWith(prefix)) {
        this.seedSizeCache.delete(cacheKey);
      }
    }
  }

  /**
   * The seed poll runs every 2s. When nothing is seeding, only the first
   * empty result is broadcast — spamming an empty "on-seeding-status"
   * IPC twice a second kept the renderer awake for no reason.
   */
  private static lastSeedPollWasEmpty = false;

  public static async getSeedStatus() {
    let seedStatus: LibtorrentPayload[] = [];

    try {
      seedStatus = await TorrentService.call<LibtorrentPayload[] | []>(
        "seed_status"
      ).then((res) => res.data);
    } catch (error) {
      logger.error("[DownloadManager] Torrent seed status poll failed", error);
      if (!this.lastSeedPollWasEmpty) {
        WindowManager.sendToAppWindows("on-seeding-status", []);
        this.lastSeedPollWasEmpty = true;
      }
      return;
    }

    if (!seedStatus.length) {
      if (!this.lastSeedPollWasEmpty) {
        WindowManager.sendToAppWindows("on-seeding-status", []);
        this.lastSeedPollWasEmpty = true;
      }
      return;
    }

    this.lastSeedPollWasEmpty = false;

    const now = Date.now();

    for (const status of seedStatus) {
      const download = await downloadsSublevel.get(status.gameId);

      if (!download) {
        this.evictSeedSizeCache(status.gameId);
        continue;
      }

      // A full recursive stat walk per seeded torrent per 2s tick is
      // wasted IO; the folder only shrinks when files are deleted.
      const cacheKey = `${status.gameId}:${download.downloadPath}:${status.folderName}`;
      const cached = this.seedSizeCache.get(cacheKey);
      let totalSize: number;
      if (cached && now - cached.at < this.SEED_SIZE_CACHE_TTL_MS) {
        totalSize = cached.size;
      } else {
        totalSize = await getDirSize(
          path.join(download.downloadPath, status.folderName)
        );
        this.seedSizeCache.set(cacheKey, { size: totalSize, at: now });
      }

      if (totalSize < status.fileSize) {
        await this.pauseSeeding(status.gameId);

        await downloadsSublevel.put(status.gameId, {
          ...download,
          status: "paused",
          shouldSeed: false,
          pinnedToHero: false,
          progress:
            status.fileSize > 0
              ? Math.min(totalSize / status.fileSize, 1)
              : download.progress,
        });
        WindowManager.sendDownloadsUpdated();

        WindowManager.sendToAppWindows("on-hard-delete");
      }
    }

    WindowManager.sendToAppWindows("on-seeding-status", seedStatus);
  }

  static async pauseDownload(downloadKey = this.downloadingGameId) {
    if (downloadKey === this.downloadingGameId) {
      this.startGeneration += 1;
      this.preparationController?.abort();
      this.preparationController = null;
    }
    const generation = this.startGeneration;
    const isCurrent = () =>
      this.startGeneration === generation &&
      this.downloadingGameId === downloadKey;
    if (isCurrent() && this.usingJsDownloader && this.jsDownloader) {
      logger.log("[DownloadManager] Pausing JS download");
      const downloader = this.jsDownloader;
      downloader.pauseDownload();
      await downloader.waitForIdle();
      if (!isCurrent() || this.jsDownloader !== downloader) return;

      if (downloadKey)
        await this.persistPausedJsProgress(downloadKey, isCurrent);
    } else if (downloadKey) {
      await TorrentService.call("action", {
        action: "pause",
        game_id: downloadKey,
      } as PauseDownloadPayload).catch(() => {});
    }

    if (isCurrent()) {
      WindowManager.mainWindow?.setProgressBar(-1);
      this.downloadingGameId = null;
    }
  }

  private static async persistPausedJsProgress(
    downloadKey: string,
    isCurrent: () => boolean
  ) {
    const status = await this.getDownloadStatusFromJs();
    if (!isCurrent()) return;
    const download = await downloadsSublevel.get(downloadKey);
    if (!isCurrent()) return;
    if (status?.download && download) {
      await downloadsSublevel.put(downloadKey, {
        ...download,
        bytesDownloaded: status.download.bytesDownloaded,
        progress: status.download.progress,
        folderName: status.download.folderName,
        fileSize: status.download.fileSize,
      });
    }
  }

  static async resumeDownload(download: Download, signal?: AbortSignal) {
    return this.startDownload(download, signal);
  }

  static async cancelDownload(downloadKey = this.downloadingGameId) {
    const isActiveDownload = downloadKey === this.downloadingGameId;

    if (downloadKey) {
      this.evictSeedSizeCache(downloadKey);
    }

    if (isActiveDownload) {
      // Invalidate any in-flight startDownload preparation for this slot so a
      // late-resolving prepare cannot spawn a downloader after cancellation.
      this.startGeneration += 1;
      this.preparationController?.abort();
      this.preparationController = null;
      const generation = this.startGeneration;
      const isCurrent = () =>
        this.startGeneration === generation &&
        this.downloadingGameId === downloadKey;

      if (this.usingJsDownloader && this.jsDownloader) {
        logger.log("[DownloadManager] Cancelling JS download");
        const downloader = this.jsDownloader;
        if (downloader.getDownloadStatus()?.status !== "complete") {
          downloader.pauseDownload();
        }
        await downloader.waitForIdle();
        if (!isCurrent() || this.jsDownloader !== downloader) return;
        downloader.cancelDownload();
        this.jsDownloader = null;
        this.usingJsDownloader = false;
      } else {
        await TorrentService.call("action", {
          action: "cancel",
          game_id: downloadKey,
        }).catch((err) => logger.error("Failed to cancel game download", err));
      }

      if (!isCurrent()) return;
      WindowManager.mainWindow?.setProgressBar(-1);
      WindowManager.sendToAppWindows("on-download-progress", null);
      this.downloadingGameId = null;
      this.isPreparingDownload = false;
      this.usingJsDownloader = false;
    } else if (downloadKey) {
      await TorrentService.call("action", {
        action: "cancel",
        game_id: downloadKey,
      }).catch((err) => logger.error("Failed to cancel game download", err));
    }
  }

  static async resumeSeeding(download: Download) {
    await TorrentService.call("action", {
      action: "resume_seeding",
      game_id: levelKeys.game(download.shop, download.objectId),
      url: download.uri,
      save_path: download.downloadPath,
      trackers: download.customTrackers,
    });
  }

  static async pauseSeeding(downloadKey: string) {
    await TorrentService.call("action", {
      action: "pause_seeding",
      game_id: downloadKey,
    });
  }

  private static async getJsDownloadOptions(
    download: Download,
    signal?: AbortSignal
  ): Promise<JsDownloadOptions | null> {
    const resumingFilename = download.folderName || undefined;

    switch (download.downloader) {
      case Downloader.Gofile:
        return this.getGofileDownloadOptions(download, resumingFilename);
      case Downloader.PixelDrain:
        return this.getPixelDrainDownloadOptions(download, resumingFilename);
      case Downloader.Datanodes:
        return this.getDatanodesDownloadOptions(
          download,
          resumingFilename,
          signal
        );
      case Downloader.FuckingFast:
        return this.getFuckingFastDownloadOptions(download, resumingFilename);
      case Downloader.Mediafire:
        return this.getMediafireDownloadOptions(download, resumingFilename);
      case Downloader.Hydra:
        throw new Error(DownloadError.NotCachedOnHydra);
      case Downloader.Rootz:
        return this.getRootzDownloadOptions(download, resumingFilename);
      case Downloader.ArchiveOrg:
        return this.getArchiveOrgDownloadOptions(download, resumingFilename);
      case Downloader.VikingFile:
        return this.getVikingFileDownloadOptions(download, resumingFilename);
      default:
        return null;
    }
  }

  private static async getGofileDownloadOptions(
    download: Download,
    resumingFilename?: string
  ) {
    const { id, password } = this.parseGofileUri(download.uri);
    if (!id) {
      throw new Error("Invalid gofile URL");
    }

    const { url, headers } = await this.resolveGofileDownload(id, password);

    const filename = this.resolveFilename(resumingFilename, download.uri, url);
    return this.buildDownloadOptions(
      url,
      download.downloadPath,
      filename,
      headers
    );
  }

  private static async resolveGofileDownload(
    id: string,
    password?: string
  ): Promise<{
    url: string;
    headers?: Record<string, string>;
  }> {
    try {
      const downloadLink = await GofileApi.getDownloadLink(id, password);
      await GofileApi.checkDownloadUrl(downloadLink);
      const token = await GofileApi.authorize();

      logger.log(
        `[DownloadManager] GoFile download ${id} will use the official downloader`
      );

      return {
        url: downloadLink,
        headers: { Cookie: `accountToken=${token}` },
      };
    } catch (error) {
      logger.warn(
        `[DownloadManager] Official GoFile downloader failed for ${id}; checking alternate CDN`,
        error
      );

      const alternateCdnDownloadLink =
        await GofileApi.getAlternateCdnDownloadLinkIfAvailable(id);

      if (!alternateCdnDownloadLink) {
        throw error;
      }

      logger.log(
        `[DownloadManager] GoFile download ${id} will use alternate CDN`
      );

      return { url: alternateCdnDownloadLink };
    }
  }

  private static async getPixelDrainDownloadOptions(
    download: Download,
    resumingFilename?: string
  ) {
    const downloadUrl = await PixelDrainApi.unlock(download.uri);
    const filename = this.resolveFilename(
      resumingFilename,
      download.uri,
      downloadUrl
    );
    return this.buildDownloadOptions(
      downloadUrl,
      download.downloadPath,
      filename
    );
  }

  private static async getDatanodesDownloadOptions(
    download: Download,
    resumingFilename?: string,
    signal?: AbortSignal
  ) {
    const { url: downloadUrl, headers } = await DatanodesApi.getDownloadOptions(
      download.uri,
      signal
    );
    const filename = this.resolveFilename(
      resumingFilename,
      download.uri,
      downloadUrl
    );
    return this.buildDownloadOptions(
      downloadUrl,
      download.downloadPath,
      filename,
      headers
    );
  }

  private static async getFuckingFastDownloadOptions(
    download: Download,
    resumingFilename?: string
  ) {
    logger.log(
      `[DownloadManager] Processing FuckingFast download for URI: ${download.uri}`
    );
    const directUrl = await FuckingFastApi.getDirectLink(download.uri);
    const filename = this.resolveFilename(
      resumingFilename,
      download.uri,
      directUrl
    );
    return this.buildDownloadOptions(
      directUrl,
      download.downloadPath,
      filename
    );
  }

  private static async getMediafireDownloadOptions(
    download: Download,
    resumingFilename?: string
  ) {
    const downloadUrl = await MediafireApi.getDownloadUrl(download.uri);
    const filename = this.resolveFilename(
      resumingFilename,
      download.uri,
      downloadUrl
    );
    return this.buildDownloadOptions(
      downloadUrl,
      download.downloadPath,
      filename
    );
  }

  private static async getArchiveOrgDownloadOptions(
    download: Download,
    resumingFilename?: string
  ) {
    const resolvedFile = resolveArchiveOrgFile(download.uri);
    if (!resolvedFile) throw new Error(DownloadError.ArchiveOrgInvalidFileUrl);

    return this.buildDownloadOptions(
      resolvedFile.url,
      download.downloadPath,
      resumingFilename ?? this.sanitizeFilename(resolvedFile.filename)
    );
  }

  private static async getRootzDownloadOptions(
    download: Download,
    resumingFilename?: string
  ) {
    const downloadUrl = await RootzApi.getDownloadUrl(download.uri);
    const filename = this.resolveFilename(
      resumingFilename,
      download.uri,
      downloadUrl
    );
    return this.buildDownloadOptions(
      downloadUrl,
      download.downloadPath,
      filename
    );
  }

  private static async getVikingFileDownloadOptions(
    download: Download,
    resumingFilename?: string
  ) {
    logger.log(
      `[DownloadManager] Processing VikingFile download for URI: ${download.uri}`
    );
    const downloadUrl = await VikingFileApi.getDownloadUrl(download.uri);
    const filename = this.resolveFilename(
      resumingFilename,
      download.uri,
      downloadUrl
    );
    return this.buildDownloadOptions(
      downloadUrl,
      download.downloadPath,
      filename
    );
  }

  private static async getDownloadPayload(
    download: Download,
    signal?: AbortSignal
  ) {
    const downloadId = levelKeys.game(download.shop, download.objectId);

    switch (download.downloader) {
      case Downloader.Gofile: {
        const { id, password } = this.parseGofileUri(download.uri);
        if (!id) {
          throw new Error("Invalid gofile URL");
        }

        const { url, headers } = await this.resolveGofileDownload(id, password);
        const payload = {
          action: "start" as const,
          game_id: downloadId,
          url,
          save_path: download.downloadPath,
          allow_multiple_connections: true,
          connections_limit: 8,
        };

        if (headers?.Cookie) {
          return {
            ...payload,
            header: `Cookie: ${headers.Cookie}`,
          };
        }

        return payload;
      }
      case Downloader.PixelDrain: {
        const downloadUrl = await PixelDrainApi.unlock(download.uri);

        return {
          action: "start",
          game_id: downloadId,
          url: downloadUrl,
          save_path: download.downloadPath,
        };
      }
      case Downloader.Datanodes: {
        const downloadUrl = await DatanodesApi.getDownloadUrl(
          download.uri,
          signal
        );
        return {
          action: "start",
          game_id: downloadId,
          url: downloadUrl,
          save_path: download.downloadPath,
        };
      }
      case Downloader.FuckingFast: {
        logger.log(
          `[DownloadManager] Processing FuckingFast download for URI: ${download.uri}`
        );
        try {
          const directUrl = await FuckingFastApi.getDirectLink(download.uri);
          logger.log(`[DownloadManager] FuckingFast direct URL obtained`);
          return this.createDownloadPayload(
            directUrl,
            download.uri,
            downloadId,
            download.downloadPath
          );
        } catch (error) {
          logger.error(
            `[DownloadManager] Error processing FuckingFast download:`,
            error
          );
          throw error;
        }
      }
      case Downloader.Mediafire: {
        const downloadUrl = await MediafireApi.getDownloadUrl(download.uri);
        return {
          action: "start",
          game_id: downloadId,
          url: downloadUrl,
          save_path: download.downloadPath,
        };
      }
      case Downloader.Torrent: {
        const hasSelectedFileIndices =
          Array.isArray(download.fileIndices) &&
          download.fileIndices.length > 0;

        return {
          action: "start",
          game_id: downloadId,
          url: download.uri,
          save_path: download.downloadPath,
          file_indices: hasSelectedFileIndices
            ? download.fileIndices
            : undefined,
          metadata_timeout_ms: hasSelectedFileIndices
            ? SELECTIVE_TORRENT_METADATA_TIMEOUT_MS
            : undefined,
          trackers: download.customTrackers,
        };
      }
      case Downloader.Hydra: {
        throw new Error(DownloadError.NotCachedOnHydra);
      }
      case Downloader.Rootz: {
        const downloadUrl = await RootzApi.getDownloadUrl(download.uri);
        return {
          action: "start",
          game_id: downloadId,
          url: downloadUrl,
          save_path: download.downloadPath,
        };
      }
      case Downloader.VikingFile: {
        logger.log(
          `[DownloadManager] Processing VikingFile download for URI: ${download.uri}`
        );
        try {
          const downloadUrl = await VikingFileApi.getDownloadUrl(download.uri);
          logger.log(`[DownloadManager] VikingFile direct URL obtained`);
          return {
            action: "start",
            game_id: downloadId,
            url: downloadUrl,
            save_path: download.downloadPath,
            header: `User-Agent: ${browserUserAgent}`,
          };
        } catch (error) {
          logger.error(
            `[DownloadManager] Error processing VikingFile download:`,
            error
          );
          throw error;
        }
      }
      default:
        return undefined;
    }
  }

  static async validateDownloadUrl(
    download: Download,
    signal?: AbortSignal
  ): Promise<void> {
    signal?.throwIfAborted();
    if (!this.isHttpDownloader(download.downloader)) return;

    const downloadId = levelKeys.game(download.shop, download.objectId);
    this.preparedJsDownloads.delete(downloadId);

    const options = await this.getJsDownloadOptions(download, signal);
    if (!options) {
      throw new Error("Failed to validate download URL");
    }

    if (
      "totalSize" in options &&
      typeof options.totalSize === "number" &&
      options.totalSize > 0
    ) {
      download.fileSize = options.totalSize;
      download.selectedFilesSize = options.totalSize;
    }

    signal?.throwIfAborted();
    await this.validateJsDownloadResponse(options, signal);
    signal?.throwIfAborted();

    this.prunePreparedJsDownloads();
    this.preparedJsDownloads.set(downloadId, {
      uri: download.uri,
      resolvedAt: Date.now(),
      options,
    });
  }

  private static prunePreparedJsDownloads() {
    for (const [key, prepared] of this.preparedJsDownloads) {
      if (Date.now() - prepared.resolvedAt > this.PREPARED_JS_DOWNLOAD_TTL_MS) {
        this.preparedJsDownloads.delete(key);
      }
    }
  }

  private static takePreparedJsDownload(
    download: Download,
    downloadId: string
  ): JsDownloadOptions | null {
    const prepared = this.preparedJsDownloads.get(downloadId);
    if (!prepared) return null;

    this.preparedJsDownloads.delete(downloadId);

    if (prepared.uri !== download.uri) return null;
    if (Date.now() - prepared.resolvedAt > this.PREPARED_JS_DOWNLOAD_TTL_MS) {
      return null;
    }

    return prepared.options;
  }

  private static buildPreflightHeaders(
    base?: Record<string, string>
  ): Record<string, string> {
    const headers: Record<string, string> = { ...base };

    const hasUserAgentHeader = Object.keys(headers).some(
      (key) => key.toLowerCase() === "user-agent"
    );
    if (!hasUserAgentHeader) {
      headers["User-Agent"] = browserUserAgent;
    }

    const hasAcceptEncoding = Object.keys(headers).some(
      (key) => key.toLowerCase() === "accept-encoding"
    );
    if (!hasAcceptEncoding) {
      headers["Accept-Encoding"] = "identity";
    }

    const hasRange = Object.keys(headers).some(
      (key) => key.toLowerCase() === "range"
    );
    if (!hasRange) {
      headers["Range"] = "bytes=0-0";
    }

    return headers;
  }

  private static async runPreflightAttempt(
    url: string,
    headers: Record<string, string>,
    attempt: number,
    maxAttempts: number,
    signal?: AbortSignal
  ): Promise<"done" | "retry"> {
    const controller = new AbortController();
    const timeoutId = setTimeout(
      () => controller.abort(),
      PREFLIGHT_TIMEOUT_MS
    );

    try {
      const response = await fetch(url, {
        method: "GET",
        headers,
        signal: signal
          ? AbortSignal.any([signal, controller.signal])
          : controller.signal,
      });
      const contentType = response.headers.get("content-type") ?? "unknown";
      const contentLength = response.headers.get("content-length") ?? "unknown";

      logger.log(
        `[DownloadManager] Preflight response status=${response.status} content-type=${contentType} content-length=${contentLength}`
      );

      await response.body?.cancel().catch(() => undefined);

      if (response.status === 416) {
        logger.log(
          "[DownloadManager] Preflight range was rejected but the link resolved; allowing the download to start"
        );
        return "done";
      }

      if (isRetryableHttpStatus(response.status)) {
        if (attempt < maxAttempts) {
          logger.log(
            `[DownloadManager] Preflight got transient HTTP ${response.status}; retrying (${attempt}/${maxAttempts})`
          );
          return "retry";
        }

        logger.warn(
          `[DownloadManager] Preflight still HTTP ${response.status} after ${maxAttempts} attempts; allowing the download to start and retry`
        );
        return "done";
      }

      if (response.status >= 400) {
        throw new Error(
          `The download link is not available (HTTP ${response.status}).`
        );
      }

      if (
        contentType.includes("text/html") ||
        contentType.includes("application/xhtml")
      ) {
        throw new Error(DownloadError.DownloadLinkReturnedWebPage);
      }

      return "done";
    } catch (error) {
      signal?.throwIfAborted();
      if (error instanceof Error && error.name === "AbortError") {
        throw new Error("Download URL validation timed out");
      }

      logger.error(
        `[DownloadManager] Preflight request failed: ${describeErrorCause(error)}`
      );

      throw error;
    } finally {
      clearTimeout(timeoutId);
    }
  }

  private static async validateJsDownloadResponse(
    options: {
      url: string;
      headers?: Record<string, string>;
    },
    signal?: AbortSignal
  ) {
    await this.validatePreflightAttempt(
      options.url,
      this.buildPreflightHeaders(options.headers),
      signal
    );
  }

  private static async validatePreflightAttempt(
    url: string,
    headers: Record<string, string>,
    signal?: AbortSignal,
    attempt = 1
  ): Promise<void> {
    const verdict = await this.runPreflightAttempt(
      url,
      headers,
      attempt,
      PREFLIGHT_MAX_ATTEMPTS,
      signal
    );
    if (verdict === "done") return;
    await sleep(PREFLIGHT_RETRY_DELAY_MS * attempt, undefined, { signal });
    if (attempt < PREFLIGHT_MAX_ATTEMPTS)
      await this.validatePreflightAttempt(url, headers, signal, attempt + 1);
  }

  private static isCurrentStart(
    downloadId: string,
    generation: number,
    signal?: AbortSignal
  ) {
    return (
      !signal?.aborted &&
      this.downloadingGameId === downloadId &&
      this.startGeneration === generation
    );
  }

  private static async startSingleJsDownload(
    download: Download,
    downloadId: string,
    myGeneration: number,
    signal: AbortSignal,
    preparedOptions: JsDownloadOptions | null
  ) {
    const options =
      preparedOptions ?? (await this.getJsDownloadOptions(download, signal));

    if (!options) {
      throw new Error("Failed to get download options for JS downloader");
    }

    if (!this.isCurrentStart(downloadId, myGeneration, signal)) {
      logger.log(
        "[DownloadManager] Download was superseded during preparation; aborting start"
      );
      return;
    }

    this.jsDownloader = new JsHttpDownloader();
    this.jsDownloader.setMaxDownloadSpeedBytesPerSecond(
      this.maxDownloadSpeedBytesPerSecond
    );
    this.isPreparingDownload = false;

    this.logResolvedUrl(options.url);
    this.jsDownloader
      .startDownload({ ...options, resourceId: download.uri })
      .catch((err) =>
        this.reportRuntimeDownloadError(downloadId, err, myGeneration)
      );
  }

  private static async reportRuntimeDownloadError(
    downloadId: string,
    error: unknown,
    generation: number
  ) {
    try {
      await this.handleRuntimeDownloadError(downloadId, error, generation);
    } catch (error_) {
      logger.error(
        `[DownloadManager] Failed to handle download error for ${downloadId}`,
        error_
      );
    }
  }

  private static async startHttpDownload(
    download: Download,
    downloadId: string,
    myGeneration: number,
    signal: AbortSignal
  ) {
    logger.log("[DownloadManager] Using JS HTTP downloader");
    const preparedOptions = this.takePreparedJsDownload(download, downloadId);
    this.downloadingGameId = downloadId;
    this.isPreparingDownload = true;
    this.usingJsDownloader = true;
    try {
      await this.startSingleJsDownload(
        download,
        downloadId,
        myGeneration,
        signal,
        preparedOptions
      );
      // An aborted manifest lookup can return without ever creating a downloader.
      if (this.isPreparingDownload) signal.throwIfAborted();
    } catch (error) {
      if (this.startGeneration !== myGeneration) return;
      this.isPreparingDownload = false;
      this.usingJsDownloader = false;
      this.downloadingGameId = null;
      throw error;
    }
  }

  private static async cancelStaleTorrent(downloadId: string) {
    const wasReplacedBySameGame = this.downloadingGameId === downloadId;

    if (!wasReplacedBySameGame) {
      await TorrentService.call("action", {
        action: "cancel",
        game_id: downloadId,
      }).catch((error) => {
        logger.error(
          "[DownloadManager] Failed to cancel stale torrent download",
          error
        );
      });
    }
  }

  private static async startTorrentDownload(
    download: Download,
    downloadId: string,
    myGeneration: number,
    signal: AbortSignal
  ) {
    logger.log("[DownloadManager] Using native libtorrent downloader");
    const payload = await this.getDownloadPayload(download, signal);
    signal.throwIfAborted();
    const isSelectiveTorrentStart =
      download.downloader === Downloader.Torrent &&
      Array.isArray(download.fileIndices) &&
      download.fileIndices.length > 0;

    const previousDownloadingGameId = this.downloadingGameId;
    const previousIsPreparingDownload = this.isPreparingDownload;
    const previousUsingJsDownloader = this.usingJsDownloader;

    this.downloadingGameId = downloadId;
    this.isPreparingDownload = true;
    this.usingJsDownloader = false;

    if (payload?.url) {
      this.logResolvedUrl(payload.url);
    }

    try {
      await TorrentService.call("action", payload, {
        timeout: isSelectiveTorrentStart
          ? SELECTIVE_TORRENT_START_TIMEOUT_MS
          : TORRENT_START_TIMEOUT_MS,
      });

      const downloadWasCancelledOrReplaced =
        this.downloadingGameId !== downloadId ||
        this.startGeneration !== myGeneration;

      if (downloadWasCancelledOrReplaced) {
        await this.cancelStaleTorrent(downloadId);
        return;
      }

      this.isPreparingDownload = false;
    } catch (error) {
      if (
        this.downloadingGameId === downloadId &&
        this.startGeneration === myGeneration
      ) {
        this.downloadingGameId = previousDownloadingGameId;
        this.isPreparingDownload = previousIsPreparingDownload;
        this.usingJsDownloader = previousUsingJsDownloader;
      }

      throw error;
    }
  }

  static async startDownload(download: Download, externalSignal?: AbortSignal) {
    externalSignal?.throwIfAborted();
    const isHttp = this.isHttpDownloader(download.downloader);
    const downloadId = levelKeys.game(download.shop, download.objectId);

    this.queueHeldForDiskSpace = false;

    // The generation token lets a concurrent cancel/restart for the same id
    // invalidate this in-flight preparation before it spawns a downloader.
    const myGeneration = ++this.startGeneration;
    this.preparationController?.abort();
    this.preparationController = new AbortController();
    const signal = externalSignal
      ? AbortSignal.any([externalSignal, this.preparationController.signal])
      : this.preparationController.signal;

    if (isHttp) {
      await this.startHttpDownload(download, downloadId, myGeneration, signal);
    } else {
      await this.startTorrentDownload(
        download,
        downloadId,
        myGeneration,
        signal
      );
    }
  }
}
