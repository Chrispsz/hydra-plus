import { db } from "../level";
import { levelKeys } from "./keys";
import type { DownloadHostStat } from "@types";

/**
 * Real download outcomes per HTTP host, written by the download pipeline
 * (completions and activation failures). Used to rank download options
 * without any network probing.
 */
export const downloadHostStatsSublevel = db.sublevel<string, DownloadHostStat>(
  levelKeys.downloadHostStats,
  {
    valueEncoding: "json",
  }
);
