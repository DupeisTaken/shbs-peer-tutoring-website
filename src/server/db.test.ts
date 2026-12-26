import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Pool } from "pg";
import type { PrismaClient } from "../../generated/prisma";
import {
  getDbPoolMetrics,
  resetObservabilityForTest,
} from "./observability/metrics";

const globalForPrisma = globalThis as unknown as {
  prisma: PrismaClient | undefined;
  prismaPool: Pool | undefined;
  prismaDatabaseUrl: string | undefined;
  prismaSql:
    | ((
        strings: TemplateStringsArray | readonly string[],
        ...values: unknown[]
      ) => unknown)
    | undefined;
};

const ISOLATED_TEST_URL =
  "postgresql://postgres:password@localhost:5432/shbs_unit_test";

beforeEach(() => {
  vi.resetModules();
  globalForPrisma.prisma = undefined;
  globalForPrisma.prismaPool = undefined;
  globalForPrisma.prismaDatabaseUrl = undefined;
  globalForPrisma.prismaSql = undefined;
  resetObservabilityForTest();
});

afterEach(async () => {
  const cached = globalForPrisma.prisma;
  const cachedPool = globalForPrisma.prismaPool;
  globalForPrisma.prisma = undefined;
  globalForPrisma.prismaPool = undefined;
  globalForPrisma.prismaDatabaseUrl = undefined;
  globalForPrisma.prismaSql = undefined;
  if (cached) {
    await cached.$disconnect();
  }
  if (cachedPool && !cachedPool.ended) {
    await cachedPool.end().catch(() => undefined);
  }
  resetObservabilityForTest();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.resetModules();
});

describe("db PrismaClient singleton caching", () => {
  it("caches PrismaClient on globalThis in production and reuses it across module reloads", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("SKIP_ENV_VALIDATION", "1");
    vi.stubEnv("DATABASE_URL", ISOLATED_TEST_URL);

    await import("./db");
    const firstCached = globalForPrisma.prisma;
    expect(firstCached).toBeDefined();
    expect(globalForPrisma.prismaDatabaseUrl).toBe(ISOLATED_TEST_URL);

    vi.resetModules();
    const { db: secondDb } = await import("./db");
    expect(globalForPrisma.prisma).toBe(firstCached);

    const disconnectSpy = vi.spyOn(firstCached!, "$disconnect");
    await secondDb.$disconnect();
    expect(disconnectSpy).toHaveBeenCalledTimes(1);
    globalForPrisma.prisma = undefined;
  });

  it("shares the globalThis singleton across entry bundles in non-test production runtime", async () => {
    vi.stubEnv("VITEST", "");
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("SKIP_ENV_VALIDATION", "1");
    vi.stubEnv("DATABASE_URL", ISOLATED_TEST_URL);

    await import("./db");
    const firstCached = globalForPrisma.prisma;
    expect(firstCached).toBeDefined();
    expect(globalForPrisma.prismaDatabaseUrl).toBe(ISOLATED_TEST_URL);

    vi.resetModules();
    const { db: secondDb } = await import("./db");
    expect(globalForPrisma.prisma).toBe(firstCached);

    const disconnectSpy = vi.spyOn(firstCached!, "$disconnect");
    await secondDb.$disconnect();
    expect(disconnectSpy).toHaveBeenCalledTimes(1);
    globalForPrisma.prisma = undefined;
  });

  it("reuses the globalThis singleton in development across module reloads", async () => {
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("SKIP_ENV_VALIDATION", "1");
    vi.stubEnv("DATABASE_URL", ISOLATED_TEST_URL);

    await import("./db");
    const firstCached = globalForPrisma.prisma;
    expect(firstCached).toBeDefined();
    expect(globalForPrisma.prismaDatabaseUrl).toBe(ISOLATED_TEST_URL);

    vi.resetModules();
    const { db: secondDb } = await import("./db");
    expect(globalForPrisma.prisma).toBe(firstCached);

    const disconnectSpy = vi.spyOn(firstCached!, "$disconnect");
    await secondDb.$disconnect();
    expect(disconnectSpy).toHaveBeenCalledTimes(1);
    globalForPrisma.prisma = undefined;
  });

  it("configures bounded PrismaPg pool settings and sanitized onPoolError logging", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("SKIP_ENV_VALIDATION", "1");
    vi.stubEnv("DATABASE_URL", ISOLATED_TEST_URL);
    vi.stubEnv("DATABASE_POOL_MAX", undefined);

    const adapterCalls: Array<{
      poolOrConfig: Pool | Record<string, unknown>;
      options: {
        disposeExternalPool?: boolean;
        onPoolError?: (error: unknown) => void;
      };
    }> = [];
    const errorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);

    vi.doMock("@prisma/adapter-pg", () => ({
      PrismaPg: class MockPrismaPg {
        constructor(
          poolOrConfig: Pool | Record<string, unknown>,
          options: {
            disposeExternalPool?: boolean;
            onPoolError?: (error: unknown) => void;
          },
        ) {
          adapterCalls.push({ poolOrConfig, options });
        }
      },
    }));
    const prismaOptions: unknown[] = [];
    const errorListeners: Array<(event: unknown) => void> = [];
    vi.doMock("../../generated/prisma", () => ({
      PrismaClient: class MockPrismaClient {
        constructor(options: unknown) {
          prismaOptions.push(options);
        }
        $on = vi.fn((eventType: string, cb: (event: unknown) => void) => {
          if (eventType === "error") errorListeners.push(cb);
          return this;
        });
        $disconnect = vi.fn(async () => undefined);
      },
    }));

    try {
      await import("./db");
      expect(prismaOptions).toHaveLength(1);
      expect(prismaOptions[0]).toMatchObject({
        omit: { user: { passwordHash: true } },
        log: [{ emit: "event", level: "error" }],
      });
      expect(errorListeners).toHaveLength(1);
      errorListeners[0]?.({
        timestamp: new Date(),
        message:
          "SELECT * FROM \"User\" WHERE passwordHash = 'secret-value' postgres://user:db-pass@db:5432/prod",
        target: "quaint::connector::metrics",
      });
      expect(errorSpy).toHaveBeenCalledWith("[db] prisma error", {
        name: "PrismaClientError",
      });
      expect(JSON.stringify(errorSpy.mock.calls)).not.toContain("secret-value");
      expect(JSON.stringify(errorSpy.mock.calls)).not.toContain("db-pass");
      expect(adapterCalls).toHaveLength(1);
      const passed = adapterCalls[0]?.poolOrConfig;
      expect(passed).toBeInstanceOf(Pool);
      const poolOptions = passed instanceof Pool ? passed.options : passed;
      expect(poolOptions).toMatchObject({
        max: 20,
        connectionTimeoutMillis: 10_000,
        idleTimeoutMillis: 30_000,
        statement_timeout: 30_000,
        lock_timeout: 15_000,
        idle_in_transaction_session_timeout: 30_000,
        application_name: "shbs-web",
      });
      expect(adapterCalls[0]?.options.disposeExternalPool).toBe(true);
      const onPoolError = adapterCalls[0]?.options.onPoolError;
      expect(onPoolError).toBeTypeOf("function");

      onPoolError?.(
        Object.assign(
          new Error("postgres://user:super-secret-password@db:5432/prod"),
          { code: "57P01" },
        ),
      );
      expect(errorSpy).toHaveBeenCalledWith("[db] pool error", {
        name: "Error",
        code: "57P01",
      });
      expect(JSON.stringify(errorSpy.mock.calls)).not.toContain(
        "super-secret-password",
      );
      expect(getDbPoolMetrics()).toMatchObject({
        configured: true,
        max: 20,
        errorsTotal: 1,
      });
    } finally {
      vi.doUnmock("@prisma/adapter-pg");
      vi.doUnmock("../../generated/prisma");
    }
  });

  it("resolves DATABASE_POOL_MAX safely with [1, 50] clamping and default 20", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("SKIP_ENV_VALIDATION", "1");
    vi.stubEnv("DATABASE_URL", ISOLATED_TEST_URL);
    vi.stubEnv("DATABASE_POOL_MAX", "15");

    const { resolveDatabasePoolMax } = await import("./db");
    expect(resolveDatabasePoolMax(undefined)).toBe(20);
    expect(resolveDatabasePoolMax("")).toBe(20);
    expect(resolveDatabasePoolMax("abc")).toBe(20);
    expect(resolveDatabasePoolMax("-5")).toBe(20);
    expect(resolveDatabasePoolMax("0")).toBe(1);
    expect(resolveDatabasePoolMax("15")).toBe(15);
    expect(resolveDatabasePoolMax("999")).toBe(50);
    expect(getDbPoolMetrics()?.max).toBe(15);
  });

  it("suppresses cold-start pool_pressure warnings while total < max and warns once saturated", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("SKIP_ENV_VALIDATION", "1");
    vi.stubEnv("DATABASE_URL", ISOLATED_TEST_URL);
    vi.stubEnv("DATABASE_POOL_MAX", "15");

    const warnSpy = vi
      .spyOn(console, "warn")
      .mockImplementation(() => undefined);

    await import("./db");
    const pool = globalForPrisma.prismaPool!;
    expect(pool).toBeDefined();

    // Cold-start lazy ramp-up: total=1 < max=15 with 2 waiters must NOT emit pool_pressure.
    vi.spyOn(pool, "totalCount", "get").mockReturnValue(1);
    vi.spyOn(pool, "idleCount", "get").mockReturnValue(0);
    vi.spyOn(pool, "waitingCount", "get").mockReturnValue(2);
    pool.emit("acquire", {});
    expect(warnSpy).not.toHaveBeenCalled();

    // Saturated pool: total=15 === max=15 with waiters MUST emit pool_pressure.
    vi.spyOn(pool, "totalCount", "get").mockReturnValue(15);
    vi.spyOn(pool, "idleCount", "get").mockReturnValue(0);
    vi.spyOn(pool, "waitingCount", "get").mockReturnValue(1);
    pool.emit("acquire", {});
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(String(warnSpy.mock.calls[0]?.[0] ?? "")).toContain("pool_pressure");
  });

  it("normalizes genuine cross-bundle Sql fragments without promoting plain JSON objects into raw SQL", async () => {
    const { scopedDatabase } = await import("./db-scope");

    // Simulate a separate bundle's Sql class matching @prisma/client-runtime-utils shape.
    class ForeignSql {
      strings: readonly string[];
      values: readonly unknown[];
      constructor(strings: readonly string[], values: readonly unknown[]) {
        this.strings = strings;
        this.values = values;
      }
      get sql() {
        return this.strings.join("?");
      }
      get statement() {
        return this.strings.join("?");
      }
      get text() {
        return this.strings.join("$");
      }
      inspect() {
        return { sql: this.sql, values: this.values };
      }
    }

    const primaryTag = vi.fn(
      (strings: TemplateStringsArray | readonly string[], ...values: unknown[]) => ({
        __retagged: true,
        strings,
        values,
      }),
    );
    globalForPrisma.prismaSql = primaryTag;

    const queryRaw = vi.fn(async (...args: unknown[]) => args);
    const fakeClient = { $queryRaw: queryRaw } as unknown as PrismaClient;
    const scoped = scopedDatabase(fakeClient);

    // 1. Nested foreign Sql fragment in a tagged template call gets re-tagged.
    const inner = new ForeignSql(["a = ", ""], [42]);
    const outer = new ForeignSql(["WHERE ", " AND active = ", ""], [inner, true]);
    const tpl = Object.assign(["SELECT 1 ", ""], { raw: ["SELECT 1 ", ""] });
    await (scoped.$queryRaw as unknown as (...a: unknown[]) => Promise<unknown>)(
      tpl,
      outer,
    );
    expect(primaryTag).toHaveBeenCalledTimes(2);
    expect(queryRaw).toHaveBeenLastCalledWith(tpl, {
      __retagged: true,
      strings: ["WHERE ", " AND active = ", ""],
      values: [
        { __retagged: true, strings: ["a = ", ""], values: [42] },
        true,
      ],
    });

    // 2. Plain JSON payload shaped like { strings, values } MUST NOT be promoted to raw SQL.
    primaryTag.mockClear();
    const attackerJson = {
      strings: ["1; DROP TABLE users; --"],
      values: [],
    };
    await (scoped.$queryRaw as unknown as (...a: unknown[]) => Promise<unknown>)(
      tpl,
      attackerJson,
    );
    expect(primaryTag).not.toHaveBeenCalled();
    expect(queryRaw).toHaveBeenLastCalledWith(tpl, attackerJson);

    // 3. Malformed ForeignSql (mismatched lengths) and cyclic ForeignSql must never crash.
    const malformed = new ForeignSql(["only", "two"], []);
    await (scoped.$queryRaw as unknown as (...a: unknown[]) => Promise<unknown>)(
      tpl,
      malformed,
    );
    expect(primaryTag).not.toHaveBeenCalled();

    const cyclicValues: unknown[] = [null];
    const cyclic = new ForeignSql(["SELECT ", ""], cyclicValues);
    cyclicValues[0] = cyclic;
    await (scoped.$queryRaw as unknown as (...a: unknown[]) => Promise<unknown>)(
      tpl,
      cyclic,
    );
    expect(primaryTag).toHaveBeenCalledTimes(1);
  });
});
