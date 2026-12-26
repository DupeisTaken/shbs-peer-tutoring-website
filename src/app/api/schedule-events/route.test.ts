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
    tutorId: "tutor-sse-1",
    tutorAccessRevoked: false,
    tutor: { status: "ACTIVE" },
    tuteeMember: false,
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
    expect(res.headers.get("cache-control")).toBe(
      "private, no-cache, no-store, no-transform",
    );
    expect(res.headers.get("vary")).toBe("Cookie, Sec-Fetch-Site");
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

    // Burst of schedule mutations (including internal staff/governance models) coalesces
    // into 1 opaque SSE change frame without leaking raw Prisma model names across roles.
    dispatchLocalNotify("shbs_schedule", "sessionPlanCohort");
    dispatchLocalNotify("shbs_schedule", "approvalRequest");
    dispatchLocalNotify("shbs_schedule", "interviewVote");
    dispatchLocalNotify("shbs_schedule", "schoolDeparture");
    await vi.advanceTimersByTimeAsync(200);
    const change = await reader.read();
    const decodedChange = decoder.decode(change.value);
    expect(decodedChange).toBe("event: change\ndata: schedule,interviews\n\n");
    expect(decodedChange).not.toContain("approvalRequest");
    expect(decodedChange).not.toContain("interviewVote");
    expect(decodedChange).not.toContain("schoolDeparture");
    expect(decodedChange).not.toContain("sessionPlanCohort");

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
    ["revoked tutor without tuteeMember", { tutorAccessRevoked: true, tuteeMember: false }, 403],
    ["archived tutor without tuteeMember", { tutor: { status: "ARCHIVED" }, tuteeMember: false }, 403],
    ["opted-out tutor without tuteeMember", { tutor: { status: "OPTED_OUT" }, tuteeMember: false }, 403],
    ["CREW-only account", { role: "CREW", tutorId: null, tutor: null, tuteeMember: false }, 403],
    ["TRANSLATOR-only account", { role: "STUDENT", tutorId: null, tutor: null, tuteeMember: false }, 403],
  ] as const)(
    "rejects %s on cookie connect with %i and private, no-store",
    async (_label, overrides, expectedStatus) => {
      mocks.hasSessionCookie.mockReturnValueOnce(true);
      mocks.readRequestSessionToken.mockResolvedValueOnce({
        sub: "user-sse-1",
        sessionVersion: 3,
        historyAccessRevision: 0,
        authTime: Date.now(),
      });
      mocks.findUniqueUser.mockResolvedValueOnce(eligibleUser(overrides));

      const res = await GET(new Request("http://localhost/api/schedule-events"));
      expect(res.status).toBe(expectedStatus);
      expect(res.headers.get("cache-control")).toBe("private, no-store");
      expect(getActiveSseStreamCount()).toBe(0);
    },
  );

  it("allows an active tuteeMember (without tutor link) and a returned schoolDeparture (reason: null) on connect", async () => {
    mocks.hasSessionCookie.mockReturnValueOnce(true);
    mocks.readRequestSessionToken.mockResolvedValueOnce({
      sub: "user-sse-1",
      sessionVersion: 3,
      historyAccessRevision: 0,
      authTime: Date.now(),
    });
    mocks.findUniqueUser.mockResolvedValueOnce(
      eligibleUser({ schoolDeparture: { reason: null } }),
    );
    const res = await GET(new Request("http://localhost/api/schedule-events"));
    expect(res.status).toBe(200);
    expect(getActiveSseStreamCount()).toBe(1);

    mocks.hasSessionCookie.mockReturnValueOnce(true);
    mocks.readRequestSessionToken.mockResolvedValueOnce({
      sub: "user-sse-tutee",
      sessionVersion: 3,
      historyAccessRevision: 0,
      authTime: Date.now(),
    });
    mocks.findUniqueUser.mockResolvedValueOnce(
      eligibleUser({
        role: "STUDENT",
        tutorId: null,
        tutor: null,
        tuteeMember: true,
      }),
    );
    const tuteeRes = await GET(
      new Request("http://localhost/api/schedule-events"),
    );
    expect(tuteeRes.status).toBe(200);
    expect(getActiveSseStreamCount()).toBe(2);
  });

  it("rejects expired-authTime cookie sessions on connect and revokes open streams once authTime expires", async () => {
    vi.useFakeTimers();
    const now = Date.UTC(2026, 11, 27, 0, 0, 0);
    vi.setSystemTime(now);

    mocks.hasSessionCookie.mockReturnValueOnce(true);
    mocks.readRequestSessionToken.mockResolvedValueOnce({
      sub: "user-sse-expired",
      sessionVersion: 3,
      historyAccessRevision: 0,
      authTime: now - 31 * 24 * 60 * 60_000,
    });
    mocks.findUniqueUser.mockResolvedValueOnce(eligibleUser());
    const expiredRes = await GET(
      new Request("http://localhost/api/schedule-events"),
    );
    expect(expiredRes.status).toBe(401);
    expect(getActiveSseStreamCount()).toBe(0);

    // Connect 10 minutes before the 7-day management absolute cap; 30-min recheck must revoke.
    mocks.hasSessionCookie.mockReturnValueOnce(true);
    mocks.readRequestSessionToken.mockResolvedValueOnce({
      sub: "user-sse-admin-expiring",
      sessionVersion: 3,
      historyAccessRevision: 0,
      authTime: now - (7 * 24 * 60 * 60_000 - 10 * 60_000),
    });
    const adminRow = eligibleUser({
      role: "ADMIN",
      tutorId: null,
      tuteeMember: false,
    });
    mocks.findUniqueUser
      .mockResolvedValueOnce(adminRow)
      .mockResolvedValueOnce(adminRow);
    const res = await GET(new Request("http://localhost/api/schedule-events"));
    expect(res.status).toBe(200);
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    await reader.read(); // ready

    await vi.advanceTimersByTimeAsync(30 * 60_000);
    let sawRevoked = false;
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      if (decoder.decode(next.value).includes("event: auth-revoked\ndata: 1\n\n")) {
        sawRevoked = true;
      }
    }
    expect(sawRevoked).toBe(true);
    expect(getActiveSseStreamCount()).toBe(0);
  });

  it.each([
    ["suspended mid-connection", { suspendedAt: new Date("2026-02-02T00:00:00Z") }],
    ["mustChangePassword set mid-connection", { mustChangePassword: true }],
    ["emailVerifiedAt cleared mid-connection", { emailVerifiedAt: null }],
    ["demoted to VIEWER mid-connection", { role: "VIEWER" }],
    ["departed mid-connection", { schoolDeparture: { reason: "TRANSFERRED" } }],
    ["tutorAccessRevoked mid-connection", { tutorAccessRevoked: true, tuteeMember: false }],
    ["tutor archived mid-connection", { tutor: { status: "ARCHIVED" }, tuteeMember: false }],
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
        authTime: Date.now(),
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

  it("rejects cross-site and same-site Sec-Fetch-Site ahead of rate limits and auth", async () => {
    for (const site of ["cross-site", "same-site"]) {
      const res = await GET(
        new Request("http://localhost/api/schedule-events", {
          headers: { "sec-fetch-site": site },
        }),
      );
      expect(res.status).toBe(403);
      expect(res.headers.get("cache-control")).toBe("private, no-store");
      expect(res.headers.get("vary")).toBe("Cookie, Sec-Fetch-Site");
    }
    expect(mocks.auth).not.toHaveBeenCalled();
    expect(mocks.findUniqueUser).not.toHaveBeenCalled();
  });

  it("filters staff-only model names from non-staff SSE streams while delivering them to staff streams", async () => {
    vi.useFakeTimers();
    const tutorRes = await GET(new Request("http://localhost/api/schedule-events"));
    expect(tutorRes.status).toBe(200);
    const tutorReader = tutorRes.body!.getReader();
    const decoder = new TextDecoder();
    await tutorReader.read(); // ready

    mocks.auth.mockResolvedValueOnce({
      user: { id: "user-staff-1" },
      sessionVersion: 3,
      historyAccessRevision: 0,
    });
    mocks.findUniqueUser.mockResolvedValueOnce(
      eligibleUser({ role: "ADMIN", tutorId: null, tuteeMember: false }),
    );
    const staffRes = await GET(new Request("http://localhost/api/schedule-events"));
    expect(staffRes.status).toBe(200);
    const staffReader = staffRes.body!.getReader();
    await staffReader.read(); // ready

    // Staff-only burst: staff receives the coarse staff bucket (no raw model names), non-staff receives nothing.
    dispatchLocalNotify("shbs_schedule", "approvalRequest");
    dispatchLocalNotify("shbs_schedule", "tutorApplication");
    dispatchLocalNotify("shbs_schedule", "schoolDeparture");
    await vi.advanceTimersByTimeAsync(200);
    const staffOnlyFrame = await staffReader.read();
    expect(decoder.decode(staffOnlyFrame.value)).toBe(
      "event: change\ndata: staff\n\n",
    );

    // Mixed burst: non-staff receives only the non-staff coarse bucket.
    dispatchLocalNotify("shbs_schedule", "approvalRequest");
    dispatchLocalNotify("shbs_schedule", "sessionPlanCohort");
    await vi.advanceTimersByTimeAsync(200);
    const tutorMixedFrame = await tutorReader.read();
    expect(decoder.decode(tutorMixedFrame.value)).toBe(
      "event: change\ndata: schedule\n\n",
    );
    const staffMixedFrame = await staffReader.read();
    expect(decoder.decode(staffMixedFrame.value)).toBe(
      "event: change\ndata: staff,schedule\n\n",
    );
  });

  it("rejects accounts without active scheduling entitlement (revoked tutor or non-tutee crew)", async () => {
    mocks.findUniqueUser.mockResolvedValueOnce(
      eligibleUser({
        role: "TUTOR",
        tutorId: "tutor-1",
        tutorAccessRevoked: true,
        tuteeMember: false,
      }),
    );
    expect(
      (await GET(new Request("http://localhost/api/schedule-events"))).status,
    ).toBe(403);

    mocks.findUniqueUser.mockResolvedValueOnce(
      eligibleUser({
        role: "CREW",
        tutorId: null,
        tuteeMember: false,
      }),
    );
    expect(
      (await GET(new Request("http://localhost/api/schedule-events"))).status,
    ).toBe(403);
  });

  it("propagates updated isStaff entitlement across all tabs sharing one deduplicated periodic recheck", async () => {
    vi.useFakeTimers();
    mocks.auth.mockResolvedValue({
      user: { id: "user-multitab-1" },
      sessionVersion: 3,
      historyAccessRevision: 0,
    });
    // Both tabs initially connect as ADMIN (isStaff: true).
    mocks.findUniqueUser
      .mockResolvedValueOnce(
        eligibleUser({ role: "ADMIN", tutorId: "tutor-1", tuteeMember: false }),
      )
      .mockResolvedValueOnce(
        eligibleUser({ role: "ADMIN", tutorId: "tutor-1", tuteeMember: false }),
      );

    const tab1Res = await GET(new Request("http://localhost/api/schedule-events"));
    const tab2Res = await GET(new Request("http://localhost/api/schedule-events"));
    expect(tab1Res.status).toBe(200);
    expect(tab2Res.status).toBe(200);
    expect(getActiveSseStreamCount()).toBe(2);

    const tab1Reader = tab1Res.body!.getReader();
    const tab2Reader = tab2Res.body!.getReader();
    const decoder = new TextDecoder();
    await tab1Reader.read(); // ready
    await tab2Reader.read(); // ready

    // Before role change: both tabs receive the staff coarse bucket.
    dispatchLocalNotify("shbs_schedule", "approvalRequest");
    await vi.advanceTimersByTimeAsync(200);
    expect(decoder.decode((await tab1Reader.read()).value)).toBe(
      "event: change\ndata: staff\n\n",
    );
    expect(decoder.decode((await tab2Reader.read()).value)).toBe(
      "event: change\ndata: staff\n\n",
    );

    // Demote to TUTOR (isStaff: false) and trigger the 30-minute shared recheck.
    mocks.findUniqueUser.mockClear();
    mocks.findUniqueUser.mockResolvedValueOnce(
      eligibleUser({ role: "TUTOR", tutorId: "tutor-1", tuteeMember: false }),
    );
    await vi.advanceTimersByTimeAsync(30 * 60_000);
    // Deduplicated: 1 DB query for both tabs.
    expect(mocks.findUniqueUser).toHaveBeenCalledTimes(1);

    // Drain any queued heartbeats emitted during the 30-minute advance.
    const drainUntilChange = async (
      reader: ReadableStreamDefaultReader<Uint8Array>,
    ): Promise<string> => {
      for (let i = 0; i < 64; i++) {
        const chunk = await reader.read();
        expect(chunk.done).toBe(false);
        const text = decoder.decode(chunk.value);
        if (text.startsWith("event: change\n")) return text;
      }
      throw new Error("Expected change frame");
    };

    // Mixed burst: BOTH Tab 1 and Tab 2 must now strip the staff bucket.
    dispatchLocalNotify("shbs_schedule", "approvalRequest");
    dispatchLocalNotify("shbs_schedule", "sessionPlanCohort");
    await vi.advanceTimersByTimeAsync(200);
    expect(await drainUntilChange(tab1Reader)).toBe(
      "event: change\ndata: schedule\n\n",
    );
    expect(await drainUntilChange(tab2Reader)).toBe(
      "event: change\ndata: schedule\n\n",
    );

    // Promote back to ADMIN on the next 30-minute recheck: BOTH tabs receive the staff bucket again.
    mocks.findUniqueUser.mockClear();
    mocks.findUniqueUser.mockResolvedValueOnce(
      eligibleUser({ role: "ADMIN", tutorId: "tutor-1", tuteeMember: false }),
    );
    await vi.advanceTimersByTimeAsync(30 * 60_000);
    expect(mocks.findUniqueUser).toHaveBeenCalledTimes(1);

    dispatchLocalNotify("shbs_schedule", "approvalRequest");
    await vi.advanceTimersByTimeAsync(200);
    expect(await drainUntilChange(tab1Reader)).toBe(
      "event: change\ndata: staff\n\n",
    );
    expect(await drainUntilChange(tab2Reader)).toBe(
      "event: change\ndata: staff\n\n",
    );
  });
});
