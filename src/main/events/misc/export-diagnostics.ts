import { registerEvent } from "../register-event";

import { exportDiagnostics } from "@main/services/diagnostics";

registerEvent("exportDiagnostics", async () => {
  return exportDiagnostics();
});
