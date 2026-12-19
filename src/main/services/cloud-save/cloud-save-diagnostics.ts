import fs from "node:fs";

import { gamesSublevel } from "@main/level";
import { NativeAddon } from "@main/services/native-addon";
import { SystemPath } from "@main/services/system-path";
import { isCloudSaveV2Eligible } from "@shared";
import { buildLocalGameSnapshotContext } from "@main/services/cloud-save/build-local-game-snapshot";
import { getCloudSaveGameContext } from "@main/services/cloud-save/cloud-save-game-context";
import { Wine } from "@main/services/wine";
import type { Game, GameShop } from "@types";

/**
 * Per-game cloud save coverage for the diagnostics dossier.
 *
 * "The game has a save but Hydra never uploaded it" is the most common
 * cloud save report, and the log tail alone cannot answer it: the snapshot
 * pipeline finds no file and reports nothing. This section shows, for every
 * installed game, whether the manifest knows the game, which paths were
 * considered, which store conditions were skipped, and how many save files
 * the scan found in the end — the exact facts needed to tell a missing
 * manifest entry from a wrong prefix or an unusable executable path.
 */

const MAX_DIAGNOSED_GAMES = 60;

interface CloudSaveGameDiagnosis {
  shop: GameShop;
  objectId: string;
  title: string | null;
  executablePath: string | null;
  executableExists: boolean;
  winePrefixPath: string | null;
  winePrefixValid: boolean;
  manifestKey: string | null;
  ruleCount: number;
  otherStoreRuleCount: number;
  applicableRuleCount: number;
  fileCount: number | null;
  storeFallbackRules: string[];
  error: string | null;
}

const fileExists = (filePath: string | null | undefined) => {
  if (!filePath) return false;
  try {
    return fs.existsSync(filePath);
  } catch {
    return false;
  }
};

const isValidPrefix = (prefixPath: string | null) => {
  if (!prefixPath) return false;
  try {
    return Wine.validatePrefix(prefixPath);
  } catch {
    return false;
  }
};

export const describeCloudSaveGame = async (
  shop: GameShop,
  game: Game
): Promise<CloudSaveGameDiagnosis> => {
  const diagnosis: CloudSaveGameDiagnosis = {
    shop,
    objectId: game.objectId,
    title: game.title ?? null,
    executablePath: game.executablePath ?? null,
    executableExists: fileExists(game.executablePath),
    winePrefixPath: null,
    winePrefixValid: false,
    manifestKey: null,
    ruleCount: 0,
    otherStoreRuleCount: 0,
    applicableRuleCount: 0,
    fileCount: null,
    storeFallbackRules: [],
    error: null,
  };

  if (!game.executablePath || !isCloudSaveV2Eligible(shop, game.platform)) {
    return diagnosis;
  }

  try {
    const context = await getCloudSaveGameContext(game.objectId, shop);
    diagnosis.winePrefixPath = context.pathContext.winePrefixPath ?? null;
    diagnosis.winePrefixValid = isValidPrefix(diagnosis.winePrefixPath);

    const saveRules = await NativeAddon.getSaveRulesForGame({
      shop,
      objectId: game.objectId,
      title: game.title,
      remoteId: game.remoteId ?? undefined,
      userDataPath: SystemPath.getPath("userData"),
    });
    diagnosis.manifestKey = saveRules.manifestKey ?? null;
    diagnosis.ruleCount = saveRules.rules.length;

    const resolved = await NativeAddon.resolveSaveRules({
      shop,
      objectId: game.objectId,
      platform: context.pathContext.platform,
      homeDir: context.pathContext.homeDir,
      documentsDir: context.pathContext.documentsDir ?? null,
      appDataDir: context.pathContext.appDataDir ?? null,
      executablePath: context.pathContext.executablePath ?? null,
      winePrefixPath: context.pathContext.winePrefixPath ?? null,
      steamPath: context.pathContext.steamPath ?? null,
      rules: saveRules.rules,
      ignoreStoreConditions: false,
    });
    diagnosis.applicableRuleCount = resolved.filter(
      (rule) => rule.unresolvedTokens.length === 0
    ).length;

    const relaxed = await NativeAddon.resolveSaveRules({
      shop,
      objectId: game.objectId,
      platform: context.pathContext.platform,
      homeDir: context.pathContext.homeDir,
      documentsDir: context.pathContext.documentsDir ?? null,
      appDataDir: context.pathContext.appDataDir ?? null,
      executablePath: context.pathContext.executablePath ?? null,
      winePrefixPath: context.pathContext.winePrefixPath ?? null,
      steamPath: context.pathContext.steamPath ?? null,
      rules: saveRules.rules,
      ignoreStoreConditions: true,
    });
    diagnosis.otherStoreRuleCount = relaxed.filter(
      (rule) => rule.unresolvedTokens.length === 0
    ).length;

    const snapshot = await buildLocalGameSnapshotContext(
      game.objectId,
      shop,
      context
    );
    diagnosis.fileCount = snapshot.files.length;
    diagnosis.storeFallbackRules = snapshot.storeFallbackRules ?? [];
  } catch (error) {
    diagnosis.error =
      error instanceof Error ? error.message : String(error ?? "UnknownError");
  }

  return diagnosis;
};

export const buildCloudSaveGamesSection = async (): Promise<string> => {
  const lines: string[] = [
    "cloud save games (installed, up to 60):",
    "  fields: manifest_key = entry matched in the save path manifest;",
    "    rules = paths listed for the game; applicable = left after OS/store;",
    "    other_store_applicable = paths for other stores (fallback tier);",
    "    files = save files found on disk right now",
  ];

  try {
    const candidates: Array<{ shop: GameShop; game: Game }> = [];
    for await (const [, game] of gamesSublevel.iterator()) {
      if (!game.executablePath) continue;
      if (!isCloudSaveV2Eligible(game.shop, game.platform)) continue;
      candidates.push({ shop: game.shop, game });
      if (candidates.length >= MAX_DIAGNOSED_GAMES) break;
    }

    if (candidates.length === 0) {
      lines.push("  (no installed games)");
      return lines.join("\n");
    }

    for (const { shop, game } of candidates) {
      const diagnosis = await describeCloudSaveGame(shop, game);
      lines.push(
        [
          `  - ${shop}:${diagnosis.objectId} ${diagnosis.title ?? ""}`.trimEnd(),
          `      executable: ${diagnosis.executablePath ?? "(unset)"}${
            diagnosis.executablePath && !diagnosis.executableExists
              ? " (missing)"
              : ""
          }`,
          `      wine_prefix: ${diagnosis.winePrefixPath ?? "(none)"}${
            diagnosis.winePrefixPath && !diagnosis.winePrefixValid
              ? " (not a valid prefix)"
              : ""
          }`,
          `      manifest_key: ${diagnosis.manifestKey ?? "(no manifest entry)"}`,
          `      rules: ${diagnosis.ruleCount} applicable: ${diagnosis.applicableRuleCount} other_store_applicable: ${diagnosis.otherStoreRuleCount}`,
          `      files: ${
            diagnosis.fileCount === null ? "(not scanned)" : diagnosis.fileCount
          }${
            diagnosis.storeFallbackRules.length
              ? ` via other store paths: ${diagnosis.storeFallbackRules.join(", ")}`
              : ""
          }`,
        ]
          .filter(Boolean)
          .join("\n")
      );
      if (diagnosis.error) {
        lines.push(`      error: ${diagnosis.error}`);
      }
    }
  } catch (error) {
    lines.push(
      `  (failed to list games: ${
        error instanceof Error ? error.message : String(error)
      })`
    );
  }

  return lines.join("\n");
};
