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
  startSchoolHoursWorker: vi.fn(),
  stopSchoolHoursWorker: vi.fn<() => Promise<void>>(),
  closeTransports: vi.fn(),
  dbDisconnect: vi.fn<() => Promise<void>>(),
}));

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

import { gracefulShutdown, register } from "./instrumentation";
import {
  getInFlightRequestCount,
  isShuttingDown,
  resetShutdownStateForTest,
  trackInFlightRequest,
} from "./server/shutdown";

type ShutdownState = typeof globalThis & {
  shbsShutdownRegistered?: boolean;
  shbsShuttingDown?: boolean;
  shbsShutdownPromise?: Promise<void>;
  shbsResourcesClosed?: boolean;
};

let initialSigTermListeners: ((signal: "SIGTERM") => void)[] = [];
let initialSigIntListeners: ((signal: "SIGINT") => void)[] = [];

beforeEach(() => {
  initialSigTermListeners = process.listeners("SIGTERM");
  initialSigIntListeners = process.listeners("SIGINT");
  mocks.stopStudentDeadlineWorker.mockResolvedValue(undefined);
  mocks.stopScheduledRefreshWorker.mockResolvedValue(undefined);
  mocks.stopNotificationWorker.mockResolvedValue(undefined);
  mocks.stopSessionPlanningWorker.mockResolvedValue(undefined);
  mocks.stopSchoolHoursWorker.mockResolvedValue(undefined);
  mocks.dbDisconnect.mockResolvedValue(undefined);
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
  const shutdownState = globalThis as ShutdownState;
  delete shutdownState.shbsShutdownRegistered;
  delete shutdownState.shbsShuttingDown;
  delete shutdownState.shbsShutdownPromise;
  delete shutdownState.shbsResourcesClosed;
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
  mocks.dbDisconnect.mockImplementation(() => new Promise<void>(() => undefined));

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
  mocks.dbDisconnect.mockImplementation(() => new Promise<void>(() => undefined));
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
