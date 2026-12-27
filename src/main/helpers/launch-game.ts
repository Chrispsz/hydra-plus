import { Notification, shell } from "electron";
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import i18n from "i18next";
import { GameShop, type Game, type UserPreferences } from "@types";
import { db, gamesSublevel, levelKeys } from "@main/level";
import { updateGameExecutablePath } from "./update-executable-path";
import {
  clearCloudSaveLaunchGuardPersisted,
  canRunAutomaticCloudSaveSync,
  canCreateCloudSaveUploadGuard,
  createPendingCloudSaveCustomPathApproval,
  getCloudSaveGameContext,
  rotateCloudSavePrefixGeneration,
  runAutomaticCloudSaveSyncDetailed,
  runWithCloudSaveLaunchGate,
  setCloudSaveLaunchGuardPersisted,
  shouldBlockGameLaunchForCloudSave,
} from "@main/services/cloud-save";
import {
  WindowManager,
  logger,
  Umu,
  ProtonRunner,
  ProtonManager,
  isValidProtonForDirectLaunch,
  PowerSaveBlockerManager,
  Wine,
  NativeAddon,
  launchedGamePids,
} from "@main/services";
import { updateGameRecord } from "@main/services/game-record-updater";
import { isGameRunning } from "@main/services/game-running-state";
import { dispatchSteamProtocolLaunch } from "@main/services/steam-integration/steam-protocol-launch-dispatch";
import {
  ensureOnlineFixRuntimeReady,
  ensureSteamClientRunning,
  findSteamRuntimeEntryPoint,
  getOnlineFixLaunchEnv,
  getWindowsOnlineFixLaunchEnv,
  prepareOnlineFixGameFolder,
} from "@main/services/online-fix";
import { resolveSteamProtocolLaunch } from "@main/services/steam-integration/steam-protocol-launch";
import { CommonRedistManager } from "@main/services/common-redist-manager";
import { parseExecutablePath } from "../events/helpers/parse-executable-path";
import { isGamemodeAvailable } from "./is-gamemode-available";
import { isMangohudAvailable } from "./is-mangohud-available";
import { resolveLaunchCommand } from "./resolve-launch-command";
import {
  buildWindowsBatchCommand,
  isWindowsBatchFile,
} from "./windows-batch-command";
import { terminateStaleProcesses } from "./compat-process-kill";
import {
  releaseLaunchSlot,
  shouldSkipStaleCompatibilityCleanup,
  tryAcquireLaunchSlot,
} from "./launch-guard";

export interface LaunchGameOptions {
  shop: GameShop;
  objectId: string;
  executablePath: string;
  launchOptions?: string | null;
}

const LAUNCH_DELAY_IN_MS = 2_000;

/** Launch pipelines currently in flight, keyed by gameKey → started at. */
const activeGameLaunches = new Map<string, number>();
/** Timestamp of the last COMPLETED launch pipeline, keyed by gameKey. */
const recentGameLaunches = new Map<string, number>();

const isWindowsExecutable = (executablePath: string) =>
  path.extname(executablePath).toLowerCase() === ".exe";

const ensureExecutablePermission = (executablePath: string) => {
  try {
    const currentMode = fs.statSync(executablePath).mode;
    const hasOwnerExecuteBit = (currentMode & 0o100) !== 0;

    if (!hasOwnerExecuteBit) {
      fs.chmodSync(executablePath, currentMode | 0o100);
    }
  } catch (error) {
    logger.warn("Failed to ensure executable permission", {
      executablePath,
      error,
    });
  }
};

const launchNatively = (
  executablePath: string,
  launchOptions?: string | null,
  useMangohud = false,
  useGamemode = false,
  extraEnv?: Record<string, string> | null
): number | null => {
  const workingDirectory = path.dirname(executablePath);
  const resolvedLaunchCommand = resolveLaunchCommand({
    baseCommand: executablePath,
    launchOptions,
    wrapperCommands: [
      ...(useGamemode ? ["gamemoderun"] : []),
      ...(useMangohud ? ["mangohud"] : []),
    ],
  });

  const hasExtraEnv = !!extraEnv && Object.keys(extraEnv).length > 0;

  if (process.platform === "linux") {
    ensureExecutablePermission(executablePath);
  } else if (
    !hasExtraEnv &&
    resolvedLaunchCommand.command === executablePath &&
    resolvedLaunchCommand.args.length === 0 &&
    Object.keys(resolvedLaunchCommand.env).length === 0
  ) {
    shell.openPath(executablePath);
    return null;
  }

  if (
    process.platform === "win32" &&
    isWindowsBatchFile(resolvedLaunchCommand.command)
  ) {
    const processRef = spawn(
      buildWindowsBatchCommand(
        resolvedLaunchCommand.command,
        resolvedLaunchCommand.args
      ),
      {
        shell: true,
        detached: true,
        stdio: "ignore",
        cwd: workingDirectory,
        env: {
          ...process.env,
          ...(extraEnv ?? {}),
          ...resolvedLaunchCommand.env,
        },
      }
    );

    processRef.on("error", (error) => {
      logger.error("Failed to launch game", error);
    });

    processRef.unref();

    return processRef.pid ?? null;
  }

  const processRef = spawn(
    resolvedLaunchCommand.command,
    resolvedLaunchCommand.args,
    {
      shell: false,
      detached: true,
      stdio: "ignore",
      cwd: workingDirectory,
      env: {
        ...process.env,
        ...(extraEnv ?? {}),
        ...resolvedLaunchCommand.env,
      },
    }
  );

  processRef.on("error", (error) => {
    logger.error("Failed to launch game", error);
  });

  processRef.unref();

  return processRef.pid ?? null;
};

const launchWithWine = async (
  executablePath: string,
  launchOptions?: string | null,
  useMangohud = false,
  useGamemode = false,
  winePrefixPath?: string | null,
  extraEnv?: Record<string, string>
): Promise<boolean> => {
  const workingDirectory = path.dirname(executablePath);
  const resolvedLaunchCommand = resolveLaunchCommand({
    baseCommand: "wine",
    baseArgs: [executablePath],
    launchOptions,
    wrapperCommands: [
      ...(useGamemode ? ["gamemoderun"] : []),
      ...(useMangohud ? ["mangohud"] : []),
    ],
  });

  return await new Promise<boolean>((resolve) => {
    const processRef = spawn(
      resolvedLaunchCommand.command,
      resolvedLaunchCommand.args,
      {
        shell: false,
        detached: true,
        stdio: "ignore",
        cwd: workingDirectory,
        env: {
          ...process.env,
          ...(extraEnv ?? {}),
          ...(winePrefixPath ? { WINEPREFIX: winePrefixPath } : {}),
          ...resolvedLaunchCommand.env,
        },
      }
    );

    processRef.once("spawn", () => {
      processRef.unref();
      resolve(true);
    });

    processRef.once("error", (error) => {
      logger.error("Failed to launch game with Wine", error);
      resolve(false);
    });
  });
};

interface LinuxCompatibilityLaunchContext {
  protonPath: string | null;
  winePrefixPath: string | null;
}

const isValidWinePrefix = (winePrefixPath: string | null) => {
  if (!winePrefixPath) return false;

  try {
    return Wine.validatePrefix(winePrefixPath);
  } catch {
    return false;
  }
};

const resolveProtonPathForLaunch = async (
  gameProtonPath?: string | null
): Promise<string | null> => {
  if (gameProtonPath && Umu.isValidProtonPath(gameProtonPath)) {
    return gameProtonPath;
  }

  const userPreferences = await db
    .get<string, UserPreferences | null>(levelKeys.userPreferences, {
      valueEncoding: "json",
    })
    .catch(() => null);

  const defaultProtonPath = userPreferences?.defaultProtonPath;

  if (defaultProtonPath && Umu.isValidProtonPath(defaultProtonPath)) {
    return defaultProtonPath;
  }

  return null;
};

interface CloudSavePrefixPreparationResult {
  winePrefixPath: string | null;
  readyForRestore: boolean;
  safeForUpload: boolean;
  generationOverride?: Awaited<
    ReturnType<typeof rotateCloudSavePrefixGeneration>
  >;
}

const prepareWinePrefixIfNeeded = async (
  context: LinuxCompatibilityLaunchContext,
  objectId: string,
  prefixWasReadyForRestore: boolean
) => {
  if (prefixWasReadyForRestore) return false;

  // umu-run is the primary bootstrap for EVERY Proton: it runs the selected
  // tool inside the Steam Linux Runtime container (pressure-vessel), which
  // Proton 8+/GE/CachyOS builds are compiled against. Direct Proton stays
  // as an emergency fallback for hosts without a usable umu runtime.
  try {
    await Umu.preparePrefix({
      winePrefixPath: context.winePrefixPath!,
      protonPath: context.protonPath,
      gameId: objectId,
    });
    return false;
  } catch (error) {
    logger.warn("umu prefix preparation failed, trying direct Proton", {
      errorName: error instanceof Error ? error.name : "UnknownError",
      errorMessage: error instanceof Error ? error.message : "Unknown error",
    });
  }

  if (isValidProtonForDirectLaunch(context.protonPath)) {
    try {
      await ProtonRunner.preparePrefix({
        winePrefixPath: context.winePrefixPath!,
        protonPath: context.protonPath,
        gameId: objectId,
      });
      logger.info("[Cloud Save] Prefix prepared with direct Proton", {
        objectId,
        protonPath: context.protonPath,
      });
      return false;
    } catch (error) {
      logger.warn(
        "Direct Proton prefix preparation failed, giving up on bootstrap",
        {
          errorName: error instanceof Error ? error.name : "UnknownError",
          errorMessage:
            error instanceof Error ? error.message : "Unknown error",
        }
      );
    }
  }

  return true;
};

const prepareCompatibilityPrefixForCloudSave = async (
  context: LinuxCompatibilityLaunchContext,
  objectId: string
): Promise<CloudSavePrefixPreparationResult> => {
  const winePrefixPath = context.winePrefixPath;
  if (!winePrefixPath) {
    return {
      winePrefixPath: null,
      readyForRestore: false,
      safeForUpload: false,
    };
  }

  const prefixWasValid = isValidWinePrefix(winePrefixPath);
  const prefixWasReadyForRestore =
    prefixWasValid && Wine.isPrefixReadyForRestore(winePrefixPath);
  const preparationFailed = await prepareWinePrefixIfNeeded(
    context,
    objectId,
    prefixWasReadyForRestore
  );

  const canonicalWinePrefixPath =
    (await Wine.resolvePrefixPath(winePrefixPath)) ?? winePrefixPath;
  const prefixValid = isValidWinePrefix(canonicalWinePrefixPath);
  const wineProfiles = prefixValid
    ? Wine.getPrefixUserProfiles(canonicalWinePrefixPath)
    : [];
  const readyForRestore = prefixValid && wineProfiles.length > 0;

  logger.info("[Cloud Save] Wine prefix preparation result", {
    objectId,
    requestedWinePrefixPath: winePrefixPath,
    canonicalWinePrefixPath,
    prefixValid,
    wineProfiles,
    readyForRestore,
    preparationFailed,
  });

  if (!readyForRestore) {
    return {
      winePrefixPath: canonicalWinePrefixPath,
      readyForRestore: false,
      safeForUpload: false,
    };
  }

  if (prefixWasReadyForRestore) {
    return {
      winePrefixPath: canonicalWinePrefixPath,
      readyForRestore: true,
      safeForUpload: !preparationFailed,
    };
  }

  const generationOverride = await rotateCloudSavePrefixGeneration(
    canonicalWinePrefixPath
  ).catch((error: unknown) => {
    logger.error("Failed to rotate cloud save prefix generation", {
      errorName: error instanceof Error ? error.name : "UnknownError",
      errorMessage: error instanceof Error ? error.message : "Unknown error",
    });
    return undefined;
  });

  return {
    winePrefixPath: canonicalWinePrefixPath,
    readyForRestore: true,
    safeForUpload: !preparationFailed && generationOverride?.durable === true,
    generationOverride,
  };
};

const STALE_COMPAT_GRACE_PERIOD_MS = 5_000;

const cleanupStaleCompatibilityProcesses = async (
  shop: GameShop,
  objectId: string,
  winePrefixPath: string | null
) => {
  if (process.platform !== "linux" || !winePrefixPath) return;

  // The running/recent skip rules live in launch-guard.ts (with the
  // rationale); the result decides whether to log and which skip reason
  // the log carries.
  const gameRunning = isGameRunning(objectId, shop);
  const gameKey = levelKeys.game(shop, objectId);
  const lastLaunchAt = recentGameLaunches.get(gameKey);

  if (
    shouldSkipStaleCompatibilityCleanup({
      gameRunning,
      lastLaunchAt,
      now: Date.now(),
    })
  ) {
    if (gameRunning) {
      logger.info("Skipping stale compatibility cleanup: game is running", {
        shop,
        objectId,
      });
      return;
    }

    logger.info(
      "Skipping stale compatibility cleanup: a launch just finished",
      { shop, objectId }
    );
    return;
  }

  const defaultPrefixPath = await Wine.resolvePrefixPath(
    Wine.getDefaultPrefixPathForGame(objectId)
  );
  if (defaultPrefixPath !== winePrefixPath) return;

  const processes = await NativeAddon.listProcesses();

  const stalePids = processes
    .filter((runningProcess) => {
      const processPrefix = runningProcess.environ?.STEAM_COMPAT_DATA_PATH;
      if (processPrefix !== winePrefixPath) return false;

      const processExe = runningProcess.exe?.toLowerCase() ?? "";
      const processName = runningProcess.name.toLowerCase();

      return (
        processExe.includes("wine") ||
        processName.endsWith(".exe") ||
        processName === "wineserver"
      );
    })
    .map((runningProcess) => runningProcess.pid);

  if (!stalePids.length) return;

  logger.info("Terminating stale compatibility processes before game launch", {
    objectId,
    winePrefixPath,
    stalePids,
  });

  const survivors = await terminateStaleProcesses(
    stalePids,
    STALE_COMPAT_GRACE_PERIOD_MS
  );

  if (!survivors.length) return;

  logger.warn(
    "Force killing stale compatibility processes after grace period",
    {
      objectId,
      winePrefixPath,
      survivors,
    }
  );

  for (const pid of survivors) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // Ignore races and missing permissions.
    }
  }
};

/**
 * The Online-Fix chain degrades silently today: when direct Proton fails and
 * the game starts through umu-run, the user only sees "launching…" — even
 * though the fallback is exactly what the code comments warn about for
 * online sessions (umu blanks the Steam client context). Surface the real
 * status through the OS notification; best-effort, never fails a launch.
 */
const notifyOnlineFixDegradedLaunch = (reason: string | null): void => {
  logger.warn(
    "Online-Fix session degraded: running through the umu-run fallback",
    { reason }
  );

  try {
    if (!Notification.isSupported()) return;

    new Notification({
      title: i18n.t("app.online_fix_fallback_title"),
      body: i18n.t("app.online_fix_fallback_body", {
        reason: reason ?? "unknown",
      }),
    }).show();
  } catch {
    // A notification surface must never take down a successful launch.
  }
};

const launchWindowsBinaryOnLinux = async (
  gameKey: string,
  objectId: string,
  parsedPath: string,
  compatibilityContext: LinuxCompatibilityLaunchContext,
  launchOptions: string | null | undefined,
  launchFlags: string[] | null,
  useMangohud: boolean,
  useGamemode: boolean,
  onlineFixEnv: Record<string, string> | null,
  shop: GameShop
): Promise<boolean> => {
  const { protonPath, winePrefixPath } = compatibilityContext;

  // Online-Fix payloads need the Microsoft VC++ runtime — Wine prefixes
  // only ship built-ins, and the fix loader dies with error 126 without
  // it. Seeded once per prefix via umu-run winetricks (never blocks on
  // failure).
  if (onlineFixEnv && winePrefixPath) {
    await ensureOnlineFixRuntimeReady({
      winePrefixPath,
      protonPath,
      gameId: objectId,
    });
  }

  // Online-Fix sessions MUST run with the real Steam client context:
  // umu-run blanks STEAM_COMPAT_CLIENT_INSTALL_PATH and forces
  // SteamAppId=0 (umu_run.py defaults), which cuts the fix's steam_api
  // off the running client — the persistent "steam overlay dll error
  // 126". Direct Proton with the Steam Linux Runtime wrap plus the
  // Spacewar context (SteamAppId 480, overlay session id) is the recipe
  // proven by the community launchers (SOFL/OFLL) and by Steam itself.
  // umu stays below as the universal fallback.
  let onlineFixDirectProtonFailureReason: string | null = null;

  if (onlineFixEnv && isValidProtonForDirectLaunch(protonPath)) {
    try {
      const steamRuntimeEntryPoint = await findSteamRuntimeEntryPoint();
      await ProtonRunner.launchExecutable(parsedPath, [], {
        winePrefixPath,
        protonPath,
        gameId: objectId,
        launchOptions,
        launchFlags,
        useGamemode,
        useMangohud,
        extraEnv: onlineFixEnv,
        steamRuntimeEntryPoint,
      });
      logger.info("Online-Fix game launched with direct Proton", {
        gameKey,
        protonPath,
        steamRuntimeEntryPoint,
      });
      PowerSaveBlockerManager.markCompatibilityLaunchStarted(gameKey);
      return true;
    } catch (error) {
      onlineFixDirectProtonFailureReason =
        error instanceof Error ? error.message : null;
      logger.warn(
        "Online-Fix direct Proton launch failed — falling back to umu-run",
        error
      );

      // The failed attempt can leave a half-spawned wineserver bound to
      // the very prefix umu-run is about to reuse; terminate it before the
      // fallback runs (the pre-launch cleanup only fired once, before the
      // direct attempt).
      try {
        await cleanupStaleCompatibilityProcesses(
          shop,
          objectId,
          winePrefixPath
        );
      } catch (cleanupError) {
        logger.warn(
          "Stale compatibility cleanup between Online-Fix attempts failed",
          cleanupError
        );
      }
    }
  }

  // umu-run is the universal Proton runner: it provisions the Steam Linux
  // Runtime container that every modern Proton (Valve, GE, CachyOS, UMU)
  // requires, and honors PROTONPATH so ANY installed Proton build works.
  // Direct <proton>/proton spawning only works when the host libraries
  // happen to match the runtime Proton was built for — the reason games
  // silently failed with GE-Proton/CachyOS before. It remains the last
  // resort before plain Wine in case umu cannot start at all.
  try {
    await Umu.launchExecutable(parsedPath, [], {
      winePrefixPath,
      protonPath,
      gameId: objectId,
      launchOptions,
      launchFlags,
      useGamemode,
      useMangohud,
      extraEnv: onlineFixEnv ?? undefined,
    });
    PowerSaveBlockerManager.markCompatibilityLaunchStarted(gameKey);

    if (onlineFixEnv) {
      notifyOnlineFixDegradedLaunch(onlineFixDirectProtonFailureReason);
    }

    return true;
  } catch (error) {
    logger.error(
      "Failed to launch game with umu-run, falling back to direct Proton",
      error
    );
  }

  if (isValidProtonForDirectLaunch(protonPath)) {
    try {
      await ProtonRunner.launchExecutable(parsedPath, [], {
        winePrefixPath,
        protonPath,
        gameId: objectId,
        launchOptions,
        launchFlags,
        useGamemode,
        useMangohud,
        extraEnv: onlineFixEnv ?? undefined,
      });
      logger.info("Game launched with direct Proton (umu unavailable)", {
        gameKey,
        protonPath,
      });
      PowerSaveBlockerManager.markCompatibilityLaunchStarted(gameKey);
      return true;
    } catch (error) {
      logger.error(
        "Failed to launch game with direct Proton, falling back to Wine",
        error
      );
    }
  }

  const launchedWithWine = await launchWithWine(
    parsedPath,
    launchOptions,
    useMangohud,
    useGamemode,
    winePrefixPath,
    onlineFixEnv ?? undefined
  );

  if (launchedWithWine) {
    PowerSaveBlockerManager.markCompatibilityLaunchStarted(gameKey);
    return true;
  }

  return false;
};

interface PreparedLinuxCompatibility {
  context: LinuxCompatibilityLaunchContext | null;
  prefixReadyForRestore: boolean;
  prefixSafeForUpload: boolean;
  prefixGenerationOverride?: Awaited<
    ReturnType<typeof rotateCloudSavePrefixGeneration>
  >;
}

const prepareSteamCompatibilityForCloudSave = (
  compatibilityPrefixPath: string
): PreparedLinuxCompatibility => {
  const prefixValid = isValidWinePrefix(compatibilityPrefixPath);
  const prefixReadyForRestore =
    prefixValid && Wine.isPrefixReadyForRestore(compatibilityPrefixPath);

  logger.info("[Cloud Save] Resolved Steam compatibility prefix", {
    compatibilityPrefixPath,
    prefixValid,
    prefixReadyForRestore,
  });

  return {
    context: {
      protonPath: null,
      winePrefixPath: compatibilityPrefixPath,
    },
    prefixReadyForRestore,
    prefixSafeForUpload: prefixReadyForRestore,
  };
};

const prepareLinuxCompatibilityForLaunch = async (
  parsedPath: string,
  game: Game | undefined,
  objectId: string,
  shop: GameShop,
  shouldPrepareForCloudSave: boolean
): Promise<PreparedLinuxCompatibility> => {
  if (process.platform !== "linux" || !isWindowsExecutable(parsedPath)) {
    return {
      context: null,
      prefixReadyForRestore: true,
      prefixSafeForUpload: true,
    };
  }

  const requestedWinePrefixPath = Wine.getEffectivePrefixPath(
    game?.winePrefixPath,
    objectId
  );
  let context: LinuxCompatibilityLaunchContext = {
    protonPath:
      (await resolveProtonPathForLaunch(game?.protonPath)) ??
      // No per-game/global choice: the fork's default runtime is the
      // newest installed CachyOS build — auto-installed (latest release,
      // progress in the game launcher window) on first need. umu's own
      // default Proton stays as the last-resort fallback when this
      // resolves null.
      (await ProtonManager.ensureDefaultProtonForLaunch()),
    winePrefixPath: await Wine.resolvePrefixPath(requestedWinePrefixPath),
  };
  logger.info("[Cloud Save] Resolved authoritative launch prefix", {
    shop,
    objectId,
    requestedWinePrefixPath,
    canonicalWinePrefixPath: context.winePrefixPath,
    prefixSource: game?.winePrefixPath ? "game" : "default",
  });
  await cleanupStaleCompatibilityProcesses(
    shop,
    objectId,
    context.winePrefixPath
  );

  if (!shouldPrepareForCloudSave) {
    return {
      context,
      prefixReadyForRestore: true,
      prefixSafeForUpload: true,
    };
  }

  const prefixPreparation = await prepareCompatibilityPrefixForCloudSave(
    context,
    objectId
  );
  context = {
    ...context,
    winePrefixPath: prefixPreparation.winePrefixPath,
  };
  return {
    context,
    prefixReadyForRestore: prefixPreparation.readyForRestore,
    prefixSafeForUpload: prefixPreparation.safeForUpload,
    prefixGenerationOverride: prefixPreparation.generationOverride,
  };
};

const redirectBlockedCloudSaveLaunch = (
  shop: GameShop,
  objectId: string,
  title: string,
  searchParam:
    | "openCloudSavePathApproval"
    | "openCloudSaveConflict"
    | "openCloudSaveFailure",
  failureCode?: string
) => {
  const searchParams = new URLSearchParams({
    title,
    [searchParam]: "1",
  });
  if (failureCode) {
    searchParams.set("cloudSaveFailureCode", failureCode);
  }
  void clearCloudSaveLaunchGuardPersisted(objectId, shop);
  WindowManager.closeGameLauncherWindow();
  WindowManager.redirectToGameWindow(
    `game/${shop}/${objectId}?${searchParams.toString()}`
  );
};

const runCommonRedistPreflight = async (shop: GameShop, objectId: string) => {
  if (process.platform !== "win32") return;

  try {
    logger.log("Starting preflight check for game launch", {
      shop,
      objectId,
    });
    const preflightPassed = await CommonRedistManager.runPreflight();
    logger.log("Preflight check result", { passed: preflightPassed });
  } catch (error) {
    logger.error("Preflight check failed with error", error);
  }
};

const launchResolvedGame = async (
  gameKey: string,
  shop: GameShop,
  objectId: string,
  parsedPath: string,
  compatibilityContext: LinuxCompatibilityLaunchContext | null,
  launchOptions: string | null | undefined,
  launchFlags: string[] | null,
  useMangohud: boolean,
  useGamemode: boolean,
  onlineFixEnv: Record<string, string> | null
) => {
  // Launch flags only apply to the Linux compatibility runners (umu-run /
  // direct Proton): wrapper and Proton/DXVK env flags are meaningless for
  // the Windows native spawn and for Linux-native executables, so those
  // paths ignore them (the legacy autoRun* toggles keep their own native
  // behavior, unchanged).
  if (process.platform !== "linux") {
    return launchNatively(
      parsedPath,
      launchOptions,
      useMangohud,
      useGamemode,
      onlineFixEnv
    );
  }

  if (isWindowsExecutable(parsedPath)) {
    if (!compatibilityContext) {
      void clearCloudSaveLaunchGuardPersisted(objectId, shop);
      return null;
    }

    const launched = await launchWindowsBinaryOnLinux(
      gameKey,
      objectId,
      parsedPath,
      compatibilityContext,
      launchOptions,
      launchFlags,
      useMangohud,
      useGamemode,
      onlineFixEnv,
      shop
    );
    if (launched) return null;
    void clearCloudSaveLaunchGuardPersisted(objectId, shop);
  }

  const pid = launchNatively(
    parsedPath,
    launchOptions,
    useMangohud,
    useGamemode
  );
  if (pid !== null) launchedGamePids.set(gameKey, pid);
  return pid;
};

/**
 * Shows the launcher window and launches the game executable
 * Shared between deep link handler and openGame event
 */
const launchGameWithCloudSaveChecks = async (
  options: LaunchGameOptions
): Promise<number | null> => {
  const { shop, objectId, executablePath, launchOptions } = options;

  const parsedPath = parseExecutablePath(executablePath);

  const gameKey = levelKeys.game(shop, objectId);
  const game = await gamesSublevel.get(gameKey);
  // Clearing both stores covers the case where a previous session set a
  // guard and the game exited without the launcher noticing (e.g. the
  // launcher restarted while the game was still running).
  void clearCloudSaveLaunchGuardPersisted(objectId, shop);

  const steamProtocolLaunch =
    shop === "steam"
      ? await resolveSteamProtocolLaunch(
          objectId,
          parsedPath,
          launchOptions
        ).catch((error) => {
          logger.error("Failed to resolve Steam protocol launch", {
            objectId,
            executablePath: parsedPath,
            error,
          });
          return null;
        })
      : null;

  const userPreferences = await db
    .get<string, UserPreferences | null>(levelKeys.userPreferences, {
      valueEncoding: "json",
    })
    .catch(() => null);

  const useMangohud =
    (userPreferences?.autoRunMangohud === true ||
      game?.autoRunMangohud === true) &&
    isMangohudAvailable();

  const useGamemode =
    (userPreferences?.autoRunGamemode === true ||
      game?.autoRunGamemode === true) &&
    isGamemodeAvailable();

  // Catalog launch flags saved on the game record — consumed (and
  // availability-gated) by the compatibility runners themselves.
  const gameLaunchFlags = game?.launchFlags ?? null;

  // Online (Online-Fix) sessions need the real Steam client running and
  // signed in before the game starts (lobby/relay via Spacewar) — on both
  // Windows and Linux.
  const onlineFixEnabled = game?.onlineFixEnabled === true;
  if (onlineFixEnabled) {
    await ensureSteamClientRunning();
  }

  // Pre-computed once for the whole chain: Linux gets the Wine/Proton
  // session env (DLL overrides + quiet logs + Steam overlay injection);
  // Windows gets the game folder prepended to PATH. Both umu → direct
  // Proton → Wine and the native Windows spawn receive it, and the
  // Windows path spawns directly (never shell.openPath) so the game
  // starts with the game folder as working directory — Online-Fix
  // patches resolve their payload DLLs relative to it (error 126).
  // Before that, the patch payload is mirrored next to the executable
  // (packages ship it at the game root; Unreal-style exes in Binaries/
  // Win64 cannot see it — THE classic error 126) and onlinefix.ini gets
  // its ExtraProtection hygiene; FakeAppId drives the overlay session.
  let onlineFixEnv: Record<string, string> | null = null;
  if (onlineFixEnabled) {
    const executableDirectory = path.dirname(parsedPath);
    const preparation = await prepareOnlineFixGameFolder(executableDirectory);
    onlineFixEnv =
      process.platform === "linux"
        ? getOnlineFixLaunchEnv(executableDirectory, preparation.fakeAppId)
        : getWindowsOnlineFixLaunchEnv(
            executableDirectory,
            preparation.fakeAppId
          );
  }

  const steamCompatibilityPrefixPath =
    process.platform === "linux" &&
    isWindowsExecutable(parsedPath) &&
    steamProtocolLaunch
      ? steamProtocolLaunch.compatibilityPrefixPath
      : null;

  const updatedGame = game
    ? await updateGameRecord(gameKey, (currentGame) => ({
        ...updateGameExecutablePath(currentGame, parsedPath),
        launchOptions,
        ...(steamCompatibilityPrefixPath
          ? { winePrefixPath: steamCompatibilityPrefixPath }
          : {}),
      }))
    : null;
  const launchGameRecord = updatedGame ?? game;

  await WindowManager.createGameLauncherWindow(shop, objectId);

  const shouldRunV2AutomaticSync = await canRunAutomaticCloudSaveSync(
    objectId,
    shop
  );
  const {
    context: compatibilityContext,
    prefixReadyForRestore,
    prefixSafeForUpload,
    prefixGenerationOverride,
  } = steamCompatibilityPrefixPath
    ? prepareSteamCompatibilityForCloudSave(steamCompatibilityPrefixPath)
    : await prepareLinuxCompatibilityForLaunch(
        parsedPath,
        launchGameRecord,
        objectId,
        shop,
        shouldRunV2AutomaticSync
      );

  const cloudSaveContext = shouldRunV2AutomaticSync
    ? await getCloudSaveGameContext(objectId, shop, {
        executablePath: parsedPath,
        winePrefixPath: compatibilityContext?.winePrefixPath,
        prefixGenerationOverride,
      }).catch((error: unknown) => {
        logger.error("Failed to resolve cloud save launch environment", error);
        return null;
      })
    : null;
  const customPathApproval =
    prefixReadyForRestore && cloudSaveContext
      ? await createPendingCloudSaveCustomPathApproval(
          options,
          cloudSaveContext
        ).catch((error: unknown) => {
          logger.error(
            "[Cloud Save] Failed to inspect custom restore destinations",
            error
          );
          return null;
        })
      : null;

  if (customPathApproval) {
    logger.warn(
      "[Cloud Save] Game launch blocked by an unapproved custom restore path",
      {
        shop,
        objectId,
        rawPath: customPathApproval.rawPath,
      }
    );
    redirectBlockedCloudSaveLaunch(
      shop,
      objectId,
      launchGameRecord?.title ?? objectId,
      "openCloudSavePathApproval"
    );
    return null;
  }

  const preLaunchOutcome =
    shouldRunV2AutomaticSync && prefixReadyForRestore
      ? await runAutomaticCloudSaveSyncDetailed(
          objectId,
          shop,
          "pre-launch",
          cloudSaveContext ?? undefined
        )
      : { status: "skipped" as const, result: null };
  const preLaunchResult = preLaunchOutcome.result;
  const hasPreLaunchConflict =
    preLaunchResult?.trigger === "pre-launch" &&
    preLaunchResult.action === "conflict";

  if (shouldRunV2AutomaticSync && !prefixReadyForRestore) {
    logger.warn(
      "[Cloud Save] Pre-launch restore skipped because Wine prefix is invalid",
      { shop, objectId }
    );
  }

  // A remote snapshot whose blobs vanished from Drive (interrupted upload,
  // manual file deletion) used to hard-block the launch with
  // "restore_failed". The local saves are untouched — the failure was
  // never the user's fault and the game is perfectly playable. Degrade
  // to a warning: launch proceeds, the cloud panel shows the failure
  // code, and the snapshot can be repaired or deleted from the history.
  const remoteBlobMissingFailure =
    preLaunchOutcome.status === "failed" &&
    (preLaunchOutcome.errorCode?.startsWith("cloud_save_remote_blob_missing") ??
      false);

  if (
    shouldBlockGameLaunchForCloudSave(
      preLaunchResult,
      preLaunchOutcome.status === "failed" && !remoteBlobMissingFailure
    )
  ) {
    logger.warn("[Cloud Save] Game launch blocked by pre-launch sync", {
      shop,
      objectId,
      reason: hasPreLaunchConflict ? "conflict" : "restore_failed",
      errorCode:
        preLaunchOutcome.status === "failed"
          ? (preLaunchOutcome.errorCode ?? null)
          : null,
    });
    if (hasPreLaunchConflict) {
      redirectBlockedCloudSaveLaunch(
        shop,
        objectId,
        launchGameRecord?.title ?? objectId,
        "openCloudSaveConflict"
      );
    } else {
      // The pre-launch restore failed. Closing the launcher silently made
      // the click look like a no-op; send the user to the cloud save panel
      // with the failure code so the reason is visible and actionable.
      const failureCode =
        preLaunchOutcome.status === "failed"
          ? preLaunchOutcome.errorCode
          : undefined;
      redirectBlockedCloudSaveLaunch(
        shop,
        objectId,
        launchGameRecord?.title ?? objectId,
        "openCloudSaveFailure",
        failureCode
      );
    }
    return null;
  }

  if (remoteBlobMissingFailure) {
    logger.warn(
      "[Cloud Save] Pre-launch restore incomplete — remote snapshot blob missing; launching with local saves",
      {
        shop,
        objectId,
        errorCode: preLaunchOutcome.errorCode ?? null,
      }
    );
  }

  if (cloudSaveContext) {
    void setCloudSaveLaunchGuardPersisted(objectId, shop, {
      environmentId: cloudSaveContext.environmentId,
      baseRemoteHash: preLaunchResult?.remoteHash ?? null,
      uploadAllowed: canCreateCloudSaveUploadGuard(
        prefixSafeForUpload &&
          cloudSaveContext.prefixIdentityMode !== "session",
        cloudSaveContext.environmentId,
        preLaunchResult
      ),
      createdAt: new Date().toISOString(),
    });
  }

  // Run preflight check for common redistributables (Windows only)
  // Wrapped in try/catch to ensure game launch is never blocked
  await runCommonRedistPreflight(shop, objectId);

  await new Promise((resolve) => setTimeout(resolve, LAUNCH_DELAY_IN_MS));

  if (steamProtocolLaunch) {
    if (
      launchOptions?.includes("%command%") ||
      useMangohud ||
      useGamemode ||
      (gameLaunchFlags?.length ?? 0) > 0
    ) {
      logger.warn(
        "Steam protocol launch delegates command wrappers to Steam settings",
        {
          objectId,
          hasCommandWrapper: launchOptions?.includes("%command%") === true,
          useMangohud,
          useGamemode,
          launchFlags: gameLaunchFlags,
        }
      );
    }

    const dispatchResult = await dispatchSteamProtocolLaunch(
      steamProtocolLaunch,
      (url) => shell.openExternal(url),
      async (compatibilityPrefixPath) => {
        logger.warn("Falling back from Steam protocol launch", {
          objectId,
          executablePath: parsedPath,
          compatibilityPrefixPath,
        });

        return launchResolvedGame(
          gameKey,
          shop,
          objectId,
          parsedPath,
          compatibilityContext,
          launchOptions,
          gameLaunchFlags,
          useMangohud,
          useGamemode,
          onlineFixEnv
        );
      }
    );

    if (dispatchResult.method === "steam") {
      if (steamCompatibilityPrefixPath) {
        PowerSaveBlockerManager.markCompatibilityLaunchStarted(gameKey);
      }
      logger.info("Launched game through Steam protocol", {
        objectId,
        executablePath: parsedPath,
      });
      return null;
    }

    logger.error("Failed to launch game through Steam protocol", {
      objectId,
      executablePath: parsedPath,
      error: dispatchResult.error,
    });
    return dispatchResult.value;
  }

  return launchResolvedGame(
    gameKey,
    shop,
    objectId,
    parsedPath,
    compatibilityContext,
    launchOptions,
    gameLaunchFlags,
    useMangohud,
    useGamemode,
    onlineFixEnv
  );
};

const hasLaunchableExecutable = (executablePath: string) => {
  if (!executablePath || !fs.existsSync(executablePath)) return false;

  try {
    return fs.existsSync(parseExecutablePath(executablePath));
  } catch {
    return false;
  }
};

export const launchGame = async (options: LaunchGameOptions) => {
  if (!hasLaunchableExecutable(options.executablePath)) {
    logger.warn("Game executable not found", {
      shop: options.shop,
      objectId: options.objectId,
      executablePath: options.executablePath,
    });
    WindowManager.sendToAppWindows(
      "on-game-executable-not-found",
      options.shop,
      options.objectId
    );

    if (options.shop === "steam") {
      void import(
        "@main/services/steam-integration/link-imported-steam-executables"
      )
        .then(({ refreshSteamGameExecutable }) =>
          refreshSteamGameExecutable(options.objectId)
        )
        .then((changed) => {
          if (changed) {
            WindowManager.sendToAppWindows("on-library-batch-complete");
          }
        })
        .catch((error: unknown) => {
          logger.error("Failed to refresh Steam game executable", {
            shop: options.shop,
            objectId: options.objectId,
            error,
          });
        });
    }

    return null;
  }

  // Double-launch guard: two rapid clicks (or a deep link racing a
  // click) would run the whole pipeline twice and spawn the game twice —
  // Online-Fix sessions would register two relay sessions. The slot is
  // released in a finally on EVERY exit path (success, failure, blocked
  // launch), and a stale slot is taken over after ACTIVE_LAUNCH_STALE_MS
  // so a leaked guard can never permanently block the game.
  const gameKey = levelKeys.game(options.shop, options.objectId);
  const { acquired, staleTakeover } = tryAcquireLaunchSlot(
    activeGameLaunches,
    gameKey,
    Date.now()
  );

  if (!acquired) {
    const startedAt = activeGameLaunches.get(gameKey);
    if (startedAt !== undefined) {
      logger.warn(
        "Game launch already in progress — ignoring duplicate request",
        {
          shop: options.shop,
          objectId: options.objectId,
          startedAt: new Date(startedAt).toISOString(),
        }
      );
    }
    return null;
  }

  if (staleTakeover) {
    logger.warn("Discarding a stale game launch guard", {
      shop: options.shop,
      objectId: options.objectId,
    });
  }

  try {
    return await runWithCloudSaveLaunchGate(
      options.objectId,
      options.shop,
      () => launchGameWithCloudSaveChecks(options)
    );
  } finally {
    releaseLaunchSlot(
      activeGameLaunches,
      recentGameLaunches,
      gameKey,
      Date.now()
    );
  }
};
