import { AxiosError } from "axios";

import { HydraApi } from "../hydra-api";
import { logger } from "../logger";
import { DatanodesWebResolver } from "./datanodes-web";

interface UnlockResponse {
  link: string;
}

/**
 * The unlock endpoint sits behind Cloudflare and a transient origin outage
 * answers 502/503/504 — the evidence shows exactly that (origin_bad_gateway
 * bursts). A single short-delay retry absorbs the burst without turning a
 * real outage into request spam; every other status (401 entitlement, 404
 * gone file/route) keeps failing immediately as before.
 */
const TRANSIENT_UNLOCK_STATUSES = new Set([502, 503, 504]);
const UNLOCK_RETRY_DELAY_MS = 2_500;

const isRouterLevelNotFound = (error: AxiosError) => {
  if (error.response?.status !== 404) return false;
  const body = error.response?.data;
  // The route-missing signature is Go's router default; a missing file
  // answers with the API's own JSON error object instead.
  return typeof body === "string" && body.includes("404 page not found");
};

export class DatanodesApi {
  /**
   * API-first: the deployed backend removed the unlock route (observed
   * 2026-12-23 — confirmed 2026-12-29 against the very endpoint Hydra Neo
   * 5.0.4 ships with: only /hosters/vikingfile/unlock is still served), and
   * before the removal it answered 401 entitlement errors. Whenever the
   * API cannot unlock — missing route, entitlement, outage that survived
   * the retry — drive DataNodes' own web flow in a real Chromium window
   * instead. A cancellation is the one error that must not trigger the
   * fallback.
   */
  public static async getDownloadOptions(
    uri: string,
    signal?: AbortSignal
  ): Promise<{
    url: string;
    headers?: Record<string, string>;
  }> {
    try {
      const link = await this.unlockViaApi(uri, signal);
      return { url: link };
    } catch (error) {
      if (signal?.aborted || !DatanodesWebResolver.isUsable) {
        throw error;
      }

      if (error instanceof AxiosError && isRouterLevelNotFound(error)) {
        logger.warn(
          "[Datanodes] The Hydra API unlock route is gone (404 page not found); using the web resolver"
        );
      } else {
        logger.warn(
          "[Datanodes] The Hydra API could not unlock this link; using the web resolver",
          error instanceof Error ? error.message : error
        );
      }

      return DatanodesWebResolver.resolve(uri, signal);
    }
  }

  public static async getDownloadUrl(
    uri: string,
    signal?: AbortSignal
  ): Promise<string> {
    const { url } = await this.getDownloadOptions(uri, signal);
    return url;
  }

  private static async unlockViaApi(
    uri: string,
    signal?: AbortSignal
  ): Promise<string> {
    for (let attempt = 0; ; attempt += 1) {
      signal?.throwIfAborted();
      try {
        const response = await HydraApi.post<UnlockResponse>(
          "/hosters/datanodes/unlock",
          { url: uri },
          { signal }
        );

        if (!response?.link) {
          throw new Error("Failed to unlock Datanodes URL");
        }

        return response.link;
      } catch (error) {
        const status =
          error instanceof AxiosError ? error.response?.status : undefined;

        const isTransient =
          status !== undefined && TRANSIENT_UNLOCK_STATUSES.has(status);

        if (!isTransient || attempt >= 1) throw error;

        logger.warn(
          `Datanodes unlock answered ${status}; retrying once in ${UNLOCK_RETRY_DELAY_MS}ms`
        );
        await new Promise((resolve) =>
          setTimeout(resolve, UNLOCK_RETRY_DELAY_MS)
        );
      }
    }
  }
}
