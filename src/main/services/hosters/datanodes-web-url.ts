/**
 * Pure URL predicates for the DataNodes web resolver, kept free of Electron
 * imports so the quality chain can exercise them directly (the 4.15.4
 * incident review depends on exactly these rules).
 */

/**
 * Direct-transfer paths DataNodes serves the file from. Matched against the
 * URL's pathname so both the apex host and transfer subdomains count — the
 * old `(?:^|\.)datanodes\.to/…` pattern never matched
 * `https://datanodes.to/d/…` because the host is preceded by "/" in a full
 * URL, not "." or start-of-string.
 */
const DIRECT_PATH_PATTERN = /^\/(?:d|get\d*|dl|files)\//;

export const isDatanodesHost = (url: string) => {
  try {
    const parsed = new URL(url);
    return (
      parsed.hostname === "datanodes.to" ||
      parsed.hostname.endsWith(".datanodes.to")
    );
  } catch {
    return false;
  }
};

/**
 * Whether a URL is the transfer itself:
 * - on datanodes.to (or a subdomain) only the direct-transfer paths count —
 *   the file page and the /download interstitial are not links;
 * - a navigation that leaves datanodes.to entirely can only be the transfer
 *   (the flow never navigates elsewhere on purpose). The resolver gates
 *   this branch behind the step-1 submit so load-time ad redirects cannot
 *   pose as a captured link.
 */
export const isDirectLink = (url: string) => {
  try {
    const parsed = new URL(url);

    if (
      parsed.hostname === "datanodes.to" ||
      parsed.hostname.endsWith(".datanodes.to")
    ) {
      return DIRECT_PATH_PATTERN.test(parsed.pathname);
    }

    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
};
