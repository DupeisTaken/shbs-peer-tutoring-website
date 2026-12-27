import { getToken, type JWT } from "next-auth/jwt";
import { NextResponse, type NextRequest } from "next/server";
import type { NextAuthConfig } from "next-auth";
import { SESSION_RECOVERY_COOKIE } from "~/lib/session-recovery";
import { returnDestination } from "~/lib/return-destination";
import { isHttpsRequest } from "~/server/security-headers";
import { authConfig } from "./config";
import { shouldUseSecureCookiePrefix } from "./pending-two-factor";
import {
  SESSION_COOKIE_CLEANUP_RE,
  extractSessionCookieCandidates,
  isSecureSessionCookieName,
} from "./session-cookies";
import type { SessionCurrentCheckResult } from "./session-version";

export const MAX_RECOVERY_IN_FLIGHT = 32;
export const STALE_VERSION_CACHE_MAX = 2_048;
export const STALE_VERSION_CACHE_TTL_MS = 60_000;

type SessionRecoveryState = typeof globalThis & {
  shbsSessionRecoveryInFlight?: number;
  shbsStaleSessionVersionCache?: Map<string, number>;
};

function getRecoveryState(): SessionRecoveryState {
  return globalThis;
}

function getStaleVersionCache(): Map<string, number> {
  const s = getRecoveryState();
  s.shbsStaleSessionVersionCache ??= new Map();
  return s.shbsStaleSessionVersionCache;
}

function staleVersionKey(token: JWT): string | null {
  if (
    typeof token.sub !== "string" ||
    token.sub.length === 0 ||
    !Number.isSafeInteger(token.sessionVersion)
  ) {
    return null;
  }
  return `${token.sub}:${token.sessionVersion!}`;
}

function isCachedStaleVersion(key: string, now = Date.now()): boolean {
  const cache = getStaleVersionCache();
  const expiresAt = cache.get(key);
  if (expiresAt === undefined) return false;
  if (expiresAt <= now) {
    cache.delete(key);
    return false;
  }
  // Refresh LRU recency.
  cache.delete(key);
  cache.set(key, expiresAt);
  return true;
}

function recordStaleVersion(key: string, now = Date.now()): void {
  const cache = getStaleVersionCache();
  cache.delete(key);
  cache.set(key, now + STALE_VERSION_CACHE_TTL_MS);
  if (cache.size > STALE_VERSION_CACHE_MAX) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
}

/** Reset recovery concurrency and negative stale-version cache (for isolated unit tests). */
export function resetSessionRecoveryForTest(): void {
  const s = getRecoveryState();
  s.shbsSessionRecoveryInFlight = 0;
  s.shbsStaleSessionVersionCache?.clear();
}

/** Reuse the single public-route allowlist from `authConfig.callbacks.authorized`. */
export function isPublicAuthRoute(request: NextRequest): boolean {
  return authConfig.callbacks.authorized({ auth: null, request }) === true;
}

/** Remove any capability `token` query parameter before carrying a protected URL into `callbackUrl`. */
function stripTokenQueryParam(destination: string, origin: string): string {
  if (destination === "/") return "/";
  try {
    const parsed = new URL(destination, origin);
    const tokenKeys = [...parsed.searchParams.keys()].filter(
      (key) => key.toLowerCase() === "token",
    );
    if (tokenKeys.length === 0) return destination;
    for (const key of tokenKeys) {
      parsed.searchParams.delete(key);
    }
    return `${parsed.pathname}${parsed.search}${parsed.hash}` || "/";
  } catch {
    return "/";
  }
}

/** Background page/prefetch requests can finish after sign-out. Only full-document
 * GET navigation may renew a cookie; always preserve explicit Auth.js deletions.
 * Sign-in/session/logout API actions do not pass through this page-only filter. */
export function withoutSessionRefreshCookies(
  response: Response,
  request?: NextRequest,
): Response {
  if (
    request?.method === "GET" &&
    request.headers.get("sec-fetch-dest") === "document" &&
    !request.headers.has("next-router-prefetch")
  )
    return response;
  const cookies = response.headers.getSetCookie();
  response.headers.delete("set-cookie");
  for (const cookie of cookies) {
    const name = cookie.slice(0, cookie.indexOf("="));
    const expires = /(?:^|;)\s*expires=([^;]+)/i.exec(cookie)?.[1];
    const clears =
      /(?:^|;)\s*max-age=0(?:;|$)/i.test(cookie) ||
      (expires !== undefined && Date.parse(expires) <= Date.now());
    if (!SESSION_COOKIE_CLEANUP_RE.test(name) || clears)
      response.headers.append("set-cookie", cookie);
  }
  return response;
}

function buildSaturationResponse(isApiRoute: boolean): NextResponse {
  const headers = {
    "Retry-After": "5",
    "Cache-Control": "private, no-store",
    Vary: "Cookie",
    "X-Content-Type-Options": "nosniff",
  };
  if (isApiRoute) {
    return NextResponse.json(
      { error: "Service temporarily busy. Please try again." },
      { status: 503, headers },
    );
  }
  return new NextResponse("Service temporarily busy. Please try again.", {
    status: 503,
    headers: {
      ...headers,
      "Content-Type": "text/plain; charset=utf-8",
    },
  });
}

/** Auth.js can expire a rejected JWT in an HTTP response, but auth() in a Server
 * Component cannot write those cookies. Recover at the HTTP boundary, before the
 * same rejected cookie reaches every layout, page and API context. Verification
 * uses Auth.js itself, including its chunk handling, salt and expiry checks, fronted
 * by the shared compact-JWE fast-path, a bounded concurrency ceiling, and a
 * deterministic negative cache strictly for confirmed older `sessionVersion` values. */
export async function recoverInvalidSession(
  request: NextRequest,
  secret: NextAuthConfig["secret"],
  isCurrent?: (token: JWT) => Promise<boolean | SessionCurrentCheckResult>,
): Promise<NextResponse | null> {
  const cookies = request.cookies
    .getAll()
    .filter(({ name }) => SESSION_COOKIE_CLEANUP_RE.test(name));
  if (!cookies.length) return null;
  // A missing deployment secret is a configuration failure, never an expired login.
  if (!secret?.length)
    throw new Error(
      "Configure a stable AUTH_SECRET before accepting sessions.",
    );

  const isApiRoute = request.nextUrl.pathname.startsWith("/api/");
  const cookieHeader = request.headers.get("cookie") ?? "";
  const validCandidates = extractSessionCookieCandidates(cookieHeader) ?? [];
  const candidateByBase = new Map(
    validCandidates.map((candidate) => [candidate.cookieName, candidate]),
  );

  const baseNames = [
    ...new Set(cookies.map(({ name }) => name.replace(/\.\d+$/, ""))),
  ];
  const invalidNames: string[] = [];
  const namesForBase = (baseName: string) =>
    cookies
      .filter(
        ({ name }) => name === baseName || name.startsWith(`${baseName}.`),
      )
      .map(({ name }) => name);

  // Synchronously reject syntactically invalid / oversized / non-contiguous session
  // cookies (and plain cookies in production HTTPS where Auth.js requires secure
  // prefixes) without consuming async crypto or DB recovery slots.
  const requireSecure = shouldUseSecureCookiePrefix();
  const toVerify: Array<{
    baseName: string;
    candidate: NonNullable<ReturnType<typeof candidateByBase.get>>;
  }> = [];
  for (const baseName of baseNames) {
    if (requireSecure && !isSecureSessionCookieName(baseName)) {
      invalidNames.push(...namesForBase(baseName));
      continue;
    }
    const candidate = candidateByBase.get(baseName);
    if (!candidate) {
      invalidNames.push(...namesForBase(baseName));
    } else {
      toVerify.push({ baseName, candidate });
    }
  }

  if (toVerify.length > 0) {
    const state = getRecoveryState();
    const inFlight = state.shbsSessionRecoveryInFlight ?? 0;
    if (inFlight >= MAX_RECOVERY_IN_FLIGHT) {
      return buildSaturationResponse(isApiRoute);
    }
    state.shbsSessionRecoveryInFlight = inFlight + 1;
    try {
      for (const { baseName, candidate } of toVerify) {
        let token: JWT | null = null;
        try {
          token = await getToken({
            req: {
              headers: new Headers({ cookie: candidate.cookieHeader }),
            },
            cookieName: candidate.cookieName,
            secret,
          });
        } catch {
          token = null;
        }
        if (!token) {
          invalidNames.push(...namesForBase(baseName));
          continue;
        }
        if (isCurrent) {
          const cacheKey = staleVersionKey(token);
          if (cacheKey && isCachedStaleVersion(cacheKey)) {
            invalidNames.push(...namesForBase(baseName));
            continue;
          }
          const checkResult = await isCurrent(token);
          const current =
            typeof checkResult === "boolean"
              ? checkResult
              : checkResult.current;
          if (!current) {
            // Only cache deterministically older sessionVersion generations (never DB
            // errors, exceptions, or generic boolean `false`).
            if (
              typeof checkResult !== "boolean" &&
              !checkResult.current &&
              checkResult.reason === "stale_version" &&
              cacheKey
            ) {
              recordStaleVersion(cacheKey);
            }
            invalidNames.push(...namesForBase(baseName));
          }
        }
      }
    } finally {
      state.shbsSessionRecoveryInFlight = Math.max(
        0,
        (state.shbsSessionRecoveryInFlight ?? 1) - 1,
      );
    }
  }

  if (!invalidNames.length) return null;

  // Preserve unrelated preferences/CSRF cookies and valid sessions of the other
  // cookie namespace. API handlers and public routes pass through without bouncing
  // to /signin so capability links (/reset-password?token=..., /unsubscribe?token=...,
  // /request-appeal?token=...) keep working even when the browser has a stale session.
  const headers = new Headers(request.headers);
  const kept = request.cookies
    .getAll()
    .filter(({ name }) => !invalidNames.includes(name));
  headers.set(
    "cookie",
    kept.map(({ name, value }) => `${name}=${value}`).join("; "),
  );

  const isPublic = !isApiRoute && isPublicAuthRoute(request);

  let response: NextResponse;
  if (isApiRoute || isPublic) {
    response = NextResponse.next({ request: { headers } });
  } else {
    const signInUrl = new URL("/signin?reason=session-expired", request.url);
    const destination = stripTokenQueryParam(
      returnDestination(
        `${request.nextUrl.pathname}${request.nextUrl.search}`,
        request.nextUrl.origin,
      ),
      request.nextUrl.origin,
    );
    if (destination !== "/") {
      signInUrl.searchParams.set("callbackUrl", destination);
    }
    response = NextResponse.redirect(signInUrl);
  }

  for (const name of invalidNames)
    response.cookies.set(name, "", {
      path: "/",
      httpOnly: true,
      sameSite: "lax",
      secure: isSecureSessionCookieName(name),
      maxAge: 0,
    });
  response.headers.set("Cache-Control", "private, no-store");
  response.headers.set("Vary", "Cookie");

  const isHttps = isHttpsRequest(request);
  // Carry the session-expired explanation across API/protected recoveries. On public
  // routes, avoid polluting unrelated capability flows (and clear any stale marker on /signin).
  if (!isPublic) {
    response.cookies.set(SESSION_RECOVERY_COOKIE, "1", {
      path: "/",
      httpOnly: true,
      sameSite: "lax",
      maxAge: 60,
      secure: isHttps,
    });
  } else if (
    request.nextUrl.pathname === "/signin" &&
    request.cookies.has(SESSION_RECOVERY_COOKIE)
  ) {
    response.cookies.set(SESSION_RECOVERY_COOKIE, "", {
      path: "/",
      httpOnly: true,
      sameSite: "lax",
      maxAge: 0,
      secure: isHttps,
    });
  }
  return response;
}
