import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetInternalAccessForTest } from "~/server/internal-access";
import {
  resetObservabilityForTest,
  registerDbPoolMetricsProvider,
} from "~/server/observability/metrics";
import { resetRateLimitsForTest } from "~/server/rate-limit";
import { resetQueueBacklogCacheForTest } from "~/server/observability/queue-backlog";
import {
  recordWorkerStart,
  recordWorkerTick,
  resetWorkerMonitorForTest,
} from "~/server/observability/worker-monitor";
import { resetNotifyBusForTest } from "~/server/realtime/notify-bus";
import { resetSseHubForTest } from "~/server/realtime/sse-hub";
import {
  getInFlightRequestCount,
  markShuttingDown,
  resetShutdownStateForTest,
} from "~/server/shutdown";

const mocks = vi.hoisted(() => ({
  queryRaw: vi.fn(),
}));

vi.mock("~/server/db", () => ({
  db: {
    $queryRaw: mocks.queryRaw,
  },
}));

import { GET as getMetrics } from "./metrics/route";
import { GET as getStatus } from "./status/route";

const healthyQueueRow = {
  emailPending: 0,
  emailFailed: 0,
  emailUncertain: 0,
  emailOldestPendingSeconds: 0,
  sessionNoticePending: 0,
  sessionNoticeFailed: 0,
  sessionNoticeBlocked: 0,
  sessionNoticeOldestPendingSeconds: 0,
  signupNoticePending: 0,
  signupNoticeFailed: 0,
  signupNoticeOldestPendingSeconds: 0,
  refreshDue: 0,
  refreshBlocked: 0,
  refreshFailed: 0,
  refreshOldestDueSeconds: 0,
};

beforeEach(() => {
  vi.clearAllMocks();
  resetRateLimitsForTest();
  resetInternalAccessForTest();
  resetObservabilityForTest();
  resetWorkerMonitorForTest();
  resetQueueBacklogCacheForTest();
  resetNotifyBusForTest();
  resetSseHubForTest();
  resetShutdownStateForTest();
  registerDbPoolMetricsProvider(() => ({
    configured: true,
    total: 4,
    idle: 3,
    waiting: 0,
    active: 1,
    max: 20,
  }));
  mocks.queryRaw.mockResolvedValue([healthyQueueRow]);
});

afterEach(() => {
  resetRateLimitsForTest();
  resetInternalAccessForTest();
  resetObservabilityForTest();
  resetWorkerMonitorForTest();
  resetQueueBacklogCacheForTest();
  resetNotifyBusForTest();
  resetSseHubForTest();
  resetShutdownStateForTest();
  registerDbPoolMetricsProvider(null);
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("internal observability routes", () => {
  it("serves Prometheus text format on GET /api/internal/metrics when OPS_METRICS_TOKEN is unset", async () => {
    vi.stubEnv("OPS_METRICS_TOKEN", "");
    const res = await getMetrics(
      new Request("http://localhost/api/internal/metrics"),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe(
      "text/plain; version=0.0.4; charset=utf-8",
    );
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    const body = await res.text();
    expect(body).toContain("# TYPE shbs_db_pool_connections gauge");
    expect(body).toContain("# TYPE shbs_nodejs_memory_bytes gauge");
    expect(body).toContain("# TYPE shbs_queue_backlog_items gauge");
    expect(getInFlightRequestCount()).toBe(0);
  });

  it("enforces Bearer token auth via timingSafeEqual when OPS_METRICS_TOKEN is set", async () => {
    vi.stubEnv("OPS_METRICS_TOKEN", "ops-secret-token-123");

    for (const [label, handler, url] of [
      ["metrics", getMetrics, "http://localhost/api/internal/metrics"],
      ["status", getStatus, "http://localhost/api/internal/status"],
    ] as const) {
      const missing = await handler(new Request(url));
      expect(missing.status, `${label} missing`).toBe(401);
      expect(missing.headers.get("cache-control")).toBe("private, no-store");

      const wrong = await handler(
        new Request(url, {
          headers: { authorization: "Bearer wrong-token" },
        }),
      );
      expect(wrong.status, `${label} wrong`).toBe(401);

      const wrongScheme = await handler(
        new Request(url, {
          headers: { authorization: "Basic ops-secret-token-123" },
        }),
      );
      expect(wrongScheme.status, `${label} scheme`).toBe(401);

      const valid = await handler(
        new Request(url, {
          headers: { authorization: "Bearer ops-secret-token-123" },
        }),
      );
      expect(valid.status, `${label} valid`).toBe(200);
    }
  });

  it("returns structured healthy JSON on GET /api/internal/status", async () => {
    vi.stubEnv("OPS_METRICS_TOKEN", "");
    const res = await getStatus(
      new Request("http://localhost/api/internal/status"),
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    const body = (await res.json()) as {
      ok: boolean;
      degraded: boolean;
      shuttingDown: boolean;
      reasons: string[];
      dbPool: { active: number; max: number };
      pgListener: { connected: boolean };
      workers: { degraded: boolean; workers: unknown[] };
      sse: { activeStreams: number };
      ingress: { authMax: number; publicMax: number };
      queues: { available: boolean };
      runtime: { memoryBytes: { rss: number } };
    };
    expect(body.ok).toBe(true);
    expect(body.degraded).toBe(false);
    expect(body.shuttingDown).toBe(false);
    expect(body.reasons).toEqual([]);
    expect(body.dbPool).toMatchObject({ active: 1, max: 20 });
    expect(body.workers.workers).toHaveLength(5);
    expect(body.queues.available).toBe(true);
    expect(body.runtime.memoryBytes.rss).toBeGreaterThan(0);
  });

  it("reports HTTP 200 with degraded=true and reasons when a worker is degraded, and HTTP 503 during shutdown", async () => {
    vi.stubEnv("OPS_METRICS_TOKEN", "");
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(console, "error").mockImplementation(() => undefined);

    recordWorkerStart("notifications", 30_000);
    for (let i = 0; i < 3; i++) {
      await recordWorkerTick("notifications", async ({ markFailed }) => {
        markFailed(new Error("db down"));
      });
    }

    const degradedRes = await getStatus(
      new Request("http://localhost/api/internal/status"),
    );
    expect(degradedRes.status).toBe(200);
    const degradedBody = (await degradedRes.json()) as {
      ok: boolean;
      degraded: boolean;
      shuttingDown: boolean;
      reasons: string[];
    };
    expect(degradedBody.ok).toBe(false);
    expect(degradedBody.degraded).toBe(true);
    expect(degradedBody.shuttingDown).toBe(false);
    expect(degradedBody.reasons).toContain("worker_degraded:notifications");

    markShuttingDown();
    const shutdownRes = await getStatus(
      new Request("http://localhost/api/internal/status"),
    );
    expect(shutdownRes.status).toBe(503);
    const shutdownBody = (await shutdownRes.json()) as {
      ok: boolean;
      shuttingDown: boolean;
      reasons: string[];
    };
    expect(shutdownBody.ok).toBe(false);
    expect(shutdownBody.shuttingDown).toBe(true);
    expect(shutdownBody.reasons).toContain("shutting_down");
  });

  it("reports queue_backlog:* degradation reasons when queue thresholds or failure counts are exceeded", async () => {
    vi.stubEnv("OPS_METRICS_TOKEN", "");

    const cases: Array<{
      label: string;
      row: typeof healthyQueueRow;
      expectedReason: string;
    }> = [
      {
        label: "email oldest pending > 300s",
        row: { ...healthyQueueRow, emailPending: 2, emailOldestPendingSeconds: 301 },
        expectedReason: "queue_backlog:email_delivery",
      },
      {
        label: "email failed > 0",
        row: { ...healthyQueueRow, emailFailed: 1 },
        expectedReason: "queue_backlog:email_delivery",
      },
      {
        label: "email uncertain > 0",
        row: { ...healthyQueueRow, emailUncertain: 1 },
        expectedReason: "queue_backlog:email_delivery",
      },
      {
        label: "session notice oldest pending > 300s",
        row: {
          ...healthyQueueRow,
          sessionNoticePending: 1,
          sessionNoticeOldestPendingSeconds: 305,
        },
        expectedReason: "queue_backlog:session_notice",
      },
      {
        label: "session notice blocked > 0",
        row: { ...healthyQueueRow, sessionNoticeBlocked: 1 },
        expectedReason: "queue_backlog:session_notice",
      },
      {
        label: "signup notice failed > 0",
        row: { ...healthyQueueRow, signupNoticeFailed: 2 },
        expectedReason: "queue_backlog:student_signup_notice",
      },
      {
        label: "scheduled refresh blocked > 0",
        row: { ...healthyQueueRow, refreshBlocked: 1 },
        expectedReason: "queue_backlog:scheduled_program_refresh",
      },
      {
        label: "scheduled refresh due > 0",
        row: { ...healthyQueueRow, refreshDue: 1, refreshOldestDueSeconds: 10 },
        expectedReason: "queue_backlog:scheduled_program_refresh",
      },
    ];

    for (const testCase of cases) {
      resetQueueBacklogCacheForTest();
      mocks.queryRaw.mockResolvedValueOnce([testCase.row]);
      const res = await getStatus(
        new Request("http://localhost/api/internal/status"),
      );
      expect(res.status, testCase.label).toBe(200);
      const body = (await res.json()) as {
        ok: boolean;
        degraded: boolean;
        reasons: string[];
      };
      expect(body.ok, testCase.label).toBe(false);
      expect(body.degraded, testCase.label).toBe(true);
      expect(body.reasons, testCase.label).toContain(testCase.expectedReason);
    }

    // Pending items within the 300s threshold stay healthy.
    resetQueueBacklogCacheForTest();
    mocks.queryRaw.mockResolvedValueOnce([
      {
        ...healthyQueueRow,
        emailPending: 3,
        emailOldestPendingSeconds: 300,
        sessionNoticePending: 1,
        sessionNoticeOldestPendingSeconds: 120,
        signupNoticePending: 1,
        signupNoticeOldestPendingSeconds: 60,
      },
    ]);
    const okRes = await getStatus(
      new Request("http://localhost/api/internal/status"),
    );
    const okBody = (await okRes.json()) as {
      ok: boolean;
      degraded: boolean;
      reasons: string[];
    };
    expect(okBody.ok).toBe(true);
    expect(okBody.degraded).toBe(false);
    expect(okBody.reasons).toEqual([]);
  });

  it("rejects proxied requests with 404 in production when OPS_METRICS_TOKEN is unset while allowing direct container-local and authenticated requests", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("OPS_METRICS_TOKEN", "");

    const proxyHeaders = [
      ["x-signup-client-ip", "203.0.113.10"],
      ["x-forwarded-for", "203.0.113.10"],
      ["x-real-ip", "203.0.113.10"],
      ["forwarded", "for=203.0.113.10"],
    ] as const;

    for (const [label, handler, url] of [
      ["metrics", getMetrics, "http://localhost/api/internal/metrics"],
      ["status", getStatus, "http://localhost/api/internal/status"],
    ] as const) {
      for (const [headerName, headerValue] of proxyHeaders) {
        const res = await handler(
          new Request(url, { headers: { [headerName]: headerValue } }),
        );
        expect(res.status, `${label} with ${headerName}`).toBe(404);
        expect(res.headers.get("cache-control")).toBe("private, no-store");
      }

      // Direct container-local requests (no forwarding headers) succeed.
      const directRes = await handler(new Request(url));
      expect(directRes.status, `${label} direct`).toBe(200);
    }

    // With OPS_METRICS_TOKEN configured, a valid Bearer token succeeds even behind a proxy.
    vi.stubEnv("OPS_METRICS_TOKEN", "prod-scrape-secret");
    for (const [label, handler, url] of [
      ["metrics", getMetrics, "http://localhost/api/internal/metrics"],
      ["status", getStatus, "http://localhost/api/internal/status"],
    ] as const) {
      const authedProxied = await handler(
        new Request(url, {
          headers: {
            "x-forwarded-for": "203.0.113.10",
            authorization: "Bearer prod-scrape-secret",
          },
        }),
      );
      expect(authedProxied.status, `${label} authed proxied`).toBe(200);
    }
  });

  it("serves GET /api/internal/metrics from in-memory registry with zero SQL during shutdown while keeping auth first", async () => {
    vi.stubEnv("OPS_METRICS_TOKEN", "ops-shutdown-token");
    markShuttingDown();

    const unauth = await getMetrics(
      new Request("http://localhost/api/internal/metrics"),
    );
    expect(unauth.status).toBe(401);
    expect(mocks.queryRaw).not.toHaveBeenCalled();

    const res = await getMetrics(
      new Request("http://localhost/api/internal/metrics", {
        headers: { authorization: "Bearer ops-shutdown-token" },
      }),
    );
    expect(res.status).toBe(200);
    expect(mocks.queryRaw).not.toHaveBeenCalled();
    expect(getInFlightRequestCount()).toBe(0);
    const body = await res.text();
    expect(body).toContain("# TYPE shbs_db_pool_connections gauge");
    expect(body).toContain("# TYPE shbs_nodejs_memory_bytes gauge");
  });
});
