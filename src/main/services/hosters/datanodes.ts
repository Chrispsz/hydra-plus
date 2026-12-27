import { AxiosError } from "axios";

import { HydraApi } from "../hydra-api";
import { logger } from "../logger";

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

export class DatanodesApi {
  public static async getDownloadUrl(uri: string): Promise<string> {
    for (let attempt = 0; ; attempt += 1) {
      try {
        const response = await HydraApi.post<UnlockResponse>(
          "/hosters/datanodes/unlock",
          { url: uri }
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
