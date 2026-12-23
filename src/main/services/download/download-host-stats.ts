import { downloadHostStatsSublevel } from "@main/level";

import { logger } from "../logger";
import type { DownloadHostStat } from "@types";

/**
 * Cheap, honest ranking signal for download hosts: how real downloads
 * against each host actually ended. Recorded from the download pipeline
 * itself (completion and activation failure), never from network probes.
 *
 * Replaces the old ranged-GET health probe system, which was misleading:
 * torrent sources can never answer a probe, and a live HTTP response says
 * nothing about whether a full download from that host succeeds.
 */

/** Host of an HTTP(S) download URI; null for magnets and other URIs. */
export const downloadUriHost = (uri: string): string | null => {
  try {
    const url = new URL(uri.trim());
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return url.host;
  } catch {
    return null;
  }
};

const readStat = async (
  host: string
): Promise<DownloadHostStat | undefined> => {
  try {
    return await downloadHostStatsSublevel.get(host);
  } catch {
    return undefined;
  }
};

/** Records one completed download against its HTTP host. */
export const recordDownloadHostSuccess = async (
  uri: string,
  bytes: number,
  durationMs: number
): Promise<void> => {
  const host = downloadUriHost(uri);
  if (!host) return;

  const now = new Date().toISOString();
  const current = await readStat(host);

  try {
    await downloadHostStatsSublevel.put(host, {
      host,
      successCount: (current?.successCount ?? 0) + 1,
      failureCount: current?.failureCount ?? 0,
      lastSuccessAt: now,
      lastFailureAt: current?.lastFailureAt ?? null,
      totalBytes: (current?.totalBytes ?? 0) + Math.max(0, bytes),
      totalDurationMs:
        (current?.totalDurationMs ?? 0) + Math.max(0, durationMs),
      updatedAt: now,
    });
  } catch (error) {
    logger.warn("Failed to record download host success", {
      host,
      errorName: error instanceof Error ? error.name : "UnknownError",
    });
  }
};

/** Records one failed download activation against its HTTP host. */
export const recordDownloadHostFailure = async (uri: string): Promise<void> => {
  const host = downloadUriHost(uri);
  if (!host) return;

  const now = new Date().toISOString();
  const current = await readStat(host);

  try {
    await downloadHostStatsSublevel.put(host, {
      host,
      successCount: current?.successCount ?? 0,
      failureCount: (current?.failureCount ?? 0) + 1,
      lastSuccessAt: current?.lastSuccessAt ?? null,
      lastFailureAt: now,
      totalBytes: current?.totalBytes ?? 0,
      totalDurationMs: current?.totalDurationMs ?? 0,
      updatedAt: now,
    });
  } catch (error) {
    logger.warn("Failed to record download host failure", {
      host,
      errorName: error instanceof Error ? error.name : "UnknownError",
    });
  }
};

/**
 * Read-only lookup of the recorded outcomes for the hosts behind the
 * given download URIs. Hosts without history are absent from the result.
 */
export const getDownloadHostStats = async (
  uris: string[]
): Promise<Record<string, DownloadHostStat>> => {
  const hosts = [
    ...new Set(
      uris.map(downloadUriHost).filter((host): host is string => !!host)
    ),
  ];

  if (hosts.length === 0) return {};

  const result: Record<string, DownloadHostStat> = {};
  const stats = await downloadHostStatsSublevel
    .getMany(hosts)
    .catch(() => hosts.map(() => undefined));

  hosts.forEach((host, index) => {
    const stat = stats[index];
    if (stat) result[host] = stat;
  });

  return result;
};
