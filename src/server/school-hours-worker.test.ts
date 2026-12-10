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
} from "./school-hours-worker";

const state = globalThis as typeof globalThis & {
  schoolHoursWorker?: ReturnType<typeof setInterval>;
  schoolHoursShutdown?: boolean;
  schoolHoursActiveTick?: Promise<void>;
};
afterEach(async () => {
  await stopSchoolHoursWorker();
  if (state.schoolHoursWorker) clearInterval(state.schoolHoursWorker);
  delete state.schoolHoursWorker;
  delete state.schoolHoursShutdown;
  delete state.schoolHoursActiveTick;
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
