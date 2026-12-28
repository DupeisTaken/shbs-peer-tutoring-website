#!/usr/bin/env node
/**
 * Architecture guardrail:
 *  1. Enforces ZERO static/eager runtime circular dependencies across non-test
 *     source files in `src/` and `scripts/` using TypeScript's AST parser with
 *     exact `verbatimModuleSyntax` import/export semantics plus eagerly
 *     evaluated module-init `require()` calls (lazy dynamic `import()` and
 *     deferred function/method/generator/instance-field `require()` are
 *     intentionally excluded as standard cycle-breakers).
 *  2. Enforces a file-size ratchet against
 *     `scripts/architecture-size-budget.json`:
 *     - Any unlisted non-test file over `maxLines` (1,000) fails.
 *     - Grandfathered files in `legacyCeilings` cannot grow past their recorded
 *       ceiling and must be pruned once they drop to `<= maxLines`.
 *     - Run `--tighten-budget` to voluntarily lock in intermediate reductions
 *       between `maxLines` and a legacy ceiling (intentionally opt-in so
 *       unrelated cleanup PRs shrinking a file from e.g. 1,200 to 1,180 lines
 *       do not fail CI until retired or tightened).
 *
 * Usage:
 *   node scripts/check-architecture.mjs
 *   node scripts/check-architecture.mjs --tighten-budget
 */

import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  findRuntimeImportCycles,
  resolveArchitectureImport,
  staticRuntimeImports,
} from "./check-architecture/imports.mjs";
import {
  checkFileSizeBudget,
  countLines,
  validateSizeBudget,
} from "./check-architecture/size-budget.mjs";

export {
  checkFileSizeBudget,
  countLines,
  findRuntimeImportCycles,
  resolveArchitectureImport,
  staticRuntimeImports,
  validateSizeBudget,
};

const DEFAULT_ROOTS = ["src", "scripts"];
const SOURCE_EXT_RE = /\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const TEST_FILE_RE = /\.(test|spec)\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/;
const IGNORED_DIRS = new Set([
  "node_modules",
  ".next",
  "generated",
  "outputs",
  ".validation",
  "coverage",
]);
const IGNORED_PREFIXES = ["src/test", "scripts/e2e"];

/**
 * Walk `roots` under `rootDir` and return sorted POSIX relative paths of
 * non-test source files.
 * @param {string} rootDir
 * @param {readonly string[]} [roots]
 * @returns {string[]}
 */
export function collectArchitectureFiles(rootDir, roots = DEFAULT_ROOTS) {
  /** @type {string[]} */
  const files = [];

  /** @param {string} dir */
  function walk(dir) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) continue;
      const fullPath = path.join(dir, entry.name);
      const rel = path.relative(rootDir, fullPath).replace(/\\/g, "/");
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name)) continue;
        if (
          IGNORED_PREFIXES.some(
            (prefix) => rel === prefix || rel.startsWith(`${prefix}/`),
          )
        ) {
          continue;
        }
        walk(fullPath);
        continue;
      }
      if (!entry.isFile()) continue;
      if (!SOURCE_EXT_RE.test(entry.name)) continue;
      if (TEST_FILE_RE.test(entry.name)) continue;
      files.push(rel);
    }
  }

  for (const root of roots) {
    const absRoot = path.join(rootDir, root);
    if (!existsSync(absRoot)) continue;
    const meta = lstatSync(absRoot);
    if (meta.isSymbolicLink() || !meta.isDirectory()) continue;
    walk(absRoot);
  }

  files.sort();
  return files;
}

/**
 * Run the full architecture check (cycles + size budget) against `rootDir`.
 * @param {string} rootDir
 * @param {{
 *   budgetPath?: string;
 *   budget?: unknown;
 *   roots?: readonly string[];
 * }} [options]
 */
export function checkArchitecture(rootDir, options = {}) {
  const files = collectArchitectureFiles(rootDir, options.roots);
  /** @type {Map<string, string>} */
  const sourceByFile = new Map();
  /** @type {Map<string, number>} */
  const lineCounts = new Map();

  for (const file of files) {
    const source = readFileSync(path.join(rootDir, file), "utf8");
    sourceByFile.set(file, source);
    lineCounts.set(file, countLines(source));
  }

  const rawBudget =
    options.budget ??
    JSON.parse(
      readFileSync(
        options.budgetPath ??
          path.join(rootDir, "scripts", "architecture-size-budget.json"),
        "utf8",
      ),
    );
  const budget = validateSizeBudget(rawBudget);

  const cycles = findRuntimeImportCycles(rootDir, files, sourceByFile);
  const sizeViolations = checkFileSizeBudget(files, lineCounts, budget);

  return {
    filesChecked: files.length,
    cycles,
    sizeViolations,
    lineCounts,
    budget,
    ok: cycles.length === 0 && sizeViolations.length === 0,
  };
}

/**
 * Tighten `legacyCeilings` in `budgetPath` when existing files shrink (never
 * raises any ceiling, never adds new files, and refuses to touch invalid
 * budgets).
 * @param {string} rootDir
 * @param {string} [budgetPath]
 */
export function tightenSizeBudget(
  rootDir,
  budgetPath = path.join(rootDir, "scripts", "architecture-size-budget.json"),
) {
  const result = checkArchitecture(rootDir, { budgetPath });
  const { maxLines, declarativeDataFiles, legacyCeilings } = result.budget;
  /** @type {Record<string, number>} */
  const tightened = Object.create(null);
  let changed = false;

  for (const file of Object.keys(legacyCeilings).sort()) {
    const prev = legacyCeilings[file];
    const actual = result.lineCounts.get(file);
    if (actual === undefined || actual <= maxLines) {
      changed = true;
      continue;
    }
    const next = Math.min(prev, actual);
    if (next !== prev) changed = true;
    tightened[file] = next;
  }

  if (changed) {
    const payload = {
      maxLines,
      declarativeDataFiles: [...declarativeDataFiles].sort(),
      legacyCeilings: tightened,
    };
    validateSizeBudget(payload);
    writeFileSync(budgetPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  }
  return { changed, tightenedCount: Object.keys(tightened).length };
}

/**
 * Parse and validate CLI arguments strictly.
 * @param {readonly string[]} argv
 */
export function parseArchitectureCliArgs(argv) {
  let tightenBudget = false;
  for (const arg of argv) {
    if (arg === "--tighten-budget") {
      tightenBudget = true;
      continue;
    }
    throw new Error(
      `Unknown argument: ${arg}\nUsage: node scripts/check-architecture.mjs [--tighten-budget]`,
    );
  }
  return { tightenBudget };
}

function main(argv = process.argv.slice(2)) {
  let parsed;
  try {
    parsed = parseArchitectureCliArgs(argv);
  } catch (err) {
    console.error(
      `[check-architecture] ${err instanceof Error ? err.message : String(err)}`,
    );
    process.exit(1);
  }

  const rootDir = path.resolve(import.meta.dirname, "..");
  if (parsed.tightenBudget) {
    const { changed, tightenedCount } = tightenSizeBudget(rootDir);
    console.log(
      changed
        ? `[check-architecture] Tightened budget (${tightenedCount} legacy entries remaining).`
        : `[check-architecture] Budget already tight (${tightenedCount} legacy entries).`,
    );
  }

  const result = checkArchitecture(rootDir);
  if (!result.ok) {
    if (result.cycles.length > 0) {
      console.error(
        `[check-architecture] Found ${result.cycles.length} runtime import cycle(s):`,
      );
      for (const cycle of result.cycles) {
        console.error(`  - ${cycle.join(" <-> ")}`);
      }
    }
    if (result.sizeViolations.length > 0) {
      console.error(
        `[check-architecture] Found ${result.sizeViolations.length} file-size budget violation(s):`,
      );
      for (const v of result.sizeViolations) {
        console.error(`  - [${v.kind}] ${v.message}`);
      }
    }
    process.exit(1);
  }

  console.log(
    `[check-architecture] OK (${result.filesChecked} files checked, 0 runtime cycles, 0 size-budget violations).`,
  );
}

const isDirectRun =
  process.argv[1] &&
  pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;

if (isDirectRun) {
  main();
}
