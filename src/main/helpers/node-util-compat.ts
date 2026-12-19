/**
 * `sudo-prompt@9.x` still calls `util.isObject` / `util.isFunction`, which
 * Node removed in v23 (Electron 41 ships Node 24). Every `sudo.exec(...)`
 * call therefore throws `TypeError: Node.util.isObject is not a function`
 * BEFORE the callback runs, and the IPC caller (closeGame) only sees the
 * rejection.
 *
 * This module restores the two predicates on the `util` module object so
 * the bundled dependency keeps working. It must be imported before
 * `sudo-prompt`.
 */
import util from "node:util";

type LegacyUtil = typeof util & {
  isObject?: (value: unknown) => boolean;
  isFunction?: (value: unknown) => boolean;
};

export const installNodeUtilCompat = (target: LegacyUtil = util) => {
  let patched = false;

  if (typeof target.isObject !== "function") {
    target.isObject = (value: unknown) =>
      value !== null &&
      (typeof value === "object" || typeof value === "function");
    patched = true;
  }

  if (typeof target.isFunction !== "function") {
    target.isFunction = (value: unknown) => typeof value === "function";
    patched = true;
  }

  return patched;
};

installNodeUtilCompat();
