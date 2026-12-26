import http from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  ShutdownAdmissionClosedError,
  closeShutdownAdmission,
  closeTrackedHttpServers,
  getInFlightRequestCount,
  installHttpServerShutdownTracker,
  isExcludedFromHttpShutdownTracking,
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

  it("exempts readiness probes and SSE streams from HTTP shutdown tracking while tracking SSR/API routes", () => {
    expect(
      isExcludedFromHttpShutdownTracking({
        method: "GET",
        url: "/api/trpc/health",
        headers: {},
      }),
    ).toBe(true);
    expect(
      isExcludedFromHttpShutdownTracking({
        method: "GET",
        url: "/api/trpc/health?batch=1",
        headers: {},
      }),
    ).toBe(true);
    // Body-bearing GET /api/trpc/health is NOT a readiness probe.
    expect(
      isExcludedFromHttpShutdownTracking({
        method: "GET",
        url: "/api/trpc/health",
        headers: { "content-length": "12" },
      }),
    ).toBe(false);
    // Encoded slash path and transfer-encoding headers are NOT readiness probes.
    expect(
      isExcludedFromHttpShutdownTracking({
        method: "GET",
        url: "/api/trpc%2Fhealth",
        headers: {},
      }),
    ).toBe(false);
    expect(
      isExcludedFromHttpShutdownTracking({
        method: "GET",
        url: "/api/trpc/health",
        headers: { "transfer-encoding": "chunked" },
      }),
    ).toBe(false);
    expect(
      isExcludedFromHttpShutdownTracking({
        method: "GET",
        url: "/api/internal/status",
        headers: {},
      }),
    ).toBe(true);
    expect(
      isExcludedFromHttpShutdownTracking({
        method: "GET",
        url: "/api/schedule-events",
        headers: {},
      }),
    ).toBe(true);
    expect(
      isExcludedFromHttpShutdownTracking({
        method: "GET",
        url: "/admin",
        headers: {},
      }),
    ).toBe(false);
    expect(
      isExcludedFromHttpShutdownTracking({
        method: "POST",
        url: "/api/trpc/admin.pairings",
        headers: {},
      }),
    ).toBe(false);
  });

  it("tracks real HTTP responses until finish so SSR and API bodies flush before shutdown drain resolves", async () => {
    installHttpServerShutdownTracker();
    let releaseResponse!: () => void;
    let requestSeen!: () => void;
    const requestSeenPromise = new Promise<void>((resolve) => {
      requestSeen = resolve;
    });

    const server = http.createServer((req, res) => {
      if (req.url === "/api/trpc/health") {
        res.statusCode = isShuttingDown() ? 503 : 200;
        res.end("health");
        return;
      }
      requestSeen();
      void new Promise<void>((resolve) => {
        releaseResponse = resolve;
      }).then(() => {
        res.statusCode = 200;
        res.end("ssr-body-complete");
      });
    });

    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = server.address();
    if (!addr || typeof addr === "string") {
      throw new Error("Expected TCP server address");
    }
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const ssrFetch = fetch(`${baseUrl}/admin`).then(async (r) => ({
        status: r.status,
        body: await r.text(),
      }));
      await requestSeenPromise;

      // SSR route (not wrapped in withInFlightRequest) is still tracked until res.finish.
      expect(getInFlightRequestCount()).toBe(1);

      markShuttingDown();
      let drained = false;
      const drainPromise = waitForInFlightRequests(5_000).then((result) => {
        drained = result.drained;
        return result;
      });

      // Health probe bypasses tracking and immediately returns 503 during drain.
      const healthRes = await fetch(`${baseUrl}/api/trpc/health`);
      expect(healthRes.status).toBe(503);
      expect(drained).toBe(false);

      releaseResponse();
      const [ssrOutcome, drainOutcome] = await Promise.all([
        ssrFetch,
        drainPromise,
      ]);
      expect(ssrOutcome).toEqual({ status: 200, body: "ssr-body-complete" });
      expect(drainOutcome).toEqual({ drained: true, remaining: 0 });
      expect(getInFlightRequestCount()).toBe(0);

      await closeTrackedHttpServers(1_000);
      expect(server.listening).toBe(false);
    } finally {
      if (server.listening) {
        server.closeAllConnections?.();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    }
  });

  it("releases in-flight HTTP tracking on premature client abort and returns immediately on closeTrackedHttpServers(0)", async () => {
    installHttpServerShutdownTracker();
    let requestSeen!: () => void;
    const requestSeenPromise = new Promise<void>((resolve) => {
      requestSeen = resolve;
    });

    const server = http.createServer((_req, _res) => {
      // Intentionally leave response open until client aborts.
      requestSeen();
    });
    await new Promise<void>((resolve) => {
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = server.address();
    if (!addr || typeof addr === "string") {
      throw new Error("Expected TCP server address");
    }

    try {
      const controller = new AbortController();
      const abortedFetch = fetch(`http://127.0.0.1:${addr.port}/slow`, {
        signal: controller.signal,
      }).catch(() => "aborted");

      await requestSeenPromise;
      expect(getInFlightRequestCount()).toBe(1);

      controller.abort();
      await abortedFetch;
      await vi.waitFor(() => {
        expect(getInFlightRequestCount()).toBe(0);
      });

      // timeoutMs=0 initiates close without waiting indefinitely.
      await closeTrackedHttpServers(0);
      expect(server.listening).toBe(false);
    } finally {
      server.closeAllConnections?.();
      if (server.listening) {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    }
  });

  it("excludes GET /api/internal/metrics alongside /api/internal/status and /api/schedule-events from HTTP shutdown drain tracking", () => {
    expect(
      isExcludedFromHttpShutdownTracking({
        method: "GET",
        url: "/api/internal/metrics",
        headers: {},
      }),
    ).toBe(true);
    expect(
      isExcludedFromHttpShutdownTracking({
        method: "GET",
        url: "/api/internal/status",
        headers: {},
      }),
    ).toBe(true);
    expect(
      isExcludedFromHttpShutdownTracking({
        method: "POST",
        url: "/api/internal/metrics",
        headers: {},
      }),
    ).toBe(false);
  });
});
