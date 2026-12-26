import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type * as MetricsModule from "~/server/observability/metrics";
import type * as NotifyBusModule from "~/server/realtime/notify-bus";
import { resetInternalAccessForTest } from "~/server/internal-access";
import { resetQueueBacklogCacheForTest } from "~/server/observability/queue-backlog";
import { resetRateLimitsForTest } from "~/server/rate-limit";
import {
  getInFlightRequestCount,
  markShuttingDown,
  resetShutdownStateForTest,
} from "~/server/shutdown";
import {
  recordWorkerStart,
  recordWorkerTick,
  resetWorkerMonitorForTest,
} from "~/server/observability/worker-monitor";

const mocks = vi.hoisted(() => ({
  queryRaw: vi.fn(),
  dbPool: {
    configured: true,
    total: 5,
    idle: 4,
    waiting: 0,
    active: 1,
    max: 20,
    utilization: 0.05,
    errorsTotal: 0,
  },
  pgListener: { started: true, connected: true, reconnects: 0 },
}));

vi.mock("~/server/db", () => ({
  db: { $queryRaw: mocks.queryRaw },
}));

vi.mock("~/server/observability/metrics", async (importOriginal) => {
  const actual = await importOriginal<typeof MetricsModule>();
  return {
    ...actual,
    getDbPoolMetrics: () => mocks.dbPool,
  };
});

vi.mock("~/server/realtime/notify-bus", async (importOriginal) => {
  const actual = await importOriginal<typeof NotifyBusModule>();
  return {
    ...actual,
    getPgListenerStatus: () => mocks.pgListener,
  };
});

import { GET } from "./route";

function baseBacklogRow(overrides: Record<string, number> = {}) {
  return {
    emailPending: 0,
    emailFailed: 0,
    emailUncertain: 0,
    emailHistoricalFailed: 0,
    emailHistoricalUncertain: 0,
    emailOldestPendingSeconds: 0,
    sessionNoticePending: 0,
    sessionNoticeFailed: 0,
    sessionNoticeBlocked: 0,
    sessionNoticeHistoricalFailed: 0,
    sessionNoticeHistoricalBlocked: 0,
    sessionNoticeOldestPendingSeconds: 0,
    signupNoticePending: 0,
    signupNoticeFailed: 0,
    signupNoticeHistoricalFailed: 0,
    signupNoticeOldestPendingSeconds: 0,
    refreshDue: 0,
    refreshBlocked: 0,
    refreshFailed: 0,
    refreshHistoricalBlocked: 0,
    refreshHistoricalFailed: 0,
    refreshOldestDueSeconds: 0,
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  resetRateLimitsForTest();
  resetInternalAccessForTest();
  resetQueueBacklogCacheForTest();
  resetShutdownStateForTest();
  resetWorkerMonitorForTest();
  mocks.dbPool = {
    configured: true,
    total: 5,
    idle: 4,
    waiting: 0,
    active: 1,
    max: 20,
    utilization: 0.05,
    errorsTotal: 0,
  };
  mocks.pgListener = { started: true, connected: true, reconnects: 0 };
  mocks.queryRaw.mockResolvedValue([baseBacklogRow()]);
  vi.stubEnv("OPS_METRICS_TOKEN", "");
  vi.stubEnv("NODE_ENV", "test");
});

afterEach(() => {
  resetRateLimitsForTest();
  resetInternalAccessForTest();
  resetQueueBacklogCacheForTest();
  resetShutdownStateForTest();
  resetWorkerMonitorForTest();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("GET /api/internal/status", () => {
  it("enforces bearer auth when OPS_METRICS_TOKEN is set and rejects proxied production access when unset", async () => {
    vi.stubEnv("OPS_METRICS_TOKEN", "ops-secret-token");
    const unauth = await GET(new Request("http://127.0.0.1:3000/api/internal/status"));
    expect(unauth.status).toBe(401);

    const wrong = await GET(
      new Request("http://127.0.0.1:3000/api/internal/status", {
        headers: { authorization: "Bearer wrong-token" },
      }),
    );
    expect(wrong.status).toBe(401);

    const ok = await GET(
      new Request("http://127.0.0.1:3000/api/internal/status", {
        headers: { authorization: "Bearer ops-secret-token" },
      }),
    );
    expect(ok.status).toBe(200);

    vi.stubEnv("OPS_METRICS_TOKEN", "");
    vi.stubEnv("NODE_ENV", "production");
    const proxied = await GET(
      new Request("http://127.0.0.1:3000/api/internal/status", {
        headers: { "x-forwarded-for": "203.0.113.10" },
      }),
    );
    expect(proxied.status).toBe(404);
  });

  it("reports ok:true, ready:true, degraded:false when only historical terminal failures exist", async () => {
    mocks.queryRaw.mockResolvedValueOnce([
      baseBacklogRow({
        emailHistoricalFailed: 15,
        emailHistoricalUncertain: 2,
        sessionNoticeHistoricalFailed: 3,
        sessionNoticeHistoricalBlocked: 1,
        signupNoticeHistoricalFailed: 4,
        refreshHistoricalBlocked: 1,
        refreshHistoricalFailed: 2,
      }),
    ]);

    const res = await GET(new Request("http://127.0.0.1:3000/api/internal/status"));
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      ok: boolean;
      ready: boolean;
      degraded: boolean;
      reasons: string[];
      readinessReasons: string[];
      queueReasons: string[];
      queues: { available: boolean; historical?: { emailDelivery: { failed: number } } };
    };
    expect(body.ok).toBe(true);
    expect(body.ready).toBe(true);
    expect(body.degraded).toBe(false);
    expect(body.reasons).toEqual([]);
    expect(body.readinessReasons).toEqual([]);
    expect(body.queueReasons).toEqual([]);
    expect(body.queues.available).toBe(true);
    expect(body.queues.historical?.emailDelivery.failed).toBe(15);
  });

  it("reports ready:true with degraded:true when a recent queue failure occurs so deploys are not blocked", async () => {
    mocks.queryRaw.mockResolvedValueOnce([
      baseBacklogRow({ emailFailed: 1, signupNoticeFailed: 1 }),
    ]);

    const res = await GET(new Request("http://127.0.0.1:3000/api/internal/status"));
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      ok: boolean;
      ready: boolean;
      degraded: boolean;
      reasons: string[];
      readinessReasons: string[];
      queueReasons: string[];
    };
    expect(body.ok).toBe(false);
    expect(body.ready).toBe(true);
    expect(body.degraded).toBe(true);
    expect(body.readinessReasons).toEqual([]);
    expect(body.queueReasons).toEqual([
      "queue_backlog:email_delivery",
      "queue_backlog:student_signup_notice",
    ]);
    expect(body.reasons).toEqual(body.queueReasons);
  });

  it("reports ready:false on readiness faults and returns 503 during shutdown", async () => {
    mocks.dbPool = { ...mocks.dbPool, waiting: 3 };
    mocks.pgListener = { started: true, connected: false, reconnects: 2 };
    recordWorkerStart("notifications", 60_000);
    for (let i = 0; i < 3; i++) {
      await recordWorkerTick("notifications", async () => {
        throw new Error("worker failure");
      }).catch(() => undefined);
    }

    const res = await GET(new Request("http://127.0.0.1:3000/api/internal/status"));
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      ok: boolean;
      ready: boolean;
      degraded: boolean;
      readinessReasons: string[];
    };
    expect(body.ok).toBe(false);
    expect(body.ready).toBe(false);
    expect(body.degraded).toBe(true);
    expect(body.readinessReasons).toContain("db_pool_waiting");
    expect(body.readinessReasons).toContain("pg_listener_disconnected");
    expect(body.readinessReasons).toContain("worker_degraded:notifications");

    markShuttingDown();
    const shuttingDownRes = await GET(
      new Request("http://127.0.0.1:3000/api/internal/status"),
    );
    expect(shuttingDownRes.status).toBe(503);
    const shuttingBody = (await shuttingDownRes.json()) as {
      ok: boolean;
      ready: boolean;
      shuttingDown: boolean;
      readinessReasons: string[];
    };
    expect(shuttingBody.ok).toBe(false);
    expect(shuttingBody.ready).toBe(false);
    expect(shuttingBody.shuttingDown).toBe(true);
    expect(shuttingBody.readinessReasons).toContain("shutting_down");
  });

  it("enforces auth first and skips SQL and in-flight tracking on the shutdown fast path", async () => {
    vi.stubEnv("OPS_METRICS_TOKEN", "ops-secret-token");
    markShuttingDown();

    // Auth is still enforced before shutdown fast-path.
    const unauth = await GET(
      new Request("http://127.0.0.1:3000/api/internal/status"),
    );
    expect(unauth.status).toBe(401);
    expect(mocks.queryRaw).not.toHaveBeenCalled();

    // Cold cache during shutdown returns 503 with full schema and 0 SQL queries.
    const coldRes = await GET(
      new Request("http://127.0.0.1:3000/api/internal/status", {
        headers: { authorization: "Bearer ops-secret-token" },
      }),
    );
    expect(coldRes.status).toBe(503);
    expect(mocks.queryRaw).not.toHaveBeenCalled();
    expect(getInFlightRequestCount()).toBe(0);
    const coldBody = (await coldRes.json()) as {
      ok: boolean;
      ready: boolean;
      degraded: boolean;
      shuttingDown: boolean;
      reasons: string[];
      readinessReasons: string[];
      queueReasons: string[];
      queues: { available: boolean; fetchedAt: number };
      dbPool: unknown;
      pgListener: unknown;
      workers: unknown;
      sse: unknown;
      ingress: unknown;
      runtime: unknown;
    };
    expect(coldBody.ok).toBe(false);
    expect(coldBody.ready).toBe(false);
    expect(coldBody.shuttingDown).toBe(true);
    expect(coldBody.readinessReasons).toContain("shutting_down");
    expect(coldBody.queues.available).toBe(false);
    expect(typeof coldBody.queues.fetchedAt).toBe("number");
    expect(coldBody.dbPool).toBeDefined();
    expect(coldBody.workers).toBeDefined();
    expect(coldBody.runtime).toBeDefined();

    // Warm cache before shutdown is reused with 0 fresh SQL queries during shutdown.
    resetShutdownStateForTest();
    const warmRes = await GET(
      new Request("http://127.0.0.1:3000/api/internal/status", {
        headers: { authorization: "Bearer ops-secret-token" },
      }),
    );
    expect(warmRes.status).toBe(200);
    expect(mocks.queryRaw).toHaveBeenCalledTimes(1);

    markShuttingDown();
    const cachedShutdownRes = await GET(
      new Request("http://127.0.0.1:3000/api/internal/status", {
        headers: { authorization: "Bearer ops-secret-token" },
      }),
    );
    expect(cachedShutdownRes.status).toBe(503);
    expect(mocks.queryRaw).toHaveBeenCalledTimes(1);
    expect(getInFlightRequestCount()).toBe(0);
    const cachedBody = (await cachedShutdownRes.json()) as {
      shuttingDown: boolean;
      queues: { available: boolean };
    };
    expect(cachedBody.shuttingDown).toBe(true);
    expect(cachedBody.queues.available).toBe(true);
  });

  it("returns 503 with ready:false when shutdown begins while the queue backlog query is in flight", async () => {
    let resolveQuery!: (rows: unknown[]) => void;
    mocks.queryRaw.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveQuery = resolve;
        }),
    );

    const pending = GET(new Request("http://127.0.0.1:3000/api/internal/status"));
    await vi.waitFor(() => {
      expect(mocks.queryRaw).toHaveBeenCalledTimes(1);
    });
    expect(getInFlightRequestCount()).toBe(1);

    markShuttingDown();
    resolveQuery([baseBacklogRow()]);

    const res = await pending;
    expect(res.status).toBe(503);
    expect(getInFlightRequestCount()).toBe(0);
    const body = (await res.json()) as {
      ok: boolean;
      ready: boolean;
      shuttingDown: boolean;
      readinessReasons: string[];
    };
    expect(body.ok).toBe(false);
    expect(body.ready).toBe(false);
    expect(body.shuttingDown).toBe(true);
    expect(body.readinessReasons).toContain("shutting_down");
  });
});
