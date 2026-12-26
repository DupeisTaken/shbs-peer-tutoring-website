import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  classifyMigrationState,
  computeMigrationChecksums,
  computeMigrationStateHash,
  EXIT_CODES,
  formatLegacyUnpaddedHex,
  queryDatabaseMigrationState,
  readLocalMigrations,
  validateDatabaseSchemaContract,
} from "./check-migration-state.mjs";

const scriptPath = path.resolve(import.meta.dirname, "check-migration-state.mjs");

function makeLocal(name, sql = `-- ${name}\nSELECT 1;\n`) {
  const { primary, accepted } = computeMigrationChecksums(sql);
  return { name, checksum: primary, acceptedChecksums: accepted };
}

function makeAppliedRow(name, checksum, overrides = {}) {
  return {
    id: `id-${name}`,
    migration_name: name,
    checksum,
    started_at: new Date("2026-01-01T00:00:00.000Z"),
    finished_at: new Date("2026-01-01T00:00:01.000Z"),
    rolled_back_at: null,
    applied_steps_count: 1,
    ...overrides,
  };
}

test("computeMigrationChecksums accepts raw, LF, CRLF, and legacy unpadded hex variants", () => {
  const lfSql = "SET lock_timeout = '5s';\nSELECT 1;\n";
  const crlfSql = "SET lock_timeout = '5s';\r\nSELECT 1;\r\n";

  const fromLf = computeMigrationChecksums(lfSql);
  const fromCrlf = computeMigrationChecksums(crlfSql);

  const expectedLfDigest = createHash("sha256").update(Buffer.from(lfSql, "utf8")).digest();
  const expectedCrlfDigest = createHash("sha256").update(Buffer.from(crlfSql, "utf8")).digest();

  assert.equal(fromLf.primary, expectedLfDigest.toString("hex"));
  assert.equal(fromLf.primary.length, 64);
  assert.equal(fromCrlf.primary, expectedCrlfDigest.toString("hex"));

  // Cross-line-ending compatibility
  assert.ok(fromLf.accepted.has(fromCrlf.primary));
  assert.ok(fromCrlf.accepted.has(fromLf.primary));

  // Legacy unpadded hex compatibility (find/verify byte < 0x10 stripping)
  const sampleDigest = Buffer.from([
    0x00, 0x0a, 0x10, 0xff, 0x05, 0x00, 0x01, 0x02,
  ]);
  assert.equal(formatLegacyUnpaddedHex(sampleDigest), "0a10ff5012");
  assert.ok(fromLf.accepted.has(formatLegacyUnpaddedHex(expectedLfDigest)));
  assert.ok(fromLf.accepted.has(formatLegacyUnpaddedHex(expectedCrlfDigest)));

  // Mixed line endings follow Prisma's checksum.rs (`text.replace(/\n/g, "\r\n")`)
  // rather than normalizing lfText -> crlfText.
  const mixedSql = "SELECT 1;\r\nSELECT 2;\n";
  const fromMixed = computeMigrationChecksums(mixedSql);
  const prismaCrlfDigest = createHash("sha256")
    .update(Buffer.from("SELECT 1;\r\r\nSELECT 2;\r\n", "utf8"))
    .digest("hex");
  const cleanCrlfDigest = createHash("sha256")
    .update(Buffer.from("SELECT 1;\r\nSELECT 2;\r\n", "utf8"))
    .digest("hex");
  assert.ok(fromMixed.accepted.has(prismaCrlfDigest));
  assert.equal(fromMixed.accepted.has(cleanCrlfDigest), false);
});

test("readLocalMigrations sorts lexicographically (including 0_init and duplicate timestamps), ignores non-directories, and fails closed on missing migration.sql", (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "shbs-mig-state-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  writeFileSync(path.join(dir, "migration_lock.toml"), 'provider = "postgresql"\n');
  for (const name of [
    "20260909010000_student_request_lifecycle",
    "0_init",
    "20260909010000_coordinator_approvals",
  ]) {
    mkdirSync(path.join(dir, name), { recursive: true });
    writeFileSync(path.join(dir, name, "migration.sql"), `-- ${name}\n`);
  }

  const ok = readLocalMigrations(dir);
  assert.equal(ok.dirMissing, false);
  assert.deepEqual(ok.invalidDirs, []);
  assert.deepEqual(
    ok.migrations.map((m) => m.name),
    [
      "0_init",
      "20260909010000_coordinator_approvals",
      "20260909010000_student_request_lifecycle",
    ],
  );

  // Add an invalid subdirectory without migration.sql -> fail closed.
  mkdirSync(path.join(dir, "20260910000000_empty_dir"), { recursive: true });
  const bad = readLocalMigrations(dir);
  assert.deepEqual(bad.invalidDirs, ["20260910000000_empty_dir"]);

  const classified = classifyMigrationState({
    localMigrations: bad.migrations,
    invalidDirs: bad.invalidDirs,
    dirMissing: bad.dirMissing,
    hasMigrationsTable: true,
    userTableCount: 5,
    dbRows: [],
  });
  assert.equal(classified.status, "BLOCKED_INVALID_MIGRATION_DIR");
  assert.equal(classified.exitCode, EXIT_CODES.BLOCKED_INVALID_MIGRATION_DIR);
});

test("readLocalMigrations rejects symlinked migration directories and ignores PRISMA_MIGRATIONS_DIR", (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "shbs-mig-symlink-"));
  const targetDir = mkdtempSync(path.join(tmpdir(), "shbs-mig-target-"));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(targetDir, { recursive: true, force: true });
  });

  mkdirSync(path.join(dir, "0_init"), { recursive: true });
  writeFileSync(path.join(dir, "0_init", "migration.sql"), "SELECT 1;\n");
  writeFileSync(path.join(targetDir, "migration.sql"), "SELECT 2;\n");

  const linkPath = path.join(dir, "20260101_symlinked");
  let createdSymlink = false;
  try {
    symlinkSync(targetDir, linkPath, "dir");
    createdSymlink = true;
  } catch (err) {
    if (
      process.platform === "win32" &&
      err &&
      typeof err === "object" &&
      "code" in err &&
      err.code === "EPERM"
    ) {
      symlinkSync(targetDir, linkPath, "junction");
      createdSymlink = true;
    }
  }

  if (createdSymlink) {
    const res = readLocalMigrations(dir);
    assert.deepEqual(
      res.migrations.map((m) => m.name),
      ["0_init"],
    );
    assert.deepEqual(res.invalidDirs, ["20260101_symlinked"]);
    const classified = classifyMigrationState({
      localMigrations: res.migrations,
      invalidDirs: res.invalidDirs,
      dirMissing: res.dirMissing,
      hasMigrationsTable: true,
      userTableCount: 1,
      dbRows: [],
    });
    assert.equal(classified.status, "BLOCKED_INVALID_MIGRATION_DIR");
    assert.equal(classified.exitCode, 1);
  }

  // PRISMA_MIGRATIONS_DIR environment variable must be ignored.
  const prevEnv = process.env.PRISMA_MIGRATIONS_DIR;
  process.env.PRISMA_MIGRATIONS_DIR = dir;
  try {
    const defaultRead = readLocalMigrations();
    assert.equal(
      defaultRead.migrationsDir,
      path.resolve(process.cwd(), "prisma", "migrations"),
    );
  } finally {
    if (prevEnv === undefined) {
      delete process.env.PRISMA_MIGRATIONS_DIR;
    } else {
      process.env.PRISMA_MIGRATIONS_DIR = prevEnv;
    }
  }

  // CLI also ignores PRISMA_MIGRATIONS_DIR and uses cwd/prisma/migrations.
  const workDir = mkdtempSync(path.join(tmpdir(), "shbs-mig-cwd-"));
  t.after(() => rmSync(workDir, { recursive: true, force: true }));
  mkdirSync(path.join(workDir, "prisma", "migrations", "0_init"), {
    recursive: true,
  });
  writeFileSync(
    path.join(workDir, "prisma", "migrations", "0_init", "migration.sql"),
    "SELECT 1;\n",
  );

  const cliEnv = {
    ...process.env,
    PRISMA_MIGRATIONS_DIR: path.join(workDir, "does-not-exist"),
  };
  delete cliEnv.DATABASE_URL;

  const cliRes = spawnSync(process.execPath, [scriptPath], {
    cwd: workDir,
    encoding: "utf8",
    env: cliEnv,
  });
  assert.equal(cliRes.status, 1);
  const parsed = JSON.parse(cliRes.stdout);
  // If PRISMA_MIGRATIONS_DIR had been used, this would be BLOCKED_INVALID_MIGRATION_DIR.
  assert.equal(parsed.status, "BLOCKED_ERROR");
  assert.match(parsed.summary, /DATABASE_URL/);
});

test("fails closed with BLOCKED_INVALID_MIGRATION_DIR when local migrations directory has zero migrations", (t) => {
  // 1. Missing _prisma_migrations table + empty DB
  const missingTable = classifyMigrationState({
    localMigrations: [],
    hasMigrationsTable: false,
    userTableCount: 0,
    dbRows: [],
  });
  assert.equal(missingTable.status, "BLOCKED_INVALID_MIGRATION_DIR");
  assert.equal(missingTable.exitCode, 1);

  // 2. Empty _prisma_migrations table + empty DB
  const emptyTable = classifyMigrationState({
    localMigrations: [],
    hasMigrationsTable: true,
    userTableCount: 0,
    dbRows: [],
  });
  assert.equal(emptyTable.status, "BLOCKED_INVALID_MIGRATION_DIR");
  assert.equal(emptyTable.exitCode, 1);

  // 3. 183 applied migrations in DB
  const applied183 = Array.from({ length: 183 }, (_, idx) =>
    makeAppliedRow(`20260101${String(idx).padStart(6, "0")}_m`, "a".repeat(64)),
  );
  const withAppliedRows = classifyMigrationState({
    localMigrations: [],
    hasMigrationsTable: true,
    userTableCount: 50,
    dbRows: applied183,
  });
  assert.equal(withAppliedRows.status, "BLOCKED_INVALID_MIGRATION_DIR");
  assert.equal(withAppliedRows.exitCode, 1);

  // CLI fails closed before checking DATABASE_URL or connecting to PostgreSQL.
  const emptyDir = mkdtempSync(path.join(tmpdir(), "shbs-mig-empty-"));
  t.after(() => rmSync(emptyDir, { recursive: true, force: true }));
  writeFileSync(
    path.join(emptyDir, "migration_lock.toml"),
    'provider = "postgresql"\n',
  );
  const envWithoutDb = { ...process.env };
  delete envWithoutDb.DATABASE_URL;
  const cli = spawnSync(
    process.execPath,
    [scriptPath, "--migrations-dir", emptyDir],
    { encoding: "utf8", env: envWithoutDb },
  );
  assert.equal(cli.status, 1);
  const json = JSON.parse(cli.stdout);
  assert.equal(json.status, "BLOCKED_INVALID_MIGRATION_DIR");
});

test("classifies BOOTSTRAP vs BLOCKED_UNTRACKED_SCHEMA on missing or empty _prisma_migrations", () => {
  const locals = [makeLocal("0_init"), makeLocal("20260101_a")];

  const bootstrap = classifyMigrationState({
    localMigrations: locals,
    hasMigrationsTable: false,
    userTableCount: 0,
    dbRows: [],
  });
  assert.equal(bootstrap.status, "BOOTSTRAP");
  assert.equal(bootstrap.exitCode, 10);
  assert.deepEqual(bootstrap.pendingMigrations, ["0_init", "20260101_a"]);
  assert.match(bootstrap.stateHash, /^[0-9a-f]{64}$/);

  const untrackedMissingTable = classifyMigrationState({
    localMigrations: locals,
    hasMigrationsTable: false,
    userTableCount: 3,
    dbRows: [],
  });
  assert.equal(untrackedMissingTable.status, "BLOCKED_UNTRACKED_SCHEMA");
  assert.equal(untrackedMissingTable.exitCode, 1);

  const untrackedEmptyTable = classifyMigrationState({
    localMigrations: locals,
    hasMigrationsTable: true,
    userTableCount: 2,
    dbRows: [],
  });
  assert.equal(untrackedEmptyTable.status, "BLOCKED_UNTRACKED_SCHEMA");
  assert.equal(untrackedEmptyTable.exitCode, 1);

  // Empty _prisma_migrations with 0 user tables -> PENDING.
  const emptyCleanDb = classifyMigrationState({
    localMigrations: locals,
    hasMigrationsTable: true,
    userTableCount: 0,
    dbRows: [],
  });
  assert.equal(emptyCleanDb.status, "PENDING");
  assert.equal(emptyCleanDb.exitCode, 10);
  assert.deepEqual(emptyCleanDb.pendingMigrations, ["0_init", "20260101_a"]);
});

test("classifies UP_TO_DATE, PENDING, and accepts rolled-back -> reapplied rows and applied_steps_count = 0", () => {
  const m1 = makeLocal("0_init", "CREATE TABLE t (id INT);\n");
  const m2 = makeLocal("20260101_noop", "-- comment-only migration\n");
  const m3 = makeLocal("20260102_next", "ALTER TABLE t ADD COLUMN a TEXT;\n");

  // Rolled back attempt + later clean apply, plus a comment-only migration with applied_steps_count = 0
  const upToDate = classifyMigrationState({
    localMigrations: [m1, m2],
    hasMigrationsTable: true,
    userTableCount: 1,
    dbRows: [
      {
        id: "id-m1-failed-then-rolled-back",
        migration_name: m1.name,
        checksum: "old-checksum-ignored-on-rolled-back-row",
        started_at: new Date("2026-01-01T00:00:00Z"),
        finished_at: null,
        rolled_back_at: new Date("2026-01-01T00:00:05Z"),
        applied_steps_count: 0,
      },
      makeAppliedRow(m1.name, m1.checksum),
      makeAppliedRow(m2.name, m2.checksum, { applied_steps_count: 0 }),
    ],
  });
  assert.equal(upToDate.status, "UP_TO_DATE");
  assert.equal(upToDate.exitCode, 0);
  assert.equal(upToDate.appliedMigrationCount, 2);

  // Clean pending suffix
  const pending = classifyMigrationState({
    localMigrations: [m1, m2, m3],
    hasMigrationsTable: true,
    userTableCount: 1,
    dbRows: [
      makeAppliedRow(m1.name, m1.checksum),
      makeAppliedRow(m2.name, m2.checksum),
    ],
  });
  assert.equal(pending.status, "PENDING");
  assert.equal(pending.exitCode, 10);
  assert.deepEqual(pending.pendingMigrations, ["20260102_next"]);
});

test("classifies BLOCKED_FAILED even when pending migrations coexist (fixes Prisma Bug 2A)", () => {
  const m1 = makeLocal("0_init");
  const m2 = makeLocal("20260101_broken");
  const m3 = makeLocal("20260102_pending");

  const res = classifyMigrationState({
    localMigrations: [m1, m2, m3],
    hasMigrationsTable: true,
    userTableCount: 1,
    dbRows: [
      makeAppliedRow(m1.name, m1.checksum),
      {
        id: "id-broken",
        migration_name: m2.name,
        checksum: m2.checksum,
        started_at: new Date("2026-01-02T00:00:00Z"),
        finished_at: null,
        rolled_back_at: null,
        applied_steps_count: 0,
      },
    ],
  });
  assert.equal(res.status, "BLOCKED_FAILED");
  assert.equal(res.exitCode, 1);
  assert.equal(res.failedMigrations.length, 1);
  assert.equal(res.failedMigrations[0].migration_name, "20260101_broken");
});

test("classifies BLOCKED_ANOMALOUS on both-timestamps-set and duplicate successful rows", () => {
  const m1 = makeLocal("0_init");

  const bothTimestamps = classifyMigrationState({
    localMigrations: [m1],
    hasMigrationsTable: true,
    userTableCount: 1,
    dbRows: [
      makeAppliedRow(m1.name, m1.checksum, {
        rolled_back_at: new Date("2026-01-01T00:00:02Z"),
      }),
    ],
  });
  assert.equal(bothTimestamps.status, "BLOCKED_ANOMALOUS");
  assert.equal(bothTimestamps.exitCode, 1);
  assert.equal(bothTimestamps.anomalousMigrations[0].reason, "both_finished_and_rolled_back");

  const duplicateSuccess = classifyMigrationState({
    localMigrations: [m1],
    hasMigrationsTable: true,
    userTableCount: 1,
    dbRows: [
      makeAppliedRow(m1.name, m1.checksum, { id: "row-1" }),
      makeAppliedRow(m1.name, m1.checksum, { id: "row-2" }),
    ],
  });
  assert.equal(duplicateSuccess.status, "BLOCKED_ANOMALOUS");
  assert.equal(duplicateSuccess.exitCode, 1);
  assert.equal(
    duplicateSuccess.anomalousMigrations[0].reason,
    "duplicate_successful_migration",
  );
  assert.deepEqual(duplicateSuccess.anomalousMigrations[0].ids, ["row-1", "row-2"]);
});

test("classifies BLOCKED_CHECKSUM on checksum mismatch and uppercase/padded checksums while accepting lowercase CRLF and legacy unpadded hex (fixes Prisma Bug 2B)", () => {
  const lfSql = "SELECT 1;\nSELECT 2;\n";
  const crlfSql = "SELECT 1;\r\nSELECT 2;\r\n";
  const m1 = makeLocal("0_init", lfSql);

  const crlfDigest = createHash("sha256").update(Buffer.from(crlfSql, "utf8")).digest();
  const legacyUnpadded = formatLegacyUnpaddedHex(crlfDigest);

  // Lowercase CRLF legacy unpadded checksum passes
  const okLegacy = classifyMigrationState({
    localMigrations: [m1],
    hasMigrationsTable: true,
    userTableCount: 1,
    dbRows: [makeAppliedRow(m1.name, legacyUnpadded)],
  });
  assert.equal(okLegacy.status, "UP_TO_DATE");

  // Uppercase checksum fails closed (exact case comparison matching Prisma engine)
  const uppercaseRejected = classifyMigrationState({
    localMigrations: [m1],
    hasMigrationsTable: true,
    userTableCount: 1,
    dbRows: [makeAppliedRow(m1.name, m1.checksum.toUpperCase())],
  });
  assert.equal(uppercaseRejected.status, "BLOCKED_CHECKSUM");
  assert.equal(uppercaseRejected.exitCode, 1);

  const uppercaseLegacyRejected = classifyMigrationState({
    localMigrations: [m1],
    hasMigrationsTable: true,
    userTableCount: 1,
    dbRows: [makeAppliedRow(m1.name, legacyUnpadded.toUpperCase())],
  });
  assert.equal(uppercaseLegacyRejected.status, "BLOCKED_CHECKSUM");
  assert.equal(uppercaseLegacyRejected.exitCode, 1);

  // Whitespace-padded checksum fails closed
  const paddedRejected = classifyMigrationState({
    localMigrations: [m1],
    hasMigrationsTable: true,
    userTableCount: 1,
    dbRows: [makeAppliedRow(m1.name, ` ${m1.checksum} `)],
  });
  assert.equal(paddedRejected.status, "BLOCKED_CHECKSUM");
  assert.equal(paddedRejected.exitCode, 1);

  // Mutated checksum fails closed
  const mismatch = classifyMigrationState({
    localMigrations: [m1],
    hasMigrationsTable: true,
    userTableCount: 1,
    dbRows: [makeAppliedRow(m1.name, "0".repeat(64))],
  });
  assert.equal(mismatch.status, "BLOCKED_CHECKSUM");
  assert.equal(mismatch.exitCode, 1);
  assert.equal(mismatch.checksumMismatches.length, 1);
  assert.equal(mismatch.checksumMismatches[0].migration_name, "0_init");
});

test("classifies SCHEMA_AHEAD (exit 20) vs BLOCKED_DIVERGED (fixes Prisma Bug 2C)", () => {
  const m1 = makeLocal("0_init");
  const m2 = makeLocal("20260101_a");
  const m3 = makeLocal("20260102_b");
  const m4 = makeLocal("20260103_c");

  // Clean prefix in image, DB ahead by 20260102_b & 20260103_c -> SCHEMA_AHEAD (exit 20)
  const ahead = classifyMigrationState({
    localMigrations: [m1, m2],
    hasMigrationsTable: true,
    userTableCount: 5,
    dbRows: [
      makeAppliedRow(m1.name, m1.checksum),
      makeAppliedRow(m2.name, m2.checksum),
      makeAppliedRow(m3.name, m3.checksum),
      makeAppliedRow(m4.name, m4.checksum),
    ],
  });
  assert.equal(ahead.status, "SCHEMA_AHEAD");
  assert.equal(ahead.exitCode, 20);
  assert.deepEqual(ahead.extraDbMigrations, ["20260102_b", "20260103_c"]);
  assert.deepEqual(ahead.pendingMigrations, []);

  // DB has 20260101_a (DB-only) AND image has 20260102_b (image-only) -> BLOCKED_DIVERGED
  const divergedBoth = classifyMigrationState({
    localMigrations: [m1, m3],
    hasMigrationsTable: true,
    userTableCount: 5,
    dbRows: [
      makeAppliedRow(m1.name, m1.checksum),
      makeAppliedRow(m2.name, m2.checksum),
    ],
  });
  assert.equal(divergedBoth.status, "BLOCKED_DIVERGED");
  assert.equal(divergedBoth.exitCode, 1);
  assert.deepEqual(divergedBoth.extraDbMigrations, ["20260101_a"]);
  assert.deepEqual(divergedBoth.pendingMigrations, ["20260102_b"]);

  // DB has middle migration deleted from image (DB: m1, m2, m3; Image: m1, m3) -> NOT a clean prefix -> BLOCKED_DIVERGED
  const deletedMiddle = classifyMigrationState({
    localMigrations: [m1, m3],
    hasMigrationsTable: true,
    userTableCount: 5,
    dbRows: [
      makeAppliedRow(m1.name, m1.checksum),
      makeAppliedRow(m2.name, m2.checksum),
      makeAppliedRow(m3.name, m3.checksum),
    ],
  });
  assert.equal(deletedMiddle.status, "BLOCKED_DIVERGED");
  assert.equal(deletedMiddle.exitCode, 1);

  // Missing middle migration (Local: m1, m2, m3; DB applied: m1, m3 -> pending m2 < m3) -> BLOCKED_DIVERGED
  const missingMiddle = classifyMigrationState({
    localMigrations: [m1, m2, m3],
    hasMigrationsTable: true,
    userTableCount: 5,
    dbRows: [
      makeAppliedRow(m1.name, m1.checksum),
      makeAppliedRow(m3.name, m3.checksum),
    ],
  });
  assert.equal(missingMiddle.status, "BLOCKED_DIVERGED");
  assert.equal(missingMiddle.exitCode, 1);
  assert.deepEqual(missingMiddle.pendingMigrations, ["20260101_a"]);
  assert.deepEqual(missingMiddle.extraDbMigrations, []);
  assert.equal(missingMiddle.appliedMigrationCount, 2);

  // Missing prefix migration (Local: m1, m2, m3; DB applied: m2 -> pending m1 < m2) -> BLOCKED_DIVERGED
  const missingPrefix = classifyMigrationState({
    localMigrations: [m1, m2, m3],
    hasMigrationsTable: true,
    userTableCount: 5,
    dbRows: [makeAppliedRow(m2.name, m2.checksum)],
  });
  assert.equal(missingPrefix.status, "BLOCKED_DIVERGED");
  assert.equal(missingPrefix.exitCode, 1);
  assert.deepEqual(missingPrefix.pendingMigrations, ["0_init", "20260102_b"]);
});

test("validateDatabaseSchemaContract accepts PostgreSQL URLs with absent or public schema and rejects non-PostgreSQL protocols or invalid schemas", async () => {
  for (const goodUrl of [
    "postgres://u:p@db:5432/shbs",
    "postgres://u:p@db:5432/shbs?schema=public",
    "postgresql://u:p@db:5432/shbs",
    "postgresql://u:p@db:5432/shbs?schema=public",
    "postgresql://u:p@db:5432/shbs?schema=public&sslmode=disable",
  ]) {
    assert.doesNotThrow(
      () => validateDatabaseSchemaContract(goodUrl),
      `Expected valid PostgreSQL URL to pass: ${goodUrl}`,
    );
  }

  for (const badProtocolUrl of [
    "https://u:p@db:5432/shbs",
    "http://u:p@db:5432/shbs",
    "mysql://u:p@db:5432/shbs",
    "file:///tmp/shbs.db",
  ]) {
    assert.throws(
      () => validateDatabaseSchemaContract(badProtocolUrl),
      /protocol.*PostgreSQL/i,
      `Expected non-PostgreSQL protocol failure for ${badProtocolUrl}`,
    );
    await assert.rejects(
      () => queryDatabaseMigrationState(badProtocolUrl),
      /protocol.*PostgreSQL/i,
    );
  }

  for (const badUrl of [
    "postgresql://u:p@db:5432/shbs?schema=private",
    "postgresql://u:p@db:5432/shbs?schema=PUBLIC",
    "postgresql://u:p@db:5432/shbs?schema=",
    "postgresql://u:p@db:5432/shbs?schema=public&schema=private",
    "not-a-valid-url",
  ]) {
    assert.throws(
      () => validateDatabaseSchemaContract(badUrl),
      /schema|valid PostgreSQL/,
      `Expected schema validation failure for ${badUrl}`,
    );
    await assert.rejects(
      () => queryDatabaseMigrationState(badUrl),
      /schema|valid PostgreSQL/,
    );
  }

  // Reject ambiguous pg-only target-override query parameters that Prisma ignores
  // or interprets differently (preventing checker/Prisma target divergence).
  for (const ambiguousUrl of [
    "postgresql://u:p@db:5432/shbs?port=55432",
    "postgresql://u:p@db:5432/shbs?PORT=55432",
    "postgresql://u:p@db:5432/shbs?host=otherdb",
    "postgresql://u:p@db:5432/shbs?host=/var/run/postgresql",
    "postgresql://u:p@db:5432/shbs?hostaddr=127.0.0.1",
    "postgresql://u:p@db:5432/shbs?dbname=other",
    "postgresql://u:p@db:5432/shbs?database=other",
    "postgresql://u:p@db:5432/shbs?user=other",
    "postgresql://u:p@db:5432/shbs?password=other",
    "postgresql://u:p@db:5432/shbs?options=-c%20search_path%3Dprivate",
    "postgresql://u:p@db:5432/shbs?service=prod",
    "postgresql://u:p@db:5432/shbs/extra",
    "postgresql://u:p@db:5432/bad%ZZname",
  ]) {
    assert.throws(
      () => validateDatabaseSchemaContract(ambiguousUrl),
      /ambiguous|database path|percent-encoding/i,
      `Expected ambiguous URL rejection for ${ambiguousUrl}`,
    );
    await assert.rejects(
      () => queryDatabaseMigrationState(ambiguousUrl),
      /ambiguous|database path|percent-encoding/i,
    );
  }

  // Percent-encoded database names normalize consistently with Prisma (`decodeURIComponent`).
  assert.deepEqual(
    validateDatabaseSchemaContract("postgresql://u:p@db:5432/tutoring%2Bprod"),
    { database: "tutoring+prod" },
  );
  assert.deepEqual(
    validateDatabaseSchemaContract("postgresql:///shbs?host=/var/run/postgresql"),
    { database: "shbs" },
  );
});

test("computeMigrationStateHash is deterministic regardless of row order and changes when DB state mutates", () => {
  const rowA = makeAppliedRow("0_init", "a".repeat(64));
  const rowB = makeAppliedRow("20260101_a", "b".repeat(64));

  const hash1 = computeMigrationStateHash({
    hasMigrationsTable: true,
    userTableCount: 3,
    dbRows: [rowA, rowB],
  });
  const hash2 = computeMigrationStateHash({
    hasMigrationsTable: true,
    userTableCount: 3,
    dbRows: [rowB, rowA],
  });
  const hashMutated = computeMigrationStateHash({
    hasMigrationsTable: true,
    userTableCount: 3,
    dbRows: [rowA, { ...rowB, checksum: "c".repeat(64) }],
  });

  assert.equal(hash1, hash2);
  assert.notEqual(hash1, hashMutated);
});

test("CLI runs both directly and via stdin (node --input-type=module -) emitting JSON to stdout and diagnostics to stderr", (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "shbs-mig-cli-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  mkdirSync(path.join(dir, "0_init"), { recursive: true });
  writeFileSync(path.join(dir, "0_init", "migration.sql"), "SELECT 1;\n");

  const envWithoutDb = { ...process.env };
  delete envWithoutDb.DATABASE_URL;

  const direct = spawnSync(
    process.execPath,
    [scriptPath, "--migrations-dir", dir],
    { encoding: "utf8", env: envWithoutDb },
  );
  assert.equal(direct.status, 1);
  const directJson = JSON.parse(direct.stdout);
  assert.equal(directJson.status, "BLOCKED_ERROR");
  assert.match(direct.stderr, /BLOCKED_ERROR/);

  // Piped via stdin (simulating container execution without copying script into image)
  const scriptSource = readFileSync(scriptPath, "utf8");
  const viaStdin = spawnSync(
    process.execPath,
    ["--input-type=module", "-", "--migrations-dir", dir],
    { input: scriptSource, encoding: "utf8", env: envWithoutDb },
  );
  assert.equal(viaStdin.status, 1, viaStdin.stderr);
  const stdinJson = JSON.parse(viaStdin.stdout);
  assert.equal(stdinJson.status, "BLOCKED_ERROR");
  assert.match(viaStdin.stderr, /BLOCKED_ERROR/);

  // Imported dynamically from `node -e` (where process.argv[1] is undefined) must NOT auto-run main()
  const importedViaEval = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import { EXIT_CODES } from ${JSON.stringify(new URL("./check-migration-state.mjs", import.meta.url).href)}; console.log(EXIT_CODES.SCHEMA_AHEAD);`,
    ],
    { encoding: "utf8", env: envWithoutDb },
  );
  assert.equal(importedViaEval.status, 0, importedViaEval.stderr);
  assert.equal(importedViaEval.stdout.trim(), "20");
});

test("CLI handles unreadable/broken filesystem paths and schema-contract failures with structured JSON and exit 1", (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "shbs-mig-fs-err-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // 1. Missing directory
  const missingCli = spawnSync(
    process.execPath,
    [scriptPath, "--migrations-dir", path.join(dir, "missing")],
    { encoding: "utf8" },
  );
  assert.equal(missingCli.status, 1);
  assert.equal(
    JSON.parse(missingCli.stdout).status,
    "BLOCKED_INVALID_MIGRATION_DIR",
  );

  // 2. Regular file passed as --migrations-dir
  const filePath = path.join(dir, "not-a-dir");
  writeFileSync(filePath, "hi\n");
  const fileCli = spawnSync(
    process.execPath,
    [scriptPath, "--migrations-dir", filePath],
    { encoding: "utf8" },
  );
  assert.equal(fileCli.status, 1);
  assert.equal(
    JSON.parse(fileCli.stdout).status,
    "BLOCKED_INVALID_MIGRATION_DIR",
  );

  // 3. migration.sql is a directory (non-file / unreadable SQL)
  const brokenSqlDir = path.join(dir, "broken-sql");
  mkdirSync(path.join(brokenSqlDir, "0_init", "migration.sql"), {
    recursive: true,
  });
  const brokenSqlCli = spawnSync(
    process.execPath,
    [scriptPath, "--migrations-dir", brokenSqlDir],
    { encoding: "utf8" },
  );
  assert.equal(brokenSqlCli.status, 1);
  const brokenSqlJson = JSON.parse(brokenSqlCli.stdout);
  assert.equal(brokenSqlJson.status, "BLOCKED_INVALID_MIGRATION_DIR");
  assert.deepEqual(brokenSqlJson.invalidDirs, ["0_init"]);

  // 4. Schema contract failure hits top-level structured catch handler and redacts credentials
  const validDir = path.join(dir, "valid");
  mkdirSync(path.join(validDir, "0_init"), { recursive: true });
  writeFileSync(path.join(validDir, "0_init", "migration.sql"), "SELECT 1;\n");
  const schemaCli = spawnSync(
    process.execPath,
    [scriptPath, "--migrations-dir", validDir],
    {
      encoding: "utf8",
      env: {
        ...process.env,
        DATABASE_URL: "postgresql://user:supersecret@db:5432/shbs?schema=private",
      },
    },
  );
  assert.equal(schemaCli.status, 1);
  const schemaJson = JSON.parse(schemaCli.stdout);
  assert.equal(schemaJson.status, "BLOCKED_ERROR");
  assert.match(schemaJson.summary, /Migration inspection failed:/);
  assert.equal(schemaCli.stdout.includes("supersecret"), false);
  assert.equal(schemaCli.stderr.includes("supersecret"), false);

  // 5. Unreadable migrations directory (POSIX non-root) and unreadable migration.sql
  if (process.platform !== "win32" && process.getuid?.() !== 0) {
    const lockedDir = path.join(dir, "locked-dir");
    mkdirSync(lockedDir, { recursive: true });
    chmodSync(lockedDir, 0o000);
    try {
      const lockedCli = spawnSync(
        process.execPath,
        [scriptPath, "--migrations-dir", lockedDir],
        { encoding: "utf8" },
      );
      assert.equal(lockedCli.status, 1);
      const lockedJson = JSON.parse(lockedCli.stdout);
      assert.equal(lockedJson.status, "BLOCKED_ERROR");
      assert.match(lockedJson.summary, /Migration inspection failed:/);
    } finally {
      chmodSync(lockedDir, 0o755);
    }

    const lockedSqlRoot = path.join(dir, "locked-sql");
    mkdirSync(path.join(lockedSqlRoot, "0_init"), { recursive: true });
    const lockedSql = path.join(lockedSqlRoot, "0_init", "migration.sql");
    writeFileSync(lockedSql, "SELECT 1;\n");
    chmodSync(lockedSql, 0o000);
    try {
      const lockedSqlRes = readLocalMigrations(lockedSqlRoot);
      assert.deepEqual(lockedSqlRes.invalidDirs, ["0_init"]);
    } finally {
      chmodSync(lockedSql, 0o644);
    }
  }
});

test("queryDatabaseMigrationState handles async pg.Client error events without unhandled EventEmitter crash", async () => {
  // Case 1: Async error emitted right after connect() resolves (before queries) + end() rejects.
  let endCalls = 0;
  await assert.rejects(
    () =>
      queryDatabaseMigrationState("postgresql://u:p@db:5432/shbs", {
        createClient() {
          const client = new EventEmitter();
          client.connect = async () => {
            client.emit("error", new Error("connection reset by peer"));
          };
          client.query = async () => {
            throw new Error("should not query after async connection error");
          };
          client.end = async () => {
            endCalls += 1;
            throw new Error("secondary end failure");
          };
          return client;
        },
      }),
    /connection reset by peer/,
  );
  assert.equal(endCalls, 1);

  // Case 2: Async error emitted while a query is pending and never settles + end() rejects.
  let endCallsPending = 0;
  await assert.rejects(
    () =>
      queryDatabaseMigrationState("postgresql://u:p@db:5432/shbs", {
        createClient() {
          const client = new EventEmitter();
          client.connect = async () => {};
          client.query = () =>
            new Promise(() => {
              setTimeout(() => {
                client.emit("error", new Error("unexpected socket reset"));
              }, 10);
            });
          client.end = async () => {
            endCallsPending += 1;
            throw new Error("secondary end failure");
          };
          return client;
        },
      }),
    /unexpected socket reset/,
  );
  assert.equal(endCallsPending, 1);
});

test("CLI emits structured BLOCKED_ERROR JSON when PostgreSQL drops the connection after connect()", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "shbs-mig-conn-reset-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  mkdirSync(path.join(dir, "0_init"), { recursive: true });
  writeFileSync(path.join(dir, "0_init", "migration.sql"), "SELECT 1;\n");

  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});

    let stage = 0;
    socket.on("data", () => {
      stage += 1;
      if (stage === 1) {
        // Complete PostgreSQL v3 startup handshake so client.connect() succeeds:
        // AuthenticationOk + ReadyForQuery('I').
        const authOk = Buffer.from([0x52, 0, 0, 0, 8, 0, 0, 0, 0]);
        const readyForQuery = Buffer.from([0x5a, 0, 0, 0, 5, 0x49]);
        socket.write(Buffer.concat([authOk, readyForQuery]));
        return;
      }

      if (stage === 2) {
        // On first query after connect(), send FATAL ErrorResponse ('E') and RST
        // the TCP socket so pg.Client emits an async 'error' event (ECONNRESET).
        const errorPayload = Buffer.from(
          "SFATAL\0C57P01\0Mterminating connection due to administrator command\0\0",
          "utf8",
        );
        const errorMsg = Buffer.alloc(5 + errorPayload.length);
        errorMsg[0] = 0x45; // 'E'
        errorMsg.writeInt32BE(4 + errorPayload.length, 1);
        errorPayload.copy(errorMsg, 5);

        socket.write(errorMsg, () => {
          if (typeof socket.resetAndDestroy === "function") {
            socket.resetAndDestroy();
          } else {
            socket.destroy();
          }
        });
      }
    });
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  t.after(async () => {
    for (const socket of sockets) {
      socket.destroy();
    }
    await new Promise((resolve) => server.close(() => resolve()));
  });

  const address = server.address();
  assert.ok(address && typeof address === "object");

  const { code, signal, stdout, stderr } = await new Promise(
    (resolve, reject) => {
      const child = spawn(
        process.execPath,
        [scriptPath, "--migrations-dir", dir],
        {
          stdio: ["ignore", "pipe", "pipe"],
          env: {
            ...process.env,
            DATABASE_URL: `postgresql://user:supersecret@127.0.0.1:${address.port}/shbs?sslmode=disable`,
          },
        },
      );
      let out = "";
      let errOut = "";
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (chunk) => {
        out += chunk;
      });
      child.stderr.on("data", (chunk) => {
        errOut += chunk;
      });
      child.on("error", reject);
      child.on("close", (c, sig) => {
        resolve({ code: c, signal: sig, stdout: out, stderr: errOut });
      });
    },
  );

  assert.equal(signal, null);
  assert.equal(code, 1);
  assert.equal(stderr.includes("Unhandled 'error'"), false, stderr);
  assert.equal(stdout.includes("supersecret"), false);
  assert.equal(stderr.includes("supersecret"), false);

  const parsed = JSON.parse(stdout);
  assert.equal(parsed.status, "BLOCKED_ERROR");
  assert.equal(parsed.exitCode, 1);
  assert.equal(parsed.stateHash, null);
  assert.match(parsed.summary, /Migration inspection failed:/);
});

test("CLI flushes large (>10 KB) JSON stdout cleanly without truncation under a delayed pipe reader", async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "shbs-mig-large-json-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // Generate >100 KB of JSON output (exceeding standard 64 KB pipe buffers)
  // so the child experiences real stdout backpressure before the reader starts.
  const count = 800;
  for (let i = 0; i < count; i += 1) {
    const name = `20260101${String(i).padStart(6, "0")}_missing_sql_padding_${"x".repeat(48)}`;
    mkdirSync(path.join(dir, name), { recursive: true });
  }

  const { code, stdout } = await new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [scriptPath, "--migrations-dir", dir],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    child.stdout.pause();
    child.stdout.setEncoding("utf8");
    child.stderr.resume();

    let out = "";
    let exitCode = null;
    let stdoutEnded = false;
    let settled = false;
    let resumeTimer;

    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(resumeTimer);
      if (err) {
        reject(err);
      } else {
        resolve(value);
      }
    };

    const maybeResolve = () => {
      if (exitCode !== null && stdoutEnded) {
        finish(null, { code: exitCode, stdout: out });
      }
    };

    child.on("error", (err) => finish(err));
    child.stdout.on("error", (err) => finish(err));
    child.stdout.on("data", (chunk) => {
      out += chunk;
    });
    child.stdout.on("end", () => {
      stdoutEnded = true;
      maybeResolve();
    });

    child.on("exit", (c, sig) => {
      if (sig) {
        finish(new Error(`Child terminated unexpectedly by signal ${sig}`));
        return;
      }
      exitCode = c;
      maybeResolve();
    });

    resumeTimer = setTimeout(() => {
      child.stdout.resume();
    }, 100);
  });

  assert.equal(code, 1);
  assert.ok(
    stdout.length > 100_000,
    `Expected >100 KB JSON stdout, got ${stdout.length} bytes`,
  );
  const parsed = JSON.parse(stdout);
  assert.equal(parsed.status, "BLOCKED_INVALID_MIGRATION_DIR");
  assert.equal(parsed.invalidDirs.length, count);
});

test("queryDatabaseMigrationState sends Prisma-decoded database name and bounds hanging disconnect cleanup on startup FATAL", async (t) => {
  const sockets = new Set();
  let startupPacket = Buffer.alloc(0);

  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => {});

    socket.once("data", (chunk) => {
      startupPacket = Buffer.concat([startupPacket, chunk]);
      // Reply with a PostgreSQL startup FATAL error and intentionally withhold
      // socket FIN so an unbounded `client.end()` would hang indefinitely.
      const errorPayload = Buffer.from(
        "SFATAL\0C28P01\0Mpassword authentication failed\0\0",
        "utf8",
      );
      const errorMsg = Buffer.alloc(5 + errorPayload.length);
      errorMsg[0] = 0x45; // 'E'
      errorMsg.writeInt32BE(4 + errorPayload.length, 1);
      errorPayload.copy(errorMsg, 5);
      socket.write(errorMsg);
    });
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  t.after(async () => {
    for (const socket of sockets) {
      socket.destroy();
    }
    await new Promise((resolve) => server.close(() => resolve()));
  });

  const address = server.address();
  assert.ok(address && typeof address === "object");

  const startMs = Date.now();
  await assert.rejects(
    () =>
      queryDatabaseMigrationState(
        `postgresql://user:pass@127.0.0.1:${address.port}/tutoring%2Bprod?sslmode=disable`,
        { disconnectTimeoutMs: 150 },
      ),
    /password authentication failed/,
  );
  const elapsedMs = Date.now() - startMs;
  assert.ok(
    elapsedMs < 3_000,
    `Expected bounded disconnect cleanup (<3000 ms), took ${elapsedMs} ms`,
  );

  // Verify the wire-level StartupMessage requested `tutoring+prod` (matching Prisma),
  // never the raw `tutoring%2Bprod` string.
  const startupText = startupPacket.toString("utf8");
  assert.ok(
    startupText.includes("database\0tutoring+prod\0"),
    `Expected StartupMessage to include decoded database name, got: ${JSON.stringify(startupText)}`,
  );
  assert.equal(startupText.includes("tutoring%2Bprod"), false);
});
