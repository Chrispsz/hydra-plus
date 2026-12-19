import axios from "axios";

import { logger } from "../logger";
import type { DownloadSourceHealth } from "@types";

/**
 * Per-source latency diagnostics for Settings > Fontes. Each probe is a
 * HEAD request with a hard timeout; results are cached for a minute so
 * opening the settings page or refreshing a list of sources never turns
 * into a burst of requests. A source that answers slowly or not at all is
 * reported instead of silently slowing every search that consults it.
 */

const HEALTH_CACHE_TTL_MS = 60_000;
const HEALTH_TIMEOUT_MS = 6_000;

const healthCache = new Map<
  string,
  { entry: DownloadSourceHealth; expiresAt: number }
>();

export const probeDownloadSourceHealth = async (
  sourceUrl: string
): Promise<DownloadSourceHealth> => {
  const normalizedUrl = sourceUrl.trim();
  if (!normalizedUrl) {
    return {
      status: "unreachable",
      latencyMs: null,
      httpStatus: null,
      checkedAt: new Date().toISOString(),
    };
  }

  const cached = healthCache.get(normalizedUrl);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.entry;
  }

  const startedAt = performance.now();
  let entry: DownloadSourceHealth;

  try {
    const response = await axios.head(normalizedUrl, {
      timeout: HEALTH_TIMEOUT_MS,
      maxRedirects: 5,
      validateStatus: (status) => status >= 200 && status < 400,
    });

    entry = {
      status: "healthy",
      latencyMs: Math.round(performance.now() - startedAt),
      httpStatus: response.status,
      checkedAt: new Date().toISOString(),
    };
  } catch (error) {
    const httpStatus =
      axios.isAxiosError(error) && error.response?.status
        ? error.response.status
        : null;

    entry = {
      status: "unreachable",
      latencyMs: Math.round(performance.now() - startedAt),
      httpStatus,
      checkedAt: new Date().toISOString(),
    };

    logger.warn("Download source health check failed", {
      url: normalizedUrl,
      httpStatus,
      errorName: error instanceof Error ? error.name : "UnknownError",
    });
  }

  healthCache.set(normalizedUrl, {
    entry,
    expiresAt: Date.now() + HEALTH_CACHE_TTL_MS,
  });

  return entry;
};
