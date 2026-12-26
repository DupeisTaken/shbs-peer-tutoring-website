import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import {
  lintMigrationSql,
  normalizeTableName,
  parseMigrationDiffNameStatus,
} from "./check-migrations.mjs";

const scriptPath = path.resolve(import.meta.dirname, "check-migrations.mjs");

test("passes safe multi-statement DDL with lock_timeout and NOT VALID constraint, and passes standalone single-statement CONCURRENTLY DDL", () => {
  const ddlSql = `
SET lock_timeout = '5s';

ALTER TABLE "TutoringSession" ADD COLUMN "notes" TEXT;
ALTER TABLE "TutoringSession"
  ADD CONSTRAINT "TutoringSession_roomId_fkey"
  FOREIGN KEY ("roomId") REFERENCES "Room"("id") NOT VALID;
`;
  assert.deepEqual(lintMigrationSql(ddlSql, "safe-ddl.sql"), []);

  for (const standalone of [
    `CREATE INDEX CONCURRENTLY "TutoringSession_notes_idx" ON "TutoringSession"("notes");`,
    `DROP INDEX CONCURRENTLY "TutoringSession_notes_idx";`,
    `REINDEX INDEX CONCURRENTLY "TutoringSession_notes_idx";`,
    `REINDEX (CONCURRENTLY) INDEX "TutoringSession_notes_idx";`,
    `REINDEX (CONCURRENTLY true) TABLE "TutoringSession";`,
  ]) {
    assert.deepEqual(
      lintMigrationSql(standalone, "safe-concurrent.sql"),
      [],
      `Expected no violations for standalone concurrent DDL: ${standalone}`,
    );
  }
});

test("flags CONCURRENT_DDL_IN_MULTI_STATEMENT (with accurate message and CONCURRENT_INDEX_IN_MULTI_STATEMENT suppression alias)", () => {
  const mixed = `
SET lock_timeout = '5s';
CREATE INDEX CONCURRENTLY "TutoringSession_notes_idx" ON "TutoringSession"("notes");
`;
  const mixedViolations = lintMigrationSql(mixed, "mixed-concurrent.sql");
  assert.deepEqual(
    mixedViolations.map((v) => v.rule),
    ["CONCURRENT_DDL_IN_MULTI_STATEMENT"],
  );
  // Bug 8 fix: must not claim Prisma always wraps multi-statement files in a transaction block.
  assert.doesNotMatch(
    mixedViolations[0].message,
    /Prisma's multi-statement transaction block/i,
  );

  const mixedDrop = `
SET lock_timeout = '5s';
DROP INDEX CONCURRENTLY "TutoringSession_notes_idx";
`;
  assert.deepEqual(
    lintMigrationSql(mixedDrop, "mixed-drop.sql").map((v) => v.rule),
    ["CONCURRENT_DDL_IN_MULTI_STATEMENT"],
  );

  const mixedReindex = `
SET lock_timeout = '5s';
REINDEX (CONCURRENTLY true) INDEX "TutoringSession_notes_idx";
`;
  assert.deepEqual(
    lintMigrationSql(mixedReindex, "mixed-reindex.sql").map((v) => v.rule),
    ["CONCURRENT_DDL_IN_MULTI_STATEMENT"],
  );

  // Backwards-compatible suppression alias: CONCURRENT_INDEX_IN_MULTI_STATEMENT
  const allowedByLegacyAlias = `
SET lock_timeout = '5s';
-- shbs-migration-allow[CONCURRENT_INDEX_IN_MULTI_STATEMENT]: legacy suppression alias
CREATE INDEX CONCURRENTLY "TutoringSession_notes_idx" ON "TutoringSession"("notes");
`;
  assert.deepEqual(
    lintMigrationSql(allowedByLegacyAlias, "allowed-legacy-alias.sql"),
    [],
  );

  const allowedUnscoped = `
SET lock_timeout = '5s';
-- shbs-migration-allow: executed outside transaction
CREATE INDEX CONCURRENTLY "TutoringSession_notes_idx" ON "TutoringSession"("notes");
`;
  assert.deepEqual(lintMigrationSql(allowedUnscoped, "allowed-concurrent.sql"), []);
});

test("Bug 1, 2, 3: validates timeout values before masking, tracks tx/savepoints/RESET, and flags SET LOCAL outside explicit BEGIN", () => {
  // Zero values must trigger UNSAFE_TIMEOUT_OVERRIDE and NOT satisfy MISSING_LOCK_TIMEOUT.
  for (const zeroStmt of [
    `SET lock_timeout = 0;\nALTER TABLE "User" ADD COLUMN "a" TEXT;`,
    `SET lock_timeout = '0';\nALTER TABLE "User" ADD COLUMN "a" TEXT;`,
    `SET lock_timeout = '0ms';\nALTER TABLE "User" ADD COLUMN "a" TEXT;`,
    `SET SESSION lock_timeout = '0s';\nALTER TABLE "User" ADD COLUMN "a" TEXT;`,
  ]) {
    assert.deepEqual(
      lintMigrationSql(zeroStmt, "zero-lock.sql").map((v) => v.rule),
      ["UNSAFE_TIMEOUT_OVERRIDE", "MISSING_LOCK_TIMEOUT"],
      zeroStmt,
    );
  }

  // Session-level statement_timeout = 0 must trigger UNSAFE_TIMEOUT_OVERRIDE.
  assert.deepEqual(
    lintMigrationSql(`SET statement_timeout = 0;`, "zero-stmt.sql").map((v) => v.rule),
    ["UNSAFE_TIMEOUT_OVERRIDE"],
  );
  assert.deepEqual(
    lintMigrationSql(`SET SESSION statement_timeout = '0ms';`, "zero-stmt-ms.sql").map(
      (v) => v.rule,
    ),
    ["UNSAFE_TIMEOUT_OVERRIDE"],
  );

  // SET lock_timeout = DEFAULT does NOT satisfy MISSING_LOCK_TIMEOUT.
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = DEFAULT;\nALTER TABLE "User" ADD COLUMN "a" TEXT;`,
      "default-lock.sql",
    ).map((v) => v.rule),
    ["MISSING_LOCK_TIMEOUT"],
  );

  // Bug 3: SET LOCAL outside explicit BEGIN triggers SET_LOCAL_OUTSIDE_TX and does NOT satisfy lock_timeout.
  assert.deepEqual(
    lintMigrationSql(
      `SET LOCAL lock_timeout = '5s';\nALTER TABLE "User" ADD COLUMN "bio" TEXT;\n`,
      "local-outside-tx.sql",
    ).map((v) => v.rule),
    ["SET_LOCAL_OUTSIDE_TX", "MISSING_LOCK_TIMEOUT"],
  );
  assert.deepEqual(
    lintMigrationSql(
      `SET LOCAL statement_timeout = '30s';`,
      "local-stmt-outside-tx.sql",
    ).map((v) => v.rule),
    ["SET_LOCAL_OUTSIDE_TX"],
  );

  // Inside explicit BEGIN ... COMMIT, SET LOCAL lock_timeout works and expires at COMMIT.
  const localInTx = `
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE "User" ADD COLUMN "bio" TEXT;
COMMIT;
`;
  assert.deepEqual(lintMigrationSql(localInTx, "local-in-tx.sql"), []);

  // After COMMIT, local lock_timeout expires and restores prior session state (false -> MISSING_LOCK_TIMEOUT).
  const localExpired = `
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE "User" ADD COLUMN "a" TEXT;
COMMIT;
ALTER TABLE "User" ADD COLUMN "b" TEXT;
`;
  assert.deepEqual(
    lintMigrationSql(localExpired, "local-expired.sql").map((v) => v.rule),
    ["MISSING_LOCK_TIMEOUT"],
  );

  // After COMMIT, local lock_timeout expires and restores prior session state (true -> passes).
  const localRestoresSession = `
SET lock_timeout = '5s';
START TRANSACTION;
SET LOCAL lock_timeout = '2s';
ALTER TABLE "User" ADD COLUMN "a" TEXT;
END;
ALTER TABLE "User" ADD COLUMN "b" TEXT;
`;
  assert.deepEqual(
    lintMigrationSql(localRestoresSession, "local-restores-session.sql"),
    [],
  );

  // RESET lock_timeout / RESET ALL clears session lock_timeout.
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = '5s';\nRESET lock_timeout;\nALTER TABLE "User" ADD COLUMN "a" TEXT;`,
      "reset-lock.sql",
    ).map((v) => v.rule),
    ["MISSING_LOCK_TIMEOUT"],
  );
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = '5s';\nRESET ALL;\nALTER TABLE "User" ADD COLUMN "a" TEXT;`,
      "reset-all.sql",
    ).map((v) => v.rule),
    ["MISSING_LOCK_TIMEOUT"],
  );

  // ROLLBACK restores pre-tx session lock_timeout.
  assert.deepEqual(
    lintMigrationSql(
      `BEGIN;\nSET lock_timeout = '5s';\nROLLBACK;\nALTER TABLE "User" ADD COLUMN "a" TEXT;`,
      "rollback-lock.sql",
    ).map((v) => v.rule),
    ["MISSING_LOCK_TIMEOUT"],
  );

  // SAVEPOINT / ROLLBACK TO restores local lock_timeout snapshot.
  assert.deepEqual(
    lintMigrationSql(
      `BEGIN;\nSAVEPOINT sp1;\nSET LOCAL lock_timeout = '5s';\nROLLBACK TO SAVEPOINT sp1;\nALTER TABLE "User" ADD COLUMN "a" TEXT;\nCOMMIT;`,
      "savepoint-lock.sql",
    ).map((v) => v.rule),
    ["MISSING_LOCK_TIMEOUT"],
  );
});

test("Bug 4 & Bug 5: CREATE TABLE IF NOT EXISTS and rolled-back CREATE TABLE are not exempted; PG identifier case semantics preserved", () => {
  // Bug 5: PostgreSQL identifier case semantics
  assert.notEqual(normalizeTableName('"A"'), normalizeTableName("a"));
  assert.equal(normalizeTableName("A"), normalizeTableName("a"));
  assert.equal(normalizeTableName('"a"'), normalizeTableName("a"));
  assert.equal(normalizeTableName('public."A"'), "A");
  assert.equal(normalizeTableName('PUBLIC."A"'), "A");
  assert.notEqual(normalizeTableName('"PUBLIC"."A"'), "A");

  // Case mismatch between CREATE TABLE "A" and DROP TABLE a -> DESTRUCTIVE_DDL
  const caseMismatch = `
SET lock_timeout = '5s';
CREATE TABLE "A" ("id" INT PRIMARY KEY);
DROP TABLE a;
`;
  assert.deepEqual(
    lintMigrationSql(caseMismatch, "case-mismatch.sql").map((v) => v.rule),
    ["DESTRUCTIVE_DDL"],
  );

  // Bug 4: CREATE TABLE IF NOT EXISTS does NOT grant createdTables exemption
  const ifNotExists = `
SET lock_timeout = '5s';
CREATE TABLE IF NOT EXISTS "MaybeExisting" ("id" INT PRIMARY KEY, "code" TEXT);
CREATE INDEX "MaybeExisting_code_idx" ON "MaybeExisting"("code");
`;
  assert.deepEqual(
    lintMigrationSql(ifNotExists, "if-not-exists.sql").map((v) => v.rule),
    ["NON_CONCURRENT_INDEX"],
  );

  // Bug 4: Rolled-back CREATE TABLE (full ROLLBACK and ROLLBACK TO SAVEPOINT) does NOT grant exemption
  const rolledBackTable = `
SET lock_timeout = '5s';
BEGIN;
CREATE TABLE "Ephemeral" ("id" INT PRIMARY KEY);
ROLLBACK;
DROP TABLE "Ephemeral";
`;
  assert.deepEqual(
    lintMigrationSql(rolledBackTable, "rolled-back-table.sql").map((v) => v.rule),
    ["DESTRUCTIVE_DDL"],
  );

  const rolledBackSavepoint = `
SET lock_timeout = '5s';
BEGIN;
CREATE TABLE "Kept" ("id" INT PRIMARY KEY);
SAVEPOINT sp1;
CREATE TABLE "Undone" ("id" INT PRIMARY KEY);
ROLLBACK TO SAVEPOINT sp1;
COMMIT;
DROP TABLE "Kept";
DROP TABLE "Undone";
`;
  assert.deepEqual(
    lintMigrationSql(rolledBackSavepoint, "savepoint-table.sql").map((v) => v.rule),
    ["DESTRUCTIVE_DDL"],
  );
});

test("Bug 6 & expanded LOCK_TIMEOUT_DDL_RE: anchored with quoted-identifier masking and covers REFERENCES, ALTER TYPE/INDEX, POLICY, MV, non-concurrent CREATE INDEX", () => {
  // Bug 6: quoted identifier containing DDL keywords in SELECT must NOT false-positive
  assert.deepEqual(
    lintMigrationSql(`SELECT 1 AS "ALTER TABLE";`, "quoted-alias.sql"),
    [],
  );

  for (const stmt of [
    `ALTER TABLE "User" ADD COLUMN "bio" TEXT;`,
    `DROP TRIGGER "audit_trg" ON "User";`,
    `CREATE TRIGGER "audit_trg" AFTER INSERT ON "User" FOR EACH ROW EXECUTE FUNCTION audit();`,
    `DROP INDEX "User_email_idx";`,
    `DROP TABLE "LegacyTable";`,
    `CREATE TABLE "Child" ("id" TEXT PRIMARY KEY, "parentId" TEXT REFERENCES "Parent"("id"));`,
    `ALTER TYPE "Status" ADD VALUE 'ARCHIVED';`,
    `ALTER INDEX "User_email_idx" RENAME TO "User_email_idx_v2";`,
    `CREATE POLICY "p" ON "User" FOR SELECT USING (true);`,
    `ALTER POLICY "p" ON "User" USING (true);`,
    `DROP POLICY "p" ON "User";`,
    `CREATE MATERIALIZED VIEW "mv" AS SELECT 1;`,
    `ALTER MATERIALIZED VIEW "mv" RENAME TO "mv2";`,
    `DROP MATERIALIZED VIEW "mv";`,
    `REFRESH MATERIALIZED VIEW "mv";`,
    `CREATE INDEX "User_email_idx" ON "User"("email");`,
  ]) {
    const violations = lintMigrationSql(stmt, "no-timeout.sql");
    assert.ok(
      violations.some((v) => v.rule === "MISSING_LOCK_TIMEOUT"),
      `Expected MISSING_LOCK_TIMEOUT for: ${stmt}`,
    );
  }

  // Self-referencing or referencing another newly created table does NOT require lock_timeout
  const newParentAndChild = `
CREATE TABLE "ParentNew" ("id" TEXT PRIMARY KEY);
CREATE TABLE "ChildNew" (
  "id" TEXT PRIMARY KEY,
  "parentId" TEXT REFERENCES "ParentNew"("id"),
  "selfId" TEXT REFERENCES "ChildNew"("id")
);
`;
  assert.deepEqual(lintMigrationSql(newParentAndChild, "new-parent.sql"), []);
});

test("PG 16: NON_CONCURRENT_DROP_INDEX (tracking createdIndexes) & INVALID_CONCURRENT_DROP_INDEX", () => {
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = '5s';\nDROP INDEX "Existing_idx";`,
      "drop-existing-idx.sql",
    ).map((v) => v.rule),
    ["NON_CONCURRENT_DROP_INDEX"],
  );

  // Index created on a newly created table in this migration may be dropped non-concurrently
  const dropNewIdx = `
SET lock_timeout = '5s';
CREATE TABLE "TempStage" ("id" TEXT PRIMARY KEY, "k" TEXT);
CREATE INDEX "TempStage_k_idx" ON "TempStage"("k");
DROP INDEX "TempStage_k_idx";
DROP TABLE "TempStage";
`;
  assert.deepEqual(lintMigrationSql(dropNewIdx, "drop-new-idx.sql"), []);

  // Multi-index or CASCADE concurrent drop rejected
  assert.deepEqual(
    lintMigrationSql(
      `DROP INDEX CONCURRENTLY "idx1", "idx2";`,
      "multi-concurrent-drop.sql",
    ).map((v) => v.rule),
    ["INVALID_CONCURRENT_DROP_INDEX"],
  );
  assert.deepEqual(
    lintMigrationSql(
      `DROP INDEX CONCURRENTLY "idx1" CASCADE;`,
      "cascade-concurrent-drop.sql",
    ).map((v) => v.rule),
    ["INVALID_CONCURRENT_DROP_INDEX"],
  );
});

test("PG 16: UNSAFE_ADD_COLUMN_NOT_NULL and VOLATILE_COLUMN_DEFAULT", () => {
  // Missing DEFAULT or DEFAULT NULL on NOT NULL column -> UNSAFE_ADD_COLUMN_NOT_NULL
  const unsafeNotNull = `
SET lock_timeout = '5s';
ALTER TABLE "User" ADD COLUMN "req1" TEXT NOT NULL;
ALTER TABLE "User" ADD COLUMN "req2" TEXT NOT NULL DEFAULT NULL;
ALTER TABLE "User" ADD COLUMN "req3" TEXT NOT NULL DEFAULT NULL::text;
`;
  assert.deepEqual(
    lintMigrationSql(unsafeNotNull, "unsafe-not-null.sql").map((v) => v.rule),
    [
      "UNSAFE_ADD_COLUMN_NOT_NULL",
      "UNSAFE_ADD_COLUMN_NOT_NULL",
      "UNSAFE_ADD_COLUMN_NOT_NULL",
    ],
  );

  // Volatile defaults (even without NOT NULL, nested/cast/schema) + GENERATED STORED + IDENTITY + SERIAL
  const volatileDefaults = `
SET lock_timeout = '5s';
ALTER TABLE "User" ADD COLUMN "v1" UUID DEFAULT gen_random_uuid();
ALTER TABLE "User" ADD COLUMN "v2" TEXT DEFAULT COALESCE(public.gen_random_uuid()::text, '');
ALTER TABLE "User" ADD COLUMN "v3" UUID DEFAULT uuid_generate_v1();
ALTER TABLE "User" ADD COLUMN "v4" UUID DEFAULT uuid_generate_v1mc();
ALTER TABLE "User" ADD COLUMN "v5" UUID DEFAULT extensions.uuid_generate_v4();
ALTER TABLE "User" ADD COLUMN "v6" DOUBLE PRECISION DEFAULT pg_catalog.random();
ALTER TABLE "User" ADD COLUMN "v7" TIMESTAMPTZ DEFAULT clock_timestamp();
ALTER TABLE "User" ADD COLUMN "v8" TEXT DEFAULT timeofday();
ALTER TABLE "User" ADD COLUMN "v9" BIGINT DEFAULT txid_current();
ALTER TABLE "User" ADD COLUMN "v10" BIGINT DEFAULT nextval('user_seq');
ALTER TABLE "User" ADD COLUMN "v11" TEXT GENERATED ALWAYS AS ("firstName" || ' ' || "lastName") STORED;
ALTER TABLE "User" ADD COLUMN "v12" BIGINT GENERATED ALWAYS AS IDENTITY;
ALTER TABLE "User" ADD COLUMN "v13" BIGINT GENERATED BY DEFAULT AS IDENTITY;
ALTER TABLE "User" ADD COLUMN "v14" SERIAL;
ALTER TABLE "User" ADD COLUMN "v15" BIGSERIAL NOT NULL;
`;
  assert.deepEqual(
    lintMigrationSql(volatileDefaults, "volatile.sql").map((v) => v.rule),
    Array(15).fill("VOLATILE_COLUMN_DEFAULT"),
  );

  // Safe non-volatile defaults (CURRENT_TIMESTAMP, now(), literals, uuid_generate_v3/v5)
  const safeDefaults = `
SET lock_timeout = '5s';
ALTER TABLE "User" ADD COLUMN "s1" TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP;
ALTER TABLE "User" ADD COLUMN "s2" TIMESTAMPTZ NOT NULL DEFAULT now();
ALTER TABLE "User" ADD COLUMN "s3" INTEGER NOT NULL DEFAULT 3;
ALTER TABLE "User" ADD COLUMN "s4" TEXT NOT NULL DEFAULT '';
ALTER TABLE "User" ADD COLUMN "s5" UUID DEFAULT uuid_generate_v3(uuid_ns_dns(), 'example.com');
ALTER TABLE "User" ADD COLUMN "s6" UUID DEFAULT uuid_generate_v5(uuid_ns_dns(), 'example.com');
`;
  assert.deepEqual(lintMigrationSql(safeDefaults, "safe-defaults.sql"), []);
});

test("PG 16: UNSAFE_SET_NOT_NULL requires a validated CHECK (col IS NOT NULL) remaining present", () => {
  // Bare SET NOT NULL -> flagged
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = '5s';\nALTER TABLE "User" ALTER COLUMN "email" SET NOT NULL;`,
      "bare-set-not-null.sql",
    ).map((v) => v.rule),
    ["UNSAFE_SET_NOT_NULL"],
  );

  // Unvalidated CHECK NOT VALID -> still flagged
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = '5s';
ALTER TABLE "User" ADD CONSTRAINT "User_email_nn" CHECK ("email" IS NOT NULL) NOT VALID;
ALTER TABLE "User" ALTER COLUMN "email" SET NOT NULL;`,
      "unvalidated-check.sql",
    ).map((v) => v.rule),
    ["UNSAFE_SET_NOT_NULL"],
  );

  // Combined VALIDATE + SET NOT NULL in SAME ALTER TABLE -> flags BOTH
  // UNVALIDATED_CONSTRAINT (VALIDATE runs under ACCESS EXCLUSIVE) and UNSAFE_SET_NOT_NULL
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = '5s';
ALTER TABLE "User" ADD CONSTRAINT "User_email_nn" CHECK ("email" IS NOT NULL) NOT VALID;
ALTER TABLE "User" VALIDATE CONSTRAINT "User_email_nn", ALTER COLUMN "email" SET NOT NULL;`,
      "same-stmt-validate.sql",
    ).map((v) => v.rule),
    ["UNVALIDATED_CONSTRAINT", "UNSAFE_SET_NOT_NULL"],
  );

  // CHECK validated then DROPPED before SET NOT NULL -> flagged (no longer remains present)
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = '5s';
ALTER TABLE "User" ADD CONSTRAINT "User_email_nn" CHECK ("email" IS NOT NULL) NOT VALID;
ALTER TABLE "User" VALIDATE CONSTRAINT "User_email_nn";
ALTER TABLE "User" DROP CONSTRAINT "User_email_nn";
ALTER TABLE "User" ALTER COLUMN "email" SET NOT NULL;`,
      "dropped-before-set.sql",
    ).map((v) => v.rule),
    ["UNSAFE_SET_NOT_NULL"],
  );

  // Safe multi-step PG 12-16 pattern: ADD CHECK NOT VALID -> VALIDATE CONSTRAINT -> SET NOT NULL -> DROP CONSTRAINT
  const safePattern = `
SET lock_timeout = '5s';
ALTER TABLE "User" ADD CONSTRAINT "User_email_nn" CHECK ((("email" IS NOT NULL))) NOT VALID;
ALTER TABLE "User" VALIDATE CONSTRAINT "User_email_nn";
ALTER TABLE "User" ALTER COLUMN "email" SET NOT NULL;
ALTER TABLE "User" DROP CONSTRAINT "User_email_nn";
`;
  assert.deepEqual(lintMigrationSql(safePattern, "safe-set-not-null.sql"), []);
});

test("PG 16: BLOCKING_UNIQUE_OR_PK_CONSTRAINT catches named/unnamed/inline UNIQUE/NULLS NOT DISTINCT/PK/EXCLUDE and allows USING INDEX", () => {
  const bad = `
SET lock_timeout = '5s';
ALTER TABLE "User" ADD CONSTRAINT "User_code_key" UNIQUE ("code");
ALTER TABLE "User" ADD UNIQUE NULLS NOT DISTINCT ("code");
ALTER TABLE "User" ADD PRIMARY KEY ("id");
ALTER TABLE "User" ADD CONSTRAINT "User_excl" EXCLUDE USING gist ("span" WITH &&);
ALTER TABLE "User" ADD COLUMN "slug" TEXT UNIQUE;
ALTER TABLE "User" ADD COLUMN "slug2" TEXT UNIQUE NULLS NOT DISTINCT;
ALTER TABLE "User" ADD COLUMN "pk" TEXT PRIMARY KEY;
`;
  assert.deepEqual(
    lintMigrationSql(bad, "blocking-unique-pk.sql").map((v) => v.rule),
    Array(7).fill("BLOCKING_UNIQUE_OR_PK_CONSTRAINT"),
  );

  const safeUsingIndex = `
SET lock_timeout = '5s';
ALTER TABLE "User" ADD CONSTRAINT "User_code_key" UNIQUE USING INDEX "User_code_idx";
ALTER TABLE "User" ADD CONSTRAINT "User_code_key2" UNIQUE USING INDEX "User_code_idx2" DEFERRABLE INITIALLY DEFERRED;
-- shbs-migration-allow[BLOCKING_UNIQUE_OR_PK_CONSTRAINT]: id column is already NOT NULL
ALTER TABLE "User" ADD CONSTRAINT "User_pkey" PRIMARY KEY USING INDEX "User_id_idx";
`;
  assert.deepEqual(lintMigrationSql(safeUsingIndex, "using-index.sql"), []);

  // H3 + M1: USING INDEX TABLESPACE is NOT index attachment; bare PRIMARY KEY USING INDEX requires proof/allowance
  const unsafeUsingIndex = `
SET lock_timeout = '5s';
ALTER TABLE "User" ADD CONSTRAINT "User_code_key" UNIQUE ("code") USING INDEX TABLESPACE "fast_ts";
ALTER TABLE "User" ADD CONSTRAINT "User_pkey" PRIMARY KEY ("id") USING INDEX TABLESPACE "fast_ts";
ALTER TABLE "User" ADD CONSTRAINT "User_pkey2" PRIMARY KEY USING INDEX "User_id_idx";
`;
  assert.deepEqual(
    lintMigrationSql(unsafeUsingIndex, "unsafe-using-index.sql").map((v) => v.rule),
    [
      "BLOCKING_UNIQUE_OR_PK_CONSTRAINT",
      "BLOCKING_UNIQUE_OR_PK_CONSTRAINT",
      "BLOCKING_UNIQUE_OR_PK_CONSTRAINT",
    ],
  );
});

test("PG 16: BLOCKING_MAINTENANCE_OR_LOCK covers VACUUM FULL, CLUSTER, TRUNCATE, non-concurrent REINDEX, and LOCK modes", () => {
  const bad = `
SET lock_timeout = '5s';
VACUUM FULL "User";
VACUUM (FULL, ANALYZE) "User";
CLUSTER "User" USING "User_pkey";
TRUNCATE TABLE "User";
REINDEX INDEX "User_email_idx";
REINDEX (CONCURRENTLY false) INDEX "User_email_idx";
LOCK TABLE "User" IN ACCESS SHARE MODE;
BEGIN;
LOCK TABLE "User";
LOCK TABLE "User" IN SHARE MODE;
LOCK TABLE "User" IN ACCESS EXCLUSIVE MODE NOWAIT;
COMMIT;
`;
  assert.deepEqual(
    lintMigrationSql(bad, "blocking-maint.sql").map((v) => v.rule),
    Array(10).fill("BLOCKING_MAINTENANCE_OR_LOCK"),
  );

  const safe = `
SET lock_timeout = '5s';
VACUUM ANALYZE "User";
VACUUM (FULL false, ANALYZE) "User";
CREATE TEMP TABLE "_stage" ("id" INT);
TRUNCATE "_stage";
BEGIN;
LOCK TABLE "User" IN ACCESS SHARE MODE;
LOCK TABLE "User" IN SHARE UPDATE EXCLUSIVE MODE NOWAIT;
LOCK TABLE "User" IN ROW EXCLUSIVE MODE NOWAIT;
COMMIT;
`;
  assert.deepEqual(lintMigrationSql(safe, "safe-maint.sql"), []);
});

test("PG 16: ENUM_ADD_VALUE_IN_EXPLICIT_TX flags same-tx direct casts/defaults/constraints without false-positiving on deferred PL/pgSQL $$ bodies", () => {
  const badCast = `
SET lock_timeout = '5s';
BEGIN;
ALTER TYPE "Role" ADD VALUE 'AUDITOR';
UPDATE "User" SET "role" = 'AUDITOR'::"Role" WHERE "id" = '1';
COMMIT;
`;
  assert.deepEqual(
    lintMigrationSql(badCast, "enum-cast.sql").map((v) => v.rule),
    ["ENUM_ADD_VALUE_IN_EXPLICIT_TX"],
  );

  const badDefault = `
SET lock_timeout = '5s';
BEGIN;
ALTER TYPE "Role" ADD VALUE 'AUDITOR';
ALTER TABLE "User" ADD COLUMN "fallbackRole" "Role" DEFAULT 'AUDITOR';
COMMIT;
`;
  assert.deepEqual(
    lintMigrationSql(badDefault, "enum-default.sql").map((v) => v.rule),
    ["ENUM_ADD_VALUE_IN_EXPLICIT_TX"],
  );

  const badCheck = `
SET lock_timeout = '5s';
BEGIN;
ALTER TYPE "Role" ADD VALUE 'AUDITOR';
ALTER TABLE "User" ADD CONSTRAINT "c" CHECK ("role" <> 'AUDITOR') NOT VALID;
COMMIT;
`;
  assert.deepEqual(
    lintMigrationSql(badCheck, "enum-check.sql").map((v) => v.rule),
    ["ENUM_ADD_VALUE_IN_EXPLICIT_TX"],
  );

  // Deferred PL/pgSQL $$ body inside explicit tx must NOT false-positive!
  const safePlpgsql = `
SET lock_timeout = '5s';
BEGIN;
ALTER TYPE "Role" ADD VALUE 'AUDITOR';
CREATE OR REPLACE FUNCTION get_auditor_role() RETURNS "Role" LANGUAGE plpgsql AS $$
BEGIN
  RETURN 'AUDITOR'::"Role";
END $$;
COMMIT;
`;
  assert.deepEqual(lintMigrationSql(safePlpgsql, "enum-plpgsql.sql"), []);

  // After COMMIT or outside explicit BEGIN must NOT false-positive!
  const safeCommitted = `
SET lock_timeout = '5s';
BEGIN;
ALTER TYPE "Role" ADD VALUE 'AUDITOR';
COMMIT;
ALTER TABLE "User" ADD COLUMN "fallbackRole" "Role" DEFAULT 'AUDITOR';
`;
  assert.deepEqual(lintMigrationSql(safeCommitted, "enum-committed.sql"), []);

  const safeOutsideTx = `
SET lock_timeout = '5s';
ALTER TYPE "Role" ADD VALUE 'AUDITOR';
ALTER TABLE "User" ADD COLUMN "fallbackRole" "Role" DEFAULT 'AUDITOR';
`;
  assert.deepEqual(lintMigrationSql(safeOutsideTx, "enum-outside-tx.sql"), []);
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
  const escapedQuoteBypass = `
SELECT E'\\''; DROP TABLE "Users"; SELECT '';
`;
  assert.deepEqual(
    lintMigrationSql(escapedQuoteBypass, "escape-bypass-1.sql").map((v) => v.rule),
    ["MISSING_LOCK_TIMEOUT", "DESTRUCTIVE_DDL"],
  );

  const escapedBackslashBypass = `
SELECT e'\\\\'; DROP TABLE "Users";
`;
  assert.deepEqual(
    lintMigrationSql(escapedBackslashBypass, "escape-bypass-2.sql").map((v) => v.rule),
    ["MISSING_LOCK_TIMEOUT", "DESTRUCTIVE_DDL"],
  );

  const mixedEscapeBypass = `
SELECT E'\\\\\\''; DROP TABLE "Users"; SELECT '';
`;
  assert.deepEqual(
    lintMigrationSql(mixedEscapeBypass, "escape-bypass-3.sql").map((v) => v.rule),
    ["MISSING_LOCK_TIMEOUT", "DESTRUCTIVE_DDL"],
  );

  const benignEscapeStrings = `
SELECT E'it\\'s not a DROP TABLE "Fake";';
SELECT e'doubled '' quote; ALTER TABLE "Fake" DROP COLUMN "x";';
SELECT(E'multiline \\'
DROP TABLE "Fake";');
`;
  assert.deepEqual(lintMigrationSql(benignEscapeStrings, "escape-benign.sql"), []);

  const standardStringBackslash = `
SELECT 'a\\'; DROP TABLE "Users";
`;
  assert.deepEqual(
    lintMigrationSql(standardStringBackslash, "std-backslash.sql").map((v) => v.rule),
    ["MISSING_LOCK_TIMEOUT", "DESTRUCTIVE_DDL"],
  );

  const keywordEndingInE = `
SELECT 1 FROM "T" WHERE'a\\'; DROP TABLE "Users";
`;
  assert.deepEqual(
    lintMigrationSql(keywordEndingInE, "where-quote.sql").map((v) => v.rule),
    ["MISSING_LOCK_TIMEOUT", "DESTRUCTIVE_DDL"],
  );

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

  const safeColumns = `
SET lock_timeout = '5s';
ALTER TABLE "Session" ADD COLUMN "check" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Session" ADD COLUMN "references" TEXT CONSTRAINT "references" NOT NULL DEFAULT '';
ALTER TABLE "Session" ADD COLUMN "hours" INTEGER CHECK ("hours" > 0) NOT VALID;
ALTER TABLE "Session" ADD COLUMN "desc" TEXT DEFAULT 'REFERENCES "Room"("id") CHECK (1=1)';
`;
  assert.deepEqual(lintMigrationSql(safeColumns, "safe-columns.sql"), []);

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

test("parseMigrationDiffNameStatus classifies added vs modified, renamed, and deleted migrations", () => {
  const parsed = parseMigrationDiffNameStatus(
    [
      "A\tprisma/migrations/20260104_new/migration.sql",
      "M\tprisma/migrations/20260101_init/migration.sql",
      "D\tprisma/migrations/20260102_removed/migration.sql",
      "R100\tprisma/migrations/20260103_old/migration.sql\tprisma/migrations/20260103_new/migration.sql",
      "M\tprisma/migrations/migration_lock.toml",
    ].join("\n"),
  );

  assert.deepEqual(parsed.lintFiles, [
    "prisma/migrations/20260104_new/migration.sql",
    "prisma/migrations/20260101_init/migration.sql",
    "prisma/migrations/20260103_new/migration.sql",
  ]);
  assert.equal(parsed.historyViolations.length, 3);
  assert.deepEqual(
    parsed.historyViolations.map((v) => v.status),
    ["M", "D", "R100"],
  );
});

test("CLI --files checks files directly, empty/zero --base-ref exits 0, and --base-ref enforces IMMUTABLE_MIGRATION_HISTORY + --allow-history-rewrite", (t) => {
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
  const mig4Dir = path.join(repoDir, "prisma/migrations/20260104_added");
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

  // 1) Adding a clean new migration passes without IMMUTABLE_MIGRATION_HISTORY.
  mkdirSync(mig4Dir, { recursive: true });
  writeFileSync(
    path.join(mig4Dir, "migration.sql"),
    `SET lock_timeout = '5s';\nALTER TABLE "User" ADD COLUMN "addedCol" TEXT;\n`,
  );
  git(["add", "."]);
  git(["commit", "-m", "add safe migration"]);
  const addRes = spawnSync(
    process.execPath,
    [scriptPath, "--base-ref", baseSha],
    { cwd: repoDir, encoding: "utf8" },
  );
  assert.equal(addRes.status, 0, addRes.stderr);

  // 2) Modifying an existing migration triggers IMMUTABLE_MIGRATION_HISTORY even with safe SQL,
  //    and also reports DDL violations.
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
  assert.match(modRes.stderr, /IMMUTABLE_MIGRATION_HISTORY/);
  assert.match(modRes.stderr, /20260101_init\/migration\.sql.*DESTRUCTIVE_DDL/);

  // 3) Modifying with safe SQL still fails IMMUTABLE_MIGRATION_HISTORY unless --allow-history-rewrite (which warns loudly).
  writeFileSync(
    path.join(mig1Dir, "migration.sql"),
    `SET lock_timeout = '5s';\nALTER TABLE "User" ADD COLUMN "a" TEXT;\n-- edited comment\n`,
  );
  git(["add", "."]);
  git(["commit", "-m", "modify comment only"]);
  const modSafeRes = spawnSync(
    process.execPath,
    [scriptPath, "--base-ref", baseSha],
    { cwd: repoDir, encoding: "utf8" },
  );
  assert.equal(modSafeRes.status, 1);
  assert.match(modSafeRes.stderr, /IMMUTABLE_MIGRATION_HISTORY/);

  const modAllowedRes = spawnSync(
    process.execPath,
    [scriptPath, "--base-ref", baseSha, "--allow-history-rewrite"],
    { cwd: repoDir, encoding: "utf8" },
  );
  assert.equal(modAllowedRes.status, 0, modAllowedRes.stderr);
  assert.match(modAllowedRes.stderr, /WARNING: --allow-history-rewrite enabled/);

  // 4) Renaming a previously merged migration triggers IMMUTABLE_MIGRATION_HISTORY + DDL lint.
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
  assert.match(renRes.stderr, /IMMUTABLE_MIGRATION_HISTORY/);
  assert.match(renRes.stderr, /20260103_renamed\/migration\.sql.*DESTRUCTIVE_DDL/);

  // 5) Deleting a previously merged migration triggers IMMUTABLE_MIGRATION_HISTORY.
  git(["rm", "prisma/migrations/20260103_renamed/migration.sql"]);
  git(["commit", "-m", "delete migration"]);
  const delRes = spawnSync(
    process.execPath,
    [scriptPath, "--base-ref", baseSha],
    { cwd: repoDir, encoding: "utf8" },
  );
  assert.equal(delRes.status, 1);
  assert.match(delRes.stderr, /IMMUTABLE_MIGRATION_HISTORY/);
  assert.match(delRes.stderr, /deleted/);
});

test("H1 + H2: session SET supersedes SET LOCAL in tx, sub-1ms/dollar/escape/quoted timeouts and invalidation", () => {
  // H1: Session SET lock_timeout = DEFAULT supersedes earlier SET LOCAL inside tx
  const sessionSupersedesLocal = `
BEGIN;
SET LOCAL lock_timeout = '2s';
SET lock_timeout = DEFAULT;
ALTER TABLE "User" ADD COLUMN "a" TEXT;
COMMIT;
`;
  assert.deepEqual(
    lintMigrationSql(sessionSupersedesLocal, "h1-default.sql").map((v) => v.rule),
    ["MISSING_LOCK_TIMEOUT"],
  );

  // H1: RESET ALL then session SET lock_timeout = '1s' inside tx must pass
  const resetThenSessionSet = `
BEGIN;
RESET ALL;
SET lock_timeout = '1s';
ALTER TABLE "User" ADD COLUMN "a" TEXT;
COMMIT;
`;
  assert.deepEqual(lintMigrationSql(resetThenSessionSet, "h1-reset-set.sql"), []);

  // H2: Sub-1ms units (1us, 499us) round to 0ms in PostgreSQL; 1ms is positive
  for (const subMs of [
    `SET lock_timeout = '1us';\nALTER TABLE "User" ADD COLUMN "a" TEXT;`,
    `SET lock_timeout = '499us';\nALTER TABLE "User" ADD COLUMN "a" TEXT;`,
    `SET lock_timeout = $$0$$;\nALTER TABLE "User" ADD COLUMN "a" TEXT;`,
    `SET lock_timeout = E'0ms';\nALTER TABLE "User" ADD COLUMN "a" TEXT;`,
    `SET "lock_timeout" = $$0$$;\nALTER TABLE "User" ADD COLUMN "a" TEXT;`,
  ]) {
    assert.deepEqual(
      lintMigrationSql(subMs, "h2-zero.sql").map((v) => v.rule),
      ["UNSAFE_TIMEOUT_OVERRIDE", "MISSING_LOCK_TIMEOUT"],
      subMs,
    );
  }

  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = '1ms';\nALTER TABLE "User" ADD COLUMN "a" TEXT;`,
      "h2-1ms.sql",
    ),
    [],
  );

  // H2: Quoted RESET "lock_timeout" clears prior positive lock_timeout
  assert.deepEqual(
    lintMigrationSql(
      `SET "lock_timeout" = '5s';\nRESET "lock_timeout";\nALTER TABLE "User" ADD COLUMN "a" TEXT;`,
      "h2-quoted-reset.sql",
    ).map((v) => v.rule),
    ["MISSING_LOCK_TIMEOUT"],
  );

  // H2: Invalid SET lock_timeout invalidates prior positive lock_timeout
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = '5s';\nSET lock_timeout = 'not-a-duration';\nALTER TABLE "User" ADD COLUMN "a" TEXT;`,
      "h2-invalid.sql",
    ).map((v) => v.rule),
    ["MISSING_LOCK_TIMEOUT"],
  );
});

test("H4 + H5: same-statement DROP CONSTRAINT defeats SET NOT NULL, and same-tx VALIDATE CONSTRAINT retains stronger lock", () => {
  // H4: Dropping validated CHECK in the same ALTER TABLE statement defeats SET NOT NULL regardless of clause order
  const dropInSameStmt = `
SET lock_timeout = '5s';
ALTER TABLE t ADD CONSTRAINT c CHECK (x IS NOT NULL) NOT VALID;
ALTER TABLE t VALIDATE CONSTRAINT c;
ALTER TABLE t ALTER COLUMN x SET NOT NULL, DROP CONSTRAINT c;
`;
  assert.deepEqual(
    lintMigrationSql(dropInSameStmt, "h4-same-stmt-drop.sql").map((v) => v.rule),
    ["UNSAFE_SET_NOT_NULL"],
  );

  // H5: VALIDATE CONSTRAINT in same explicit tx as ADD CHECK ... NOT VALID flags UNVALIDATED_CONSTRAINT and does not satisfy SET NOT NULL
  const validateInSameTx = `
SET lock_timeout = '5s';
BEGIN;
ALTER TABLE t ADD CONSTRAINT c CHECK (x IS NOT NULL) NOT VALID;
ALTER TABLE t VALIDATE CONSTRAINT c;
ALTER TABLE t ALTER COLUMN x SET NOT NULL;
COMMIT;
`;
  assert.deepEqual(
    lintMigrationSql(validateInSameTx, "h5-same-tx.sql").map((v) => v.rule),
    ["UNVALIDATED_CONSTRAINT", "UNSAFE_SET_NOT_NULL"],
  );

  // H5 safe path: COMMIT between ADD CHECK ... NOT VALID and VALIDATE CONSTRAINT
  const validateInSeparateTx = `
SET lock_timeout = '5s';
BEGIN;
ALTER TABLE t ADD CONSTRAINT c CHECK (x IS NOT NULL) NOT VALID;
COMMIT;
BEGIN;
ALTER TABLE t VALIDATE CONSTRAINT c;
COMMIT;
ALTER TABLE t ALTER COLUMN x SET NOT NULL;
`;
  assert.deepEqual(lintMigrationSql(validateInSeparateTx, "h5-safe-tx.sql"), []);
});

test("H6: Unicode identifiers, Unicode dollar-quote boundary, inheritance *, and omitted whitespace before/after quoted identifiers", () => {
  // Non-ASCII identifier immediately before $$ must NOT open a dollar-quoted string
  const unicodeDollar = `SELECT 1 AS 列$$; DROP TABLE t;`;
  assert.deepEqual(
    lintMigrationSql(unicodeDollar, "h6-unicode-dollar.sql").map((v) => v.rule),
    ["MISSING_LOCK_TIMEOUT", "DESTRUCTIVE_DDL"],
  );

  // Unicode unquoted identifiers in DDL and savepoints
  const unicodeDdl = `
SET lock_timeout = '5s';
ALTER TABLE 表 DROP COLUMN 列;
BEGIN;
SAVEPOINT 点1;
CREATE TABLE 新表 (id int);
ROLLBACK TO SAVEPOINT 点1;
COMMIT;
DROP TABLE 新表;
`;
  assert.deepEqual(
    lintMigrationSql(unicodeDdl, "h6-unicode-ddl.sql").map((v) => v.rule),
    ["DESTRUCTIVE_DDL", "DESTRUCTIVE_DDL"],
  );

  // Inheritance `*` on ALTER TABLE
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = '5s';\nALTER TABLE t* DROP COLUMN x;`,
      "h6-star.sql",
    ).map((v) => v.rule),
    ["DESTRUCTIVE_DDL"],
  );

  // Omitted whitespace around double-quoted identifiers
  assert.deepEqual(
    lintMigrationSql(
      `SET"lock_timeout"='5s';\nALTER TABLE"t"DROP COLUMN"x";`,
      "h6-no-space-alter.sql",
    ).map((v) => v.rule),
    ["DESTRUCTIVE_DDL"],
  );
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = '5s';\nCREATE INDEX i ON"t"(x);`,
      "h6-no-space-idx.sql",
    ).map((v) => v.rule),
    ["NON_CONCURRENT_INDEX"],
  );
  assert.deepEqual(
    lintMigrationSql(
      `CREATE TABLE"nt"(id int REFERENCES"t"(x));`,
      "h6-no-space-ref.sql",
    ).map((v) => v.rule),
    ["MISSING_LOCK_TIMEOUT"],
  );
});

test("H7: collision-free schema keys, index schema derivation from target table, and CREATE INDEX IF NOT EXISTS", () => {
  // Quoted "s.t" in public schema must NOT collide with s.t in schema s
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = '5s';\nCREATE TABLE "s.t" (id int);\nDROP TABLE s.t;`,
      "h7-schema-collision.sql",
    ).map((v) => v.rule),
    ["DESTRUCTIVE_DDL"],
  );

  // Index created on s.tmp lives in schema s (not public)
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = '5s';\nCREATE TABLE s.tmp (x int);\nCREATE INDEX i ON s.tmp(x);\nDROP INDEX i;`,
      "h7-index-schema-mismatch.sql",
    ).map((v) => v.rule),
    ["NON_CONCURRENT_DROP_INDEX"],
  );
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = '5s';\nCREATE TABLE s.tmp (x int);\nCREATE INDEX i ON s.tmp(x);\nDROP INDEX s.i;`,
      "h7-index-schema-match.sql",
    ),
    [],
  );

  // CREATE INDEX IF NOT EXISTS must NOT exempt DROP INDEX
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = '5s';\nCREATE TABLE tmp (x int);\nCREATE INDEX IF NOT EXISTS i ON tmp(x);\nDROP INDEX i;`,
      "h7-index-if-not-exists.sql",
    ).map((v) => v.rule),
    ["NON_CONCURRENT_DROP_INDEX"],
  );
});

test("H8 + M4: ARRAY[...] and CASE ... NULL ... END volatile defaults, plus typed/parenthesized DEFAULT NULL", () => {
  const volatileEdgeCases = `
SET lock_timeout = '5s';
ALTER TABLE t ADD COLUMN a int[] DEFAULT ARRAY[1, random()];
ALTER TABLE t ADD COLUMN b double precision DEFAULT CASE WHEN true THEN NULL ELSE random() END;
`;
  assert.deepEqual(
    lintMigrationSql(volatileEdgeCases, "h8-volatile.sql").map((v) => v.rule),
    ["VOLATILE_COLUMN_DEFAULT", "VOLATILE_COLUMN_DEFAULT"],
  );

  const typedNullDefaults = `
SET lock_timeout = '5s';
ALTER TABLE t ADD COLUMN z1 int NOT NULL DEFAULT CAST(NULL AS int);
ALTER TABLE t ADD COLUMN z2 int NOT NULL DEFAULT (NULL)::int;
ALTER TABLE t ADD COLUMN z3 text NOT NULL DEFAULT ((CAST((NULL)::int AS text))::varchar);
`;
  assert.deepEqual(
    lintMigrationSql(typedNullDefaults, "m4-typed-null.sql").map((v) => v.rule),
    [
      "UNSAFE_ADD_COLUMN_NOT_NULL",
      "UNSAFE_ADD_COLUMN_NOT_NULL",
      "UNSAFE_ADD_COLUMN_NOT_NULL",
    ],
  );
});

test("H9 + M2: enum dollar-quoted values, CREATE TABLE defaults, multi-clause ADD COLUMN, DO blocks, case-sensitivity, and literal/identifier safety", () => {
  // Dollar-quoted ADD VALUE + dollar-quoted cast
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = '5s';\nBEGIN;\nALTER TYPE mood ADD VALUE $$new$$;\nSELECT $$new$$::mood;\nCOMMIT;`,
      "h9-dollar-enum.sql",
    ).map((v) => v.rule),
    ["ENUM_ADD_VALUE_IN_EXPLICIT_TX"],
  );

  // CREATE TABLE column DEFAULT using newly added enum value
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = '5s';\nBEGIN;\nALTER TYPE mood ADD VALUE 'new';\nCREATE TABLE nt (m mood DEFAULT 'new');\nCOMMIT;`,
      "h9-create-table-enum.sql",
    ).map((v) => v.rule),
    ["ENUM_ADD_VALUE_IN_EXPLICIT_TX"],
  );

  // Multi-clause ALTER TABLE where first ADD COLUMN is unrelated text and second is mood
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = '5s';\nBEGIN;\nALTER TYPE mood ADD VALUE 'new';\nALTER TABLE t ADD COLUMN a text DEFAULT 'new', ADD COLUMN b mood DEFAULT 'new';\nCOMMIT;`,
      "h9-multi-add-col.sql",
    ).map((v) => v.rule),
    ["ENUM_ADD_VALUE_IN_EXPLICIT_TX"],
  );

  // Immediately-executed DO $$ ... $$ block using added enum value
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = '5s';\nBEGIN;\nALTER TYPE mood ADD VALUE 'new';\nDO $$ BEGIN PERFORM 'new'::mood; END $$;\nCOMMIT;`,
      "h9-do-block.sql",
    ).map((v) => v.rule),
    ["ENUM_ADD_VALUE_IN_EXPLICIT_TX"],
  );

  // M2: Case-sensitive label comparison + no false positives on string literals or quoted identifiers
  const safeEnumCases = `
SET lock_timeout = '5s';
BEGIN;
ALTER TYPE mood ADD VALUE 'new';
SELECT 'NEW'::mood;
SELECT '::mood';
SELECT 1 AS "::mood";
ALTER TABLE t ADD COLUMN a text DEFAULT 'new';
COMMIT;
`;
  assert.deepEqual(lintMigrationSql(safeEnumCases, "m2-enum-safe.sql"), []);
});

test("M3: REINDEX and VACUUM parenthesized quoted boolean options", () => {
  for (const blockingReindex of [
    `SET lock_timeout = '5s';\nREINDEX (CONCURRENTLY 'false') TABLE t;`,
    `SET lock_timeout = '5s';\nREINDEX (CONCURRENTLY 'off') TABLE t;`,
    `SET lock_timeout = '5s';\nREINDEX (CONCURRENTLY '0') TABLE t;`,
  ]) {
    assert.deepEqual(
      lintMigrationSql(blockingReindex, "m3-reindex-bad.sql").map((v) => v.rule),
      ["BLOCKING_MAINTENANCE_OR_LOCK"],
      blockingReindex,
    );
  }

  for (const safeReindex of [
    `REINDEX (CONCURRENTLY 'true') TABLE t;`,
    `REINDEX (CONCURRENTLY 'on') TABLE t;`,
    `REINDEX (CONCURRENTLY '1') TABLE t;`,
  ]) {
    assert.deepEqual(
      lintMigrationSql(safeReindex, "m3-reindex-ok.sql"),
      [],
      safeReindex,
    );
  }

  for (const blockingVacuum of [
    `VACUUM (FULL 'true') t;`,
    `VACUUM (FULL 'on') t;`,
    `VACUUM (FULL '1') t;`,
  ]) {
    assert.deepEqual(
      lintMigrationSql(blockingVacuum, "m3-vacuum-bad.sql").map((v) => v.rule),
      ["BLOCKING_MAINTENANCE_OR_LOCK"],
      blockingVacuum,
    );
  }

  for (const safeVacuum of [
    `VACUUM (FULL 'false') t;`,
    `VACUUM (FULL 'off') t;`,
    `VACUUM (FULL '0') t;`,
  ]) {
    assert.deepEqual(
      lintMigrationSql(safeVacuum, "m3-vacuum-ok.sql"),
      [],
      safeVacuum,
    );
  }
});

test("B1 + L1: NUL-delimited diff parsing, non-SQL rename, and real Git Unicode migration fixtures", (t) => {
  // L1: Renaming non-SQL file -> migration.sql lints the new SQL without IMMUTABLE_MIGRATION_HISTORY
  const nonSqlRename = parseMigrationDiffNameStatus(
    "R100\0prisma/migrations/note.txt\0prisma/migrations/20260105_new/migration.sql\0",
  );
  assert.deepEqual(nonSqlRename.lintFiles, [
    "prisma/migrations/20260105_new/migration.sql",
  ]);
  assert.deepEqual(nonSqlRename.historyViolations, []);

  // B1: NUL-delimited parsing preserves non-ASCII Unicode and leading/trailing spaces in pathnames
  const nulParsed = parseMigrationDiffNameStatus(
    [
      "A",
      "prisma/migrations/20261226_测试/migration.sql",
      "M",
      "prisma/migrations/20261225_旧迁移/migration.sql",
      "D",
      "prisma/migrations/20261224_删除/migration.sql",
      "R100",
      "prisma/migrations/20261223_改名前/migration.sql",
      "prisma/migrations/20261223_改名后/migration.sql",
      "",
    ].join("\0"),
  );
  assert.deepEqual(nulParsed.lintFiles, [
    "prisma/migrations/20261226_测试/migration.sql",
    "prisma/migrations/20261225_旧迁移/migration.sql",
    "prisma/migrations/20261223_改名后/migration.sql",
  ]);
  assert.deepEqual(
    nulParsed.historyViolations.map((v) => v.status),
    ["M", "D", "R100"],
  );

  // Real Git fixture test with Chinese/Unicode migration directory names covering A, M, D, R
  const dir = mkdtempSync(path.join(tmpdir(), "shbs-unicode-git-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const repoDir = path.join(dir, "repo");
  const git = (args) => {
    const res = spawnSync("git", args, { cwd: repoDir, encoding: "utf8" });
    assert.equal(res.status, 0, `git ${args.join(" ")} failed: ${res.stderr}`);
    return res.stdout.trim();
  };
  spawnSync("git", ["init", repoDir], { encoding: "utf8" });
  git(["config", "user.email", "test@example.invalid"]);
  git(["config", "user.name", "Test"]);
  // Force default git path quoting (core.quotepath=true) to verify `-z` bypasses octal escaping.
  git(["config", "core.quotepath", "true"]);

  const baseModDir = path.join(repoDir, "prisma/migrations/20261225_旧迁移");
  const baseRenDir = path.join(repoDir, "prisma/migrations/20261224_改名前");
  const baseDelDir = path.join(repoDir, "prisma/migrations/20261223_删除");
  mkdirSync(baseModDir, { recursive: true });
  mkdirSync(baseRenDir, { recursive: true });
  mkdirSync(baseDelDir, { recursive: true });
  writeFileSync(
    path.join(baseModDir, "migration.sql"),
    `SET lock_timeout = '5s';\nALTER TABLE "User" ADD COLUMN "u1" TEXT;\n`,
  );
  writeFileSync(
    path.join(baseRenDir, "migration.sql"),
    `SET lock_timeout = '5s';\nALTER TABLE "User" ADD COLUMN "u2" TEXT;\n`,
  );
  writeFileSync(
    path.join(baseDelDir, "migration.sql"),
    `SET lock_timeout = '5s';\nALTER TABLE "User" ADD COLUMN "u3" TEXT;\n`,
  );
  git(["add", "."]);
  git(["commit", "-m", "base unicode"]);
  const baseSha = git(["rev-parse", "HEAD"]);

  // A: Add unsafe Chinese-named migration -> must lint and fail!
  const addDir = path.join(repoDir, "prisma/migrations/20261226_测试");
  mkdirSync(addDir, { recursive: true });
  writeFileSync(
    path.join(addDir, "migration.sql"),
    `ALTER TABLE "User" DROP COLUMN "x";\n`,
  );
  git(["add", "."]);
  git(["commit", "-m", "add unsafe unicode migration"]);
  const addRes = spawnSync(
    process.execPath,
    [scriptPath, "--base-ref", baseSha],
    { cwd: repoDir, encoding: "utf8" },
  );
  assert.equal(addRes.status, 1);
  assert.match(addRes.stderr, /DESTRUCTIVE_DDL/);

  // Fix added migration to safe SQL so subsequent checks isolate M, R, D
  writeFileSync(
    path.join(addDir, "migration.sql"),
    `SET lock_timeout = '5s';\nALTER TABLE "User" ADD COLUMN "ok" TEXT;\n`,
  );
  // M: Modify existing Chinese-named migration
  writeFileSync(
    path.join(baseModDir, "migration.sql"),
    `SET lock_timeout = '5s';\nALTER TABLE "User" ADD COLUMN "u1" TEXT;\n-- edited\n`,
  );
  git(["add", "."]);
  git(["commit", "-m", "modify unicode migration"]);
  const modRes = spawnSync(
    process.execPath,
    [scriptPath, "--base-ref", baseSha],
    { cwd: repoDir, encoding: "utf8" },
  );
  assert.equal(modRes.status, 1);
  assert.match(modRes.stderr, /IMMUTABLE_MIGRATION_HISTORY/);
  assert.match(modRes.stderr, /modified/);

  // R: Rename existing Chinese-named migration
  writeFileSync(
    path.join(baseModDir, "migration.sql"),
    `SET lock_timeout = '5s';\nALTER TABLE "User" ADD COLUMN "u1" TEXT;\n`,
  );
  const renDestDir = path.join(repoDir, "prisma/migrations/20261224_改名后");
  mkdirSync(renDestDir, { recursive: true });
  git([
    "mv",
    "prisma/migrations/20261224_改名前/migration.sql",
    "prisma/migrations/20261224_改名后/migration.sql",
  ]);
  git(["add", "."]);
  git(["commit", "-m", "rename unicode migration"]);
  const renRes = spawnSync(
    process.execPath,
    [scriptPath, "--base-ref", baseSha],
    { cwd: repoDir, encoding: "utf8" },
  );
  assert.equal(renRes.status, 1);
  assert.match(renRes.stderr, /IMMUTABLE_MIGRATION_HISTORY/);
  assert.match(renRes.stderr, /renamed/);

  // D: Delete existing Chinese-named migration
  git(["rm", "prisma/migrations/20261223_删除/migration.sql"]);
  git(["commit", "-m", "delete unicode migration"]);
  const delRes = spawnSync(
    process.execPath,
    [scriptPath, "--base-ref", baseSha],
    { cwd: repoDir, encoding: "utf8" },
  );
  assert.equal(delRes.status, 1);
  assert.match(delRes.stderr, /IMMUTABLE_MIGRATION_HISTORY/);
  assert.match(delRes.stderr, /deleted/);
});

test("M5: --base-ref reads committed HEAD blobs instead of dirty working-tree files", (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "shbs-head-blob-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const repoDir = path.join(dir, "repo");
  const git = (args) => {
    const res = spawnSync("git", args, { cwd: repoDir, encoding: "utf8" });
    assert.equal(res.status, 0, `git ${args.join(" ")} failed: ${res.stderr}`);
    return res.stdout.trim();
  };
  spawnSync("git", ["init", repoDir], { encoding: "utf8" });
  git(["config", "user.email", "test@example.invalid"]);
  git(["config", "user.name", "Test"]);

  const initDir = path.join(repoDir, "prisma/migrations/20260101_init");
  mkdirSync(initDir, { recursive: true });
  writeFileSync(
    path.join(initDir, "migration.sql"),
    `SET lock_timeout = '5s';\nCREATE TABLE "Init" ("id" TEXT PRIMARY KEY);\n`,
  );
  git(["add", "."]);
  git(["commit", "-m", "base"]);
  const baseSha = git(["rev-parse", "HEAD"]);

  // Commit unsafe SQL at HEAD
  const newMigDir = path.join(repoDir, "prisma/migrations/20260102_unsafe");
  mkdirSync(newMigDir, { recursive: true });
  const newMigPath = path.join(newMigDir, "migration.sql");
  writeFileSync(newMigPath, `ALTER TABLE "User" DROP COLUMN "committedUnsafe";\n`);
  git(["add", "."]);
  git(["commit", "-m", "commit unsafe sql"]);

  // Overwrite working-tree file with safe SQL (uncommitted)
  writeFileSync(
    newMigPath,
    `SET lock_timeout = '5s';\nALTER TABLE "User" ADD COLUMN "workingTreeSafe" TEXT;\n`,
  );

  const res = spawnSync(
    process.execPath,
    [scriptPath, "--base-ref", baseSha],
    { cwd: repoDir, encoding: "utf8" },
  );
  assert.equal(res.status, 1, `Expected HEAD blob check to fail, got stdout=${res.stdout} stderr=${res.stderr}`);
  assert.match(res.stderr, /DESTRUCTIVE_DDL/);
  assert.match(res.stderr, /MISSING_LOCK_TIMEOUT/);
});

test("Loop 2 B1: TEMP tables and SET search_path never exempt existing permanent tables", () => {
  // TEMP table must NOT exempt explicit public.t for DROP, TRUNCATE, or CREATE INDEX
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = '5s';\nCREATE TEMP TABLE t(x int);\nDROP TABLE public.t;`,
      "l2-b1-temp-drop-public.sql",
    ).map((v) => v.rule),
    ["DESTRUCTIVE_DDL"],
  );
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = '5s';\nCREATE TEMP TABLE t(x int);\nTRUNCATE public.t;`,
      "l2-b1-temp-truncate-public.sql",
    ).map((v) => v.rule),
    ["BLOCKING_MAINTENANCE_OR_LOCK"],
  );
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = '5s';\nCREATE TEMP TABLE t(x int);\nCREATE INDEX i ON public.t(x);`,
      "l2-b1-temp-index-public.sql",
    ).map((v) => v.rule),
    ["NON_CONCURRENT_INDEX"],
  );

  // Valid TEMP table operations (unqualified and explicit pg_temp.t)
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = '5s';\nCREATE TEMP TABLE t(x int);\nDROP TABLE t;`,
      "l2-b1-temp-drop-unqual.sql",
    ),
    [],
  );
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = '5s';\nCREATE TEMP TABLE t(x int);\nDROP TABLE pg_temp.t;`,
      "l2-b1-temp-drop-pgtemp.sql",
    ),
    [],
  );
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = '5s';\nCREATE TEMPORARY TABLE t(x int);\nCREATE INDEX i ON t(x);\nDROP INDEX public.i;`,
      "l2-b1-temp-index-drop-public.sql",
    ).map((v) => v.rule),
    ["NON_CONCURRENT_DROP_INDEX"],
  );

  // SET search_path isolates unqualified CREATE TABLE from public.t
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = '5s';\nSET search_path TO staging;\nCREATE TABLE t(x int);\nDROP TABLE public.t;`,
      "l2-b1-search-path-public.sql",
    ).map((v) => v.rule),
    ["DESTRUCTIVE_DDL"],
  );
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = '5s';\nSET search_path = staging, public;\nCREATE TABLE t(x int);\nDROP TABLE t;`,
      "l2-b1-search-path-same.sql",
    ),
    [],
  );
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = '5s';\nSET search_path = staging, public;\nCREATE TABLE t(x int);\nDROP TABLE staging.t;`,
      "l2-b1-search-path-explicit.sql",
    ),
    [],
  );
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = '5s';\nSET search_path = staging;\nCREATE TABLE t(x int);\nRESET search_path;\nDROP TABLE t;`,
      "l2-b1-search-path-reset.sql",
    ).map((v) => v.rule),
    ["DESTRUCTIVE_DDL"],
  );
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = '5s';\nBEGIN;\nSET LOCAL search_path TO staging;\nCREATE TABLE t(x int);\nCOMMIT;\nDROP TABLE t;`,
      "l2-b1-search-path-local-expire.sql",
    ).map((v) => v.rule),
    ["DESTRUCTIVE_DDL"],
  );
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = '5s';\nSET search_path = '';\nCREATE TABLE t(x int);\nDROP TABLE t;`,
      "l2-b1-search-path-empty.sql",
    ).map((v) => v.rule),
    ["DESTRUCTIVE_DDL"],
  );
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = '5s';\nBEGIN;\nSAVEPOINT sp1;\nSET LOCAL search_path TO staging;\nROLLBACK TO SAVEPOINT sp1;\nCREATE TABLE t(x int);\nDROP TABLE public.t;\nCOMMIT;`,
      "l2-b1-search-path-savepoint.sql",
    ),
    [],
  );
});

test("Loop 2 H1: quoted uppercase GUC parameter names are ASCII-folded for SET and RESET", () => {
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = '5s';\nSET "LOCK_TIMEOUT" = 0;\nALTER TABLE "User" ADD COLUMN "a" TEXT;`,
      "l2-h1-quoted-upper-zero.sql",
    ).map((v) => v.rule),
    ["UNSAFE_TIMEOUT_OVERRIDE", "MISSING_LOCK_TIMEOUT"],
  );

  assert.deepEqual(
    lintMigrationSql(
      `SET "LOCK_TIMEOUT" = '2s';\nALTER TABLE "User" ADD COLUMN "a" TEXT;`,
      "l2-h1-quoted-upper-pos.sql",
    ),
    [],
  );

  assert.deepEqual(
    lintMigrationSql(
      `SET "LOCK_TIMEOUT" = '2s';\nRESET "LOCK_TIMEOUT";\nALTER TABLE "User" ADD COLUMN "a" TEXT;`,
      "l2-h1-quoted-upper-reset.sql",
    ).map((v) => v.rule),
    ["MISSING_LOCK_TIMEOUT"],
  );

  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = '5s';\nSET "SEARCH_PATH" = staging;\nCREATE TABLE t(x int);\nDROP TABLE public.t;`,
      "l2-h1-quoted-upper-sp.sql",
    ).map((v) => v.rule),
    ["DESTRUCTIVE_DDL"],
  );
});

test("Loop 2 H2: set_config tracks timeouts and search_path (including zero, positive, local, and unknown values)", () => {
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = '5s';\nBEGIN;\nSELECT pg_catalog.set_config('lock_timeout', '0', true);\nALTER TABLE "User" ADD COLUMN "a" TEXT;\nCOMMIT;`,
      "l2-h2-set-config-local-zero.sql",
    ).map((v) => v.rule),
    ["UNSAFE_TIMEOUT_OVERRIDE", "MISSING_LOCK_TIMEOUT"],
  );

  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = '5s';\nSELECT pg_catalog.set_config('lock_timeout', '0', true);`,
      "l2-h2-set-config-local-outside-tx.sql",
    ).map((v) => v.rule),
    ["SET_LOCAL_OUTSIDE_TX", "UNSAFE_TIMEOUT_OVERRIDE"],
  );

  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = '5s';\nSELECT set_config('lock_timeout', '0', false);\nALTER TABLE "User" ADD COLUMN "a" TEXT;`,
      "l2-h2-set-config-session-zero.sql",
    ).map((v) => v.rule),
    ["UNSAFE_TIMEOUT_OVERRIDE", "MISSING_LOCK_TIMEOUT"],
  );

  assert.deepEqual(
    lintMigrationSql(
      `SELECT set_config('lock_timeout', '2s', false);\nALTER TABLE "User" ADD COLUMN "a" TEXT;`,
      "l2-h2-set-config-positive.sql",
    ),
    [],
  );

  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = '5s';\nSELECT set_config('lock_timeout', current_setting('statement_timeout'), false);\nALTER TABLE "User" ADD COLUMN "a" TEXT;`,
      "l2-h2-set-config-unknown.sql",
    ).map((v) => v.rule),
    ["MISSING_LOCK_TIMEOUT"],
  );

  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = '5s';\nSELECT "pg_catalog"."set_config"('LOCK_TIMEOUT', '', 'f');\nALTER TABLE "User" ADD COLUMN "a" TEXT;`,
      "l2-h2-set-config-empty.sql",
    ).map((v) => v.rule),
    ["UNSAFE_TIMEOUT_OVERRIDE", "MISSING_LOCK_TIMEOUT"],
  );

  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = '5s';\nSELECT set_config('search_path', 'staging', false);\nCREATE TABLE t(x int);\nDROP TABLE public.t;`,
      "l2-h2-set-config-search-path.sql",
    ).map((v) => v.rule),
    ["DESTRUCTIVE_DDL"],
  );
});

test("Loop 2 H3: same-statement and same-transaction VALIDATE CONSTRAINT under stronger lock", () => {
  // Same-statement ADD CONSTRAINT ... NOT VALID + VALIDATE CONSTRAINT
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = '5s';\nALTER TABLE t ADD CONSTRAINT c CHECK (x IS NOT NULL) NOT VALID, VALIDATE CONSTRAINT c;`,
      "l2-h3-same-stmt-add-validate.sql",
    ).map((v) => v.rule),
    ["UNVALIDATED_CONSTRAINT"],
  );

  // Same-statement ADD COLUMN + VALIDATE CONSTRAINT
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = '5s';\nALTER TABLE t ADD COLUMN y int, VALIDATE CONSTRAINT c;`,
      "l2-h3-same-stmt-col-validate.sql",
    ).map((v) => v.rule),
    ["UNVALIDATED_CONSTRAINT"],
  );

  // Multi-statement same-transaction ADD COLUMN then VALIDATE CONSTRAINT
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = '5s';\nBEGIN;\nALTER TABLE t ADD COLUMN y int;\nALTER TABLE t VALIDATE CONSTRAINT c;\nCOMMIT;`,
      "l2-h3-same-tx-col-validate.sql",
    ).map((v) => v.rule),
    ["UNVALIDATED_CONSTRAINT"],
  );

  // Standalone VALIDATE CONSTRAINT (and standalone in its own tx) passes cleanly
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = '5s';\nALTER TABLE t VALIDATE CONSTRAINT c;`,
      "l2-h3-standalone-validate.sql",
    ),
    [],
  );
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = '5s';\nBEGIN;\nALTER TABLE t VALIDATE CONSTRAINT c;\nCOMMIT;`,
      "l2-h3-standalone-tx-validate.sql",
    ),
    [],
  );

  // Subtransaction lock released on ROLLBACK TO SAVEPOINT allows subsequent VALIDATE
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = '5s';\nBEGIN;\nSAVEPOINT sp1;\nALTER TABLE t ADD COLUMN y int;\nROLLBACK TO SAVEPOINT sp1;\nALTER TABLE t VALIDATE CONSTRAINT c;\nCOMMIT;`,
      "l2-h3-savepoint-release-lock.sql",
    ),
    [],
  );
});

test("Loop 2 H4: NOT VALID inside CHECK (...) expression does not defeat UNVALIDATED_CONSTRAINT", () => {
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = '5s';\nALTER TABLE t ADD CONSTRAINT c CHECK (NOT valid OR x > 0);`,
      "l2-h4-check-not-valid-expr.sql",
    ).map((v) => v.rule),
    ["UNVALIDATED_CONSTRAINT"],
  );

  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = '5s';\nALTER TABLE t ADD CONSTRAINT c CHECK (NOT valid OR x > 0) NOT VALID;`,
      "l2-h4-check-not-valid-ok.sql",
    ),
    [],
  );
});

test("Loop 2 H5: PostgreSQL Unicode-delimited identifiers U&\"...\" with optional UESCAPE", () => {
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = '5s';\nALTER TABLE U&"t" DROP COLUMN x;`,
      "l2-h5-uident-alter.sql",
    ).map((v) => v.rule),
    ["DESTRUCTIVE_DDL"],
  );

  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = '5s';\nCREATE INDEX i ON U&"t"(x);`,
      "l2-h5-uident-index.sql",
    ).map((v) => v.rule),
    ["NON_CONCURRENT_INDEX"],
  );

  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = '5s';\nALTER TABLE U&"t" UESCAPE '#' DROP COLUMN x;`,
      "l2-h5-uident-uescape.sql",
    ).map((v) => v.rule),
    ["DESTRUCTIVE_DDL"],
  );

  // Decoded U&"\0074" and U&"#0074" UESCAPE '#' match "t" / t
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = '5s';\nCREATE TABLE U&"\\0074"(x int);\nDROP TABLE t;`,
      "l2-h5-uident-decode-match.sql",
    ),
    [],
  );
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = '5s';\nCREATE TABLE U&"#0074" UESCAPE '#'(x int);\nDROP TABLE t;`,
      "l2-h5-uident-uescape-decode-match.sql",
    ),
    [],
  );

  // Malformed Unicode escape fails closed and still flags DDL
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = '5s';\nALTER TABLE U&"t\\xyz" DROP COLUMN x;`,
      "l2-h5-uident-malformed.sql",
    ).map((v) => v.rule),
    ["DESTRUCTIVE_DDL"],
  );
});

test("Loop 2 H6: immediately-executed DO blocks are linted with ordinary migration rules", () => {
  assert.deepEqual(
    lintMigrationSql(
      `DO $$ BEGIN ALTER TABLE t DROP COLUMN x; END $$;`,
      "l2-h6-do-drop-col-no-timeout.sql",
    ).map((v) => v.rule),
    ["MISSING_LOCK_TIMEOUT", "DESTRUCTIVE_DDL"],
  );

  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = '5s';\nDO $$ BEGIN ALTER TABLE t DROP COLUMN x; END $$;`,
      "l2-h6-do-drop-col.sql",
    ).map((v) => v.rule),
    ["DESTRUCTIVE_DDL"],
  );

  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = '5s';\nDO $$ BEGIN CREATE INDEX i ON t(x); END $$;`,
      "l2-h6-do-create-index.sql",
    ).map((v) => v.rule),
    ["NON_CONCURRENT_INDEX"],
  );

  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = '5s';\nDO $$ BEGIN DROP TABLE t; END $$;`,
      "l2-h6-do-drop-table.sql",
    ).map((v) => v.rule),
    ["DESTRUCTIVE_DDL"],
  );

  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = '5s';\nDO $$ BEGIN EXECUTE 'ALTER TABLE t DROP COLUMN x'; END $$;`,
      "l2-h6-do-static-execute.sql",
    ).map((v) => v.rule),
    ["DESTRUCTIVE_DDL"],
  );

  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = '5s';\nDO $$ BEGIN EXECUTE format('DROP TABLE %I', 't'); END $$;`,
      "l2-h6-do-dynamic-execute.sql",
    ).map((v) => v.rule),
    ["DESTRUCTIVE_DDL"],
  );

  // Safe DO block passes cleanly
  assert.deepEqual(
    lintMigrationSql(
      `DO $$ BEGIN RAISE NOTICE 'ok'; END $$;`,
      "l2-h6-do-safe.sql",
    ),
    [],
  );
});

test("Loop 2 H7 + M3: enum U&'...' strings, typed constants, array casts, parenthesized casts, and DO block precision", () => {
  // U&'n\0065w'::mood and UESCAPE
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = '5s';\nBEGIN;\nALTER TYPE mood ADD VALUE 'new';\nSELECT U&'n\\0065w'::mood;\nCOMMIT;`,
      "l2-h7-unicode-str-cast.sql",
    ).map((v) => v.rule),
    ["ENUM_ADD_VALUE_IN_EXPLICIT_TX"],
  );
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = '5s';\nBEGIN;\nALTER TYPE mood ADD VALUE 'new';\nSELECT U&'n#0065w' UESCAPE '#'::mood;\nCOMMIT;`,
      "l2-h7-unicode-str-uescape-cast.sql",
    ).map((v) => v.rule),
    ["ENUM_ADD_VALUE_IN_EXPLICIT_TX"],
  );

  // Typed constants: mood 'new' & public.mood 'new' flagged; mood 'old' safe
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = '5s';\nBEGIN;\nALTER TYPE mood ADD VALUE 'new';\nSELECT mood 'new';\nCOMMIT;`,
      "l2-h7-typed-const-new.sql",
    ).map((v) => v.rule),
    ["ENUM_ADD_VALUE_IN_EXPLICIT_TX"],
  );
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = '5s';\nBEGIN;\nALTER TYPE mood ADD VALUE 'new';\nSELECT public.mood 'new';\nCOMMIT;`,
      "l2-h7-typed-const-qualified.sql",
    ).map((v) => v.rule),
    ["ENUM_ADD_VALUE_IN_EXPLICIT_TX"],
  );
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = '5s';\nBEGIN;\nALTER TYPE mood ADD VALUE 'new';\nSELECT mood 'old';\nCOMMIT;`,
      "l2-h7-typed-const-old.sql",
    ),
    [],
  );

  // Enum array casts: '{new}'::mood[] and ARRAY['new']::mood[] flagged; '{old}'::mood[] and ARRAY['old']::mood[] safe
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = '5s';\nBEGIN;\nALTER TYPE mood ADD VALUE 'new';\nSELECT '{new}'::mood[];\nCOMMIT;`,
      "l2-h7-array-lit-new.sql",
    ).map((v) => v.rule),
    ["ENUM_ADD_VALUE_IN_EXPLICIT_TX"],
  );
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = '5s';\nBEGIN;\nALTER TYPE mood ADD VALUE 'new';\nSELECT ARRAY['new']::mood[];\nCOMMIT;`,
      "l2-h7-array-ctor-new.sql",
    ).map((v) => v.rule),
    ["ENUM_ADD_VALUE_IN_EXPLICIT_TX"],
  );
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = '5s';\nBEGIN;\nALTER TYPE mood ADD VALUE 'new';\nSELECT CAST('{new}' AS mood[]);\nCOMMIT;`,
      "l2-h7-array-sql-cast-new.sql",
    ).map((v) => v.rule),
    ["ENUM_ADD_VALUE_IN_EXPLICIT_TX"],
  );
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = '5s';\nBEGIN;\nALTER TYPE mood ADD VALUE 'new';\nSELECT '{old}'::mood[];\nSELECT ARRAY['old']::mood[];\nCOMMIT;`,
      "l2-h7-array-old.sql",
    ),
    [],
  );

  // M3: Parenthesized casts ('old')::mood must NOT false-positive, while ('new')::mood MUST flag
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = '5s';\nBEGIN;\nALTER TYPE mood ADD VALUE 'new';\nSELECT ('old')::mood;\nCOMMIT;`,
      "l2-m3-paren-old.sql",
    ),
    [],
  );
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = '5s';\nBEGIN;\nALTER TYPE mood ADD VALUE 'new';\nSELECT ('new')::mood;\nCOMMIT;`,
      "l2-m3-paren-new.sql",
    ).map((v) => v.rule),
    ["ENUM_ADD_VALUE_IN_EXPLICIT_TX"],
  );
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = '5s';\nBEGIN;\nALTER TYPE mood ADD VALUE 'new';\nSELECT lower('old')::mood;\nCOMMIT;`,
      "l2-m3-func-cast.sql",
    ).map((v) => v.rule),
    ["ENUM_ADD_VALUE_IN_EXPLICIT_TX"],
  );

  // M3: DO block with RAISE NOTICE 'new' must NOT false-positive, while PERFORM 'new'::mood MUST flag
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = '5s';\nBEGIN;\nALTER TYPE mood ADD VALUE 'new';\nDO $$ BEGIN RAISE NOTICE 'new'; END $$;\nCOMMIT;`,
      "l2-m3-do-raise-safe.sql",
    ),
    [],
  );
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = '5s';\nBEGIN;\nALTER TYPE mood ADD VALUE 'new';\nDO $$ BEGIN PERFORM 'new'::mood; END $$;\nCOMMIT;`,
      "l2-m3-do-perform-bad.sql",
    ).map((v) => v.rule),
    ["ENUM_ADD_VALUE_IN_EXPLICIT_TX"],
  );
});

test("Loop 2 M1 + M2: PG 16 fractional timeout rounding (999us -> 1ms) and random_normal volatile built-in", () => {
  // M1: <= 500us rounds to 0ms (zero), > 500us (e.g. 501us, 999us, 1ms) rounds to >= 1ms (positive)
  for (const zeroDur of ["1us", "499us", "500us"]) {
    assert.deepEqual(
      lintMigrationSql(
        `SET lock_timeout = '${zeroDur}';\nALTER TABLE "User" ADD COLUMN "a" TEXT;`,
        `l2-m1-zero-${zeroDur}.sql`,
      ).map((v) => v.rule),
      ["UNSAFE_TIMEOUT_OVERRIDE", "MISSING_LOCK_TIMEOUT"],
      zeroDur,
    );
  }
  for (const posDur of ["501us", "999us", "1ms"]) {
    assert.deepEqual(
      lintMigrationSql(
        `SET lock_timeout = '${posDur}';\nALTER TABLE "User" ADD COLUMN "a" TEXT;`,
        `l2-m1-pos-${posDur}.sql`,
      ),
      [],
      posDur,
    );
  }

  // M2: random_normal (unqualified, schema-qualified, and quoted)
  const randomNormalSql = `
SET lock_timeout = '5s';
ALTER TABLE "User" ADD COLUMN "rn1" DOUBLE PRECISION DEFAULT random_normal(0, 1);
ALTER TABLE "User" ADD COLUMN "rn2" DOUBLE PRECISION DEFAULT pg_catalog.random_normal(0, 1);
ALTER TABLE "User" ADD COLUMN "rn3" DOUBLE PRECISION DEFAULT "pg_catalog"."random_normal"(0, 1);
`;
  assert.deepEqual(
    lintMigrationSql(randomNormalSql, "l2-m2-random-normal.sql").map(
      (v) => v.rule,
    ),
    [
      "VOLATILE_COLUMN_DEFAULT",
      "VOLATILE_COLUMN_DEFAULT",
      "VOLATILE_COLUMN_DEFAULT",
    ],
  );
});

test("Loop 2 M4: --base-ref rejects symlink (non-regular mode 120000) migration files with INVALID_MIGRATION_FILE", (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), "shbs-symlink-git-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const repoDir = path.join(dir, "repo");
  const git = (args, opts = {}) => {
    const res = spawnSync("git", args, {
      cwd: repoDir,
      encoding: "utf8",
      ...opts,
    });
    assert.equal(res.status, 0, `git ${args.join(" ")} failed: ${res.stderr}`);
    return res.stdout.trim();
  };
  spawnSync("git", ["init", repoDir], { encoding: "utf8" });
  git(["config", "user.email", "test@example.invalid"]);
  git(["config", "user.name", "Test"]);

  const initDir = path.join(repoDir, "prisma/migrations/20260101_init");
  mkdirSync(initDir, { recursive: true });
  writeFileSync(
    path.join(initDir, "migration.sql"),
    `SET lock_timeout = '5s';\nCREATE TABLE "Init" ("id" TEXT PRIMARY KEY);\n`,
  );
  git(["add", "."]);
  git(["commit", "-m", "base"]);
  const baseSha = git(["rev-parse", "HEAD"]);

  // Stage a symlink entry (mode 120000) directly in the git index so it works
  // identically on Windows and Linux without requiring OS symlink privileges.
  const targetBlob = git(["hash-object", "-w", "--stdin"], {
    input: "../body.txt",
  });
  git([
    "update-index",
    "--add",
    "--cacheinfo",
    `120000,${targetBlob},prisma/migrations/001/migration.sql`,
  ]);
  git(["commit", "-m", "add symlink migration"]);

  const res = spawnSync(
    process.execPath,
    [scriptPath, "--base-ref", baseSha],
    { cwd: repoDir, encoding: "utf8" },
  );
  assert.equal(
    res.status,
    1,
    `Expected symlink migration to fail, got stdout=${res.stdout} stderr=${res.stderr}`,
  );
  assert.match(res.stderr, /INVALID_MIGRATION_FILE/);
});

test("Loop 3 B1: ON COMMIT DROP temp tables, dropped tables/indexes, dependent indexes, and savepoint restoration", () => {
  // (a) ON COMMIT DROP temp table is gone after COMMIT -> DROP TABLE t hits existing permanent public.t
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = 1000;\nBEGIN;\nCREATE TEMP TABLE t(id int) ON COMMIT DROP;\nCOMMIT;\nDROP TABLE t;`,
      "l3-b1-on-commit-drop.sql",
    ).map((v) => v.rule),
    ["DESTRUCTIVE_DDL"],
  );
  // ON COMMIT DROP via CREATE TEMP TABLE ... ON COMMIT DROP AS ...
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = 1000;\nBEGIN;\nCREATE TEMP TABLE t ON COMMIT DROP AS SELECT 1 AS id;\nCOMMIT AND CHAIN;\nDROP TABLE t;\nCOMMIT;`,
      "l3-b1-on-commit-drop-as-chain.sql",
    ).map((v) => v.rule),
    ["DESTRUCTIVE_DDL"],
  );
  // Standalone ON COMMIT DROP (implicit tx commits immediately)
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = 1000;\nCREATE TEMP TABLE t(id int) ON COMMIT DROP;\nDROP TABLE t;`,
      "l3-b1-on-commit-drop-standalone.sql",
    ).map((v) => v.rule),
    ["DESTRUCTIVE_DDL"],
  );
  // ON COMMIT DELETE ROWS survives COMMIT -> still exempted
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = 1000;\nBEGIN;\nCREATE TEMP TABLE t(id int) ON COMMIT DELETE ROWS;\nCOMMIT;\nDROP TABLE t;`,
      "l3-b1-on-commit-delete-rows.sql",
    ),
    [],
  );

  // (b) Explicitly dropping temp table retires exemption -> second DROP TABLE t flags DESTRUCTIVE_DDL
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = 1000;\nCREATE TEMP TABLE t(id int);\nDROP TABLE t;\nDROP TABLE t;`,
      "l3-b1-double-drop-temp.sql",
    ).map((v) => v.rule),
    ["DESTRUCTIVE_DDL"],
  );
  // Same for permanent created table dropped twice
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = 1000;\nCREATE TABLE t(id int);\nDROP TABLE t;\nDROP TABLE t;`,
      "l3-b1-double-drop-perm.sql",
    ).map((v) => v.rule),
    ["DESTRUCTIVE_DDL"],
  );

  // (c) SAVEPOINT / ROLLBACK TO SAVEPOINT restores a temp table dropped after savepoint
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = 1000;\nCREATE TEMP TABLE t(id int);\nBEGIN;\nSAVEPOINT sp1;\nDROP TABLE t;\nROLLBACK TO SAVEPOINT sp1;\nDROP TABLE t;\nCOMMIT;`,
      "l3-b1-savepoint-restore.sql",
    ),
    [],
  );
  // And after that restored drop is committed, a subsequent DROP TABLE t flags DESTRUCTIVE_DDL
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = 1000;\nCREATE TEMP TABLE t(id int);\nBEGIN;\nSAVEPOINT sp1;\nDROP TABLE t;\nROLLBACK TO SAVEPOINT sp1;\nDROP TABLE t;\nCOMMIT;\nDROP TABLE t;`,
      "l3-b1-savepoint-restore-then-second-drop.sql",
    ).map((v) => v.rule),
    ["DESTRUCTIVE_DDL"],
  );
  // Full ROLLBACK also restores a committed temp table dropped inside the rolled-back tx
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = 1000;\nCREATE TEMP TABLE t(id int);\nBEGIN;\nDROP TABLE t;\nROLLBACK;\nDROP TABLE t;`,
      "l3-b1-rollback-restore.sql",
    ),
    [],
  );

  // (d) Dependent indexes on dropped or ON COMMIT DROP tables are retired
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = 1000;\nBEGIN;\nCREATE TEMP TABLE t(id int) ON COMMIT DROP;\nCREATE INDEX idx_t ON t(id);\nCOMMIT;\nDROP INDEX idx_t;`,
      "l3-b1-dep-index-on-commit-drop.sql",
    ).map((v) => v.rule),
    ["NON_CONCURRENT_DROP_INDEX"],
  );
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = 1000;\nCREATE TEMP TABLE t(id int);\nCREATE INDEX idx_t ON t(id);\nDROP TABLE t;\nDROP INDEX idx_t;`,
      "l3-b1-dep-index-dropped-table.sql",
    ).map((v) => v.rule),
    ["NON_CONCURRENT_DROP_INDEX"],
  );
  // Explicitly dropped index is retired -> second DROP INDEX flags NON_CONCURRENT_DROP_INDEX
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = 1000;\nCREATE TABLE t(id int);\nCREATE INDEX idx_t ON t(id);\nDROP INDEX idx_t;\nDROP INDEX idx_t;`,
      "l3-b1-double-drop-index.sql",
    ).map((v) => v.rule),
    ["NON_CONCURRENT_DROP_INDEX"],
  );
});

test("Loop 3 B2: conditional DO statements never grant unconditional exemptions and propagate hazards", () => {
  // Conditional CREATE TABLE inside IF false THEN ... END IF must NOT exempt subsequent DROP TABLE
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = 1000;\nDO $$ BEGIN\n  IF false THEN CREATE TABLE t(id int); END IF;\nEND $$;\nDROP TABLE t;`,
      "l3-b2-cond-create-table.sql",
    ).map((v) => v.rule),
    ["DESTRUCTIVE_DDL"],
  );
  // Same-branch sequential CREATE TABLE + DROP TABLE is still exempted, but outer DROP TABLE is flagged
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = 1000;\nDO $$ BEGIN\n  IF true THEN\n    CREATE TABLE tmp_local(id int);\n    DROP TABLE tmp_local;\n  END IF;\n  DROP TABLE tmp_local;\nEND $$;`,
      "l3-b2-same-branch-vs-outer.sql",
    ).map((v) => v.rule),
    ["DESTRUCTIVE_DDL"],
  );
  // Sibling ELSE branch does NOT inherit IF branch's CREATE TABLE
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = 1000;\nDO $$ BEGIN\n  IF true THEN\n    CREATE TABLE tmp_branch(id int);\n  ELSE\n    DROP TABLE tmp_branch;\n  END IF;\nEND $$;`,
      "l3-b2-else-isolated.sql",
    ).map((v) => v.rule),
    ["DESTRUCTIVE_DDL"],
  );
  // Conditional SET lock_timeout inside IF does NOT establish protection after END IF
  assert.deepEqual(
    lintMigrationSql(
      `DO $$ BEGIN\n  IF false THEN SET lock_timeout = '1s'; END IF;\n  ALTER TABLE t ADD COLUMN x int;\nEND $$;`,
      "l3-b2-cond-set-lock-timeout.sql",
    ).map((v) => v.rule),
    ["MISSING_LOCK_TIMEOUT"],
  );
  // Conditional SET lock_timeout = 0 propagates hazard to subsequent DDL after END IF
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = '1s';\nDO $$ BEGIN\n  IF true THEN SET lock_timeout = 0; END IF;\n  ALTER TABLE t ADD COLUMN x int;\nEND $$;`,
      "l3-b2-cond-zero-lock-timeout.sql",
    ).map((v) => v.rule),
    ["UNSAFE_TIMEOUT_OVERRIDE", "MISSING_LOCK_TIMEOUT"],
  );
  // Conditional DROP TABLE inside IF conservatively retires previously created table
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = '1s';\nCREATE TEMP TABLE t(id int);\nDO $$ BEGIN\n  IF true THEN DROP TABLE t; END IF;\nEND $$;\nDROP TABLE t;`,
      "l3-b2-cond-drop-temp.sql",
    ).map((v) => v.rule),
    ["DESTRUCTIVE_DDL"],
  );
  // Unconditional CREATE TABLE inside DO still exempts subsequent DROP TABLE
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = '1s';\nDO $$ BEGIN\n  CREATE TABLE t_uncond(id int);\nEND $$;\nDROP TABLE t_uncond;`,
      "l3-b2-uncond-create-safe.sql",
    ),
    [],
  );
});

test("Loop 3 H1: SET SCHEMA and dynamic/empty search_path pg_temp precedence", () => {
  // SET SCHEMA 'app' changes active schema just like SET search_path = 'app'
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = 1000;\nCREATE TABLE t(id int);\nSET SCHEMA 'app';\nDROP TABLE t;`,
      "l3-h1-set-schema.sql",
    ).map((v) => v.rule),
    ["DESTRUCTIVE_DDL"],
  );
  // SET LOCAL SCHEMA inside tx reverts on COMMIT
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = 1000;\nBEGIN;\nCREATE TABLE t(id int);\nSET LOCAL SCHEMA 'app';\nDROP TABLE t;\nCOMMIT;`,
      "l3-h1-set-local-schema.sql",
    ).map((v) => v.rule),
    ["DESTRUCTIVE_DDL"],
  );
  // Dynamic set_config('search_path', dynamic_expr, false) makes pg_temp precedence unknown -> unqualified DROP TABLE flags DESTRUCTIVE_DDL
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = 1000;\nCREATE TEMP TABLE t(id int);\nSELECT set_config('search_path', current_setting('search_path'), false);\nDROP TABLE t;`,
      "l3-h1-dynamic-search-path-temp.sql",
    ).map((v) => v.rule),
    ["DESTRUCTIVE_DDL"],
  );
  // Empty search_path also conservatively clears pgTempFirst
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = 1000;\nCREATE TEMP TABLE t(id int);\nSET search_path = '';\nDROP TABLE t;`,
      "l3-h1-empty-search-path-temp.sql",
    ).map((v) => v.rule),
    ["DESTRUCTIVE_DDL"],
  );
});

test("Loop 3 H2: sound set_config evaluation (WHERE/filtered SELECT, trailing expr after ::cast, nested calls)", () => {
  // 1. Filtered SELECT ... WHERE false must NOT grant positive lock_timeout
  assert.deepEqual(
    lintMigrationSql(
      `SELECT set_config('lock_timeout', '1s', false) WHERE false;\nALTER TABLE t ADD COLUMN x int;`,
      "l3-h2-where-false.sql",
    ).map((v) => v.rule),
    ["MISSING_LOCK_TIMEOUT"],
  );
  assert.deepEqual(
    lintMigrationSql(
      `SELECT CASE WHEN true THEN set_config('lock_timeout', '1s', false) END;\nALTER TABLE t ADD COLUMN x int;`,
      "l3-h2-case-set-config.sql",
    ).map((v) => v.rule),
    ["MISSING_LOCK_TIMEOUT"],
  );
  assert.deepEqual(
    lintMigrationSql(
      `SELECT COALESCE('a', set_config('lock_timeout', '1s', false));\nALTER TABLE t ADD COLUMN x int;`,
      "l3-h2-coalesce-set-config.sql",
    ).map((v) => v.rule),
    ["MISSING_LOCK_TIMEOUT"],
  );
  assert.deepEqual(
    lintMigrationSql(
      `SELECT set_config('lock_timeout', '1s', false) FROM existing_tbl;\nALTER TABLE t ADD COLUMN x int;`,
      "l3-h2-from-set-config.sql",
    ).map((v) => v.rule),
    ["MISSING_LOCK_TIMEOUT"],
  );

  // 2. Trailing expression after ::cast (`'1'::text || 'us'`) must NOT parse as `'1'`
  assert.deepEqual(
    lintMigrationSql(
      `SELECT set_config('lock_timeout', '1'::text || 'us', false);\nALTER TABLE t ADD COLUMN x int;`,
      "l3-h2-cast-concat.sql",
    ).map((v) => v.rule),
    ["MISSING_LOCK_TIMEOUT"],
  );
  assert.deepEqual(
    lintMigrationSql(
      `SELECT set_config('lock_timeout', CAST('1' AS text) || CAST('us' AS text), false);\nALTER TABLE t ADD COLUMN x int;`,
      "l3-h2-sql-cast-concat.sql",
    ).map((v) => v.rule),
    ["MISSING_LOCK_TIMEOUT"],
  );

  // 3. Nested set_config('lock_timeout', '0', false) inside outer set_config('application_name', ...) is discovered
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = '1s';\nSELECT set_config('application_name', set_config('lock_timeout', '0', false), false);\nALTER TABLE t ADD COLUMN x int;`,
      "l3-h2-nested-set-config.sql",
    ).map((v) => v.rule),
    ["UNSAFE_TIMEOUT_OVERRIDE", "MISSING_LOCK_TIMEOUT"],
  );

  // 4. Simple unconditional single-row SELECT set_config('lock_timeout', '1s', false) still works
  assert.deepEqual(
    lintMigrationSql(
      `SELECT set_config('lock_timeout', '1s', false);\nALTER TABLE t ADD COLUMN x int;`,
      "l3-h2-unconditional-ok.sql",
    ),
    [],
  );
  assert.deepEqual(
    lintMigrationSql(
      `SELECT set_config('lock_timeout', '1s'::text, false);\nALTER TABLE t ADD COLUMN x int;`,
      "l3-h2-unconditional-cast-ok.sql",
    ),
    [],
  );
});

test("Loop 3 H3: strong-lock classification for SET STORAGE, SET COMPRESSION, and FK parent locks", () => {
  // SET STORAGE EXTERNAL + VALIDATE CONSTRAINT holds ACCESS EXCLUSIVE across validation
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = '5s';\nALTER TABLE t ALTER COLUMN v SET STORAGE EXTERNAL, VALIDATE CONSTRAINT ck;`,
      "l3-h3-set-storage.sql",
    ).map((v) => v.rule),
    ["UNVALIDATED_CONSTRAINT"],
  );
  // SET COMPRESSION pglz + VALIDATE CONSTRAINT holds ACCESS EXCLUSIVE across validation
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = '5s';\nALTER TABLE t ALTER COLUMN v SET COMPRESSION pglz, VALIDATE CONSTRAINT ck;`,
      "l3-h3-set-compression.sql",
    ).map((v) => v.rule),
    ["UNVALIDATED_CONSTRAINT"],
  );
  // SET STATISTICS + VALIDATE CONSTRAINT remains SHARE UPDATE EXCLUSIVE only -> allowed
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = '5s';\nALTER TABLE t ALTER COLUMN v SET STATISTICS 500, VALIDATE CONSTRAINT ck;`,
      "l3-h3-set-statistics-ok.sql",
    ),
    [],
  );
  // CREATE TABLE child referencing existing parent t acquires SHARE ROW EXCLUSIVE on t across subsequent VALIDATE CONSTRAINT
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = '5s';\nBEGIN;\nCREATE TABLE child (x int REFERENCES t(id));\nALTER TABLE t VALIDATE CONSTRAINT ck;\nCOMMIT;`,
      "l3-h3-create-table-fk-parent.sql",
    ).map((v) => v.rule),
    ["UNVALIDATED_CONSTRAINT"],
  );
  // ALTER TABLE child ADD CONSTRAINT ... FOREIGN KEY REFERENCES t NOT VALID acquires SHARE ROW EXCLUSIVE on t
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = '5s';\nBEGIN;\nALTER TABLE child ADD CONSTRAINT fk FOREIGN KEY (x) REFERENCES t(id) NOT VALID;\nALTER TABLE t VALIDATE CONSTRAINT ck;\nCOMMIT;`,
      "l3-h3-alter-table-fk-parent.sql",
    ).map((v) => v.rule),
    ["UNVALIDATED_CONSTRAINT"],
  );
  // Even when child is newly created, adding FK referencing existing t locks t
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = '5s';\nBEGIN;\nCREATE TABLE child (id int);\nALTER TABLE child ADD COLUMN t_id int REFERENCES t(id);\nALTER TABLE t VALIDATE CONSTRAINT ck;\nCOMMIT;`,
      "l3-h3-new-child-fk-parent.sql",
    ).map((v) => v.rule),
    ["UNVALIDATED_CONSTRAINT"],
  );
});

test("Loop 3 H4: standalone DO enum usage, DECLARE/IF/WHILE conditions, enum array defaults, and newline string continuation", () => {
  // 1. Standalone DO block always runs in a transaction: ALTER TYPE ADD VALUE + usage inside same DO fails in PG
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = '5s';\nDO $$ BEGIN ALTER TYPE mood ADD VALUE 'new'; PERFORM 'new'::mood; END $$;`,
      "l3-h4-standalone-do-enum.sql",
    ).map((v) => v.rule),
    ["ENUM_ADD_VALUE_IN_EXPLICIT_TX"],
  );
  // Standalone DO commits when finished, so usage AFTER the standalone DO is safe
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = '5s';\nDO $$ BEGIN ALTER TYPE mood ADD VALUE 'new'; END $$;\nSELECT 'new'::mood;`,
      "l3-h4-after-standalone-do-ok.sql",
    ),
    [],
  );

  // 2. DECLARE initializers and IF/ELSIF/WHILE conditions inside DO blocks
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = '5s';\nBEGIN;\nALTER TYPE mood ADD VALUE 'new';\nDO $$ DECLARE v mood := 'new'; BEGIN NULL; END $$;\nCOMMIT;`,
      "l3-h4-declare-assign.sql",
    ).map((v) => v.rule),
    ["ENUM_ADD_VALUE_IN_EXPLICIT_TX"],
  );
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = '5s';\nBEGIN;\nALTER TYPE mood ADD VALUE 'new';\nDO $$ DECLARE v mood DEFAULT 'new'; BEGIN NULL; END $$;\nCOMMIT;`,
      "l3-h4-declare-default.sql",
    ).map((v) => v.rule),
    ["ENUM_ADD_VALUE_IN_EXPLICIT_TX"],
  );
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = '5s';\nBEGIN;\nALTER TYPE mood ADD VALUE 'new';\nDO $$ DECLARE v mood[] := '{new}'; BEGIN NULL; END $$;\nCOMMIT;`,
      "l3-h4-declare-array.sql",
    ).map((v) => v.rule),
    ["ENUM_ADD_VALUE_IN_EXPLICIT_TX"],
  );
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = '5s';\nBEGIN;\nALTER TYPE mood ADD VALUE 'new';\nDO $$ DECLARE v mood := 'old'; BEGIN NULL; END $$;\nCOMMIT;`,
      "l3-h4-declare-old-ok.sql",
    ),
    [],
  );
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = '5s';\nDO $$ BEGIN ALTER TYPE mood ADD VALUE 'new'; IF 'new'::mood IS NOT NULL THEN NULL; END IF; END $$;`,
      "l3-h4-if-cond-enum.sql",
    ).map((v) => v.rule),
    ["ENUM_ADD_VALUE_IN_EXPLICIT_TX"],
  );
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = '5s';\nDO $$ BEGIN ALTER TYPE mood ADD VALUE 'new'; WHILE 'new'::mood IS NOT NULL LOOP EXIT; END LOOP; END $$;`,
      "l3-h4-while-cond-enum.sql",
    ).map((v) => v.rule),
    ["ENUM_ADD_VALUE_IN_EXPLICIT_TX"],
  );

  // 3. Explicit-transaction enum array defaults in CREATE TABLE and ALTER TABLE ADD COLUMN
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = '5s';\nBEGIN;\nALTER TYPE mood ADD VALUE 'new';\nCREATE TABLE t (m mood[] DEFAULT '{new}');\nCOMMIT;`,
      "l3-h4-create-table-array-default.sql",
    ).map((v) => v.rule),
    ["ENUM_ADD_VALUE_IN_EXPLICIT_TX"],
  );
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = '5s';\nBEGIN;\nALTER TYPE mood ADD VALUE 'new';\nALTER TABLE t ADD COLUMN m mood[] DEFAULT '{new}';\nCOMMIT;`,
      "l3-h4-alter-add-col-array-default.sql",
    ).map((v) => v.rule),
    ["ENUM_ADD_VALUE_IN_EXPLICIT_TX"],
  );
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = '5s';\nBEGIN;\nALTER TYPE mood ADD VALUE 'new';\nALTER TABLE t ADD COLUMN m mood[] DEFAULT ARRAY['new']::mood[];\nCOMMIT;`,
      "l3-h4-alter-add-col-array-ctor-default.sql",
    ).map((v) => v.rule),
    ["ENUM_ADD_VALUE_IN_EXPLICIT_TX"],
  );
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = '5s';\nBEGIN;\nALTER TYPE mood ADD VALUE 'new';\nCREATE TABLE t (m mood[] DEFAULT '{old}');\nALTER TABLE t ADD COLUMN m2 mood[] DEFAULT ARRAY['old']::mood[];\nCOMMIT;`,
      "l3-h4-array-default-old-ok.sql",
    ),
    [],
  );

  // 4. SQL-standard newline-separated adjacent string literals (`'ne'\n'w'`)
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = '5s';\nBEGIN;\nALTER TYPE mood ADD VALUE 'new';\nSELECT 'ne'\n'w'::mood;\nCOMMIT;`,
      "l3-h4-newline-concat-cast.sql",
    ).map((v) => v.rule),
    ["ENUM_ADD_VALUE_IN_EXPLICIT_TX"],
  );
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = '5s';\nBEGIN;\nALTER TYPE mood ADD VALUE 'ne'\n'w';\nSELECT 'new'::mood;\nCOMMIT;`,
      "l3-h4-newline-concat-add-val.sql",
    ).map((v) => v.rule),
    ["ENUM_ADD_VALUE_IN_EXPLICIT_TX"],
  );
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = '1'\n's';\nALTER TABLE t ADD COLUMN x int;`,
      "l3-h4-newline-concat-timeout-ok.sql",
    ),
    [],
  );
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = '0'\n'ms';\nALTER TABLE t ADD COLUMN x int;`,
      "l3-h4-newline-concat-timeout-zero.sql",
    ).map((v) => v.rule),
    ["UNSAFE_TIMEOUT_OVERRIDE", "MISSING_LOCK_TIMEOUT"],
  );
});

test("Loop 3 M1: PG 16 exact fractional timeout unit conversion (next-smaller-unit rint)", () => {
  // Zero in PG 16: rounded to nearest integer in next smaller unit -> 0ms
  for (const zeroDur of [
    "0.5001ms",
    "0.5005ms",
    "0.001min",
    "0.0001h",
    "0.001d",
    "0.0005s",
    "500us",
  ]) {
    assert.deepEqual(
      lintMigrationSql(
        `SET lock_timeout = '${zeroDur}';\nALTER TABLE "User" ADD COLUMN "a" TEXT;`,
        `l3-m1-zero-${zeroDur}.sql`,
      ).map((v) => v.rule),
      ["UNSAFE_TIMEOUT_OVERRIDE", "MISSING_LOCK_TIMEOUT"],
      zeroDur,
    );
  }
  // Positive in PG 16: rounds to >= 1ms
  for (const posDur of ["0.5006ms", "0.01min", "0.0006s", "501us", "999us"]) {
    assert.deepEqual(
      lintMigrationSql(
        `SET lock_timeout = '${posDur}';\nALTER TABLE "User" ADD COLUMN "a" TEXT;`,
        `l3-m1-pos-${posDur}.sql`,
      ),
      [],
      posDur,
    );
  }
  // Unitless fractional value is rejected by PG 16 parse_int -> invalid (no protection)
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = '0.5001';\nALTER TABLE "User" ADD COLUMN "a" TEXT;`,
      "l3-m1-unitless-frac.sql",
    ).map((v) => v.rule),
    ["MISSING_LOCK_TIMEOUT"],
  );
});

test("Loop 3 audit hardening: DO tx control/EXCEPTION/RETURN, RENAME/DISCARD, pg_temp search_path, SRF set_config, array escapes, PL/pgSQL vars, GENERATED, PARTITION OF", () => {
  // 1. COMMIT / ROLLBACK inside standalone DO blocks
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = '5s';\nDO $$ BEGIN CREATE TEMP TABLE t(id int) ON COMMIT DROP; COMMIT; DROP TABLE t; END $$;`,
      "l3-audit-1-do-commit-on-commit-drop.sql",
    ).map((v) => v.rule),
    ["DESTRUCTIVE_DDL"],
  );
  assert.deepEqual(
    lintMigrationSql(
      `DO $$ BEGIN SET LOCAL lock_timeout = '5s'; COMMIT; ALTER TABLE users ADD COLUMN x int; END $$;`,
      "l3-audit-1-do-commit-local-timeout.sql",
    ).map((v) => v.rule),
    ["MISSING_LOCK_TIMEOUT"],
  );
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = '5s';\nDO $$ BEGIN CREATE TABLE t(id int); ROLLBACK; DROP TABLE t; END $$;`,
      "l3-audit-1-do-rollback-create.sql",
    ).map((v) => v.rule),
    ["DESTRUCTIVE_DDL"],
  );

  // 2. ALTER TABLE RENAME TO, ALTER INDEX RENAME TO, DISCARD TEMP, DISCARD ALL
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = 1000;\nCREATE TEMP TABLE t(id int);\nALTER TABLE t RENAME TO t_renamed;\nDROP TABLE t;`,
      "l3-audit-2-rename-table-old.sql",
    ).map((v) => v.rule),
    ["DESTRUCTIVE_DDL"],
  );
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = 1000;\nCREATE TEMP TABLE t(id int);\nALTER TABLE t RENAME TO t_renamed;\nDROP TABLE t_renamed;`,
      "l3-audit-2-rename-table-new-ok.sql",
    ),
    [],
  );
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = 1000;\nCREATE TEMP TABLE t(id int);\nCREATE INDEX idx_t ON t(id);\nALTER INDEX idx_t RENAME TO idx_t_renamed;\nDROP INDEX idx_t;`,
      "l3-audit-2-rename-index-old.sql",
    ).map((v) => v.rule),
    ["NON_CONCURRENT_DROP_INDEX"],
  );
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = 1000;\nCREATE TEMP TABLE t(id int);\nDISCARD TEMP;\nDROP TABLE t;`,
      "l3-audit-2-discard-temp.sql",
    ).map((v) => v.rule),
    ["DESTRUCTIVE_DDL"],
  );
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = 1000;\nDISCARD ALL;\nALTER TABLE t ADD COLUMN x int;`,
      "l3-audit-2-discard-all.sql",
    ).map((v) => v.rule),
    ["MISSING_LOCK_TIMEOUT"],
  );

  // 3. CREATE TABLE ... ON COMMIT DROP with search_path = pg_temp, public
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = 1000;\nSET search_path = pg_temp, public;\nBEGIN;\nCREATE TABLE t (id int) ON COMMIT DROP;\nCOMMIT;\nDROP TABLE t;`,
      "l3-audit-3-pg-temp-search-path-on-commit-drop.sql",
    ).map((v) => v.rule),
    ["DESTRUCTIVE_DDL"],
  );

  // 4. BEGIN ... EXCEPTION subtransaction rollback in DO blocks
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = 1000;\nDO $$ BEGIN\n  BEGIN CREATE TABLE t(id int); RAISE EXCEPTION 'boom'; EXCEPTION WHEN OTHERS THEN NULL; END;\n  DROP TABLE t;\nEND $$;`,
      "l3-audit-4-exception-create-rollback.sql",
    ).map((v) => v.rule),
    ["DESTRUCTIVE_DDL"],
  );
  assert.deepEqual(
    lintMigrationSql(
      `DO $$ BEGIN\n  BEGIN SET lock_timeout = '5s'; PERFORM 1/0; EXCEPTION WHEN division_by_zero THEN NULL; END;\n  ALTER TABLE users ADD COLUMN x int;\nEND $$;`,
      "l3-audit-4-exception-timeout-rollback.sql",
    ).map((v) => v.rule),
    ["MISSING_LOCK_TIMEOUT"],
  );
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = 1000;\nDO $$ BEGIN\n  CREATE TABLE t(id int);\n  PERFORM 1/0;\nEXCEPTION WHEN OTHERS THEN\n  DROP TABLE t;\nEND $$;`,
      "l3-audit-4-exception-handler-drop.sql",
    ).map((v) => v.rule),
    ["DESTRUCTIVE_DDL"],
  );

  // 5. Conditional RETURN inside DO block
  assert.deepEqual(
    lintMigrationSql(
      `DO $$ BEGIN IF true THEN RETURN; END IF; SET lock_timeout = '5s'; END $$;\nALTER TABLE users ADD COLUMN x int;`,
      "l3-audit-5-return-timeout.sql",
    ).map((v) => v.rule),
    ["MISSING_LOCK_TIMEOUT"],
  );
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = 1000;\nDO $$ BEGIN IF true THEN RETURN; END IF; CREATE TABLE t(id int); END $$;\nDROP TABLE t;`,
      "l3-audit-5-return-create.sql",
    ).map((v) => v.rule),
    ["DESTRUCTIVE_DDL"],
  );

  // 6. mergeCurrentIntoBranchSummary clears localPgTempFirst when branch runs session SET search_path
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = 1000;\nCREATE TEMP TABLE t(id int);\nBEGIN;\nSET LOCAL search_path = public;\nDO $$ BEGIN\n  IF true THEN SET search_path = public, pg_temp; END IF;\n  DROP TABLE t;\nEND $$;\nCOMMIT;`,
      "l3-audit-6-local-pg-temp-branch.sql",
    ).map((v) => v.rule),
    ["DESTRUCTIVE_DDL"],
  );

  // 7. Multi-item SET search_path preserves exact case and commas in string literals
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = 1000;\nCREATE TABLE public.t(id int);\nSET search_path = 'Public', 'app';\nDROP TABLE t;`,
      "l3-audit-7-search-path-case.sql",
    ).map((v) => v.rule),
    ["DESTRUCTIVE_DDL"],
  );
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = 1000;\nCREATE TABLE a.t(id int);\nSET search_path = 'a, b', 'c';\nDROP TABLE t;`,
      "l3-audit-7-search-path-comma.sql",
    ).map((v) => v.rule),
    ["DESTRUCTIVE_DDL"],
  );

  // 8. SRFs in SELECT target list must NOT grant positive set_config lock_timeout
  assert.deepEqual(
    lintMigrationSql(
      `SELECT unnest(ARRAY[]::text[]) || set_config('lock_timeout', '1s', false);\nALTER TABLE t ADD COLUMN x int;`,
      "l3-audit-8-srf-unnest.sql",
    ).map((v) => v.rule),
    ["MISSING_LOCK_TIMEOUT"],
  );
  assert.deepEqual(
    lintMigrationSql(
      `SELECT generate_series(1, 0) + length(set_config('lock_timeout', '1s', false));\nALTER TABLE t ADD COLUMN x int;`,
      "l3-audit-8-srf-generate-series.sql",
    ).map((v) => v.rule),
    ["MISSING_LOCK_TIMEOUT"],
  );

  // 9. Unquoted backslash escapes in PG array literals (`'{\new}'`)
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = '5s';\nBEGIN;\nALTER TYPE mood ADD VALUE 'new';\nSELECT '{\\new}'::mood[];\nCOMMIT;`,
      "l3-audit-9-array-backslash-cast.sql",
    ).map((v) => v.rule),
    ["ENUM_ADD_VALUE_IN_EXPLICIT_TX"],
  );
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = '5s';\nBEGIN;\nALTER TYPE mood ADD VALUE 'new';\nCREATE TABLE t (m mood[] DEFAULT '{\\new}');\nCOMMIT;`,
      "l3-audit-9-array-backslash-default.sql",
    ).map((v) => v.rule),
    ["ENUM_ADD_VALUE_IN_EXPLICIT_TX"],
  );

  // 10. Declared enum var assigned in BEGIN body + GENERATED ALWAYS AS (...) STORED
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = '5s';\nBEGIN;\nALTER TYPE mood ADD VALUE 'new';\nDO $$ DECLARE v mood; BEGIN v := 'new'; END $$;\nCOMMIT;`,
      "l3-audit-10-declare-assign-body.sql",
    ).map((v) => v.rule),
    ["ENUM_ADD_VALUE_IN_EXPLICIT_TX"],
  );
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = '5s';\nBEGIN;\nALTER TYPE mood ADD VALUE 'new';\nDO $$ DECLARE v mood; BEGIN v := 'old'; END $$;\nCOMMIT;`,
      "l3-audit-10-declare-assign-old-ok.sql",
    ),
    [],
  );
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = '5s';\nBEGIN;\nALTER TYPE mood ADD VALUE 'new';\nCREATE TABLE t (m mood GENERATED ALWAYS AS ('new') STORED);\nCOMMIT;`,
      "l3-audit-10-generated-stored.sql",
    ).map((v) => v.rule),
    ["ENUM_ADD_VALUE_IN_EXPLICIT_TX"],
  );

  // H3 bonus: PARTITION OF parent lock and SET (user_catalog_table = true)
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = '5s';\nBEGIN;\nCREATE TABLE child PARTITION OF t FOR VALUES IN (1);\nALTER TABLE t VALIDATE CONSTRAINT ck;\nCOMMIT;`,
      "l3-audit-h3-partition-of.sql",
    ).map((v) => v.rule),
    ["UNVALIDATED_CONSTRAINT"],
  );
  assert.deepEqual(
    lintMigrationSql(
      `SET lock_timeout = '5s';\nALTER TABLE t SET (user_catalog_table = true), VALIDATE CONSTRAINT ck;`,
      "l3-audit-h3-user-catalog-table.sql",
    ).map((v) => v.rule),
    ["UNVALIDATED_CONSTRAINT"],
  );
});
