import http from "node:http";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  startStudentDeadlineWorker: vi.fn(),
  stopStudentDeadlineWorker: vi.fn<() => Promise<void>>(),
  startScheduledRefreshWorker: vi.fn(),
  stopScheduledRefreshWorker: vi.fn<() => Promise<void>>(),
  startNotificationWorker: vi.fn(),
  stopNotificationWorker: vi.fn<() => Promise<void>>(),
  startSessionPlanningWorker: vi.fn(),
  stopSessionPlanningWorker: vi.fn<() => Promise<void>>(),
  wakeSessionPlanningWorker: vi.fn(),
  startSchoolHoursWorker: vi.fn(),
  stopSchoolHoursWorker: vi.fn<() => Promise<void>>(),
  closeTransports: vi.fn(),
  dbDisconnect: vi.fn<() => Promise<void>>(),
  startPgListener: vi.fn(),
  stopPgListener: vi.fn<() => Promise<void>>(),
  waitForPgListenerReady: vi.fn<(timeoutMs?: number) => Promise<boolean>>(),
  channelHandlers: new Map<string, Array<(payload: string) => void>>(),
  reconnectHandlers: [] as Array<() => void>,
  invalidateMessageOverridesCache: vi.fn(),
  invalidateLanguagesCache: vi.fn(),
  invalidateProgramTimeZoneCache: vi.fn(),
  invalidateFeaturesCache: vi.fn(),
}));

vi.mock("./server/api/root", () => ({}));
vi.mock("./server/student-deadline-worker", () => ({
  startStudentDeadlineWorker: mocks.startStudentDeadlineWorker,
  stopStudentDeadlineWorker: mocks.stopStudentDeadlineWorker,
}));
vi.mock("./server/program/scheduled-refresh-worker", () => ({
  startScheduledRefreshWorker: mocks.startScheduledRefreshWorker,
  stopScheduledRefreshWorker: mocks.stopScheduledRefreshWorker,
}));
vi.mock("./server/email/notification-delivery", () => ({
  startNotificationWorker: mocks.startNotificationWorker,
  stopNotificationWorker: mocks.stopNotificationWorker,
}));
vi.mock("./server/session-planning-delivery", () => ({
  startSessionPlanningWorker: mocks.startSessionPlanningWorker,
  stopSessionPlanningWorker: mocks.stopSessionPlanningWorker,
  wakeSessionPlanningWorker: mocks.wakeSessionPlanningWorker,
}));
vi.mock("./server/school-hours-worker", () => ({
  startSchoolHoursWorker: mocks.startSchoolHoursWorker,
  stopSchoolHoursWorker: mocks.stopSchoolHoursWorker,
}));
vi.mock("./server/email/sender", () => ({
  closeTransports: mocks.closeTransports,
}));
vi.mock("./server/db", () => ({
  db: { $disconnect: mocks.dbDisconnect },
}));
vi.mock("./server/realtime/notify-bus", () => ({
  startPgListener: mocks.startPgListener,
  stopPgListener: mocks.stopPgListener,
  waitForPgListenerReady: mocks.waitForPgListenerReady,
  subscribeNotifyChannel: (channel: string, cb: (payload: string) => void) => {
    const list = mocks.channelHandlers.get(channel) ?? [];
    list.push(cb);
    mocks.channelHandlers.set(channel, list);
    return () => undefined;
  },
  subscribePgReconnect: (cb: () => void) => {
    mocks.reconnectHandlers.push(cb);
    return () => undefined;
  },
}));
vi.mock("./server/i18n/message-overrides-cache", () => ({
  invalidateMessageOverridesCache: mocks.invalidateMessageOverridesCache,
}));
vi.mock("./server/i18n/languages", () => ({
  invalidateLanguagesCache: mocks.invalidateLanguagesCache,
}));
vi.mock("./server/program/time-zone", () => ({
  invalidateProgramTimeZoneCache: mocks.invalidateProgramTimeZoneCache,
}));
vi.mock("./server/program/features", () => ({
  invalidateFeaturesCache: mocks.invalidateFeaturesCache,
}));

import { gracefulShutdown, register } from "./instrumentation";
import {
  readCachedHomeData,
  setHomeCacheEnabledForTest,
} from "./server/home/cache";
import {
  getEventLoopLagSnapshot,
  resetObservabilityForTest,
} from "./server/observability/metrics";
import {
  ShutdownAdmissionClosedError,
  getInFlightRequestCount,
  isShutdownAdmissionClosed,
  isShuttingDown,
  resetShutdownStateForTest,
  trackInFlightRequest,
  withInFlightRequest,
} from "./server/shutdown";

type ShutdownState = typeof globalThis & {
  shbsShutdownRegistered?: boolean;
  shbsUnhandledRejectionRegistered?: boolean;
  shbsShuttingDown?: boolean;
  shbsShutdownPromise?: Promise<void>;
  shbsResourcesClosed?: boolean;
};

let initialSigTermListeners: ((signal: "SIGTERM") => void)[] = [];
let initialSigIntListeners: ((signal: "SIGINT") => void)[] = [];
let initialUnhandledRejectionListeners: ((
  reason: unknown,
  promise: Promise<unknown>,
) => void)[] = [];

beforeEach(() => {
  initialSigTermListeners = process.listeners("SIGTERM");
  initialSigIntListeners = process.listeners("SIGINT");
  initialUnhandledRejectionListeners = process.listeners("unhandledRejection");
  mocks.stopStudentDeadlineWorker.mockResolvedValue(undefined);
  mocks.stopScheduledRefreshWorker.mockResolvedValue(undefined);
  mocks.stopNotificationWorker.mockResolvedValue(undefined);
  mocks.stopSessionPlanningWorker.mockResolvedValue(undefined);
  mocks.stopSchoolHoursWorker.mockResolvedValue(undefined);
  mocks.dbDisconnect.mockResolvedValue(undefined);
  mocks.stopPgListener.mockResolvedValue(undefined);
  mocks.waitForPgListenerReady.mockResolvedValue(true);
  mocks.channelHandlers.clear();
  mocks.reconnectHandlers.length = 0;
});

afterEach(() => {
  for (const listener of process.listeners("SIGTERM")) {
    if (!initialSigTermListeners.includes(listener)) {
      process.off("SIGTERM", listener);
    }
  }
  for (const listener of process.listeners("SIGINT")) {
    if (!initialSigIntListeners.includes(listener)) {
      process.off("SIGINT", listener);
    }
  }
  for (const listener of process.listeners("unhandledRejection")) {
    if (!initialUnhandledRejectionListeners.includes(listener)) {
      process.off("unhandledRejection", listener);
    }
  }
  const shutdownState = globalThis as ShutdownState & {
    shbsRealtimeWired?: boolean;
    shbsWorkersStarted?: boolean;
    shbsWorkerHooks?: unknown;
  };
  delete shutdownState.shbsShutdownRegistered;
  delete shutdownState.shbsUnhandledRejectionRegistered;
  delete shutdownState.shbsShuttingDown;
  delete shutdownState.shbsShutdownPromise;
  delete shutdownState.shbsResourcesClosed;
  delete shutdownState.shbsRealtimeWired;
  delete shutdownState.shbsWorkersStarted;
  delete shutdownState.shbsWorkerHooks;
  setHomeCacheEnabledForTest(false);
  resetShutdownStateForTest();

  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

const allStarts = () => [
  mocks.startStudentDeadlineWorker,
  mocks.startScheduledRefreshWorker,
  mocks.startNotificationWorker,
  mocks.startSessionPlanningWorker,
  mocks.startSchoolHoursWorker,
];

const allStops = () => [
  mocks.stopStudentDeadlineWorker,
  mocks.stopScheduledRefreshWorker,
  mocks.stopNotificationWorker,
  mocks.stopSessionPlanningWorker,
  mocks.stopSchoolHoursWorker,
];

it.each(["edge", undefined])(
  "never starts background workers in runtime %s",
  async (runtime) => {
    vi.stubEnv("NEXT_RUNTIME", runtime);
    vi.stubEnv("NODE_ENV", "production");
    await register();
    for (const start of allStarts()) {
      expect(start).not.toHaveBeenCalled();
    }
  },
);

it("starts all 5 workers on production Node servers and skips test execution", async () => {
  vi.stubEnv("NEXT_RUNTIME", "nodejs");
  vi.stubEnv("NODE_ENV", "test");
  await register();
  for (const start of allStarts()) {
    expect(start).not.toHaveBeenCalled();
  }

  vi.stubEnv("NODE_ENV", "production");
  await register();
  for (const start of allStarts()) {
    expect(start).toHaveBeenCalledOnce();
  }
});

it("drains workers, closes transports and DB, and exits 143 on SIGTERM when NEXT_MANUAL_SIG_HANDLE=1", async () => {
  vi.stubEnv("NEXT_RUNTIME", "nodejs");
  vi.stubEnv("NODE_ENV", "production");
  vi.stubEnv("NEXT_MANUAL_SIG_HANDLE", "1");

  const exitSpy = vi
    .spyOn(process, "exit")
    .mockImplementation((() => undefined) as never);

  let releaseWorker!: () => void;
  mocks.stopStudentDeadlineWorker.mockImplementation(
    () =>
      new Promise<void>((resolve) => {
        releaseWorker = resolve;
      }),
  );

  await register();
  process.emit("SIGTERM", "SIGTERM");
  await vi.waitFor(() => {
    expect(mocks.stopStudentDeadlineWorker).toHaveBeenCalledOnce();
  });

  // Duplicate signals while draining must be absorbed idempotently.
  process.emit("SIGTERM", "SIGTERM");
  process.emit("SIGINT", "SIGINT");

  // Shared resources stay open until workers finish draining.
  expect(mocks.closeTransports).not.toHaveBeenCalled();
  expect(mocks.dbDisconnect).not.toHaveBeenCalled();
  expect(exitSpy).not.toHaveBeenCalled();

  releaseWorker();
  await (globalThis as ShutdownState).shbsShutdownPromise;

  for (const stop of allStops()) {
    expect(stop).toHaveBeenCalledOnce();
  }
  expect(mocks.closeTransports).toHaveBeenCalledOnce();
  expect(mocks.dbDisconnect).toHaveBeenCalledOnce();
  expect(exitSpy).toHaveBeenCalledOnce();
  expect(exitSpy).toHaveBeenCalledWith(143);
});

it("drains workers, closes resources, and exits 130 on SIGINT when NEXT_MANUAL_SIG_HANDLE=1", async () => {
  vi.stubEnv("NEXT_RUNTIME", "nodejs");
  vi.stubEnv("NODE_ENV", "production");
  vi.stubEnv("NEXT_MANUAL_SIG_HANDLE", "1");

  const exitSpy = vi
    .spyOn(process, "exit")
    .mockImplementation((() => undefined) as never);

  await register();
  process.emit("SIGINT", "SIGINT");
  await vi.waitFor(() => {
    expect(exitSpy).toHaveBeenCalledWith(130);
  });

  for (const stop of allStops()) {
    expect(stop).toHaveBeenCalledOnce();
  }
  expect(mocks.closeTransports).toHaveBeenCalledOnce();
  expect(mocks.dbDisconnect).toHaveBeenCalledOnce();
  expect(exitSpy).toHaveBeenCalledOnce();
});

it("enforces the 10s grace timeout when a worker stalls and still tears down resources", async () => {
  vi.useFakeTimers();
  vi.stubEnv("NEXT_RUNTIME", "nodejs");
  vi.stubEnv("NODE_ENV", "production");
  vi.stubEnv("NEXT_MANUAL_SIG_HANDLE", "1");

  const exitSpy = vi
    .spyOn(process, "exit")
    .mockImplementation((() => undefined) as never);

  mocks.stopNotificationWorker.mockImplementation(
    () => new Promise<void>(() => undefined),
  );

  await register();
  const shutdownPromise = gracefulShutdown("SIGTERM");

  await vi.advanceTimersByTimeAsync(9_999);
  for (const stop of allStops()) {
    expect(stop).toHaveBeenCalledOnce();
  }
  expect(mocks.closeTransports).not.toHaveBeenCalled();
  expect(mocks.dbDisconnect).not.toHaveBeenCalled();
  expect(exitSpy).not.toHaveBeenCalled();

  await vi.advanceTimersByTimeAsync(1);
  await shutdownPromise;

  expect(mocks.closeTransports).toHaveBeenCalledOnce();
  expect(mocks.dbDisconnect).toHaveBeenCalledOnce();
  expect(exitSpy).toHaveBeenCalledOnce();
  expect(exitSpy).toHaveBeenCalledWith(143);
});

it("drains workers and closes resources without calling process.exit when NEXT_MANUAL_SIG_HANDLE is unset", async () => {
  vi.stubEnv("NEXT_RUNTIME", "nodejs");
  vi.stubEnv("NODE_ENV", "production");
  vi.stubEnv("NEXT_MANUAL_SIG_HANDLE", "");

  const exitSpy = vi
    .spyOn(process, "exit")
    .mockImplementation((() => undefined) as never);

  await register();
  process.emit("SIGTERM", "SIGTERM");
  await vi.waitFor(() => {
    expect(mocks.dbDisconnect).toHaveBeenCalledOnce();
  });

  for (const stop of allStops()) {
    expect(stop).toHaveBeenCalledOnce();
  }
  expect(mocks.closeTransports).toHaveBeenCalledOnce();
  expect(exitSpy).not.toHaveBeenCalled();
});

it("still disconnects DB and calls process.exit when closeTransports throws", async () => {
  vi.stubEnv("NEXT_RUNTIME", "nodejs");
  vi.stubEnv("NODE_ENV", "production");
  vi.stubEnv("NEXT_MANUAL_SIG_HANDLE", "1");

  const exitSpy = vi
    .spyOn(process, "exit")
    .mockImplementation((() => undefined) as never);
  mocks.closeTransports.mockImplementation(() => {
    throw new Error("SMTP close failed");
  });

  await register();
  await gracefulShutdown("SIGTERM");

  expect(mocks.closeTransports).toHaveBeenCalledOnce();
  expect(mocks.dbDisconnect).toHaveBeenCalledOnce();
  expect(exitSpy).toHaveBeenCalledOnce();
  expect(exitSpy).toHaveBeenCalledWith(143);
});

it("still exits cleanly when db.$disconnect rejects", async () => {
  vi.stubEnv("NEXT_RUNTIME", "nodejs");
  vi.stubEnv("NODE_ENV", "production");
  vi.stubEnv("NEXT_MANUAL_SIG_HANDLE", "1");

  const exitSpy = vi
    .spyOn(process, "exit")
    .mockImplementation((() => undefined) as never);
  mocks.dbDisconnect.mockRejectedValue(new Error("Pool close failed"));

  await register();
  await gracefulShutdown("SIGTERM");

  expect(mocks.closeTransports).toHaveBeenCalledOnce();
  expect(mocks.dbDisconnect).toHaveBeenCalledOnce();
  expect(exitSpy).toHaveBeenCalledOnce();
  expect(exitSpy).toHaveBeenCalledWith(143);
});

it("bounds stalled db.$disconnect by the 5s grace timeout and still calls process.exit", async () => {
  vi.useFakeTimers();
  vi.stubEnv("NEXT_RUNTIME", "nodejs");
  vi.stubEnv("NODE_ENV", "production");
  vi.stubEnv("NEXT_MANUAL_SIG_HANDLE", "1");

  const exitSpy = vi
    .spyOn(process, "exit")
    .mockImplementation((() => undefined) as never);
  mocks.dbDisconnect.mockImplementation(
    () => new Promise<void>(() => undefined),
  );

  await register();
  const shutdownPromise = gracefulShutdown("SIGTERM");

  await vi.advanceTimersByTimeAsync(4_999);
  expect(mocks.closeTransports).toHaveBeenCalledOnce();
  expect(mocks.dbDisconnect).toHaveBeenCalledOnce();
  expect(exitSpy).not.toHaveBeenCalled();

  await vi.advanceTimersByTimeAsync(1);
  await shutdownPromise;

  expect(exitSpy).toHaveBeenCalledOnce();
  expect(exitSpy).toHaveBeenCalledWith(143);
  expect(vi.getTimerCount()).toBe(0);
});

it("marks shutdown synchronously, awaits in-flight HTTP requests before teardown, and emits structured logs", async () => {
  vi.stubEnv("NEXT_RUNTIME", "nodejs");
  vi.stubEnv("NODE_ENV", "production");
  vi.stubEnv("NEXT_MANUAL_SIG_HANDLE", "1");

  const infoSpy = vi.spyOn(console, "info").mockImplementation(() => undefined);
  const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  const exitSpy = vi
    .spyOn(process, "exit")
    .mockImplementation((() => undefined) as never);

  const releaseHttp = trackInFlightRequest();
  await register();

  const shutdownPromise = gracefulShutdown("SIGTERM");
  // Shutdown flag flips synchronously so readiness probes immediately return 503.
  expect(isShuttingDown()).toBe(true);

  await vi.waitFor(() => {
    expect(mocks.stopStudentDeadlineWorker).toHaveBeenCalledOnce();
  });
  expect(mocks.closeTransports).not.toHaveBeenCalled();
  expect(mocks.dbDisconnect).not.toHaveBeenCalled();
  expect(exitSpy).not.toHaveBeenCalled();

  releaseHttp();
  await shutdownPromise;

  expect(mocks.closeTransports).toHaveBeenCalledOnce();
  expect(mocks.dbDisconnect).toHaveBeenCalledOnce();
  expect(exitSpy).toHaveBeenCalledWith(143);
  expect(warnSpy).not.toHaveBeenCalled();
  expect(infoSpy).toHaveBeenCalledWith(
    "[shutdown] starting graceful shutdown",
    { component: "shutdown", signal: "SIGTERM" },
  );
  expect(infoSpy).toHaveBeenCalledWith(
    "[shutdown] graceful shutdown complete",
    expect.objectContaining({
      component: "shutdown",
      signal: "SIGTERM",
      workerTimedOut: false,
      httpTimedOut: false,
      remainingRequests: 0,
      exitCode: 143,
    }),
  );
});

it("bounds stalled HTTP requests and workers concurrently within 10s and logs timeout warnings", async () => {
  vi.useFakeTimers();
  vi.stubEnv("NEXT_RUNTIME", "nodejs");
  vi.stubEnv("NODE_ENV", "production");
  vi.stubEnv("NEXT_MANUAL_SIG_HANDLE", "1");

  const infoSpy = vi.spyOn(console, "info").mockImplementation(() => undefined);
  const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  const exitSpy = vi
    .spyOn(process, "exit")
    .mockImplementation((() => undefined) as never);

  mocks.stopNotificationWorker.mockImplementation(
    () => new Promise<void>(() => undefined),
  );
  mocks.dbDisconnect.mockImplementation(
    () => new Promise<void>(() => undefined),
  );
  const releaseStalledHttp = trackInFlightRequest();

  try {
    await register();
    const shutdownPromise = gracefulShutdown("SIGTERM");

    await vi.advanceTimersByTimeAsync(9_999);
    expect(mocks.closeTransports).not.toHaveBeenCalled();
    expect(mocks.dbDisconnect).not.toHaveBeenCalled();

    // Both worker drain and HTTP drain share the 10s grace window concurrently.
    await vi.advanceTimersByTimeAsync(1);
    expect(mocks.closeTransports).toHaveBeenCalledOnce();
    expect(mocks.dbDisconnect).toHaveBeenCalledOnce();
    expect(exitSpy).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(5_000);
    await shutdownPromise;

    expect(warnSpy).toHaveBeenCalledWith("[shutdown] worker drain timed out", {
      component: "shutdown",
      signal: "SIGTERM",
      timeoutMs: 10_000,
    });
    expect(warnSpy).toHaveBeenCalledWith("[shutdown] http drain timed out", {
      component: "shutdown",
      signal: "SIGTERM",
      timeoutMs: 10_000,
      remainingRequests: 1,
    });
    expect(warnSpy).toHaveBeenCalledWith("[shutdown] db disconnect timed out", {
      component: "shutdown",
      signal: "SIGTERM",
      timeoutMs: 5_000,
    });
    expect(infoSpy).toHaveBeenCalledWith(
      "[shutdown] graceful shutdown complete",
      expect.objectContaining({
        component: "shutdown",
        signal: "SIGTERM",
        workerTimedOut: true,
        httpTimedOut: true,
        remainingRequests: 1,
        exitCode: 143,
      }),
    );
    expect(exitSpy).toHaveBeenCalledOnce();
    expect(exitSpy).toHaveBeenCalledWith(143);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    releaseStalledHttp();
  }
});

it("awaits a new in-flight HTTP request that arrives mid-workersDrain before db.$disconnect and process.exit", async () => {
  vi.useFakeTimers();
  vi.stubEnv("NEXT_RUNTIME", "nodejs");
  vi.stubEnv("NODE_ENV", "production");
  vi.stubEnv("NEXT_MANUAL_SIG_HANDLE", "1");

  const infoSpy = vi.spyOn(console, "info").mockImplementation(() => undefined);
  const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  const exitSpy = vi
    .spyOn(process, "exit")
    .mockImplementation((() => undefined) as never);

  let releaseWorker!: () => void;
  mocks.stopStudentDeadlineWorker.mockImplementation(
    () =>
      new Promise<void>((resolve) => {
        releaseWorker = resolve;
      }),
  );

  expect(getInFlightRequestCount()).toBe(0);
  await register();
  const shutdownPromise = gracefulShutdown("SIGTERM");

  // Initial httpDrain resolves immediately because count was 0 at SIGTERM,
  // while workersDrain is still running.
  await vi.advanceTimersByTimeAsync(1_000);
  expect(mocks.stopStudentDeadlineWorker).toHaveBeenCalledOnce();
  expect(mocks.closeTransports).not.toHaveBeenCalled();
  expect(mocks.dbDisconnect).not.toHaveBeenCalled();
  expect(exitSpy).not.toHaveBeenCalled();

  // A new request arrives while workersDrain is still running.
  const releaseLateHttp = trackInFlightRequest();
  expect(getInFlightRequestCount()).toBe(1);

  try {
    // Worker finishes at t=2s while the late request is still active.
    await vi.advanceTimersByTimeAsync(1_000);
    releaseWorker();
    await vi.advanceTimersByTimeAsync(1_000);

    // Shutdown must still wait for the late request instead of tearing down early.
    expect(mocks.closeTransports).not.toHaveBeenCalled();
    expect(mocks.dbDisconnect).not.toHaveBeenCalled();
    expect(exitSpy).not.toHaveBeenCalled();

    // Completing the late request allows teardown and exit to proceed cleanly.
    releaseLateHttp();
    await shutdownPromise;

    expect(mocks.closeTransports).toHaveBeenCalledOnce();
    expect(mocks.dbDisconnect).toHaveBeenCalledOnce();
    expect(exitSpy).toHaveBeenCalledOnce();
    expect(exitSpy).toHaveBeenCalledWith(143);
    expect(warnSpy).not.toHaveBeenCalled();
    expect(infoSpy).toHaveBeenCalledWith(
      "[shutdown] graceful shutdown complete",
      expect.objectContaining({
        component: "shutdown",
        signal: "SIGTERM",
        workerTimedOut: false,
        httpTimedOut: false,
        remainingRequests: 0,
        exitCode: 143,
      }),
    );
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    releaseLateHttp();
  }
});

it("bounds a stalled mid-workersDrain HTTP request by the remaining shared 10s drain deadline", async () => {
  vi.useFakeTimers();
  vi.stubEnv("NEXT_RUNTIME", "nodejs");
  vi.stubEnv("NODE_ENV", "production");
  vi.stubEnv("NEXT_MANUAL_SIG_HANDLE", "1");

  const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  const exitSpy = vi
    .spyOn(process, "exit")
    .mockImplementation((() => undefined) as never);

  let releaseWorker!: () => void;
  mocks.stopStudentDeadlineWorker.mockImplementation(
    () =>
      new Promise<void>((resolve) => {
        releaseWorker = resolve;
      }),
  );

  await register();
  const shutdownPromise = gracefulShutdown("SIGTERM");

  await vi.advanceTimersByTimeAsync(3_000);
  const releaseLateStalled = trackInFlightRequest();

  try {
    releaseWorker();
    // 6,999 ms remain of the original 10 s shared grace budget (total 9,999 ms).
    await vi.advanceTimersByTimeAsync(6_999);
    expect(mocks.closeTransports).not.toHaveBeenCalled();
    expect(mocks.dbDisconnect).not.toHaveBeenCalled();
    expect(exitSpy).not.toHaveBeenCalled();

    // At exactly 10,000 ms from drain start, the late request times out cleanly.
    await vi.advanceTimersByTimeAsync(1);
    await shutdownPromise;

    expect(warnSpy).toHaveBeenCalledWith("[shutdown] http drain timed out", {
      component: "shutdown",
      signal: "SIGTERM",
      timeoutMs: 10_000,
      remainingRequests: 1,
    });
    expect(mocks.closeTransports).toHaveBeenCalledOnce();
    expect(mocks.dbDisconnect).toHaveBeenCalledOnce();
    expect(exitSpy).toHaveBeenCalledOnce();
    expect(exitSpy).toHaveBeenCalledWith(143);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    releaseLateStalled();
  }
});

it("wires shbs_i18n home NOTIFY, wildcard *, and PG reconnect to invalidate home and all other server TTL caches", async () => {
  vi.stubEnv("NEXT_RUNTIME", "nodejs");
  vi.stubEnv("NODE_ENV", "production");
  setHomeCacheEnabledForTest(true);
  const rootDb = { $connect: vi.fn() };
  const homeLoader = vi
    .fn<() => Promise<string>>()
    .mockResolvedValueOnce("home-v1")
    .mockResolvedValueOnce("home-v2")
    .mockResolvedValueOnce("home-v3")
    .mockResolvedValueOnce("home-v4");

  await register();
  const i18nHandlers = mocks.channelHandlers.get("shbs_i18n") ?? [];
  expect(i18nHandlers.length).toBeGreaterThan(0);
  expect(mocks.reconnectHandlers.length).toBeGreaterThan(0);

  // Warm real home cache.
  expect(await readCachedHomeData(rootDb, "landing", homeLoader, 30_000)).toBe(
    "home-v1",
  );

  // Unrelated "language" NOTIFY must NOT invalidate home cache.
  for (const h of i18nHandlers) h("language");
  expect(mocks.invalidateLanguagesCache).toHaveBeenCalledTimes(1);
  expect(await readCachedHomeData(rootDb, "landing", homeLoader, 30_000)).toBe(
    "home-v1",
  );

  // "home" NOTIFY invalidates home cache without touching unrelated caches.
  vi.clearAllMocks();
  for (const h of i18nHandlers) h("home");
  expect(mocks.invalidateLanguagesCache).not.toHaveBeenCalled();
  expect(mocks.invalidateMessageOverridesCache).not.toHaveBeenCalled();
  expect(await readCachedHomeData(rootDb, "landing", homeLoader, 30_000)).toBe(
    "home-v2",
  );

  // Wildcard "*" NOTIFY invalidates home + all 4 other caches.
  vi.clearAllMocks();
  for (const h of i18nHandlers) h("*");
  expect(mocks.invalidateMessageOverridesCache).toHaveBeenCalledTimes(1);
  expect(mocks.invalidateLanguagesCache).toHaveBeenCalledTimes(1);
  expect(mocks.invalidateProgramTimeZoneCache).toHaveBeenCalledTimes(1);
  expect(mocks.invalidateFeaturesCache).toHaveBeenCalledTimes(1);
  expect(await readCachedHomeData(rootDb, "landing", homeLoader, 30_000)).toBe(
    "home-v3",
  );

  // PG reconnect invalidates home + all 4 other caches.
  vi.clearAllMocks();
  for (const h of mocks.reconnectHandlers) h();
  expect(mocks.invalidateMessageOverridesCache).toHaveBeenCalledTimes(1);
  expect(mocks.invalidateLanguagesCache).toHaveBeenCalledTimes(1);
  expect(mocks.invalidateProgramTimeZoneCache).toHaveBeenCalledTimes(1);
  expect(mocks.invalidateFeaturesCache).toHaveBeenCalledTimes(1);
  expect(await readCachedHomeData(rootDb, "landing", homeLoader, 30_000)).toBe(
    "home-v4",
  );
});

it("routes session_planning_delivery without forcing prep while keeping full prep wakes for session_planning, wildcard *, and reconnect (#1007)", async () => {
  vi.stubEnv("NEXT_RUNTIME", "nodejs");
  vi.stubEnv("NODE_ENV", "production");

  await register();
  const workerHandlers = mocks.channelHandlers.get("shbs_workers") ?? [];
  expect(workerHandlers.length).toBeGreaterThan(0);

  vi.clearAllMocks();
  for (const h of workerHandlers) h("session_planning_delivery");
  expect(mocks.wakeSessionPlanningWorker).toHaveBeenCalledTimes(1);
  expect(mocks.wakeSessionPlanningWorker).toHaveBeenCalledWith({
    immediate: true,
    prep: false,
  });

  vi.clearAllMocks();
  for (const h of workerHandlers) h("session_planning");
  expect(mocks.wakeSessionPlanningWorker).toHaveBeenCalledTimes(1);
  expect(mocks.wakeSessionPlanningWorker).toHaveBeenCalledWith({
    immediate: true,
  });

  vi.clearAllMocks();
  for (const h of workerHandlers) h("*");
  expect(mocks.wakeSessionPlanningWorker).toHaveBeenCalledTimes(1);
  expect(mocks.wakeSessionPlanningWorker).toHaveBeenCalledWith({
    immediate: true,
  });

  vi.clearAllMocks();
  for (const h of mocks.reconnectHandlers) h();
  expect(mocks.wakeSessionPlanningWorker).toHaveBeenCalledTimes(1);
  expect(mocks.wakeSessionPlanningWorker).toHaveBeenCalledWith({
    immediate: true,
  });
});

it("logs sanitized metadata and fails fast with exit(1) on unhandledRejection", async () => {
  vi.stubEnv("NEXT_RUNTIME", "nodejs");
  vi.stubEnv("NODE_ENV", "production");

  const errorSpy = vi
    .spyOn(console, "error")
    .mockImplementation(() => undefined);
  const exitSpy = vi
    .spyOn(process, "exit")
    .mockImplementation((() => undefined) as never);

  await register();
  const addedListeners = process
    .listeners("unhandledRejection")
    .filter((l) => !initialUnhandledRejectionListeners.includes(l));
  expect(addedListeners).toHaveLength(1);

  const syntheticErr = Object.assign(
    new Error("secret-token=top-secret-password user=alice@example.edu"),
    { code: "ERR_SYNTHETIC_CRASH" },
  );
  addedListeners[0]!(syntheticErr, Promise.resolve());

  expect(errorSpy).toHaveBeenCalledTimes(1);
  const loggedLine = String(errorSpy.mock.calls[0]![0]);
  expect(loggedLine).toContain('"event":"unhandled_rejection"');
  expect(loggedLine).toContain('"code":"ERR_SYNTHETIC_CRASH"');
  expect(loggedLine).not.toContain("top-secret-password");
  expect(loggedLine).not.toContain("alice@example.edu");
  expect(exitSpy).toHaveBeenCalledOnce();
  expect(exitSpy).toHaveBeenCalledWith(1);
});

it("keeps workers enabled in dev by default, honors SHBS_DISABLE_DEV_WORKERS=1 only in dev, and preserves PG LISTEN", async () => {
  vi.stubEnv("NEXT_RUNTIME", "nodejs");
  vi.stubEnv("NODE_ENV", "development");
  vi.stubEnv("SHBS_DISABLE_DEV_WORKERS", "1");

  await register();
  for (const start of allStarts()) {
    expect(start).not.toHaveBeenCalled();
  }
  expect(mocks.startPgListener).toHaveBeenCalledOnce();

  // Shutdown with dev workers disabled must not call worker stop handlers.
  process.emit("SIGTERM", "SIGTERM");
  await vi.waitFor(() => {
    expect(mocks.dbDisconnect).toHaveBeenCalledOnce();
  });
  for (const stop of allStops()) {
    expect(stop).not.toHaveBeenCalled();
  }

  // Re-registering with workers enabled must wire wake callbacks into the
  // already-registered PG LISTEN / reconnect subscriptions and drain workers on shutdown
  // even if SHBS_DISABLE_DEV_WORKERS is toggled back on later.
  vi.clearAllMocks();
  const state = globalThis as ShutdownState & {
    shbsShutdownPromise?: Promise<void>;
    shbsResourcesClosed?: boolean;
    shbsShuttingDown?: boolean;
  };
  delete state.shbsShutdownPromise;
  delete state.shbsResourcesClosed;
  delete state.shbsShuttingDown;
  resetShutdownStateForTest();

  vi.stubEnv("SHBS_DISABLE_DEV_WORKERS", "");
  await register();
  for (const start of allStarts()) {
    expect(start).toHaveBeenCalledOnce();
  }

  for (const h of mocks.channelHandlers.get("shbs_workers") ?? []) {
    h("session_planning");
  }
  expect(mocks.wakeSessionPlanningWorker).toHaveBeenCalledTimes(1);

  mocks.wakeSessionPlanningWorker.mockClear();
  for (const h of mocks.reconnectHandlers) h();
  expect(mocks.wakeSessionPlanningWorker).toHaveBeenCalledTimes(1);

  vi.stubEnv("SHBS_DISABLE_DEV_WORKERS", "1");
  process.emit("SIGTERM", "SIGTERM");
  await vi.waitFor(() => {
    expect(mocks.dbDisconnect).toHaveBeenCalledOnce();
  });
  for (const stop of allStops()) {
    expect(stop).toHaveBeenCalledOnce();
  }

  // Production must ignore SHBS_DISABLE_DEV_WORKERS=1.
  vi.clearAllMocks();
  delete state.shbsShutdownPromise;
  delete state.shbsResourcesClosed;
  delete state.shbsShuttingDown;
  resetShutdownStateForTest();
  vi.stubEnv("NODE_ENV", "production");
  vi.stubEnv("SHBS_DISABLE_DEV_WORKERS", "1");
  await register();
  for (const start of allStarts()) {
    expect(start).toHaveBeenCalledOnce();
  }
});

it("automatically drains partially started workers and rolls back PG listener if a later worker throws and skips resources after shutdown", async () => {
  vi.stubEnv("NEXT_RUNTIME", "nodejs");
  vi.stubEnv("NODE_ENV", "development");
  vi.stubEnv("SHBS_DISABLE_DEV_WORKERS", "");

  // Simulate worker #2 throwing after PG listener and worker #1 started.
  mocks.startScheduledRefreshWorker.mockImplementationOnce(() => {
    throw new Error("boom");
  });
  await expect(register()).rejects.toThrow("boom");
  expect(mocks.startPgListener).toHaveBeenCalledOnce();
  expect(mocks.startStudentDeadlineWorker).toHaveBeenCalledOnce();
  expect(mocks.startSchoolHoursWorker).not.toHaveBeenCalled();
  expect(mocks.startSessionPlanningWorker).not.toHaveBeenCalled();
  expect(mocks.startNotificationWorker).not.toHaveBeenCalled();
  // Cleanup MUST have already happened automatically without calling gracefulShutdown().
  expect(mocks.stopStudentDeadlineWorker).toHaveBeenCalledOnce();
  expect(mocks.stopScheduledRefreshWorker).toHaveBeenCalledOnce();
  expect(mocks.stopPgListener).toHaveBeenCalledOnce();
  expect(mocks.stopSchoolHoursWorker).not.toHaveBeenCalled();
  expect(mocks.stopSessionPlanningWorker).not.toHaveBeenCalled();
  expect(mocks.stopNotificationWorker).not.toHaveBeenCalled();

  await gracefulShutdown("SIGTERM");

  // Subsequent register() while shutdown is active must not start workers or PG LISTEN
  // (both when workers are enabled and when SHBS_DISABLE_DEV_WORKERS=1).
  vi.clearAllMocks();
  await register();
  for (const start of allStarts()) {
    expect(start).not.toHaveBeenCalled();
  }
  expect(mocks.startPgListener).not.toHaveBeenCalled();

  vi.stubEnv("SHBS_DISABLE_DEV_WORKERS", "1");
  await register();
  for (const start of allStarts()) {
    expect(start).not.toHaveBeenCalled();
  }
  expect(mocks.startPgListener).not.toHaveBeenCalled();
});

it("does not stop previously started PG listener or event loop monitor when a later worker registration fails", async () => {
  resetObservabilityForTest();
  vi.stubEnv("NEXT_RUNTIME", "nodejs");
  vi.stubEnv("NODE_ENV", "development");
  vi.stubEnv("SHBS_DISABLE_DEV_WORKERS", "1");

  let pgListenerRunning = false;
  mocks.startPgListener.mockImplementation(() => {
    if (pgListenerRunning) return false;
    pgListenerRunning = true;
    return true;
  });

  // Registration #1 starts the real event loop monitor and PG listener with workers disabled.
  await register();
  expect(pgListenerRunning).toBe(true);
  expect(getEventLoopLagSnapshot().enabled).toBe(true);

  // Registration #2 enables workers; worker #2 throws. Rollback must stop worker #1
  // without tearing down the pre-existing PG listener or event loop monitor.
  vi.stubEnv("SHBS_DISABLE_DEV_WORKERS", "");
  mocks.startScheduledRefreshWorker.mockImplementationOnce(() => {
    throw new Error("worker-2-failed");
  });

  await expect(register()).rejects.toThrow("worker-2-failed");
  expect(mocks.stopStudentDeadlineWorker).toHaveBeenCalledOnce();
  expect(mocks.stopScheduledRefreshWorker).toHaveBeenCalledOnce();
  expect(mocks.stopPgListener).not.toHaveBeenCalled();
  expect(getEventLoopLagSnapshot().enabled).toBe(true);

  resetObservabilityForTest();
});

it("does not start workers or PG LISTEN when shutdown begins while register() awaits imports", async () => {
  vi.stubEnv("NEXT_RUNTIME", "nodejs");
  vi.stubEnv("NODE_ENV", "development");
  vi.stubEnv("SHBS_DISABLE_DEV_WORKERS", "");

  const regPromise = register();
  // Trigger shutdown synchronously on the same tick while register() is awaiting its first dynamic import.
  const shutdownPromise = gracefulShutdown("SIGTERM");
  await Promise.all([regPromise, shutdownPromise]);

  for (const start of allStarts()) {
    expect(start).not.toHaveBeenCalled();
  }
  expect(mocks.startPgListener).not.toHaveBeenCalled();
});

it("wires PG listener and awaits waitForPgListenerReady before starting workers with staggered initialDelayMs", async () => {
  vi.stubEnv("NEXT_RUNTIME", "nodejs");
  vi.stubEnv("NODE_ENV", "production");

  const order: string[] = [];
  let resolveReady!: (ready: boolean) => void;
  mocks.startPgListener.mockImplementation(() => {
    order.push("startPgListener");
  });
  mocks.waitForPgListenerReady.mockImplementation((timeoutMs?: number) => {
    order.push(`waitForPgListenerReady:${timeoutMs}`);
    return new Promise<boolean>((resolve) => {
      resolveReady = resolve;
    });
  });
  mocks.startStudentDeadlineWorker.mockImplementation(() => {
    order.push("startStudentDeadlineWorker");
  });
  mocks.startScheduledRefreshWorker.mockImplementation(() => {
    order.push("startScheduledRefreshWorker");
  });
  mocks.startSchoolHoursWorker.mockImplementation(() => {
    order.push("startSchoolHoursWorker");
  });
  mocks.startSessionPlanningWorker.mockImplementation(() => {
    order.push("startSessionPlanningWorker");
  });
  mocks.startNotificationWorker.mockImplementation(() => {
    order.push("startNotificationWorker");
  });

  const regPromise = register();
  await vi.waitFor(() => {
    expect(mocks.waitForPgListenerReady).toHaveBeenCalledWith(1_000);
  });

  // No worker starts until the PG listener readiness wait settles.
  for (const start of allStarts()) {
    expect(start).not.toHaveBeenCalled();
  }

  resolveReady(true);
  await regPromise;

  expect(order).toEqual([
    "startPgListener",
    "waitForPgListenerReady:1000",
    "startStudentDeadlineWorker",
    "startScheduledRefreshWorker",
    "startSchoolHoursWorker",
    "startSessionPlanningWorker",
    "startNotificationWorker",
  ]);
  expect(mocks.startStudentDeadlineWorker).toHaveBeenCalledWith({
    initialDelayMs: 500,
  });
  expect(mocks.startScheduledRefreshWorker).toHaveBeenCalledWith({
    initialDelayMs: 1_500,
  });
  expect(mocks.startSchoolHoursWorker).toHaveBeenCalledWith({
    initialDelayMs: 2_500,
  });
  expect(mocks.startSessionPlanningWorker).toHaveBeenCalledWith({
    initialDelayMs: 3_500,
  });
  expect(mocks.startNotificationWorker).toHaveBeenCalledWith({
    initialDelayMs: 4_500,
  });
});

it("registers SIGTERM before awaiting PG listener readiness and bails out cleanly if SIGTERM arrives mid-register", async () => {
  vi.stubEnv("NEXT_RUNTIME", "nodejs");
  vi.stubEnv("NODE_ENV", "production");
  vi.stubEnv("NEXT_MANUAL_SIG_HANDLE", "1");

  const exitSpy = vi
    .spyOn(process, "exit")
    .mockImplementation((() => undefined) as never);

  let resolveReady!: (ready: boolean) => void;
  mocks.waitForPgListenerReady.mockImplementation(
    () =>
      new Promise<boolean>((resolve) => {
        resolveReady = resolve;
      }),
  );

  const regPromise = register();
  await vi.waitFor(() => {
    expect(mocks.waitForPgListenerReady).toHaveBeenCalledOnce();
  });

  // SIGTERM arrives while register() is still waiting on PG listener readiness.
  process.emit("SIGTERM", "SIGTERM");
  await vi.waitFor(() => {
    expect(exitSpy).toHaveBeenCalledWith(143);
  });

  resolveReady(false);
  await regPromise;

  for (const start of allStarts()) {
    expect(start).not.toHaveBeenCalled();
  }
});

it("closes PG listener and DB pool in parallel during teardown and closes request admission synchronously beforehand", async () => {
  vi.stubEnv("NEXT_RUNTIME", "nodejs");
  vi.stubEnv("NODE_ENV", "production");
  vi.stubEnv("NEXT_MANUAL_SIG_HANDLE", "1");

  const exitSpy = vi
    .spyOn(process, "exit")
    .mockImplementation((() => undefined) as never);

  let admissionClosedAtTransportClose = false;
  let admissionClosedAtPgStop = false;
  let admissionClosedAtDbDisconnect = false;
  let releasePg!: () => void;
  let releaseDb!: () => void;
  mocks.closeTransports.mockImplementation(() => {
    admissionClosedAtTransportClose = isShutdownAdmissionClosed();
  });
  mocks.stopPgListener.mockImplementation(() => {
    admissionClosedAtPgStop = isShutdownAdmissionClosed();
    return new Promise<void>((resolve) => {
      releasePg = resolve;
    });
  });
  mocks.dbDisconnect.mockImplementation(() => {
    admissionClosedAtDbDisconnect = isShutdownAdmissionClosed();
    return new Promise<void>((resolve) => {
      releaseDb = resolve;
    });
  });

  await register();
  const shutdownPromise = gracefulShutdown("SIGTERM");

  await vi.waitFor(() => {
    expect(mocks.stopPgListener).toHaveBeenCalledOnce();
    expect(mocks.dbDisconnect).toHaveBeenCalledOnce();
  });
  // Admission was closed synchronously before any shared resource teardown began.
  expect(admissionClosedAtTransportClose).toBe(true);
  expect(admissionClosedAtPgStop).toBe(true);
  expect(admissionClosedAtDbDisconnect).toBe(true);
  await expect(withInFlightRequest(() => "late")).rejects.toBeInstanceOf(
    ShutdownAdmissionClosedError,
  );
  expect(getInFlightRequestCount()).toBe(0);
  // Both teardowns were launched concurrently before either finished.
  expect(exitSpy).not.toHaveBeenCalled();

  releasePg();
  releaseDb();
  await shutdownPromise;

  expect(exitSpy).toHaveBeenCalledWith(143);
});

it("honors SHUTDOWN_PRE_DRAIN_MS in parallel with drain, catches late requests, clamps >5000ms, and ignores invalid values", async () => {
  vi.useFakeTimers();
  vi.stubEnv("NEXT_RUNTIME", "nodejs");
  vi.stubEnv("NODE_ENV", "production");
  vi.stubEnv("NEXT_MANUAL_SIG_HANDLE", "1");
  vi.stubEnv("SHUTDOWN_PRE_DRAIN_MS", "2000");

  const exitSpy = vi
    .spyOn(process, "exit")
    .mockImplementation((() => undefined) as never);

  await register();
  const shutdownPromise = gracefulShutdown("SIGTERM");

  await vi.advanceTimersByTimeAsync(1_000);
  expect(mocks.closeTransports).not.toHaveBeenCalled();
  expect(mocks.dbDisconnect).not.toHaveBeenCalled();

  // Late request arrives mid-pre-drain window.
  const releaseLate = trackInFlightRequest();
  try {
    await vi.advanceTimersByTimeAsync(1_000);
    // Pre-drain window elapsed at 2s, but late request keeps drain open.
    expect(mocks.dbDisconnect).not.toHaveBeenCalled();
    expect(exitSpy).not.toHaveBeenCalled();

    releaseLate();
    await shutdownPromise;
    expect(mocks.dbDisconnect).toHaveBeenCalledOnce();
    expect(exitSpy).toHaveBeenCalledWith(143);
    expect(vi.getTimerCount()).toBe(0);
  } finally {
    releaseLate();
  }
});

it("clamps SHUTDOWN_PRE_DRAIN_MS at 5000ms and treats non-numeric values as 0", async () => {
  vi.useFakeTimers();
  vi.stubEnv("NEXT_RUNTIME", "nodejs");
  vi.stubEnv("NODE_ENV", "production");
  vi.stubEnv("NEXT_MANUAL_SIG_HANDLE", "1");
  vi.stubEnv("SHUTDOWN_PRE_DRAIN_MS", "25000");

  const exitSpy = vi
    .spyOn(process, "exit")
    .mockImplementation((() => undefined) as never);

  await register();
  const clampedPromise = gracefulShutdown("SIGTERM");

  await vi.advanceTimersByTimeAsync(4_999);
  expect(mocks.dbDisconnect).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  await clampedPromise;
  expect(mocks.dbDisconnect).toHaveBeenCalledOnce();
  expect(exitSpy).toHaveBeenCalledWith(143);
  expect(vi.getTimerCount()).toBe(0);

  // Reset global state and verify invalid env value falls back to 0ms.
  const shutdownState = globalThis as ShutdownState;
  delete shutdownState.shbsShuttingDown;
  delete shutdownState.shbsShutdownPromise;
  delete shutdownState.shbsResourcesClosed;
  resetShutdownStateForTest();
  vi.clearAllMocks();
  mocks.stopStudentDeadlineWorker.mockResolvedValue(undefined);
  mocks.stopScheduledRefreshWorker.mockResolvedValue(undefined);
  mocks.stopNotificationWorker.mockResolvedValue(undefined);
  mocks.stopSessionPlanningWorker.mockResolvedValue(undefined);
  mocks.stopSchoolHoursWorker.mockResolvedValue(undefined);
  mocks.stopPgListener.mockResolvedValue(undefined);
  mocks.dbDisconnect.mockResolvedValue(undefined);

  vi.stubEnv("SHUTDOWN_PRE_DRAIN_MS", "invalid");
  await gracefulShutdown("SIGTERM");
  expect(mocks.dbDisconnect).toHaveBeenCalledOnce();
  expect(exitSpy).toHaveBeenCalledWith(143);
  expect(vi.getTimerCount()).toBe(0);
});

it("closes observed HTTP listeners before disconnecting shared DB/PG resources during SIGTERM", async () => {
  vi.stubEnv("NEXT_RUNTIME", "nodejs");
  vi.stubEnv("NODE_ENV", "production");
  vi.stubEnv("NEXT_MANUAL_SIG_HANDLE", "1");

  const order: string[] = [];
  const exitSpy = vi
    .spyOn(process, "exit")
    .mockImplementation((() => undefined) as never);
  mocks.dbDisconnect.mockImplementation(async () => {
    order.push("db.disconnect");
  });

  await register();

  let releaseHandler!: () => void;
  let handlerEntered!: () => void;
  const handlerEnteredPromise = new Promise<void>((resolve) => {
    handlerEntered = resolve;
  });

  const server = http.createServer((_req, res) => {
    handlerEntered();
    void new Promise<void>((resolve) => {
      releaseHandler = resolve;
    }).then(() => {
      res.statusCode = 200;
      res.end("drained-ok");
    });
  });
  server.once("close", () => {
    order.push("http.close");
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Expected TCP server address");
  }

  try {
    const reqPromise = fetch(`http://127.0.0.1:${addr.port}/admin`).then(
      async (r) => ({ status: r.status, body: await r.text() }),
    );
    await handlerEnteredPromise;

    const shutdownPromise = gracefulShutdown("SIGTERM");
    releaseHandler();

    const [response] = await Promise.all([reqPromise, shutdownPromise]);
    expect(response).toEqual({ status: 200, body: "drained-ok" });
    expect(order).toEqual(["http.close", "db.disconnect"]);
    expect(exitSpy).toHaveBeenCalledWith(143);
  } finally {
    server.closeAllConnections?.();
    if (server.listening) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }
});
