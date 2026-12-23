import { useContext, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { useNavigate } from "react-router-dom";
import {
  PlusCircleIcon,
  ChevronDownIcon,
  ChevronUpIcon,
} from "@primer/octicons-react";
import { Tooltip } from "react-tooltip";

import {
  Badge,
  Button,
  Modal,
  TextField,
  CheckboxField,
  SteamIcon,
} from "@renderer/components";
import type {
  DownloadSource,
  DownloadSourceHealth,
  Game,
  GameRepack,
} from "@types";

import { DownloadSettingsModal } from "./download-settings-modal";
import { gameDetailsContext } from "@renderer/context";
import { Downloader } from "@shared";
import { orderBy } from "lodash-es";
import {
  useDate,
  useAppDispatch,
  useAppSelector,
  useIsNonSteamExecutable,
} from "@renderer/hooks";
import { clearNewDownloadOptions } from "@renderer/features";
import { levelDBService } from "@renderer/services/leveldb.service";
import {
  canDownloadOnSteam,
  getGameKey,
  isSteamImportedGame,
} from "@renderer/helpers";
import "./repacks-modal.scss";

/** Host origin of an HTTP(S) download URI; null for magnets and garbage. */
const downloadUriHost = (uri: string): string | null => {
  try {
    const url = new URL(uri.trim());
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return url.origin;
  } catch {
    return null;
  }
};

const formatThroughput = (bytesPerSecond: number): string => {
  if (bytesPerSecond >= 1024 * 1024) {
    return `${(bytesPerSecond / (1024 * 1024)).toFixed(1)} MB/s`;
  }
  return `${Math.max(1, Math.round(bytesPerSecond / 1024))} KB/s`;
};

/** Higher = better quality; -1 = never measured. */
const qualityRank = (health: DownloadSourceHealth | null): number => {
  if (!health || health.status === "unreachable") return health ? 0 : -1;
  switch (health.grade) {
    case "fast":
      return 4;
    case "medium":
      return 3;
    case "slow":
      return 2;
    default:
      return 1;
  }
};

export interface RepacksModalProps {
  visible: boolean;
  startDownload: (
    repack: GameRepack,
    downloader: Downloader,
    downloadPath: string,
    automaticallyExtract: boolean,
    addToQueueOnly?: boolean,
    fileIndices?: number[],
    selectedFilesSize?: number | null,
    automaticallyDeleteArchiveFiles?: boolean,
    signal?: AbortSignal
  ) => Promise<{ ok: boolean; error?: string }>;
  onClose: () => void;
}

export function RepacksModal({
  visible,
  startDownload,
  onClose,
}: Readonly<RepacksModalProps>) {
  const [filteredRepacks, setFilteredRepacks] = useState<GameRepack[]>([]);
  const [repack, setRepack] = useState<GameRepack | null>(null);
  const [showSelectFolderModal, setShowSelectFolderModal] = useState(false);
  const [downloadSources, setDownloadSources] = useState<DownloadSource[]>([]);
  const [selectedFingerprints, setSelectedFingerprints] = useState<string[]>(
    []
  );
  const [filterTerm, setFilterTerm] = useState("");

  /** Persisted/measured quality scores keyed by download host origin. */
  const [uriHealth, setUriHealth] = useState<
    Record<string, DownloadSourceHealth>
  >({});
  const [isProbingHealth, setIsProbingHealth] = useState(false);
  const [sortByQuality, setSortByQuality] = useState(false);

  const [lastCheckTimestamp, setLastCheckTimestamp] = useState<string | null>(
    null
  );
  const [isLoadingTimestamp, setIsLoadingTimestamp] = useState(true);
  const [viewedRepackIds, setViewedRepackIds] = useState<Set<string>>(
    new Set()
  );

  const { game, repacks } = useContext(gameDetailsContext);

  const { t } = useTranslation("game_details");

  const { formatDate } = useDate();
  const navigate = useNavigate();
  const dispatch = useAppDispatch();
  const userPreferences = useAppSelector(
    (state) => state.userPreferences.value
  );

  useEffect(() => {
    const fetchDownloadSources = async () => {
      const sources = (await levelDBService.values(
        "downloadSources"
      )) as DownloadSource[];
      const sorted = orderBy(sources, "createdAt", "desc");
      setDownloadSources(sorted);
    };

    fetchDownloadSources();
  }, []);

  useEffect(() => {
    const fetchLastCheckTimestamp = async () => {
      setIsLoadingTimestamp(true);

      try {
        const timestamp = (await levelDBService.get(
          "downloadSourcesSinceValue",
          null,
          "utf8"
        )) as string | null;

        setLastCheckTimestamp(timestamp);
      } catch {
        setLastCheckTimestamp(null);
      } finally {
        setIsLoadingTimestamp(false);
      }
    };

    if (visible && userPreferences?.enableNewDownloadOptionsBadges !== false) {
      fetchLastCheckTimestamp();
    } else {
      setIsLoadingTimestamp(false);
    }
  }, [visible, repacks, userPreferences?.enableNewDownloadOptionsBadges]);

  useEffect(() => {
    if (
      visible &&
      game?.newDownloadOptionsCount &&
      game.newDownloadOptionsCount > 0
    ) {
      const gameKey = getGameKey(game.shop, game.objectId);
      levelDBService
        .get(gameKey, "games")
        .then((gameData) => {
          if (gameData) {
            const updated = {
              ...(gameData as Game),
              newDownloadOptionsCount: undefined,
            };
            return levelDBService.put(gameKey, updated, "games");
          }
          return Promise.resolve();
        })
        .catch(() => {});

      const gameId = `${game.shop}:${game.objectId}`;
      dispatch(clearNewDownloadOptions({ gameId }));
    }
  }, [visible, game, dispatch]);

  const sortedRepacks = useMemo(() => {
    const base = orderBy(repacks, [(repack) => repack.uploadDate], ["desc"]);

    if (!sortByQuality) return base;

    return orderBy(
      base,
      [
        (repack) => {
          for (const uri of Array.isArray(repack.uris) ? repack.uris : []) {
            const host = downloadUriHost(uri);
            if (host && uriHealth[host]) return qualityRank(uriHealth[host]);
          }
          return -1;
        },
        (repack) => repack.uploadDate,
      ],
      ["desc", "desc"]
    );
  }, [repacks, sortByQuality, uriHealth]);

  const getRepackAvailabilityStatus = (
    repack: GameRepack
  ): "online" | "partial" | "offline" => {
    const uris = Array.isArray(repack.uris) ? repack.uris : [];
    const unavailableSet = new Set(repack.unavailableUris ?? []);
    const availableCount = uris.filter(
      (uri) => !unavailableSet.has(uri)
    ).length;
    const unavailableCount = uris.length - availableCount;

    if (uris.length === 0) return "offline";
    if (unavailableCount === 0) return "online";
    if (availableCount === 0) return "offline";
    return "partial";
  };

  useEffect(() => {
    const term = filterTerm.trim().toLowerCase();

    const byTerm = sortedRepacks.filter((repack) => {
      if (!term) return true;
      const lowerTitle = repack.title.toLowerCase();
      const lowerRepacker = repack.downloadSourceName.toLowerCase();
      return lowerTitle.includes(term) || lowerRepacker.includes(term);
    });

    const bySource = byTerm.filter((repack) => {
      if (selectedFingerprints.length === 0) return true;

      return downloadSources.some(
        (src) =>
          src.fingerprint &&
          selectedFingerprints.includes(src.fingerprint) &&
          src.name === repack.downloadSourceName
      );
    });

    setFilteredRepacks(bySource);
  }, [sortedRepacks, filterTerm, selectedFingerprints, downloadSources]);

  const handleRepackClick = (repack: GameRepack) => {
    setRepack(repack);
    setShowSelectFolderModal(true);
    setViewedRepackIds((prev) => new Set(prev).add(repack.id));
  };

  const handleFilter: React.ChangeEventHandler<HTMLInputElement> = (event) => {
    setFilterTerm(event.target.value);
  };

  const toggleFingerprint = (fingerprint: string) => {
    setSelectedFingerprints((prev) =>
      prev.includes(fingerprint)
        ? prev.filter((f) => f !== fingerprint)
        : [...prev, fingerprint]
    );
  };

  const checkIfLastDownloadedOption = (repack: GameRepack) => {
    if (!game?.download) return false;
    if (!Array.isArray(repack.uris)) return false;
    return repack.uris.some((uri) => uri.includes(game.download!.uri));
  };

  const isNewRepack = (repack: GameRepack): boolean => {
    if (isLoadingTimestamp) return false;

    if (viewedRepackIds.has(repack.id)) return false;

    if (!lastCheckTimestamp || !repack.createdAt) {
      return false;
    }

    try {
      const lastCheckDate = new Date(lastCheckTimestamp);

      if (isNaN(lastCheckDate.getTime())) {
        return false;
      }

      const lastCheckUtc = lastCheckDate.toISOString();

      return repack.createdAt > lastCheckUtc;
    } catch {
      return false;
    }
  };

  const [isFilterDrawerOpen, setIsFilterDrawerOpen] = useState(false);
  const steamOptionTerm = filterTerm.trim().toLowerCase();
  const isNonSteamExecutable = useIsNonSteamExecutable(game);
  const showSteamOption =
    (canDownloadOnSteam(game) ||
      (isSteamImportedGame(game) && isNonSteamExecutable)) &&
    selectedFingerprints.length === 0 &&
    (!steamOptionTerm ||
      "steam".includes(steamOptionTerm) ||
      (game?.title ?? "").toLowerCase().includes(steamOptionTerm));

  const handleSteamOptionClick = () => {
    if (!game) return;

    void window.electron.installGameOnSteam(game.objectId);
    onClose();
  };

  useEffect(() => {
    if (!visible) {
      setFilterTerm("");
      setSelectedFingerprints([]);
      setIsFilterDrawerOpen(false);
      setSortByQuality(false);
      return;
    }

    // Hydrate the quality badges from the persisted scores — no network
    // traffic, just what the last measurement left behind.
    const uris = repacks.flatMap((repack) =>
      Array.isArray(repack.uris) ? repack.uris : []
    );

    if (uris.length === 0) return;

    window.electron
      .getCachedDownloadUrisHealth(uris)
      .then((health) => {
        setUriHealth((current) => ({ ...current, ...health }));
      })
      .catch(() => undefined);
  }, [visible, repacks]);

  const handleProbeSourceQuality = async () => {
    // One sample URI per host is enough: the score is per host.
    const seenHosts = new Set<string>();
    const sampleUris: string[] = [];

    for (const repack of filteredRepacks.length
      ? filteredRepacks
      : sortedRepacks) {
      for (const uri of Array.isArray(repack.uris) ? repack.uris : []) {
        const host = downloadUriHost(uri);
        if (!host || seenHosts.has(host)) continue;
        seenHosts.add(host);
        sampleUris.push(uri);
      }
    }

    if (sampleUris.length === 0) return;

    setIsProbingHealth(true);
    try {
      const health = await window.electron.probeDownloadUrisHealth(sampleUris);
      setUriHealth((current) => ({ ...current, ...health }));
    } catch {
      // Individual failures are already reflected per host as
      // "unreachable" scores; a global error keeps the previous badges.
    } finally {
      setIsProbingHealth(false);
    }
  };

  const getRepackHealth = (repack: GameRepack): DownloadSourceHealth | null => {
    for (const uri of Array.isArray(repack.uris) ? repack.uris : []) {
      const host = downloadUriHost(uri);
      if (host && uriHealth[host]) return uriHealth[host];
    }
    return null;
  };

  return (
    <>
      <DownloadSettingsModal
        visible={showSelectFolderModal}
        onClose={() => setShowSelectFolderModal(false)}
        startDownload={startDownload}
        repack={repack}
      />

      <Modal
        visible={visible}
        title={t("download_options_title")}
        description={t("repacks_modal_description")}
        onClose={onClose}
      >
        <div
          className={`repacks-modal__filter-container ${isFilterDrawerOpen ? "repacks-modal__filter-container--drawer-open" : ""}`}
        >
          <div className="repacks-modal__filter-top">
            <TextField
              placeholder={t("filter")}
              value={filterTerm}
              onChange={handleFilter}
            />
            {repacks.length > 0 && (
              <Button
                type="button"
                theme="outline"
                disabled={isProbingHealth}
                onClick={handleProbeSourceQuality}
                className="repacks-modal__filter-toggle"
              >
                {isProbingHealth
                  ? t("source_quality_testing")
                  : t("source_quality_test")}
              </Button>
            )}
            {repacks.length > 0 && (
              <Button
                type="button"
                theme={sortByQuality ? "primary" : "outline"}
                onClick={() => setSortByQuality(!sortByQuality)}
                className="repacks-modal__filter-toggle"
              >
                {sortByQuality
                  ? t("source_quality_sort_active")
                  : t("source_quality_sort")}
              </Button>
            )}
            {downloadSources.length > 0 && (
              <Button
                type="button"
                theme="outline"
                onClick={() => setIsFilterDrawerOpen(!isFilterDrawerOpen)}
                className="repacks-modal__filter-toggle"
              >
                {t("filter_by_source")}
                {isFilterDrawerOpen ? <ChevronUpIcon /> : <ChevronDownIcon />}
              </Button>
            )}
          </div>

          <div
            className={`repacks-modal__download-sources ${isFilterDrawerOpen ? "repacks-modal__download-sources--open" : ""}`}
          >
            <div className="repacks-modal__source-grid">
              {downloadSources
                .filter(
                  (
                    source
                  ): source is DownloadSource & { fingerprint: string } =>
                    source.fingerprint !== undefined
                )
                .map((source) => {
                  const label = source.name || source.url;
                  const truncatedLabel =
                    label.length > 16 ? label.substring(0, 16) + "..." : label;
                  return (
                    <div
                      key={source.fingerprint}
                      className="repacks-modal__source-item"
                    >
                      <CheckboxField
                        label={truncatedLabel}
                        checked={selectedFingerprints.includes(
                          source.fingerprint
                        )}
                        onChange={() => toggleFingerprint(source.fingerprint)}
                      />
                    </div>
                  );
                })}
            </div>
          </div>
        </div>

        <div className="repacks-modal__repacks">
          {showSteamOption && game && (
            <Button
              theme="dark"
              onClick={handleSteamOptionClick}
              className="repacks-modal__repack-button"
            >
              <span
                className="repacks-modal__availability-orb repacks-modal__availability-orb--online"
                data-tooltip-id="availability-orb-steam"
                data-tooltip-content={t("source_online")}
              />
              <Tooltip id="availability-orb-steam" />

              <p className="repacks-modal__repack-title repacks-modal__steam-title">
                <SteamIcon size={16} />
                {game.title}
              </p>

              <p className="repacks-modal__repack-info">
                {t("download_on_steam")}
              </p>
            </Button>
          )}

          {showSteamOption && filteredRepacks.length > 0 && (
            <div className="repacks-modal__separator" />
          )}

          {filteredRepacks.length === 0
            ? !showSteamOption && (
                <div className="repacks-modal__no-results">
                  <div className="repacks-modal__no-results-content">
                    <div className="repacks-modal__no-results-text">
                      {t("no_repacks_found")}
                    </div>
                    <div className="repacks-modal__no-results-button">
                      <Button
                        type="button"
                        theme="primary"
                        onClick={() => {
                          onClose();
                          navigate("/settings?tab=download_sources");
                        }}
                      >
                        <PlusCircleIcon />
                        {t("add_download_source", { ns: "settings" })}
                      </Button>
                    </div>
                  </div>
                </div>
              )
            : filteredRepacks.map((repack) => {
                const isLastDownloadedOption =
                  checkIfLastDownloadedOption(repack);
                const availabilityStatus = getRepackAvailabilityStatus(repack);
                const tooltipId = `availability-orb-${repack.id}`;
                const health = getRepackHealth(repack);
                const qualityKey =
                  health?.status === "unreachable"
                    ? "offline"
                    : (health?.grade ?? null);

                return (
                  <Button
                    key={repack.id}
                    theme="dark"
                    onClick={() => handleRepackClick(repack)}
                    className="repacks-modal__repack-button"
                  >
                    <span
                      className={`repacks-modal__availability-orb repacks-modal__availability-orb--${availabilityStatus}`}
                      data-tooltip-id={tooltipId}
                      data-tooltip-content={t(`source_${availabilityStatus}`)}
                    />
                    <Tooltip id={tooltipId} />

                    <p className="repacks-modal__repack-title">
                      {repack.title}
                      {userPreferences?.enableNewDownloadOptionsBadges !==
                        false &&
                        isNewRepack(repack) && (
                          <span className="repacks-modal__new-badge">
                            {t("new_download_option")}
                          </span>
                        )}
                    </p>

                    {isLastDownloadedOption && (
                      <Badge>{t("last_downloaded_option")}</Badge>
                    )}

                    <p className="repacks-modal__repack-info">
                      {repack.fileSize} - {repack.downloadSourceName} -{" "}
                      {repack.uploadDate ? formatDate(repack.uploadDate) : ""}
                    </p>

                    {qualityKey && health && (
                      <span
                        className={`repacks-modal__quality-badge repacks-modal__quality-badge--${qualityKey}`}
                      >
                        {[
                          t(
                            `source_quality_${qualityKey === "offline" ? "offline" : qualityKey}`
                          ),
                          health.throughputBytesPerSecond
                            ? formatThroughput(health.throughputBytesPerSecond)
                            : health.latencyMs != null
                              ? t("source_quality_latency", {
                                  latency: health.latencyMs,
                                })
                              : null,
                        ]
                          .filter(Boolean)
                          .join(" · ")}
                      </span>
                    )}
                  </Button>
                );
              })}
        </div>
      </Modal>
    </>
  );
}
