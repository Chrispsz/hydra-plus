import { HydraApi } from "@main/services/hydra-api";

interface UnlockResponse {
  link: string;
}

/**
 * VikingFile resolves through the Hydra API unlock proxy, the same way
 * Datanodes does — the direct site flow was upstream's first attempt and
 * was replaced by this proxy before the final Electron release, so the
 * fork ships the proxy version (no extra env var needed).
 */
export class VikingFileApi {
  public static async getDownloadUrl(uri: string): Promise<string> {
    const response = await HydraApi.post<UnlockResponse>(
      "/hosters/vikingfile/unlock",
      { url: uri }
    );

    if (!response?.link) {
      throw new Error("Failed to unlock VikingFile URL");
    }

    return response.link;
  }
}
