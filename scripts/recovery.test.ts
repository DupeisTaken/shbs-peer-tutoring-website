/** No application bootstrap, credentials, PostgreSQL, Docker or integration fixtures. */
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { Readable } from "node:stream";
import { Client } from "pg";
import {
  OperatorError,
  operatorAssert,
  parseRecoveryCommand,
  parseRecordKey,
  RECOVERY_HELP,
} from "../src/server/recovery/operator-cli";
import { readRecoveryReceipt } from "../src/server/recovery/receipt";
import type { DomainDb } from "../src/server/transactions";
import {
  databaseIdentity,
  postgresClientUrl,
  planHash,
  readOperatorPlan,
  writeOperatorJson,
} from "../src/server/recovery/operator-plan";
import { utcDatabaseUrl } from "../src/server/database-url";
import {
  createSitePlan,
  stageSitePlan,
  executeRecoveryTool,
  inspectLogicalBackup,
  compareCheckpoints,
  type SiteDependencies,
  type ToolRequest,
} from "../src/server/recovery/operator-site";
import {
  extractProvenanceCandidatesFromFiles,
  extractProvenanceCandidatesFromPath,
  computeSelectedColumnsHash,
} from "../src/server/recovery/operator-provenance";
import { createRecordArchive } from "../src/lib/record-transfer-archive";
import { recordCsv } from "../src/lib/record-transfer";

const hash = "a".repeat(64);
const sourceUrl = "postgresql://site:secret-source@127.0.0.1:5432/current_site";
const maintenanceUrl =
  "postgresql://operator:secret-stage@127.0.0.1:5544/postgres";
const sql =
  "--\n-- PostgreSQL database dump\n--\nCREATE TABLE example (id int);\n";

void test("quarter withdrawal checkpoints use real review references and remain inspection-only", () => {
  assert.deepEqual(
    parseRecoveryCommand(["checkpoint", "capture", "--adapter", "STUDENT_QUARTER_WITHDRAWAL",
      "--source-id", "actual-student-review", "--actor-id", "head"]),
    { kind: "checkpoint.capture", adapter: "STUDENT_QUARTER_WITHDRAWAL", sourceId: "actual-student-review", actorId: "head" },
  );
  assert.match(RECOVERY_HELP, /STUDENT_QUARTER_WITHDRAWAL uses the actual withdrawal review ID and is inspection-only\./);
  assert.match(RECOVERY_HELP, /Website and operator apply cannot reopen its requests/);
});

void test("scoped checkpoint capture is distinct from read-only inspection and operator apply", () => {
  assert.deepEqual(
    parseRecoveryCommand([
      "checkpoint",
      "capture",
      "--adapter",
      "ATTENDANCE",
      "--source-id",
      "session",
      "--actor-id",
      "head",
    ]),
    {
      kind: "checkpoint.capture",
      adapter: "ATTENDANCE",
      sourceId: "session",
      actorId: "head",
    },
  );
  assert.deepEqual(
    parseRecoveryCommand([
      "checkpoint",
      "inspect",
      "--checkpoint-id",
      "checkpoint",
      "--actor-id",
      "head",
    ]),
    { kind: "checkpoint.inspect", checkpointId: "checkpoint", actorId: "head" },
  );
  assert.throws(() =>
    parseRecoveryCommand([
      "checkpoint",
      "capture",
      "--adapter",
      "ARBITRARY_SQL",
      "--source-id",
      "x",
      "--actor-id",
      "head",
    ]),
  );
  assert.throws(() =>
    parseRecoveryCommand([
      "checkpoint",
      "inspect",
      "--checkpoint-id",
      "x",
      "--actor-id",
      "head",
      "--operator",
      "true",
    ]),
  );
});
void test("site phase commands bind exact reviewed plan and receipt without secret argv options", () => {
  for (const phase of ["reconcile", "acceptance", "cutover", "rollback"]) {
    assert.deepEqual(
      parseRecoveryCommand([
        "site",
        phase,
        "--plan",
        "plan.json",
        "--plan-hash",
        hash,
        "--reason",
        "Reviewed synthetic rehearsal",
      ]),
      {
        kind: `site.${phase}`,
        plan: "plan.json",
        planHash: hash,
        reason: "Reviewed synthetic rehearsal",
      },
    );
    assert.throws(() =>
      parseRecoveryCommand([
        "site",
        phase,
        "--plan",
        "plan.json",
        "--plan-hash",
        hash,
        "--reason",
        "reviewed",
        "--auth-secret",
        "secret",
      ]),
    );
  }
  assert.throws(() =>
    parseRecoveryCommand([
      "site",
      "reconcile-plan",
      "--plan",
      "p",
      "--plan-hash",
      hash,
      "--receipt",
      "r",
      "--receipt-hash",
      "bad",
      "--out",
      "o",
    ]),
  );
  assert.throws(() =>
    parseRecoveryCommand([
      "site",
      "cutover-plan",
      "--plan",
      "p",
      "--plan-hash",
      hash,
      "--receipt",
      "r",
      "--receipt-hash",
      hash,
      "--out",
      "o",
    ]),
  );
});
async function temporary(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "shbs-recovery-"));
  t.after(async () => {
    await rm(dir, { force: true, recursive: true });
  });
  return dir;
}

void test("strict parser supports bounded inspection, checkpoints, compare, restore and receipt reads", () => {
  assert.deepEqual(parseRecoveryCommand([]), { kind: "help" });
  assert.deepEqual(parseRecoveryCommand(["records", "tables"]), {
    kind: "records.tables",
  });
  assert.deepEqual(
    parseRecoveryCommand([
      "records",
      "inspect",
      "--table",
      "User",
      "--key",
      '{"id":"x"}',
      "--limit",
      "100",
    ]),
    { kind: "records.inspect", table: "User", key: { id: "x" }, limit: 100 },
  );
  assert.equal(
    parseRecoveryCommand([
      "admission",
      "checkpoint",
      "--action-id",
      "a",
      "--actor-id",
      "u",
      "--out",
      "plan.json",
    ]).kind,
    "admission.inspect",
  );
  assert.equal(
    parseRecoveryCommand([
      "admission",
      "restore",
      "--plan",
      "p",
      "--plan-hash",
      hash,
      "--actor-id",
      "u",
      "--reason",
      "Correction",
      "--client-key",
      "dd2fb7bb-268a-4d7e-aeea-c81b7b534888",
    ]).kind,
    "admission.apply",
  );
  assert.equal(
    parseRecoveryCommand([
      "admission",
      "compare",
      "--plan",
      "p",
      "--plan-hash",
      hash,
      "--actor-id",
      "u",
    ]).kind,
    "admission.compare",
  );
  assert.equal(
    parseRecoveryCommand([
      "admission",
      "receipt",
      "--receipt-id",
      "r",
      "--actor-id",
      "u",
    ]).kind,
    "admission.receipt",
  );
});
void test("parser refuses role impersonation, SQL, missing values, repeated flags and unbounded requests", () => {
  const invalid = [
    ["sql", "execute"],
    ["records", "inspect"],
    ["records", "tables", "--role", "HEAD"],
    ["records", "inspect", "--table", "User", "--table", "Tutor"],
    ["records", "inspect", "--table", "User", "--limit", "0"],
    ["records", "inspect", "--table", "User", "--limit", "101"],
    ["records", "inspect", "--table", "User", "--limit", "1.5"],
    ["records", "inspect", "--table", "User", "--limit", "1e2"],
    ["records", "inspect", "--table", "User;DROP TABLE User"],
    ["records", "inspect", "--table", "User", "--cursor"],
    [
      "admission",
      "apply",
      "--plan",
      "p",
      "--plan-hash",
      hash,
      "--actor-id",
      "u",
      "--reason",
      "test",
      "--client-key",
      "invalid",
    ],
    ["site", "stage", "--plan", "p", "--reason", "test"],
    [
      "site",
      "plan",
      "--backup",
      "b",
      "--target-name",
      "current_site",
      "--evidence-dir",
      "d",
      "--out",
      "p",
    ],
    ["records", "inspect", "--table", "User\nPassword"],
  ];
  for (const args of invalid)
    assert.throws(
      () => parseRecoveryCommand(args),
      { name: "OperatorError" },
      args.join(" "),
    );
  for (const key of [
    "null",
    "[]",
    "{}",
    '{"id":{}}',
    '{"id":null}',
    '{"constructor":"x"}',
    '{"__proto__":"x"}',
    '{"id":1e999}',
    '{"id":"' + "x".repeat(9000) + '"}',
  ])
    assert.throws(() => parseRecordKey(key));
  assert.deepEqual(
    parseRecordKey('{"id":"a;$(x)","revision":2,"active":true}'),
    { id: "a;$(x)", revision: 2, active: true },
  );
});

void test("dependency inspection requires a bounded exact record reference", () => {
  assert.deepEqual(
    parseRecoveryCommand([
      "records",
      "dependencies",
      "--table",
      "PairingTutee",
      "--key",
      '{"pairingId":"pairing","tuteeId":"student"}',
      "--limit",
      "25",
    ]),
    {
      kind: "records.dependencies",
      table: "PairingTutee",
      key: { pairingId: "pairing", tuteeId: "student" },
      limit: 25,
    },
  );
  for (const args of [
    ["records", "dependencies", "--table", "User"],
    ["records", "dependencies", "--table", "User", "--key", "{}"],
    [
      "records",
      "dependencies",
      "--table",
      "User",
      "--key",
      '{"id":"x"}',
      "--where",
      "true",
    ],
  ])
    assert.throws(() => parseRecoveryCommand(args), { name: "OperatorError" });
});
void test("plan hashes are canonical, files are exclusive, changed plans and oversized plans are refused", async (t) => {
  const dir = await temporary(t);
  const file = join(dir, "plan.json");
  const plan = { version: 1, data: { b: 2, a: 1 } };
  assert.equal(planHash(plan), planHash({ data: { a: 1, b: 2 }, version: 1 }));
  await writeOperatorJson(file, plan);
  assert.deepEqual(await readOperatorPlan(file, planHash(plan)), plan);
  await assert.rejects(writeOperatorJson(file, {}));
  await writeFile(file, JSON.stringify({ ...plan, version: 2 }));
  await assert.rejects(
    readOperatorPlan(file, planHash(plan)),
    /PLAN_HASH_MISMATCH/,
  );
  await writeFile(file, "x".repeat(8 * 1024 * 1024 + 1));
  await assert.rejects(readOperatorPlan(file, hash), /INVALID_PLAN_FILE/);
});
void test("database identity excludes passwords and rejects redirect options", () => {
  assert.deepEqual(databaseIdentity(sourceUrl), {
    host: "127.0.0.1",
    port: "5432",
    database: "current_site",
    user: "site",
  });
  for (const url of [
    "file:///db",
    "postgresql://u:p@host/db?host=other",
    "postgresql://u:p@host/db?options=-csearch_path=bad",
    "postgresql://u:p@host/",
  ])
    assert.throws(() => databaseIdentity(url));
});

void test("node-pg receives the IPv6 address without losing credentials, SSL or reviewed identity", () => {
  for (const [host, expectedHost, expectedIdentity] of [
    ["[::1]", "::1", "[::1]"],
    ["[0:0:0:0:0:0:0:1]", "::1", "[::1]"],
    ["[2001:db8::1234]", "2001:db8::1234", "[2001:db8::1234]"],
    ["127.0.0.1", "127.0.0.1", "127.0.0.1"],
    ["localhost", "localhost", "localhost"],
  ] as const) {
    for (const sslmode of ["verify-full", "disable"]) {
      const original = `postgresql://synthetic%2Boperator:synthetic%40pass%3Aword@${host}:5544/synthetic%20db?sslmode=${sslmode}&schema=public&connection_limit=3&pool_timeout=10`;
      const identity = databaseIdentity(original);
      const reviewedHash = planHash(identity);
      const normalized = postgresClientUrl(original);
      const parsed = new URL(normalized);
      const baseline = new Client({ connectionString: original });
      // Client construction is offline. The explicit wrong host proves the
      // connectionString parser, not config spread order, selects the endpoint.
      const client = new Client({
        host: "ignored.example.test",
        connectionString: normalized,
      });
      assert.equal(client.host, expectedHost);
      assert.equal(client.port, 5544);
      assert.equal(client.user, "synthetic+operator");
      assert.equal(client.password, "synthetic@pass:word");
      assert.equal(client.database, "synthetic db");
      assert.deepEqual(client.ssl, baseline.ssl);
      for (const [key, value] of new URL(original).searchParams)
        assert.equal(parsed.searchParams.get(key), value);
      assert.equal(databaseIdentity(original).host, expectedIdentity);
      assert.equal(planHash(databaseIdentity(original)), reviewedHash);
      if (!host.startsWith("[")) assert.equal(normalized, original);
      // Both raw operator and record/admission clients add runtime UTC options.
      const utc = new Client({ connectionString: utcDatabaseUrl(normalized) });
      assert.equal(utc.host, client.host);
      assert.deepEqual(utc.ssl, client.ssl);
      assert.equal(
        new URL(utcDatabaseUrl(normalized)).searchParams.get("options"),
        "-c timezone=UTC",
      );
    }
  }
  for (const option of [
    "host=remote.example",
    "hostaddr=192.0.2.1",
    "options=-csearch_path=bad",
  ])
    assert.throws(
      () => postgresClientUrl(`postgresql://synthetic@[::1]/test?${option}`),
      /UNSUPPORTED_DATABASE_URL_OPTIONS/,
    );
});

void test("operator runtime UTC startup options override a non-UTC driver fallback without changing reviewed inputs", () => {
  const original =
    "postgresql://synthetic:disposable@localhost:5544/recovery_test?sslmode=disable";
  const reviewedIdentity = databaseIdentity(original);
  const reviewedHash = planHash(reviewedIdentity);
  const fallbackOptions = "-c timezone=Asia/Shanghai";
  const baseline = new Client({
    connectionString: original,
    options: fallbackOptions,
  });
  const runtimeUrl = utcDatabaseUrl(postgresClientUrl(original));
  const client = new Client({
    connectionString: runtimeUrl,
    options: fallbackOptions,
  });
  // Inspect the real driver's parsed startup parameters without opening a socket.
  const baselineParameters = Reflect.get(baseline, "connectionParameters") as {
    options: unknown;
  };
  const runtimeParameters = Reflect.get(client, "connectionParameters") as {
    options: unknown;
  };
  assert.equal(baselineParameters.options, fallbackOptions);
  assert.equal(runtimeParameters.options, "-c timezone=UTC");
  assert.equal(client.host, baseline.host);
  assert.equal(client.database, baseline.database);
  assert.equal(client.user, baseline.user);
  assert.deepEqual(client.ssl, baseline.ssl);
  assert.deepEqual(databaseIdentity(original), reviewedIdentity);
  assert.equal(planHash(databaseIdentity(original)), reviewedHash);
  // Caller-supplied startup options remain forbidden, even though the runtime
  // adds its own fixed option after input validation.
  assert.throws(
    () => postgresClientUrl(`${original}&options=-c%20timezone%3DUTC`),
    /UNSUPPORTED_DATABASE_URL_OPTIONS/,
  );
});

function fixture(
  overrides: {
    targetExists?: boolean;
    failRestore?: boolean;
    failFence?: boolean;
    unsafeRole?: boolean;
    invalidEvidence?: boolean;
  } = {},
) {
  const queries: string[] = [];
  const tools: ToolRequest[] = [];
  const dependencies: SiteDependencies = {
    async connect(url) {
      const database = decodeURIComponent(new URL(url).pathname.slice(1));
      return {
        async query(query) {
          queries.push(query);
          if (query.includes("pg_database"))
            return { rows: overrides.targetExists ? [{ exists: 1 }] : [] };
          if (query.includes("pg_roles"))
            return {
              rows: [
                {
                  rolcanlogin: !!overrides.unsafeRole,
                  rolsuper: false,
                  rolcreaterole: false,
                  rolcreatedb: false,
                  rolreplication: false,
                  rolbypassrls: false,
                },
              ],
            };
          if (query.includes("ALLOW_CONNECTIONS") && overrides.failFence)
            throw new Error("secret fence detail");
          if (query.includes("current_database"))
            return { rows: [{ database, version: "18.0" }] };
          if (query.includes("pg_catalog.pg_tables"))
            return { rows: [{ name: "User" }] };
          if (query.startsWith("SELECT count"))
            return {
              rows: [
                { count: database.startsWith("shbs_recovery_") ? "2" : "3" },
              ],
            };
          return { rows: [] };
        },
        async close() {
          queries.push(`CLOSE:${database}`);
        },
      };
    },
    async execute(request) {
      tools.push(request);
      if (request.outputPath)
        await writeFile(
          request.outputPath,
          overrides.invalidEvidence
            ? "invalid-evidence"
            : "PGDMP-synthetic-current-site-evidence",
          { flag: "wx", mode: 0o600 },
        );
      if (request.input) {
        let restored = "";
        for await (const chunk of request.input) restored += String(chunk);
        assert.equal(restored, sql);
      }
      if (request.tool === "psql" && overrides.failRestore)
        throw new Error("private SQL and secret password");
    },
  };
  return { dependencies, queries, tools };
}
async function planned(
  t: TestContext,
  overrides: Parameters<typeof fixture>[0] = {},
  endpoints = { source: sourceUrl, maintenance: maintenanceUrl },
) {
  const dir = await temporary(t);
  const backup = join(dir, "backup.sql.gz");
  const evidenceDir = join(dir, "evidence");
  await mkdir(evidenceDir);
  await writeFile(backup, gzipSync(sql));
  const fake = fixture(overrides);
  const plan = await createSitePlan(
    { backup, targetName: "shbs_recovery_test", evidenceDir },
    endpoints.source,
    endpoints.maintenance,
    fake.dependencies,
  );
  return { dir, backup, plan, ...fake };
}
void test("logical-backup preflight hashes and validates gzip and PostgreSQL dump headers", async (t) => {
  const { dir, backup, plan } = await planned(t);
  assert.equal(plan.backup.sqlBytes, Buffer.byteLength(sql));
  assert.deepEqual(await inspectLogicalBackup(backup), plan.backup);
  const broken = join(dir, "broken.sql.gz");
  await writeFile(broken, "not gzip");
  await assert.rejects(
    inspectLogicalBackup(broken),
    /INVALID_OR_OVERSIZED_GZIP_BACKUP/,
  );
  await writeFile(broken, gzipSync("not a pg_dump file"));
  await assert.rejects(
    inspectLogicalBackup(broken),
    /UNSUPPORTED_BACKUP_FORMAT/,
  );
});
void test("site plan does not create databases or run tools and rejects existing/remote/wrong targets", async (t) => {
  const { backup, plan, dependencies, queries, tools } = await planned(t);
  assert.equal(tools.length, 0);
  assert.ok(!queries.some((query) => query.startsWith("CREATE DATABASE")));
  assert.ok(
    queries.includes("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY"),
  );
  await assert.rejects(
    createSitePlan(
      { ...plan, backup, targetName: "current_site" },
      sourceUrl,
      maintenanceUrl,
      dependencies,
    ),
    /INVALID_TARGET_NAME/,
  );
  await assert.rejects(
    createSitePlan(
      { ...plan, backup },
      sourceUrl,
      maintenanceUrl.replace("127.0.0.1", "remote.example"),
      dependencies,
    ),
    /RECOVERY_REQUIRES_LOOPBACK_MAINTENANCE/,
  );
  await assert.rejects(
    createSitePlan(
      { ...plan, backup },
      sourceUrl,
      maintenanceUrl.replace("5544", "5432"),
      dependencies,
    ),
    /RECOVERY_REQUIRES_SEPARATE_POSTGRES_INSTANCE/,
  );
  await assert.rejects(
    createSitePlan(
      { ...plan, backup },
      sourceUrl,
      maintenanceUrl.replace("operator:", "site:"),
      dependencies,
    ),
    /RECOVERY_REQUIRES_SEPARATE_OPERATOR_ROLE/,
  );
  await assert.rejects(
    createSitePlan(
      { ...plan, backup },
      sourceUrl,
      maintenanceUrl,
      fixture({ targetExists: true }).dependencies,
    ),
    /TARGET_DATABASE_ALREADY_EXISTS/,
  );
  await assert.rejects(
    createSitePlan(
      { ...plan, backup },
      sourceUrl,
      maintenanceUrl,
      fixture({ unsafeRole: true }).dependencies,
    ),
    /STAGING_SOURCE_ROLE_MUST_BE_NOLOGIN_AND_UNPRIVILEGED/,
  );
});
void test("invalid current evidence prevents even isolated target creation", async (t) => {
  const { plan, dependencies, queries } = await planned(t, {
    invalidEvidence: true,
  });
  await assert.rejects(
    stageSitePlan(
      plan,
      sourceUrl,
      maintenanceUrl,
      "Recovery rehearsal",
      dependencies,
    ),
    /SITE_STAGE_FAILED_REVIEW_EVIDENCE/,
  );
  assert.ok(!queries.some((query) => query.startsWith("CREATE DATABASE")));
});
void test("staging converts IPv6 URI hosts for both PostgreSQL tools without changing plan identities", async (t) => {
  for (const [sourceHost, maintenanceHost] of [
    ["[::1]", "[::1]"],
    ["[0:0:0:0:0:0:0:1]", "[0:0:0:0:0:0:0:1]"],
    ["[::1]", "127.0.0.1"],
    ["127.0.0.1", "[::1]"],
    ["localhost", "localhost"],
  ] as const) {
    await t.test(
      `${sourceHost} source and ${maintenanceHost} staging`,
      async (t) => {
        const endpoints = {
          source: sourceUrl.replace("127.0.0.1", sourceHost),
          maintenance: maintenanceUrl.replace("127.0.0.1", maintenanceHost),
        };
        const { plan, dependencies, tools, queries } = await planned(
          t,
          {},
          endpoints,
        );
        const reviewedHash = planHash(plan);
        assert.equal(
          plan.source.host,
          sourceHost.startsWith("[") ? "[::1]" : sourceHost,
        );
        assert.equal(
          plan.maintenance.host,
          maintenanceHost.startsWith("[") ? "[::1]" : maintenanceHost,
        );
        const receipt = await stageSitePlan(
          plan,
          endpoints.source,
          endpoints.maintenance,
          "Synthetic endpoint rehearsal",
          dependencies,
        );
        assert.deepEqual(
          tools.map(({ tool, env }) => [tool, env.PGHOST, env.PGPORT]),
          [
            [
              "pg_dump",
              sourceHost.startsWith("[") ? "::1" : sourceHost,
              "5432",
            ],
            [
              "psql",
              maintenanceHost.startsWith("[") ? "::1" : maintenanceHost,
              "5544",
            ],
          ],
        );
        assert.equal(planHash(plan), reviewedHash);
        assert.equal(receipt.planHash, reviewedHash);
        assert.equal(receipt.state, "SEALED_STAGING_ONLY");
        assert.ok(
          queries.includes(
            'ALTER DATABASE "shbs_recovery_test" ALLOW_CONNECTIONS false',
          ),
        );
      },
    );
  }
});
void test("loopback aliases cannot bypass separate-port isolation", async (t) => {
  const { plan, backup } = await planned(t);
  const hosts = ["127.0.0.1", "localhost", "[::1]", "[0:0:0:0:0:0:0:1]"];
  for (const sourceHost of hosts) {
    for (const maintenanceHost of hosts) {
      const { dependencies, queries, tools } = fixture();
      await assert.rejects(
        createSitePlan(
          { ...plan, backup },
          sourceUrl.replace("127.0.0.1", sourceHost),
          maintenanceUrl
            .replace("127.0.0.1", maintenanceHost)
            .replace("5544", "5432"),
          dependencies,
        ),
        /RECOVERY_REQUIRES_SEPARATE_POSTGRES_INSTANCE/,
      );
      assert.deepEqual(queries, []);
      assert.deepEqual(tools, []);
    }
  }
});
void test("staging captures external current evidence, restores only fresh database and fences connections", async (t) => {
  const { plan, dependencies, queries, tools } = await planned(t);
  const receipt = await stageSitePlan(
    plan,
    sourceUrl,
    maintenanceUrl,
    "Recovery rehearsal",
    dependencies,
  );
  assert.equal(receipt.state, "SEALED_STAGING_ONLY");
  assert.equal(
    receipt.cutover,
    "BLOCKED_SECURITY_RECONCILIATION_AND_MANUAL_REVIEW",
  );
  assert.equal(receipt.comparison[0]?.changed, true);
  assert.equal(tools[0]?.tool, "pg_dump");
  assert.equal(tools[0]?.env.PGDATABASE, "current_site");
  assert.equal(tools[1]?.tool, "psql");
  assert.equal(tools[1]?.env.PGDATABASE, "shbs_recovery_test");
  assert.ok(tools[1]?.args.includes("--single-transaction"));
  assert.ok(!JSON.stringify(tools.map((tool) => tool.args)).includes("secret"));
  assert.ok(
    queries.includes(
      'REVOKE CONNECT ON DATABASE "shbs_recovery_test" FROM PUBLIC',
    ),
  );
  assert.ok(
    queries.includes(
      'ALTER DATABASE "shbs_recovery_test" ALLOW_CONNECTIONS false',
    ),
  );
  assert.ok(
    !queries.some((query) => /DROP DATABASE|ALTER ROLE|PASSWORD/.test(query)),
  );
  assert.ok(
    await readFile(
      join(receipt.evidenceDirectory, "current-site.dump"),
      "utf8",
    ),
  );
  assert.equal(
    (
      JSON.parse(
        await readFile(join(receipt.evidenceDirectory, "receipt.json"), "utf8"),
      ) as { state: string }
    ).state,
    "SEALED_STAGING_ONLY",
  );
  // The external intent directory is a durable replay lock even with a stub DB.
  await assert.rejects(
    stageSitePlan(plan, sourceUrl, maintenanceUrl, "Retry", dependencies),
    /SITE_STAGE_FAILED_REVIEW_EVIDENCE/,
  );
  assert.equal(tools.length, 2);
});
void test("changed backup, edited input and wrong source database fail before tools or target creation", async (t) => {
  const { plan, backup, dependencies, tools } = await planned(t);
  await assert.rejects(
    stageSitePlan(
      plan,
      sourceUrl.replace("current_site", "other_site"),
      maintenanceUrl,
      "test",
      dependencies,
    ),
    /WRONG_DATABASE/,
  );
  await assert.rejects(
    stageSitePlan(
      { ...plan, targetName: 'x"; DROP DATABASE current_site;' },
      sourceUrl,
      maintenanceUrl,
      "test",
      dependencies,
    ),
    /INVALID_SITE_PLAN/,
  );
  await writeFile(backup, gzipSync(sql + "-- changed\n"));
  await assert.rejects(
    stageSitePlan(plan, sourceUrl, maintenanceUrl, "test", dependencies),
    /BACKUP_CHANGED/,
  );
  assert.equal(tools.length, 0);
});
void test("failed restore fences and records failure without exposing driver details", async (t) => {
  const { plan, dependencies, queries } = await planned(t, {
    failRestore: true,
  });
  await assert.rejects(
    stageSitePlan(plan, sourceUrl, maintenanceUrl, "test", dependencies),
    /SITE_STAGE_FAILED_REVIEW_EVIDENCE/,
  );
  assert.ok(
    queries.includes(
      'ALTER DATABASE "shbs_recovery_test" ALLOW_CONNECTIONS false',
    ),
  );
  const data = await readFile(
    join(plan.evidenceDir, plan.id, "failure.json"),
    "utf8",
  );
  assert.equal((JSON.parse(data) as { state: string }).state, "FAILED_SEALED");
  assert.ok(!data.includes("secret"));
});
void test("failed connection fence emits an actionable separate failure state", async (t) => {
  const { plan, dependencies } = await planned(t, {
    failRestore: true,
    failFence: true,
  });
  await assert.rejects(
    stageSitePlan(plan, sourceUrl, maintenanceUrl, "test", dependencies),
    /STAGE_FAILED_FENCE_REQUIRES_MANUAL_INTERVENTION/,
  );
  assert.equal(
    (
      JSON.parse(
        await readFile(join(plan.evidenceDir, plan.id, "failure.json"), "utf8"),
      ) as { state: string }
    ).state,
    "FAILED_FENCE_REQUIRES_MANUAL_INTERVENTION",
  );
});
void test("checkpoint comparison reports missing, added and changed tables without returning records", () => {
  const base = {
    database: "db",
    serverVersion: "18",
    tables: [
      { table: "A", count: "1" },
      { table: "B", count: "3" },
    ],
  };
  assert.deepEqual(
    compareCheckpoints(base, {
      ...base,
      tables: [
        { table: "B", count: "3" },
        { table: "C", count: "4" },
      ],
    }),
    [
      { table: "A", before: "1", restored: null, changed: true },
      { table: "B", before: "3", restored: "3", changed: false },
      { table: "C", before: null, restored: "4", changed: true },
    ],
  );
});
void test("real subprocess adapter executes a fake pg tool with literal argv and streams, sanitizes stderr", async (t) => {
  const dir = await temporary(t);
  const executable = join(dir, "fake-pg.mjs");
  const outputPath = join(dir, "evidence.dump");
  await writeFile(
    executable,
    'let input=""; for await (const chunk of process.stdin) input+=chunk; process.stdout.write(JSON.stringify({args:process.argv.slice(2),input})); if(process.argv.includes("fail")){process.stderr.write("secret-password private SQL");process.exitCode=9;}',
  );
  const args = [executable, "--no-password", "$(touch forbidden); & echo no"];
  await executeRecoveryTool(
    {
      tool: "psql",
      args,
      env: { NODE_ENV: "test" },
      input: Readable.from(["synthetic dump"]),
      outputPath,
    },
    process.execPath,
  );
  assert.deepEqual(JSON.parse(await readFile(outputPath, "utf8")), {
    args: args.slice(1),
    input: "synthetic dump",
  });
  await assert.rejects(
    executeRecoveryTool(
      { tool: "psql", args: [executable, "fail"], env: { NODE_ENV: "test" } },
      process.execPath,
    ),
    (error) =>
      error instanceof Error && error.message === "POSTGRES_TOOL_FAILED",
  );
});

void test("provenance CLI commands require strict flags, hashes, and UUID retry keys without role impersonation", () => {
  assert.match(RECOVERY_HELP, /provenance extract --input/);
  assert.match(RECOVERY_HELP, /provenance preview --candidates/);
  assert.match(RECOVERY_HELP, /provenance compare --plan/);
  assert.match(RECOVERY_HELP, /provenance apply --plan/);
  assert.match(RECOVERY_HELP, /provenance receipt --receipt-id/);

  assert.deepEqual(
    parseRecoveryCommand([
      "provenance",
      "extract",
      "--input",
      "archive.zip",
      "--out",
      "candidates.json",
      "--evidence-label",
      "synthetic-pretracking-2024",
      "--revision",
      "d0d6d00d",
    ]),
    {
      kind: "provenance.extract",
      input: "archive.zip",
      out: "candidates.json",
      evidenceLabel: "synthetic-pretracking-2024",
      revision: "d0d6d00d",
    },
  );
  assert.deepEqual(
    parseRecoveryCommand([
      "provenance",
      "preview",
      "--candidates",
      "candidates.json",
      "--candidates-hash",
      hash,
      "--actor-id",
      "head_1",
      "--revision",
      "d0d6d00d",
      "--out",
      "plan.json",
    ]),
    {
      kind: "provenance.preview",
      candidates: "candidates.json",
      candidatesHash: hash,
      actorId: "head_1",
      revision: "d0d6d00d",
      out: "plan.json",
    },
  );
  assert.deepEqual(
    parseRecoveryCommand([
      "provenance",
      "compare",
      "--plan",
      "plan.json",
      "--plan-hash",
      hash,
      "--actor-id",
      "head_1",
    ]),
    {
      kind: "provenance.compare",
      plan: "plan.json",
      planHash: hash,
      actorId: "head_1",
    },
  );
  const clientKey = "11111111-1111-4111-8111-111111111111";
  assert.deepEqual(
    parseRecoveryCommand([
      "provenance",
      "apply",
      "--plan",
      "plan.json",
      "--plan-hash",
      hash,
      "--actor-id",
      "head_1",
      "--reason",
      "Reviewed synthetic pretracking archive",
      "--client-key",
      clientKey,
    ]),
    {
      kind: "provenance.apply",
      plan: "plan.json",
      planHash: hash,
      actorId: "head_1",
      reason: "Reviewed synthetic pretracking archive",
      clientKey,
    },
  );
  assert.deepEqual(
    parseRecoveryCommand([
      "provenance",
      "receipt",
      "--receipt-id",
      "apr_1",
      "--actor-id",
      "head_1",
    ]),
    {
      kind: "provenance.receipt",
      receiptId: "apr_1",
      actorId: "head_1",
    },
  );

  for (const [argv, expected] of [
    [
      [
        "provenance",
        "preview",
        "--candidates",
        "c.json",
        "--candidates-hash",
        "short",
        "--actor-id",
        "head_1",
      ],
      "INVALID_CANDIDATES_HASH",
    ],
    [
      [
        "provenance",
        "apply",
        "--plan",
        "p.json",
        "--plan-hash",
        hash,
        "--actor-id",
        "head_1",
        "--role",
        "HEAD",
        "--reason",
        "x",
        "--client-key",
        clientKey,
      ],
      "INVALID_OR_DUPLICATE_OPTION",
    ],
    [
      [
        "provenance",
        "apply",
        "--plan",
        "p.json",
        "--plan-hash",
        hash,
        "--actor-id",
        "head_1",
        "--reason",
        "x",
        "--client-key",
        "not-a-uuid",
      ],
      "INVALID_CLIENT_KEY",
    ],
  ] as const) {
    assert.throws(
      () => parseRecoveryCommand(argv),
      (error) => error instanceof Error && error.message === expected,
    );
  }
});

void test("offline provenance extraction builds privacy-preserving exact scalar and composite candidates from ZIP/CSV", async (t) => {
  const dir = await temporary(t);
  const zipBytes = createRecordArchive([
    {
      name: "User.csv",
      text: recordCsv(
        ["id", "email", "name"],
        [{ id: "u1", email: "private-user@example.test", name: "Private Name" }],
      ),
    },
    {
      name: "Session.csv",
      text: recordCsv(
        ["id", "tutorId", "shCount", "comments"],
        [
          {
            id: "sess_1",
            tutorId: "tut_1",
            shCount: 1.5,
            comments: "SENSITIVE-SESSION-NOTE",
          },
        ],
      ),
    },
    {
      name: "SessionTutee.csv",
      text: recordCsv(
        ["sessionId", "tuteeId", "status"],
        [{ sessionId: "sess_1", tuteeId: "tutee_1", status: "PRESENT" }],
      ),
    },
    {
      name: "PatrolCreditWindow.csv",
      text: recordCsv(
        ["crewUserId", "windowStart", "patrolId"],
        [
          {
            crewUserId: "crew_1",
            windowStart: "2024-10-01T10:00:00Z",
            patrolId: "pat_1",
          },
        ],
      ),
    },
  ]);
  const zipPath = join(dir, "pretracking.zip");
  await writeFile(zipPath, zipBytes);

  const extracted = await extractProvenanceCandidatesFromPath(zipPath, {
    evidenceLabel: "synthetic-2024-fall-zip",
    sourceRevision: "d0d6d00d",
  });
  assert.equal(extracted.evidenceLabel, "synthetic-2024-fall-zip");
  assert.equal(extracted.sourceRevision, "d0d6d00d");
  assert.deepEqual(extracted.extractedFrom, {
    format: "zip",
    fileCount: 4,
    skippedTables: ["User"],
  });
  assert.equal(extracted.candidates.length, 3);
  // Zero PII leaks from CSV cells into the extracted candidate artifact.
  const serialized = JSON.stringify(extracted);
  assert.ok(!serialized.includes("SENSITIVE-SESSION-NOTE"));
  assert.ok(!serialized.includes("private-user@example.test"));
  assert.ok(!serialized.includes("Private Name"));

  const sessionCandidate = extracted.candidates.find(
    (c) => c.entity === "Session",
  )!;
  assert.deepEqual(sessionCandidate.key, { id: "sess_1" });
  assert.equal(
    sessionCandidate.expectedRowHash,
    computeSelectedColumnsHash(
      "Session",
      {
        id: "sess_1",
        tutorId: "tut_1",
        shCount: 1.5,
        comments: "SENSITIVE-SESSION-NOTE",
      },
      ["comments", "id", "shCount", "tutorId"],
    ),
  );
  const windowCandidate = extracted.candidates.find(
    (c) => c.entity === "PatrolCreditWindow",
  )!;
  assert.deepEqual(windowCandidate.key, {
    crewUserId: "crew_1",
    windowStart: "2024-10-01T10:00:00.000Z",
  });

  // Rejects unsupported/metadata tables such as ImportedRecordProvenance.csv.
  assert.throws(
    () =>
      extractProvenanceCandidatesFromFiles(
        [
          {
            name: "ImportedRecordProvenance.csv",
            text: recordCsv(
              ["entity", "recordId"],
              [{ entity: "Session", recordId: "sess_1" }],
            ),
          },
        ],
        { format: "csv", evidenceLabel: "bad" },
      ),
    (error) =>
      error instanceof Error && error.message === "UNSUPPORTED_IMPORT_TABLE",
  );
});

void test("missing receipt returns null from readRecoveryReceipt and triggers CLI RECEIPT_NOT_FOUND (#1141)", async () => {
  assert.equal(
    parseRecoveryCommand([
      "checkpoint",
      "receipt",
      "--receipt-id",
      "missing-id",
      "--actor-id",
      "admin-1",
    ]).kind,
    "checkpoint.receipt",
  );
  const fakeDb = {
    recoveryReceipt: {
      findUnique: async () => null,
    },
  } as unknown as DomainDb;
  const receipt = await readRecoveryReceipt(fakeDb, "missing-id", "admin-1");
  assert.equal(receipt, null);
  assert.throws(
    () => operatorAssert(receipt, "RECEIPT_NOT_FOUND"),
    (error) => error instanceof OperatorError && error.code === "RECEIPT_NOT_FOUND",
  );
});
