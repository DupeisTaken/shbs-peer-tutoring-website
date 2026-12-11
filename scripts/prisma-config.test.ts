import assert from "node:assert/strict";
import test from "node:test";
import {
  extractSafeMigrationPgOptions,
  prismaMigrationDatabaseUrl,
} from "../prisma.config";

void test("extractSafeMigrationPgOptions allows only lock_timeout and statement_timeout with safe timeout literals", () => {
  assert.deepEqual(
    extractSafeMigrationPgOptions(
      "-c lock_timeout=5000 -c statement_timeout=60000 -c timezone=America/New_York -c work_mem=1GB",
    ),
    ["-c lock_timeout=5000", "-c statement_timeout=60000"],
  );
  assert.deepEqual(
    extractSafeMigrationPgOptions("--lock_timeout=5s -cstatement_timeout=1min"),
    ["-c lock_timeout=5s", "-c statement_timeout=1min"],
  );
  assert.deepEqual(
    extractSafeMigrationPgOptions("-c lock_timeout=5s;DROP -c statement_timeout=-1"),
    [],
  );
  assert.deepEqual(extractSafeMigrationPgOptions(undefined), []);
});

void test("prismaMigrationDatabaseUrl merges safe timeout options before utcDatabaseUrl appends -c timezone=UTC", () => {
  const withTimeouts = new URL(
    prismaMigrationDatabaseUrl(
      "postgresql://u:p@db:5432/shbs",
      "-c lock_timeout=5000 -c statement_timeout=60000",
    ),
  );
  assert.equal(
    withTimeouts.searchParams.get("options"),
    "-c lock_timeout=5000 -c statement_timeout=60000 -c timezone=UTC",
  );

  const preservesExistingOptions = new URL(
    prismaMigrationDatabaseUrl(
      "postgresql://u:p@db:5432/shbs?options=-c%20search_path%3Dpublic",
      "-c lock_timeout=5s",
    ),
  );
  assert.equal(
    preservesExistingOptions.searchParams.get("options"),
    "-c search_path=public -c lock_timeout=5s -c timezone=UTC",
  );

  const withoutTimeouts = new URL(
    prismaMigrationDatabaseUrl("postgresql://u:p@db:5432/shbs", ""),
  );
  assert.equal(withoutTimeouts.searchParams.get("options"), "-c timezone=UTC");
});
