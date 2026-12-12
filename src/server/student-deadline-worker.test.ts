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

import {
  startStudentDeadlineWorker,
  stopStudentDeadlineWorker,
} from "./student-deadline-worker";

const state = globalThis as typeof globalThis & {
  studentDeadlineWorker?: ReturnType<typeof setInterval>;
  studentDeadlineShutdown?: boolean;
  studentDeadlineActiveTick?: Promise<void>;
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
  delete state.studentDeadlineWorker;
  delete state.studentDeadlineShutdown;
  delete state.studentDeadlineActiveTick;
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
