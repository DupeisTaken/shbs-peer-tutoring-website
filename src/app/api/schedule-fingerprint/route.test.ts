import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TRPCError } from "@trpc/server";
import type * as ShutdownModule from "~/server/shutdown";
import {
  peekRateLimit,
  resetRateLimitsForTest,
} from "~/server/rate-limit";

const mocks = vi.hoisted(() => ({
  auth: vi.fn(),
  hasSessionCookie: vi.fn(),
  readRequestSessionToken: vi.fn(),
  readSchedulePollFingerprint: vi.fn(),
}));

vi.mock("~/server/auth", () => ({ auth: mocks.auth }));
vi.mock("~/server/auth/request-token", () => ({
  hasSessionCookie: mocks.hasSessionCookie,
  readRequestSessionToken: mocks.readRequestSessionToken,
}));
vi.mock("~/server/db", () => ({ db: { synthetic: true } }));
vi.mock("~/server/shutdown", async (importOriginal) => {
  const actual = await importOriginal<typeof ShutdownModule>();
  return {
    ...actual,
    withInFlightRequest: <T,>(fn: () => Promise<T>) => fn(),
  };
});
vi.mock("~/server/session-planning/poll-fingerprint", () => ({
  readSchedulePollFingerprint: mocks.readSchedulePollFingerprint,
}));

import { GET } from "./route";

describe("GET /api/schedule-fingerprint", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetRateLimitsForTest();
    mocks.hasSessionCookie.mockReturnValue(false);
    mocks.readRequestSessionToken.mockResolvedValue(null);
    mocks.auth.mockResolvedValue({
      user: { id: "user-1" },
      tutorId: "tutor-1",
      historyAccessRevision: 2,
    });
    mocks.readSchedulePollFingerprint.mockResolvedValue({
      agenda: "aaaa1111bbbb",
      calendar: "cccc2222dddd",
      interviews: "eeee3333ffff",
      meetings: "000044449999",
    });
  });

  it("returns compact JSON with ETag and 304 Not Modified (0-byte body) when If-None-Match matches", async () => {
    const first = await GET(
      new Request(
        "http://localhost/api/schedule-fingerprint?role=tutor&r=1&i=1&m=1",
      ),
    );
    expect(first.status).toBe(200);
    expect(first.headers.get("cache-control")).toBe("private, no-store");
    const etag = first.headers.get("etag");
    expect(etag).toBe(
      '"aaaa1111bbbb.cccc2222dddd.eeee3333ffff.000044449999"',
    );
    expect(await first.json()).toEqual({
      a: "aaaa1111bbbb",
      c: "cccc2222dddd",
      i: "eeee3333ffff",
      m: "000044449999",
    });

    const second = await GET(
      new Request(
        "http://localhost/api/schedule-fingerprint?role=tutor&r=1&i=1&m=1",
        { headers: { "if-none-match": `W/${etag}` } },
      ),
    );
    expect(second.status).toBe(304);
    expect(second.headers.get("cache-control")).toBe("private, no-store");
    expect(second.headers.get("etag")).toBe(etag);
    expect(await second.text()).toBe("");
  });

  it("returns 401 when unauthenticated or when historyAccessRevision is stale, and 403 when forbidden", async () => {
    mocks.auth.mockResolvedValueOnce(null);
    const unauth = await GET(
      new Request("http://localhost/api/schedule-fingerprint?role=tutor"),
    );
    expect(unauth.status).toBe(401);

    mocks.readSchedulePollFingerprint.mockRejectedValueOnce(
      new TRPCError({ code: "UNAUTHORIZED" }),
    );
    const stale = await GET(
      new Request("http://localhost/api/schedule-fingerprint?role=tutor"),
    );
    expect(stale.status).toBe(401);

    mocks.readSchedulePollFingerprint.mockRejectedValueOnce(
      new TRPCError({ code: "FORBIDDEN" }),
    );
    const forbidden = await GET(
      new Request("http://localhost/api/schedule-fingerprint?role=tutee"),
    );
    expect(forbidden.status).toBe(403);
  });

  it("decodes session cookie JWT directly without calling auth() and enforces sessionVersion and authTime in the single CTE", async () => {
    mocks.hasSessionCookie.mockReturnValue(true);
    mocks.readRequestSessionToken.mockResolvedValueOnce({
      sub: "user-jwt-1",
      tutorId: "tutor-jwt-1",
      historyAccessRevision: 4,
      sessionVersion: 7,
      authTime: 1_700_000_000_000,
    });
    const ok = await GET(
      new Request("http://localhost/api/schedule-fingerprint?role=tutor", {
        headers: { cookie: "authjs.session-token=fake-jwt" },
      }),
    );
    expect(ok.status).toBe(200);
    expect(mocks.auth).not.toHaveBeenCalled();
    expect(mocks.readSchedulePollFingerprint).toHaveBeenCalledWith(
      { synthetic: true },
      {
        id: "user-jwt-1",
        tutorId: "tutor-jwt-1",
        historyAccessRevision: 4,
        sessionVersion: 7,
        authTime: 1_700_000_000_000,
        requireAuthTime: true,
      },
      expect.objectContaining({ role: "tutor" }),
    );

    // Pre-migration or tampered token without safe-integer sessionVersion fails closed with 401.
    mocks.readRequestSessionToken.mockResolvedValueOnce({
      sub: "user-jwt-1",
      historyAccessRevision: 4,
    });
    const invalid = await GET(
      new Request("http://localhost/api/schedule-fingerprint?role=tutor", {
        headers: { cookie: "authjs.session-token=stale-jwt" },
      }),
    );
    expect(invalid.status).toBe(401);
    expect(mocks.auth).not.toHaveBeenCalled();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    resetRateLimitsForTest();
  });

  it("rate-limits per-user and per-IP schedule-fingerprint floods before executing the DB CTE", async () => {
    vi.stubEnv("SIGNUP_TRUST_PROXY", "true");
    for (let i = 0; i < 60; i++) {
      const res = await GET(
        new Request("http://localhost/api/schedule-fingerprint?role=tutor", {
          headers: { "x-signup-client-ip": "192.0.2.80" },
        }),
      );
      expect(res.status).toBe(200);
    }
    mocks.readSchedulePollFingerprint.mockClear();
    const userThrottled = await GET(
      new Request("http://localhost/api/schedule-fingerprint?role=tutor", {
        headers: { "x-signup-client-ip": "192.0.2.80" },
      }),
    );
    expect(userThrottled.status).toBe(429);
    expect(userThrottled.headers.get("retry-after")).toBeTruthy();
    expect(mocks.readSchedulePollFingerprint).not.toHaveBeenCalled();
  });

  it("does not consume live-poll:fp:global on unauthenticated cookie-less traffic from multiple IPs", async () => {
    vi.stubEnv("SIGNUP_TRUST_PROXY", "true");
    mocks.auth.mockResolvedValue(null);

    // 2,500 unauthenticated requests across 5 IPs (> 2,400 global cap) must leave global untouched.
    for (let ip = 1; ip <= 5; ip++) {
      for (let j = 0; j < 500; j++) {
        const res = await GET(
          new Request("http://localhost/api/schedule-fingerprint?role=tutor", {
            headers: { "x-signup-client-ip": `198.51.100.${ip}` },
          }),
        );
        expect(res.status).toBe(401);
      }
    }
    expect(
      peekRateLimit("live-poll:fp:global", { max: 2_400, windowMs: 60_000 }),
    ).toEqual({ ok: true, remaining: 2_400, retryAfterMs: 0 });

    // Authenticated polling succeeds normally and charges global exactly once.
    mocks.auth.mockResolvedValueOnce({
      user: { id: "user-1" },
      tutorId: "tutor-1",
      historyAccessRevision: 2,
    });
    const ok = await GET(
      new Request("http://localhost/api/schedule-fingerprint?role=tutor", {
        headers: { "x-signup-client-ip": "203.0.113.51" },
      }),
    );
    expect(ok.status).toBe(200);
    expect(ok.headers.get("vary")).toBe("Cookie, Sec-Fetch-Site");
    expect(
      peekRateLimit("live-poll:fp:global", { max: 2_400, windowMs: 60_000 })
        .remaining,
    ).toBe(2_399);
  });

  it("rejects cross-site and same-site Sec-Fetch-Site ahead of rate limits and auth", async () => {
    for (const site of ["cross-site", "same-site"]) {
      const res = await GET(
        new Request("http://localhost/api/schedule-fingerprint?role=tutor", {
          headers: { "sec-fetch-site": site },
        }),
      );
      expect(res.status).toBe(403);
      expect(res.headers.get("cache-control")).toBe("private, no-store");
      expect(res.headers.get("vary")).toBe("Cookie, Sec-Fetch-Site");
    }
    expect(mocks.auth).not.toHaveBeenCalled();
    expect(mocks.readSchedulePollFingerprint).not.toHaveBeenCalled();
  });
});
