import { describe, expect, it } from "vitest";
import { encode } from "next-auth/jwt";
import { NextRequest } from "next/server";
import { recoverInvalidSession } from "./session-recovery";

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
});
