import { registerEvent } from "../register-event";
import { UpdateManager } from "@main/services/update-manager";

/**
 * Triggers the in-app update download on demand (banner "download now").
 * The response payload is irrelevant: progress and completion are streamed
 * through the "autoUpdaterEvent" channel the banner already listens to.
 */
const downloadUpdate = async () => {
  await UpdateManager.downloadUpdate();
};

registerEvent("downloadUpdate", downloadUpdate);
