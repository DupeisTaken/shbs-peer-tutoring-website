import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import test from "node:test";
import {
  extractSafeMigrationPgOptions,
  prismaMigrationDatabaseUrl,
  sanitizeMigrationApplicationName,
} from "../prisma.config";

const repoRoot = path.resolve(import.meta.dirname, "..");
const testShell = process.env.SHBS_TEST_BASH ?? "bash";

void test("extractSafeMigrationPgOptions allows lock_timeout, statement_timeout, and idle_in_transaction_session_timeout with positive bounded values", () => {
  assert.deepEqual(
    extractSafeMigrationPgOptions(
      "-c lock_timeout=5000 -c statement_timeout=60000 -c idle_in_transaction_session_timeout=30000 -c timezone=America/New_York -c work_mem=1GB",
    ),
    [
      "-c lock_timeout=5000",
      "-c statement_timeout=60000",
      "-c idle_in_transaction_session_timeout=30000",
    ],
  );
  assert.deepEqual(
    extractSafeMigrationPgOptions(
      "--lock_timeout=5s -cstatement_timeout=1min --idle_in_transaction_session_timeout=45S",
    ),
    [
      "-c lock_timeout=5s",
      "-c statement_timeout=1min",
      "-c idle_in_transaction_session_timeout=45s",
    ],
  );
  assert.deepEqual(
    extractSafeMigrationPgOptions("-c lock_timeout=1h -c statement_timeout=60min -c idle_in_transaction_session_timeout=3600000ms"),
    [
      "-c lock_timeout=1h",
      "-c statement_timeout=60min",
      "-c idle_in_transaction_session_timeout=3600000ms",
    ],
  );
  assert.deepEqual(extractSafeMigrationPgOptions(undefined), []);
});

void test("extractSafeMigrationPgOptions rejects zero, negative, overflow (> 1h), quoted, and malformed values", () => {
  assert.deepEqual(
    extractSafeMigrationPgOptions(
      [
        "-c lock_timeout=0",
        "-c statement_timeout=0ms",
        "-c idle_in_transaction_session_timeout=0s",
        "-c lock_timeout='0'",
        "-c statement_timeout='0ms'",
        "-c lock_timeout=-1",
        "-c statement_timeout=-500ms",
        "-c lock_timeout=3600001",
        "-c statement_timeout=3600001ms",
        "-c idle_in_transaction_session_timeout=61min",
        "-c lock_timeout=2h",
        "-c statement_timeout=1d",
        "-c lock_timeout=999999999999999999999",
        "-c lock_timeout=5s;DROP",
        "-c statement_timeout=1.5s",
        "-c lock_timeout=",
        "-c",
      ].join(" "),
    ),
    [],
  );
});

void test("extractSafeMigrationPgOptions deduplicates keys keeping the last valid value", () => {
  assert.deepEqual(
    extractSafeMigrationPgOptions(
      "-c lock_timeout=5000 -c statement_timeout=60000 -c lock_timeout=10s -c statement_timeout=0 -c idle_in_transaction_session_timeout=30000 -c idle_in_transaction_session_timeout=45s",
    ),
    [
      "-c lock_timeout=10s",
      "-c statement_timeout=60000",
      "-c idle_in_transaction_session_timeout=45s",
    ],
  );
});

void test("extractSafeMigrationPgOptions strips leading zeros from numeric timeout literals so PostgreSQL never parses octal", () => {
  assert.deepEqual(
    extractSafeMigrationPgOptions(
      "-c lock_timeout=010s -c statement_timeout=005000 -c idle_in_transaction_session_timeout=08s",
    ),
    [
      "-c lock_timeout=10s",
      "-c statement_timeout=5000",
      "-c idle_in_transaction_session_timeout=8s",
    ],
  );
  assert.deepEqual(
    extractSafeMigrationPgOptions("-c lock_timeout=001h"),
    ["-c lock_timeout=1h"],
  );
  assert.deepEqual(
    extractSafeMigrationPgOptions(
      "-c lock_timeout=000 -c statement_timeout=00ms -c idle_in_transaction_session_timeout=002h",
    ),
    [],
  );
});

void test("entrypoint.sh prepends timeout defaults so invalid, zero, oversized, and malformed overrides fall back while valid overrides win", () => {
  const cases: Array<string | undefined> = [
    undefined,
    "-c lock_timeout=1foo",
    "-c lock_timeout=0 -c statement_timeout=0ms -c idle_in_transaction_session_timeout=0s",
    "-c lock_timeout=2h -c statement_timeout=3600001 -c idle_in_transaction_session_timeout=61min",
    "-c lock_timeout= -c statement_timeout=5s;DROP -c",
    "-c lock_timeout=15000 -c statement_timeout=1foo -c idle_in_transaction_session_timeout=2h",
    "-c lock_timeout=010s --statement_timeout=120s -cidle_in_transaction_session_timeout=45000",
  ];

  const harness = [
    "set -eu",
    '_tmp="$(mktemp -d)"',
    'trap \'rm -rf "$_tmp"\' EXIT',
    'cp ./entrypoint.sh "$_tmp/entrypoint.sh"',
    'mkdir -p "$_tmp/bin"',
    'cat > "$_tmp/bin/node" <<\'EOF\'',
    "#!/bin/sh",
    'if [ "$1" = "node_modules/prisma/build/index.js" ] && [ "$2" = "migrate" ] && [ "$3" = "deploy" ]; then',
    '  printf "%s" "${PRISMA_MIGRATE_PGOPTIONS-__UNSET__}" > migrate-pgoptions.txt',
    '  printf "%s" "${PRISMA_MIGRATE_APPLICATION_NAME-__UNSET__}" > migrate-appname.txt',
    "  exit 0",
    "fi",
    'if [ "$1" = "server.js" ]; then',
    '  printf "%s" "${PRISMA_MIGRATE_PGOPTIONS-__UNSET__}" > server-pgoptions.txt',
    "  exit 0",
    "fi",
    "exit 99",
    "EOF",
    'chmod +x "$_tmp/bin/node"',
    'cd "$_tmp"',
    'export PATH="$_tmp/bin:/usr/bin:/bin"',
    "while IFS= read -r _case; do",
    "  unset PRISMA_MIGRATE_APPLICATION_NAME",
    '  if [ "$_case" = "__UNSET__" ]; then',
    "    unset PRISMA_MIGRATE_PGOPTIONS",
    "  else",
    '    export PRISMA_MIGRATE_PGOPTIONS="$_case"',
    "  fi",
    "  SKIP_MIGRATIONS=0 sh ./entrypoint.sh >/dev/null",
    '  printf "%s\\t%s\\t%s\\n" "$(cat migrate-pgoptions.txt)" "$(cat migrate-appname.txt)" "$(cat server-pgoptions.txt)"',
    "done <<'CASES'",
    ...cases.map((c) => c ?? "__UNSET__"),
    "CASES",
    "",
  ].join("\n");

  const result = spawnSync(testShell, ["--noprofile", "--norc"], {
    cwd: repoRoot,
    input: harness,
    encoding: "utf8",
    timeout: 15_000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);

  const lines = result.stdout.trimEnd().split("\n");
  assert.equal(lines.length, cases.length);

  const parseField = (value: string | undefined) =>
    value === "__UNSET__" ? null : (value ?? null);

  const outputs = lines.map((line) => {
    const [pgoptions, appName, serverPgoptions] = line.split("\t");
    return {
      migrateEnv: {
        pgoptions: parseField(pgoptions),
        appName: parseField(appName),
      },
      serverEnv: {
        pgoptions: parseField(serverPgoptions),
      },
    };
  });

  const defaultExpected = [
    "-c lock_timeout=5000",
    "-c statement_timeout=60000",
    "-c idle_in_transaction_session_timeout=30000",
  ];

  // 0. Unset caller options -> all three defaults apply, and do not leak to server.js
  const unset = outputs[0]!;
  assert.deepEqual(
    extractSafeMigrationPgOptions(unset.migrateEnv.pgoptions ?? undefined),
    defaultExpected,
  );
  assert.equal(unset.migrateEnv.appName, "shbs-prisma-migrate");
  assert.equal(unset.serverEnv.pgoptions, null);

  // 1..4. Invalid, zero, oversized, and malformed overrides all fall back to prepended defaults
  for (let i = 1; i <= 4; i += 1) {
    const badOverride = cases[i]!;
    const { migrateEnv } = outputs[i]!;
    assert.ok(
      migrateEnv.pgoptions?.endsWith(` ${badOverride}`),
      `Expected entrypoint.sh to append caller override ${JSON.stringify(badOverride)}, got ${JSON.stringify(migrateEnv.pgoptions)}`,
    );
    assert.deepEqual(
      extractSafeMigrationPgOptions(migrateEnv.pgoptions ?? undefined),
      defaultExpected,
      `Expected fallback defaults for override ${JSON.stringify(badOverride)}`,
    );
  }

  // 5. Mixed valid + invalid/oversized overrides: valid wins, invalid falls back to default
  const mixed = outputs[5]!;
  assert.deepEqual(
    extractSafeMigrationPgOptions(mixed.migrateEnv.pgoptions ?? undefined),
    [
      "-c lock_timeout=15000",
      "-c statement_timeout=60000",
      "-c idle_in_transaction_session_timeout=30000",
    ],
  );

  // 6. Valid overrides for all three keys win over defaults (including leading-zero normalization)
  const validAll = outputs[6]!;
  assert.deepEqual(
    extractSafeMigrationPgOptions(validAll.migrateEnv.pgoptions ?? undefined),
    [
      "-c lock_timeout=10s",
      "-c statement_timeout=120s",
      "-c idle_in_transaction_session_timeout=45000",
    ],
  );
});

void test("sanitizeMigrationApplicationName accepts valid identifiers up to 63 chars and rejects invalid values", () => {
  assert.equal(
    sanitizeMigrationApplicationName("shbs-prisma-migrate"),
    "shbs-prisma-migrate",
  );
  assert.equal(
    sanitizeMigrationApplicationName("  shbs_migrate.v1-rc2  "),
    "shbs_migrate.v1-rc2",
  );
  assert.equal(sanitizeMigrationApplicationName("a".repeat(63)), "a".repeat(63));
  assert.equal(sanitizeMigrationApplicationName("a".repeat(64)), undefined);
  assert.equal(sanitizeMigrationApplicationName(""), undefined);
  assert.equal(sanitizeMigrationApplicationName("   "), undefined);
  assert.equal(sanitizeMigrationApplicationName("bad name"), undefined);
  assert.equal(sanitizeMigrationApplicationName("bad;name"), undefined);
  assert.equal(sanitizeMigrationApplicationName("bad/name"), undefined);
  assert.equal(sanitizeMigrationApplicationName(undefined), undefined);
});

void test("prismaMigrationDatabaseUrl merges safe timeout options before utcDatabaseUrl appends -c timezone=UTC", () => {
  const withTimeouts = new URL(
    prismaMigrationDatabaseUrl(
      "postgresql://u:p@db:5432/shbs",
      "-c lock_timeout=5000 -c statement_timeout=60000 -c idle_in_transaction_session_timeout=30000",
      undefined,
    ),
  );
  assert.equal(
    withTimeouts.searchParams.get("options"),
    "-c lock_timeout=5000 -c statement_timeout=60000 -c idle_in_transaction_session_timeout=30000 -c timezone=UTC",
  );
  assert.equal(withTimeouts.searchParams.get("application_name"), null);

  const preservesExistingOptions = new URL(
    prismaMigrationDatabaseUrl(
      "postgresql://u:p@db:5432/shbs?options=-c%20search_path%3Dpublic",
      "-c lock_timeout=5s",
      undefined,
    ),
  );
  assert.equal(
    preservesExistingOptions.searchParams.get("options"),
    "-c search_path=public -c lock_timeout=5s -c timezone=UTC",
  );

  const withoutTimeouts = new URL(
    prismaMigrationDatabaseUrl("postgresql://u:p@db:5432/shbs", "", undefined),
  );
  assert.equal(withoutTimeouts.searchParams.get("options"), "-c timezone=UTC");
});

void test("prismaMigrationDatabaseUrl forwards PRISMA_MIGRATE_APPLICATION_NAME only when URL and options do not already set one", () => {
  const withAppName = new URL(
    prismaMigrationDatabaseUrl(
      "postgresql://u:p@db:5432/shbs",
      "",
      "shbs-prisma-migrate",
    ),
  );
  assert.equal(
    withAppName.searchParams.get("application_name"),
    "shbs-prisma-migrate",
  );
  assert.equal(withAppName.searchParams.get("options"), "-c timezone=UTC");

  const existingParamWins = new URL(
    prismaMigrationDatabaseUrl(
      "postgresql://u:p@db:5432/shbs?application_name=custom-migrator",
      "-c lock_timeout=5000",
      "shbs-prisma-migrate",
    ),
  );
  assert.equal(
    existingParamWins.searchParams.get("application_name"),
    "custom-migrator",
  );

  const existingOptionWins = new URL(
    prismaMigrationDatabaseUrl(
      "postgresql://u:p@db:5432/shbs?options=-c%20application_name%3Dfrom-options",
      "-c lock_timeout=5000",
      "shbs-prisma-migrate",
    ),
  );
  assert.equal(existingOptionWins.searchParams.get("application_name"), null);
  assert.equal(
    existingOptionWins.searchParams.get("options"),
    "-c application_name=from-options -c lock_timeout=5000 -c timezone=UTC",
  );

  const existingShortOptionWins = new URL(
    prismaMigrationDatabaseUrl(
      "postgresql://u:p@db:5432/shbs?options=--application_name%3Dfrom-long-opt",
      "",
      "shbs-prisma-migrate",
    ),
  );
  assert.equal(
    existingShortOptionWins.searchParams.get("application_name"),
    null,
  );

  const invalidAppNameIgnored = new URL(
    prismaMigrationDatabaseUrl(
      "postgresql://u:p@db:5432/shbs",
      "",
      "bad app;name",
    ),
  );
  assert.equal(invalidAppNameIgnored.searchParams.get("application_name"), null);
});
