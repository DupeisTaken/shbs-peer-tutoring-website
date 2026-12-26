import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ESLint } from "eslint";
import { partitionLintFiles, runSingleSlice } from "./lint-sliced.mjs";

const repoRoot = process.cwd();

test("partitionLintFiles respects ESLint ignores including next-env.d.ts and root-only generated/", async (t) => {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "shbs-lint-sliced-"));
  t.after(() => fs.rmSync(fixture, { recursive: true, force: true }));

  const filesToWrite = [
    "next-env.d.ts",
    "generated/prisma/index.js",
    "out/bundle.js",
    "build/output.js",
    ".next/types/routes.d.ts",
    ".validation/probe.ts",
    "src/lib/sample.ts",
    "src/generated/nested-source.ts",
    "src/lib/sample.test.ts",
    "src/test/helper.ts",
    "scripts/tool.mjs",
  ];
  for (const rel of filesToWrite) {
    const abs = path.join(fixture, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, "export const value = 1;\n", "utf8");
  }

  // Exercise the repository's real ESLint flat config ignores against the fixture paths
  // by mirroring the root-relative ignore list through ESLint's real ignore engine.
  const repoEslint = new ESLint({ cwd: repoRoot });
  const proxyEslint = {
    isPathIgnored: (absPath) => {
      const rel = path.relative(fixture, absPath);
      return repoEslint.isPathIgnored(path.join(repoRoot, rel));
    },
  };

  const { appFiles, testFiles } = await partitionLintFiles(
    fixture,
    proxyEslint,
  );

  assert.deepEqual(appFiles, [
    "scripts/tool.mjs",
    "src/generated/nested-source.ts",
    "src/lib/sample.ts",
  ]);
  assert.deepEqual(testFiles, ["src/lib/sample.test.ts", "src/test/helper.ts"]);

  // Verify disjointness across both slices.
  const appSet = new Set(appFiles);
  for (const file of testFiles) {
    assert.equal(
      appSet.has(file),
      false,
      `duplicate file across slices: ${file}`,
    );
  }
});

test("runSingleSlice refuses to write cache through a linked .validation junction", async (t) => {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "shbs-lint-guard-"));
  const external = fs.mkdtempSync(
    path.join(os.tmpdir(), "shbs-lint-guard-ext-"),
  );
  t.after(() => {
    fs.rmSync(fixture, { recursive: true, force: true });
    fs.rmSync(external, { recursive: true, force: true });
  });

  const dirLinkType = process.platform === "win32" ? "junction" : "dir";
  fs.symlinkSync(external, path.join(fixture, ".validation"), dirLinkType);

  await assert.rejects(
    () => runSingleSlice("app", { root: fixture, cache: true }),
    /symlink or junction/i,
  );
});
