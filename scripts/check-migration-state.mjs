#!/usr/bin/env node
/**
 * Zero-engine Prisma migration state checker for PostgreSQL.
 *
 * Inspects local `prisma/migrations/` directories and queries
 * `public."_prisma_migrations"` directly via `pg` (no Prisma CLI / jiti /
 * Rust schema-engine overhead), emitting deterministic JSON to stdout and
 * human-readable diagnostics to stderr.
 *
 * Works both directly (`node scripts/check-migration-state.mjs`) and piped via
 * stdin (`node --input-type=module - < scripts/check-migration-state.mjs`).
 *
 * Exit codes:
 *   0  - UP_TO_DATE
 *   10 - PENDING | BOOTSTRAP
 *   20 - SCHEMA_AHEAD
 *   1  - BLOCKED_* or runtime/connection error
 */

import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

export const EXIT_CODES = Object.freeze({
  UP_TO_DATE: 0,
  PENDING: 10,
  BOOTSTRAP: 10,
  SCHEMA_AHEAD: 20,
  BLOCKED_INVALID_MIGRATION_DIR: 1,
  BLOCKED_UNTRACKED_SCHEMA: 1,
  BLOCKED_FAILED: 1,
  BLOCKED_ANOMALOUS: 1,
  BLOCKED_CHECKSUM: 1,
  BLOCKED_DIVERGED: 1,
  BLOCKED_ERROR: 1,
});

/**
 * Map a migration state status string to its deterministic CLI exit code.
 * @param {string} status
 * @returns {number}
 */
export function exitCodeForStatus(status) {
  return Object.hasOwn(EXIT_CODES, status) ? EXIT_CODES[status] : 1;
}

/**
 * Lexicographic code-point comparison matching Rust/Prisma `String::cmp`.
 * @param {string} a
 * @param {string} b
 * @returns {number}
 */
function compareCodePoint(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Format a SHA-256 digest buffer using Prisma's legacy unpadded per-byte hex
 * format (where bytes < 0x10 omit their leading zero).
 * @param {Buffer} digest
 * @returns {string}
 */
export function formatLegacyUnpaddedHex(digest) {
  let out = "";
  for (let i = 0; i < digest.length; i += 1) {
    out += digest[i].toString(16);
  }
  return out;
}

/**
 * Compute Prisma-compatible SHA-256 checksums for a `migration.sql` payload.
 *
 * Returns the primary 64-character lowercase SHA-256 hex digest of the raw
 * UTF-8 bytes alongside an `accepted` Set covering raw, LF-normalized, and
 * CRLF-normalized variants in both standard 64-char padded hex and legacy
 * unpadded hex.
 *
 * @param {string | Buffer} input
 * @returns {{ primary: string, accepted: Set<string> }}
 */
export function computeMigrationChecksums(input) {
  const rawBuffer = Buffer.isBuffer(input) ? input : Buffer.from(input, "utf8");
  const text = rawBuffer.toString("utf8");
  const lfText = text.replace(/\r\n/g, "\n");
  const crlfText = text.replace(/\n/g, "\r\n");

  const rawDigest = createHash("sha256").update(rawBuffer).digest();
  const primary = rawDigest.toString("hex");
  const accepted = new Set([primary, formatLegacyUnpaddedHex(rawDigest)]);

  for (const variantText of [lfText, crlfText]) {
    const digest = createHash("sha256")
      .update(Buffer.from(variantText, "utf8"))
      .digest();
    accepted.add(digest.toString("hex"));
    accepted.add(formatLegacyUnpaddedHex(digest));
  }

  return { primary, accepted };
}

/**
 * Read local Prisma migrations from `migrationsDir`.
 *
 * Fails closed (`invalidDirs`) if any subdirectory under `migrationsDir` does
 * not contain a readable regular `migration.sql` file. Non-directory files
 * (such as `migration_lock.toml`) are ignored.
 *
 * @param {string} [migrationsDir]
 * @returns {{
 *   migrationsDir: string,
 *   dirMissing: boolean,
 *   migrations: Array<{ name: string, checksum: string, acceptedChecksums: Set<string> }>,
 *   invalidDirs: string[],
 * }}
 */
export function readLocalMigrations(
  migrationsDir = path.resolve(process.cwd(), "prisma", "migrations"),
) {
  const resolvedDir = path.resolve(migrationsDir);
  let dirStat;
  try {
    dirStat = statSync(resolvedDir);
  } catch (err) {
    if (
      err &&
      typeof err === "object" &&
      "code" in err &&
      (err.code === "ENOENT" || err.code === "ENOTDIR")
    ) {
      return {
        migrationsDir: resolvedDir,
        dirMissing: true,
        migrations: [],
        invalidDirs: [],
      };
    }
    throw err;
  }

  if (!dirStat.isDirectory()) {
    return {
      migrationsDir: resolvedDir,
      dirMissing: true,
      migrations: [],
      invalidDirs: [],
    };
  }

  const entries = readdirSync(resolvedDir, { withFileTypes: true });
  const subdirs = [];
  /** @type {string[]} */
  const invalidDirs = [];

  for (const entry of entries) {
    if (entry.isDirectory()) {
      subdirs.push(entry.name);
    } else if (entry.isSymbolicLink()) {
      // Match Prisma 7.10 (which ignores symlinks) by failing closed so
      // checker and Prisma CLI can never disagree on migration enumeration.
      invalidDirs.push(entry.name);
    }
  }

  subdirs.sort(compareCodePoint);

  /** @type {Array<{ name: string, checksum: string, acceptedChecksums: Set<string> }>} */
  const migrations = [];

  for (const name of subdirs) {
    const sqlPath = path.join(resolvedDir, name, "migration.sql");
    let sqlStat;
    try {
      sqlStat = statSync(sqlPath);
    } catch {
      invalidDirs.push(name);
      continue;
    }
    if (!sqlStat.isFile()) {
      invalidDirs.push(name);
      continue;
    }
    let rawSql;
    try {
      rawSql = readFileSync(sqlPath);
    } catch {
      invalidDirs.push(name);
      continue;
    }
    const { primary, accepted } = computeMigrationChecksums(rawSql);
    migrations.push({
      name,
      checksum: primary,
      acceptedChecksums: accepted,
    });
  }

  invalidDirs.sort(compareCodePoint);

  return {
    migrationsDir: resolvedDir,
    dirMissing: false,
    migrations,
    invalidDirs,
  };
}

/**
 * Normalize a timestamp value (Date, string, or nullish) to a canonical string
 * for deterministic hashing and JSON output.
 * @param {unknown} value
 * @returns {string | null}
 */
function normalizeTimestamp(value) {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? String(value) : value.toISOString();
  }
  const str = String(value).trim();
  if (!str) return null;
  const parsed = new Date(str);
  if (!Number.isNaN(parsed.getTime()) && /\d{4}-\d{2}-\d{2}/.test(str)) {
    return parsed.toISOString();
  }
  return str;
}

/**
 * Compute a deterministic SHA-256 hash of the canonical database migration
 * state so callers (e.g. `deploy.sh`) can detect concurrent state mutations
 * across backup or advisory-lock retries.
 *
 * @param {{
 *   hasMigrationsTable: boolean,
 *   userTableCount: number,
 *   dbRows: Array<Record<string, unknown>>,
 * }} state
 * @returns {string}
 */
export function computeMigrationStateHash({
  hasMigrationsTable,
  userTableCount,
  dbRows = [],
}) {
  const canonicalRows = dbRows.map((row) => [
    row.migration_name == null ? null : String(row.migration_name),
    normalizeTimestamp(row.started_at),
    row.id == null ? null : String(row.id),
    row.checksum == null ? null : String(row.checksum),
    normalizeTimestamp(row.finished_at),
    normalizeTimestamp(row.rolled_back_at),
    row.applied_steps_count == null ? null : Number(row.applied_steps_count),
  ]);

  canonicalRows.sort((a, b) => {
    for (let i = 0; i < a.length; i += 1) {
      const av = a[i] === null ? "" : String(a[i]);
      const bv = b[i] === null ? "" : String(b[i]);
      const cmp = compareCodePoint(av, bv);
      if (cmp !== 0) return cmp;
    }
    return 0;
  });

  const payload = JSON.stringify({
    hasMigrationsTable: Boolean(hasMigrationsTable),
    userTableCount: Number(userTableCount ?? 0),
    rows: canonicalRows,
  });

  return createHash("sha256").update(payload, "utf8").digest("hex");
}

/**
 * Classify Prisma migration state strictly and fail-closed.
 *
 * @param {{
 *   localMigrations: Array<{ name: string, checksum: string, acceptedChecksums?: Set<string> | string[] }>,
 *   invalidDirs?: string[],
 *   dirMissing?: boolean,
 *   hasMigrationsTable: boolean,
 *   userTableCount: number,
 *   dbRows: Array<{
 *     id?: string | null,
 *     checksum?: string | null,
 *     finished_at?: Date | string | null,
 *     migration_name?: string | null,
 *     rolled_back_at?: Date | string | null,
 *     started_at?: Date | string | null,
 *     applied_steps_count?: number | string | null,
 *   }>,
 * }} input
 */
export function classifyMigrationState({
  localMigrations = [],
  invalidDirs = [],
  dirMissing = false,
  hasMigrationsTable = false,
  userTableCount = 0,
  dbRows = [],
}) {
  const sortedLocal = [...localMigrations].sort((a, b) =>
    compareCodePoint(a.name, b.name),
  );
  const safeUserTableCount = Number(userTableCount ?? 0);
  const stateHash = computeMigrationStateHash({
    hasMigrationsTable,
    userTableCount: safeUserTableCount,
    dbRows,
  });

  /**
   * @param {string} status
   * @param {string} summary
   * @param {Record<string, unknown>} [extra]
   */
  const buildResult = (status, summary, extra = {}) => ({
    status,
    exitCode: exitCodeForStatus(status),
    stateHash,
    hasMigrationsTable: Boolean(hasMigrationsTable),
    userTableCount: safeUserTableCount,
    localMigrationCount: sortedLocal.length,
    appliedMigrationCount: 0,
    pendingMigrations: [],
    extraDbMigrations: [],
    failedMigrations: [],
    anomalousMigrations: [],
    checksumMismatches: [],
    invalidDirs: [...invalidDirs],
    summary,
    ...extra,
  });

  // 0. Invalid, missing, or empty local migrations directory -> fail closed.
  if (dirMissing || invalidDirs.length > 0 || sortedLocal.length === 0) {
    const detail = dirMissing
      ? "Local prisma/migrations directory is missing or unreadable."
      : invalidDirs.length > 0
        ? `Local migration directory contains invalid entry/entries: ${invalidDirs.join(", ")}`
        : "Local prisma/migrations directory contains zero migrations.";
    return buildResult("BLOCKED_INVALID_MIGRATION_DIR", detail);
  }

  // 1. Missing _prisma_migrations table.
  if (!hasMigrationsTable) {
    if (safeUserTableCount > 0) {
      return buildResult(
        "BLOCKED_UNTRACKED_SCHEMA",
        `Database has ${safeUserTableCount} user table(s) in public schema without public."_prisma_migrations".`,
      );
    }
    const pendingMigrations = sortedLocal.map((m) => m.name);
    return buildResult(
      "BOOTSTRAP",
      `Empty database without public."_prisma_migrations"; ready to bootstrap ${pendingMigrations.length} migration(s).`,
      { pendingMigrations },
    );
  }

  // 2. Empty _prisma_migrations table with existing user tables.
  if (dbRows.length === 0 && safeUserTableCount > 0) {
    return buildResult(
      "BLOCKED_UNTRACKED_SCHEMA",
      `Database has ${safeUserTableCount} user table(s) in public schema but public."_prisma_migrations" is empty.`,
    );
  }

  // 3. Evaluate rows strictly in order:
  //    (1) Unresolved rows: finished_at IS NULL AND rolled_back_at IS NULL
  const failedMigrations = [];
  for (const row of dbRows) {
    if (row.finished_at == null && row.rolled_back_at == null) {
      failedMigrations.push({
        id: row.id == null ? null : String(row.id),
        migration_name:
          row.migration_name == null ? null : String(row.migration_name),
        started_at: normalizeTimestamp(row.started_at),
      });
    }
  }
  if (failedMigrations.length > 0) {
    failedMigrations.sort((a, b) =>
      compareCodePoint(a.migration_name ?? "", b.migration_name ?? ""),
    );
    return buildResult(
      "BLOCKED_FAILED",
      `Found ${failedMigrations.length} unresolved/failed migration row(s) in public."_prisma_migrations": ${failedMigrations.map((f) => f.migration_name ?? f.id).join(", ")}.`,
      { failedMigrations },
    );
  }

  //    (2) Anomalous rows: both finished_at & rolled_back_at set, missing name,
  //        negative applied_steps_count, or duplicate successful rows for same migration_name.
  /** @type {Array<{ reason: string, migration_name: string | null, ids: Array<string | null> }>} */
  const anomalousMigrations = [];
  /** @type {Map<string, Array<Record<string, unknown>>>} */
  const successfulRowsByName = new Map();

  for (const row of dbRows) {
    const id = row.id == null ? null : String(row.id);
    const name =
      typeof row.migration_name === "string" && row.migration_name.trim()
        ? row.migration_name
        : null;

    if (!name) {
      anomalousMigrations.push({
        reason: "missing_migration_name",
        migration_name: null,
        ids: [id],
      });
      continue;
    }

    if (row.finished_at != null && row.rolled_back_at != null) {
      anomalousMigrations.push({
        reason: "both_finished_and_rolled_back",
        migration_name: name,
        ids: [id],
      });
      continue;
    }

    if (
      row.applied_steps_count != null &&
      (!Number.isFinite(Number(row.applied_steps_count)) ||
        Number(row.applied_steps_count) < 0)
    ) {
      anomalousMigrations.push({
        reason: "negative_applied_steps_count",
        migration_name: name,
        ids: [id],
      });
      continue;
    }

    if (row.finished_at != null && row.rolled_back_at == null) {
      const list = successfulRowsByName.get(name) ?? [];
      list.push(row);
      successfulRowsByName.set(name, list);
    }
    // Note: rows with finished_at == null && rolled_back_at != null are normal
    // rolled-back history rows and do not block re-application.
  }

  for (const [name, rows] of successfulRowsByName.entries()) {
    if (rows.length > 1) {
      anomalousMigrations.push({
        reason: "duplicate_successful_migration",
        migration_name: name,
        ids: rows.map((r) => (r.id == null ? null : String(r.id))),
      });
    }
  }

  if (anomalousMigrations.length > 0) {
    return buildResult(
      "BLOCKED_ANOMALOUS",
      `Found ${anomalousMigrations.length} anomalous row/group(s) in public."_prisma_migrations".`,
      {
        appliedMigrationCount: successfulRowsByName.size,
        anomalousMigrations,
      },
    );
  }

  // If user tables exist yet zero migrations succeeded (e.g. only rolled-back rows remain),
  // fail closed as untracked schema.
  if (successfulRowsByName.size === 0 && safeUserTableCount > 0) {
    return buildResult(
      "BLOCKED_UNTRACKED_SCHEMA",
      `Database has ${safeUserTableCount} user table(s) in public schema with zero successfully applied migrations.`,
      { appliedMigrationCount: 0 },
    );
  }

  const localByName = new Map(sortedLocal.map((m) => [m.name, m]));

  //    (3) Checksum mismatch on any applied migration present in local image.
  /** @type {Array<{ migration_name: string, expected: string, actual: string | null }>} */
  const checksumMismatches = [];
  for (const [name, rows] of successfulRowsByName.entries()) {
    const local = localByName.get(name);
    if (!local) continue;
    const row = rows[0];
    const actual = row.checksum == null ? "" : String(row.checksum);
    const accepted =
      local.acceptedChecksums instanceof Set
        ? local.acceptedChecksums
        : Array.isArray(local.acceptedChecksums)
          ? new Set(local.acceptedChecksums.map(String))
          : new Set([String(local.checksum)]);

    if (!actual || !accepted.has(actual)) {
      checksumMismatches.push({
        migration_name: name,
        expected: local.checksum,
        actual: row.checksum == null ? null : String(row.checksum),
      });
    }
  }

  if (checksumMismatches.length > 0) {
    checksumMismatches.sort((a, b) =>
      compareCodePoint(a.migration_name, b.migration_name),
    );
    return buildResult(
      "BLOCKED_CHECKSUM",
      `Checksum mismatch for ${checksumMismatches.length} applied migration(s): ${checksumMismatches.map((m) => m.migration_name).join(", ")}.`,
      {
        appliedMigrationCount: successfulRowsByName.size,
        checksumMismatches,
      },
    );
  }

  const extraDbMigrations = [...successfulRowsByName.keys()]
    .filter((name) => !localByName.has(name))
    .sort(compareCodePoint);
  const pendingMigrations = sortedLocal
    .filter((m) => !successfulRowsByName.has(m.name))
    .map((m) => m.name);

  //    (4) Both DB-only successful migrations AND image-only migrations -> BLOCKED_DIVERGED.
  if (extraDbMigrations.length > 0 && pendingMigrations.length > 0) {
    return buildResult(
      "BLOCKED_DIVERGED",
      `Migration history diverged: ${extraDbMigrations.length} DB-only migration(s) and ${pendingMigrations.length} unapplied image migration(s).`,
      {
        appliedMigrationCount: successfulRowsByName.size,
        pendingMigrations,
        extraDbMigrations,
      },
    );
  }

  //    (5) DB-only successful suffix where image migrations are a verified clean prefix -> SCHEMA_AHEAD.
  if (extraDbMigrations.length > 0 && pendingMigrations.length === 0) {
    const lastLocalName =
      sortedLocal.length > 0 ? sortedLocal[sortedLocal.length - 1].name : null;
    const isCleanPrefix =
      lastLocalName === null ||
      extraDbMigrations.every((name) => compareCodePoint(name, lastLocalName) > 0);

    if (!isCleanPrefix) {
      return buildResult(
        "BLOCKED_DIVERGED",
        `Database contains applied migration(s) absent from the image that precede the latest image migration: ${extraDbMigrations.join(", ")}.`,
        {
          appliedMigrationCount: successfulRowsByName.size,
          extraDbMigrations,
        },
      );
    }

    return buildResult(
      "SCHEMA_AHEAD",
      `Database schema is ahead of this image by ${extraDbMigrations.length} migration(s): ${extraDbMigrations.join(", ")}.`,
      {
        appliedMigrationCount: successfulRowsByName.size,
        extraDbMigrations,
      },
    );
  }

  //    (6) Pending migrations (image-only migrations exist, 0 DB-only).
  //        Every pending migration must sort strictly after the latest
  //        successfully applied local migration; missing-middle or
  //        missing-prefix gaps fail closed as BLOCKED_DIVERGED.
  if (pendingMigrations.length > 0) {
    let lastAppliedLocalName = null;
    for (const m of sortedLocal) {
      if (successfulRowsByName.has(m.name)) {
        lastAppliedLocalName = m.name;
      }
    }

    if (
      lastAppliedLocalName !== null &&
      !pendingMigrations.every(
        (name) => compareCodePoint(name, lastAppliedLocalName) > 0,
      )
    ) {
      return buildResult(
        "BLOCKED_DIVERGED",
        `Unapplied image migration(s) precede the latest applied migration (${lastAppliedLocalName}): ${pendingMigrations.join(", ")}.`,
        {
          appliedMigrationCount: successfulRowsByName.size,
          pendingMigrations,
        },
      );
    }

    return buildResult(
      "PENDING",
      `${pendingMigrations.length} pending migration(s) ready to apply.`,
      {
        appliedMigrationCount: successfulRowsByName.size,
        pendingMigrations,
      },
    );
  }

  //    (7) Exact match -> UP_TO_DATE.
  return buildResult(
    "UP_TO_DATE",
    `Database schema matches image (${sortedLocal.length} migration(s) applied).`,
    {
      appliedMigrationCount: successfulRowsByName.size,
    },
  );
}

/**
 * Query parameters that `pg-connection-string` and Prisma interpret differently
 * (or that allow `pg` to silently override the URL's authority, database, or
 * session options without Prisma honoring the override).
 */
const AMBIGUOUS_PG_QUERY_PARAMS = new Set([
  "port",
  "hostaddr",
  "dbname",
  "database",
  "user",
  "password",
  "options",
  "service",
  "passfile",
  "pgpassfile",
  "target_session_attrs",
]);

/**
 * Validate that `connectionString` targets PostgreSQL and the `public` schema
 * inspected by this checker (`public."_prisma_migrations"`), and normalize the
 * database name consistently with Prisma's URL percent-decoding.
 *
 * Rejects invalid URLs, non-PostgreSQL protocols, non-`public` `schema`
 * parameters, ambiguous `pg`-only target-override query parameters (such as
 * `?port=`, `?dbname=`, `?options=`, or `?host=` alongside a URL hostname),
 * and multi-segment or malformed database paths.
 *
 * @param {string} connectionString
 * @returns {{ database: string | null }}
 */
export function validateDatabaseSchemaContract(connectionString) {
  let url;
  try {
    url = new URL(connectionString);
  } catch {
    throw new Error("DATABASE_URL is not a valid PostgreSQL connection URL.");
  }

  if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") {
    throw new Error(
      `Unsupported DATABASE_URL protocol ${JSON.stringify(url.protocol)}; expected a PostgreSQL connection URL (postgres:// or postgresql://).`,
    );
  }

  const schemas = url.searchParams.getAll("schema");
  for (const schema of schemas) {
    if (schema !== "public") {
      throw new Error(
        `Unsupported DATABASE_URL schema parameter ${JSON.stringify(schema)}; migration checker only supports the "public" schema.`,
      );
    }
  }

  const hostParams = [];
  for (const [rawKey, rawValue] of url.searchParams.entries()) {
    const key = rawKey.toLowerCase();
    if (AMBIGUOUS_PG_QUERY_PARAMS.has(key)) {
      throw new Error(
        `Unsupported ambiguous DATABASE_URL query parameter ${JSON.stringify(rawKey)}; specify connection targets directly in the URL authority/path so Prisma and pg connect identically.`,
      );
    }
    if (key === "host") {
      hostParams.push(rawValue);
    }
  }

  if (hostParams.length > 0) {
    if (
      url.hostname !== "" ||
      hostParams.length > 1 ||
      !hostParams[0].startsWith("/")
    ) {
      throw new Error(
        `Unsupported ambiguous DATABASE_URL query parameter "host"; only a single Unix-socket path (?host=/...) with an empty URL host is permitted.`,
      );
    }
  }

  const rawPathname = url.pathname.slice(1);
  if (rawPathname.includes("/")) {
    throw new Error(
      "Unsupported DATABASE_URL database path: expected a single database name segment.",
    );
  }

  let database = null;
  if (rawPathname !== "") {
    try {
      database = decodeURIComponent(rawPathname);
    } catch {
      throw new Error(
        "DATABASE_URL contains malformed percent-encoding in the database name.",
      );
    }
    if (database.includes("\0")) {
      throw new Error("DATABASE_URL database name contains an invalid NUL byte.");
    }
  }

  return { database };
}

/**
 * Query PostgreSQL read-only for `_prisma_migrations` presence, public user
 * table count, and all `_prisma_migrations` rows under a bounded statement
 * timeout and repeatable-read snapshot.
 *
 * @param {string} connectionString
 * @param {{
 *   createClient?: (config: Record<string, unknown>) => {
 *     on?: (event: string, listener: (err: unknown) => void) => void;
 *     connect: () => Promise<void>;
 *     query: (sql: string) => Promise<{ rows: Array<Record<string, unknown>> }>;
 *     end: () => Promise<void>;
 *     connection?: { stream?: { destroy?: () => void } };
 *   };
 *   disconnectTimeoutMs?: number;
 * }} [options]
 */
export async function queryDatabaseMigrationState(
  connectionString,
  options = {},
) {
  const { database } = validateDatabaseSchemaContract(connectionString);
  const clientConfig = {
    connectionString,
    ...(database !== null ? { database } : {}),
    statement_timeout: 10_000,
    query_timeout: 10_000,
    connectionTimeoutMillis: 10_000,
    application_name:
      process.env.PRISMA_MIGRATE_CHECK_APPLICATION_NAME ||
      "shbs-migration-check",
  };

  let client;
  if (typeof options.createClient === "function") {
    client = options.createClient(clientConfig);
  } else {
    const pgModule = await import("pg");
    const Client = pgModule.Client ?? pgModule.default?.Client;
    client = new Client(clientConfig);
    // `pg` uses `decodeURI()` on the URL path when parsing `connectionString`,
    // leaving reserved URI escapes such as `%2B` undecoded while Prisma
    // percent-decodes them (`+`). Align `pg` with Prisma's decoded database name.
    if (database !== null) {
      client.database = database;
      if (client.connectionParameters) {
        client.connectionParameters.database = database;
      }
    }
  }

  let connectionError = null;
  let rejectConnectionError = null;
  const connectionErrorPromise = new Promise((_, reject) => {
    rejectConnectionError = reject;
  });
  connectionErrorPromise.catch(() => {});

  if (typeof client.on === "function") {
    client.on("error", (err) => {
      const normalized = err instanceof Error ? err : new Error(String(err));
      if (!connectionError) {
        connectionError = normalized;
        rejectConnectionError(normalized);
      }
    });
  }

  const runGuarded = (fn) => {
    if (connectionError) {
      return Promise.reject(connectionError);
    }
    return Promise.race([Promise.resolve().then(fn), connectionErrorPromise]);
  };

  let connected = false;
  try {
    await runGuarded(() => client.connect());
    connected = true;
    await runGuarded(() =>
      client.query(
        "BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY",
      ),
    );
    await runGuarded(() => client.query("SET LOCAL statement_timeout = '10s'"));

    const tableCheck = await runGuarded(() =>
      client.query(
        `SELECT to_regclass('public."_prisma_migrations"') IS NOT NULL AS has_migrations_table`,
      ),
    );
    const hasMigrationsTable = Boolean(tableCheck.rows[0]?.has_migrations_table);

    const userTableRes = await runGuarded(() =>
      client.query(
        `SELECT COUNT(*)::int AS user_table_count
       FROM pg_catalog.pg_class c
       JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public'
         AND c.relkind IN ('r', 'p')
         AND c.relname <> '_prisma_migrations'`,
      ),
    );
    const userTableCount = Number(userTableRes.rows[0]?.user_table_count ?? 0);

    let dbRows = [];
    if (hasMigrationsTable) {
      const rowsRes = await runGuarded(() =>
        client.query(
          `SELECT id, checksum, finished_at, migration_name, rolled_back_at, started_at, applied_steps_count
         FROM public."_prisma_migrations"
         ORDER BY migration_name ASC, started_at ASC, id ASC`,
        ),
      );
      dbRows = rowsRes.rows;
    }

    await runGuarded(() => client.query("COMMIT"));
    if (connectionError) {
      throw connectionError;
    }
    return { hasMigrationsTable, userTableCount, dbRows };
  } catch (err) {
    if (connected && !connectionError) {
      try {
        await client.query("ROLLBACK");
      } catch {
        // Ignore secondary rollback failure on broken connection.
      }
    }
    throw connectionError ?? err;
  } finally {
    const disconnectTimeoutMs =
      typeof options.disconnectTimeoutMs === "number" &&
      Number.isFinite(options.disconnectTimeoutMs) &&
      options.disconnectTimeoutMs > 0
        ? options.disconnectTimeoutMs
        : 2_000;
    let endTimer = null;
    try {
      const endPromise = Promise.resolve()
        .then(() => client.end())
        .catch(() => {});
      const timeoutPromise = new Promise((resolve) => {
        endTimer = setTimeout(() => {
          const stream = client?.connection?.stream;
          if (stream && typeof stream.destroy === "function") {
            try {
              stream.destroy();
            } catch {
              // Ignore secondary socket destroy failure.
            }
          }
          resolve();
        }, disconnectTimeoutMs);
        if (typeof endTimer.unref === "function") {
          endTimer.unref();
        }
      });
      await Promise.race([endPromise, timeoutPromise]);
    } finally {
      if (endTimer !== null) {
        clearTimeout(endTimer);
      }
    }
  }
}

/**
 * Parse CLI flags (`--migrations-dir <path>`).
 * @param {string[]} argv
 */
function parseCliArgs(argv) {
  let migrationsDir = undefined;
  let help = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--migrations-dir" && i + 1 < argv.length) {
      migrationsDir = argv[++i];
    } else if (arg.startsWith("--migrations-dir=")) {
      migrationsDir = arg.slice("--migrations-dir=".length);
    } else if (arg === "-h" || arg === "--help") {
      help = true;
    }
  }
  return { migrationsDir, help };
}

/**
 * Redact embedded credentials if an error message accidentally echoes a URL.
 * @param {unknown} err
 * @returns {string}
 */
function sanitizeErrorMessage(err) {
  const raw = err instanceof Error ? err.message : String(err);
  return raw.replace(/postgres(?:ql)?:\/\/[^\s'"]+/gi, "postgresql://[REDACTED]");
}

async function main() {
  const { migrationsDir, help } = parseCliArgs(process.argv.slice(2));
  if (help) {
    process.stderr.write(
      "Usage: node scripts/check-migration-state.mjs [--migrations-dir <path>]\n",
    );
    process.exitCode = 0;
    return;
  }

  try {
    const local = readLocalMigrations(migrationsDir);

    if (
      local.dirMissing ||
      local.invalidDirs.length > 0 ||
      local.migrations.length === 0
    ) {
      const result = classifyMigrationState({
        localMigrations: local.migrations,
        invalidDirs: local.invalidDirs,
        dirMissing: local.dirMissing,
        hasMigrationsTable: false,
        userTableCount: 0,
        dbRows: [],
      });
      process.stderr.write(`[check-migration-state] ${result.status}: ${result.summary}\n`);
      process.stdout.write(`${JSON.stringify(result)}\n`);
      process.exitCode = result.exitCode;
      return;
    }

    const databaseUrl = process.env.DATABASE_URL?.trim();
    if (!databaseUrl) {
      const errorResult = {
        status: "BLOCKED_ERROR",
        exitCode: 1,
        stateHash: null,
        summary: "DATABASE_URL environment variable is not set.",
      };
      process.stderr.write(`[check-migration-state] BLOCKED_ERROR: ${errorResult.summary}\n`);
      process.stdout.write(`${JSON.stringify(errorResult)}\n`);
      process.exitCode = 1;
      return;
    }

    const dbState = await queryDatabaseMigrationState(databaseUrl);
    const result = classifyMigrationState({
      localMigrations: local.migrations,
      invalidDirs: local.invalidDirs,
      dirMissing: local.dirMissing,
      ...dbState,
    });
    process.stderr.write(`[check-migration-state] ${result.status}: ${result.summary}\n`);
    process.stdout.write(`${JSON.stringify(result)}\n`);
    process.exitCode = result.exitCode;
    return;
  } catch (err) {
    const sanitized = sanitizeErrorMessage(err);
    const errorResult = {
      status: "BLOCKED_ERROR",
      exitCode: 1,
      stateHash: null,
      summary: `Migration inspection failed: ${sanitized}`,
    };
    process.stderr.write(`[check-migration-state] BLOCKED_ERROR: ${errorResult.summary}\n`);
    process.stdout.write(`${JSON.stringify(errorResult)}\n`);
    process.exitCode = 1;
    return;
  }
}

const isDirectFile =
  Boolean(process.argv[1]) &&
  process.argv[1] !== "-" &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
const isStdinEntry =
  !import.meta.url.endsWith(".mjs") &&
  (!process.argv[1] || process.argv[1] === "-");

if (isDirectFile || isStdinEntry) {
  await main();
}
