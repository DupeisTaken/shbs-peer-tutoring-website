import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  extractSafeErrorMeta,
  formatStructuredLog,
  logError,
  logInfo,
  logWarn,
} from "./logger";
import {
  boundTrpcPathLabel,
  EVENT_LOOP_WINDOW_MS,
  getDbPoolMetrics,
  getEventLoopLagSnapshot,
  incrementCounter,
  MAX_TRPC_PATH_CARDINALITY,
  observeDbPoolAcquireDuration,
  recordDbPoolError,
  recordIngressRejection,
  recordPgNotifyError,
  recordSmtpSend,
  recordSseRejection,
  recordTrpcRequest,
  registerDbPoolMetricsProvider,
  registerPgListenerMetricsProvider,
  renderPrometheusMetrics,
  resetObservabilityForTest,
  setIngressInFlight,
  setSseActiveStreams,
  startEventLoopMonitor,
  stopEventLoopMonitor,
} from "./metrics";
import {
  getWorkersSnapshot,
  recordWorkerNextWake,
  recordWorkerProbeFallback,
  recordWorkerStart,
  recordWorkerStop,
  recordWorkerTick,
  resetWorkerMonitorForTest,
  WORKER_NAMES,
} from "./worker-monitor";
import {
  evaluateOperationalStatus,
  evaluateQueueBacklogReasons,
  getQueueBacklogSnapshot,
  QUEUE_BACKLOG_CACHE_TTL_MS,
  QUEUE_BACKLOG_TIMEOUT_MS,
  QUEUE_FAILURE_WINDOW_SECONDS,
  resetQueueBacklogCacheForTest,
} from "./queue-backlog";

beforeEach(() => {
  resetObservabilityForTest();
  resetWorkerMonitorForTest();
  resetQueueBacklogCacheForTest();
});

afterEach(() => {
  resetObservabilityForTest();
  resetWorkerMonitorForTest();
  resetQueueBacklogCacheForTest();
  registerDbPoolMetricsProvider(null);
  registerPgListenerMetricsProvider(null);
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("observability structured logger", () => {
  it("sanitizes errors without leaking raw messages, stacks, SQL params, emails, or credentials", () => {
    const err = Object.assign(
      new Error(
        "postgres://admin:super-secret-pass@db:5432/prod email=alice@school.edu token=tok_123",
      ),
      {
        code: "ECONNRESET",
        errno: -54,
        syscall: "read",
        responseCode: 535,
        statusCode: 503,
        cause: { code: "57P01", message: "SENSITIVE_CAUSE_MESSAGE" },
      },
    );
    const meta = extractSafeErrorMeta(err);
    expect(meta).toEqual({
      name: "Error",
      code: "ECONNRESET",
      errno: -54,
      syscall: "read",
      responseCode: 535,
      statusCode: 503,
      causeCode: "57P01",
    });
    const serialized = JSON.stringify(meta);
    expect(serialized).not.toContain("super-secret-pass");
    expect(serialized).not.toContain("alice@school.edu");
    expect(serialized).not.toContain("tok_123");
    expect(serialized).not.toContain("SENSITIVE_CAUSE_MESSAGE");

    expect(extractSafeErrorMeta("raw secret string")).toEqual({
      type: "string",
    });
    expect(extractSafeErrorMeta({})).toEqual({ name: "UnknownError" });
  });

  it("emits valid single-line NDJSON through console.info, console.warn, and console.error", () => {
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => undefined);
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const errorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);

    logInfo("worker", "started", { worker: "notifications", cadenceMs: 30_000 });
    logWarn("db", "pool_pressure", {
      active: 18,
      max: 20,
      note: "line1\nline2",
      ts: "must-not-override",
    });
    logError("process", "unhandled_rejection", { code: "ERR_TEST" });

    expect(infoSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy).toHaveBeenCalledTimes(1);

    const infoLine = infoSpy.mock.calls[0]![0] as string;
    const warnLine = warnSpy.mock.calls[0]![0] as string;
    const errorLine = errorSpy.mock.calls[0]![0] as string;
    for (const line of [infoLine, warnLine, errorLine]) {
      expect(line).not.toContain("\n");
      expect(() => {
        JSON.parse(line);
      }).not.toThrow();
    }

    const parsedWarn = JSON.parse(warnLine) as Record<string, unknown>;
    expect(parsedWarn).toMatchObject({
      level: "warn",
      component: "db",
      event: "pool_pressure",
      active: 18,
      max: 20,
      note: "line1\nline2",
    });
    expect(parsedWarn.ts).not.toBe("must-not-override");
    expect(
      formatStructuredLog("info", "test", "evt", { omitted: undefined }),
    ).not.toContain("omitted");
  });

  it("scrubs sensitive meta keys and connection-string / Bearer substrings before truncation", () => {
    const padding = "x".repeat(500);
    const line = formatStructuredLog("warn", "security", "check", {
      secret: "top-secret-1",
      authToken: "tok-secret-2",
      password: "pw-secret-3",
      userPasswd: "pw-secret-4",
      cookieHeader: "authjs.session-token=secret-5",
      authorization: "Bearer secret-6",
      credentialId: "cred-secret-7",
      apiKey: "apikey-secret-8",
      privateKey: "key-secret-9",
      noteUrl: `${padding} postgres://admin:db-pass-straddle@db.internal:5432/app`,
      noteBearer: `${padding} Bearer header-token-straddle-xyz`,
      safeField: "keep-me",
    });

    const parsed = JSON.parse(line) as Record<string, unknown>;
    expect(parsed.safeField).toBe("keep-me");
    for (const key of [
      "secret",
      "authToken",
      "password",
      "userPasswd",
      "cookieHeader",
      "authorization",
      "credentialId",
      "apiKey",
      "privateKey",
    ]) {
      expect(parsed[key], key).toBe("[REDACTED]");
    }
    expect(line).not.toContain("top-secret-1");
    expect(line).not.toContain("tok-secret-2");
    expect(line).not.toContain("pw-secret-3");
    expect(line).not.toContain("pw-secret-4");
    expect(line).not.toContain("secret-5");
    expect(line).not.toContain("secret-6");
    expect(line).not.toContain("cred-secret-7");
    expect(line).not.toContain("apikey-secret-8");
    expect(line).not.toContain("key-secret-9");
    expect(line).not.toContain("db-pass-straddle");
    expect(line).not.toContain("header-token-straddle-xyz");
    expect(String(parsed.noteUrl).length).toBeLessThanOrEqual(512);
    expect(String(parsed.noteBearer).length).toBeLessThanOrEqual(512);
  });
});

describe("observability Prometheus metrics registry", () => {
  it("renders valid Prometheus 0.0.4 text with escaped labels, counters, gauges, histograms, and providers", () => {
    registerDbPoolMetricsProvider(() => ({
      configured: true,
      total: 10,
      idle: 4,
      waiting: 1,
      active: 6,
      max: 20,
    }));
    registerPgListenerMetricsProvider(() => ({
      started: true,
      stopped: false,
      connected: true,
      hasConnectedOnce: true,
      disconnectCount: 2,
      reconnectAttempts: 0,
      lastConnectedAt: 1_700_000_000_000,
      lastDisconnectedAt: 1_699_999_990_000,
      disconnectedSeconds: 0,
      publishErrors: 1,
      subscriberErrors: 0,
    }));

    recordDbPoolError();
    observeDbPoolAcquireDuration(0.015);
    recordPgNotifyError("publish");
    setIngressInFlight("public", 3);
    setIngressInFlight("auth", 1);
    recordIngressRejection("public", 429);
    setSseActiveStreams(5);
    recordSseRejection("user_cap");
    recordTrpcRequest("schedule.list", "query", true, 0.042);
    recordSmtpSend("SECURITY", "delivered", 0.3);
    incrementCounter(
      "shbs_custom_escape_total",
      "Help with \\ and\nnewline",
      { label: 'quote"slash\\nl\n' },
      2,
    );

    expect(getDbPoolMetrics()).toEqual({
      configured: true,
      total: 10,
      idle: 4,
      waiting: 1,
      active: 6,
      max: 20,
      errorsTotal: 1,
    });

    startEventLoopMonitor();
    const lag = getEventLoopLagSnapshot();
    expect(lag.enabled).toBe(true);

    const output = renderPrometheusMetrics();
    expect(output).toContain("# TYPE shbs_db_pool_connections gauge");
    expect(output).toContain('shbs_db_pool_connections{state="active"} 6');
    expect(output).toContain('shbs_db_pool_connections{state="waiting"} 1');
    expect(output).toContain("shbs_db_pool_errors_total 1");
    expect(output).toContain(
      'shbs_db_pool_acquire_duration_seconds_bucket{le="0.025"} 1',
    );
    expect(output).toContain("shbs_pg_listener_connected 1");
    expect(output).toContain("shbs_pg_listener_disconnects_total 2");
    expect(output).toContain('shbs_pg_notify_errors_total{kind="publish"} 1');
    expect(output).toContain('shbs_ingress_inflight{pool="public"} 3');
    expect(output).toContain(
      'shbs_ingress_rejected_total{pool="public",status="429"} 1',
    );
    expect(output).toContain("shbs_sse_active_streams 5");
    expect(output).toContain('shbs_sse_rejected_total{reason="user_cap"} 1');
    expect(output).toContain(
      'shbs_trpc_requests_total{path="schedule.list",status="ok",type="query"} 1',
    );
    expect(output).toContain(
      'shbs_smtp_sends_total{category="SECURITY",outcome="delivered"} 1',
    );
    expect(output).toContain("shbs_nodejs_memory_bytes");
    expect(output).toContain("shbs_process_uptime_seconds");
    expect(output).toContain("shbs_nodejs_eventloop_lag_seconds");
    expect(output).toContain(
      'shbs_custom_escape_total{label="quote\\"slash\\\\nl\\n"} 2',
    );

    stopEventLoopMonitor();
    expect(getEventLoopLagSnapshot().enabled).toBe(false);
  });

  it("resets monitorEventLoopDelay on a 60s sliding window so old spikes do not pin maxMs forever", () => {
    vi.useFakeTimers();
    const base = new Date("2026-11-01T12:00:00Z").getTime();
    vi.setSystemTime(base);

    startEventLoopMonitor();
    const reg = (
      globalThis as unknown as {
        shbsObservabilityRegistry: {
          eventLoopMonitor: { reset: () => void };
        };
      }
    ).shbsObservabilityRegistry;
    const resetSpy = vi.spyOn(reg.eventLoopMonitor, "reset");

    // Within the first 60s window, monitor.reset() is not called.
    expect(getEventLoopLagSnapshot(base + EVENT_LOOP_WINDOW_MS - 1).enabled).toBe(
      true,
    );
    expect(resetSpy).not.toHaveBeenCalled();

    // At >= 60s, snapshot reads the completed window and resets for the next window.
    expect(getEventLoopLagSnapshot(base + EVENT_LOOP_WINDOW_MS).enabled).toBe(true);
    expect(resetSpy).toHaveBeenCalledTimes(1);

    // Another 59.999s passes without another reset; at +120s resets again.
    getEventLoopLagSnapshot(base + 2 * EVENT_LOOP_WINDOW_MS - 1);
    expect(resetSpy).toHaveBeenCalledTimes(1);
    getEventLoopLagSnapshot(base + 2 * EVENT_LOOP_WINDOW_MS);
    expect(resetSpy).toHaveBeenCalledTimes(2);
  });

  it("caps distinct tRPC path labels at MAX_TRPC_PATH_CARDINALITY and routes overflow to __other__", () => {
    for (let i = 0; i < MAX_TRPC_PATH_CARDINALITY; i++) {
      expect(boundTrpcPathLabel(`router.proc_${i}`)).toBe(`router.proc_${i}`);
    }
    expect(boundTrpcPathLabel("router.proc_0")).toBe("router.proc_0");
    expect(boundTrpcPathLabel("router.overflow_a")).toBe("__other__");
    expect(boundTrpcPathLabel("router.overflow_b")).toBe("__other__");

    recordTrpcRequest("router.overflow_c", "mutation", false, 0.01);
    const prom = renderPrometheusMetrics();
    expect(prom).toContain(
      'shbs_trpc_requests_total{path="__other__",status="error",type="mutation"} 1',
    );
    expect(prom).not.toContain("router.overflow_c");
  });
});

describe("observability worker monitor", () => {
  it("tracks all 5 workers, failures, degraded escalation at >=3 failures, recovery, and probe fallbacks", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const errorSpy = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => undefined);

    const initial = getWorkersSnapshot();
    expect(initial.workers.map((w) => w.name)).toEqual([...WORKER_NAMES]);
    expect(initial.degraded).toBe(false);

    recordWorkerStart("notifications", 30_000);
    recordWorkerProbeFallback(
      "notifications",
      Object.assign(new Error("secret probe detail"), { code: "P1001" }),
    );
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy.mock.calls[0]![0]).toContain('"event":"probe_fallback"');
    expect(warnSpy.mock.calls[0]![0]).not.toContain("secret probe detail");

    // 1st and 2nd failures warn without triggering degraded state.
    await expect(
      recordWorkerTick("notifications", async () => {
        throw Object.assign(new Error("fail 1"), { code: "E1" });
      }),
    ).rejects.toThrow("fail 1");
    await recordWorkerTick("notifications", async ({ markFailed }) => {
      markFailed(Object.assign(new Error("fail 2"), { code: "E2" }));
    });
    expect(getWorkersSnapshot().degraded).toBe(false);
    expect(errorSpy).not.toHaveBeenCalled();

    // 3rd consecutive failure escalates to logError and marks degraded.
    await recordWorkerTick("notifications", async ({ markFailed }) => {
      markFailed(Object.assign(new Error("fail 3"), { code: "E3" }));
    });
    const degradedSnap = getWorkersSnapshot();
    expect(degradedSnap.degraded).toBe(true);
    expect(degradedSnap.degradedWorkers).toEqual(["notifications"]);
    const notif = degradedSnap.workers.find((w) => w.name === "notifications")!;
    expect(notif.consecutiveFailures).toBe(3);
    expect(notif.totalTicks).toBe(3);
    expect(notif.totalErrors).toBe(3);
    expect(notif.probeFallbacks).toBe(1);
    expect(notif.degradedReasons).toContain("consecutive_failures");
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy.mock.calls[0]![0]).toContain('"degraded":true');

    // Successful tick recovers and emits structured recovery log.
    await recordWorkerTick("notifications", async () => undefined);
    const recoveredSnap = getWorkersSnapshot();
    expect(recoveredSnap.degraded).toBe(false);
    expect(
      recoveredSnap.workers.find((w) => w.name === "notifications")!
        .consecutiveFailures,
    ).toBe(0);
    expect(infoSpy).toHaveBeenCalledTimes(1);
    expect(infoSpy.mock.calls[0]![0]).toContain('"event":"tick_recovered"');

    recordWorkerStop("notifications");
  });

  it("detects stuck in-flight ticks (>120s) and overdue ticks while respecting nextWakeAtMs", async () => {
    vi.useFakeTimers();
    const base = new Date("2026-11-01T12:00:00Z").getTime();
    vi.setSystemTime(base);

    recordWorkerStart("school-hours", 60_000);
    let release!: () => void;
    const inflight = recordWorkerTick(
      "school-hours",
      () =>
        new Promise<void>((resolve) => {
          release = resolve;
        }),
    );

    expect(getWorkersSnapshot(base + 120_000).degraded).toBe(false);
    const stuck = getWorkersSnapshot(base + 120_001);
    expect(stuck.degraded).toBe(true);
    expect(
      stuck.workers.find((w) => w.name === "school-hours")!.degradedReasons,
    ).toEqual(["tick_stuck"]);

    release();
    await inflight;

    // Completed at base: overdue threshold without nextWakeAtMs is base + max(120_000, 180_000) = base + 180_000.
    expect(getWorkersSnapshot(base + 180_000).degraded).toBe(false);
    const overdue = getWorkersSnapshot(base + 180_001);
    expect(overdue.degraded).toBe(true);
    expect(
      overdue.workers.find((w) => w.name === "school-hours")!.degradedReasons,
    ).toEqual(["tick_overdue"]);

    // When sleeping intentionally until a future nextWakeAtMs, worker is NOT overdue until nextWakeAtMs + 180_000.
    recordWorkerNextWake("school-hours", base + 3_600_000);
    expect(getWorkersSnapshot(base + 3_600_000 + 180_000).degraded).toBe(false);
    expect(getWorkersSnapshot(base + 3_600_000 + 180_001).degraded).toBe(true);

    // Non-immediate wake at base + 2_000_000 sets nextWakeAtMs = wakeTime so worker gets its 180s grace window.
    const wakeAt = base + 2_000_000;
    recordWorkerNextWake("school-hours", wakeAt);
    expect(getWorkersSnapshot(wakeAt + 60_000).degraded).toBe(false);
    expect(getWorkersSnapshot(wakeAt + 180_000).degraded).toBe(false);
    expect(getWorkersSnapshot(wakeAt + 180_001).degraded).toBe(true);

    // Stopping clears overdue status.
    recordWorkerStop("school-hours");
    expect(getWorkersSnapshot(base + 9_999_999).degraded).toBe(false);
  });
});

describe("observability queue backlog collector", () => {
  const sampleRow = {
    emailPending: 4,
    emailFailed: 1,
    emailUncertain: 2,
    emailOldestPendingSeconds: 45.5,
    sessionNoticePending: 3,
    sessionNoticeFailed: 0,
    sessionNoticeBlocked: 1,
    sessionNoticeOldestPendingSeconds: 12.25,
    signupNoticePending: 2,
    signupNoticeFailed: 1,
    signupNoticeOldestPendingSeconds: 30,
    refreshDue: 1,
    refreshBlocked: 0,
    refreshFailed: 0,
    refreshOldestDueSeconds: 15,
  };

  it("caches results for 30s, coalesces concurrent queries, and updates Prometheus gauges", async () => {
    vi.useFakeTimers();
    let resolveQuery!: (rows: (typeof sampleRow)[]) => void;
    const queryRaw = vi.fn().mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveQuery = resolve;
        }),
    );

    const p1 = getQueueBacklogSnapshot({ $queryRaw: queryRaw });
    const p2 = getQueueBacklogSnapshot({ $queryRaw: queryRaw });
    expect(queryRaw).toHaveBeenCalledTimes(1);
    const sqlText = (queryRaw.mock.calls[0]![0] as TemplateStringsArray).join(
      " ",
    );
    expect(sqlText).toContain('"outcomeReviewedAt" IS NULL');
    expect(sqlText).toContain('"outcomeReviewedAt" IS NOT NULL');
    expect(sqlText).toContain("UNCERTAIN_RECOVERY");

    resolveQuery([sampleRow]);
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toEqual(r2);
    expect(r1.available).toBe(true);
    if (r1.available) {
      expect(r1.emailDelivery).toEqual({
        pending: 4,
        failed: 1,
        uncertain: 2,
        oldestPendingSeconds: 45.5,
      });
      expect(r1.scheduledProgramRefresh.due).toBe(1);
    }

    const prom = renderPrometheusMetrics();
    expect(prom).toContain(
      'shbs_queue_backlog_items{queue="email_delivery",state="pending"} 4',
    );
    expect(prom).toContain(
      'shbs_queue_oldest_pending_seconds{queue="session_notice"} 12.25',
    );

    // Within 30s TTL, cached result is served without re-querying.
    await vi.advanceTimersByTimeAsync(QUEUE_BACKLOG_CACHE_TTL_MS - 1);
    await getQueueBacklogSnapshot({ $queryRaw: queryRaw });
    expect(queryRaw).toHaveBeenCalledTimes(1);

    // After 30s TTL, re-queries DB.
    queryRaw.mockResolvedValueOnce([sampleRow]);
    await vi.advanceTimersByTimeAsync(1);
    await getQueueBacklogSnapshot({ $queryRaw: queryRaw });
    expect(queryRaw).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("fails safely on mock DB, query errors, and 3s timeouts with zero lingering timers", async () => {
    vi.useFakeTimers();
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    // Mock DB without $queryRaw returns available: false without warning.
    const mockRes = await getQueueBacklogSnapshot({});
    expect(mockRes.available).toBe(false);
    expect(warnSpy).not.toHaveBeenCalled();

    // Query error returns available: false and logs safe metadata.
    const failingDb = {
      $queryRaw: vi.fn().mockRejectedValueOnce(
        Object.assign(new Error("SENSITIVE_SQL_DETAIL"), { code: "P1001" }),
      ),
    };
    const errRes = await getQueueBacklogSnapshot(failingDb);
    expect(errRes.available).toBe(false);
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy.mock.calls[0]![0]).not.toContain("SENSITIVE_SQL_DETAIL");

    // Timeout after 3s returns available: false and leaves zero timers.
    let rejectLate!: (err: Error) => void;
    const slowDb = {
      $queryRaw: vi.fn().mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            rejectLate = reject;
          }),
      ),
    };
    const slowPromise = getQueueBacklogSnapshot(slowDb);
    await vi.advanceTimersByTimeAsync(QUEUE_BACKLOG_TIMEOUT_MS);
    const slowRes = await slowPromise;
    expect(slowRes.available).toBe(false);
    expect(vi.getTimerCount()).toBe(0);

    rejectLate(new Error("late failure"));
    await Promise.resolve();
  });

  it("separates windowed recent failures from historical terminal rows and decouples slot readiness from business-queue alerts", async () => {
    const queryRaw = vi.fn().mockResolvedValueOnce([
      {
        emailPending: 0,
        emailFailed: 0,
        emailUncertain: 0,
        emailHistoricalFailed: 19,
        emailHistoricalUncertain: 3,
        emailOldestPendingSeconds: 0,
        sessionNoticePending: 0,
        sessionNoticeFailed: 0,
        sessionNoticeBlocked: 0,
        sessionNoticeHistoricalFailed: 4,
        sessionNoticeHistoricalBlocked: 2,
        sessionNoticeOldestPendingSeconds: 0,
        signupNoticePending: 0,
        signupNoticeFailed: 0,
        signupNoticeHistoricalFailed: 7,
        signupNoticeOldestPendingSeconds: 0,
        refreshDue: 0,
        refreshBlocked: 0,
        refreshFailed: 0,
        refreshHistoricalBlocked: 1,
        refreshHistoricalFailed: 2,
        refreshOldestDueSeconds: 0,
      },
    ]);

    const snapshot = await getQueueBacklogSnapshot({ $queryRaw: queryRaw });
    expect(queryRaw).toHaveBeenCalledTimes(1);
    const firstCall = queryRaw.mock.calls[0] as unknown[] | undefined;
    expect(firstCall?.[1]).toBe(QUEUE_FAILURE_WINDOW_SECONDS);
    expect(snapshot.available).toBe(true);
    if (!snapshot.available) return;

    expect(snapshot.windowSeconds).toBe(QUEUE_FAILURE_WINDOW_SECONDS);
    expect(snapshot.historical).toEqual({
      emailDelivery: { failed: 19, uncertain: 3 },
      sessionNotice: { failed: 4, blocked: 2 },
      studentSignupNotice: { failed: 7 },
      scheduledProgramRefresh: { blocked: 1, failed: 2 },
    });

    // Historical-only failures must NOT degrade status.
    expect(evaluateQueueBacklogReasons(snapshot)).toEqual([]);
    const healthyEval = evaluateOperationalStatus({
      shuttingDown: false,
      dbPool: { configured: true, waiting: 0, active: 2, max: 20 },
      pgListener: { started: true, connected: true },
      workers: { degraded: false, degradedWorkers: [] },
      queues: snapshot,
    });
    expect(healthyEval).toEqual({
      ok: true,
      ready: true,
      degraded: false,
      reasons: [],
      readinessReasons: [],
      queueReasons: [],
    });

    // A recent failure degrades status (ok: false, degraded: true) while keeping slot ready: true.
    const recentFailureEval = evaluateOperationalStatus({
      shuttingDown: false,
      dbPool: { configured: true, waiting: 0, active: 2, max: 20 },
      pgListener: { started: true, connected: true },
      workers: { degraded: false, degradedWorkers: [] },
      queues: {
        ...snapshot,
        emailDelivery: { ...snapshot.emailDelivery, failed: 1 },
      },
    });
    expect(recentFailureEval.ok).toBe(false);
    expect(recentFailureEval.ready).toBe(true);
    expect(recentFailureEval.degraded).toBe(true);
    expect(recentFailureEval.readinessReasons).toEqual([]);
    expect(recentFailureEval.queueReasons).toEqual([
      "queue_backlog:email_delivery",
    ]);

    // Process/DB/worker fault sets ready: false.
    const notReadyEval = evaluateOperationalStatus({
      shuttingDown: false,
      dbPool: { configured: true, waiting: 2, active: 20, max: 20 },
      pgListener: { started: true, connected: false },
      workers: { degraded: true, degradedWorkers: ["notifications"] },
      queues: { available: false, fetchedAt: Date.now() },
    });
    expect(notReadyEval.ok).toBe(false);
    expect(notReadyEval.ready).toBe(false);
    expect(notReadyEval.degraded).toBe(true);
    expect(notReadyEval.readinessReasons).toEqual([
      "db_pool_waiting",
      "db_pool_saturated",
      "pg_listener_disconnected",
      "worker_degraded:notifications",
      "queues_unavailable",
    ]);
  });
});
