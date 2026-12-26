import { readdirSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { TestProjectConfiguration } from "vitest/config";

export type VitestProjectName =
  | "unit-node"
  | "unit-fork"
  | "ui-jsdom"
  | "integration-db";

export interface ClassifiedTestFiles {
  "unit-node": string[];
  "unit-fork": string[];
  "ui-jsdom": string[];
  "integration-db": string[];
}

/**
 * Unit/property suites that import database helper modules to test guards or
 * config parsing without opening a PostgreSQL connection.
 */
const DB_INFRA_UNIT_ALLOWLIST = new Set([
  "src/test/db-reset.test.ts",
  "src/test/database-guard.test.ts",
  "src/server/database-test-safety.test.ts",
  "src/server/db.test.ts",
  "src/test/properties/auth-security-signup.property.test.ts",
  "src/test/properties/memory-bounds.property.test.ts",
]);

/**
 * Non-DB tests that rely on process-wide state (such as mutating `process.env.TZ`)
 * which Node `worker_threads` do not isolate or honor identically to child processes.
 */
const FORK_ONLY_NON_DB_TESTS = new Set(["src/server/database-url.test.ts"]);

const JSDOM_ENV_RE = /@vitest-environment\s+jsdom\b/;
const DB_SIGNAL_RE =
  /\b(?:resetTestDatabase|assertIsolatedTestDatabase|assertIsolatedShippingTestDatabase|isSafeTestDb|shbs_shipping_test|resetTranslationIntentFixture)\b/;
const DB_FIXTURE_IMPORT_RE =
  /from\s+["'][^"']*(?:account-invitation-fixture|person-combine-fixture|translation-intent-fixture)["']/;
const DIRECT_DB_IMPORT_RE =
  /(?:^|\n)\s*import\s+(?!type\s)[^;]*from\s+["'](?:~\/server\/db|\.\.?\/(?:[^"']*\/)?db)["']/;
const MOCKS_DB_RE =
  /vi\.(?:mock|doMock)\s*\(\s*["'](?:~\/server\/db|\.\.?\/(?:[^"']*\/)?db)["']/;

export const MAX_TEST_DB_WORKERS = 4;

export function resolveDbTestWorkers(
  raw: string | undefined = process.env.SHBS_TEST_DB_WORKERS,
): number {
  if (!raw) return 1;
  const trimmed = raw.trim();
  if (!/^[1-9]\d*$/.test(trimmed)) return 1;
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed)) return 1;
  return Math.min(MAX_TEST_DB_WORKERS, Math.max(1, parsed));
}

export function resolveNonDbTestWorkers(
  raw: string | undefined = process.env.SHBS_TEST_NON_DB_WORKERS,
): number {
  if (raw) {
    const trimmed = raw.trim();
    if (/^[1-9]\d*$/.test(trimmed)) {
      const parsed = Number.parseInt(trimmed, 10);
      if (Number.isSafeInteger(parsed)) {
        return Math.min(8, Math.max(1, parsed));
      }
    }
  }
  const available =
    typeof os.availableParallelism === "function"
      ? os.availableParallelism()
      : os.cpus().length;
  return Math.min(4, Math.max(1, available));
}

function walkTestFiles(dir: string, root: string, out: string[]): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkTestFiles(full, root, out);
    } else if (entry.isFile() && /\.test\.tsx?$/.test(entry.name)) {
      out.push(path.relative(root, full).split(path.sep).join("/"));
    }
  }
}

export function discoverSourceTestFiles(root: string): string[] {
  const out: string[] = [];
  walkTestFiles(path.join(root, "src"), root, out);
  return out.sort();
}

export function classifyTestFile(
  relPath: string,
  source: string,
): VitestProjectName {
  const normalized = relPath.split(path.sep).join("/");
  if (!DB_INFRA_UNIT_ALLOWLIST.has(normalized)) {
    const touchesDb =
      DB_SIGNAL_RE.test(source) ||
      DB_FIXTURE_IMPORT_RE.test(source) ||
      (DIRECT_DB_IMPORT_RE.test(source) && !MOCKS_DB_RE.test(source));
    if (touchesDb) return "integration-db";
  }
  if (FORK_ONLY_NON_DB_TESTS.has(normalized)) return "unit-fork";
  if (JSDOM_ENV_RE.test(source)) return "ui-jsdom";
  return "unit-node";
}

export function classifySourceTestFiles(root: string): ClassifiedTestFiles {
  const classified: ClassifiedTestFiles = {
    "unit-node": [],
    "unit-fork": [],
    "ui-jsdom": [],
    "integration-db": [],
  };
  for (const relPath of discoverSourceTestFiles(root)) {
    const source = readFileSync(path.join(root, relPath), "utf8");
    classified[classifyTestFile(relPath, source)].push(relPath);
  }
  return classified;
}

function parsePositiveWorkerLimit(value: unknown): number | null {
  if (typeof value === "number") {
    return Number.isSafeInteger(value) && value > 0 ? value : null;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (/^[1-9]\d*$/.test(trimmed)) {
      const parsed = Number.parseInt(trimmed, 10);
      return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
    }
    const pctMatch = /^(\d+(?:\.\d+)?)%$/.exec(trimmed);
    if (pctMatch?.[1]) {
      const pct = Number.parseFloat(pctMatch[1]);
      if (Number.isFinite(pct) && pct > 0) {
        const available =
          typeof os.availableParallelism === "function"
            ? os.availableParallelism()
            : os.cpus().length;
        return Math.max(1, Math.floor((available * pct) / 100));
      }
    }
  }
  return null;
}

interface CliConcurrencyOptions {
  maxWorkers?: unknown;
  fileParallelism?: unknown;
}

function readArgvSerialOverrides(argv: readonly string[]): {
  fileParallelismFalse: boolean;
  maxWorkers: number | null;
} {
  let fileParallelismFalse = false;
  let maxWorkers: number | null = null;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--no-file-parallelism" || arg === "--fileParallelism=false") {
      fileParallelismFalse = true;
    } else if (arg.startsWith("--maxWorkers=") || arg.startsWith("--max-workers=")) {
      maxWorkers = parsePositiveWorkerLimit(arg.slice(arg.indexOf("=") + 1));
    } else if ((arg === "--maxWorkers" || arg === "--max-workers") && i + 1 < argv.length) {
      maxWorkers = parsePositiveWorkerLimit(argv[i + 1]);
    }
  }
  return { fileParallelismFalse, maxWorkers };
}

function createConcurrencyClampPlugin(
  projectName: VitestProjectName,
  projectCeiling: number,
) {
  return {
    name: `shbs-clamp-concurrency-${projectName}`,
    configureVitest({
      project,
      vitest,
    }: {
      project: {
        name: string;
        config: { maxWorkers?: number };
      };
      vitest: {
        config: { maxWorkers?: number };
        configOverride?: CliConcurrencyOptions;
        _cliOptions?: CliConcurrencyOptions;
      };
    }) {
      if (project.name !== projectName) return;
      // Vitest applies VITEST_MAX_WORKERS after resolving CLI options, overwriting
      // both root and project maxWorkers (and turning invalid env values into NaN).
      // Inspect the original CLI/API overrides so explicit --maxWorkers=1 and
      // --no-file-parallelism always win over VITEST_MAX_WORKERS.
      const cli = vitest._cliOptions;
      const override = vitest.configOverride;
      const argvOverrides = readArgvSerialOverrides(process.argv);
      if (
        cli?.fileParallelism === false ||
        override?.fileParallelism === false ||
        argvOverrides.fileParallelismFalse
      ) {
        project.config.maxWorkers = 1;
        return;
      }

      const candidates = [projectCeiling];
      for (const raw of [
        cli?.maxWorkers,
        override?.maxWorkers,
        argvOverrides.maxWorkers,
        vitest.config.maxWorkers,
        project.config.maxWorkers,
      ]) {
        const parsed = parsePositiveWorkerLimit(raw);
        if (parsed !== null) candidates.push(parsed);
      }
      project.config.maxWorkers = Math.max(1, Math.min(...candidates));
    },
  };
}

/**
 * Builds the 4 disjoint Vitest projects. Note: file discovery and classification
 * are snapshotted at Vitest config load; restart watch mode after creating or
 * reclassifying test files.
 */
export function buildVitestProjects(root: string): TestProjectConfiguration[] {
  const files = classifySourceTestFiles(root);
  const nonDbWorkers = resolveNonDbTestWorkers();
  const dbWorkers = resolveDbTestWorkers();
  const dbPoolMax = process.env.SHBS_TEST_DB_POOL_MAX?.trim();
  const sharedResolve = { tsconfigPaths: true };
  // Keep child project Vite caches inside the worktree instead of node_modules/.vite.
  const sharedCacheDir = ".validation/vite";
  const sharedTestBase = {
    // Resolve Auth.js's extensionless Next imports through Vite, as Next's bundler does.
    server: { deps: { inline: ["next-auth"] } },
    globals: true,
    setupFiles: ["./src/test/setup.ts"],
    isolate: true,
  };
  const noDbEnv = { SHBS_VITEST_NO_DB: "1" };

  return [
    {
      cacheDir: sharedCacheDir,
      resolve: sharedResolve,
      plugins: [createConcurrencyClampPlugin("unit-node", nonDbWorkers)],
      test: {
        ...sharedTestBase,
        name: "unit-node",
        environment: "node",
        pool: "threads",
        fileParallelism: nonDbWorkers > 1,
        include: files["unit-node"],
        env: noDbEnv,
        sequence: { groupOrder: 0 },
      },
    },
    {
      cacheDir: sharedCacheDir,
      resolve: sharedResolve,
      plugins: [createConcurrencyClampPlugin("unit-fork", nonDbWorkers)],
      test: {
        ...sharedTestBase,
        name: "unit-fork",
        environment: "node",
        pool: "forks",
        fileParallelism: nonDbWorkers > 1,
        include: files["unit-fork"],
        env: noDbEnv,
        sequence: { groupOrder: 0 },
      },
    },
    {
      cacheDir: sharedCacheDir,
      resolve: sharedResolve,
      plugins: [createConcurrencyClampPlugin("ui-jsdom", nonDbWorkers)],
      test: {
        ...sharedTestBase,
        name: "ui-jsdom",
        environment: "jsdom",
        pool: "threads",
        fileParallelism: nonDbWorkers > 1,
        include: files["ui-jsdom"],
        env: noDbEnv,
        sequence: { groupOrder: 0 },
      },
    },
    {
      cacheDir: sharedCacheDir,
      resolve: sharedResolve,
      plugins: [createConcurrencyClampPlugin("integration-db", dbWorkers)],
      test: {
        ...sharedTestBase,
        name: "integration-db",
        environment: "node",
        pool: "forks",
        fileParallelism: dbWorkers > 1,
        maxWorkers: dbWorkers,
        include: files["integration-db"],
        ...(dbPoolMax ? { env: { DATABASE_POOL_MAX: dbPoolMax } } : {}),
        globalSetup: ["./src/test/db-pool-setup.ts"],
        sequence: { groupOrder: 1 },
      },
    },
  ];
}
