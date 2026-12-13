import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  peekRateLimit,
  resetRateLimitsForTest,
} from "~/server/rate-limit";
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
  findUniqueUser: vi.fn(),
}));

vi.mock("~/server/auth", () => ({ auth: mocks.auth }));
vi.mock("~/server/auth/request-token", () => ({
  hasSessionCookie: mocks.hasSessionCookie,
  readRequestSessionToken: mocks.readRequestSessionToken,
}));
vi.mock("~/server/db", () => ({
  db: { user: { findUnique: mocks.findUniqueUser } },
}));

import { GET, SSE_MAX_QUEUED_FRAMES } from "./route";

function eligibleUser(overrides: Record<string, unknown> = {}) {
  return {
    sessionVersion: 3,
    historyAccessRevision: 0,
    mergedIntoId: null,
    recoveryVoidedAt: null,
    suspendedAt: null,
    mustChangePassword: false,
    emailVerifiedAt: new Date("2026-01-01T00:00:00Z"),
    role: "TUTOR",
    schoolDeparture: null,
    ...overrides,
  };
}

describe("GET /api/schedule-events (SSE push)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetRateLimitsForTest();
    resetNotifyBusForTest();
    resetSseHubForTest();
    resetShutdownStateForTest();
    setPgListenerConnectedForTest(true);
    mocks.hasSessionCookie.mockReturnValue(false);
    mocks.findUniqueUser.mockResolvedValue(eligibleUser());
    mocks.auth.mockResolvedValue({
      user: { id: "user-sse-1" },
      sessionVersion: 3,
      historyAccessRevision: 0,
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
      historyAccessRevision: 0,
    });
    mocks.findUniqueUser.mockResolvedValueOnce(eligibleUser({ sessionVersion: 3 }));
    const stale = await GET(new Request("http://localhost/api/schedule-events"));
    expect(stale.status).toBe(401);
    expect(stale.headers.get("cache-control")).toBe("private, no-store");
    expect(getActiveSseStreamCount()).toBe(0);
  });

  it.each([
    ["mergedIntoId set", { mergedIntoId: "user-primary" }, 401],
    ["recoveryVoidedAt set", { recoveryVoidedAt: new Date("2026-02-01T00:00:00Z") }, 401],
    ["stale historyAccessRevision", { historyAccessRevision: 2 }, 401],
    ["suspended account", { suspendedAt: new Date("2026-02-01T00:00:00Z") }, 403],
    ["mustChangePassword true", { mustChangePassword: true }, 403],
    ["unverified email", { emailVerifiedAt: null }, 403],
    ["VIEWER role", { role: "VIEWER" }, 403],
    ["confirmed school departure", { schoolDeparture: { reason: "GRADUATED" } }, 403],
  ] as const)(
    "rejects %s on cookie connect with %i and private, no-store",
    async (_label, overrides, expectedStatus) => {
      mocks.hasSessionCookie.mockReturnValueOnce(true);
      mocks.readRequestSessionToken.mockResolvedValueOnce({
        sub: "user-sse-1",
        sessionVersion: 3,
        historyAccessRevision: 0,
      });
      mocks.findUniqueUser.mockResolvedValueOnce(eligibleUser(overrides));

      const res = await GET(new Request("http://localhost/api/schedule-events"));
      expect(res.status).toBe(expectedStatus);
      expect(res.headers.get("cache-control")).toBe("private, no-store");
      expect(getActiveSseStreamCount()).toBe(0);
    },
  );

  it("allows a returned schoolDeparture (reason: null) on connect", async () => {
    mocks.hasSessionCookie.mockReturnValueOnce(true);
    mocks.readRequestSessionToken.mockResolvedValueOnce({
      sub: "user-sse-1",
      sessionVersion: 3,
      historyAccessRevision: 0,
    });
    mocks.findUniqueUser.mockResolvedValueOnce(
      eligibleUser({ schoolDeparture: { reason: null } }),
    );
    const res = await GET(new Request("http://localhost/api/schedule-events"));
    expect(res.status).toBe(200);
    expect(getActiveSseStreamCount()).toBe(1);
  });

  it.each([
    ["suspended mid-connection", { suspendedAt: new Date("2026-02-02T00:00:00Z") }],
    ["mustChangePassword set mid-connection", { mustChangePassword: true }],
    ["emailVerifiedAt cleared mid-connection", { emailVerifiedAt: null }],
    ["demoted to VIEWER mid-connection", { role: "VIEWER" }],
    ["departed mid-connection", { schoolDeparture: { reason: "TRANSFERRED" } }],
    ["historyAccessRevision bumped mid-connection", { historyAccessRevision: 1 }],
  ] as const)(
    "closes open stream with auth-revoked on periodic recheck when %s",
    async (_label, nextOverrides) => {
      vi.useFakeTimers();
      mocks.hasSessionCookie.mockReturnValueOnce(true);
      mocks.readRequestSessionToken.mockResolvedValueOnce({
        sub: "user-sse-1",
        sessionVersion: 3,
        historyAccessRevision: 0,
      });
      mocks.findUniqueUser
        .mockResolvedValueOnce(eligibleUser())
        .mockResolvedValueOnce(eligibleUser(nextOverrides));

      const res = await GET(new Request("http://localhost/api/schedule-events"));
      expect(res.status).toBe(200);
      expect(getActiveSseStreamCount()).toBe(1);

      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      const ready = await reader.read();
      expect(decoder.decode(ready.value)).toBe("event: ready\ndata: 1\n\n");

      await vi.advanceTimersByTimeAsync(30 * 60_000);

      let sawRevoked = false;
      for (;;) {
        const next = await reader.read();
        if (next.done) break;
        const text = decoder.decode(next.value);
        if (text.includes("event: auth-revoked\ndata: 1\n\n")) {
          sawRevoked = true;
        }
      }
      expect(sawRevoked).toBe(true);
      expect(getActiveSseStreamCount()).toBe(0);
    },
  );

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

  it("rate-limits unauthenticated SSE connect floods per IP before running auth/DB checks without consuming live-poll:sse:global", async () => {
    vi.stubEnv("SIGNUP_TRUST_PROXY", "true");
    mocks.auth.mockResolvedValue(null);
    for (let i = 0; i < 600; i++) {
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

    // Multi-IP unauthenticated cookie-less traffic must never consume `live-poll:sse:global`.
    for (let ip = 1; ip <= 5; ip++) {
      for (let j = 0; j < 250; j++) {
        const res = await GET(
          new Request("http://localhost/api/schedule-events", {
            headers: { "x-signup-client-ip": `198.51.100.${ip}` },
          }),
        );
        expect(res.status).toBe(401);
      }
    }
    expect(
      peekRateLimit("live-poll:sse:global", { max: 1_200, windowMs: 60_000 }),
    ).toEqual({ ok: true, remaining: 1_200, retryAfterMs: 0 });

    // An authenticated user on a clean IP still connects normally.
    mocks.auth.mockResolvedValueOnce({
      user: { id: "user-sse-1" },
      sessionVersion: 3,
      historyAccessRevision: 0,
    });
    const authed = await GET(
      new Request("http://localhost/api/schedule-events", {
        headers: { "x-signup-client-ip": "203.0.113.50" },
      }),
    );
    expect(authed.status).toBe(200);
    expect(
      peekRateLimit("live-poll:sse:global", { max: 1_200, windowMs: 60_000 })
        .remaining,
    ).toBe(1_199);
  });

  it("shares constant hub timers across multiple streams and ejects stalled consumers at backpressure ceiling", async () => {
    vi.useFakeTimers();
    const res1 = await GET(new Request("http://localhost/api/schedule-events"));
    const res2 = await GET(new Request("http://localhost/api/schedule-events"));
    expect(res1.status).toBe(200);
    expect(res2.status).toBe(200);
    expect(getActiveSseStreamCount()).toBe(2);
    // Shared heartbeat + shared auth-recheck timers stay O(1) (2 total, not 2*N).
    expect(vi.getTimerCount()).toBe(2);

    // Neither consumer reads from its body; advancing past SSE_MAX_QUEUED_FRAMES heartbeats
    // hits the highWaterMark backpressure guard and cleanly ejects both stalled streams.
    for (let i = 0; i <= SSE_MAX_QUEUED_FRAMES; i++) {
      await vi.advanceTimersByTimeAsync(50_000);
    }
    expect(getActiveSseStreamCount()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });
});
