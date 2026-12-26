import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  batchFileArgs,
  findBroadImpactTriggers,
  parsePorcelainStatus,
  resolveNpmInvocation,
  runCheckChanged,
} from "./check-changed.mjs";

test("parsePorcelainStatus handles untracked nested dirs, staged renames, spaces, and deletes", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "shbs-check-changed-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  for (const rel of [
    "src/new feature/index.ts",
    "src/renamed-new.ts",
    "scripts/custom.d.ts",
  ]) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, "export const x = 1;\n", "utf8");
  }

  const raw =
    [
      "?? src/new feature/index.ts",
      "R  src/renamed-new.ts",
      "tsconfig.json",
      "D  prisma/schema.prisma",
      "MM scripts/custom.d.ts",
    ].join("\0") + "\0";

  const { allAffectedPaths, existingPaths } = parsePorcelainStatus(raw, root);
  assert.deepEqual(allAffectedPaths, [
    "prisma/schema.prisma",
    "scripts/custom.d.ts",
    "src/new feature/index.ts",
    "src/renamed-new.ts",
    "tsconfig.json",
  ]);
  assert.deepEqual(existingPaths, [
    "scripts/custom.d.ts",
    "src/new feature/index.ts",
    "src/renamed-new.ts",
  ]);

  assert.deepEqual(findBroadImpactTriggers(allAffectedPaths), [
    "prisma/schema.prisma",
    "scripts/custom.d.ts",
    "tsconfig.json",
  ]);
});

test("resolveNpmInvocation launches real npm without EINVAL on Windows and batches large file lists", (t) => {
  // Real subprocess launch check (`npm --version`) catches Node 24 Windows `npm.cmd` EINVAL.
  const invocation = resolveNpmInvocation(["--version"]);
  const res = spawnSync(invocation.command, invocation.args, {
    encoding: "utf8",
  });
  assert.equal(res.error, undefined);
  assert.equal(res.status, 0);
  assert.match(res.stdout.trim(), /^\d+\.\d+\.\d+/);

  // Batching stays bounded below Windows CreateProcess limits.
  const many = Array.from(
    { length: 120 },
    (_, i) => `src/dir/file-${String(i).padStart(4, "0")}.ts`,
  );
  const batches = batchFileArgs(many, 500);
  assert.ok(batches.length > 5);
  assert.deepEqual(batches.flat(), many);
  for (const batch of batches) {
    const chars = batch.reduce((sum, f) => sum + f.length + 3, 0);
    assert.ok(chars <= 500, `batch exceeded limit: ${chars}`);
  }

  const root = fs.mkdtempSync(path.join(os.tmpdir(), "shbs-check-batch-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const rel of [
    "src/a-long-filename.ts",
    "src/b-long-filename.ts",
    "src/c-long-filename.ts",
  ]) {
    const abs = path.join(root, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, "export const x = 1;\n", "utf8");
  }
  const calls = [];
  const status = runCheckChanged({
    root,
    maxBatchChars: 35,
    rawStatus:
      "M  src/a-long-filename.ts\0M  src/b-long-filename.ts\0M  src/c-long-filename.ts\0",
    execTool: (label, cmd, args) => {
      calls.push({ label, cmd, args });
      return 0;
    },
  });
  assert.equal(status, 0);
  assert.equal(calls.filter((c) => c.label === "eslint").length, 3);
  assert.equal(calls.filter((c) => c.label === "prettier").length, 3);
});

test("runCheckChanged executes --fallback-full and propagates exit status on broad triggers", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "shbs-check-fallback-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const calls = [];
  const status = runCheckChanged({
    root,
    fallbackFull: true,
    rawStatus: "D  eslint.config.js\0",
    execTool: (label, cmd, args) => {
      calls.push({ label, cmd, args });
      return 3;
    },
  });

  assert.equal(status, 3);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.label, "npm run check");
  assert.ok(calls[0]?.args.slice(-2).join(" ") === "run check");
});

test("runCheckChanged refuses to write cache through a linked .validation junction", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "shbs-check-guard-"));
  const external = fs.mkdtempSync(
    path.join(os.tmpdir(), "shbs-check-guard-ext-"),
  );
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(external, { recursive: true, force: true });
  });

  fs.mkdirSync(path.join(root, "src"), { recursive: true });
  fs.writeFileSync(path.join(root, "src", "file.ts"), "export const x = 1;\n");
  const dirLinkType = process.platform === "win32" ? "junction" : "dir";
  fs.symlinkSync(external, path.join(root, ".validation"), dirLinkType);

  assert.throws(
    () =>
      runCheckChanged({
        root,
        rawStatus: "M  src/file.ts\0",
        execTool: () =>
          assert.fail("must not invoke eslint through linked .validation"),
      }),
    /symlink or junction/i,
  );
});
