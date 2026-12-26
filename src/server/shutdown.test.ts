import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ShutdownAdmissionClosedError,
  closeShutdownAdmission,
  getInFlightRequestCount,
  isShutdownAdmissionClosed,
  isShuttingDown,
  markShuttingDown,
  resetShutdownStateForTest,
  trackInFlightRequest,
  waitForInFlightRequests,
  withInFlightRequest,
} from "./shutdown";

afterEach(() => {
  resetShutdownStateForTest();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("shutdown barrier and in-flight HTTP request tracking", () => {
  it("tracks shutdown state via shared globalThis.shbsShuttingDown", () => {
    expect(isShuttingDown()).toBe(false);
    markShuttingDown();
    expect(isShuttingDown()).toBe(true);
    expect(
      (globalThis as typeof globalThis & { shbsShuttingDown?: boolean })
        .shbsShuttingDown,
    ).toBe(true);

    resetShutdownStateForTest();
    expect(isShuttingDown()).toBe(false);
  });

  it("tracks manual releases idempotently without going negative", () => {
    const releaseA = trackInFlightRequest();
    const releaseB = trackInFlightRequest();
    expect(getInFlightRequestCount()).toBe(2);

    releaseA();
    releaseA();
    expect(getInFlightRequestCount()).toBe(1);

    releaseB();
    releaseB();
    expect(getInFlightRequestCount()).toBe(0);
  });

  it("tracks concurrent withInFlightRequest calls, deduplicates nested scopes, and releases on errors", async () => {
    let releaseFirst!: () => void;
    let releaseSecond!: () => void;

    const first = withInFlightRequest(async () => {
      expect(getInFlightRequestCount()).toBe(1);
      // Nested calls in the same async request context count once.
      const nestedValue = await withInFlightRequest(async () => {
        expect(getInFlightRequestCount()).toBe(1);
        await new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
        return "nested-ok";
      });
      return nestedValue;
    });

    const second = withInFlightRequest(async () => {
      expect(getInFlightRequestCount()).toBe(2);
      await new Promise<void>((resolve) => {
        releaseSecond = resolve;
      });
      throw new Error("handler boom");
    });

    expect(getInFlightRequestCount()).toBe(2);

    releaseFirst();
    await expect(first).resolves.toBe("nested-ok");
    expect(getInFlightRequestCount()).toBe(1);

    releaseSecond();
    await expect(second).rejects.toThrow("handler boom");
    expect(getInFlightRequestCount()).toBe(0);
  });

  it("resolves waitForInFlightRequests immediately when idle", async () => {
    vi.useFakeTimers();
    await expect(waitForInFlightRequests(5_000)).resolves.toEqual({
      drained: true,
      remaining: 0,
    });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("resolves waitForInFlightRequests as soon as active requests complete and clears timers", async () => {
    vi.useFakeTimers();
    const releaseA = trackInFlightRequest();
    const releaseB = trackInFlightRequest();

    let settled = false;
    const drainPromise = waitForInFlightRequests(10_000).then((result) => {
      settled = true;
      return result;
    });

    expect(vi.getTimerCount()).toBe(1);
    releaseA();
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(getInFlightRequestCount()).toBe(1);

    releaseB();
    await expect(drainPromise).resolves.toEqual({
      drained: true,
      remaining: 0,
    });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("bounds stalled requests by timeoutMs and reports remaining count", async () => {
    vi.useFakeTimers();
    const releaseStalled = trackInFlightRequest();
    try {
      let settled = false;
      const drainPromise = waitForInFlightRequests(10_000).then((result) => {
        settled = true;
        return result;
      });

      await vi.advanceTimersByTimeAsync(9_999);
      expect(settled).toBe(false);

      await vi.advanceTimersByTimeAsync(1);
      await expect(drainPromise).resolves.toEqual({
        drained: false,
        remaining: 1,
      });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      releaseStalled();
    }
  });

  it("returns immediately without creating a timer when timeoutMs <= 0", async () => {
    vi.useFakeTimers();
    const release = trackInFlightRequest();
    try {
      await expect(waitForInFlightRequests(0)).resolves.toEqual({
        drained: false,
        remaining: 1,
      });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      release();
    }
  });

  it("rejects new top-level withInFlightRequest calls once admission closes while allowing nested calls in active requests", async () => {
    expect(isShutdownAdmissionClosed()).toBe(false);

    let continueOuter!: () => void;
    let enteredOuter!: () => void;
    const outerEntered = new Promise<void>((resolve) => {
      enteredOuter = resolve;
    });

    const outer = withInFlightRequest(async () => {
      enteredOuter();
      await new Promise<void>((resolve) => {
        continueOuter = resolve;
      });
      // Nested call inside an already-admitted request must still succeed.
      return withInFlightRequest(() => "nested-still-allowed");
    });

    await outerEntered;
    expect(getInFlightRequestCount()).toBe(1);

    closeShutdownAdmission();
    expect(isShutdownAdmissionClosed()).toBe(true);

    // New top-level request must reject immediately without running fn or incrementing count.
    const lateFn = vi.fn(() => "should-not-run");
    const rejection = withInFlightRequest(lateFn);
    await expect(rejection).rejects.toThrow(ShutdownAdmissionClosedError);
    await expect(withInFlightRequest(lateFn)).rejects.toMatchObject({
      statusCode: 503,
      name: "ShutdownAdmissionClosedError",
    });
    expect(lateFn).not.toHaveBeenCalled();
    expect(getInFlightRequestCount()).toBe(1);

    continueOuter();
    await expect(outer).resolves.toBe("nested-still-allowed");
    expect(getInFlightRequestCount()).toBe(0);

    resetShutdownStateForTest();
    expect(isShutdownAdmissionClosed()).toBe(false);
    await expect(withInFlightRequest(() => "reopened")).resolves.toBe(
      "reopened",
    );
  });
});
