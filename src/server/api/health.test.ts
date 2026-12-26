import { afterEach, describe, expect, it, vi } from "vitest";
import { TRPCError } from "@trpc/server";
import { getHTTPStatusCodeFromError } from "@trpc/server/http";
import {
  createCaller,
  HEALTH_CACHE_TTL_MS,
  HEALTH_DB_TIMEOUT_MS,
  probeHealth,
  resetHealthProbeCacheForTest,
  type HealthProbeDb,
} from "./root";
import {
  markShuttingDown,
  resetShutdownStateForTest,
} from "~/server/shutdown";
import {
  renderPrometheusMetrics,
  resetObservabilityForTest,
} from "~/server/observability/metrics";

afterEach(() => {
  resetHealthProbeCacheForTest();
  resetShutdownStateForTest();
  resetObservabilityForTest();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("appRouter.health probe", () => {
  it("returns healthy and caches successful DB checks briefly before re-probing", async () => {
    vi.useFakeTimers();
    const queryRaw = vi.fn().mockResolvedValue([{ "?column?": 1 }]);
    const db: HealthProbeDb = { $queryRaw: queryRaw };

    const first = await probeHealth(db);
    expect(first.ok).toBe(true);
    expect(queryRaw).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(HEALTH_CACHE_TTL_MS - 1);
    const cached = await probeHealth(db);
    expect(cached.ok).toBe(true);
    expect(queryRaw).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(1);
    const refreshed = await probeHealth(db);
    expect(refreshed.ok).toBe(true);
    expect(queryRaw).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("coalesces concurrent DB probes into a single in-flight SELECT 1", async () => {
    let resolveQuery!: (value: unknown) => void;
    const queryRaw = vi.fn().mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveQuery = resolve;
        }),
    );
    const db: HealthProbeDb = { $queryRaw: queryRaw };

    const p1 = probeHealth(db);
    const p2 = probeHealth(db);
    const p3 = probeHealth(db);

    expect(queryRaw).toHaveBeenCalledTimes(1);

    resolveQuery([{ "?column?": 1 }]);
    const results = await Promise.all([p1, p2, p3]);
    expect(results.every((r) => r.ok)).toBe(true);
    expect(queryRaw).toHaveBeenCalledTimes(1);
  });

  it("throws SERVICE_UNAVAILABLE (HTTP 503) on DB failure without caching the error", async () => {
    const queryRaw = vi
      .fn()
      .mockRejectedValueOnce(new Error("connection refused"))
      .mockResolvedValueOnce([{ "?column?": 1 }]);
    const db: HealthProbeDb = { $queryRaw: queryRaw };

    let caught: unknown;
    try {
      await probeHealth(db);
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(TRPCError);
    expect((caught as TRPCError).code).toBe("SERVICE_UNAVAILABLE");
    expect(getHTTPStatusCodeFromError(caught as TRPCError)).toBe(503);

    // Subsequent call recovers once DB is reachable again.
    const recovered = await probeHealth(db);
    expect(recovered.ok).toBe(true);
    expect(queryRaw).toHaveBeenCalledTimes(2);
  });

  it("throws SERVICE_UNAVAILABLE (HTTP 503) when the DB probe exceeds 3s and clears its timer", async () => {
    vi.useFakeTimers();
    let rejectLate!: (reason?: unknown) => void;
    const queryRaw = vi.fn().mockImplementation(
      () =>
        new Promise((_, reject) => {
          rejectLate = reject;
        }),
    );
    const db: HealthProbeDb = { $queryRaw: queryRaw };

    const probePromise = probeHealth(db);
    const captured = probePromise.catch((error: unknown) => error);

    await vi.advanceTimersByTimeAsync(HEALTH_DB_TIMEOUT_MS - 1);
    expect(vi.getTimerCount()).toBe(1);

    await vi.advanceTimersByTimeAsync(1);
    const error = await captured;
    expect(error).toBeInstanceOf(TRPCError);
    expect((error as TRPCError).code).toBe("SERVICE_UNAVAILABLE");
    expect(getHTTPStatusCodeFromError(error as TRPCError)).toBe(503);
    expect(vi.getTimerCount()).toBe(0);

    // Late rejection after timeout must not trigger an unhandled rejection.
    rejectLate(new Error("late socket reset"));
    await Promise.resolve();
  });

  it("returns 503 immediately during shutdown, bypassing healthy cache and rejecting in-flight probes", async () => {
    const queryRaw = vi.fn().mockResolvedValueOnce([{ "?column?": 1 }]);
    const db: HealthProbeDb = { $queryRaw: queryRaw };

    // Populate healthy cache first.
    await expect(probeHealth(db)).resolves.toMatchObject({ ok: true });
    expect(queryRaw).toHaveBeenCalledTimes(1);

    // Marking shutdown immediately invalidates/bypasses the cached healthy result.
    markShuttingDown();
    await expect(probeHealth(db)).rejects.toMatchObject({
      code: "SERVICE_UNAVAILABLE",
      message: "Server is shutting down.",
    });
    expect(queryRaw).toHaveBeenCalledTimes(1);

    // Reset and verify shutdown arriving mid-probe also fails closed with 503.
    resetShutdownStateForTest();
    resetHealthProbeCacheForTest();
    let resolveInFlight!: (value: unknown) => void;
    queryRaw.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveInFlight = resolve;
        }),
    );

    const midFlight = probeHealth(db);
    markShuttingDown();
    resolveInFlight([{ "?column?": 1 }]);

    await expect(midFlight).rejects.toMatchObject({
      code: "SERVICE_UNAVAILABLE",
      message: "Server is shutting down.",
    });
  });

  it("keeps test-mode ergonomics on appRouter.health while still enforcing shutdown 503", async () => {
    const queryRaw = vi.fn().mockResolvedValue([{ "?column?": 1 }]);
    const caller = createCaller({
      db: { $queryRaw: queryRaw } as never,
      session: null,
      headers: new Headers(),
    });

    // Under test mode, healthy calls succeed without hitting the DB.
    await expect(caller.health()).resolves.toMatchObject({ ok: true });
    expect(queryRaw).not.toHaveBeenCalled();

    // Shutdown still fails closed with 503 in test mode.
    markShuttingDown();
    await expect(caller.health()).rejects.toMatchObject({
      code: "SERVICE_UNAVAILABLE",
    });

    // In non-test mode, appRouter.health executes SELECT 1.
    resetShutdownStateForTest();
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("VITEST", "");
    await expect(caller.health()).resolves.toMatchObject({ ok: true });
    expect(queryRaw).toHaveBeenCalledTimes(1);
  });

  it("keeps HEALTH_CACHE_TTL_MS at 1500ms and excludes health probes from tRPC request/duration metrics on success and error", async () => {
    expect(HEALTH_CACHE_TTL_MS).toBe(1_500);
    resetObservabilityForTest();

    const queryRaw = vi
      .fn()
      .mockResolvedValueOnce([{ "?column?": 1 }])
      .mockRejectedValueOnce(new Error("db offline"));
    const caller = createCaller({
      db: { $queryRaw: queryRaw } as never,
      session: null,
      headers: new Headers(),
    });

    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("VITEST", "");

    // Successful health call must not pollute tRPC metrics.
    await expect(caller.health()).resolves.toMatchObject({ ok: true });

    // Failing health call (DB error / 503) must not pollute tRPC metrics.
    resetHealthProbeCacheForTest();
    await expect(caller.health()).rejects.toMatchObject({
      code: "SERVICE_UNAVAILABLE",
    });

    // Shutdown 503 health call must not pollute tRPC metrics.
    markShuttingDown();
    await expect(caller.health()).rejects.toMatchObject({
      code: "SERVICE_UNAVAILABLE",
    });

    const prom = renderPrometheusMetrics();
    expect(prom).not.toContain('path="health"');
    expect(prom).not.toContain('shbs_trpc_duration_seconds_count{type="query"}');
  });
});
