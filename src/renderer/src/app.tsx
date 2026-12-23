import { BottomPanel, Header, Sidebar, Toast } from "@renderer/components";
import { levelDBService } from "@renderer/services/leveldb.service";
import {
  DashIcon,
  ScreenFullIcon,
  ScreenNormalIcon,
  XIcon,
} from "@primer/octicons-react";
import {
  useAppDispatch,
  useAppSelector,
  useDownload,
  useLibrary,
  useToast,
} from "@renderer/hooks";
import { useDownloadOptionsListener } from "@renderer/hooks/use-download-options-listener";
import i18n from "i18next";
import { useCallback, useEffect, useRef, useState } from "react";

import {
  clearExtraction,
  closeToast,
  setExtractionProgress,
  setGameRunning,
  setUserPreferences,
  toggleDraggingDisabled,
} from "@renderer/features";
import { useUserDetails } from "@renderer/hooks";
import { useTranslation } from "react-i18next";
import { Outlet, useLocation, useNavigate } from "react-router-dom";
import { ArchiveDeletionModal } from "./pages/downloads/archive-deletion-error-modal";

import type { UserPreferences } from "@types";
import "./app.scss";

export interface AppProps {
  children: React.ReactNode;
}

export function App() {
  const contentRef = useRef<HTMLDivElement>(null);
  const { updateLibrary, library, downloadLibrary } = useLibrary();

  // Listen for new download options updates
  useDownloadOptionsListener();

  const { t } = useTranslation("app");

  const { clearDownload, setLastPacket, lastPacket } = useDownload();

  const dispatch = useAppDispatch();

  const navigate = useNavigate();
  const location = useLocation();

  const toast = useAppSelector((state) => state.toast);

  const { showErrorToast } = useToast();

  const [showArchiveDeletionModal, setShowArchiveDeletionModal] =
    useState(false);
  const [archivePaths, setArchivePaths] = useState<string[]>([]);

  const { fetchUserDetails, clearUserDetails } = useUserDetails();

  // Idle cost: hero trailers and animated catalogue art keep decoding (and
  // repainting transparent Wayland surfaces) while the window has no focus.
  // Chromium throttles hidden windows, but a visible-but-unfocused one keeps
  // the full frame budget. Videos that were playing are paused on blur and
  // resumed on focus — the same contract upstream applies to its animated
  // art with "pause page animations while the window is unfocused".
  useEffect(() => {
    const RESUME_FLAG = "data-hydra-resume-on-focus";

    const pauseVideos = () => {
      document.querySelectorAll<HTMLVideoElement>("video").forEach((video) => {
        if (video.paused) return;
        video.setAttribute(RESUME_FLAG, "true");
        video.pause();
      });
    };

    const resumeVideos = () => {
      document
        .querySelectorAll<HTMLVideoElement>(`video[${RESUME_FLAG}]`)
        .forEach((video) => {
          video.removeAttribute(RESUME_FLAG);
          video.play().catch(() => undefined);
        });
    };

    const onWindowBlur = () => pauseVideos();
    const onWindowFocus = () => resumeVideos();

    window.addEventListener("blur", onWindowBlur);
    window.addEventListener("focus", onWindowFocus);

    return () => {
      window.removeEventListener("blur", onWindowBlur);
      window.removeEventListener("focus", onWindowFocus);
    };
  }, []);

  useEffect(() => {
    // Bootstrap once on mount. The library keeps itself fresh through the
    // download/presence event subscriptions below (and on sign in/out), so
    // refetching everything on every route change only burned IPC and
    // re-rendered the whole tree on navigation.
    Promise.all([
      levelDBService.get("userPreferences", null, "json"),
      updateLibrary(),
      fetchUserDetails(),
    ]).then(([preferences]) => {
      dispatch(setUserPreferences(preferences as UserPreferences | null));
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- bootstrap only
  }, []);

  // Hydra account session lifecycle: the sign in flow opens the auth
  // window and the profile's download sources sync main-side; the
  // renderer only reflects the account state here.
  useEffect(() => {
    const unsubscribeSignIn = window.electron.onSignIn(() => {
      void fetchUserDetails();
    });
    const unsubscribeSignOut = window.electron.onSignOut(() => {
      clearUserDetails();
    });

    return () => {
      unsubscribeSignIn();
      unsubscribeSignOut();
    };
  }, [fetchUserDetails, clearUserDetails]);

  useEffect(() => {
    const unsubscribe = window.electron.onUserPreferencesUpdated(
      (preferences) => {
        if (!preferences) {
          dispatch(setUserPreferences(null));
          return;
        }

        if (preferences.language && preferences.language !== i18n.language) {
          void i18n.changeLanguage(preferences.language);
        }

        dispatch(setUserPreferences(preferences));
      }
    );

    return () => {
      unsubscribe();
    };
  }, [dispatch]);

  useEffect(() => {
    const unsubscribe = window.electron.onDownloadProgress(
      (downloadProgress) => {
        if (
          downloadProgress?.progress === 1 &&
          !downloadProgress.isCheckingFiles &&
          !downloadProgress.isDownloadingMetadata
        ) {
          clearDownload();
          updateLibrary();
          return;
        }

        setLastPacket(downloadProgress);
      }
    );

    return () => {
      unsubscribe();
    };
  }, [clearDownload, setLastPacket, updateLibrary]);

  useEffect(() => {
    const unsubscribe = window.electron.onHardDelete(() => {
      updateLibrary();
    });

    return () => unsubscribe();
  }, [updateLibrary]);

  useEffect(() => {
    if (!lastPacket?.gameId) return;

    const activeGame = downloadLibrary.find(
      (game) => game.id === lastPacket.gameId
    );

    if (!activeGame || activeGame.download?.status !== "active") {
      clearDownload();
    }
  }, [clearDownload, lastPacket?.gameId, downloadLibrary]);

  useEffect(() => {
    const unsubscribe = window.electron.onGamesRunning((gamesRunning) => {
      if (gamesRunning.length) {
        const lastGame = gamesRunning[gamesRunning.length - 1];
        const libraryGame = library.find(
          (library) => library.id === lastGame.id
        );

        if (libraryGame) {
          dispatch(
            setGameRunning({
              ...libraryGame,
              coverImageUrl: libraryGame.coverImageUrl ?? null,
              sessionDurationInMillis: lastGame.sessionDurationInMillis,
            })
          );
          return;
        }
      }
      dispatch(setGameRunning(null));
    });

    return () => {
      unsubscribe();
    };
  }, [dispatch, library]);

  useEffect(() => {
    const listeners = [
      window.electron.onLibraryBatchComplete(() => {
        updateLibrary();
      }),
      window.electron.onDownloadsUpdated(() => {
        updateLibrary();
      }),
      window.electron.onExtractionProgress((shop, objectId, progress) => {
        dispatch(setExtractionProgress({ shop, objectId, progress }));
      }),
      window.electron.onExtractionComplete(() => {
        dispatch(clearExtraction());
        updateLibrary();
      }),
      window.electron.onExtractionFailed((_shop, _objectId, failure) => {
        dispatch(clearExtraction());
        updateLibrary();

        if (failure?.reason === "unsupported-format") {
          showErrorToast(
            t("extraction_unsupported_format_title", { ns: "downloads" }),
            t("extraction_unsupported_format_description", {
              ns: "downloads",
              format: failure.format,
            })
          );
          return;
        }

        if (failure?.reason === "file-not-found") {
          showErrorToast(
            t("extraction_file_not_found_title", { ns: "downloads" }),
            t("extraction_file_not_found_description", { ns: "downloads" })
          );
          return;
        }

        showErrorToast(
          t("extraction_failed_title", { ns: "downloads" }),
          t("extraction_failed_description", { ns: "downloads" })
        );
      }),
      window.electron.onGameExecutableNotFound(() => {
        showErrorToast(
          t("executable_not_found_title", { ns: "game_details" }),
          t("executable_not_found_description", { ns: "game_details" })
        );
      }),
      window.electron.onDownloadHalted((gameTitle) => {
        updateLibrary();
        showErrorToast(
          t("download_halted_title", { ns: "downloads" }),
          t("download_halted_description", {
            ns: "downloads",
            title: gameTitle,
          })
        );
      }),
      window.electron.onDownloadFailed(({ gameTitle, error }) => {
        updateLibrary();
        showErrorToast(
          t("download_error", { ns: "game_details" }),
          [
            gameTitle,
            error
              ? t(error, { ns: "game_details", defaultValue: error })
              : null,
          ]
            .filter(Boolean)
            .join(": ")
        );
      }),
      window.electron.onArchiveDeletionPrompt((paths) => {
        setArchivePaths(paths);
        setShowArchiveDeletionModal(true);
      }),
    ];

    return () => {
      listeners.forEach((unsubscribe) => unsubscribe());
    };
  }, [updateLibrary, dispatch, showErrorToast, t]);

  useEffect(() => {
    const asyncScrollAndNotify = async () => {
      if (contentRef.current) contentRef.current.scrollTop = 0;
    };
    asyncScrollAndNotify();
  }, [location.pathname, location.search]);

  useEffect(() => {
    const observer = new MutationObserver(() => {
      const modal = document.body.querySelector("[data-hydra-dialog]");

      dispatch(toggleDraggingDisabled(Boolean(modal)));
    });

    observer.observe(document.body, {
      attributes: false,
      childList: true,
    });

    return () => observer.disconnect();
  }, [dispatch]);

  useEffect(() => {
    const unsubscribe = globalThis.electron.onNavigate((path) => {
      navigate(path);
    });

    return () => unsubscribe();
  }, [navigate]);

  const handleToastClose = useCallback(() => {
    dispatch(closeToast());
  }, [dispatch]);

  const [isWindowMaximized, setIsWindowMaximized] = useState(false);

  useEffect(() => {
    if (window.electron.platform !== "linux") return;

    if (window.electron.isWayland) {
      document.body.classList.add("window-rounded");
    }

    let cancelled = false;

    const applyMaximizeState = (isMaximized: boolean) => {
      if (cancelled) return;
      setIsWindowMaximized(isMaximized);
      document.body.classList.toggle("window-maximized", isMaximized);
    };

    window.electron.isMainWindowMaximized().then(applyMaximizeState);
    const unsubscribe =
      window.electron.onWindowMaximizeChange(applyMaximizeState);

    return () => {
      cancelled = true;
      unsubscribe();
      document.body.classList.remove("window-rounded");
      document.body.classList.remove("window-maximized");
    };
  }, []);

  return (
    <>
      {(window.electron.platform === "win32" ||
        window.electron.platform === "linux") && (
        <div
          className={`title-bar${
            window.electron.platform === "win32" ? " title-bar--windows" : ""
          }`}
        >
          <h4>Hydra</h4>

          {window.electron.platform === "linux" && (
            <div className="title-bar__window-controls">
              <button
                type="button"
                className="title-bar__window-control"
                onClick={() => window.electron.minimizeMainWindow()}
                title={t("header:minimize")}
                aria-label={t("header:minimize")}
              >
                <DashIcon size={16} />
              </button>
              <button
                type="button"
                className="title-bar__window-control"
                onClick={() => window.electron.toggleMaximizeMainWindow()}
                title={
                  isWindowMaximized ? t("header:restore") : t("header:maximize")
                }
                aria-label={
                  isWindowMaximized ? t("header:restore") : t("header:maximize")
                }
              >
                {isWindowMaximized ? (
                  <ScreenNormalIcon size={16} />
                ) : (
                  <ScreenFullIcon size={16} />
                )}
              </button>
              <button
                type="button"
                className="title-bar__window-control title-bar__window-control--close"
                onClick={() => window.electron.closeMainWindow()}
                title={t("header:close")}
                aria-label={t("header:close")}
              >
                <XIcon size={16} />
              </button>
            </div>
          )}
        </div>
      )}

      <Toast
        visible={toast.visible}
        title={toast.title}
        message={toast.message}
        type={toast.type}
        onClose={handleToastClose}
        duration={toast.duration}
      />

      <ArchiveDeletionModal
        visible={showArchiveDeletionModal}
        archivePaths={archivePaths}
        onClose={() => setShowArchiveDeletionModal(false)}
      />

      <main>
        <Sidebar />

        <article className="container">
          <Header />

          <section
            ref={contentRef}
            id="scrollableDiv"
            className="container__content"
          >
            <Outlet />
          </section>
        </article>
      </main>

      <BottomPanel />
    </>
  );
}
