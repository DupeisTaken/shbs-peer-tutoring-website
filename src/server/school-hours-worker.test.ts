import { afterEach, expect, it, vi } from "vitest";
const domain = vi.hoisted(() => ({
  sweep: vi.fn<
    () => Promise<{
      generated: boolean;
      blocked?: string;
      nextCheckDelayMs?: number;
    }>
  >(),
}));
vi.mock("~/server/db", () => ({ db: { synthetic: true } }));
vi.mock("./school-hours", () => ({ sweepSchoolHours: domain.sweep }));
import {
  startSchoolHoursWorker,
  stopSchoolHoursWorker,
  wakeSchoolHoursWorker,
} from "./school-hours-worker";
import { setPgListenerConnectedForTest } from "./realtime/notify-bus";

const state = globalThis as typeof globalThis & {
  schoolHoursWorker?: ReturnType<typeof setInterval>;
  schoolHoursShutdown?: boolean;
  schoolHoursActiveTick?: Promise<void>;
  schoolHoursRunning?: boolean;
  schoolHoursNextAllowedAt?: number;
  schoolHoursWakeGeneration?: number;
  schoolHoursWakePending?: boolean;
  schoolHoursFollowUpTimer?: ReturnType<typeof setTimeout>;
  schoolHoursRunNow?: () => void;
};
afterEach(async () => {
  await stopSchoolHoursWorker();
  if (state.schoolHoursWorker) clearInterval(state.schoolHoursWorker);
  if (state.schoolHoursFollowUpTimer) {
    clearTimeout(state.schoolHoursFollowUpTimer);
  }
  delete state.schoolHoursWorker;
  delete state.schoolHoursShutdown;
  delete state.schoolHoursActiveTick;
  delete state.schoolHoursRunning;
  delete state.schoolHoursNextAllowedAt;
  delete state.schoolHoursWakeGeneration;
  delete state.schoolHoursWakePending;
  delete state.schoolHoursFollowUpTimer;
  delete state.schoolHoursRunNow;
  setPgListenerConnectedForTest(false);
  vi.useRealTimers();
  vi.restoreAllMocks();
});
it("starts once, bounds concurrent sweeps and retries on a later tick", async () => {
  vi.useFakeTimers();
  let finish: (() => void) | undefined;
  domain.sweep
    .mockReset()
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () => resolve({ generated: false });
        }),
    )
    .mockResolvedValue({ generated: false });
  try {
    startSchoolHoursWorker();
    startSchoolHoursWorker();
    expect(domain.sweep).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(domain.sweep).toHaveBeenCalledTimes(1);
    finish?.();
    finish = undefined;
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(domain.sweep).toHaveBeenCalledTimes(2);
  } finally {
    finish?.();
  }
});

it("drains an in-flight sweep on stopSchoolHoursWorker and suppresses future ticks", async () => {
  vi.useFakeTimers();
  let finish: (() => void) | undefined;
  domain.sweep.mockReset().mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = () => resolve({ generated: true });
      }),
  );

  // Stopping while idle resolves immediately.
  await expect(stopSchoolHoursWorker()).resolves.toBeUndefined();

  let stopping: Promise<void> | undefined;
  try {
    startSchoolHoursWorker();
    expect(domain.sweep).toHaveBeenCalledTimes(1);

    let drained = false;
    stopping = stopSchoolHoursWorker().then(() => {
      drained = true;
    });

    await Promise.resolve();
    expect(drained).toBe(false);

    finish?.();
    finish = undefined;
    await stopping;
    expect(drained).toBe(true);

    await vi.advanceTimersByTimeAsync(180_000);
    expect(domain.sweep).toHaveBeenCalledTimes(1);
  } finally {
    finish?.();
    await Promise.allSettled(stopping ? [stopping] : []);
  }
});

it("contains sweep errors, logs safe metadata and recovers on the next tick", async () => {
  vi.useFakeTimers();
  const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const boom = Object.assign(new Error("db offline"), { code: "P1001" });
  domain.sweep
    .mockReset()
    .mockRejectedValueOnce(boom)
    .mockResolvedValue({ generated: false });

  startSchoolHoursWorker();
  await vi.advanceTimersByTimeAsync(0);
  expect(domain.sweep).toHaveBeenCalledTimes(1);
  expect(errorSpy).toHaveBeenCalledWith(
    "[school-hours] Issue sweep failed; check database and reporting configuration.",
    expect.objectContaining({ name: "Error", code: "P1001" }),
  );

  await vi.advanceTimersByTimeAsync(60_000);
  expect(domain.sweep).toHaveBeenCalledTimes(2);
});

it("backs off for 10 minutes when sweepSchoolHours returns a blocked result", async () => {
  vi.useFakeTimers();
  domain.sweep
    .mockReset()
    .mockResolvedValueOnce({ generated: false, blocked: "UNRECORDED_SESSIONS" })
    .mockResolvedValue({ generated: false });

  startSchoolHoursWorker();
  await vi.advanceTimersByTimeAsync(0);
  expect(domain.sweep).toHaveBeenCalledTimes(1);

  await vi.advanceTimersByTimeAsync(9 * 60_000);
  expect(domain.sweep).toHaveBeenCalledTimes(1);

  await vi.advanceTimersByTimeAsync(60_000);
  expect(domain.sweep).toHaveBeenCalledTimes(2);
});

it("respects adaptive nextCheckDelayMs when no school-hours report is due soon", async () => {
  vi.useFakeTimers();
  domain.sweep
    .mockReset()
    .mockResolvedValueOnce({ generated: false, nextCheckDelayMs: 15 * 60_000 })
    .mockResolvedValue({ generated: false });

  startSchoolHoursWorker();
  await vi.advanceTimersByTimeAsync(0);
  expect(domain.sweep).toHaveBeenCalledTimes(1);

  await vi.advanceTimersByTimeAsync(14 * 60_000);
  expect(domain.sweep).toHaveBeenCalledTimes(1);

  await vi.advanceTimersByTimeAsync(60_000);
  expect(domain.sweep).toHaveBeenCalledTimes(2);
});

it("preserves an immediate wake arriving mid-sweep without applying stale backoff and runs a follow-up sweep", async () => {
  vi.useFakeTimers();
  setPgListenerConnectedForTest(true);
  let finishFirst: (() => void) | undefined;
  domain.sweep
    .mockReset()
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishFirst = () =>
            resolve({
              generated: false,
              blocked: "UNRECORDED_SESSIONS",
              nextCheckDelayMs: 60 * 60_000,
            });
        }),
    )
    .mockResolvedValue({ generated: false });

  try {
    startSchoolHoursWorker();
    expect(domain.sweep).toHaveBeenCalledTimes(1);

    // Concurrent wake arrives while the first tick is still in flight.
    wakeSchoolHoursWorker({ immediate: true });
    expect(domain.sweep).toHaveBeenCalledTimes(1);

    // First tick completes with a 10m blocked backoff, which must NOT overwrite the wake.
    finishFirst?.();
    finishFirst = undefined;
    await vi.advanceTimersByTimeAsync(0);

    // Follow-up tick runs immediately (0ms timer) instead of sleeping 10-60 minutes.
    expect(domain.sweep).toHaveBeenCalledTimes(2);
  } finally {
    finishFirst?.();
  }
});

it("suppresses a pending follow-up wake when stopSchoolHoursWorker is called mid-sweep", async () => {
  vi.useFakeTimers();
  let finishFirst: (() => void) | undefined;
  domain.sweep
    .mockReset()
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishFirst = () => resolve({ generated: false });
        }),
    )
    .mockResolvedValue({ generated: false });

  let stopping: Promise<void> | undefined;
  try {
    startSchoolHoursWorker();
    expect(domain.sweep).toHaveBeenCalledTimes(1);

    wakeSchoolHoursWorker({ immediate: true });
    stopping = stopSchoolHoursWorker();

    finishFirst?.();
    finishFirst = undefined;
    await stopping;
    await vi.advanceTimersByTimeAsync(60_000);

    expect(domain.sweep).toHaveBeenCalledTimes(1);
  } finally {
    finishFirst?.();
    await Promise.allSettled(stopping ? [stopping] : []);
  }
});
