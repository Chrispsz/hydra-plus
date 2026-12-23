import { Downloader } from "@shared";

export const DOWNLOADER_NAME = {
  [Downloader.Torrent]: "Torrent",
  [Downloader.Gofile]: "Gofile",
  [Downloader.PixelDrain]: "PixelDrain",
  [Downloader.Datanodes]: "Datanodes",
  [Downloader.Mediafire]: "Mediafire",
  [Downloader.FuckingFast]: "FuckingFast",
  [Downloader.Hydra]: "Nimbus",
  [Downloader.Rootz]: "Rootz",
  [Downloader.ArchiveOrg]: "Archive.org",
  [Downloader.VikingFile]: "VikingFile",
};

export const MAX_MINUTES_TO_SHOW_IN_PLAYTIME = 120;

export const MILLISECONDS_IN_HOUR = 60 * 60 * 1000;

export const REVIEW_MIN_PLAYTIME_IN_MS = 1 * MILLISECONDS_IN_HOUR;

export const REVIEW_PROMPT_DISMISS_TTL_IN_MS = 7 * 24 * 60 * 60 * 1000;

export const REVIEW_BANNER_IMAGE_SIZE = { width: 960, height: 140 };

export const MAX_DOWNLOAD_SPEED_HISTORY = 300;

// Mirror of the $motion-fast token in src/renderer/src/scss/globals.scss.
// The modal exit (content scale-fade-out + backdrop fade-out) runs for exactly
// this long before the modal tree unmounts — change this together with the
// matching animation-duration rules in modal.scss / backdrop.scss.
export const MODAL_EXIT_DURATION_MS = 150;
