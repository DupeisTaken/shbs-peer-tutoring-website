// One policy for real client construction, raw-pg tests and fixture hooks.
import {
  assertIsolatedTestDatabase,
  TEST_DATABASE_GUARD_ERROR,
} from "../server/database-test-safety";
import {
  readProvidedTestDbPool,
  type ProvidedTestDbPoolResult,
  type TestDbPoolAssignment,
  type TestDbPoolContext,
} from "./db-pool-context";

export { assertIsolatedTestDatabase, TEST_DATABASE_GUARD_ERROR };
export type {
  ProvidedTestDbPoolResult,
  TestDbPoolAssignment,
  TestDbPoolContext,
};

export const SHIPPING_TEST_DATABASE_PATHNAME = "/shbs_shipping_test";
export const WORKER_DB_RUN_ID_RE = /^[0-9a-f]{8}$/;
export const WORKER_DB_NAME_RE =
  /^shbs_shipping_r([0-9a-f]{8})_w([1-4])_test$/;
export const MISSING_POOL_CONTEXT_ERROR =
  "integration-db globalSetup did not provide database isolation context (a previous setup may have failed). Restart Vitest after resolving setup errors.";

export function parsePoolId(raw: string | undefined): number | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!/^[1-9]\d*$/.test(trimmed)) return null;
  const parsed = Number.parseInt(trimmed, 10);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

export function workerDatabaseName(runId: string, poolId: number): string {
  if (!WORKER_DB_RUN_ID_RE.test(runId)) {
    throw new Error(`Invalid test DB pool run id: ${runId}`);
  }
  if (!Number.isInteger(poolId) || poolId < 1 || poolId > 4) {
    throw new Error(`Invalid test DB worker pool id: ${String(poolId)}`);
  }
  return `shbs_shipping_r${runId}_w${poolId}_test`;
}

export function isRunScopedWorkerDatabasePathname(pathname: string): boolean {
  return WORKER_DB_NAME_RE.test(pathname.replace(/^\//, ""));
}

function canonicalSearchParams(url: URL): string {
  const entries = [...url.searchParams.entries()].sort(([aKey, aVal], [bKey, bVal]) =>
    aKey === bKey ? aVal.localeCompare(bVal) : aKey.localeCompare(bKey),
  );
  return JSON.stringify(entries);
}

export function resolveAssignedWorkerTarget(
  pool: TestDbPoolAssignment,
  rawPoolId: string | undefined,
): { workerName: string; workerUrl: string; expected: URL } {
  if (
    pool.templatePathname !== SHIPPING_TEST_DATABASE_PATHNAME ||
    !WORKER_DB_RUN_ID_RE.test(pool.runId) ||
    !Number.isInteger(pool.workers) ||
    pool.workers < 2 ||
    pool.workers > 4
  ) {
    throw new Error("Invalid provisioned test DB pool metadata.");
  }
  const poolId = parsePoolId(rawPoolId);
  if (poolId === null || poolId < 1 || poolId > pool.workers) {
    throw new Error(
      `Pooled integration-db worker requires VITEST_POOL_ID in 1..${pool.workers} (got ${String(rawPoolId)}).`,
    );
  }
  const key = String(poolId);
  const expectedName = workerDatabaseName(pool.runId, poolId);
  const workerName = pool.workerNames[key];
  const workerUrl = pool.workerUrls[key];
  if (workerName !== expectedName || !workerUrl) {
    throw new Error(
      `Missing provisioned database assignment for worker pool id ${key}.`,
    );
  }
  assertIsolatedTestDatabase(workerUrl);
  const expected = new URL(workerUrl);
  if (expected.pathname !== `/${expectedName}`) {
    throw new Error(
      `Provisioned database URL pathname ${expected.pathname} does not match assigned worker database /${expectedName}.`,
    );
  }
  return { workerName, workerUrl, expected };
}

export interface ShippingGuardOptions {
  context?: ProvidedTestDbPoolResult;
  poolId?: string | undefined;
  noDbProject?: boolean;
}

interface ActiveLeasedSlot {
  readonly runId: string;
  readonly slotId: number;
}

let activeLeasedSlot: ActiveLeasedSlot | null = null;

/**
 * Records the exclusively leased database clone slot for this isolated worker
 * process (write-once per worker process so test code cannot switch slots).
 */
export function bindWorkerLeasedSlot(
  pool: TestDbPoolAssignment,
  slotId: number,
): { workerName: string; workerUrl: string; expected: URL } {
  const target = resolveAssignedWorkerTarget(pool, String(slotId));
  if (
    activeLeasedSlot !== null &&
    (activeLeasedSlot.runId !== pool.runId || activeLeasedSlot.slotId !== slotId)
  ) {
    throw new Error(
      `Worker already holds exclusive DB slot ${activeLeasedSlot.slotId} for run ${activeLeasedSlot.runId}; refusing rebind to slot ${slotId}.`,
    );
  }
  activeLeasedSlot = { runId: pool.runId, slotId };
  return target;
}

export function getBoundWorkerLeasedSlot(): ActiveLeasedSlot | null {
  return activeLeasedSlot;
}

/**
 * Enforces `assertIsolatedTestDatabase` AND explicit ownership:
 * - Inside Vitest `integration-db` workers, fails closed if `globalSetup` did
 *   not provide an explicit isolation context (e.g. watch rerun after failed setup).
 * - When `{ mode: "pooled" }` is active, accepts ONLY this worker's exact
 *   provisioned connection target (protocol, credentials, host, port, pathname,
 *   and query parameters) and rejects `/shbs_shipping_test`, sibling clones, and
 *   extra allowlists.
 * - When `{ mode: "serial" }` (or outside `integration-db`) is active, accepts
 *   ONLY `/shbs_shipping_test` or a test-file-specific allowlisted `*_test`
 *   pathname, and rejects run-scoped worker clones and arbitrary `*_test` DBs.
 */
export function assertIsolatedShippingTestDatabase(
  rawUrl: string | undefined,
  extraAllowedPathnames: readonly string[] = [],
  options?: ShippingGuardOptions,
): void {
  assertIsolatedTestDatabase(rawUrl);
  const url = new URL(rawUrl!);
  const context =
    options && "context" in options
      ? options.context!
      : readProvidedTestDbPool();
  const isNoDbProject =
    options && "noDbProject" in options
      ? Boolean(options.noDbProject)
      : process.env.SHBS_VITEST_NO_DB === "1";

  if (context === "missing") {
    if (!isNoDbProject) {
      throw new Error(MISSING_POOL_CONTEXT_ERROR);
    }
  } else if (context !== "outside-vitest" && context.mode === "pooled") {
    let rawPoolId: string | undefined;
    if (options && "poolId" in options) {
      rawPoolId = options.poolId;
    } else if (context.leasePort !== undefined) {
      if (activeLeasedSlot?.runId !== context.runId) {
        throw new Error(
          "Pooled integration-db worker is missing an active exclusive DB slot lease.",
        );
      }
      rawPoolId = String(activeLeasedSlot.slotId);
    } else {
      rawPoolId = process.env.VITEST_POOL_ID;
    }
    const { expected } = resolveAssignedWorkerTarget(context, rawPoolId);
    if (
      url.protocol === expected.protocol &&
      url.username === expected.username &&
      url.password === expected.password &&
      url.hostname === expected.hostname &&
      url.port === expected.port &&
      url.pathname === expected.pathname &&
      canonicalSearchParams(url) === canonicalSearchParams(expected)
    ) {
      return;
    }
    throw new Error(
      `Pooled integration-db worker must target its provisioned database (${expected.pathname} on ${expected.host}), got ${url.pathname} on ${url.host}.`,
    );
  }

  if (isRunScopedWorkerDatabasePathname(url.pathname)) {
    throw new Error(
      "Refusing unprovisioned worker clone database outside an active test DB pool.",
    );
  }
  if (url.pathname === SHIPPING_TEST_DATABASE_PATHNAME) return;
  if (extraAllowedPathnames.includes(url.pathname)) return;
  throw new Error(
    "Use the isolated local shbs_shipping_test database (or its provisioned worker clone).",
  );
}
