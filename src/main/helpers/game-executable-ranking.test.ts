import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { rankGenericExecutableCandidates } from "./game-executable-ranking";

describe("rankGenericExecutableCandidates", () => {
  it("returns null when no executable-looking file exists", () => {
    const result = rankGenericExecutableCandidates(
      ["readme.txt", "data/main.dat"],
      "How to Fish",
      "win32"
    );

    assert.equal(result, null);
  });

  it("returns the only candidate untouched", () => {
    const result = rankGenericExecutableCandidates(
      ["HowToFish.exe"],
      "How to Fish",
      "win32"
    );

    assert.equal(result, "HowToFish.exe");
  });

  it("prefers the title-matching executable over generic companions", () => {
    const result = rankGenericExecutableCandidates(
      ["HowToFish.exe", "launcher.exe", "update.exe"],
      "How to Fish",
      "win32"
    );

    assert.equal(result, "HowToFish.exe");
  });

  it("matches titles ignoring case, spaces and camel case", () => {
    const result = rankGenericExecutableCandidates(
      ["How-to_Fish.exe", "unrelatedthing.exe"],
      "How To Fish",
      "win32"
    );

    assert.equal(result, "How-to_Fish.exe");
  });

  it("lets a deep title match beat a shallow unrelated executable", () => {
    const result = rankGenericExecutableCandidates(
      ["randomthing.exe", "bin/HowToFish.exe"],
      "How to Fish",
      "win32"
    );

    assert.equal(result, "bin/HowToFish.exe");
  });

  it("falls back to the shallowest executable when no title matches", () => {
    const result = rankGenericExecutableCandidates(
      ["a/first.exe", "second.exe", "a/b/third.exe"],
      "Unknown Title",
      "win32"
    );

    assert.equal(result, "second.exe");
  });

  it("never binds installers, redistributables or helper tools", () => {
    const result = rankGenericExecutableCandidates(
      [
        "setup.exe",
        "_Redist/vcredist_x64.exe",
        "unins000.exe",
        "UnityCrashHandler64.exe",
        "EasyAntiCheat.exe",
        "settings.exe",
        "game.exe",
      ],
      "Whatever",
      "win32"
    );

    assert.equal(result, "game.exe");
  });

  it("supports linux executable extensions", () => {
    const result = rankGenericExecutableCandidates(
      ["start.sh", "HowToFish.AppImage"],
      "How to Fish",
      "linux"
    );

    assert.equal(result, "HowToFish.AppImage");
  });

  it("returns null on platforms without a generic scan", () => {
    const result = rankGenericExecutableCandidates(
      ["HowToFish.app"],
      "How to Fish",
      "darwin"
    );

    assert.equal(result, null);
  });
});
