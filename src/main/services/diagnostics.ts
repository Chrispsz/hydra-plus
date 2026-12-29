import { app } from "electron";
import fs from "node:fs/promises";
import path from "node:path";

import { logsPath } from "@main/constants";
import { db, levelKeys } from "@main/level";
import { describeLinuxDesktopIntegration } from "@main/helpers/linux-desktop-integration";
import { isGoogleClientIdConfiguredAtBuildTime } from "./cloud-save/remote-store/google-drive/config";
import {
  isGoogleDriveLinked,
  isGoogleDriveTokenPlaintextFallback,
} from "./cloud-save/remote-store/google-drive/drive-token-store";
import { redactSecrets } from "./log-redaction";
import { buildCloudSaveGamesSection } from "./cloud-save/cloud-save-diagnostics";
import type { UserPreferences } from "@types";

/**
 * Diagnostic dossier: everything support needs to debug a user report, and
 * nothing that grants account access. Tokens (Google Drive refresh/access)
 * are never read into the dossier; only link status flags are reported.
 * Log tails also pass through the shared redaction pass — they can contain
 * secrets that older builds logged by accident.
 */

const LOG_TAIL_LINES = 200;

const readTail = async (fileName: string): Promise<string> => {
  const filePath = path.join(logsPath, fileName);

  try {
    const content = await fs.readFile(filePath, "utf8");
    const lines = content.split(/\r?\n/);
    const tail = redactSecrets(
      lines.length > LOG_TAIL_LINES
        ? `[... ${lines.length - LOG_TAIL_LINES} earlier lines omitted ...]\n` +
            lines.slice(-LOG_TAIL_LINES).join("\n")
        : content.trimEnd()
    );

    return tail.length > 0 ? tail : "(empty)";
  } catch {
    return "(not created yet)";
  }
};

const CLOUD_SAVE_LOG_PATTERN =
  /\[Cloud Save\]|cloud_save_|Google Drive|Drive blob|Drive folder|sudo|Elevated kill|Process needs elevation/;

/**
 * Multi-line log entries (object dumps) belong to the line that opened
 * them, so the filter keeps a matched line together with its indented
 * continuation lines.
 */
const readFilteredTail = async (maxLines: number): Promise<string> => {
  const entries: string[] = [];

  // The [Cloud Save] lines are info-level: logs.txt/error.txt alone miss
  // every one of them (the 2026-12-29 dossier came out empty because of
  // that), so info.txt must be scanned too.
  for (const fileName of ["logs.txt", "info.txt", "error.txt"]) {
    const content = await fs
      .readFile(path.join(logsPath, fileName), "utf8")
      .catch(() => "");

    const lines = content.split(/\r?\n/);
    let current: string[] | null = null;

    const flush = () => {
      if (current && current.length) entries.push(current.join("\n"));
      current = null;
    };

    for (const line of lines) {
      if (/^\[\d{4}-\d{2}-\d{2} /.test(line)) {
        flush();
        if (CLOUD_SAVE_LOG_PATTERN.test(line)) current = [line];
      } else if (current) {
        current.push(line);
      }
    }
    flush();
  }

  if (entries.length === 0) return "(no cloud save lines yet)";

  return redactSecrets(
    (entries.length > maxLines
      ? `[... ${entries.length - maxLines} earlier entries omitted ...]\n`
      : "") + entries.slice(-maxLines).join("\n")
  );
};

const buildDiagnosticsDossier = async (): Promise<string> => {
  const preferences = await db
    .get<string, UserPreferences | null>(levelKeys.userPreferences, {
      valueEncoding: "json",
    })
    .catch(() => null);

  const [driveLinked, tokenPlaintextFallback] = await Promise.all([
    isGoogleDriveLinked().catch(() => false),
    isGoogleDriveTokenPlaintextFallback().catch(() => false),
  ]);

  const sections: string[] = [];

  sections.push(
    [
      "Hydra Plus diagnostics",
      `generated_at: ${new Date().toISOString()}`,
      "",
      "app:",
      `  version: ${app.getVersion()}`,
      `  platform: ${process.platform}`,
      `  arch: ${process.arch}`,
      `  electron: ${process.versions.electron}`,
      `  chrome: ${process.versions.chrome}`,
      `  node: ${process.versions.node}`,
      ...describeLinuxDesktopIntegration(),
    ].join("\n")
  );

  sections.push(
    [
      "cloud save (google drive):",
      `  linked: ${driveLinked}`,
      `  client_configured_at_build: ${isGoogleClientIdConfiguredAtBuildTime()}`,
      `  client_configured_at_runtime: ${Boolean(
        preferences?.googleDriveClientId
      )}`,
      `  token_plaintext_fallback: ${tokenPlaintextFallback}`,
      `  periodic_sync_minutes: ${
        preferences?.cloudSavePeriodicSyncMinutes ?? "(default 30)"
      }`,
      `  snapshot_retention: ${
        preferences?.cloudSaveSnapshotRetention ?? "(default 20)"
      }`,
    ].join("\n")
  );

  sections.push(
    [
      "settings (update/download relevant):",
      `  enable_auto_install: ${
        preferences?.enableAutoInstall ?? "(default true)"
      }`,
      `  downloads_path: ${preferences?.downloadsPath ?? "(default)"}`,
      `  seed_after_download: ${
        preferences?.seedAfterDownloadComplete ?? "(default false)"
      }`,
      `  max_download_speed_bytes: ${
        preferences?.maxDownloadSpeedBytesPerSecond ?? "(unlimited)"
      }`,
    ].join("\n")
  );

  // Cloud save lines are the ones support needs for "my saves never
  // uploaded"; the generic tail usually starts after them.
  sections.push(
    [
      "cloud save log lines (last 400, all files):",
      await readFilteredTail(400),
    ].join("\n")
  );

  sections.push(await buildCloudSaveGamesSection());

  for (const logFile of ["logs.txt", "info.txt", "error.txt", "network.txt"]) {
    sections.push([`log ${logFile}:`, await readTail(logFile)].join("\n"));
  }

  return sections.join("\n\n") + "\n";
};

export const exportDiagnostics = async (): Promise<string> => {
  const dossier = await buildDiagnosticsDossier();

  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const fileName = `hydra-plus-diagnostics-${stamp}.txt`;

  const targetDirectory = app.getPath("downloads");
  await fs.mkdir(targetDirectory, { recursive: true });

  const targetPath = path.join(targetDirectory, fileName);
  await fs.writeFile(targetPath, dossier, "utf8");

  return targetPath;
};
