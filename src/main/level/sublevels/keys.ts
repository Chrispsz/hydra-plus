import type { GameShop } from "@types";

export const levelKeys = {
  games: "games",
  game: (shop: GameShop, objectId: string) => `${shop}:${objectId}`,
  googleDriveOAuth: "google-drive-oauth",
  gameShopAssets: "gameShopAssets",
  artworkSelection: "artworkSelection",
  gameStatsCache: "gameStatsAssets",
  gameShopCache: "gameShopCache",
  gameShopCacheItem: (shop: GameShop, objectId: string, language: string) =>
    `${shop}:${objectId}:${language}`,
  downloads: "downloads",
  downloadLayoutState: "downloadLayoutState",
  userPreferences: "userPreferences",
  language: "language",
  screenState: "screenState",
  downloadSources: "downloadSources",
  downloadSourceHealth: "downloadSourceHealth", // Ranged-GET quality scores per download host
  downloadSourcesCheckBaseline: "downloadSourcesCheckBaseline", // When we last started the app
  downloadSourcesSinceValue: "downloadSourcesSinceValue", // The 'since' value API used (for modal comparison)
  defaultDownloadSourcesSeededV2: "defaultDownloadSourcesSeededV2", // Whether the curated per-URL sources were handled
  defaultDownloadSourcesSeededV3: "defaultDownloadSourcesSeededV3", // Whether the Hydra Library curated sources were handled
  auth: "auth", // Hydra account session (accessToken + refreshToken)
  user: "user", // Hydra account profile
  commonRedistPassed: "commonRedistPassed", // Whether common redistributables preflight has passed
  globalTrackersUrlCache: "globalTrackersUrlCache",
  cloudSaveLocalHashCache: "cloud-save-local-hash-cache",
  cloudSavePrefixGenerations: "cloud-save-prefix-generations",
  cloudSaveSyncAnchors: "cloud-save-sync-anchors",
  cloudSaveAutomaticSyncSettings: "cloud-save-automatic-sync-settings",
  cloudSaveV2DefaultMigration: "cloud-save-v2-default-migration",
  cloudSaveCustomPaths: "cloud-save-custom-paths",
  cloudSavePendingDeletions: "cloud-save-pending-deletions",
  lastVersionSeen: "lastVersionSeen", // Version that last ran post-update maintenance
};
