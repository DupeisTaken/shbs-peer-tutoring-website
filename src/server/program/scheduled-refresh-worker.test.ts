import type { EventEmitter } from "node:events";
import type * as PgModule from "pg";
import { afterEach, expect, it, vi } from "vitest";

const domain = vi.hoisted(() => ({
  sweep: vi.fn<() => Promise<unknown>>(),
}));

const pgMock = vi.hoisted(() => ({
  nextQueryImpl: undefined as (() => Promise<void>) | undefined,
}));

vi.mock("pg", async (importOriginal) => {
  const actual = await importOriginal<typeof PgModule>();
  const { EventEmitter: NodeEventEmitter } = await import("node:events");
  class FakePgClient extends NodeEventEmitter {
    connect = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
    query = vi.fn<() => Promise<void>>();
    end = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);

    constructor() {
      super();
      const queryImpl = pgMock.nextQueryImpl;
      pgMock.nextQueryImpl = undefined;
      this.query.mockImplementation(() => queryImpl?.() ?? Promise.resolve());
    }
  }
  return {
    ...actual,
    Client: FakePgClient as unknown as typeof PgModule.Client &
      (new () => EventEmitter),
  };
});

vi.mock("~/server/db", () => ({ db: { synthetic: true } }));
vi.mock("./scheduled-refresh", () => ({
  sweepScheduledRefreshes: domain.sweep,
}));

import {
  resolveWorkerWakeAfterTick,
  startScheduledRefreshWorker,
  stopScheduledRefreshWorker,
  wakeScheduledRefreshWorker,
} from "./scheduled-refresh-worker";
import {
  isPgListenerConnected,
  resetNotifyBusForTest,
  setPgListenerConnectedForTest,
  startPgListener,
  stopPgListener,
  subscribePgReconnect,
  waitForPgListenerReady,
} from "~/server/realtime/notify-bus";

const state = globalThis as typeof globalThis & {
  scheduledRefreshWorker?: ReturnType<typeof setInterval>;
  scheduledRefreshWorkerToken?: symbol;
  scheduledRefreshShutdown?: boolean;
  scheduledRefreshActiveTick?: Promise<void>;
  scheduledRefreshRunning?: boolean;
  scheduledRefreshNextAllowedAt?: number;
  scheduledRefreshWakeGeneration?: number;
  scheduledRefreshWakePending?: boolean;
  scheduledRefreshInitialTimer?: ReturnType<typeof setTimeout>;
  scheduledRefreshFollowUpTimer?: ReturnType<typeof setTimeout>;
  scheduledRefreshRunNow?: () => void;
};

afterEach(async () => {
  await stopScheduledRefreshWorker();
  if (state.scheduledRefreshWorker) clearInterval(state.scheduledRefreshWorker);
  if (state.scheduledRefreshInitialTimer) {
    clearTimeout(state.scheduledRefreshInitialTimer);
  }
  if (state.scheduledRefreshFollowUpTimer) {
    clearTimeout(state.scheduledRefreshFollowUpTimer);
  }
  delete state.scheduledRefreshWorker;
  delete state.scheduledRefreshWorkerToken;
  delete state.scheduledRefreshShutdown;
  delete state.scheduledRefreshActiveTick;
  delete state.scheduledRefreshRunning;
  delete state.scheduledRefreshNextAllowedAt;
  delete state.scheduledRefreshWakeGeneration;
  delete state.scheduledRefreshWakePending;
  delete state.scheduledRefreshInitialTimer;
  delete state.scheduledRefreshFollowUpTimer;
  delete state.scheduledRefreshRunNow;
  await stopPgListener();
  resetNotifyBusForTest();
  pgMock.nextQueryImpl = undefined;
  setPgListenerConnectedForTest(false);
  vi.unstubAllEnvs();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("starts once, prevents overlapping sweeps and runs again on the next 30s tick", async () => {
  vi.useFakeTimers();
  let finish: (() => void) | undefined;
  domain.sweep
    .mockReset()
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () => resolve(undefined);
        }),
    )
    .mockResolvedValue(undefined);

  try {
    startScheduledRefreshWorker();
    startScheduledRefreshWorker();
    expect(domain.sweep).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(90_000);
    expect(domain.sweep).toHaveBeenCalledTimes(1);

    finish?.();
    finish = undefined;
    await Promise.resolve();

    await vi.advanceTimersByTimeAsync(30_000);
    expect(domain.sweep).toHaveBeenCalledTimes(2);
  } finally {
    finish?.();
  }
});

it("contains sweep errors, logs safe metadata and recovers on the next tick", async () => {
  vi.useFakeTimers();
  const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const err = Object.assign(new Error("refresh failed"), { code: "P2028" });
  domain.sweep
    .mockReset()
    .mockRejectedValueOnce(err)
    .mockResolvedValue(undefined);

  startScheduledRefreshWorker();
  await vi.advanceTimersByTimeAsync(0);

  expect(domain.sweep).toHaveBeenCalledTimes(1);
  expect(errorSpy).toHaveBeenCalledWith(
    "[scheduled-refresh] sweep failed; schedules will retry on the next sweep.",
    expect.objectContaining({ name: "Error", code: "P2028" }),
  );

  await vi.advanceTimersByTimeAsync(30_000);
  expect(domain.sweep).toHaveBeenCalledTimes(2);
});

it("drains an in-flight sweep on stopScheduledRefreshWorker and stops future ticks", async () => {
  vi.useFakeTimers();
  let finish: (() => void) | undefined;
  domain.sweep.mockReset().mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = () => resolve(undefined);
      }),
  );

  // Stopping while idle resolves immediately.
  await expect(stopScheduledRefreshWorker()).resolves.toBeUndefined();

  let stopping: Promise<void> | undefined;
  try {
    startScheduledRefreshWorker();
    expect(domain.sweep).toHaveBeenCalledTimes(1);

    let drained = false;
    stopping = stopScheduledRefreshWorker().then(() => {
      drained = true;
    });

    await Promise.resolve();
    expect(drained).toBe(false);

    finish?.();
    finish = undefined;
    await stopping;
    expect(drained).toBe(true);

    await vi.advanceTimersByTimeAsync(90_000);
    expect(domain.sweep).toHaveBeenCalledTimes(1);
  } finally {
    finish?.();
    await Promise.allSettled(stopping ? [stopping] : []);
  }
});

it("respects adaptive nextCheckDelayMs while idle and wakes immediately via wakeScheduledRefreshWorker", async () => {
  vi.useFakeTimers();
  domain.sweep
    .mockReset()
    .mockResolvedValueOnce({ nextCheckDelayMs: 5 * 60_000 })
    .mockResolvedValue({ nextCheckDelayMs: 5 * 60_000 });

  startScheduledRefreshWorker();
  await vi.advanceTimersByTimeAsync(0);
  expect(domain.sweep).toHaveBeenCalledTimes(1);

  await vi.advanceTimersByTimeAsync(4 * 60_000);
  expect(domain.sweep).toHaveBeenCalledTimes(1);

  wakeScheduledRefreshWorker();
  await vi.advanceTimersByTimeAsync(30_000);
  expect(domain.sweep).toHaveBeenCalledTimes(2);
});

it("triggers an immediate follow-up tick and blocks stale 60-minute sleep on concurrent immediate wake (#1072)", async () => {
  vi.useFakeTimers();
  setPgListenerConnectedForTest(true);
  let finishFirst: (() => void) | undefined;
  domain.sweep
    .mockReset()
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishFirst = () => resolve({ nextWakeAt: null });
        }),
    )
    .mockResolvedValue({ nextWakeAt: null });

  try {
    startScheduledRefreshWorker();
    expect(domain.sweep).toHaveBeenCalledTimes(1);

    // Wake arrives while tick 1 is still in flight.
    wakeScheduledRefreshWorker({ immediate: true });
    expect(domain.sweep).toHaveBeenCalledTimes(1);

    finishFirst?.();
    finishFirst = undefined;
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(0);

    // Follow-up tick runs immediately instead of sleeping for 60 minutes.
    expect(domain.sweep).toHaveBeenCalledTimes(2);

    // After the clean follow-up tick with no concurrent wake, 60-minute sleep applies.
    expect(state.scheduledRefreshNextAllowedAt ?? 0).toBeGreaterThan(Date.now());
    await vi.advanceTimersByTimeAsync(59 * 60_000);
    expect(domain.sweep).toHaveBeenCalledTimes(2);
  } finally {
    finishFirst?.();
  }
});

it("preserves cleared backoff on concurrent non-immediate wake and coalesces repeated wakes (#1072)", async () => {
  vi.useFakeTimers();
  setPgListenerConnectedForTest(true);
  let finishFirst: (() => void) | undefined;
  let finishSecond: (() => void) | undefined;
  domain.sweep
    .mockReset()
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishFirst = () => resolve({ nextWakeAt: null });
        }),
    )
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishSecond = () => resolve({ nextWakeAt: null });
        }),
    )
    .mockResolvedValue({ nextWakeAt: null });

  try {
    startScheduledRefreshWorker();
    expect(domain.sweep).toHaveBeenCalledTimes(1);

    // Non-immediate wake during tick 1 prevents stale 60-min overwrite without triggering 0ms follow-up.
    wakeScheduledRefreshWorker({ immediate: false });
    finishFirst?.();
    finishFirst = undefined;
    await vi.advanceTimersByTimeAsync(0);
    expect(domain.sweep).toHaveBeenCalledTimes(1);
    expect(state.scheduledRefreshNextAllowedAt).toBe(0);

    // Runs promptly on the next 30s tick.
    await vi.advanceTimersByTimeAsync(30_000);
    expect(domain.sweep).toHaveBeenCalledTimes(2);

    // Multiple immediate + non-immediate wakes during tick 2 coalesce into a single follow-up tick.
    wakeScheduledRefreshWorker({ immediate: true });
    wakeScheduledRefreshWorker({ immediate: true });
    wakeScheduledRefreshWorker({ immediate: false });
    finishSecond?.();
    finishSecond = undefined;
    await vi.advanceTimersByTimeAsync(0);
    expect(domain.sweep).toHaveBeenCalledTimes(3);
  } finally {
    finishFirst?.();
    finishSecond?.();
  }
});

it("suppresses pending follow-up ticks on clean shutdown and avoids 0ms error spin (#1072)", async () => {
  vi.useFakeTimers();
  const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
  setPgListenerConnectedForTest(true);

  let finishStop: (() => void) | undefined;
  domain.sweep.mockReset().mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finishStop = () => resolve({ nextWakeAt: null });
      }),
  );

  let stopping: Promise<void> | undefined;
  try {
    startScheduledRefreshWorker();
    wakeScheduledRefreshWorker({ immediate: true });
    stopping = stopScheduledRefreshWorker();
    finishStop?.();
    finishStop = undefined;
    await stopping;

    await vi.advanceTimersByTimeAsync(60_000);
    expect(domain.sweep).toHaveBeenCalledTimes(1);
    expect(state.scheduledRefreshFollowUpTimer).toBeUndefined();
  } finally {
    finishStop?.();
    await Promise.allSettled(stopping ? [stopping] : []);
  }

  // Throwing tick with concurrent immediate wake does not 0ms-spin, and recovers on next 30s tick.
  let rejectTick: ((err: Error) => void) | undefined;
  domain.sweep
    .mockReset()
    .mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          rejectTick = reject;
        }),
    )
    .mockResolvedValue({ nextWakeAt: null });

  startScheduledRefreshWorker();
  wakeScheduledRefreshWorker({ immediate: true });
  rejectTick?.(new Error("transient db error"));
  await vi.advanceTimersByTimeAsync(0);
  expect(domain.sweep).toHaveBeenCalledTimes(1);
  expect(state.scheduledRefreshRunning).toBe(false);
  expect(state.scheduledRefreshWakePending).toBe(false);
  expect(state.scheduledRefreshNextAllowedAt).toBe(0);
  expect(errorSpy).toHaveBeenCalled();

  await vi.advanceTimersByTimeAsync(30_000);
  expect(domain.sweep).toHaveBeenCalledTimes(2);
});

it("arbitrates pure wake resolution deterministically", () => {
  expect(
    resolveWorkerWakeAfterTick({
      tickWakeGeneration: 1,
      currentWakeGeneration: 2,
      wakePending: true,
      shutdown: false,
      hasWorker: true,
      tickFailed: false,
      computedNextAllowedAt: 999_999,
    }),
  ).toEqual({
    wokeDuringTick: true,
    applyComputedBackoff: false,
    nextAllowedAt: 0,
    scheduleFollowUp: true,
  });

  expect(
    resolveWorkerWakeAfterTick({
      tickWakeGeneration: 1,
      currentWakeGeneration: 2,
      wakePending: true,
      shutdown: true,
      hasWorker: true,
      tickFailed: false,
      computedNextAllowedAt: 999_999,
    }),
  ).toEqual({
    wokeDuringTick: true,
    applyComputedBackoff: false,
    nextAllowedAt: 0,
    scheduleFollowUp: false,
  });
});

it("does not let a draining pre-stop tick clobber a restarted worker's running state or pending wake (#1072)", async () => {
  vi.useFakeTimers();
  setPgListenerConnectedForTest(true);
  let finishTick1: (() => void) | undefined;
  let finishTick2: (() => void) | undefined;
  domain.sweep
    .mockReset()
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishTick1 = () => resolve({ nextWakeAt: null });
        }),
    )
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishTick2 = () => resolve({ nextWakeAt: null });
        }),
    )
    .mockResolvedValue({ nextWakeAt: null });

  try {
    startScheduledRefreshWorker();
    expect(domain.sweep).toHaveBeenCalledTimes(1);

    // Stop without awaiting drain, then immediately restart a new worker instance.
    void stopScheduledRefreshWorker();
    startScheduledRefreshWorker();
    expect(domain.sweep).toHaveBeenCalledTimes(2);

    // Pre-stop tick1 completes while restarted tick2 is still running.
    finishTick1?.();
    finishTick1 = undefined;
    await Promise.resolve();
    await Promise.resolve();

    // tick1 MUST NOT have cleared tick2's running flag or written a 60-min backoff.
    expect(state.scheduledRefreshRunning).toBe(true);
    expect(state.scheduledRefreshNextAllowedAt).toBe(0);

    // A wake arriving for tick2 is queued (not dropped) and runs immediately once tick2 finishes.
    wakeScheduledRefreshWorker({ immediate: true });
    expect(state.scheduledRefreshWakePending).toBe(true);

    finishTick2?.();
    finishTick2 = undefined;
    await vi.advanceTimersByTimeAsync(0);
    expect(domain.sweep).toHaveBeenCalledTimes(3);
  } finally {
    finishTick1?.();
    finishTick2?.();
  }
});

it("anchors recurring cadence to staggered startup, handles early wake, and clears timers on stop", async () => {
  vi.useFakeTimers();
  domain.sweep
    .mockReset()
    .mockResolvedValueOnce({ nextCheckDelayMs: 60_000 })
    .mockResolvedValue({ nextCheckDelayMs: 60_000 });

  // 1. Staggered start is idempotent and anchors 30s cadence to t=1500ms so 60s delay fires at t=61_500ms (not skipped to 90s).
  startScheduledRefreshWorker({ initialDelayMs: 1_500 });
  startScheduledRefreshWorker({ initialDelayMs: 1_500 });
  expect(domain.sweep).not.toHaveBeenCalled();

  await vi.advanceTimersByTimeAsync(1_500);
  expect(domain.sweep).toHaveBeenCalledTimes(1);

  await vi.advanceTimersByTimeAsync(59_999);
  expect(domain.sweep).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(domain.sweep).toHaveBeenCalledTimes(2);
  await stopScheduledRefreshWorker();
  expect(vi.getTimerCount()).toBe(0);

  // 2. Early immediate wake cancels initialTimer without double-firing.
  domain.sweep.mockReset().mockResolvedValue(undefined);
  startScheduledRefreshWorker({ initialDelayMs: 1_500 });
  await vi.advanceTimersByTimeAsync(400);
  wakeScheduledRefreshWorker({ immediate: true });
  await vi.advanceTimersByTimeAsync(0);
  expect(domain.sweep).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1_500);
  expect(domain.sweep).toHaveBeenCalledTimes(1);
  await stopScheduledRefreshWorker();
  expect(vi.getTimerCount()).toBe(0);

  // 3. Stopping before initialDelayMs fires leaves zero timers.
  domain.sweep.mockReset().mockResolvedValue(undefined);
  startScheduledRefreshWorker({ initialDelayMs: 1_500 });
  await stopScheduledRefreshWorker();
  expect(vi.getTimerCount()).toBe(0);
  await vi.advanceTimersByTimeAsync(40_000);
  expect(domain.sweep).not.toHaveBeenCalled();
});

it("wakes immediately instead of sleeping 1 hour when delayed initial LISTEN completes mid-first-sweep", async () => {
  vi.useFakeTimers();
  vi.spyOn(console, "info").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.stubEnv("VITEST", "");
  vi.stubEnv("NODE_ENV", "production");

  let resolveInitialListen!: () => void;
  pgMock.nextQueryImpl = () =>
    new Promise<void>((resolve) => {
      resolveInitialListen = resolve;
    });

  let finishFirstSweep: (() => void) | undefined;
  domain.sweep
    .mockReset()
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishFirstSweep = () => resolve({ nextWakeAt: null });
        }),
    )
    .mockResolvedValue({ nextWakeAt: null });

  const unsub = subscribePgReconnect(() => {
    wakeScheduledRefreshWorker({ immediate: true });
  });
  try {
    startPgListener("postgresql://postgres:password@127.0.0.1:5432/test");
    await Promise.resolve();

    // Startup readiness wait times out before initial LISTEN settles.
    const readyPromise = waitForPgListenerReady(50);
    await vi.advanceTimersByTimeAsync(50);
    await expect(readyPromise).resolves.toBe(false);
    expect(isPgListenerConnected()).toBe(false);

    // Worker starts and reads an idle snapshot while LISTEN is still connecting.
    startScheduledRefreshWorker();
    expect(domain.sweep).toHaveBeenCalledTimes(1);

    // Initial LISTEN finishes BEFORE sweep #1 returns (making isPgListenerConnected() true).
    resolveInitialListen();
    await Promise.resolve();
    await Promise.resolve();
    expect(isPgListenerConnected()).toBe(true);

    // Sweep #1 returns idle — without the catch-up wake it would sleep for 3,600s.
    finishFirstSweep?.();
    finishFirstSweep = undefined;
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(0);

    // Catch-up wake triggers an immediate follow-up sweep instead of sleeping an hour.
    expect(domain.sweep).toHaveBeenCalledTimes(2);
  } finally {
    finishFirstSweep?.();
    unsub();
  }
});
