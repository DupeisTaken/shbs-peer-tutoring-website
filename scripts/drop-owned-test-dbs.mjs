import pg from "pg";

const WORKER_DB_RUN_ID_RE = /^[0-9a-f]{8}$/;
const WORKER_DB_NAME_RE = /^shbs_shipping_r([0-9a-f]{8})_w([1-4])_test$/;
const ALLOWED_ADMIN_QUERY_PARAMS = new Set(["sslmode"]);

const rawAdminUrl = process.env.SHBS_CLEANUP_ADMIN_URL ?? "";
const runId = process.env.SHBS_CLEANUP_RUN_ID ?? "";
const rawDbs = process.env.SHBS_CLEANUP_DBS ?? "[]";

if (!rawAdminUrl || !WORKER_DB_RUN_ID_RE.test(runId)) {
  console.error("[drop-owned-test-dbs] Missing or invalid cleanup metadata.");
  process.exit(1);
}

let dbs;
try {
  dbs = JSON.parse(rawDbs);
} catch {
  console.error("[drop-owned-test-dbs] Invalid JSON database list.");
  process.exit(1);
}
if (!Array.isArray(dbs)) {
  console.error("[drop-owned-test-dbs] Database list must be a JSON array.");
  process.exit(1);
}
if (dbs.length === 0) {
  process.exit(0);
}

for (const dbName of dbs) {
  if (typeof dbName !== "string") {
    console.error("[drop-owned-test-dbs] Non-string database name refused.");
    process.exit(1);
  }
  const match = WORKER_DB_NAME_RE.exec(dbName);
  if (!match || match[1] !== runId) {
    console.error(
      `[drop-owned-test-dbs] Refusing to drop database not owned by run ${runId}: ${dbName}`,
    );
    process.exit(1);
  }
}

let adminUrl;
try {
  const parsed = new URL(rawAdminUrl);
  if (
    !["postgres:", "postgresql:"].includes(parsed.protocol) ||
    !["localhost", "127.0.0.1", "[::1]"].includes(parsed.hostname) ||
    parsed.pathname !== "/postgres"
  ) {
    throw new Error("disallowed");
  }
  const clean = new URL(parsed.toString());
  clean.search = "";
  for (const [key, value] of parsed.searchParams.entries()) {
    if (ALLOWED_ADMIN_QUERY_PARAMS.has(key.toLowerCase())) {
      clean.searchParams.append(key, value);
    }
  }
  adminUrl = clean.toString();
} catch {
  // Never echo rawAdminUrl or parser errors that may contain credentials.
  console.error("[drop-owned-test-dbs] Invalid or disallowed admin URL.");
  process.exit(1);
}

const client = new pg.Client({
  connectionString: adminUrl,
  connectionTimeoutMillis: 10_000,
  statement_timeout: 30_000,
  lock_timeout: 10_000,
  application_name: `shbs-test-pool-${runId}-signal-cleanup`,
});

let failed = false;
try {
  await client.connect();
  for (const dbName of dbs) {
    try {
      await client.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
    } catch (error) {
      failed = true;
      console.error(
        `[drop-owned-test-dbs] Failed to drop run-owned database "${dbName}":`,
        error instanceof Error ? error.message : String(error),
      );
    }
  }
} catch (error) {
  failed = true;
  console.error(
    `[drop-owned-test-dbs] Failed to connect for cleanup of [${dbs.join(", ")}]:`,
    error instanceof Error ? error.message : String(error),
  );
} finally {
  await client.end().catch(() => undefined);
}

if (failed) process.exit(1);
