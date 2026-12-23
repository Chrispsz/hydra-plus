import { db } from "../level";
import { levelKeys } from "./keys";
import type { DownloadSourceHealth } from "@types";

/**
 * Persisted quality scores for download hosts. Each entry is the result
 * of a ranged-GET measurement (TTFB + throughput sample) against one
 * host. Scores are written after every probe so the sources picker can
 * rank options without re-measuring on every open.
 */
export const downloadSourceHealthSublevel = db.sublevel<
  string,
  DownloadSourceHealth
>(levelKeys.downloadSourceHealth, {
  valueEncoding: "json",
});
