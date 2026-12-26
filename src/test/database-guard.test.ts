import pg from "pg";
import { expect, it } from "vitest";
import {
  assertIsolatedShippingTestDatabase,
  assertIsolatedTestDatabase,
  MISSING_POOL_CONTEXT_ERROR,
  resolveAssignedWorkerTarget,
  SHIPPING_TEST_DATABASE_PATHNAME,
  workerDatabaseName,
  type TestDbPoolContext,
} from "./database-guard";
import {
  ADMIN_CLIENT_TIMEOUTS,
  buildSanitizedAdminUrl,
  createAdminClient,
} from "./db-pool-setup";
import {
  acquireDbSlotLease,
  startDbSlotLeaseServer,
} from "./db-pool-lease";
import { resolveIntegrationDbUrl } from "./setup";

const SAMPLE_RUN_ID = "a1b2c3d4";

function makePooledContext(): Extract<TestDbPoolContext, { mode: "pooled" }> {
  const w1 = workerDatabaseName(SAMPLE_RUN_ID, 1);
  const w2 = workerDatabaseName(SAMPLE_RUN_ID, 2);
  return {
    mode: "pooled",
    templatePathname: SHIPPING_TEST_DATABASE_PATHNAME,
    runId: SAMPLE_RUN_ID,
    workers: 2,
    workerNames: { "1": w1, "2": w2 },
    workerUrls: {
      "1": `postgresql://postgres:postgres@127.0.0.1:5432/${w1}`,
      "2": `postgresql://postgres:postgres@127.0.0.1:5432/${w2}`,
    },
  };
}

it.each([
  "postgresql://postgres@127.0.0.1:55439/shbs_shipping_test",
  "postgres://postgres@localhost/unit_test",
  "postgresql://postgres@[::1]/unit_test",
  "postgresql://postgres@localhost/unit_test?sslmode=disable",
])("accepts an explicit isolated local test database: %s", (url) => {
  expect(() => assertIsolatedTestDatabase(url)).not.toThrow();
});

it.each([
  "host",
  "hostaddr",
  "port",
  "dbname",
  "database",
  "service",
  "user",
  "password",
  "HOST",
  "USER",
  "PASSWORD",
  "%68ost",
])(
  "rejects a query target or credential override even when the visible target is safe: %s",
  (key) => {
    expect(() =>
      assertIsolatedTestDatabase(
        `postgresql://postgres@localhost/unit_test?${key}=other-target`,
      ),
    ).toThrow("explicit local PostgreSQL *_test");
  },
);

it.each([
  undefined,
  "",
  "not a URL",
  "postgresql://postgres@127.0.0.1:55439/shbs_program_demo",
  "postgresql://postgres@127.0.0.1/shbs-peer-tutoring-website",
  "postgresql://postgres@db.example.test/shbs_shipping_test",
  "postgresql://postgres@127.0.0.1/shbs_test_backup",
  "postgresql://postgres@127.0.0.1/contest",
  "https://localhost/shbs_test",
])("rejects unsafe or ambiguous database URLs: %s", (url) => {
  expect(() => assertIsolatedTestDatabase(url)).toThrow(
    "explicit local PostgreSQL *_test",
  );
});

it("serial mode accepts /shbs_shipping_test and explicit allowlists while rejecting arbitrary *_test and unprovisioned clones", () => {
  const serial: TestDbPoolContext = { mode: "serial" };
  expect(() =>
    assertIsolatedShippingTestDatabase(
      "postgresql://postgres@127.0.0.1:5432/shbs_shipping_test",
      [],
      { context: serial },
    ),
  ).not.toThrow();
  expect(() =>
    assertIsolatedShippingTestDatabase(
      "postgresql://postgres@127.0.0.1:5432/shbs_survey_first_test",
      ["/shbs_survey_first_test"],
      { context: serial },
    ),
  ).not.toThrow();
  expect(() =>
    assertIsolatedShippingTestDatabase(
      "postgresql://postgres@127.0.0.1:5432/other_random_test",
      [],
      { context: serial },
    ),
  ).toThrow("shbs_shipping_test");
  expect(() =>
    assertIsolatedShippingTestDatabase(
      `postgresql://postgres:postgres@127.0.0.1:5432/${workerDatabaseName(SAMPLE_RUN_ID, 2)}`,
      [],
      { context: serial },
    ),
  ).toThrow("unprovisioned worker clone");
  expect(() =>
    assertIsolatedShippingTestDatabase(
      "postgresql://postgres@127.0.0.1:5432/shbs_guard_sentinel_demo",
      [],
      { context: serial },
    ),
  ).toThrow("explicit local PostgreSQL *_test");
});

it("fails closed when integration-db globalSetup context is missing (e.g. watch rerun after failed setup)", () => {
  expect(() =>
    assertIsolatedShippingTestDatabase(
      "postgresql://postgres:postgres@127.0.0.1:5432/shbs_shipping_test",
      [],
      { context: "missing", noDbProject: false },
    ),
  ).toThrow(MISSING_POOL_CONTEXT_ERROR);

  expect(() =>
    resolveIntegrationDbUrl(
      "missing",
      "1",
      "postgresql://postgres:postgres@127.0.0.1:5432/shbs_shipping_test",
    ),
  ).toThrow(MISSING_POOL_CONTEXT_ERROR);

  // Serial mode also rejects run-scoped worker clones and worker poolId > 1.
  expect(() =>
    resolveIntegrationDbUrl(
      { mode: "serial" },
      "1",
      `postgresql://postgres:postgres@127.0.0.1:5432/${workerDatabaseName(SAMPLE_RUN_ID, 1)}`,
    ),
  ).toThrow("run-scoped worker clone");
  expect(() =>
    resolveIntegrationDbUrl(
      { mode: "serial" },
      "2",
      "postgresql://postgres:postgres@127.0.0.1:5432/shbs_shipping_test",
    ),
  ).toThrow("without provisioned worker clones");
});

it("pooled mode binds authorization strictly to the provisioned worker target, query params, and pool id", () => {
  const pool = makePooledContext();
  const w1 = workerDatabaseName(SAMPLE_RUN_ID, 1);
  const w2 = workerDatabaseName(SAMPLE_RUN_ID, 2);

  // Exact worker 2 target succeeds; omitted port is rejected because PGPORT can change resolution.
  expect(() =>
    assertIsolatedShippingTestDatabase(
      `postgresql://postgres:postgres@127.0.0.1:5432/${w2}`,
      [],
      { context: pool, poolId: "2" },
    ),
  ).not.toThrow();
  expect(() =>
    assertIsolatedShippingTestDatabase(
      `postgresql://postgres:postgres@127.0.0.1/${w2}`,
      [],
      { context: pool, poolId: "2" },
    ),
  ).toThrow("provisioned database");

  // Base template DB is rejected while pooled assignment is active.
  expect(() =>
    assertIsolatedShippingTestDatabase(
      "postgresql://postgres:postgres@127.0.0.1:5432/shbs_shipping_test",
      [],
      { context: pool, poolId: "2" },
    ),
  ).toThrow("provisioned database");

  // Extra allowlist cannot escape an active pooled assignment.
  expect(() =>
    assertIsolatedShippingTestDatabase(
      "postgresql://postgres:postgres@127.0.0.1:5432/shbs_survey_first_test",
      ["/shbs_survey_first_test"],
      { context: pool, poolId: "2" },
    ),
  ).toThrow("provisioned database");

  // Sibling worker clone is rejected.
  expect(() =>
    assertIsolatedShippingTestDatabase(
      `postgresql://postgres:postgres@127.0.0.1:5432/${w1}`,
      [],
      { context: pool, poolId: "2" },
    ),
  ).toThrow("provisioned database");

  // Changed port, host, credentials, or query params are rejected even with matching pathname.
  expect(() =>
    assertIsolatedShippingTestDatabase(
      `postgresql://postgres:postgres@127.0.0.1:55432/${w2}`,
      [],
      { context: pool, poolId: "2" },
    ),
  ).toThrow("provisioned database");
  expect(() =>
    assertIsolatedShippingTestDatabase(
      `postgresql://postgres:postgres@localhost:5432/${w2}`,
      [],
      { context: pool, poolId: "2" },
    ),
  ).toThrow("provisioned database");
  expect(() =>
    assertIsolatedShippingTestDatabase(
      `postgresql://other:postgres@127.0.0.1:5432/${w2}`,
      [],
      { context: pool, poolId: "2" },
    ),
  ).toThrow("provisioned database");
  expect(() =>
    assertIsolatedShippingTestDatabase(
      `postgresql://postgres:postgres@127.0.0.1:5432/${w2}?statement_timeout=0`,
      [],
      { context: pool, poolId: "2" },
    ),
  ).toThrow("provisioned database");

  // Missing, malformed, or out-of-range pool IDs fail closed.
  for (const badId of [undefined, "", "0", "3", "abc"]) {
    expect(() => resolveAssignedWorkerTarget(pool, badId)).toThrow(
      "VITEST_POOL_ID",
    );
  }
});

it("sanitizes admin client query overrides so pg.Client keeps bounded timeouts while preserving sslmode", () => {
  const dirtyUrl =
    "postgresql://postgres:postgres@127.0.0.1:5432/shbs_shipping_test?sslmode=disable&statement_timeout=0&lock_timeout=0&connect_timeout=999&application_name=evil";
  const sanitized = buildSanitizedAdminUrl(dirtyUrl);
  expect(sanitized).toBe(
    "postgresql://postgres:postgres@127.0.0.1:5432/postgres?sslmode=disable",
  );

  const client = createAdminClient(dirtyUrl, "unit-check");
  expect(client).toBeInstanceOf(pg.Client);
  const resolved = client as unknown as {
    user: string;
    password: string;
    database: string;
    _connectionTimeoutMillis?: number;
    connectionParameters: {
      statement_timeout?: number | false;
      lock_timeout?: number | false;
      connect_timeout?: number;
      application_name?: string;
    };
  };
  expect(resolved.user).toBe("postgres");
  expect(resolved.password).toBe("postgres");
  expect(resolved.database).toBe("postgres");
  expect(resolved.connectionParameters.statement_timeout).toBe(
    ADMIN_CLIENT_TIMEOUTS.statement_timeout,
  );
  expect(resolved.connectionParameters.lock_timeout).toBe(
    ADMIN_CLIENT_TIMEOUTS.lock_timeout,
  );
  expect(resolved._connectionTimeoutMillis).toBe(
    ADMIN_CLIENT_TIMEOUTS.connectionTimeoutMillis,
  );
  expect(resolved.connectionParameters.connect_timeout).toBe(
    ADMIN_CLIENT_TIMEOUTS.connectionTimeoutMillis / 1000,
  );
  expect(resolved.connectionParameters.application_name).toBe(
    "shbs-test-pool-unit-check",
  );
});

it("enforces exclusive DB slot leases over loopback TCP, queues waiters, and rejects invalid tokens", async () => {
  const server = await startDbSlotLeaseServer(2);
  try {
    // Bad token is rejected before receiving any slot.
    await expect(
      acquireDbSlotLease(server.port, "0".repeat(32), 2_000),
    ).rejects.toThrow();

    const lease1 = await acquireDbSlotLease(server.port, server.token, 2_000);
    const lease2 = await acquireDbSlotLease(server.port, server.token, 2_000);
    expect([lease1.slotId, lease2.slotId].sort()).toEqual([1, 2]);

    // A 3rd acquisition queues until one of the active leases is released.
    let thirdGranted = false;
    const thirdPromise = acquireDbSlotLease(
      server.port,
      server.token,
      5_000,
    ).then((lease) => {
      thirdGranted = true;
      return lease;
    });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(thirdGranted).toBe(false);

    lease1.release();
    const lease3 = await thirdPromise;
    expect(lease3.slotId).toBe(lease1.slotId);

    lease2.release();
    lease3.release();
  } finally {
    await server.close();
  }
});
