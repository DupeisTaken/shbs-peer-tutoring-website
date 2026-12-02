import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "../../generated/prisma";

const globalForPrisma = globalThis as unknown as {
  prisma: PrismaClient | undefined;
  prismaDatabaseUrl: string | undefined;
};

const ISOLATED_TEST_URL =
  "postgresql://postgres:password@localhost:5432/shbs_unit_test";

beforeEach(() => {
  vi.resetModules();
  globalForPrisma.prisma = undefined;
  globalForPrisma.prismaDatabaseUrl = undefined;
});

afterEach(async () => {
  const cached = globalForPrisma.prisma;
  globalForPrisma.prisma = undefined;
  globalForPrisma.prismaDatabaseUrl = undefined;
  if (cached) {
    await cached.$disconnect();
  }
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

    const adapterCalls: Array<{
      poolConfig: Record<string, unknown>;
      options: { onPoolError?: (error: unknown) => void };
    }> = [];
    const errorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);

    vi.doMock("@prisma/adapter-pg", () => ({
      PrismaPg: class MockPrismaPg {
        constructor(
          poolConfig: Record<string, unknown>,
          options: { onPoolError?: (error: unknown) => void },
        ) {
          adapterCalls.push({ poolConfig, options });
        }
      },
    }));
    vi.doMock("../../generated/prisma", () => ({
      PrismaClient: class MockPrismaClient {
        $disconnect = vi.fn(async () => undefined);
      },
    }));

    try {
      await import("./db");
      expect(adapterCalls).toHaveLength(1);
      expect(adapterCalls[0]?.poolConfig).toMatchObject({
        max: 20,
        connectionTimeoutMillis: 10_000,
        idleTimeoutMillis: 30_000,
        statement_timeout: 30_000,
        lock_timeout: 15_000,
        idle_in_transaction_session_timeout: 30_000,
        application_name: "shbs-web",
      });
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
    } finally {
      vi.doUnmock("@prisma/adapter-pg");
      vi.doUnmock("../../generated/prisma");
    }
  });
});
