import { getDownloadHostStats } from "@main/services/download/download-host-stats";

import { registerEvent } from "../register-event";

/**
 * Read the real download outcomes recorded for the hosts behind these
 * download URIs. Read-only — no network traffic.
 */
export const getDownloadHostStatsEvent = async (
  _event: Electron.IpcMainInvokeEvent,
  uris: string[]
) => getDownloadHostStats(uris ?? []);

registerEvent("getDownloadHostStats", getDownloadHostStatsEvent);
