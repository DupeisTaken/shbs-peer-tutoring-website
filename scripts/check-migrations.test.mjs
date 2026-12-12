import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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

test("supports line-above -- shbs-migration-allow (single statement only) and file-top -- shbs-migration-allow-file, and ignores empty reasons", () => {
  const firstStmtAllowed = `
-- shbs-migration-allow: approved maintenance window for legacy drop
DROP TABLE "OldArchive";
`;
  assert.deepEqual(lintMigrationSql(firstStmtAllowed, "allowed-first.sql"), []);

  // A statement-scoped allow comment before statement 1 MUST NOT suppress later statements.
  const firstStmtOnly = `
-- shbs-migration-allow: approved for first statement only
DROP TABLE "OldArchive";
ALTER TABLE "User" DROP COLUMN "unapprovedDrop";
`;
  assert.deepEqual(
    lintMigrationSql(firstStmtOnly, "first-only.sql").map((v) => ({
      rule: v.rule,
      line: v.line,
    })),
    [
      { rule: "MISSING_LOCK_TIMEOUT", line: 4 },
      { rule: "DESTRUCTIVE_DDL", line: 4 },
    ],
  );

  // Explicit file-top directive suppresses all statements in the file.
  const fileWideAllowed = `
-- shbs-migration-allow-file: approved maintenance window for full rewrite
DROP TABLE "OldArchive";
ALTER TABLE "User" DROP COLUMN "legacyField";
`;
  assert.deepEqual(lintMigrationSql(fileWideAllowed, "allowed-file.sql"), []);

  // Scoped file-top directive only suppresses the named rule(s).
  const fileScoped = `
-- shbs-migration-allow-file[MISSING_LOCK_TIMEOUT]: offline maintenance run
ALTER TABLE "User" ADD COLUMN "safeCol" TEXT;
ALTER TABLE "User" DROP COLUMN "legacyField";
`;
  assert.deepEqual(
    lintMigrationSql(fileScoped, "allowed-file-scoped.sql").map((v) => v.rule),
    ["DESTRUCTIVE_DDL"],
  );

  // File-wide directives placed after the first SQL token are ignored.
  const midFileAllowFile = `
SET lock_timeout = '5s';
-- shbs-migration-allow-file: misplaced file directive
ALTER TABLE "User" DROP COLUMN "legacyField";
`;
  assert.deepEqual(
    lintMigrationSql(midFileAllowFile, "mid-file-allow.sql").map((v) => v.rule),
    ["DESTRUCTIVE_DDL"],
  );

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

test("handles PostgreSQL E'...' / e'...' escape strings without lexer bypass or identifier misparsing", () => {
  // Escape-string bypass attempt: E'\'' closes at the second quote, exposing DROP TABLE.
  const escapedQuoteBypass = `
SELECT E'\\''; DROP TABLE "Users"; SELECT '';
`;
  assert.deepEqual(
    lintMigrationSql(escapedQuoteBypass, "escape-bypass-1.sql").map((v) => v.rule),
    ["MISSING_LOCK_TIMEOUT", "DESTRUCTIVE_DDL"],
  );

  // Lowercase e'...' with escaped backslash before closing quote.
  const escapedBackslashBypass = `
SELECT e'\\\\'; DROP TABLE "Users";
`;
  assert.deepEqual(
    lintMigrationSql(escapedBackslashBypass, "escape-bypass-2.sql").map((v) => v.rule),
    ["MISSING_LOCK_TIMEOUT", "DESTRUCTIVE_DDL"],
  );

  // Escaped backslash + escaped quote before closing quote.
  const mixedEscapeBypass = `
SELECT E'\\\\\\''; DROP TABLE "Users"; SELECT '';
`;
  assert.deepEqual(
    lintMigrationSql(mixedEscapeBypass, "escape-bypass-3.sql").map((v) => v.rule),
    ["MISSING_LOCK_TIMEOUT", "DESTRUCTIVE_DDL"],
  );

  // Benign DDL-like text inside E'...' using \' and '' escapes must NOT false-positive.
  const benignEscapeStrings = `
SELECT E'it\\'s not a DROP TABLE "Fake";';
SELECT e'doubled '' quote; ALTER TABLE "Fake" DROP COLUMN "x";';
SELECT(E'multiline \\'
DROP TABLE "Fake";');
`;
  assert.deepEqual(lintMigrationSql(benignEscapeStrings, "escape-benign.sql"), []);

  // Standard single-quoted string treats backslash as literal, so 'a\' closes at the quote.
  const standardStringBackslash = `
SELECT 'a\\'; DROP TABLE "Users";
`;
  assert.deepEqual(
    lintMigrationSql(standardStringBackslash, "std-backslash.sql").map((v) => v.rule),
    ["MISSING_LOCK_TIMEOUT", "DESTRUCTIVE_DDL"],
  );

  // Identifier/keyword ending in 'e' directly before '...' must NOT be lexed as E'...'.
  const keywordEndingInE = `
SELECT 1 FROM "T" WHERE'a\\'; DROP TABLE "Users";
`;
  assert.deepEqual(
    lintMigrationSql(keywordEndingInE, "where-quote.sql").map((v) => v.rule),
    ["MISSING_LOCK_TIMEOUT", "DESTRUCTIVE_DDL"],
  );

  // Unquoted identifiers containing $$ or $tag$ must NOT open a dollar-quoted string.
  for (const identDollarSql of [
    `SELECT a$$b FROM t;\nDROP TABLE "Users";`,
    `SELECT foo$bar$baz FROM t;\nDROP TABLE "Users";`,
  ]) {
    assert.deepEqual(
      lintMigrationSql(identDollarSql, "ident-dollar.sql").map((v) => v.rule),
      ["MISSING_LOCK_TIMEOUT", "DESTRUCTIVE_DDL"],
      identDollarSql,
    );
  }
});

test("flags inline ADD [COLUMN] REFERENCES/CHECK constraints, omitted-COLUMN DROP, quoted \"\" table names, and ALTER TABLE RENAME TO", () => {
  const inlineConstraints = `
SET lock_timeout = '5s';
ALTER TABLE "Session" ADD COLUMN "roomId" TEXT REFERENCES "Room"("id");
ALTER TABLE "Session" ADD "tutorId" TEXT REFERENCES "User"("id") ON DELETE CASCADE;
ALTER TABLE "Session" ADD COLUMN IF NOT EXISTS "hours" INTEGER CHECK ("hours" > 0);
ALTER TABLE "Session" ADD "score" INTEGER DEFAULT 1 CONSTRAINT "chk_score" CHECK ("score" >= 0);
ALTER TABLE "Session"
  ADD COLUMN "safe" TEXT,
  ADD COLUMN "ref2" TEXT REFERENCES "Room"("id"),
  ADD COLUMN "not valid" INTEGER CHECK ("not valid" > 0);
`;
  assert.deepEqual(
    lintMigrationSql(inlineConstraints, "inline-constraints.sql").map((v) => v.rule),
    [
      "UNVALIDATED_CONSTRAINT",
      "UNVALIDATED_CONSTRAINT",
      "UNVALIDATED_CONSTRAINT",
      "UNVALIDATED_CONSTRAINT",
      "UNVALIDATED_CONSTRAINT",
      "UNVALIDATED_CONSTRAINT",
    ],
  );

  // Safe columns named "check" / "references" or explicitly NOT VALID must not false-positive.
  const safeColumns = `
SET lock_timeout = '5s';
ALTER TABLE "Session" ADD COLUMN "check" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Session" ADD COLUMN "references" TEXT CONSTRAINT "references" NOT NULL DEFAULT '';
ALTER TABLE "Session" ADD COLUMN "hours" INTEGER CHECK ("hours" > 0) NOT VALID;
ALTER TABLE "Session" ADD COLUMN "desc" TEXT DEFAULT 'REFERENCES "Room"("id") CHECK (1=1)';
`;
  assert.deepEqual(lintMigrationSql(safeColumns, "safe-columns.sql"), []);

  // Table renames and omitted-COLUMN renames are destructive; RENAME CONSTRAINT is allowed.
  const renames = `
SET lock_timeout = '5s';
ALTER TABLE "User" RENAME TO "Account";
ALTER TABLE IF EXISTS ONLY "public"."Legacy" RENAME TO "LegacyV2";
ALTER TABLE "User" RENAME "oldName" TO "newName";
ALTER TABLE "User" RENAME CONSTRAINT "old_chk" TO "new_chk";
`;
  assert.deepEqual(
    lintMigrationSql(renames, "renames.sql").map((v) => v.rule),
    ["DESTRUCTIVE_DDL", "DESTRUCTIVE_DDL", "DESTRUCTIVE_DDL"],
  );

  // Omitted-COLUMN DROP [IF EXISTS] <col> is destructive; DROP CONSTRAINT is allowed.
  const omittedDrop = `
SET lock_timeout = '5s';
ALTER TABLE "User" DROP "legacyCode";
ALTER TABLE "User" DROP IF EXISTS "legacyCode2" CASCADE;
ALTER TABLE "User" DROP "constraint";
ALTER TABLE "User" DROP CONSTRAINT "User_room_fkey";
ALTER TABLE "User" DROP CONSTRAINT IF EXISTS "User_hours_chk";
`;
  assert.deepEqual(
    lintMigrationSql(omittedDrop, "omitted-drop.sql").map((v) => v.rule),
    ["DESTRUCTIVE_DDL", "DESTRUCTIVE_DDL", "DESTRUCTIVE_DDL"],
  );

  // Quoted table identifiers containing escaped "" quotes must still be linted and tracked.
  const escapedIdentBad = `
SET lock_timeout = '5s';
ALTER TABLE "User""s" DROP COLUMN "x";
CREATE INDEX "i" ON "User""s"("a");
`;
  assert.deepEqual(
    lintMigrationSql(escapedIdentBad, "escaped-ident-bad.sql").map((v) => v.rule),
    ["DESTRUCTIVE_DDL", "NON_CONCURRENT_INDEX"],
  );

  const escapedIdentNewTable = `
SET lock_timeout = '5s';
CREATE TABLE "User""s" ("id" TEXT PRIMARY KEY, "a" TEXT);
CREATE INDEX "i" ON "public"."User""s"("a");
`;
  assert.deepEqual(lintMigrationSql(escapedIdentNewTable, "escaped-ident-new.sql"), []);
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

test("CLI --files checks files directly, empty/zero --base-ref exits 0, and --base-ref inspects added, modified, and renamed migrations", (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "shbs-migrations-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const emptyBase = spawnSync(process.execPath, [scriptPath, "--base-ref", ""], {
    encoding: "utf8",
  });
  assert.equal(emptyBase.status, 0, emptyBase.stderr);

  const zeroBase = spawnSync(
    process.execPath,
    [scriptPath, "--base-ref", "0".repeat(40)],
    { encoding: "utf8" },
  );
  assert.equal(zeroBase.status, 0, zeroBase.stderr);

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

  // Verify git --diff-filter=AMR catches added, modified, and renamed SQL migrations.
  const repoDir = path.join(dir, "repo");
  const git = (args) => {
    const res = spawnSync("git", args, { cwd: repoDir, encoding: "utf8" });
    assert.equal(res.status, 0, `git ${args.join(" ")} failed: ${res.stderr}`);
    return res.stdout.trim();
  };
  spawnSync("git", ["init", repoDir], { encoding: "utf8" });
  git(["config", "user.email", "test@example.invalid"]);
  git(["config", "user.name", "Test"]);

  const mig1Dir = path.join(repoDir, "prisma/migrations/20260101_init");
  const mig2Dir = path.join(repoDir, "prisma/migrations/20260102_rename_me");
  const mig3Dir = path.join(repoDir, "prisma/migrations/20260103_renamed");
  mkdirSync(mig1Dir, { recursive: true });
  mkdirSync(mig2Dir, { recursive: true });
  writeFileSync(
    path.join(mig1Dir, "migration.sql"),
    `SET lock_timeout = '5s';\nALTER TABLE "User" ADD COLUMN "a" TEXT;\n`,
  );
  writeFileSync(
    path.join(mig2Dir, "migration.sql"),
    `ALTER TABLE "Legacy" DROP COLUMN "old";\n`,
  );
  git(["add", "."]);
  git(["commit", "-m", "base"]);
  const baseSha = git(["rev-parse", "HEAD"]);

  // 1) Modify an existing migration to introduce an unsafe DDL statement.
  writeFileSync(
    path.join(mig1Dir, "migration.sql"),
    `SET lock_timeout = '5s';\nALTER TABLE "User" RENAME TO "Account";\n`,
  );
  git(["add", "."]);
  git(["commit", "-m", "modify migration"]);
  const modRes = spawnSync(
    process.execPath,
    [scriptPath, "--base-ref", baseSha],
    { cwd: repoDir, encoding: "utf8" },
  );
  assert.equal(modRes.status, 1);
  assert.match(modRes.stderr, /20260101_init\/migration\.sql.*DESTRUCTIVE_DDL/);

  // Restore mig1 to safe, and rename mig2 (which contains unsafe DDL).
  writeFileSync(
    path.join(mig1Dir, "migration.sql"),
    `SET lock_timeout = '5s';\nALTER TABLE "User" ADD COLUMN "a" TEXT;\n`,
  );
  mkdirSync(mig3Dir, { recursive: true });
  git([
    "mv",
    "prisma/migrations/20260102_rename_me/migration.sql",
    "prisma/migrations/20260103_renamed/migration.sql",
  ]);
  git(["add", "."]);
  git(["commit", "-m", "rename migration"]);
  const renRes = spawnSync(
    process.execPath,
    [scriptPath, "--base-ref", baseSha],
    { cwd: repoDir, encoding: "utf8" },
  );
  assert.equal(renRes.status, 1);
  assert.match(renRes.stderr, /20260103_renamed\/migration\.sql.*DESTRUCTIVE_DDL/);
});
