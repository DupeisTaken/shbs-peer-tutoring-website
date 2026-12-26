import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  SIGNIN_IDENTIFIER_MAX_ENTRIES,
  peekRateLimit,
  rateLimit,
  rateLimitEntryCountForTest,
  resetRateLimitsForTest,
  resolveRateLimitNamespace,
} from "./rate-limit";

describe("rateLimit", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    resetRateLimitsForTest();
  });
  afterEach(() => {
    vi.useRealTimers();
    resetRateLimitsForTest();
  });

  it("allows up to max hits, then blocks", () => {
    const opts = { max: 3, windowMs: 1000 };
    expect(rateLimit("a", opts).ok).toBe(true);
    expect(rateLimit("a", opts).ok).toBe(true);
    expect(rateLimit("a", opts).ok).toBe(true);
    const blocked = rateLimit("a", opts);
    expect(blocked.ok).toBe(false);
    expect(blocked.remaining).toBe(0);
    expect(blocked.retryAfterMs).toBeGreaterThan(0);
  });

  it("recovers once the window passes", () => {
    const opts = { max: 2, windowMs: 1000 };
    rateLimit("b", opts);
    rateLimit("b", opts);
    expect(rateLimit("b", opts).ok).toBe(false);
    vi.setSystemTime(1001);
    expect(rateLimit("b", opts).ok).toBe(true);
  });

  it("does not count blocked hits (they can't push the window forward)", () => {
    const opts = { max: 1, windowMs: 1000 };
    expect(rateLimit("c", opts).ok).toBe(true); // counted at t=0
    vi.setSystemTime(500);
    expect(rateLimit("c", opts).ok).toBe(false); // blocked, not counted
    vi.setSystemTime(1001); // the t=0 hit has aged out
    expect(rateLimit("c", opts).ok).toBe(true);
  });

  it("tracks keys independently", () => {
    const opts = { max: 1, windowMs: 1000 };
    expect(rateLimit("k1", opts).ok).toBe(true);
    expect(rateLimit("k2", opts).ok).toBe(true);
    expect(rateLimit("k1", opts).ok).toBe(false);
  });

  it("isolates authenticated buckets from unauthenticated capacity floods", () => {
    for (let i = 0; i < 10_000; i++) {
      expect(rateLimit(`signin:ip:192.0.2.${i}`, { max: 5, windowMs: 60_000 }).ok).toBe(true);
    }
    // Sign-in namespace is full for rotating IPs...
    expect(rateLimit("signin:ip:overflow", { max: 5, windowMs: 60_000 }).ok).toBe(false);
    // ...but authenticated security buckets remain completely unaffected.
    expect(rateLimit("password-confirmation:user-1", { max: 10, windowMs: 60_000 }).ok).toBe(true);
    expect(rateLimit("account-emails:user-1", { max: 15, windowMs: 60_000 }).ok).toBe(true);
    expect(rateLimit("email-change:password:user-1", { max: 5, windowMs: 60_000 }).ok).toBe(true);
  });

  it("sweeps expired entries eagerly at capacity instead of imposing a 1-hour global lockout", () => {
    for (let i = 0; i < 10_000; i++) {
      rateLimit(`signin:ip:burst-${i}`, { max: 5, windowMs: 10_000 });
    }
    expect(rateLimit("signin:ip:still-full", { max: 5, windowMs: 10_000 }).ok).toBe(false);
    // Once the 10s window passes, expired keys are eagerly reclaimed immediately (not after 1 hour).
    vi.setSystemTime(10_001);
    expect(rateLimit("signin:ip:recovered", { max: 5, windowMs: 10_000 }).ok).toBe(true);
  });

  it("routes session-calendar and recovery prefixes to their isolated namespaces", () => {
    expect(resolveRateLimitNamespace("session-calendar:global")).toBe(
      "session-calendar",
    );
    expect(resolveRateLimitNamespace("session-calendar:ip:192.0.2.1")).toBe(
      "session-calendar",
    );
    expect(resolveRateLimitNamespace("session-calendar:token:abc")).toBe(
      "session-calendar",
    );
    expect(resolveRateLimitNamespace("unsubscribe:global")).toBe(
      "public-endpoints",
    );
    expect(resolveRateLimitNamespace("pwreset:user:u-1")).toBe("recovery");
    expect(resolveRateLimitNamespace("auth-route:post:ip:192.0.2.1")).toBe(
      "auth-boundary",
    );
    expect(resolveRateLimitNamespace("signin-invitation:id:inv-1")).toBe(
      "invitation-auth",
    );
    expect(resolveRateLimitNamespace("register-action:signin:ip:192.0.2.1")).toBe(
      "invitation-auth",
    );
    expect(resolveRateLimitNamespace("live-poll:sse:ip:192.0.2.1")).toBe(
      "live-poll",
    );
    expect(resolveRateLimitNamespace("i18n-bundle:ip:192.0.2.1")).toBe("i18n");
    expect(resolveRateLimitNamespace("locale-action:ip:192.0.2.1")).toBe(
      "i18n",
    );
    expect(resolveRateLimitNamespace("home-images:user:u-1")).toBe(
      "authenticated",
    );
    expect(resolveRateLimitNamespace("departure:request:u-1")).toBe(
      "authenticated",
    );
    expect(resolveRateLimitNamespace("survey:actions:u-1")).toBe(
      "authenticated",
    );
    expect(resolveRateLimitNamespace("session-notice-retry:u-1")).toBe(
      "authenticated",
    );
    expect(resolveRateLimitNamespace("trpc-auth:user:u-1")).toBe(
      "authenticated",
    );
    expect(resolveRateLimitNamespace("signin:user:u-1")).toBe("signin-account");
    expect(resolveRateLimitNamespace("signin-2fa:user:u-1")).toBe(
      "signin-account",
    );
    expect(resolveRateLimitNamespace("signin-2fa-resend:user:u-1")).toBe(
      "signin-account",
    );
    expect(resolveRateLimitNamespace("signin:id:alice@example.test")).toBe(
      "signin-identifier",
    );
    expect(resolveRateLimitNamespace("signin:ip:192.0.2.1")).toBe(
      "signin-network",
    );
    expect(resolveRateLimitNamespace("signin:lookup:ip:192.0.2.1")).toBe(
      "signin-network",
    );
    expect(resolveRateLimitNamespace("signin-2fa:ip:192.0.2.1")).toBe(
      "signin-network",
    );
    expect(resolveRateLimitNamespace("signin-2fa-resend:ip:192.0.2.1")).toBe(
      "signin-network",
    );
    expect(resolveRateLimitNamespace("trpc-unauth:ip:192.0.2.1")).toBe(
      "public-endpoints",
    );
    expect(resolveRateLimitNamespace("internal-ops:ip:192.0.2.1")).toBe(
      "public-endpoints",
    );
    expect(resolveRateLimitNamespace("captcha-reject:ip:192.0.2.1")).toBe(
      "registration",
    );
  });

  it("isolates signin-account from signin-identifier floods and uses bounded LRU eviction for signin-identifier", () => {
    // Flood signin-identifier beyond capacity; LRU evicts oldest one-shot keys while keeping size bounded.
    for (let i = 0; i < SIGNIN_IDENTIFIER_MAX_ENTRIES + 50; i++) {
      expect(
        rateLimit(`signin:id:probe-${i}@example.test`, {
          max: 5,
          windowMs: 60_000,
        }).ok,
      ).toBe(true);
    }
    expect(rateLimitEntryCountForTest("signin-identifier")).toBe(
      SIGNIN_IDENTIFIER_MAX_ENTRIES,
    );
    // Real accounts in signin-account and IP buckets in signin-network stay completely unaffected.
    expect(
      rateLimit("signin:user:real-user-1", { max: 5, windowMs: 60_000 }).ok,
    ).toBe(true);
    expect(
      rateLimit("signin:ip:198.51.100.1", { max: 5, windowMs: 60_000 }).ok,
    ).toBe(true);
  });

  it("isolates live-poll, i18n, and auth-boundary floods from authenticated and signin namespaces", () => {
    for (let i = 0; i < 10_000; i++) {
      expect(
        rateLimit(`live-poll:fp:ip:192.0.2.${i}`, { max: 10, windowMs: 60_000 })
          .ok,
      ).toBe(true);
    }
    expect(
      rateLimit("live-poll:fp:ip:overflow", { max: 10, windowMs: 60_000 }).ok,
    ).toBe(false);
    expect(
      rateLimit("i18n-bundle:ip:192.0.2.1", { max: 10, windowMs: 60_000 }).ok,
    ).toBe(true);
    expect(
      rateLimit("auth-route:post:ip:192.0.2.1", { max: 10, windowMs: 60_000 })
        .ok,
    ).toBe(true);
    expect(
      rateLimit("signin:id:member@example.test", { max: 10, windowMs: 60_000 })
        .ok,
    ).toBe(true);
    expect(
      rateLimit("password-confirmation:u-1", { max: 10, windowMs: 60_000 }).ok,
    ).toBe(true);
  });

  it("isolates invitation-auth capacity floods from auth-boundary (/api/auth/*) traffic", () => {
    for (let i = 0; i < 10_000; i++) {
      expect(
        rateLimit(`register-action:remember:ip:192.0.2.${i}`, {
          max: 10,
          windowMs: 15 * 60_000,
        }).ok,
      ).toBe(true);
    }
    expect(
      rateLimit("signin-invitation:ip:overflow", {
        max: 10,
        windowMs: 15 * 60_000,
      }).ok,
    ).toBe(false);
    // `/api/auth/[...nextauth]` sign-in/csrf/sign-out buckets remain completely unaffected.
    expect(
      rateLimit("auth-route:get:ip:198.51.100.1", { max: 10, windowMs: 60_000 })
        .ok,
    ).toBe(true);
    expect(
      rateLimit("auth-route:post:ip:198.51.100.1", {
        max: 10,
        windowMs: 60_000,
      }).ok,
    ).toBe(true);
  });

  it("isolates session-calendar capacity floods from other public-endpoints", () => {
    for (let i = 0; i < 10_000; i++) {
      expect(
        rateLimit(`session-calendar:token:probe-${i}`, {
          max: 30,
          windowMs: 60_000,
        }).ok,
      ).toBe(true);
    }
    expect(
      rateLimit("session-calendar:token:overflow", {
        max: 30,
        windowMs: 60_000,
      }).ok,
    ).toBe(false);
    // Other public endpoints stay completely unaffected.
    for (const key of [
      "public-qr:ip:192.0.2.1",
      "signin-qr:ip:192.0.2.1",
      "help-pdf:ip:192.0.2.1",
      "unsubscribe:ip:192.0.2.1",
      "request-appeal:ip:192.0.2.1",
      "school-hours-recipient:ip:192.0.2.1",
    ]) {
      expect(rateLimit(key, { max: 10, windowMs: 60_000 }).ok).toBe(true);
    }
  });

  it("peekRateLimit checks throttled keys without allocating or counting hits", () => {
    const opts = { max: 2, windowMs: 1_000 };
    expect(peekRateLimit("session-calendar:token:absent", opts)).toEqual({
      ok: true,
      remaining: 2,
      retryAfterMs: 0,
    });
    expect(rateLimitEntryCountForTest("session-calendar")).toBe(0);

    expect(rateLimit("session-calendar:token:hot", opts).ok).toBe(true);
    expect(peekRateLimit("session-calendar:token:hot", opts)).toEqual({
      ok: true,
      remaining: 1,
      retryAfterMs: 0,
    });
    expect(rateLimit("session-calendar:token:hot", opts).ok).toBe(true);

    const blocked = peekRateLimit("session-calendar:token:hot", opts);
    expect(blocked.ok).toBe(false);
    expect(blocked.remaining).toBe(0);
    expect(blocked.retryAfterMs).toBe(1_000);

    // Window expiry clears the throttled peek result.
    vi.setSystemTime(1_001);
    expect(peekRateLimit("session-calendar:token:hot", opts)).toEqual({
      ok: true,
      remaining: 2,
      retryAfterMs: 0,
    });
  });

  it("keeps globalThis.rateLimitStore delete/clear compatible with namespaced buckets", () => {
    const opts = { max: 1, windowMs: 60_000 };
    expect(rateLimit("password-confirmation:u-1", opts).ok).toBe(true);
    expect(rateLimit("password-confirmation:u-1", opts).ok).toBe(false);
    expect(rateLimit("dm:u-2", opts).ok).toBe(true);
    expect(rateLimit("dm:u-2", opts).ok).toBe(false);

    const legacy = (
      globalThis as {
        rateLimitStore?: {
          delete(key: string): boolean;
          clear(): void;
        };
      }
    ).rateLimitStore;
    expect(legacy?.delete("password-confirmation:u-1")).toBe(true);
    expect(rateLimit("password-confirmation:u-1", opts).ok).toBe(true);
    expect(rateLimit("dm:u-2", opts).ok).toBe(false);

    legacy?.clear();
    expect(rateLimit("dm:u-2", opts).ok).toBe(true);
  });
});
