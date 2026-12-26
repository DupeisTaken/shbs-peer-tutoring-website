#!/usr/bin/env node
/**
 * Serial disjoint ESLint runner for memory-constrained environments (<= 8 GiB RAM).
 *
 * Monolithic `eslint .` peaks around 8.4 GiB WS and hits a severe V8 GC cliff under
 * `--max-old-space-size=8192`. Spawning one isolated Node child per slice (passing
 * only `--slice <name>` on the CLI to avoid Windows `ENAMETOOLONG` limits) and
 * invoking ESLint's Node API inside each child keeps every pass below ~6.5 GiB while
 * delegating ignore rules to ESLint itself (`isPathIgnored` + `warnIgnored: false`).
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ESLint } from "eslint";
import { assertOwnedCachePaths } from "./local-cache-guard.mjs";

const ALWAYS_SKIP_DIRS = new Set([".git", "node_modules"]);
const LINT_EXT_RE = /\.(?:[cm]?[jt]sx?)$/;
const TEST_FILE_RE = /(?:^|\/)src\/test\/|\.(?:test|spec)\.(?:[cm]?[jt]sx?)$/;

/**
 * Walk `root`, delegating ignore semantics to `eslint.isPathIgnored` so root-relative
 * ignores (`generated/**`, `out/**`, `next-env.d.ts`, etc.) match ESLint verbatim
 * without mis-ignoring nested source directories such as `src/generated/`.
 *
 * @param {string} root
 * @param {{ isPathIgnored: (filePath: string) => Promise<boolean> }} eslint
 */
export async function partitionLintFiles(root, eslint) {
  const candidates = [];

  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (ALWAYS_SKIP_DIRS.has(entry.name)) continue;
        walk(path.join(dir, entry.name));
      } else if (entry.isFile() && LINT_EXT_RE.test(entry.name)) {
        candidates.push(path.join(dir, entry.name));
      }
    }
  }

  walk(root);
  candidates.sort();

  const appFiles = [];
  const testFiles = [];
  for (const absPath of candidates) {
    if (await eslint.isPathIgnored(absPath)) continue;
    const rel = path.relative(root, absPath).replaceAll("\\", "/");
    if (TEST_FILE_RE.test(rel)) {
      testFiles.push(rel);
    } else {
      appFiles.push(rel);
    }
  }

  return { appFiles, testFiles };
}

/**
 * Execute a single ESLint slice in-process via ESLint's Node API.
 * @param {"app" | "tests"} sliceName
 * @param {{ root?: string, fix?: boolean, cache?: boolean }} [options]
 */
export async function runSingleSlice(sliceName, options = {}) {
  const root = options.root ?? process.cwd();
  const fix = options.fix ?? false;
  const cache = options.cache ?? true;
  const cacheLocation = path.join(
    root,
    ".validation",
    sliceName === "app" ? "eslintcache-app" : "eslintcache-tests",
  );
  if (cache) {
    assertOwnedCachePaths(root, [cacheLocation]);
    fs.mkdirSync(path.dirname(cacheLocation), { recursive: true });
  }

  const eslint = new ESLint({
    cwd: root,
    cache,
    cacheLocation,
    cacheStrategy: "content",
    warnIgnored: false,
    fix,
  });

  const { appFiles, testFiles } = await partitionLintFiles(root, eslint);
  const files = sliceName === "app" ? appFiles : testFiles;
  const label = sliceName === "app" ? "app+scripts+prisma" : "tests";

  if (files.length === 0) {
    console.info(`[lint:sliced] ${label}: 0 files.`);
    return 0;
  }

  console.info(`[lint:sliced] ${label}: linting ${files.length} files...`);
  const started = Date.now();
  const results = await eslint.lintFiles(files);
  if (fix) {
    await ESLint.outputFixes(results);
  }

  const formatter = await eslint.loadFormatter("stylish");
  const output = await formatter.format(results);
  if (output.trim()) {
    console.log(output);
  }

  let errorCount = 0;
  let warningCount = 0;
  for (const result of results) {
    errorCount += result.errorCount + result.fatalErrorCount;
    warningCount += result.warningCount;
  }

  const elapsed = ((Date.now() - started) / 1000).toFixed(1);
  if (errorCount > 0 || warningCount > 0) {
    console.error(
      `[lint:sliced] ${label} failed (${errorCount} error(s), ${warningCount} warning(s)) in ${elapsed}s.`,
    );
    return 1;
  }
  console.info(`[lint:sliced] ${label} passed in ${elapsed}s.`);
  return 0;
}

/**
 * Spawn one isolated child process per slice using only short CLI flags.
 * @param {string[]} passthroughArgs
 */
function runParentCoordinator(passthroughArgs) {
  const scriptPath = fileURLToPath(import.meta.url);
  for (const sliceName of ["app", "tests"]) {
    const res = spawnSync(
      process.execPath,
      [scriptPath, `--slice=${sliceName}`, ...passthroughArgs],
      { cwd: process.cwd(), stdio: "inherit" },
    );
    if (res.error) {
      console.error(
        `[lint:sliced] Failed to spawn ${sliceName} slice: ${res.error.message}`,
      );
      return 1;
    }
    if (res.signal) {
      console.error(
        `[lint:sliced] ${sliceName} slice terminated by signal ${res.signal}.`,
      );
      return 1;
    }
    if ((res.status ?? 1) !== 0) {
      return res.status ?? 1;
    }
  }
  return 0;
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) ===
    path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  const argv = process.argv.slice(2);
  const sliceArg = argv.find((arg) => arg.startsWith("--slice="));
  if (sliceArg) {
    const sliceName = sliceArg.slice("--slice=".length);
    if (sliceName !== "app" && sliceName !== "tests") {
      console.error(`[lint:sliced] Unknown slice "${sliceName}".`);
      process.exit(2);
    }
    const fix = argv.includes("--fix");
    const cache = !argv.includes("--no-cache");
    process.exitCode = await runSingleSlice(sliceName, { fix, cache });
  } else {
    const allowedFlags = new Set(["--fix", "--no-cache"]);
    const unknown = argv.filter((arg) => !allowedFlags.has(arg));
    if (unknown.length > 0) {
      console.error(
        `[lint:sliced] Unsupported argument(s): ${unknown.join(", ")}. Supported: --fix, --no-cache.`,
      );
      process.exit(2);
    }
    process.exitCode = runParentCoordinator(argv);
  }
}
