import { BrowserWindow, app, screen, session } from "electron";

import { logger } from "../logger";
import { isDatanodesHost, isDirectLink } from "./datanodes-web-url";

/**
 * The Hydra API's `/hosters/datanodes/unlock` route was removed from the
 * deployed backend (observed 2026-12-23: app-level 401s became router-level
 * "404 page not found"), so Datanodes downloads can no longer rely on it.
 * The hoster's own web flow still works, but it runs a JavaScript anti-bot
 * (Cloudflare challenge platform + Turnstile) that plain HTTP clients cannot
 * pass — a real Chromium can.
 *
 * This resolver drives the same flow a user would click through:
 *   1. open the file page (`/{id}`, which redirects to `/download?f=...`);
 *   2. submit the "Free Download" form (the site's "virus scan" gate is a
 *      client-side timer — waiting a few seconds is enough);
 *   3. let Cloudflare Turnstile solve — it auto-passes in a real browser most
 *      of the time; when it needs a click, the window is shown and focused so
 *      the user can tick the box;
 *   4. wait out the 5-second countdown and click "Free download";
 *   5. capture the time-limited direct URL (attachment, navigation, or link
 *      in the page), cancel the in-window transfer and hand the URL (plus the
 *      session cookies) to the regular HTTP downloader.
 *
 * The session partition is persistent, so Turnstile clearance and cookies
 * survive between downloads and successive captchas get rarer.
 */

const SESSION_PARTITION = "persist:datanodes-resolver";

/** Ad hosts the download page spawns; they only steal focus and open popups. */
const AD_HOSTS = [
  "ukankingwithea.com",
  "open-withlsdebat.org",
  "werefilledwit.org",
];

const AD_BLOCK_FILTER: string[] = AD_HOSTS.map((host) => `*://*.${host}/*`);

/**
 * Overall budget for one resolution, including a possible human click. The
 * 4.15.4 logs show the transfer starting 10-20 s after the step-1 submit,
 * so the hidden phase needs room before the window is shown — and the
 * human still needs a comfortable minute after that.
 */
const RESOLVE_TIMEOUT_MS = 180_000;
/** How long Turnstile gets to auto-solve before the window is shown. */
const CAPTCHA_AUTO_SOLVE_MS = 20_000;
/** After the click, how long the page gets to produce the direct link. */
const CAPTURE_TIMEOUT_MS = 30_000;
/** How long the step-1 form gets to appear after the page loads. */
const FORM_TIMEOUT_MS = 20_000;
/** The site enables the free button after its (cosmetic) 5 s scan. */
const SCAN_SETTLE_MS = 5_500;

export interface DatanodesWebResolution {
  url: string;
  headers?: Record<string, string>;
}

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * A plain browser user agent: the stock Electron UA advertises
 * "Electron/41..." and DataNodes/Cloudflare serve the JS-challenge page
 * (and no download form) to it.
 */
const BROWSER_USER_AGENT =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) " +
  `Chrome/${process.versions.chrome} Safari/537.36`;

async function evalInPage<T>(
  win: BrowserWindow,
  code: string
): Promise<T | null> {
  if (win.isDestroyed()) return null;
  try {
    return (await win.webContents.executeJavaScript(code)) as T;
  } catch {
    return null;
  }
}

export interface WaitForPageOptions {
  /** Ends the wait early when the direct link was already captured. */
  isSettled?: () => boolean;
  signal?: AbortSignal;
}

/**
 * Resolves once the given expression returns a truthy value. Resolves with
 * null instead of throwing when another capture path already settled the
 * resolution — the caller then unwinds through the resolution promise
 * instead of misreporting a timeout — and throws as soon as the caller's
 * signal aborts.
 */
async function waitForPage(
  win: BrowserWindow,
  code: string,
  timeoutMs: number,
  intervalMs: number,
  label: string,
  options?: WaitForPageOptions
): Promise<unknown | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline && !win.isDestroyed()) {
    if (options?.isSettled?.()) return null;
    options?.signal?.throwIfAborted();
    const value = await evalInPage<unknown>(win, code);
    if (value) return value;
    await sleep(intervalMs);
  }
  if (options?.isSettled?.()) return null;
  options?.signal?.throwIfAborted();
  throw new Error(`Datanodes web resolver: timed out at "${label}"`);
}

/**
 * One poll step of the post-Turnstile phase. Returns a direct link when the
 * page exposes one, clicks the free button once it is unlocked, and keeps
 * reporting null until either happens. The path matcher works on
 * host-relative hrefs so the apex host counts too (see datanodes-web-url).
 */
const CAPTURE_STEP = `(() => {
  const DIRECT = /^(?:https?:\\/\\/(?:[a-z0-9-]+\\.)*datanodes\\.to)?\\/(?:d|get\\d*|dl|files)\\//;
  const directInPage = [...document.querySelectorAll('[href]')]
    .map((el) => el.getAttribute('href') || '')
    .find((href) => DIRECT.test(href));
  if (directInPage) return { link: new URL(directInPage, location.href).href };

  const candidates = [...document.querySelectorAll('button, a')].filter(
    (el) => /^(Free download|Download)$/i.test((el.textContent || '').trim())
  );
  const enabled = candidates.find((el) => !el.disabled);
  if (enabled) {
    const href = enabled.getAttribute('href') || "";
    if (href && DIRECT.test(href)) return { link: new URL(href, location.href).href };
    enabled.click();
    return { clicked: true };
  }
  return null;
})()`;

export class DatanodesWebResolver {
  /** One window at a time; captchas do not parallelize. */
  private static chain: Promise<unknown> = Promise.resolve();

  /** The resolver needs a live app (and a display) to drive its window. */
  public static get isUsable(): boolean {
    return app.isReady();
  }

  public static resolve(
    uri: string,
    signal?: AbortSignal
  ): Promise<DatanodesWebResolution> {
    const attempt = () => this.resolveOnce(uri, signal);
    const next = this.chain.then(attempt, attempt);
    this.chain = next.catch(() => undefined);
    return next;
  }

  private static async resolveOnce(
    uri: string,
    signal?: AbortSignal
  ): Promise<DatanodesWebResolution> {
    signal?.throwIfAborted();
    if (!app.isReady()) {
      throw new Error("Datanodes web resolver: app is not ready");
    }

    const ses = session.fromPartition(SESSION_PARTITION);
    ses.setUserAgent(BROWSER_USER_AGENT);

    // Replace, don't accumulate: the session object is persistent.
    ses.webRequest.onBeforeRequest(
      { urls: AD_BLOCK_FILTER },
      (_details, callback) => {
        callback({ cancel: true });
      }
    );
    ses.removeAllListeners("will-download");

    const display = screen.getPrimaryDisplay();
    const width = 500;
    const height = 760;
    const win = new BrowserWindow({
      width,
      height,
      x: Math.round((display.bounds.width - width) / 2),
      y: Math.round((display.bounds.height - height) / 2),
      resizable: false,
      maximizable: false,
      fullscreenable: false,
      title: "Hydra Plus — DataNodes",
      show: false,
      webPreferences: {
        session: ses,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        nodeIntegrationInWorker: false,
        webSecurity: true,
      },
    });
    win.setMenuBarVisibility(false);
    win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));

    let settled = false;
    let formSubmitted = false;
    const succeedHolder: {
      fn: ((url: string, source: string) => void) | null;
    } = { fn: null };
    const failHolder: { fn: ((message: string) => void) | null } = {
      fn: null,
    };
    const cleanupFns: Array<() => void> = [];

    const finish = new Promise<DatanodesWebResolution>((resolve, reject) => {
      const timeout = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(
          new Error(
            "Datanodes web resolver: could not finish the verification in time"
          )
        );
      }, RESOLVE_TIMEOUT_MS);
      cleanupFns.push(() => clearTimeout(timeout));

      const succeed = async (url: string, source: string) => {
        if (settled) return;
        settled = true;
        logger.log(
          `[DatanodesWeb] Direct link captured via ${source}: ${url.slice(
            0,
            80
          )}`
        );
        let headers: Record<string, string> | undefined;
        try {
          const cookies = await ses.cookies.get({ url });
          if (cookies.length > 0) {
            headers = {
              Cookie: cookies
                .map((cookie) => `${cookie.name}=${cookie.value}`)
                .join("; "),
            };
          }
        } catch {
          // Direct links are signed in the URL; cookies are best-effort.
        }
        resolve({ url, headers });
      };
      succeedHolder.fn = succeed;

      // The direct link usually arrives as an attachment (Content-Disposition).
      ses.on("will-download", (event, item) => {
        event.preventDefault();
        item.cancel();
        succeed(item.getURL(), "attachment");
      });

      //
      // Some mirrors navigate to the transfer instead. Same-host direct
      // links count at any time; a navigation that leaves datanodes.to is
      // only trusted after the step-1 form was submitted — before that it
      // is an ad redirect, and handing it to the HTTP downloader would
      // fail the preflight with a confusing error.
      const onNavigate = (_event: unknown, url: string) => {
        if (!isDirectLink(url)) return;
        if (isDatanodesHost(url) || formSubmitted) {
          succeed(url, "navigation");
        }
      };
      win.webContents.on("did-navigate", onNavigate);
      win.webContents.on("did-navigate-in-page", onNavigate);
      cleanupFns.push(() => {
        win.webContents.removeListener("did-navigate", onNavigate);
        win.webContents.removeListener("did-navigate-in-page", onNavigate);
      });

      // A user who closes the helper window wants out, and so does a
      // cancelled download; both must reject immediately instead of
      // waiting out the whole budget.
      const fail = (message: string) => {
        if (settled) return;
        settled = true;
        reject(new Error(message));
      };
      failHolder.fn = fail;

      win.on("closed", () => {
        fail(
          "Datanodes web resolver: the window was closed before the direct link was captured"
        );
      });
      if (signal) {
        signal.addEventListener(
          "abort",
          () => {
            fail("Datanodes web resolver: cancelled");
            if (!win.isDestroyed()) win.destroy();
          },
          { once: true }
        );
      }
    }).finally(() => {
      for (const cleanup of cleanupFns) cleanup();
      if (!win.isDestroyed()) win.destroy();
      ses.removeAllListeners("will-download");
    });

    // The error paths below may abandon `finish` before it settles; the
    // safety handler keeps its timeout rejection from going unhandled.
    finish.catch(() => undefined);

    try {
      logger.log(`[DatanodesWeb] Opening the file page for ${uri}`);
      await win.loadURL(uri);

      // Wait for the step-1 form; a dead or DMCA'd file never shows one.
      await waitForPage(
        win,
        `!!document.getElementById('downloadForm')`,
        FORM_TIMEOUT_MS,
        500,
        "download form",
        { signal }
      );

      // Let the cosmetic "virus scan" settle, then submit the free form.
      await sleep(SCAN_SETTLE_MS);
      const submitted = await evalInPage<string>(
        win,
        `(() => {
        const button = document.getElementById('method_free');
        const form = document.getElementById('downloadForm');
        if (button) { button.disabled = false; button.click(); return 'clicked'; }
        if (form) { form.submit(); return 'submitted'; }
        return 'missing';
      })()`
      );
      logger.log(`[DatanodesWeb] Step 1 submitted (${submitted})`);
      formSubmitted = true;

      // Turnstile: give it a chance to auto-solve before bothering the user.
      const tokenCode = `(document.querySelector('[name="cf-turnstile-response"]')?.value?.length || 0) > 20`;
      let captchaSolved = false;
      const captchaDeadline = Date.now() + CAPTCHA_AUTO_SOLVE_MS;
      while (
        !captchaSolved &&
        Date.now() < captchaDeadline &&
        !win.isDestroyed() &&
        !settled
      ) {
        signal?.throwIfAborted();
        captchaSolved = Boolean(await evalInPage(win, tokenCode));
        if (!captchaSolved) await sleep(750);
      }

      if (!captchaSolved && !settled) {
        logger.warn(
          "[DatanodesWeb] Turnstile needs a click — showing the window to the user"
        );
        win.setAlwaysOnTop(true, "screen-saver");
        win.show();
        win.focus();
        win.moveTop();
      }

      //
      // The 4.15.4 logs caught the transfer starting while this poll was
      // still running: the capture path settled, the window was destroyed
      // under the poll, and the success came out as "timed out at
      // turnstile". The wait now stops (null, no error) the moment any
      // capture path settles, and the resolution is returned as-is.
      await waitForPage(win, tokenCode, RESOLVE_TIMEOUT_MS, 750, "turnstile", {
        isSettled: () => settled,
        signal,
      });

      if (settled) {
        return await finish;
      }

      // Wait out the countdown, click the free button, and capture the
      // direct link wherever it shows up first.
      const captureDeadline = Date.now() + CAPTURE_TIMEOUT_MS;
      let clicked = false;
      while (!settled && !win.isDestroyed() && Date.now() < captureDeadline) {
        signal?.throwIfAborted();
        const step = await evalInPage<{ link?: string; clicked?: boolean }>(
          win,
          CAPTURE_STEP
        );

        if (step?.link) {
          if (succeedHolder.fn) succeedHolder.fn(step.link, "page link");
          break;
        }

        if (step?.clicked && !clicked) {
          clicked = true;
          logger.log(
            "[DatanodesWeb] Download button clicked; waiting for the direct link"
          );
        }

        await sleep(1_000);
      }

      if (!settled && failHolder.fn) {
        failHolder.fn(
          "Datanodes web resolver: the direct link did not appear in time"
        );
      }

      const resolution = await finish;
      logger.log(
        `[DatanodesWeb] Resolution complete: ${resolution.url.slice(0, 80)}`
      );
      return resolution;
    } catch (error) {
      logger.error("[DatanodesWeb] Resolution failed:", error);
      if (!win.isDestroyed()) win.destroy();
      throw error;
    }
  }
}
