#!/usr/bin/env node
/**
 * Advisory fast local check for edited files (`npm run check:changed`).
 *
 * Inspects staged, unstaged, untracked (`--untracked-files=all`), deleted, and
 * renamed files via `git status --porcelain=v1 -z`.
 * Runs ESLint (content-cached in `.validation/eslintcache-content` so it never
 * interferes with `npm run check`'s metadata `.eslintcache`) and Prettier
 * (checkout-local cache in `.validation/prettiercache`) on changed files in
 * bounded command-line batches (safe under Windows' 32 KiB `CreateProcess` cap).
 *
 * Pass `--fallback-full` to automatically run full `npm run check` whenever
 * shared config, schema, lockfile, or ambient `.d.ts` declaration files changed.
 *
 * NOTE: Advisory only — cross-file TypeScript changes still require
 * `npm run typecheck:app` or `npm run check` before pushing or opening a PR.
 */
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { assertOwnedCachePaths } from "./local-cache-guard.mjs";

const BROAD_IMPACT_FILES = new Set([
  "package.json",
  "package-lock.json",
  "tsconfig.json",
  "tsconfig.app.json",
  "tsconfig.build.json",
  "eslint.config.js",
  "prettier.config.js",
  "next.config.js",
  "prisma.config.ts",
  "prisma/schema.prisma",
  "src/styles/globals.css",
]);
const LINT_EXT_RE = /\.(?:[cm]?[jt]sx?)$/;
// Matches package.json's `format:check` glob (`**/*.{ts,tsx,js,jsx,mdx}`).
const FORMAT_EXT_RE = /\.(?:[jt]sx?|mdx)$/;
const DEFAULT_MAX_BATCH_CHARS = 16_000;

/**
 * Parse `git status --porcelain=v1 -z --untracked-files=all` output into:
 * - `allAffectedPaths`: every modified, added, untracked, deleted, and both sides of renamed/copied paths
 * - `existingPaths`: existing files in `root` eligible for linting/formatting
 *
 * @param {string} raw
 * @param {string} root
 */
export function parsePorcelainStatus(raw, root) {
  const tokens = raw.split("\0").filter((token) => token.length > 0);
  const allAffected = new Set();
  const existing = new Set();

  for (let i = 0; i < tokens.length; i += 1) {
    const entry = tokens[i];
    if (!entry || entry.length < 4) continue;
    const x = entry[0] ?? " ";
    const y = entry[1] ?? " ";
    const targetPath = entry.slice(3).replaceAll("\\", "/");
    allAffected.add(targetPath);

    if (x === "R" || x === "C" || y === "R" || y === "C") {
      const next = tokens[i + 1];
      if (next) {
        allAffected.add(next.replaceAll("\\", "/"));
        i += 1;
      }
    }

    const isDeleted = x === "D" || y === "D";
    if (!isDeleted && fs.existsSync(path.join(root, targetPath))) {
      try {
        if (fs.statSync(path.join(root, targetPath)).isFile()) {
          existing.add(targetPath);
        }
      } catch {
        /* ignore disappearing files */
      }
    }
  }

  return {
    allAffectedPaths: [...allAffected].sort(),
    existingPaths: [...existing].sort(),
  };
}

/**
 * Return any paths that warrant a full `npm run check` run (shared configs,
 * lockfiles, Prisma schema, global CSS, or ambient `.d.ts` declarations).
 * @param {string[]} paths
 */
export function findBroadImpactTriggers(paths) {
  return paths.filter(
    (file) => BROAD_IMPACT_FILES.has(file) || file.endsWith(".d.ts"),
  );
}

/**
 * Split file arguments into bounded batches whose combined character length stays
 * safely below Windows' 32,767-character `CreateProcess` command-line limit.
 * @param {string[]} files
 * @param {number} [maxChars]
 * @returns {string[][]}
 */
export function batchFileArgs(files, maxChars = DEFAULT_MAX_BATCH_CHARS) {
  const batches = [];
  let current = [];
  let currentChars = 0;
  for (const file of files) {
    // Account for quoting and separator space per argument.
    const argCost = file.length + 3;
    if (current.length > 0 && currentChars + argCost > maxChars) {
      batches.push(current);
      current = [];
      currentChars = 0;
    }
    current.push(file);
    currentChars += argCost;
  }
  if (current.length > 0) {
    batches.push(current);
  }
  return batches;
}

/**
 * Resolve a shell-free, Windows Node 24–safe invocation for `npm <args>` (avoiding
 * direct `spawnSync("npm.cmd", ...)` which throws `EINVAL` under Node 24).
 * @param {string[]} npmArgs
 * @param {{ execPath?: string, env?: NodeJS.ProcessEnv, platform?: NodeJS.Platform, existsSync?: (p: string) => boolean }} [options]
 */
export function resolveNpmInvocation(npmArgs, options = {}) {
  const execPath = options.execPath ?? process.execPath;
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const exists = options.existsSync ?? fs.existsSync;

  const npmExecPath = env.npm_execpath;
  if (npmExecPath && exists(npmExecPath)) {
    return { command: execPath, args: [npmExecPath, ...npmArgs] };
  }

  const siblingNpmCli = path.join(
    path.dirname(execPath),
    "node_modules",
    "npm",
    "bin",
    "npm-cli.js",
  );
  if (exists(siblingNpmCli)) {
    return { command: execPath, args: [siblingNpmCli, ...npmArgs] };
  }

  if (platform === "win32") {
    const comSpec = env.ComSpec || "cmd.exe";
    return { command: comSpec, args: ["/d", "/s", "/c", "npm", ...npmArgs] };
  }

  return { command: "npm", args: npmArgs };
}

function runCommand(command, args, cwd, label) {
  const res = spawnSync(command, args, { cwd, stdio: "inherit" });
  if (res.error) {
    console.error(
      `[check:changed] Failed to spawn ${label}: ${res.error.message}`,
    );
    return 1;
  }
  return res.status ?? 1;
}

/**
 * Execute `check:changed` against `root`.
 * @param {{ root?: string, fallbackFull?: boolean, rawStatus?: string, maxBatchChars?: number, execTool?: (label: string, cmd: string, args: string[]) => number }} [options]
 */
export function runCheckChanged(options = {}) {
  const root = options.root ?? process.cwd();
  const fallbackFull = options.fallbackFull ?? false;
  const maxBatchChars = options.maxBatchChars ?? DEFAULT_MAX_BATCH_CHARS;
  const execTool =
    options.execTool ??
    ((label, cmd, args) => runCommand(cmd, args, root, label));

  const rawStatus =
    options.rawStatus ??
    execFileSync(
      "git",
      ["status", "--porcelain=v1", "-z", "--untracked-files=all"],
      {
        cwd: root,
        encoding: "utf8",
      },
    );

  const { allAffectedPaths, existingPaths } = parsePorcelainStatus(
    rawStatus,
    root,
  );
  if (allAffectedPaths.length === 0) {
    console.info("[check:changed] Working tree has no modified files.");
    return 0;
  }

  const broadTriggers = findBroadImpactTriggers(allAffectedPaths);
  if (broadTriggers.length > 0) {
    if (fallbackFull) {
      console.info(
        `[check:changed] Shared config/schema/declaration changed (${broadTriggers.join(", ")}); running full \`npm run check\` (--fallback-full)...`,
      );
      const { command, args } = resolveNpmInvocation(["run", "check"]);
      return execTool("npm run check", command, args);
    }
    console.warn(
      `[check:changed] Shared config/schema/declaration changed (${broadTriggers.join(", ")}). ` +
        "Run full `npm run check` (or pass `--fallback-full`) before handoff.",
    );
  }

  const lintTargets = existingPaths.filter((file) => LINT_EXT_RE.test(file));
  const formatTargets = existingPaths.filter((file) =>
    FORMAT_EXT_RE.test(file),
  );

  let failed = false;

  if (lintTargets.length > 0) {
    assertOwnedCachePaths(root, [".validation/eslintcache-content"]);
    const lintBatches = batchFileArgs(lintTargets, maxBatchChars);
    console.info(
      `[check:changed] ESLint on ${lintTargets.length} changed file(s) (${lintBatches.length} batch${lintBatches.length === 1 ? "" : "es"})...`,
    );
    const eslintBin = path.join(
      root,
      "node_modules",
      "eslint",
      "bin",
      "eslint.js",
    );
    for (const batch of lintBatches) {
      const status = execTool("eslint", process.execPath, [
        eslintBin,
        "--max-warnings=0",
        "--cache",
        "--cache-location",
        ".validation/eslintcache-content",
        "--cache-strategy",
        "content",
        "--no-warn-ignored",
        ...batch,
      ]);
      if (status !== 0) failed = true;
    }
  }

  if (formatTargets.length > 0) {
    assertOwnedCachePaths(root, [".validation/prettiercache"]);
    const formatBatches = batchFileArgs(formatTargets, maxBatchChars);
    console.info(
      `[check:changed] Prettier check on ${formatTargets.length} changed file(s) (${formatBatches.length} batch${formatBatches.length === 1 ? "" : "es"})...`,
    );
    const prettierBin = path.join(
      root,
      "node_modules",
      "prettier",
      "bin",
      "prettier.cjs",
    );
    for (const batch of formatBatches) {
      const status = execTool("prettier", process.execPath, [
        prettierBin,
        "--check",
        "--cache",
        "--cache-location",
        ".validation/prettiercache",
        ...batch,
      ]);
      if (status !== 0) failed = true;
    }
  }

  if (failed) return 1;
  console.info(
    "[check:changed] Passed (advisory). Run `npm run typecheck:app` or `npm run check` to verify cross-file types.",
  );
  return 0;
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) ===
    path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  const args = new Set(process.argv.slice(2));
  process.exitCode = runCheckChanged({
    fallbackFull: args.has("--fallback-full"),
  });
}
