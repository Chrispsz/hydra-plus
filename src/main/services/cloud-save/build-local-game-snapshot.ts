import { logger } from "@main/services/logger";
import { SystemPath } from "@main/services/system-path";
import { cloudSaveLocalHashCacheSublevel, levelKeys } from "@main/level";
import type {
  CloudSaveCustomPathBindings,
  GameShop,
  LocalGameSnapshotContext,
  RestoreManifestFile,
} from "@types";

import { NativeAddon } from "../native-addon";
import { getCloudSaveGameContext } from "./cloud-save-game-context";
import { getUsableCloudSaveCustomPathBindings } from "./custom-path-overlap";
import { customPathToCloudSaveRule } from "./custom-path-store";
import { buildCloudSaveAggregateHash } from "./snapshot-aggregate-hash";

interface BuildLocalGameSnapshotContextOptions {
  customPathBindings?: CloudSaveCustomPathBindings;
  remoteFiles?: RestoreManifestFile[];
}

export const buildLocalGameSnapshotContext = async (
  objectId: string,
  shop: GameShop,
  suppliedContext?: Awaited<ReturnType<typeof getCloudSaveGameContext>>,
  options: BuildLocalGameSnapshotContextOptions = {}
): Promise<LocalGameSnapshotContext> => {
  const context =
    suppliedContext ?? (await getCloudSaveGameContext(objectId, shop));
  const { game, pathContext, environmentId } = context;
  const cacheKey = levelKeys.game(shop, objectId);
  const [hashCache, customPathBindings] = await Promise.all([
    cloudSaveLocalHashCacheSublevel.get(cacheKey).then((value) => value ?? []),
    options.customPathBindings
      ? Promise.resolve(options.customPathBindings)
      : getUsableCloudSaveCustomPathBindings(objectId, shop, context),
  ]);
  const extraRules = customPathBindings.ready.map(customPathToCloudSaveRule);
  const customPathRawPaths = customPathBindings.ready
    .map(({ rawPath }) => rawPath)
    .sort((left, right) => left.localeCompare(right));
  const pipelineInput = {
    ...pathContext,
    environmentId,
    title: game?.title,
    remoteId: game?.remoteId ?? undefined,
    userDataPath: SystemPath.getPath("userData"),
    hashCache,
    extraRules,
  };
  const nativeSnapshot =
    await NativeAddon.buildLocalGameSnapshotPipeline(pipelineInput);
  const { hashCache: updatedHashCache, ...nativeResult } = nativeSnapshot;
  const files = nativeResult.files;
  const sourceFiles = nativeResult.sourceFiles;
  const snapshot = {
    ...nativeResult,
    files,
    sourceFiles,
    aggregateHash: buildCloudSaveAggregateHash({
      variants: nativeResult.variants,
      files,
    }),
  };

  if (snapshot.storeFallbackRules?.length) {
    logger.info("[Cloud Save] Save paths from another store were used", {
      shop,
      objectId,
      gameTitle: game?.title ?? null,
      manifestKey: nativeResult.manifestKey ?? null,
      fileCount: files.length,
      rawPaths: snapshot.storeFallbackRules,
    });
  }

  if (updatedHashCache.length === 0) {
    await cloudSaveLocalHashCacheSublevel.del(cacheKey);
  } else {
    await cloudSaveLocalHashCacheSublevel.put(cacheKey, updatedHashCache);
  }

  return { ...snapshot, environmentId, pathContext, customPathRawPaths };
};
