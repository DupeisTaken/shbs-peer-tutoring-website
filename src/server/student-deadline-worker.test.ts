import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type * as StudentSignupAppeals from "./student-signup-appeals";

const domain = vi.hoisted(() => ({
  opening: vi.fn<() => Promise<unknown>>(),
  expire: vi.fn<() => Promise<unknown>>(),
  reconcile: vi.fn<() => Promise<unknown>>(),
  prune: vi.fn<() => Promise<unknown>>(),
  notices:
    vi.fn<
      (
        db: unknown,
        surveyId?: string,
        limit?: number,
        shouldStop?: () => boolean,
      ) => Promise<unknown>
    >(),
}));

vi.mock("./db", () => ({
  db: {
    studentActionConfirmation: {
      deleteMany: domain.prune,
    },
  },
}));
vi.mock("./program/continuation-opening", () => ({
  settleActiveContinuationOpening: domain.opening,
}));
vi.mock("./student-request-state", () => ({
  expireStudentRequests: domain.expire,
}));
vi.mock("./student-continuation-assignment", () => ({
  reconcileStudentContinuations: domain.reconcile,
}));
vi.mock("./student-signup-appeals", () => ({
  deliverSignupNotices: domain.notices,
}));

import { db } from "./db";
import { setPgListenerConnectedForTest } from "./realtime/notify-bus";
import {
  startStudentDeadlineWorker,
  stopStudentDeadlineWorker,
  wakeStudentDeadlineWorker,
} from "./student-deadline-worker";

const state = globalThis as typeof globalThis & {
  studentDeadlineWorker?: ReturnType<typeof setInterval>;
  studentDeadlineWorkerToken?: symbol;
  studentDeadlineShutdown?: boolean;
  studentDeadlineActiveTick?: Promise<void>;
  studentDeadlineRunning?: boolean;
  studentDeadlineNextFastProbeAt?: number;
  studentDeadlineNextReconcileAt?: number;
  studentDeadlineNextPruneAt?: number;
  studentDeadlineNextRetentionAt?: number;
  studentDeadlineWakeGeneration?: number;
  studentDeadlineWakePending?: boolean;
  studentDeadlineInitialTimer?: ReturnType<typeof setTimeout>;
  studentDeadlineFollowUpTimer?: ReturnType<typeof setTimeout>;
  studentDeadlineRunNow?: () => void;
};

beforeEach(() => {
  domain.opening.mockReset().mockResolvedValue(undefined);
  domain.expire.mockReset().mockResolvedValue(undefined);
  domain.reconcile.mockReset().mockResolvedValue({ released: 0 });
  domain.prune.mockReset().mockResolvedValue({ count: 0 });
  domain.notices.mockReset().mockResolvedValue(false);
});

afterEach(async () => {
  await stopStudentDeadlineWorker();
  if (state.studentDeadlineWorker) clearInterval(state.studentDeadlineWorker);
  if (state.studentDeadlineInitialTimer) {
    clearTimeout(state.studentDeadlineInitialTimer);
  }
  if (state.studentDeadlineFollowUpTimer) {
    clearTimeout(state.studentDeadlineFollowUpTimer);
  }
  delete state.studentDeadlineWorker;
  delete state.studentDeadlineWorkerToken;
  delete state.studentDeadlineShutdown;
  delete state.studentDeadlineActiveTick;
  delete state.studentDeadlineRunning;
  delete state.studentDeadlineNextFastProbeAt;
  delete state.studentDeadlineNextReconcileAt;
  delete state.studentDeadlineNextPruneAt;
  delete state.studentDeadlineNextRetentionAt;
  delete state.studentDeadlineWakeGeneration;
  delete state.studentDeadlineWakePending;
  delete state.studentDeadlineInitialTimer;
  delete state.studentDeadlineFollowUpTimer;
  delete state.studentDeadlineRunNow;
  delete (db as { $queryRaw?: unknown }).$queryRaw;
  setPgListenerConnectedForTest(false);
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("starts once, prevents overlapping ticks and executes all tasks in order", async () => {
  vi.useFakeTimers();
  const order: string[] = [];
  let releaseFirstTick: (() => void) | undefined;

  domain.opening.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        order.push("opening");
        releaseFirstTick = () => resolve(undefined);
      }),
  );
  domain.expire.mockImplementation(async () => {
    order.push("expire");
  });
  domain.reconcile.mockImplementation(async () => {
    order.push("reconcile");
    return { released: 0 };
  });
  domain.prune.mockImplementation(async () => {
    order.push("prune");
    return { count: 0 };
  });
  domain.notices.mockImplementation(async () => {
    order.push("notices");
    return false;
  });

  try {
    startStudentDeadlineWorker();
    startStudentDeadlineWorker();
    expect(domain.opening).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(120_000);
    expect(domain.opening).toHaveBeenCalledTimes(1);

    releaseFirstTick?.();
    releaseFirstTick = undefined;
    await vi.advanceTimersByTimeAsync(0);
    expect(order).toEqual(["opening", "expire", "reconcile", "prune", "notices"]);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(domain.opening).toHaveBeenCalledTimes(2);
    expect(domain.notices).toHaveBeenCalledTimes(2);
  } finally {
    releaseFirstTick?.();
  }
});

it("contains per-task failures so remaining tasks still run and subsequent ticks recover", async () => {
  vi.useFakeTimers();
  const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const err = Object.assign(new Error("expire failed"), { code: "P2024" });

  domain.expire.mockRejectedValueOnce(err).mockResolvedValue(undefined);

  startStudentDeadlineWorker();
  await vi.advanceTimersByTimeAsync(0);

  expect(errorSpy).toHaveBeenCalledWith(
    "[student-deadlines] expire-requests failed",
    expect.objectContaining({ name: "Error", code: "P2024" }),
  );
  expect(domain.opening).toHaveBeenCalledTimes(1);
  expect(domain.reconcile).toHaveBeenCalledTimes(1);
  expect(domain.prune).toHaveBeenCalledTimes(1);
  expect(domain.notices).toHaveBeenCalledTimes(1);

  await vi.advanceTimersByTimeAsync(60_000);
  expect(domain.expire).toHaveBeenCalledTimes(2);
  expect(domain.notices).toHaveBeenCalledTimes(2);
});

it("drains the active tick on stopStudentDeadlineWorker, halts remaining tasks and prevents future ticks", async () => {
  vi.useFakeTimers();
  let finishOpening: (() => void) | undefined;
  domain.opening.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finishOpening = () => resolve(undefined);
      }),
  );

  // Idle stop resolves immediately.
  await expect(stopStudentDeadlineWorker()).resolves.toBeUndefined();

  let stopping: Promise<void> | undefined;
  try {
    startStudentDeadlineWorker();
    expect(domain.opening).toHaveBeenCalledTimes(1);

    let drained = false;
    stopping = stopStudentDeadlineWorker().then(() => {
      drained = true;
    });

    await Promise.resolve();
    expect(drained).toBe(false);

    finishOpening?.();
    finishOpening = undefined;
    await stopping;
    expect(drained).toBe(true);
    // Shutdown breaks out of the task loop before later tasks in the same tick.
    expect(domain.expire).not.toHaveBeenCalled();
    expect(domain.reconcile).not.toHaveBeenCalled();
    expect(domain.prune).not.toHaveBeenCalled();
    expect(domain.notices).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(180_000);
    expect(domain.opening).toHaveBeenCalledTimes(1);
  } finally {
    finishOpening?.();
    await Promise.allSettled(stopping ? [stopping] : []);
  }
});

it("passes a live shutdown predicate to deliverSignupNotices and stops mid-batch on shutdown", async () => {
  vi.useFakeTimers();

  let capturedShouldStop: (() => boolean) | undefined;
  let releaseNotice: (() => void) | undefined;
  domain.notices.mockImplementationOnce(
    (_db, _surveyId, _limit, shouldStop) => {
      capturedShouldStop = shouldStop;
      return new Promise((resolve) => {
        releaseNotice = () => resolve(false);
      });
    },
  );

  let stopping: Promise<void> | undefined;
  try {
    startStudentDeadlineWorker();
    await vi.waitFor(() => {
      expect(capturedShouldStop).toBeTypeOf("function");
    });
    expect(capturedShouldStop?.()).toBe(false);

    stopping = stopStudentDeadlineWorker();
    expect(capturedShouldStop?.()).toBe(true);

    releaseNotice?.();
    releaseNotice = undefined;
    await stopping;
  } finally {
    releaseNotice?.();
    await Promise.allSettled(stopping ? [stopping] : []);
  }

  // Verify the real deliverSignupNotices loop halts before claiming the next notice.
  const actual = await vi.importActual<typeof StudentSignupAppeals>(
    "./student-signup-appeals",
  );
  let stopFlag = false;
  const claimedIds: string[] = [];
  const findMany = vi.fn().mockResolvedValue([
    { id: "notice-1" },
    { id: "notice-2" },
  ]);
  const fakeTx = {
    studentSignupNotice: {
      findUnique: vi.fn(({ where }: { where: { id: string } }) => {
        claimedIds.push(where.id);
        stopFlag = true;
        return Promise.resolve({
          id: where.id,
          surveyId: "survey-1",
          kind: "APPEAL_ACCEPTED",
          state: "SENT",
          lastAttemptAt: null,
        });
      }),
    },
  };
  const updateMany = vi.fn().mockResolvedValue({ count: 0 });
  const fakeDb = {
    studentSignupNotice: {
      findMany,
      updateMany,
      findUnique: vi.fn().mockResolvedValue({
        id: "notice-1",
        surveyId: "survey-1",
        kind: "APPEAL_ACCEPTED",
      }),
    },
    $transaction: vi.fn(
      async (fn: (tx: typeof fakeTx) => Promise<unknown>) => fn(fakeTx),
    ),
  };

  await actual.deliverSignupNotices(
    fakeDb as never,
    undefined,
    5,
    () => stopFlag,
  );
  expect(updateMany).toHaveBeenCalledTimes(1);
  expect(findMany).toHaveBeenCalledTimes(1);
  expect(claimedIds).toEqual(["notice-1"]);

  // If shutdown is already signaled before entering, no query is issued.
  await actual.deliverSignupNotices(
    fakeDb as never,
    undefined,
    5,
    () => true,
  );
  expect(updateMany).toHaveBeenCalledTimes(1);
  expect(findMany).toHaveBeenCalledTimes(1);
});

it("triggers an immediate follow-up probe and prevents stale 60-min sleep on concurrent wake during fast probe (#1072)", async () => {
  vi.useFakeTimers();
  setPgListenerConnectedForTest(true);
  let resolveFirstProbe: (() => void) | undefined;
  const idleRow = {
    openingDue: false,
    expiryDue: false,
    noticesDue: false,
    pruneDue: false,
    hasAssignedContinuations: false,
    nextWakeAt: null,
  };
  const queryRaw = vi
    .fn()
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveFirstProbe = () => resolve([idleRow]);
        }),
    )
    .mockResolvedValue([idleRow]);
  (db as { $queryRaw?: unknown }).$queryRaw = queryRaw;

  try {
    startStudentDeadlineWorker();
    expect(queryRaw).toHaveBeenCalledTimes(1);

    // Concurrent immediate wake during in-flight idle probe.
    wakeStudentDeadlineWorker({ immediate: true });
    resolveFirstProbe?.();
    resolveFirstProbe = undefined;

    await vi.advanceTimersByTimeAsync(0);
    expect(queryRaw).toHaveBeenCalledTimes(2);
    expect(state.studentDeadlineNextFastProbeAt ?? 0).toBeGreaterThan(Date.now());
  } finally {
    resolveFirstProbe?.();
  }
});

it("blocks stale 60-min fast-probe sleep on concurrent non-immediate wake and runs on next 60s tick (#1072)", async () => {
  vi.useFakeTimers();
  setPgListenerConnectedForTest(true);
  let resolveFirstProbe: (() => void) | undefined;
  const idleRow = {
    openingDue: false,
    expiryDue: false,
    noticesDue: false,
    pruneDue: false,
    hasAssignedContinuations: false,
    nextWakeAt: null,
  };
  const queryRaw = vi
    .fn()
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveFirstProbe = () => resolve([idleRow]);
        }),
    )
    .mockResolvedValue([idleRow]);
  (db as { $queryRaw?: unknown }).$queryRaw = queryRaw;

  try {
    startStudentDeadlineWorker();
    expect(queryRaw).toHaveBeenCalledTimes(1);

    // Non-immediate wake during in-flight idle probe prevents 60-min overwrite without triggering a 0ms follow-up.
    wakeStudentDeadlineWorker({ immediate: false });
    resolveFirstProbe?.();
    resolveFirstProbe = undefined;

    await vi.advanceTimersByTimeAsync(0);
    expect(queryRaw).toHaveBeenCalledTimes(1);
    expect(state.studentDeadlineNextFastProbeAt).toBe(0);

    // Runs promptly on the next 60s cadence instead of stalling for 60 minutes.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(queryRaw).toHaveBeenCalledTimes(2);
  } finally {
    resolveFirstProbe?.();
  }
});

it("preserves cleared fast-probe, reconcile, and prune timestamps on concurrent wakes (#1072)", async () => {
  vi.useFakeTimers();
  setPgListenerConnectedForTest(true);

  let releaseReconcile: (() => void) | undefined;
  let releasePrune: (() => void) | undefined;
  domain.reconcile
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseReconcile = () => resolve({ released: 0 });
        }),
    )
    .mockResolvedValue({ released: 0 });
  domain.prune
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releasePrune = () => resolve({ count: 0 });
        }),
    )
    .mockResolvedValue({ count: 0 });

  try {
    startStudentDeadlineWorker();
    await vi.waitFor(() => {
      expect(releaseReconcile).toBeTypeOf("function");
    });

    // Non-immediate wake during reconcile prevents both reconcile AND subsequent prune from writing stale 60-min backoffs.
    wakeStudentDeadlineWorker({ immediate: false });
    releaseReconcile?.();
    releaseReconcile = undefined;

    await vi.waitFor(() => {
      expect(releasePrune).toBeTypeOf("function");
    });
    expect(state.studentDeadlineNextReconcileAt).toBe(0);

    // Multiple immediate wakes during prune coalesce into a single follow-up tick.
    wakeStudentDeadlineWorker({ immediate: true });
    wakeStudentDeadlineWorker({ immediate: true });
    wakeStudentDeadlineWorker({ immediate: false });
    releasePrune?.();
    releasePrune = undefined;

    await vi.advanceTimersByTimeAsync(0);
    expect(domain.reconcile).toHaveBeenCalledTimes(2);
    expect(domain.prune).toHaveBeenCalledTimes(2);
  } finally {
    releaseReconcile?.();
    releasePrune?.();
  }
});

it("prevents follow-up ticks after stopStudentDeadlineWorker and avoids 0ms error spin (#1072)", async () => {
  vi.useFakeTimers();
  const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
  let releaseOpening: (() => void) | undefined;
  domain.opening.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        releaseOpening = () => resolve(undefined);
      }),
  );

  let stopping: Promise<void> | undefined;
  try {
    startStudentDeadlineWorker();
    wakeStudentDeadlineWorker({ immediate: true });
    stopping = stopStudentDeadlineWorker();
    releaseOpening?.();
    releaseOpening = undefined;
    await stopping;

    await vi.advanceTimersByTimeAsync(120_000);
    expect(domain.opening).toHaveBeenCalledTimes(1);
    expect(state.studentDeadlineFollowUpTimer).toBeUndefined();
  } finally {
    releaseOpening?.();
    await Promise.allSettled(stopping ? [stopping] : []);
  }

  // Throwing task with concurrent wake resets state without 0ms spin and recovers on next 60s tick.
  let rejectExpire: ((err: Error) => void) | undefined;
  domain.expire
    .mockReset()
    .mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectExpire = reject;
        }),
    )
    .mockResolvedValue(undefined);
  domain.opening.mockReset().mockResolvedValue(undefined);

  startStudentDeadlineWorker();
  await vi.waitFor(() => {
    expect(rejectExpire).toBeTypeOf("function");
  });
  wakeStudentDeadlineWorker({ immediate: true });
  rejectExpire?.(new Error("transient expire failure"));
  await vi.advanceTimersByTimeAsync(0);
  expect(domain.expire).toHaveBeenCalledTimes(1);
  expect(state.studentDeadlineRunning).toBe(false);
  expect(state.studentDeadlineWakePending).toBe(false);
  expect(errorSpy).toHaveBeenCalled();

  await vi.advanceTimersByTimeAsync(60_000);
  expect(domain.expire).toHaveBeenCalledTimes(2);
});

it("does not let a draining pre-stop tick clobber a restarted worker's running state or pending wake (#1072)", async () => {
  vi.useFakeTimers();
  setPgListenerConnectedForTest(true);
  let resolveProbe1: (() => void) | undefined;
  let resolveProbe2: (() => void) | undefined;
  const idleRow = {
    openingDue: false,
    expiryDue: false,
    noticesDue: false,
    pruneDue: false,
    hasAssignedContinuations: false,
    nextWakeAt: null,
  };
  const queryRaw = vi
    .fn()
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveProbe1 = () => resolve([idleRow]);
        }),
    )
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveProbe2 = () => resolve([idleRow]);
        }),
    )
    .mockResolvedValue([idleRow]);
  (db as { $queryRaw?: unknown }).$queryRaw = queryRaw;

  try {
    startStudentDeadlineWorker();
    expect(queryRaw).toHaveBeenCalledTimes(1);

    // Stop without awaiting drain, then immediately restart a new worker instance.
    void stopStudentDeadlineWorker();
    startStudentDeadlineWorker();
    expect(queryRaw).toHaveBeenCalledTimes(2);

    // Pre-stop tick1 finishes while restarted tick2 is still running.
    resolveProbe1?.();
    resolveProbe1 = undefined;
    await Promise.resolve();
    await Promise.resolve();

    // tick1 MUST NOT have clobbered tick2's running flag or written a 60-min backoff.
    expect(state.studentDeadlineRunning).toBe(true);
    expect(state.studentDeadlineNextFastProbeAt).toBe(0);

    // A wake arriving for tick2 is queued and executes immediately once tick2 completes.
    wakeStudentDeadlineWorker({ immediate: true });
    expect(state.studentDeadlineWakePending).toBe(true);

    resolveProbe2?.();
    resolveProbe2 = undefined;
    await vi.advanceTimersByTimeAsync(0);
    expect(queryRaw).toHaveBeenCalledTimes(3);
  } finally {
    resolveProbe1?.();
    resolveProbe2?.();
  }
});

it("anchors recurring cadence to staggered startup so deadlines inside the first window are not skipped", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-10-29T04:00:00Z"));
  setPgListenerConnectedForTest(true);
  const dueInsideFirstCadence = new Date(Date.now() + 20_000);
  const queryRaw = vi
    .fn()
    .mockResolvedValueOnce([
      {
        openingDue: false,
        expiryDue: false,
        noticesDue: false,
        pruneDue: false,
        hasAssignedContinuations: false,
        nextWakeAt: dueInsideFirstCadence,
      },
    ])
    .mockResolvedValue([
      {
        openingDue: false,
        expiryDue: false,
        noticesDue: false,
        pruneDue: false,
        hasAssignedContinuations: false,
        nextWakeAt: null,
      },
    ]);
  (db as { $queryRaw?: unknown }).$queryRaw = queryRaw;

  // 1. Staggered start is idempotent and anchors 60s cadence to t=3500ms.
  startStudentDeadlineWorker({ initialDelayMs: 3_500 });
  startStudentDeadlineWorker({ initialDelayMs: 3_500 });
  expect(queryRaw).not.toHaveBeenCalled();

  await vi.advanceTimersByTimeAsync(3_499);
  expect(queryRaw).not.toHaveBeenCalled();

  await vi.advanceTimersByTimeAsync(1);
  expect(queryRaw).toHaveBeenCalledTimes(1);

  // Next tick fires at t=63_500ms (3_500 + 60_000), NOT skipped until t=120_000ms.
  await vi.advanceTimersByTimeAsync(59_999);
  expect(queryRaw).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(queryRaw).toHaveBeenCalledTimes(2);
  await stopStudentDeadlineWorker();
  expect(vi.getTimerCount()).toBe(0);

  // 2. Early immediate wake cancels initialTimer without double-firing.
  queryRaw.mockClear();
  startStudentDeadlineWorker({ initialDelayMs: 3_500 });
  await vi.advanceTimersByTimeAsync(500);
  expect(queryRaw).not.toHaveBeenCalled();
  wakeStudentDeadlineWorker({ immediate: true });
  await vi.advanceTimersByTimeAsync(0);
  expect(queryRaw).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(3_500);
  expect(queryRaw).toHaveBeenCalledTimes(1);
  await stopStudentDeadlineWorker();
  expect(vi.getTimerCount()).toBe(0);

  // 3. Stopping before initialDelayMs fires leaves zero timers.
  queryRaw.mockClear();
  startStudentDeadlineWorker({ initialDelayMs: 3_500 });
  await stopStudentDeadlineWorker();
  expect(vi.getTimerCount()).toBe(0);
  await vi.advanceTimersByTimeAsync(70_000);
  expect(queryRaw).not.toHaveBeenCalled();
});
