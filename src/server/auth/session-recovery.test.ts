import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { encode } from "next-auth/jwt";
import { NextRequest } from "next/server";
import {
  MAX_RECOVERY_IN_FLIGHT,
  STALE_VERSION_CACHE_TTL_MS,
  recoverInvalidSession,
  resetSessionRecoveryForTest,
} from "./session-recovery";

const secret = "isolated-session-recovery-test-secret-2026";
const cookieName = "authjs.session-token";
const request = (cookie: string, path = "/messages") =>
  new NextRequest(`http://localhost:3109${path}`, { headers: { cookie } });
const token = (key = secret, salt = cookieName, maxAge = 3600) =>
  encode({
    secret: key,
    salt,
    maxAge,
    token: { sub: "test-user", role: "HEAD", tutorId: null },
  });

describe("session recovery at the HTTP boundary", () => {
  beforeEach(() => {
    resetSessionRecoveryForTest();
  });
  afterEach(() => {
    vi.useRealTimers();
    resetSessionRecoveryForTest();
  });
  it("expires a correctly signed but revoked session, including every chunk", async () => {
    const value = await token();
    const response = await recoverInvalidSession(
      request(
        `${cookieName}.0=${value.slice(0, 90)}; ${cookieName}.1=${value.slice(90)}; theme=dark`,
      ),
      secret,
      async () => false,
    );
    expect(response?.headers.get("location")).toBe(
      "http://localhost:3109/signin?reason=session-expired&callbackUrl=%2Fmessages",
    );
    expect(response?.cookies.get(`${cookieName}.0`)?.maxAge).toBe(0);
    expect(response?.cookies.get(`${cookieName}.1`)?.maxAge).toBe(0);
    expect(response?.cookies.get("theme")).toBeUndefined();
    // The next navigation has no rejected cookie and cannot loop back to itself.
    expect(
      await recoverInvalidSession(
        request("theme=dark", "/signin?reason=session-expired"),
        secret,
        async () => false,
      ),
    ).toBeNull();
  });

  it("clears stale cookies and passes through public routes and capability links without redirecting", async () => {
    for (const path of [
      "/",
      "/reset-password?token=secret-reset-token",
      "/unsubscribe?token=secret-unsub-token",
      "/request-appeal?token=secret-appeal-token",
      "/p/about",
      "/help/public",
      "/signin?reason=password-changed&callbackUrl=https://evil.example",
    ]) {
      const response = await recoverInvalidSession(
        request(`${cookieName}=${await token()}; theme=dark`, path),
        secret,
        async () => false,
      );
      expect(response?.headers.get("location")).toBeNull();
      expect(response?.headers.get("x-middleware-request-cookie")).toBe(
        "theme=dark",
      );
      expect(response?.cookies.get(cookieName)?.maxAge).toBe(0);
      expect(response?.cookies.get("theme")).toBeUndefined();
    }
  });

  it("strips token query parameters from callbackUrl when redirecting protected routes", async () => {
    const response = await recoverInvalidSession(
      request(
        `${cookieName}=${await token()}`,
        "/messages?token=secret-cap&tab=inbox",
      ),
      secret,
      async () => false,
    );
    expect(response?.headers.get("location")).toBe(
      "http://localhost:3109/signin?reason=session-expired&callbackUrl=%2Fmessages%3Ftab%3Dinbox",
    );
    expect(response?.headers.get("location")).not.toContain("secret-cap");
  });

  it("strips revoked API credentials before a handler sees them but retains current sessions", async () => {
    const apiRequest = request(
      `${cookieName}=${await token()}; theme=dark`,
      "/api/trpc/account.me",
    );
    expect(
      await recoverInvalidSession(apiRequest, secret, async () => true),
    ).toBeNull();
    const response = await recoverInvalidSession(
      apiRequest,
      secret,
      async () => false,
    );
    expect(response?.headers.get("location")).toBeNull();
    expect(response?.headers.get("x-middleware-request-cookie")).toBe(
      "theme=dark",
    );
    expect(response?.cookies.get(cookieName)?.maxAge).toBe(0);
  });

  it("leaves anonymous and valid sessions to the normal authorization checks", async () => {
    expect(
      await recoverInvalidSession(request("theme=dark"), undefined),
    ).toBeNull();
    expect(
      await recoverInvalidSession(
        request(`${cookieName}=${await token()}`),
        secret,
      ),
    ).toBeNull();
  });

  it.each(["/admin/approvals", "/student", "/messages"])(
    "clears a previous-secret cookie and offers local sign-in on protected route %s",
    async (path) => {
      const response = await recoverInvalidSession(
        request(`${cookieName}=${await token("old-secret")}; theme=dark`, path),
        secret,
      );
      expect(response?.headers.get("location")).toBe(
        `http://localhost:3109/signin?reason=session-expired&callbackUrl=${encodeURIComponent(path)}`,
      );
      expect(response?.cookies.get(cookieName)?.maxAge).toBe(0);
      expect(response?.cookies.get("theme")).toBeUndefined();
    },
  );

  it("expires malformed and expired cookies without accepting the payload", async () => {
    for (const value of ["invalid", await token(secret, cookieName, -60)]) {
      const response = await recoverInvalidSession(
        request(`${cookieName}=${value}`),
        secret,
      );
      expect(response?.cookies.get(cookieName)?.maxAge).toBe(0);
    }
  });

  it("supports valid chunks, secure-cookie salt and configured secret rotation", async () => {
    const name = `__Secure-${cookieName}`;
    const value = await token("previous-rotation-secret", name);
    const chunks = `${name}.1=${value.slice(90)}; ${name}.0=${value.slice(0, 90)}`;
    expect(
      await recoverInvalidSession(request(chunks), [
        secret,
        "previous-rotation-secret",
      ]),
    ).toBeNull();
    const response = await recoverInvalidSession(request(chunks), secret);
    expect(response?.cookies.get(`${name}.0`)).toMatchObject({
      maxAge: 0,
      secure: true,
      httpOnly: true,
    });
    expect(response?.cookies.get(`${name}.1`)?.maxAge).toBe(0);
  });

  it("removes only rejected cookies from API requests and lets handlers enforce authorization", async () => {
    const response = await recoverInvalidSession(
      request(
        `${cookieName}.0=bad; ${cookieName}.1=token; theme=dark; authjs.csrf-token=csrf`,
        "/api/auth/session",
      ),
      secret,
    );
    expect(response?.headers.get("location")).toBeNull();
    expect(response?.headers.get("x-middleware-request-cookie")).toBe(
      "theme=dark; authjs.csrf-token=csrf",
    );
    expect(response?.cookies.getAll()).toHaveLength(3);
    expect(response?.cookies.get("shbs-session-recovery")).toMatchObject({
      value: "1",
      maxAge: 60,
      httpOnly: true,
    });
  });

  it("does not treat missing secret configuration as an expired user session", async () => {
    await expect(
      recoverInvalidSession(request(`${cookieName}=invalid`), undefined),
    ).rejects.toThrow("stable AUTH_SECRET");
    await expect(
      recoverInvalidSession(request(`${cookieName}=invalid`), []),
    ).rejects.toThrow("stable AUTH_SECRET");
  });

  it("sets and clears shbs-session-recovery with Secure when behind HTTPS reverse proxy (X-Forwarded-Proto: https)", async () => {
    const proxiedProtected = new NextRequest("http://app:3000/messages", {
      headers: {
        cookie: `${cookieName}=invalid`,
        "x-forwarded-proto": "https",
      },
    });
    const setRes = await recoverInvalidSession(proxiedProtected, secret);
    expect(setRes?.cookies.get("shbs-session-recovery")).toMatchObject({
      value: "1",
      maxAge: 60,
      httpOnly: true,
      sameSite: "lax",
      secure: true,
    });

    const proxiedSignIn = new NextRequest("http://app:3000/signin", {
      headers: {
        cookie: `${cookieName}=invalid; shbs-session-recovery=1`,
        "x-forwarded-proto": "https, http",
      },
    });
    const clearRes = await recoverInvalidSession(proxiedSignIn, secret);
    expect(clearRes?.cookies.get("shbs-session-recovery")).toMatchObject({
      value: "",
      maxAge: 0,
      httpOnly: true,
      sameSite: "lax",
      secure: true,
    });

    // Direct HTTPS without X-Forwarded-Proto also sets Secure.
    const directHttps = new NextRequest("https://tutoring.example.edu/messages", {
      headers: { cookie: `${cookieName}=invalid` },
    });
    const directRes = await recoverInvalidSession(directHttps, secret);
    expect(directRes?.cookies.get("shbs-session-recovery")).toMatchObject({
      value: "1",
      secure: true,
    });

    // Plain HTTP without forwarded HTTPS still omits Secure for local loopback development.
    const plainProtected = new NextRequest("http://localhost:3000/messages", {
      headers: { cookie: `${cookieName}=invalid` },
    });
    const plainRes = await recoverInvalidSession(plainProtected, secret);
    expect(plainRes?.cookies.get("shbs-session-recovery")).toMatchObject({
      value: "1",
      secure: false,
    });
  });

  it("clears invalid __Host- session cookies with Secure and Vary: Cookie", async () => {
    const hostCookie = `__Host-${cookieName}`;
    const res = await recoverInvalidSession(
      request(`${hostCookie}=malformed-host-cookie`, "/messages"),
      secret,
    );
    expect(res?.cookies.get(hostCookie)).toMatchObject({
      maxAge: 0,
      secure: true,
      httpOnly: true,
      sameSite: "lax",
    });
    expect(res?.headers.get("cache-control")).toBe("private, no-store");
    expect(res?.headers.get("vary")).toBe("Cookie");
  });

  it("caches only confirmed stale_version generations and never caches generic false or DB exceptions", async () => {
    vi.useFakeTimers();
    const staleJwt = await encode({
      secret,
      salt: cookieName,
      maxAge: 3600,
      token: { sub: "user-stale", role: "TUTOR", tutorId: null, sessionVersion: 1 },
    });
    const isCurrent = vi
      .fn()
      .mockResolvedValue({ current: false as const, reason: "stale_version" as const });

    const first = await recoverInvalidSession(
      request(`${cookieName}=${staleJwt}`, "/messages"),
      secret,
      isCurrent,
    );
    expect(first?.status).toBe(307);
    expect(isCurrent).toHaveBeenCalledTimes(1);

    // Second hit within TTL uses negative stale-version cache without calling DB.
    const second = await recoverInvalidSession(
      request(`${cookieName}=${staleJwt}`, "/messages"),
      secret,
      isCurrent,
    );
    expect(second?.status).toBe(307);
    expect(isCurrent).toHaveBeenCalledTimes(1);

    // After TTL expires, re-checks DB.
    await vi.advanceTimersByTimeAsync(STALE_VERSION_CACHE_TTL_MS + 1);
    const third = await recoverInvalidSession(
      request(`${cookieName}=${staleJwt}`, "/messages"),
      secret,
      isCurrent,
    );
    expect(third?.status).toBe(307);
    expect(isCurrent).toHaveBeenCalledTimes(2);

    // Generic boolean `false` and DB errors are never cached.
    const boolCheck = vi.fn().mockResolvedValue(false);
    const otherJwt = await encode({
      secret,
      salt: cookieName,
      maxAge: 3600,
      token: { sub: "user-bool", role: "TUTOR", tutorId: null, sessionVersion: 2 },
    });
    await recoverInvalidSession(request(`${cookieName}=${otherJwt}`), secret, boolCheck);
    await recoverInvalidSession(request(`${cookieName}=${otherJwt}`), secret, boolCheck);
    expect(boolCheck).toHaveBeenCalledTimes(2);

    const errCheck = vi
      .fn()
      .mockRejectedValueOnce(new Error("transient db error"))
      .mockResolvedValueOnce({ current: true as const });
    const errJwt = await encode({
      secret,
      salt: cookieName,
      maxAge: 3600,
      token: { sub: "user-err", role: "TUTOR", tutorId: null, sessionVersion: 3 },
    });
    await expect(
      recoverInvalidSession(request(`${cookieName}=${errJwt}`), secret, errCheck),
    ).rejects.toThrow("transient db error");
    expect(
      await recoverInvalidSession(request(`${cookieName}=${errJwt}`), secret, errCheck),
    ).toBeNull();
    expect(errCheck).toHaveBeenCalledTimes(2);
  });

  it("returns bounded 503 with Retry-After when concurrent recovery saturates", async () => {
    const validJwt = await encode({
      secret,
      salt: cookieName,
      maxAge: 3600,
      token: { sub: "user-sat", role: "TUTOR", tutorId: null, sessionVersion: 1 },
    });
    const releases: Array<() => void> = [];
    const hold = () =>
      new Promise<{ current: true }>((resolve) => {
        releases.push(() => resolve({ current: true }));
      });
    const pending = Array.from({ length: MAX_RECOVERY_IN_FLIGHT }, () =>
      recoverInvalidSession(request(`${cookieName}=${validJwt}`, "/messages"), secret, hold),
    );
    try {
      await vi.waitFor(() => expect(releases).toHaveLength(MAX_RECOVERY_IN_FLIGHT));
      const overflow = await recoverInvalidSession(
        request(`${cookieName}=${validJwt}`, "/messages"),
        secret,
        hold,
      );
      expect(overflow?.status).toBe(503);
      expect(overflow?.headers.get("retry-after")).toBe("5");
      expect(overflow?.headers.get("cache-control")).toBe("private, no-store");
      expect(overflow?.headers.get("vary")).toBe("Cookie");
    } finally {
      for (const release of releases) release();
      await Promise.all(pending);
    }
  });
});
