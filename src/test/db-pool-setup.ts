import "dotenv/config";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import path from "node:path";
import pg from "pg";
import type { TestProject } from "vitest/node";
import { assertIsolatedTestDatabase } from "../server/database-test-safety";
import {
  SHIPPING_TEST_DATABASE_PATHNAME,
  workerDatabaseName,
  type TestDbPoolAssignment,
} from "./database-guard";
import {
  startDbSlotLeaseServer,
  type DbSlotLeaseServer,
} from "./db-pool-lease";

export const ADMIN_CLIENT_TIMEOUTS = {
  connectionTimeoutMillis: 10_000,
  statement_timeout: 30_000,
  lock_timeout: 10_000,
} as const;

const ALLOWED_ADMIN_QUERY_PARAMS = new Set(["sslmode"]);
const DROP_SCRIPT_PATH = path.resolve(
  import.meta.dirname,
  "../../scripts/drop-owned-test-dbs.mjs",
);

function databaseUrlWithName(rawUrl: string, databaseName: string): string {
  const url = new URL(rawUrl);
  url.pathname = `/${databaseName}`;
  return url.toString();
}

/**
 * Strips arbitrary PostgreSQL driver query parameters (e.g. `statement_timeout`,
 * `lock_timeout`, `options`, `connect_timeout`) so administrative pool setup and
 * teardown clients always enforce bounded timeouts while keeping explicit SSL mode.
 */
export function buildSanitizedAdminUrl(rawUrl: string): string {
  assertIsolatedTestDatabase(rawUrl);
  const parsed = new URL(rawUrl);
  const clean = new URL(parsed.toString());
  clean.pathname = "/postgres";
  clean.search = "";
  for (const [key, value] of parsed.searchParams.entries()) {
    if (ALLOWED_ADMIN_QUERY_PARAMS.has(key.toLowerCase())) {
      clean.searchParams.append(key, value);
    }
  }
  return clean.toString();
}

export function createAdminClient(
  rawDatabaseUrl: string,
  applicationSuffix: string,
): pg.Client {
  return new pg.Client({
    connectionString: buildSanitizedAdminUrl(rawDatabaseUrl),
    ...ADMIN_CLIENT_TIMEOUTS,
    application_name: `shbs-test-pool-${applicationSuffix}`,
  });
}

async function dropOwnedDatabases(
  rawDatabaseUrl: string,
  runId: string,
  ownedNames: readonly string[],
): Promise<Array<{ database: string; error: unknown }>> {
  if (ownedNames.length === 0) return [];
  const failures: Array<{ database: string; error: unknown }> = [];
  const cleanup = createAdminClient(rawDatabaseUrl, `${runId}-cleanup`);
  try {
    await cleanup.connect();
  } catch (error) {
    for (const database of ownedNames) {
      failures.push({ database, error });
    }
    return failures;
  }
  try {
    for (const database of ownedNames) {
      try {
        await cleanup.query(
          `DROP DATABASE IF EXISTS "${database}" WITH (FORCE)`,
        );
      } catch (error) {
        failures.push({ database, error });
      }
    }
  } finally {
    await cleanup.end().catch(() => undefined);
  }
  return failures;
}

/**
 * Provisions run-unique per-worker PostgreSQL database clones
 * (`shbs_shipping_r<runId>_w1_test`..`wN_test`) from the migrated
 * `shbs_shipping_test` template when `integration-db` resolves to >= 2 workers.
 *
 * Ownership and safety invariants:
 * - Loads `.env` first so provisioning observes the same `DATABASE_URL` as workers.
 * - Explicitly provides `{ mode: "serial" }` or `{ mode: "pooled", ... }` via
 *   Vitest's `project.provide()`. If provisioning throws before `provide()`,
 *   workers see missing context and fail closed on any watch rerun.
 * - Never terminates active connections on the template database; refuses with an
 *   actionable error if another session is connected.
 * - Never drops pre-existing databases during provisioning; every clone uses a
 *   fresh random 8-hex run ID unique to this invocation.
 * - Strips driver query overrides before constructing admin clients so timeouts
 *   remain strictly bounded.
 * - Registers a synchronous `execFileSync` signal reaper BEFORE creating any
 *   clone so `SIGINT`/`SIGTERM` cleanup completes before Vitest's 1 ms exit timer.
 * - Sets `process.exitCode = 1` before throwing on teardown failure so Vitest's
 *   teardown error handler cannot leave CI green.
 */
export default async function setupDbWorkerPool(
  project: TestProject,
): Promise<(() => Promise<void>) | undefined> {
  // In Vitest 4 ResolvedConfig, fileParallelism: false resolves to maxWorkers === 1.
  const effectiveWorkers = project.config.maxWorkers ?? 1;

  if (effectiveWorkers <= 1) {
    project.provide("shbsTestDbPool", { mode: "serial" });
    return undefined;
  }

  const rawUrl = process.env.DATABASE_URL;
  let parsed: URL | null = null;
  if (rawUrl) {
    try {
      assertIsolatedTestDatabase(rawUrl);
      parsed = new URL(rawUrl);
    } catch {
      parsed = null;
    }
  }

  if (!parsed) {
    // Preserve rejected-URL subprocess tests (e.g. database-guard-subprocess.test.ts)
    // by running serially with explicit serial context.
    project.config.maxWorkers = 1;
    project.provide("shbsTestDbPool", { mode: "serial" });
    return undefined;
  }

  if (parsed.pathname !== SHIPPING_TEST_DATABASE_PATHNAME) {
    throw new Error(
      `Parallel integration-db execution (${effectiveWorkers} workers) requires DATABASE_URL to target ${SHIPPING_TEST_DATABASE_PATHNAME} as the template database (got ${parsed.pathname}). Set SHBS_TEST_DB_WORKERS=1 for single-database runs.`,
    );
  }

  const runId = randomBytes(4).toString("hex");
  const templateDb = parsed.pathname.slice(1);
  const sanitizedAdminUrl = buildSanitizedAdminUrl(rawUrl!);
  const createdNames: string[] = [];
  let inFlightCreateName: string | null = null;
  const workerUrls: Record<string, string> = {};
  const workerNames: Record<string, string> = {};
  let cleanupCompleted = false;
  let inFlightCleanup: Promise<
    Array<{ database: string; error: unknown }>
  > | null = null;

  const ownedTargets = (): string[] =>
    inFlightCreateName && !createdNames.includes(inFlightCreateName)
      ? [...createdNames, inFlightCreateName]
      : [...createdNames];

  const runCleanup = (): Promise<
    Array<{ database: string; error: unknown }>
  > => {
    if (cleanupCompleted) return Promise.resolve([]);
    const targets = ownedTargets();
    if (targets.length === 0) {
      cleanupCompleted = true;
      return Promise.resolve([]);
    }
    inFlightCleanup ??= dropOwnedDatabases(rawUrl!, runId, targets).then(
      (failures) => {
        if (failures.length === 0) cleanupCompleted = true;
        return failures;
      },
    );
    return inFlightCleanup;
  };

  // Register synchronous signal cleanup BEFORE creating the first clone so an
  // interrupt mid-provisioning, mid-run, or mid-async-teardown drops all
  // run-owned DBs (including any in-flight run-unique CREATE DATABASE) before
  // Vitest's 1 ms setTimeout(() => process.exit(), 1) handler exits.
  const onSignal = (signal: NodeJS.Signals) => {
    const targets = ownedTargets();
    if (cleanupCompleted || targets.length === 0) return;
    try {
      execFileSync(process.execPath, [DROP_SCRIPT_PATH], {
        env: {
          ...process.env,
          SHBS_CLEANUP_ADMIN_URL: sanitizedAdminUrl,
          SHBS_CLEANUP_RUN_ID: runId,
          SHBS_CLEANUP_DBS: JSON.stringify(targets),
        },
        timeout: 15_000,
        stdio: "inherit",
      });
      cleanupCompleted = true;
    } catch (error) {
      console.error(
        `[db-pool-setup] Synchronous ${signal} cleanup failed for run ${runId} [${targets.join(", ")}]:`,
        error,
      );
      process.exitCode = 1;
    }
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  let leaseServer: DbSlotLeaseServer | null = null;
  let admin: pg.Client | null = null;
  try {
    admin = createAdminClient(rawUrl!, `${runId}-setup`);
    await admin.connect();
    const active = await admin.query<{ count: string }>(
      `SELECT count(*)::text AS count
       FROM pg_stat_activity
       WHERE datname = $1 AND pid <> pg_backend_pid()`,
      [templateDb],
    );
    const activeCount = Number(active.rows[0]?.count ?? 0);
    if (activeCount > 0) {
      throw new Error(
        `Cannot clone template database "${templateDb}" while ${activeCount} active session(s) are connected. Close other clients or run serially with SHBS_TEST_DB_WORKERS=1.`,
      );
    }

    for (let i = 1; i <= effectiveWorkers; i++) {
      const workerDb = workerDatabaseName(runId, i);
      const derivedUrl = databaseUrlWithName(rawUrl!, workerDb);
      assertIsolatedTestDatabase(derivedUrl);
      inFlightCreateName = workerDb;
      try {
        await admin.query(
          `CREATE DATABASE "${workerDb}" TEMPLATE "${templateDb}"`,
        );
      } catch (createError) {
        // Never claim ownership if PostgreSQL rejected creation as already existing (42P04).
        if (
          typeof createError === "object" &&
          createError !== null &&
          "code" in createError &&
          (createError as { code?: string }).code === "42P04"
        ) {
          inFlightCreateName = null;
        }
        throw createError;
      }
      createdNames.push(workerDb);
      inFlightCreateName = null;
      workerUrls[String(i)] = derivedUrl;
      workerNames[String(i)] = workerDb;
    }

    leaseServer = await startDbSlotLeaseServer(effectiveWorkers);
  } catch (error) {
    await leaseServer?.close().catch(() => undefined);
    await admin?.end().catch(() => undefined);
    try {
      if (ownedTargets().length > 0) {
        const failures = await runCleanup();
        for (const failure of failures) {
          console.error(
            `[db-pool-setup] Failed to clean up partially provisioned database "${failure.database}":`,
            failure.error,
          );
        }
      }
    } finally {
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
    }
    throw error;
  }
  await admin.end().catch(() => undefined);

  const assignment: TestDbPoolAssignment = {
    templatePathname: SHIPPING_TEST_DATABASE_PATHNAME,
    runId,
    workers: effectiveWorkers,
    workerUrls,
    workerNames,
    leasePort: leaseServer.port,
    leaseToken: leaseServer.token,
  };
  project.provide("shbsTestDbPool", { mode: "pooled", ...assignment });

  return async () => {
    let failures: Array<{ database: string; error: unknown }>;
    try {
      await leaseServer?.close().catch(() => undefined);
      failures = await runCleanup();
    } finally {
      // Keep synchronous signal cleanup active until async teardown finishes.
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
    }
    if (failures.length > 0) {
      const names = failures.map((f) => f.database).join(", ");
      for (const failure of failures) {
        console.error(
          `[db-pool-setup] Failed to drop run-owned database "${failure.database}":`,
          failure.error,
        );
      }
      // Vitest's close() catches global teardown exceptions without setting a
      // non-zero exit code; set process.exitCode explicitly so CI never passes.
      process.exitCode = 1;
      throw new Error(
        `Failed to drop run-owned test database(s) [${names}] for run ${runId}.`,
      );
    }
  };
}
