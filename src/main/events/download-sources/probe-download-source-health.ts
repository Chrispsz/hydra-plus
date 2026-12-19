import { probeDownloadSourceHealth } from "@main/services/download/download-source-health";

import { registerEvent } from "../register-event";

export const probeDownloadSourceHealthEvent = async (
  _event: Electron.IpcMainInvokeEvent,
  sourceUrl: string
) => probeDownloadSourceHealth(sourceUrl);

registerEvent("probeDownloadSourceHealth", probeDownloadSourceHealthEvent);
