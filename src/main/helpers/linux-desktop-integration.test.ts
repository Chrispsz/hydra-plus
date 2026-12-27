import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import {
  removeOutdatedAppImages,
  rewriteEntryLine,
  syncLinuxDesktopEntry,
  type DesktopIntegrationLogger,
} from "./linux-desktop-integration";

const silentLogger: DesktopIntegrationLogger = {
  info: () => {},
  warn: () => {},
};

// The diagnostics evidence: a desktop entry created when 4.15.1 was
// integrated, still pointing at the AppImage electron-updater unlinked
// when it installed 4.15.2.
const STALE_DESKTOP_ENTRY = [
  "[Desktop Entry]",
  "Type=Application",
  "Name=Hydra Plus",
  "Exec=/home/chris/Applications/hydra-plus-4.15.1.AppImage --no-sandbox %U",
  "TryExec=/home/chris/Applications/hydra-plus-4.15.1.AppImage",
  "Icon=hydra-plus",
  "Terminal=false",
  "Categories=Game;",
].join("\n");

const withEnv = async <T>(
  env: Record<string, string | undefined>,
  run: () => Promise<T>
): Promise<T> => {
  const previous: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(env)) {
    previous[key] = process.env[key];
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }

  try {
    return await run();
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
};

const makeTempDir = async (prefix: string): Promise<string> =>
  await fs.promises.mkdtemp(path.join(os.tmpdir(), `${prefix}-`));

describe("rewriteEntryLine", () => {
  it("repoints a stale versioned AppImage and preserves every other argument", () => {
    const rewritten = rewriteEntryLine(
      "Exec=/home/chris/Applications/hydra-plus-4.15.1.AppImage --no-sandbox %U",
      "/home/chris/Applications/hydra-plus-4.15.2.AppImage"
    );

    assert.equal(
      rewritten,
      "Exec=/home/chris/Applications/hydra-plus-4.15.2.AppImage --no-sandbox %U"
    );
  });

  it("repoints TryExec lines too", () => {
    const rewritten = rewriteEntryLine(
      "TryExec=/home/chris/Applications/hydra-plus-4.15.1.AppImage",
      "/home/chris/Applications/hydra-plus-4.15.2.AppImage"
    );

    assert.equal(
      rewritten,
      "TryExec=/home/chris/Applications/hydra-plus-4.15.2.AppImage"
    );
  });

  it("leaves the entry alone when it already points at the running AppImage", () => {
    assert.equal(
      rewriteEntryLine(
        "Exec=/app/hydra-plus-4.15.2.AppImage --no-sandbox %U",
        "/app/hydra-plus-4.15.2.AppImage"
      ),
      null
    );
  });

  it("never touches entries that launch something else", () => {
    assert.equal(
      rewriteEntryLine(
        "Exec=/usr/bin/some-other-app --flag",
        "/app/hydra-plus-4.15.2.AppImage"
      ),
      null
    );
    assert.equal(rewriteEntryLine("Name=Hydra Plus", "/app/x.AppImage"), null);
  });
});

describe("syncLinuxDesktopEntry", () => {
  it("heals a stale desktop entry and writes it atomically", async () => {
    const xdgData = await makeTempDir("hydra-desktop-sync");
    const applications = path.join(xdgData, "applications");
    await fs.promises.mkdir(applications);
    const entryPath = path.join(applications, "hydra-plus.desktop");
    await fs.promises.writeFile(entryPath, STALE_DESKTOP_ENTRY);

    const currentAppImage = path.join(
      await makeTempDir("hydra-appimages"),
      "hydra-plus-4.15.2.AppImage"
    );

    const updated = await withEnv(
      {
        XDG_DATA_HOME: xdgData,
        APPIMAGE: currentAppImage,
      },
      () => syncLinuxDesktopEntry(silentLogger)
    );

    assert.equal(updated, true);

    const text = await fs.promises.readFile(entryPath, "utf-8");
    assert.ok(
      text.includes(`Exec=${currentAppImage} --no-sandbox %U`),
      `Exec line should point at the running AppImage:\n${text}`
    );
    assert.ok(text.includes(`TryExec=${currentAppImage}`));
    assert.ok(!text.includes("hydra-plus-4.15.1"));
    // No temp file left behind by the atomic swap.
    assert.deepEqual(await fs.promises.readdir(applications), [
      "hydra-plus.desktop",
    ]);

    await fs.promises.rm(xdgData, { recursive: true, force: true });
  });

  it("does nothing when the entry is already current", async () => {
    const xdgData = await makeTempDir("hydra-desktop-current");
    const applications = path.join(xdgData, "applications");
    await fs.promises.mkdir(applications);
    const currentAppImage = "/opt/hydra-plus-4.15.2.AppImage";
    await fs.promises.writeFile(
      path.join(applications, "hydra-plus.desktop"),
      STALE_DESKTOP_ENTRY.replace(/4\.15\.1/g, "4.15.2").replaceAll(
        "/home/chris/Applications",
        "/opt"
      )
    );

    const updated = await withEnv(
      { XDG_DATA_HOME: xdgData, APPIMAGE: currentAppImage },
      () => syncLinuxDesktopEntry(silentLogger)
    );

    assert.equal(updated, false);

    await fs.promises.rm(xdgData, { recursive: true, force: true });
  });
});

describe("removeOutdatedAppImages", () => {
  it("removes only versioned copies that are not the running AppImage", async () => {
    const dir = await makeTempDir("hydra-old-appimages");
    const current = path.join(dir, "hydra-plus-4.15.2.AppImage");
    const stale = path.join(dir, "hydra-plus-4.15.1.AppImage");
    const older = path.join(dir, "hydra-plus-4.15.0.AppImage");
    const unrelated = path.join(dir, "notes.txt");
    const unversioned = path.join(dir, "hydra-plus.AppImage");

    await Promise.all(
      [current, stale, older, unversioned]
        .map((file) => fs.promises.writeFile(file, "x".repeat(16)))
        .concat([fs.promises.writeFile(unrelated, "x")])
    );

    const freedBytes = await withEnv({ APPIMAGE: current }, () =>
      removeOutdatedAppImages(silentLogger)
    );

    assert.equal(freedBytes, 32);
    assert.ok(fs.existsSync(current), "running AppImage must survive");
    assert.ok(fs.existsSync(unrelated), "unrelated files must survive");
    assert.ok(
      fs.existsSync(unversioned),
      "unversioned AppImages are never candidates"
    );
    assert.ok(!fs.existsSync(stale));
    assert.ok(!fs.existsSync(older));

    await fs.promises.rm(dir, { recursive: true, force: true });
  });
});
