import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetRateLimitsForTest } from "~/server/rate-limit";
import {
  dispatchLocalNotify,
  resetNotifyBusForTest,
  setPgListenerConnectedForTest,
} from "~/server/realtime/notify-bus";
import {
  getActiveSseStreamCount,
  resetSseHubForTest,
} from "~/server/realtime/sse-hub";
import {
  abortAllSseStreams,
  resetShutdownStateForTest,
} from "~/server/shutdown";

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  hasSessionCookie: vi.fn(),
  readRequestSessionToken: vi.fn(),
  isSessionCurrent: vi.fn(),
}));

vi.mock("~/server/auth", () => ({ auth: mocks.auth }));
vi.mock("~/server/auth/request-token", () => ({
  hasSessionCookie: mocks.hasSessionCookie,
  readRequestSessionToken: mocks.readRequestSessionToken,
}));
vi.mock("~/server/auth/session-version", () => ({
  isSessionCurrent: mocks.isSessionCurrent,
}));
vi.mock("~/server/db", () => ({ db: {} }));

import { GET } from "./route";

describe("GET /api/schedule-events (SSE push)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetRateLimitsForTest();
    resetNotifyBusForTest();
    resetSseHubForTest();
    resetShutdownStateForTest();
    setPgListenerConnectedForTest(true);
    mocks.hasSessionCookie.mockReturnValue(false);
    mocks.isSessionCurrent.mockResolvedValue(true);
    mocks.auth.mockResolvedValue({
      user: { id: "user-sse-1" },
      sessionVersion: 3,
    });
  });

  afterEach(() => {
    abortAllSseStreams();
    resetRateLimitsForTest();
    resetSseHubForTest();
    resetNotifyBusForTest();
    resetShutdownStateForTest();
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  it("returns 503 with Retry-After when PG listener is disconnected", async () => {
    setPgListenerConnectedForTest(false);
    const res = await GET(new Request("http://localhost/api/schedule-events"));
    expect(res.status).toBe(503);
    expect(res.headers.get("retry-after")).toBe("30");
  });

  it("streams ready, coalesced schedule change events, instant auth-revoked push, and drains on shutdown", async () => {
    vi.useFakeTimers();
    const res = await GET(new Request("http://localhost/api/schedule-events"));
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toBe("text/event-stream; charset=utf-8");
    expect(res.headers.get("x-accel-buffering")).toBe("no");
    expect(getActiveSseStreamCount()).toBe(1);

    const reader = res.body!.getReader();
    const decoder = new TextDecoder();

    const first = await reader.read();
    expect(decoder.decode(first.value)).toBe("event: ready\ndata: 1\n\n");

    // Named server heartbeat frame keeps client EventSource liveness verifiable.
    await vi.advanceTimersByTimeAsync(50_000);
    const heartbeat = await reader.read();
    expect(decoder.decode(heartbeat.value)).toBe("event: heartbeat\ndata: 1\n\n");

    // Burst of 2 schedule mutations coalesces into 1 SSE change frame.
    dispatchLocalNotify("shbs_schedule", "sessionPlanCohort");
    dispatchLocalNotify("shbs_schedule", "sessionNotice");
    await vi.advanceTimersByTimeAsync(200);
    const change = await reader.read();
    expect(decoder.decode(change.value)).toBe(
      "event: change\ndata: sessionPlanCohort,sessionNotice\n\n",
    );

    // Instant auth revocation for this exact user closes the stream immediately.
    dispatchLocalNotify("shbs_auth_revoke", "user-sse-1");
    const revoked = await reader.read();
    expect(decoder.decode(revoked.value)).toBe("event: auth-revoked\ndata: 1\n\n");
    const done = await reader.read();
    expect(done.done).toBe(true);
    expect(getActiveSseStreamCount()).toBe(0);
  });

  it("closes all open streams immediately on abortAllSseStreams() for fast graceful shutdown", async () => {
    const res = await GET(new Request("http://localhost/api/schedule-events"));
    expect(res.status).toBe(200);
    expect(getActiveSseStreamCount()).toBe(1);
    const reader = res.body!.getReader();
    await reader.read(); // ready

    abortAllSseStreams();
    const done = await reader.read();
    expect(done.done).toBe(true);
    expect(getActiveSseStreamCount()).toBe(0);
  });

  it("returns 401 when unauthenticated or when a session cookie carries a stale sessionVersion", async () => {
    mocks.auth.mockResolvedValueOnce(null);
    const unauth = await GET(new Request("http://localhost/api/schedule-events"));
    expect(unauth.status).toBe(401);
    expect(unauth.headers.get("cache-control")).toBe("private, no-store");

    mocks.hasSessionCookie.mockReturnValueOnce(true);
    mocks.readRequestSessionToken.mockResolvedValueOnce({
      sub: "user-sse-1",
      sessionVersion: 2,
    });
    mocks.isSessionCurrent.mockResolvedValueOnce(false);
    const stale = await GET(new Request("http://localhost/api/schedule-events"));
    expect(stale.status).toBe(401);
    expect(stale.headers.get("cache-control")).toBe("private, no-store");
    expect(getActiveSseStreamCount()).toBe(0);
  });

  it("returns 503 with Retry-After when a single user exceeds the per-user SSE stream cap", async () => {
    const opened: Response[] = [];
    let capped: Response | null = null;
    for (let i = 0; i < 20; i++) {
      const res = await GET(new Request("http://localhost/api/schedule-events"));
      if (res.status === 503) {
        capped = res;
        break;
      }
      expect(res.status).toBe(200);
      opened.push(res);
    }
    expect(opened.length).toBeGreaterThan(0);
    expect(capped).not.toBeNull();
    expect(capped!.status).toBe(503);
    expect(capped!.headers.get("retry-after")).toBe("30");
    expect(capped!.headers.get("cache-control")).toBe("private, no-store");
  });

  it("rate-limits unauthenticated SSE connect floods per IP before running auth/DB checks", async () => {
    vi.stubEnv("SIGNUP_TRUST_PROXY", "true");
    mocks.auth.mockResolvedValue(null);
    for (let i = 0; i < 120; i++) {
      const res = await GET(
        new Request("http://localhost/api/schedule-events", {
          headers: { "x-signup-client-ip": "192.0.2.70" },
        }),
      );
      expect(res.status).toBe(401);
    }
    mocks.auth.mockClear();
    const blocked = await GET(
      new Request("http://localhost/api/schedule-events", {
        headers: { "x-signup-client-ip": "192.0.2.70" },
      }),
    );
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get("retry-after")).toBeTruthy();
    expect(blocked.headers.get("x-content-type-options")).toBe("nosniff");
    expect(mocks.auth).not.toHaveBeenCalled();
  });
});
