import axios from "axios";
import UserAgent from "user-agents";

import { logger } from "../logger";
import { downloadSourceHealthSublevel } from "@main/level";
import type { DownloadSourceHealth } from "@types";

/**
 * Quality measurement for download hosts, used both by the sources picker
 * (per-repack quality badges) and by Settings > Fontes.
 *
 * Every probe is a ranged GET (256 KiB sample) that measures two things,
 * mirroring what download managers such as aria2 do when ranking mirrors:
 *
 *   - TTFB: time until the first response byte (DNS + TLS + server think);
 *   - throughput: bytes received after the first byte, sampled over a
 *     fixed window (the first ~300ms is TCP slow-start dominated, so a
 *     short window is the practical minimum for a stable estimate).
 *
 * Results are persisted per host in a LevelDB sublevel with a freshness
 * window, so reopening the picker shows last known scores instantly and
 * a re-test is only a click away. A 30s re-test cooldown prevents
 * hammering a host that was just measured.
 */

const SAMPLE_BYTES = 256 * 1024; // ranged GET size
const THROUGHPUT_WINDOW_MS = 3000; // sampling window after TTFB
const REQUEST_TIMEOUT_MS = 8000; // connection + TTFB budget
const HEALTH_CACHE_TTL_MS = 10 * 60_000; // persisted score freshness
const RETEST_COOLDOWN_MS = 30_000; // do not re-hit a just-measured host
const PROBE_CONCURRENCY = 4;

/** 30s safety valve for the sampling promise (axios timeout covers TTFB). */
const SAMPLING_HARD_STOP_MS = THROUGHPUT_WINDOW_MS + 1000;

export const DownloadSourceHealthGrade = {
  fast: 2,
  medium: 1,
  slow: 0,
} as const;

export type DownloadSourceGrade = DownloadSourceHealth["grade"];

const healthCache = new Map<
  string,
  { entry: DownloadSourceHealth; expiresAt: number }
>();

const randomUserAgent = () => new UserAgent().toString();

const gradeFor = (bytesPerSecond: number): DownloadSourceHealth["grade"] => {
  if (bytesPerSecond >= 2 * 1024 * 1024) return "fast"; // >= 2 MB/s
  if (bytesPerSecond >= 512 * 1024) return "medium"; // >= 512 KB/s
  return "slow";
};

/** Host origin for an arbitrary download URI; null when not HTTP(S). */
export const downloadUriHost = (uri: string): string | null => {
  try {
    const url = new URL(uri.trim());
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return url.origin;
  } catch {
    return null;
  }
};

const readPersisted = async (host: string) => {
  try {
    return await downloadSourceHealthSublevel.get(host);
  } catch {
    return undefined;
  }
};

const persist = async (host: string, entry: DownloadSourceHealth) => {
  try {
    await downloadSourceHealthSublevel.put(host, entry);
  } catch (error) {
    logger.warn("Failed to persist download source health", {
      host,
      errorName: error instanceof Error ? error.name : "UnknownError",
    });
  }
};

/**
 * Measure one download URI. Downloads at most a few hundred KiB: the
 * ranged sample is aborted after the throughput window closes.
 */
export const measureDownloadUri = async (
  uri: string
): Promise<DownloadSourceHealth> => {
  const startedAt = performance.now();
  let ttfbMs = 0;
  let bytes = 0;

  try {
    const response = await axios.get(uri.trim(), {
      headers: {
        Range: `bytes=0-${SAMPLE_BYTES - 1}`,
        "User-Agent": randomUserAgent(),
      },
      responseType: "stream",
      timeout: REQUEST_TIMEOUT_MS,
      maxRedirects: 4,
      validateStatus: (status) =>
        (status >= 200 && status < 400) ||
        // 416 Range Not Satisfiable still proves the host is alive and
        // reachable (e.g. zero-length files); treat it as healthy.
        status === 416,
      // Small responses may answer 200 with the full body; that is fine —
      // the sampler aborts after the window either way.
      decompress: false,
    });

    ttfbMs = Math.round(performance.now() - startedAt);

    await new Promise<void>((resolve) => {
      let finished = false;
      const finish = () => {
        if (finished) return;
        finished = true;
        response.data.destroy();
        resolve();
      };

      const windowStart = performance.now();
      response.data.on("data", (chunk: Buffer) => {
        bytes += chunk.length;
        if (
          performance.now() - windowStart >= THROUGHPUT_WINDOW_MS ||
          bytes >= SAMPLE_BYTES * 4
        ) {
          finish();
        }
      });
      response.data.once("error", finish);
      response.data.once("end", finish);
      response.data.once("close", finish);
      const hardStop = setTimeout(finish, SAMPLING_HARD_STOP_MS);
      response.data.once("close", () => clearTimeout(hardStop));
    });

    const windowSeconds = (performance.now() - startedAt - ttfbMs) / 1000;
    const bytesPerSecond =
      windowSeconds > 0.2 ? Math.round(bytes / windowSeconds) : 0;

    return {
      status: "healthy",
      latencyMs: ttfbMs,
      httpStatus: response.status,
      checkedAt: new Date().toISOString(),
      throughputBytesPerSecond: bytes > 0 ? bytesPerSecond : null,
      grade: bytes > 0 ? gradeFor(bytesPerSecond) : "slow",
    };
  } catch (error) {
    const httpStatus =
      axios.isAxiosError(error) && error.response?.status
        ? error.response.status
        : null;

    logger.warn("Download source measurement failed", {
      host: downloadUriHost(uri) ?? uri,
      httpStatus,
      latencyMs: ttfbMs || Math.round(performance.now() - startedAt),
      errorName: error instanceof Error ? error.name : "UnknownError",
    });

    return {
      status: "unreachable",
      latencyMs: ttfbMs || Math.round(performance.now() - startedAt),
      httpStatus,
      checkedAt: new Date().toISOString(),
      throughputBytesPerSecond: null,
      grade: null,
    };
  }
};

const runWithConcurrency = async <T, R>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<R>
): Promise<void> => {
  let cursor = 0;
  const runners = Array.from(
    { length: Math.min(limit, items.length) },
    async () => {
      while (cursor < items.length) {
        const item = items[cursor++];
        await worker(item);
      }
    }
  );
  await Promise.all(runners);
};

/**
 * Health for one HTTP(S) source URL, used by Settings > Fontes. Falls
 * back to the persisted score when it is still fresh; force retests
 * after the cooldown.
 */
export const probeDownloadSourceHealth = async (
  sourceUrl: string
): Promise<DownloadSourceHealth> => {
  const host = downloadUriHost(sourceUrl);
  if (!host) {
    return {
      status: "unreachable",
      latencyMs: null,
      httpStatus: null,
      checkedAt: new Date().toISOString(),
      throughputBytesPerSecond: null,
      grade: null,
    };
  }

  const cached = healthCache.get(host);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.entry;
  }

  const entry = await measureDownloadUri(host);
  healthCache.set(host, {
    entry,
    expiresAt: Date.now() + HEALTH_CACHE_TTL_MS,
  });
  await persist(host, entry);

  return entry;
};

/**
 * Read the persisted scores for a list of download URIs. No network
 * traffic — used to hydrate the picker with last known quality badges.
 * Hosts without a stored score (or older than the freshness window) are
 * simply absent from the result.
 */
export const getCachedDownloadUrisHealth = async (
  uris: string[]
): Promise<Record<string, DownloadSourceHealth>> => {
  const hosts = [
    ...new Set(
      uris.map(downloadUriHost).filter((host): host is string => !!host)
    ),
  ];

  const result: Record<string, DownloadSourceHealth> = {};
  for (const host of hosts) {
    const persisted = await readPersisted(host);
    if (!persisted) continue;
    if (
      Date.now() - new Date(persisted.checkedAt).getTime() >
      HEALTH_CACHE_TTL_MS
    )
      continue;
    result[host] = persisted;
  }
  return result;
};

/**
 * Measure every unique host behind the given download URIs. Results are
 * returned per host origin and persisted. Magnet/torrent URIs cannot be
 * measured over HTTP and are skipped.
 */
export const probeDownloadUrisHealth = async (
  uris: string[]
): Promise<Record<string, DownloadSourceHealth>> => {
  const hosts = [
    ...new Set(
      uris.map(downloadUriHost).filter((host): host is string => !!host)
    ),
  ];

  const result: Record<string, DownloadSourceHealth> = {};
  const stale: string[] = [];

  for (const host of hosts) {
    const cached = healthCache.get(host);
    if (cached && cached.expiresAt > Date.now()) {
      result[host] = cached.entry;
      continue;
    }

    const persisted = await readPersisted(host);
    if (
      persisted &&
      Date.now() - new Date(persisted.checkedAt).getTime() < RETEST_COOLDOWN_MS
    ) {
      result[host] = persisted;
      healthCache.set(host, {
        entry: persisted,
        expiresAt: Date.now() + HEALTH_CACHE_TTL_MS,
      });
      continue;
    }

    stale.push(host);
  }

  await runWithConcurrency(stale, PROBE_CONCURRENCY, async (host) => {
    const entry = await measureDownloadUri(host);
    healthCache.set(host, {
      entry,
      expiresAt: Date.now() + HEALTH_CACHE_TTL_MS,
    });
    await persist(host, entry);
    result[host] = entry;
  });

  return result;
};
