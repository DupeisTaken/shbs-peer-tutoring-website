import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { assertOwnedCachePaths } from "./local-cache-guard.mjs";

test("assertOwnedCachePaths accepts real checkout-local directories and missing caches", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "shbs-cache-guard-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  assert.doesNotThrow(() =>
    assertOwnedCachePaths(root, [
      ".validation/eslintcache-content",
      ".validation/prettiercache",
      ".validation/tsconfig.app.tsbuildinfo",
    ]),
  );

  fs.mkdirSync(path.join(root, ".validation"), { recursive: true });
  fs.writeFileSync(
    path.join(root, ".validation", "eslintcache-content"),
    "{}",
    "utf8",
  );
  assert.doesNotThrow(() =>
    assertOwnedCachePaths(root, [".validation/eslintcache-content"]),
  );
});

test("assertOwnedCachePaths rejects a linked .validation directory or cache file", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "shbs-cache-guard-"));
  const external = fs.mkdtempSync(
    path.join(os.tmpdir(), "shbs-cache-guard-ext-"),
  );
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(external, { recursive: true, force: true });
  });

  const dirLinkType = process.platform === "win32" ? "junction" : "dir";
  fs.symlinkSync(external, path.join(root, ".validation"), dirLinkType);

  assert.throws(
    () =>
      assertOwnedCachePaths(root, [
        ".validation/eslintcache-content",
        ".validation/prettiercache",
      ]),
    /symlink or junction/i,
  );

  fs.rmSync(path.join(root, ".validation"), { recursive: true, force: true });
  fs.mkdirSync(path.join(root, ".validation"), { recursive: true });

  const extFile = path.join(external, "cache.json");
  fs.writeFileSync(extFile, "{}", "utf8");
  let createdFileLink = false;
  try {
    fs.symlinkSync(
      extFile,
      path.join(root, ".validation", "prettiercache"),
      "file",
    );
    createdFileLink = true;
  } catch (error) {
    if (!(
      error &&
      typeof error === "object" &&
      "code" in error &&
      error.code === "EPERM"
    )) {
      throw error;
    }
  }
  if (createdFileLink) {
    assert.throws(
      () => assertOwnedCachePaths(root, [".validation/prettiercache"]),
      /symlink or junction/i,
    );
  }
});

test("assertOwnedCachePaths rejects paths escaping checkout root", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "shbs-cache-guard-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  assert.throws(
    () => assertOwnedCachePaths(root, ["../outside-cache"]),
    /outside checkout root/i,
  );
});
