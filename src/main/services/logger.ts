import { logsPath } from "@main/constants";
import log from "electron-log";
import path from "path";

import { sanitizeLoggedValue } from "./log-redaction";

type DepthAwareTransport = log.Transport & { depth: number };

const networkLog = log.create({ logId: "network" });
(networkLog.transports.ipc as DepthAwareTransport).depth = 12;
networkLog.transports.file.resolvePathFn = () =>
  path.join(logsPath, "network.txt");

log.transports.file.resolvePathFn = (
  _: log.PathVariables,
  message?: log.LogMessage | undefined
) => {
  if (message?.level === "error") {
    return path.join(logsPath, "error.txt");
  }

  if (message?.level === "info") {
    return path.join(logsPath, "info.txt");
  }

  return path.join(logsPath, "logs.txt");
};

/**
 * Last line of defense against secret leaks in the log files: replaces
 * axios errors (serialized `config` includes Authorization headers and
 * OAuth request bodies with refresh tokens) with a secret-free summary
 * and masks known token shapes in plain-string arguments. Applied to both
 * logger instances before any transport serializes the data.
 */
const redactionHook: log.Hook = (message) => {
  message.data = message.data.map(sanitizeLoggedValue);
  return message;
};

log.hooks.push(redactionHook);
networkLog.hooks.push(redactionHook);

log.errorHandler.startCatching({
  showDialog: false,
});

log.initialize();

export const logger = log.scope("main");
export const steamSyncLogger = log.scope("steam-sync");
export const networkLogger = networkLog.scope("network");
