import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { lintMigrationSql } from "./check-migrations.mjs";

const scriptPath = path.resolve(import.meta.dirname, "check-migrations.mjs");

test("passes safe multi-statement DDL with lock_timeout and NOT VALID constraint, and passes standalone single-statement CREATE INDEX CONCURRENTLY", () => {
  const ddlSql = `
SET lock_timeout = '5s';

ALTER TABLE "TutoringSession" ADD COLUMN "notes" TEXT;
ALTER TABLE "TutoringSession"
  ADD CONSTRAINT "TutoringSession_roomId_fkey"
  FOREIGN KEY ("roomId") REFERENCES "Room"("id") NOT VALID;
`;
  assert.deepEqual(lintMigrationSql(ddlSql, "safe-ddl.sql"), []);

  const standaloneConcurrentIdx = `
CREATE INDEX CONCURRENTLY "TutoringSession_notes_idx" ON "TutoringSession"("notes");
`;
  assert.deepEqual(lintMigrationSql(standaloneConcurrentIdx, "safe-idx.sql"), []);
});

test("flags CONCURRENT_INDEX_IN_MULTI_STATEMENT when CREATE INDEX CONCURRENTLY shares a migration file with other statements", () => {
  const mixed = `
SET lock_timeout = '5s';
CREATE INDEX CONCURRENTLY "TutoringSession_notes_idx" ON "TutoringSession"("notes");
`;
  assert.deepEqual(
    lintMigrationSql(mixed, "mixed-concurrent.sql").map((v) => v.rule),
    ["CONCURRENT_INDEX_IN_MULTI_STATEMENT"],
  );

  const mixedWithAlter = `
SET lock_timeout = '5s';
ALTER TABLE "TutoringSession" ADD COLUMN "notes" TEXT;
CREATE UNIQUE INDEX CONCURRENTLY "TutoringSession_notes_key" ON "TutoringSession"("notes");
`;
  assert.deepEqual(
    lintMigrationSql(mixedWithAlter, "mixed-alter.sql").map((v) => v.rule),
    ["CONCURRENT_INDEX_IN_MULTI_STATEMENT"],
  );

  const allowed = `
SET lock_timeout = '5s';
-- shbs-migration-allow: executed outside Prisma transaction wrapper
CREATE INDEX CONCURRENTLY "TutoringSession_notes_idx" ON "TutoringSession"("notes");
`;
  assert.deepEqual(lintMigrationSql(allowed, "allowed-concurrent.sql"), []);
});

test("flags MISSING_LOCK_TIMEOUT on ALTER TABLE, TRIGGER, DROP INDEX, and DROP TABLE", () => {
  for (const stmt of [
    `ALTER TABLE "User" ADD COLUMN "bio" TEXT;`,
    `DROP TRIGGER "audit_trg" ON "User";`,
    `CREATE TRIGGER "audit_trg" AFTER INSERT ON "User" FOR EACH ROW EXECUTE FUNCTION audit();`,
    `DROP INDEX "User_email_idx";`,
    `DROP TABLE "LegacyTable";`,
  ]) {
    const violations = lintMigrationSql(stmt, "no-timeout.sql");
    assert.ok(
      violations.some((v) => v.rule === "MISSING_LOCK_TIMEOUT"),
      `Expected MISSING_LOCK_TIMEOUT for: ${stmt}`,
    );
  }

  const withLocal = `SET LOCAL lock_timeout = '5s';\nALTER TABLE "User" ADD COLUMN "bio" TEXT;\n`;
  assert.deepEqual(lintMigrationSql(withLocal, "local-timeout.sql"), []);
});

test("flags NON_CONCURRENT_INDEX on existing tables (noting standalone single-statement requirement) but allows indexes on newly created tables", () => {
  const bad = `
SET lock_timeout = '5s';
CREATE INDEX "User_email_idx" ON "User"("email");
CREATE UNIQUE INDEX "User_username_key" ON "public"."User"("username");
`;
  const badViolations = lintMigrationSql(bad, "idx.sql");
  assert.deepEqual(
    badViolations.map((v) => v.rule),
    ["NON_CONCURRENT_INDEX", "NON_CONCURRENT_INDEX"],
  );
  assert.match(badViolations[0].message, /standalone single-statement migration file/);

  const newTable = `
CREATE TABLE "BrandNewTable" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "code" TEXT NOT NULL
);
CREATE UNIQUE INDEX "BrandNewTable_code_key" ON "BrandNewTable"("code");
`;
  assert.deepEqual(lintMigrationSql(newTable, "new-table.sql"), []);
});

test("flags UNVALIDATED_CONSTRAINT on existing tables but allows NOT VALID and newly created tables", () => {
  const bad = `
SET lock_timeout = '5s';
ALTER TABLE "Session" ADD CONSTRAINT "Session_tutor_fkey" FOREIGN KEY ("tutorId") REFERENCES "User"("id");
ALTER TABLE "Session" ADD CONSTRAINT "Session_hours_chk" CHECK ("hours" > 0);
`;
  const badViolations = lintMigrationSql(bad, "constraints.sql");
  assert.deepEqual(
    badViolations.map((v) => v.rule),
    ["UNVALIDATED_CONSTRAINT", "UNVALIDATED_CONSTRAINT"],
  );

  const okNewTable = `
SET lock_timeout = '5s';
CREATE TABLE "NewLedger" (
  "id" TEXT NOT NULL PRIMARY KEY,
  "amount" INTEGER NOT NULL
);
ALTER TABLE "NewLedger" ADD CONSTRAINT "NewLedger_amount_chk" CHECK ("amount" >= 0);
`;
  assert.deepEqual(lintMigrationSql(okNewTable, "new-table-constraint.sql"), []);
});

test("flags DESTRUCTIVE_DDL on existing tables but allows dropping/altering staging tables created in the same file", () => {
  const bad = `
SET lock_timeout = '5s';
ALTER TABLE "User" DROP COLUMN "legacyCode";
ALTER TABLE "User" RENAME COLUMN "oldName" TO "newName";
ALTER TABLE "User" ALTER COLUMN "grade" TYPE TEXT;
DROP TABLE "ObsoleteCache";
`;
  const badViolations = lintMigrationSql(bad, "destructive.sql");
  assert.deepEqual(
    badViolations.map((v) => v.rule),
    ["DESTRUCTIVE_DDL", "DESTRUCTIVE_DDL", "DESTRUCTIVE_DDL", "DESTRUCTIVE_DDL"],
  );

  const staging = `
SET lock_timeout = '5s';
CREATE TEMP TABLE "_backfill_stage" ("id" TEXT);
ALTER TABLE "_backfill_stage" DROP COLUMN "id";
DROP TABLE "_backfill_stage";
`;
  assert.deepEqual(lintMigrationSql(staging, "staging.sql"), []);
});

test("supports line-above and file-top -- shbs-migration-allow escape hatches and ignores empty reasons", () => {
  const fileTopAllowed = `
-- shbs-migration-allow: approved maintenance window for legacy drop
DROP TABLE "OldArchive";
`;
  assert.deepEqual(lintMigrationSql(fileTopAllowed, "allowed-top.sql"), []);

  const lineAboveAllowed = `
SET lock_timeout = '5s';
-- shbs-migration-allow: column already unused for 2 releases
ALTER TABLE "User" DROP COLUMN "deprecatedField";
`;
  assert.deepEqual(lintMigrationSql(lineAboveAllowed, "allowed-line.sql"), []);

  const emptyReason = `
SET lock_timeout = '5s';
-- shbs-migration-allow:
ALTER TABLE "User" DROP COLUMN "deprecatedField";
`;
  assert.deepEqual(
    lintMigrationSql(emptyReason, "empty-reason.sql").map((v) => v.rule),
    ["DESTRUCTIVE_DDL"],
  );

  const scopedAllow = `
SET lock_timeout = '5s';
-- shbs-migration-allow[NON_CONCURRENT_INDEX]: tiny lookup table
CREATE INDEX "Lookup_code_idx" ON "Lookup"("code");
ALTER TABLE "Lookup" DROP COLUMN "legacy";
`;
  assert.deepEqual(
    lintMigrationSql(scopedAllow, "scoped.sql").map((v) => v.rule),
    ["DESTRUCTIVE_DDL"],
  );
});

test("ignores DDL-like text inside comments and single/dollar-quoted string literals", () => {
  const sql = `
-- ALTER TABLE "User" DROP COLUMN "fake";
/* DROP TABLE "FakeBlock"; */
SELECT 'DROP TABLE "FakeString"; ALTER TABLE "Fake" DROP COLUMN "x";';
CREATE OR REPLACE FUNCTION noop() RETURNS void AS $$
BEGIN
  -- Not a table drop: DROP TABLE "InsideDollar";
  PERFORM 'ALTER TABLE "Inside" DROP COLUMN "x"';
END;
$$ LANGUAGE plpgsql;
`;
  assert.deepEqual(lintMigrationSql(sql, "literals.sql"), []);
});

test("CLI --files checks files directly and empty --base-ref exits 0", (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "shbs-migrations-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const emptyBase = spawnSync(process.execPath, [scriptPath, "--base-ref", ""], {
    encoding: "utf8",
  });
  assert.equal(emptyBase.status, 0, emptyBase.stderr);

  const safeFile = path.join(dir, "safe.sql");
  writeFileSync(safeFile, `SET lock_timeout = '5s';\nALTER TABLE "User" ADD COLUMN "x" TEXT;\n`);
  const safeRes = spawnSync(process.execPath, [scriptPath, "--files", safeFile], {
    encoding: "utf8",
  });
  assert.equal(safeRes.status, 0, safeRes.stderr);

  const unsafeFile = path.join(dir, "unsafe.sql");
  writeFileSync(unsafeFile, `ALTER TABLE "User" DROP COLUMN "x";\n`);
  const unsafeRes = spawnSync(process.execPath, [scriptPath, "--files", unsafeFile], {
    encoding: "utf8",
  });
  assert.equal(unsafeRes.status, 1);
  assert.match(unsafeRes.stderr, /MISSING_LOCK_TIMEOUT/);
  assert.match(unsafeRes.stderr, /DESTRUCTIVE_DDL/);
});
