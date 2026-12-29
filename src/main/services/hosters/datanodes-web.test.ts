import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { isDatanodesHost, isDirectLink } from "./datanodes-web-url";

describe("datanodes-web-url", () => {
  describe("isDatanodesHost", () => {
    it("accepts the apex and subdomains", () => {
      assert.ok(isDatanodesHost("https://datanodes.to/aep433smy891"));
      assert.ok(isDatanodesHost("https://get1.datanodes.to/dl/file.rar"));
    });

    it("rejects lookalikes and other hosts", () => {
      assert.ok(!isDatanodesHost("https://datanodes.to.evil.com/d/x"));
      assert.ok(!isDatanodesHost("https://example.com/d/x"));
      assert.ok(!isDatanodesHost("not a url"));
    });
  });

  describe("isDirectLink", () => {
    it("accepts the direct-transfer paths on datanodes.to", () => {
      assert.ok(isDirectLink("https://datanodes.to/d/abc123/file.rar"));
      assert.ok(isDirectLink("https://datanodes.to/dl/abc123"));
      assert.ok(isDirectLink("https://datanodes.to/files/x/game.zip"));
      assert.ok(isDirectLink("https://datanodes.to/get1/token/file.rar"));
      assert.ok(isDirectLink("https://sub.datanodes.to/get99/t/file.rar?u=1"));
    });

    it("rejects datanodes pages that are not transfers", () => {
      assert.ok(!isDirectLink("https://datanodes.to/aep433smy891"));
      assert.ok(!isDirectLink("https://datanodes.to/download?f=aep433smy891"));
      assert.ok(!isDirectLink("https://datanodes.to/"));
    });

    it("treats off-site http(s) as the transfer (resolver gates it by stage)", () => {
      assert.ok(isDirectLink("https://mirror.example.net/file.rar"));
      assert.ok(isDirectLink("http://mirror.example.net/file.rar"));
    });

    it("rejects non-http and unparseable URLs", () => {
      assert.ok(!isDirectLink("ftp://mirror.example.net/file.rar"));
      assert.ok(!isDirectLink("::not-a-url::"));
    });
  });
});
