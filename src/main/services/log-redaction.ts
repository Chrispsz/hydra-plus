/**
 * Secret redaction for everything that ends up in log files or in the
 * exported diagnostics dossier.
 *
 * An older build logged a raw axios error from the Google Drive token
 * refresh: serializing it dumped `config.data` — the refresh token in
 * plaintext — into error.txt, which then shipped inside a diagnostics
 * dossier attached to a bug report. Two layers now prevent that from
 * happening again:
 *
 *   1. `sanitizeLoggedValue` — hooked into electron-log, replaces axios
 *      errors (whose `config` carries Authorization headers and OAuth
 *      request bodies) with a compact, secret-free summary before any
 *      transport serializes them;
 *   2. `redactSecrets` — a pattern pass over final strings, used by the
 *      logger for plain-string arguments and by the diagnostics dossier
 *      for tails of log files written by older builds.
 */

/** Known secret shapes, as (pattern, replacement) pairs. */
export const SECRET_REDACTIONS: [RegExp, string][] = [
  // URL-encoded OAuth request bodies ("refresh_token=1%2F%2F0h72…")
  [/(refresh_token=)[^&"'\s]+/gi, "$1[REDACTED]"],
  [/(client_secret=)[^&"'\s]+/gi, "$1[REDACTED]"],
  [/(access_token=)[^&"'\s]+/gi, "$1[REDACTED]"],
  // Serialized token records ("refreshToken":"…" / "refreshToken": …)
  [/(refreshToken"?\s*[:=]\s*"?)[^",}\s]+/gi, "$1[REDACTED]"],
  // Authorization headers ("Bearer ya29.a0Af…")
  [/(Bearer\s+)[A-Za-z0-9._-]+/g, "$1[REDACTED]"],
  // Google access tokens always start with "ya29."
  [/(ya29\.)[A-Za-z0-9._-]+/g, "$1[REDACTED]"],
];

export const redactSecrets = (text: string): string =>
  SECRET_REDACTIONS.reduce(
    (redacted, [pattern, replacement]) =>
      redacted.replace(pattern, replacement),
    text
  );

const MAX_RESPONSE_SNAPSHOT_LENGTH = 500;

const stringifyResponseData = (data: unknown): string | undefined => {
  if (data === undefined || data === null) return undefined;

  try {
    const serialized =
      typeof data === "string"
        ? data
        : JSON.stringify(data, replacerWithoutSecrets);

    if (!serialized) return undefined;

    return redactSecrets(
      serialized.length > MAX_RESPONSE_SNAPSHOT_LENGTH
        ? `${serialized.slice(0, MAX_RESPONSE_SNAPSHOT_LENGTH)}…`
        : serialized
    );
  } catch {
    return "(unserializable)";
  }
};

/** Drops error-irrelevant and potentially huge fields from Drive responses. */
const replacerWithoutSecrets = (key: string, value: unknown): unknown => {
  if (key === "config" || key === "request") return undefined;
  return value;
};

interface AxiosErrorShape {
  code?: string | number | undefined;
  config?: { url?: string; method?: string };
  response?: { status?: number; data?: unknown };
}

/**
 * Replaces an axios error with a compact summary that keeps everything
 * diagnostic (status, axios code, Google's `error`/`error_description`)
 * and nothing secret (headers, request bodies). Non-axios values pass
 * through untouched.
 */
export const sanitizeLoggedValue = (value: unknown): unknown => {
  if (typeof value === "string") return redactSecrets(value);

  if (value instanceof Error) {
    const axiosError = value as Error & AxiosErrorShape;
    if (axiosError.config) {
      return {
        name: value.name,
        message: value.message,
        axiosCode: axiosError.code,
        url: axiosError.config.url,
        method: axiosError.config.method,
        status: axiosError.response?.status,
        responseError: stringifyResponseData(axiosError.response?.data),
      };
    }

    return value;
  }

  return value;
};
