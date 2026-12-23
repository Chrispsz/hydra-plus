import {
  getCachedDownloadUrisHealth,
  probeDownloadUrisHealth,
} from "@main/services/download/download-source-health";

import { registerEvent } from "../register-event";

/**
 * Read the persisted quality scores for the hosts behind these download
 * URIs. No network traffic.
 */
export const getCachedDownloadUrisHealthEvent = async (
  _event: Electron.IpcMainInvokeEvent,
  uris: string[]
) => getCachedDownloadUrisHealth(uris ?? []);

registerEvent("getCachedDownloadUrisHealth", getCachedDownloadUrisHealthEvent);

/**
 * Measure every unique host behind the given download URIs (ranged GET
 * with TTFB + throughput sampling) and return the scores per host origin.
 */
export const probeDownloadUrisHealthEvent = async (
  _event: Electron.IpcMainInvokeEvent,
  uris: string[]
) => probeDownloadUrisHealth(uris ?? []);

registerEvent("probeDownloadUrisHealth", probeDownloadUrisHealthEvent);
