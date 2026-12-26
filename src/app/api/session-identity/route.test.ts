import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resetRateLimitsForTest } from "~/server/rate-limit";
import {
  getInFlightRequestCount,
  resetShutdownStateForTest,
} from "~/server/shutdown";

const mocks = vi.hoisted(() => ({ auth: vi.fn() }));
vi.mock("~/server/auth", () => ({ auth: mocks.auth }));
import { GET } from "./route";

beforeEach(() => {
  vi.clearAllMocks();
  resetRateLimitsForTest();
  resetShutdownStateForTest();
});

afterEach(() => {
  vi.unstubAllEnvs();
  resetRateLimitsForTest();
  resetShutdownStateForTest();
});

it("checks the current identity without renewing a cookie that could revive a signed-out session", async () => {
  for (const { session, identity } of [
    { session: null, identity: "anonymous" },
    {
      session: { user: { id: "coordinator" }, role: "COORDINATOR", tutorId: null },
      identity: JSON.stringify(["coordinator", "COORDINATOR", null, null, 0]),
    },
    {
      session: { user: { id: "coordinator" }, role: "COORDINATOR", tutorId: null, sessionVersion: 3, historyAccessRevision: 7 },
      identity: JSON.stringify(["coordinator", "COORDINATOR", null, 3, 7]),
    },
  ]) {
    mocks.auth.mockResolvedValue(session);
    const response = await GET();
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(await response.json()).toEqual({
      identity,
    });
  }
});

it("tracks in-flight requests while auth() is pending and releases on settlement and rejection", async () => {
  let resolveAuth: ((value: unknown) => void) | undefined;
  mocks.auth.mockReturnValueOnce(
    new Promise((resolve) => {
      resolveAuth = resolve;
    }),
  );

  const pendingOk = GET();
  try {
    expect(getInFlightRequestCount()).toBe(1);
    resolveAuth?.(null);
    resolveAuth = undefined;
    const okResponse = await pendingOk;
    expect(okResponse.status).toBe(200);
    expect(getInFlightRequestCount()).toBe(0);
  } finally {
    resolveAuth?.(null);
    await Promise.allSettled([pendingOk]);
  }

  let rejectAuth: ((reason?: unknown) => void) | undefined;
  mocks.auth.mockReturnValueOnce(
    new Promise((_resolve, reject) => {
      rejectAuth = reject;
    }),
  );

  const pendingErr = GET();
  try {
    expect(getInFlightRequestCount()).toBe(1);
    rejectAuth?.(new Error("auth unavailable"));
    rejectAuth = undefined;
    await expect(pendingErr).rejects.toThrow("auth unavailable");
    expect(getInFlightRequestCount()).toBe(0);
  } finally {
    rejectAuth?.(new Error("auth unavailable"));
    await Promise.allSettled([pendingErr]);
  }
});

it("ensures every src/app/**/route.ts handler participates in the shutdown in-flight drain barrier", () => {
  const appRoot = path.resolve(process.cwd(), "src/app");
  const routeFiles: string[] = [];

  function walk(dir: string) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.name === "route.ts") {
        routeFiles.push(fullPath);
      }
    }
  }

  walk(appRoot);
  expect(routeFiles.length).toBeGreaterThanOrEqual(14);

  const directImportRe =
    /import\s*\{[^}]*\bwithInFlightRequest\b[^}]*\}\s*from\s*["']~\/server\/shutdown["']/;
  const trpcIngressImportRe =
    /import\s*\{[^}]*\bsignupIngress\b[^}]*\}\s*from\s*["']~\/server\/signup-ingress["']/;

  const missing: string[] = [];
  for (const filePath of routeFiles) {
    const rel = path.relative(appRoot, filePath).replace(/\\/g, "/");
    const source = readFileSync(filePath, "utf8");
    const hasDirectWrapper =
      directImportRe.test(source) && /\bwithInFlightRequest\s*\(/.test(source);
    const hasTrpcIngressWrapper =
      rel === "api/trpc/[trpc]/route.ts" &&
      trpcIngressImportRe.test(source) &&
      /\bsignupIngress\s*\(/.test(source);
    if (!hasDirectWrapper && !hasTrpcIngressWrapper) {
      missing.push(rel);
    }
  }

  expect(missing).toEqual([]);
});

it("rate-limits /api/session-identity floods per IP at 600/min before invoking auth()", async () => {
  vi.stubEnv("SIGNUP_TRUST_PROXY", "true");
  mocks.auth.mockResolvedValue(null);
  for (let i = 0; i < 600; i++) {
    const res = await GET(
      new Request("http://localhost/api/session-identity", {
        headers: { "x-signup-client-ip": "192.0.2.90" },
      }),
    );
    expect(res.status).toBe(200);
    if (i === 0) {
      expect(res.headers.get("vary")).toBe("Cookie, Sec-Fetch-Site");
    }
  }
  mocks.auth.mockClear();
  const blocked = await GET(
    new Request("http://localhost/api/session-identity", {
      headers: { "x-signup-client-ip": "192.0.2.90" },
    }),
  );
  expect(blocked.status).toBe(429);
  expect(blocked.headers.get("retry-after")).toBeTruthy();
  expect(blocked.headers.get("cache-control")).toBe("private, no-store");
  expect(blocked.headers.get("vary")).toBe("Cookie, Sec-Fetch-Site");
  expect(mocks.auth).not.toHaveBeenCalled();
});

it("rejects cross-site and same-site Sec-Fetch-Site ahead of rate limits and auth", async () => {
  for (const site of ["cross-site", "same-site"]) {
    const res = await GET(
      new Request("http://localhost/api/session-identity", {
        headers: { "sec-fetch-site": site },
      }),
    );
    expect(res.status).toBe(403);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(res.headers.get("vary")).toBe("Cookie, Sec-Fetch-Site");
  }
  expect(mocks.auth).not.toHaveBeenCalled();
});

it("invalidates both identity digest and ETag on mid-session suspension, departure, or capability changes", async () => {
  const baseSession = {
    user: { id: "member-1" },
    role: "TUTOR",
    tutorId: "tutor-1",
    sessionVersion: 2,
    historyAccessRevision: 0,
    suspended: false,
    departed: false,
    observerRevoked: false,
    crewStatus: null,
    canTranslate: false,
    tuteeMember: true,
    mustChangePassword: false,
    emailVerified: true,
  };

  mocks.auth.mockResolvedValueOnce(baseSession);
  const initialRes = await GET(new Request("http://localhost/api/session-identity"));
  expect(initialRes.status).toBe(200);
  const initialEtag = initialRes.headers.get("etag");
  expect(initialEtag).toBeTruthy();
  const initialBody = (await initialRes.json()) as { identity: string };

  // Unchanged session returns 304 for matching If-None-Match.
  mocks.auth.mockResolvedValueOnce({ ...baseSession });
  const notModified = await GET(
    new Request("http://localhost/api/session-identity", {
      headers: { "if-none-match": initialEtag! },
    }),
  );
  expect(notModified.status).toBe(304);

  // Any access-boundary change must bust the ETag and yield a distinct identity string.
  const mutations = [
    { suspended: true },
    { departed: true },
    { observerRevoked: true },
    { crewStatus: "ACTIVE" },
    { canTranslate: true },
    { tuteeMember: false },
    { mustChangePassword: true },
    { emailVerified: false },
  ];
  for (const patch of mutations) {
    mocks.auth.mockResolvedValueOnce({ ...baseSession, ...patch });
    const nextRes = await GET(
      new Request("http://localhost/api/session-identity", {
        headers: { "if-none-match": initialEtag! },
      }),
    );
    expect(nextRes.status).toBe(200);
    expect(nextRes.headers.get("etag")).not.toBe(initialEtag);
    const nextBody = (await nextRes.json()) as { identity: string };
    expect(nextBody.identity).not.toBe(initialBody.identity);
  }
});
