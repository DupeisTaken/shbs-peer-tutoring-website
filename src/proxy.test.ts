import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { decode, encode } from "next-auth/jwt";
import { Auth } from "@auth/core";
import { NextRequest, type NextFetchEvent } from "next/server";
import type * as ShutdownModule from "~/server/shutdown";
import {
  closeShutdownAdmission,
  getInFlightRequestCount,
  resetShutdownStateForTest,
} from "~/server/shutdown";
const account = vi.hoisted(() => ({ findUnique: vi.fn() }));
const shutdownSpy = vi.hoisted(() => ({ withInFlightRequest: vi.fn() }));
vi.mock("~/server/db", () => ({ db: { user: { findUnique: account.findUnique } } }));
vi.mock("~/server/shutdown", async (importOriginal) => {
  const actual = await importOriginal<typeof ShutdownModule>();
  shutdownSpy.withInFlightRequest.mockImplementation((fn: () => unknown) =>
    actual.withInFlightRequest(fn),
  );
  return {
    ...actual,
    withInFlightRequest: shutdownSpy.withInFlightRequest,
  };
});
beforeEach(() => {
  resetShutdownStateForTest();
  resetSessionRecoveryForTest();
  account.findUnique
    .mockReset()
    .mockResolvedValue({ sessionVersion: 0, role: "HEAD" });
  shutdownSpy.withInFlightRequest.mockClear();
});
afterEach(() => {
  resetShutdownStateForTest();
  resetSessionRecoveryForTest();
});
import proxy from "./proxy";
import { authConfig } from "./server/auth/config";
import {
  resetSessionRecoveryForTest,
  withoutSessionRefreshCookies,
} from "./server/auth/session-recovery";
import {
  STATIC_FALLBACK_ROUTES,
  expectedReferrerPolicyForRoute,
  routes as securityHeaderProbeRoutes,
} from "../scripts/security-headers-probe.mjs";

// Model the forwarded HTTP origin that Next supplies in a live request. Auth.js
// derives cookie security from these headers, not this test constructor's URL.
function pageRequest(url: string, init?: ConstructorParameters<typeof NextRequest>[1]) {
  const headers = new Headers(init?.headers);
  headers.set("host", new URL(url).host);
  headers.set("x-forwarded-proto", new URL(url).protocol.slice(0, -1));
  return new NextRequest(url, { ...init, headers });
}

const event = { waitUntil: () => undefined } as unknown as NextFetchEvent;
it("leaves school report handlers and exact licensed assets public independently of site cookies", async () => {
  for (const path of [
    "/reports/service-hours/sample-token",
    "/reports/service-hours/v2.recipient-receipt.1.signature",
    "/reports/service-hours/sample-token/csv",
    "/report-assets/geist-sans.woff2",
    "/report-assets/OFL.txt",
  ]) {
    const response = await proxy(
      pageRequest(`http://localhost:3109${path}`, {
        headers: { cookie: "authjs.session-token=invalid-stale-session" },
      }),
      event,
    );
    expect(response?.headers.get("location")).toBeNull();
    expect(response?.headers.getSetCookie()).toEqual([]);
  }
  expect(account.findUnique).not.toHaveBeenCalled();
  for (const path of [
    "/reports/service-hours",
    "/reports/service-hours/sample-token/admin",
    "/reports/service-hours/sample-token/csv/private",
    "/reports/service-hours-admin/sample-token",
    "/report-assets",
    "/report-assets/private.woff2",
    "/report-assets/geist-sans.woff2/admin",
    "/report-assets/OFL.txt/private",
  ]) {
    const response = await proxy(
      pageRequest(`http://localhost:3109${path}`),
      event,
    );
    expect(response?.status).toBe(307);
    expect(new URL(response.headers.get("location")!).pathname).toBe(
      "/signin",
    );
  }
});
// Exact public entries must never grant anonymous access to adjacent private paths.
it("keeps canonical signup pages and aliases public while protecting their neighbors", async () => {
  const publicPaths = [
    "/register", "/register-account", "/tutee", "/tutee/account",
    "/tutee-signup", "/tutee-signup/account", "/tutor", "/tutor-signup",
    "/viewer", "/viewer-signup", "/crew", "/crew-signup", "/signup", "/signup/account",
  ];
  for (const path of publicPaths) {
    const response = await proxy(pageRequest(`http://localhost:3109${path}?code=AB3D7`), event);
    expect(response?.headers.get("location"), path).toBeNull();
    for (const suffix of ["/admin", "-private"]) {
      const neighbor = await proxy(pageRequest(`http://localhost:3109${path}${suffix}`), event);
      expect(neighbor?.status, path + suffix).toBe(307);
      expect(new URL(neighbor.headers.get("location")!).pathname).toBe("/signin");
    }
  }
});
it("consumes the API-first recovery notice on the next sign-in response", async () => {
  const response = await proxy(
    pageRequest("http://localhost:3109/signin", {
      headers: { cookie: "shbs-session-recovery=1" },
    }),
    event,
  );
  expect(response?.headers.getSetCookie()).toEqual(
    expect.arrayContaining([
      expect.stringMatching(/shbs-session-recovery=;.*Max-Age=0/),
    ]),
  );
});

it("clears lingering __Host-shbs-pending-2fa and shbs-pending-2fa on GET /signin without stripping them on POST /signin", async () => {
  const getResponse = await proxy(
    pageRequest("https://school.example/signin", {
      method: "GET",
      headers: {
        cookie:
          "__Host-shbs-pending-2fa=host-token; shbs-pending-2fa=stale-token",
      },
    }),
    event,
  );
  const getCookies = getResponse?.headers.getSetCookie() ?? [];
  expect(getCookies).toEqual(
    expect.arrayContaining([
      expect.stringMatching(
        /^__Host-shbs-pending-2fa=;.*Max-Age=0.*Secure/i,
      ),
      expect.stringMatching(/^shbs-pending-2fa=;.*Max-Age=0.*Secure/i),
    ]),
  );

  const postResponse = await proxy(
    pageRequest("https://school.example/signin", {
      method: "POST",
      headers: {
        cookie:
          "__Host-shbs-pending-2fa=host-active; shbs-pending-2fa=active-token",
      },
    }),
    event,
  );
  expect(
    postResponse?.headers
      .getSetCookie()
      .some(
        (c) =>
          c.startsWith("__Host-shbs-pending-2fa=") ||
          c.startsWith("shbs-pending-2fa="),
      ),
  ).toBe(false);
});
it("keeps the unauthenticated redirect and public/API authorization boundaries", async () => {
  const privateResponse = await proxy(
    pageRequest("http://localhost:3109/messages"),
    event,
  );
  expect(privateResponse?.status).toBe(307);
  expect(new URL(privateResponse.headers.get("location")!).pathname).toBe(
    "/signin",
  );
  for (const path of ["/", "/about", "/privacy", "/signin", "/api/trpc/approval.list"]) {
    const response = await proxy(
      pageRequest(`http://localhost:3109${path}`),
      event,
    );
    expect(response?.headers.get("location")).toBeNull();
  }
});

it("does not make nested or similarly named privacy or about routes public", async () => {
  for (const path of ["/privacy/admin", "/privacy-settings", "/about/admin", "/about-settings"]) {
    const response = await proxy(pageRequest(`http://localhost:3109${path}`), event);
    expect(response?.status).toBe(307);
    expect(new URL(response.headers.get("location")!).pathname).toBe("/signin");
  }
});

it("delivers a delayed prefetch response after real Auth.js sign-out without resurrecting the login", async () => {
  const name = "authjs.session-token";
  const secret = process.env.AUTH_SECRET!;
  const token = await encode({
    secret,
    salt: name,
    token: {
      sub: "head",
      role: "HEAD",
      tutorId: null,
      sessionVersion: 0,
      authTime: Date.now(),
    },
  });
  const config = {
    ...authConfig,
    secret,
    trustHost: true,
    basePath: "/api/auth",
  };
  const lateResponse = await proxy(
    pageRequest("http://localhost:3109/admin/approvals", {
      headers: { cookie: `${name}=${token}`, "next-router-prefetch": "1" },
    }),
    event,
  );
  const csrfResponse = await Auth(
    new Request("http://localhost:3109/api/auth/csrf"),
    config,
  );
  const csrf = (await csrfResponse.json()) as { csrfToken: string };
  const csrfCookies = csrfResponse.headers
    .getSetCookie()
    .map((cookie) => cookie.split(";")[0])
    .join("; ");
  const signedOut = await Auth(
    new Request("http://localhost:3109/api/auth/signout", {
      method: "POST",
      headers: {
        cookie: `${name}=${token}; ${csrfCookies}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({ csrfToken: csrf.csrfToken }),
    }),
    config,
  );
  // Deliver cookie writes in the adverse order, like a browser receiving an old
  // prefetch after the sign-out response. No session value is logged.
  const jar = new Map([[name, token]]);
  const deliver = (response: Response) => {
    for (const cookie of response.headers.getSetCookie()) {
      const pair = cookie.split(";")[0]!;
      const key = pair.slice(0, pair.indexOf("="));
      const value = pair.slice(pair.indexOf("=") + 1);
      if (/max-age=0/i.test(cookie)) jar.delete(key);
      else jar.set(key, value);
    }
  };
  deliver(signedOut);
  expect(jar.has(name)).toBe(false);
  deliver(lateResponse);
  expect(jar.has(name)).toBe(false);
  const newAccount = await encode({
    secret,
    salt: name,
    token: { sub: "coordinator", role: "COORDINATOR", tutorId: null, sessionVersion: 0 },
  });
  jar.set(name, newAccount);
  deliver(lateResponse);
  expect(jar.get(name)).toBe(newAccount);
});

it("preserves document expiry/secret rotation and Auth.js deletion of a valid but rejected token", async () => {
  const name = "authjs.session-token";
  const oldSecret = "old-rotation-key";
  const secret = process.env.AUTH_SECRET!;
  const token = await encode({
    secret: oldSecret,
    salt: name,
    token: { sub: "head", role: "HEAD", tutorId: null, sessionVersion: 0 },
  });
  const request = new Request("http://localhost:3109/api/auth/session", {
    headers: { cookie: `${name}=${token}` },
  });
  const config = {
    ...authConfig,
    secret: [secret, oldSecret],
    trustHost: true,
    basePath: "/api/auth",
  };
  const rotated = await Auth(request, config);
  const documentRequest = pageRequest("http://localhost:3109/admin", {
    headers: { "sec-fetch-dest": "document" },
  });
  const kept = withoutSessionRefreshCookies(rotated, documentRequest)
    .headers.getSetCookie()
    .find((c) => c.startsWith(name))!;
  expect(kept).toContain("Expires=");
  const renewed = kept.split(";")[0]!.slice(name.length + 1);
  expect(await decode({ token: renewed, salt: name, secret })).toMatchObject({
    sub: "head",
  });
  const rejected = await Auth(request, {
    ...config,
    callbacks: { ...authConfig.callbacks, jwt: () => null },
  });
  expect(withoutSessionRefreshCookies(rejected).headers.getSetCookie()).toEqual(
    expect.arrayContaining([
      expect.stringMatching(/authjs\.session-token=;.*Max-Age=0/i),
    ]),
  );
});

it("never renews an old valid cookie from a late page/prefetch response after sign-out", async () => {
  const name = "authjs.session-token";
  const token = await encode({
    secret: process.env.AUTH_SECRET!,
    salt: name,
    token: {
      sub: "head",
      role: "HEAD",
      tutorId: null,
      sessionVersion: 0,
      authTime: Date.now(),
    },
  });
  for (const method of ["GET", "POST"]) {
    const response = await proxy(
      pageRequest("http://localhost:3109/admin/approvals", {
        method,
        headers: { cookie: `${name}=${token}` },
      }),
      event,
    );
    expect(response?.headers.get("location")).toBeNull();
    expect(
      response?.headers.getSetCookie().filter((c) => c.startsWith(name)),
    ).toEqual([]);
  }
});

it("clears expired-authTime cookies on document GET instead of renewing their rolling expiry", async () => {
  account.findUnique.mockResolvedValue({ sessionVersion: 0, role: "HEAD" });
  const name = "__Secure-authjs.session-token";
  const expiredAuthTime = Date.now() - 8 * 24 * 60 * 60_000;
  const token = await encode({
    secret: process.env.AUTH_SECRET!,
    salt: name,
    token: {
      sub: "head",
      role: "HEAD",
      tutorId: null,
      sessionVersion: 0,
      authTime: expiredAuthTime,
    },
  });
  const response = await proxy(
    pageRequest("https://school.example/admin", {
      headers: {
        cookie: `${name}=${token}`,
        "sec-fetch-dest": "document",
      },
    }),
    event,
  );
  expect(response?.status).toBe(307);
  expect(response?.headers.get("location")).toContain(
    "/signin?reason=session-expired",
  );
  const setCookies = response?.headers.getSetCookie() ?? [];
  expect(setCookies).toEqual(
    expect.arrayContaining([
      expect.stringMatching(/^__Secure-authjs\.session-token=;.*Max-Age=0/i),
      expect.stringMatching(/^shbs-session-recovery=1;/),
    ]),
  );
  // Must never renew an expired-authTime cookie with a new non-empty value.
  expect(
    setCookies.some(
      (c) =>
        c.startsWith(`${name}=`) &&
        !c.startsWith(`${name}=;`) &&
        !/Max-Age=0/i.test(c),
    ),
  ).toBe(false);
});

it("clears lingering __Host-shbs-pending-2fa on GET /signin even when a stale session cookie also triggers recovery", async () => {
  account.findUnique.mockResolvedValue({ sessionVersion: 1, role: "HEAD" });
  const name = "__Secure-authjs.session-token";
  const staleToken = await encode({
    secret: process.env.AUTH_SECRET!,
    salt: name,
    token: {
      sub: "head",
      role: "HEAD",
      tutorId: null,
      sessionVersion: 0,
      authTime: Date.now(),
    },
  });
  const response = await proxy(
    pageRequest("https://school.example/signin", {
      method: "GET",
      headers: {
        cookie: `${name}=${staleToken}; __Host-shbs-pending-2fa=lingering-token`,
      },
    }),
    event,
  );
  const setCookies = response?.headers.getSetCookie() ?? [];
  expect(setCookies).toEqual(
    expect.arrayContaining([
      expect.stringMatching(/^__Secure-authjs\.session-token=;.*Max-Age=0/i),
      expect.stringMatching(/^__Host-shbs-pending-2fa=;.*Max-Age=0.*Secure/i),
    ]),
  );
});

it("synchronously clears plain authjs.session-token in production HTTPS without DB lookup", async () => {
  vi.stubEnv("NODE_ENV", "production");
  vi.stubEnv("AUTH_URL", "https://school.example");
  try {
    account.findUnique.mockClear();
    const plainToken = await encode({
      secret: process.env.AUTH_SECRET!,
      salt: "authjs.session-token",
      token: {
        sub: "head",
        role: "HEAD",
        tutorId: null,
        sessionVersion: 0,
        authTime: Date.now(),
      },
    });
    const response = await proxy(
      pageRequest("https://school.example/admin", {
        headers: { cookie: `authjs.session-token=${plainToken}` },
      }),
      event,
    );
    expect(response?.status).toBe(307);
    expect(account.findUnique).not.toHaveBeenCalled();
    expect(response?.headers.getSetCookie() ?? []).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^authjs\.session-token=;.*Max-Age=0/i),
      ]),
    );
  } finally {
    vi.unstubAllEnvs();
  }
});

it.each([null, { sessionVersion: 1 }])("clears revoked or deleted-account cookies before public, private and API requests", async (current) => {
  account.findUnique.mockResolvedValue(current);
  const name = "authjs.session-token";
  const token = await encode({ secret: process.env.AUTH_SECRET!, salt: name, token: { sub: "head", role: "HEAD", tutorId: null, sessionVersion: 0 } });
  for (const path of ["/", "/admin/approvals", "/admin/approvals?request=synthetic", "/api/trpc/account.me"]) {
    const response = await proxy(pageRequest(`http://localhost:3109${path}`, { headers: { cookie: `${name}=${token}; theme=dark` } }), event);
    expect(response?.headers.getSetCookie()).toEqual(expect.arrayContaining([expect.stringMatching(/authjs\.session-token=;.*Max-Age=0/i)]));
    if (path.startsWith("/api/") || path === "/") {
      expect(response?.headers.get("x-middleware-request-cookie")).toBe("theme=dark");
      expect(response?.headers.get("location")).toBeNull();
    } else {
      // Recovery must revoke the cookie without losing the requested workflow.
      const location = new URL(response.headers.get("location")!);
      expect(location.origin + location.pathname).toBe("http://localhost:3109/signin");
      expect(location.searchParams.get("reason")).toBe("session-expired");
      expect(location.searchParams.get("callbackUrl")).toBe(path);
    }
  }
});

it("tracks DB-backed session validation in the shutdown in-flight request barrier across resolve and throw", async () => {
  expect(getInFlightRequestCount()).toBe(0);
  const name = "authjs.session-token";
  const token = await encode({
    secret: process.env.AUTH_SECRET!,
    salt: name,
    token: {
      sub: "head",
      role: "HEAD",
      tutorId: null,
      sessionVersion: 0,
      authTime: Date.now(),
    },
  });

  let resolveDb:
    | ((value: { sessionVersion: number; role: string } | null) => void)
    | undefined;
  let notifyOkStarted!: () => void;
  const okStarted = new Promise<void>((resolve) => {
    notifyOkStarted = resolve;
  });
  account.findUnique.mockImplementationOnce(() => {
    notifyOkStarted();
    return new Promise<{ sessionVersion: number; role: string } | null>(
      (resolve) => {
        resolveDb = resolve;
      },
    );
  });

  const pendingOk = proxy(
    pageRequest("http://localhost:3109/admin/approvals", {
      headers: { cookie: `${name}=${token}` },
    }),
    event,
  );
  try {
    await okStarted;
    expect(getInFlightRequestCount()).toBe(1);
    resolveDb?.({ sessionVersion: 0, role: "HEAD" });
    resolveDb = undefined;
    const okResponse = await pendingOk;
    expect(okResponse?.headers.get("location")).toBeNull();
    expect(getInFlightRequestCount()).toBe(0);
  } finally {
    resolveDb?.({ sessionVersion: 0, role: "HEAD" });
    await Promise.allSettled([pendingOk]);
  }

  let rejectDb: ((reason?: unknown) => void) | undefined;
  let notifyErrStarted!: () => void;
  const errStarted = new Promise<void>((resolve) => {
    notifyErrStarted = resolve;
  });
  account.findUnique.mockImplementationOnce(() => {
    notifyErrStarted();
    return new Promise((_resolve, reject) => {
      rejectDb = reject;
    });
  });

  const pendingErr = proxy(
    pageRequest("http://localhost:3109/admin/approvals", {
      headers: { cookie: `${name}=${token}` },
    }),
    event,
  );
  try {
    await errStarted;
    expect(getInFlightRequestCount()).toBe(1);
    rejectDb?.(new Error("db connection lost"));
    rejectDb = undefined;
    await expect(pendingErr).rejects.toThrow("db connection lost");
    expect(getInFlightRequestCount()).toBe(0);
  } finally {
    rejectDb?.(new Error("db connection lost"));
    await Promise.allSettled([pendingErr]);
  }
});

it("bypasses in-flight tracking and DB session checks for bodyless GET /api/trpc/health (with or without session cookies)", async () => {
  const secret = process.env.AUTH_SECRET!;
  const plainName = "authjs.session-token";
  const secureName = "__Secure-authjs.session-token";
  const [plainToken, secureToken] = await Promise.all([
    encode({
      secret,
      salt: plainName,
      token: { sub: "head", role: "HEAD", tutorId: null, sessionVersion: 0 },
    }),
    encode({
      secret,
      salt: secureName,
      token: { sub: "head", role: "HEAD", tutorId: null, sessionVersion: 0 },
    }),
  ]);

  const probeCases = [
    pageRequest("http://localhost:3109/api/trpc/health"),
    pageRequest("http://localhost:3109/api/trpc/health?batch=1"),
    pageRequest("http://localhost:3109/api/trpc/%68ealth"),
    pageRequest("http://localhost:3109/api/trpc/health", {
      headers: { "content-length": "0" },
    }),
    pageRequest("http://localhost:3109/api/trpc/health", {
      headers: { cookie: `${plainName}=${plainToken}` },
    }),
    pageRequest("https://school.example/api/trpc/health", {
      headers: { cookie: `${secureName}=${secureToken}` },
    }),
    pageRequest("http://localhost:3109/api/trpc/health", {
      headers: { cookie: `${plainName}=invalid-stale-session` },
    }),
  ];

  for (const request of probeCases) {
    expect(getInFlightRequestCount()).toBe(0);
    const response = await proxy(request, event);
    expect(getInFlightRequestCount()).toBe(0);
    expect(response?.headers.get("location")).toBeNull();
    expect(response?.headers.getSetCookie()).toEqual([]);
  }
  expect(shutdownSpy.withInFlightRequest).not.toHaveBeenCalled();
  expect(account.findUnique).not.toHaveBeenCalled();
});

it("does not bypass in-flight tracking or session checks for POST /api/trpc/health, batched health, body-bearing headers, or nested paths", async () => {
  const name = "authjs.session-token";
  const token = await encode({
    secret: process.env.AUTH_SECRET!,
    salt: name,
    token: { sub: "head", role: "HEAD", tutorId: null, sessionVersion: 0 },
  });

  const nonBypassCases = [
    pageRequest("http://localhost:3109/api/trpc/health", {
      method: "POST",
      headers: { cookie: `${name}=${token}`, "content-type": "application/json" },
      body: "{}",
    }),
    pageRequest("http://localhost:3109/api/trpc/health,account.me", {
      headers: { cookie: `${name}=${token}` },
    }),
    pageRequest("http://localhost:3109/api/trpc/health%2Caccount.me", {
      headers: { cookie: `${name}=${token}` },
    }),
    pageRequest("http://localhost:3109/api/trpc/health", {
      headers: { cookie: `${name}=${token}`, "content-length": "12" },
    }),
    pageRequest("http://localhost:3109/api/trpc/health", {
      headers: { cookie: `${name}=${token}`, "transfer-encoding": "chunked" },
    }),
  ];

  for (const request of nonBypassCases) {
    shutdownSpy.withInFlightRequest.mockClear();
    account.findUnique.mockClear();

    let resolveDb:
      | ((value: { sessionVersion: number } | null) => void)
      | undefined;
    let notifyStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      notifyStarted = resolve;
    });
    account.findUnique.mockImplementationOnce(() => {
      notifyStarted();
      return new Promise<{ sessionVersion: number } | null>((resolve) => {
        resolveDb = resolve;
      });
    });

    const pending = proxy(request, event);
    try {
      await started;
      expect(getInFlightRequestCount()).toBe(1);
      expect(shutdownSpy.withInFlightRequest).toHaveBeenCalledTimes(1);
      resolveDb?.({ sessionVersion: 0 });
      resolveDb = undefined;
      const response = await pending;
      expect(response?.headers.get("location")).toBeNull();
      expect(account.findUnique).toHaveBeenCalledTimes(1);
      expect(getInFlightRequestCount()).toBe(0);
    } finally {
      resolveDb?.({ sessionVersion: 0 });
      await Promise.allSettled([pending]);
    }
  }

  shutdownSpy.withInFlightRequest.mockClear();
  const nested = await proxy(
    pageRequest("http://localhost:3109/admin/api/trpc/health"),
    event,
  );
  expect(shutdownSpy.withInFlightRequest).toHaveBeenCalledTimes(1);
  expect(nested?.status).toBe(307);
  expect(new URL(nested.headers.get("location")!).pathname).toBe("/signin");
});

it("enforces per-request nonce CSP, overwrites client-spoofed x-nonce, and sets hardened boundary headers", async () => {
  const first = await proxy(
    pageRequest("https://school.example/", {
      headers: { "x-nonce": "attacker-spoofed-nonce" },
    }),
    event,
  );
  const second = await proxy(pageRequest("https://school.example/"), event);

  const csp1 = first?.headers.get("content-security-policy") ?? "";
  const csp2 = second?.headers.get("content-security-policy") ?? "";
  const nonce1 = first?.headers.get("x-middleware-request-x-nonce");
  const nonce2 = second?.headers.get("x-middleware-request-x-nonce");

  expect(nonce1).toMatch(/^[A-Za-z0-9+/=]{24}$/);
  expect(nonce2).toMatch(/^[A-Za-z0-9+/=]{24}$/);
  expect(nonce1).not.toBe(nonce2);
  expect(nonce1).not.toBe("attacker-spoofed-nonce");
  expect(csp1).toContain(`script-src 'self' 'nonce-${nonce1}' 'strict-dynamic' https://o.alicdn.com`);
  expect(csp1).toContain("style-src 'self' 'unsafe-inline' https://*.alicdn.com");
  expect(csp1).toContain("img-src 'self' data: blob: https://*.alicdn.com https://*.aliyuncs.com");
  expect(csp1).toContain("connect-src 'self' https://*.aliyuncs.com https://*.alicdn.com");
  expect(csp1).toContain("frame-src 'self' https://*.aliyuncs.com https://*.alicdn.com");
  expect(csp1).toContain("upgrade-insecure-requests");
  expect(csp1).not.toContain("'unsafe-eval'");
  expect(csp1).toContain("object-src 'none'");
  expect(csp1).toContain("frame-ancestors 'none'");
  expect(first?.headers.get("x-middleware-request-content-security-policy")).toBe(csp1);
  expect(csp2).toContain(`'nonce-${nonce2}'`);

  expect(first?.headers.get("x-content-type-options")).toBe("nosniff");
  expect(first?.headers.get("x-frame-options")).toBe("DENY");
  expect(first?.headers.get("referrer-policy")).toBe("strict-origin-when-cross-origin");
  expect(first?.headers.get("permissions-policy")).toBe(
    "camera=(), microphone=(), geolocation=(), payment=(), usb=(), browsing-topics=()",
  );
  expect(first?.headers.get("cross-origin-opener-policy")).toBe("same-origin");
  expect(first?.headers.get("cross-origin-resource-policy")).toBe("same-origin");
  expect(first?.headers.get("x-permitted-cross-domain-policies")).toBe("none");
  expect(first?.headers.get("origin-agent-cluster")).toBe("?1");

  // Plain HTTP local requests omit upgrade-insecure-requests so local assets load cleanly.
  const localHttp = await proxy(pageRequest("http://localhost:3109/"), event);
  expect(localHttp?.headers.get("content-security-policy")).not.toContain(
    "upgrade-insecure-requests",
  );

  // Report routes keep route-owned CSP & Referrer-Policy untouched while receiving non-conflicting boundary headers.
  const report = await proxy(
    pageRequest("https://school.example/reports/service-hours/sample-token"),
    event,
  );
  expect(report?.headers.get("content-security-policy")).toBeNull();
  expect(report?.headers.get("referrer-policy")).toBeNull();
  expect(report?.headers.get("x-content-type-options")).toBe("nosniff");
  expect(report?.headers.get("permissions-policy")).toContain("camera=()");
});

it("translates closed shutdown admission to 503 with boundary headers while keeping health and internal probes exempt", async () => {
  closeShutdownAdmission();

  const apiRes = await proxy(
    pageRequest("https://school.example/api/trpc/ping"),
    event,
  );
  expect(apiRes?.status).toBe(503);
  expect(apiRes?.headers.get("cache-control")).toBe("private, no-store");
  expect(apiRes?.headers.get("x-content-type-options")).toBe("nosniff");
  expect(apiRes?.headers.get("content-security-policy")).toBe(
    "default-src 'none'; frame-ancestors 'none'",
  );
  expect(await apiRes?.json()).toEqual({ error: "Service shutting down" });

  const pageRes = await proxy(pageRequest("https://school.example/"), event);
  expect(pageRes?.status).toBe(503);
  expect(pageRes?.headers.get("cache-control")).toBe("private, no-store");
  expect(pageRes?.headers.get("x-content-type-options")).toBe("nosniff");
  expect(pageRes?.headers.get("content-security-policy")).toContain(
    "frame-ancestors 'none'",
  );
  expect(await pageRes?.text()).toBe("Service shutting down");

  // Health, internal probes, and report routes bypass proxy admission gating.
  for (const exemptPath of [
    "/api/trpc/health",
    "/api/internal/status",
    "/api/internal/metrics",
    "/reports/service-hours/sample-token",
  ]) {
    const exemptRes = await proxy(
      pageRequest(`https://school.example${exemptPath}`),
      event,
    );
    expect(exemptRes?.status, exemptPath).not.toBe(503);
  }
  expect(getInFlightRequestCount()).toBe(0);
});

it("sets Cache-Control: private, no-store and Vary: Cookie on auth redirects and tightens Referrer-Policy on capability routes", async () => {
  const redirect = await proxy(
    pageRequest("https://school.example/messages"),
    event,
  );
  expect(redirect?.status).toBe(307);
  expect(redirect?.headers.get("cache-control")).toBe("private, no-store");
  expect(redirect?.headers.get("vary")).toContain("Cookie");

  for (const path of [
    "/unsubscribe",
    "/request-appeal",
    "/register-account",
    "/tutee-signup/account",
    "/tutee-signup/appeal",
  ]) {
    const res = await proxy(pageRequest(`https://school.example${path}`), event);
    expect(res?.headers.get("referrer-policy"), path).toBe("no-referrer");
  }

  for (const path of ["/reset-password", "/history/claim"]) {
    const res = await proxy(pageRequest(`https://school.example${path}`), event);
    expect(res?.headers.get("referrer-policy"), path).toBe("strict-origin");
  }
});

it("emits the exact Referrer-Policy expected by scripts/test-security-headers.mjs on every non-static probed route (#1561)", async () => {
  for (const route of securityHeaderProbeRoutes) {
    if (STATIC_FALLBACK_ROUTES.has(route)) continue;
    const res = await proxy(
      pageRequest(`https://school.example${route}`),
      event,
    );
    expect(res?.headers.get("referrer-policy"), route).toBe(
      expectedReferrerPolicyForRoute(route),
    );
  }
});

it("preserves sandbox CSP alongside frame-ancestors none on binary image and QR API routes", async () => {
  for (const path of [
    "/api/images/sample123",
    "/api/help/images/guide-shot-1",
    "/api/signin-qr",
    "/api/public-qr?destination=site&locale=en",
  ]) {
    const res = await proxy(pageRequest(`https://school.example${path}`), event);
    expect(res?.headers.get("content-security-policy"), path).toBe(
      "default-src 'none'; frame-ancestors 'none'; sandbox",
    );
  }
});

it("sanitizes unauthenticated /signin redirects without leaking reason or token params and preserves safe relative callbackUrl", async () => {
  const response = await proxy(
    pageRequest(
      "https://school.example/admin/users?reason=password-changed&token=secret-token&Token=upper-secret&search=A%2FB&role=TUTOR",
    ),
    event,
  );
  expect(response?.status).toBe(307);
  const locationHeader = response?.headers.get("location");
  expect(locationHeader).toBeTruthy();
  const location = new URL(locationHeader!);
  expect(location.origin).toBe("https://school.example");
  expect(location.pathname).toBe("/signin");
  expect([...location.searchParams.keys()]).toEqual(["callbackUrl"]);
  expect(location.searchParams.get("reason")).toBeNull();
  expect(location.searchParams.get("token")).toBeNull();
  expect(location.searchParams.get("Token")).toBeNull();
  expect(location.searchParams.get("role")).toBeNull();
  const callbackUrl = location.searchParams.get("callbackUrl");
  expect(callbackUrl).toBe(
    "/admin/users?reason=password-changed&search=A%2FB&role=TUTOR",
  );
  expect(callbackUrl).not.toContain("secret-token");
  expect(callbackUrl).not.toContain("upper-secret");
  expect(callbackUrl?.startsWith("http")).toBe(false);

  // Token-only query strips cleanly to the bare relative pathname.
  const tokenOnly = await proxy(
    pageRequest("https://school.example/admin/users?token=only-secret"),
    event,
  );
  const tokenOnlyUrl = new URL(tokenOnly.headers.get("location")!);
  expect([...tokenOnlyUrl.searchParams.keys()]).toEqual(["callbackUrl"]);
  expect(tokenOnlyUrl.searchParams.get("callbackUrl")).toBe("/admin/users");

  // Unsafe return destinations fail closed and omit callbackUrl.
  const blocked = await proxy(
    pageRequest("https://school.example/logout"),
    event,
  );
  const blockedUrl = new URL(blocked.headers.get("location")!);
  expect(blockedUrl.pathname).toBe("/signin");
  expect([...blockedUrl.searchParams.keys()]).toEqual([]);

  // Reverse-proxy deployment: AUTH_URL differs from internal loopback Host/origin.
  const prevAuthUrl = process.env.AUTH_URL;
  process.env.AUTH_URL = "https://public.school.example";
  try {
    const proxied = await proxy(
      pageRequest(
        "http://127.0.0.1:3000/dashboard?reason=password-changed&token=secret123&search=A%2FB",
      ),
      event,
    );
    expect(proxied?.status).toBe(307);
    const proxiedUrl = new URL(proxied.headers.get("location")!);
    expect(proxiedUrl.origin).toBe("https://public.school.example");
    expect(proxiedUrl.pathname).toBe("/signin");
    expect([...proxiedUrl.searchParams.keys()]).toEqual(["callbackUrl"]);
    expect(proxiedUrl.searchParams.get("reason")).toBeNull();
    expect(proxiedUrl.searchParams.get("token")).toBeNull();
    expect(proxiedUrl.searchParams.get("callbackUrl")).toBe(
      "/dashboard?reason=password-changed&search=A%2FB",
    );
  } finally {
    if (prevAuthUrl === undefined) delete process.env.AUTH_URL;
    else process.env.AUTH_URL = prevAuthUrl;
  }
});
