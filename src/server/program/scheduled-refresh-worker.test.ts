import { afterEach, expect, it, vi } from "vitest";

const domain = vi.hoisted(() => ({
  sweep: vi.fn<() => Promise<unknown>>(),
}));

vi.mock("~/server/db", () => ({ db: { synthetic: true } }));
vi.mock("./scheduled-refresh", () => ({
  sweepScheduledRefreshes: domain.sweep,
}));

import {
  startScheduledRefreshWorker,
  stopScheduledRefreshWorker,
  wakeScheduledRefreshWorker,
} from "./scheduled-refresh-worker";

const state = globalThis as typeof globalThis & {
  scheduledRefreshWorker?: ReturnType<typeof setInterval>;
  scheduledRefreshShutdown?: boolean;
  scheduledRefreshActiveTick?: Promise<void>;
};

afterEach(async () => {
  await stopScheduledRefreshWorker();
  if (state.scheduledRefreshWorker) clearInterval(state.scheduledRefreshWorker);
  delete state.scheduledRefreshWorker;
  delete state.scheduledRefreshShutdown;
  delete state.scheduledRefreshActiveTick;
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
