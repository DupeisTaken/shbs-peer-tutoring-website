import NextAuth, { type NextAuthConfig } from "next-auth";
import {
  NextResponse,
  type NextRequest,
  type NextFetchEvent,
  type NextMiddleware,
} from "next/server";

import { authConfig } from "~/server/auth/config";
import { db } from "~/server/db";
import { checkSessionCurrent } from "~/server/auth/session-version";
import { returnDestination } from "~/lib/return-destination";
import { SESSION_RECOVERY_COOKIE } from "~/lib/session-recovery";
import {
  HOST_PENDING_2FA_COOKIE,
  LEGACY_PENDING_2FA_COOKIE,
} from "~/server/auth/pending-two-factor";
import {
  recoverInvalidSession,
  withoutSessionRefreshCookies,
} from "~/server/auth/session-recovery";
import { isHealthProbeRequest } from "~/server/health-probe";
import {
  API_ENFORCED_CSP,
  CSP_NONCE_HEADER,
  applyBoundarySecurityHeaders,
  attachProxyRequestHeaderOverrides,
  buildEnforcedCsp,
  generateCspNonce,
  isHttpsRequest,
} from "~/server/security-headers";
import {
  ShutdownAdmissionClosedError,
  withInFlightRequest,
} from "~/server/shutdown";

// Next 16 Proxy runs in Node: reject revoked credentials before page rendering and clear
// stale cookies here, where response cookies are writable. The `authorized`
// callback in `authConfig` blocks unauthenticated requests; the landing page is public.
// NextAuth fills its environment defaults on this object. Recovery must verify
// with that exact secret configuration rather than inventing a development key.
const runtimeAuthConfig: NextAuthConfig = { ...authConfig };
const { auth } = NextAuth(runtimeAuthConfig);
// Auth.js supports a direct middleware request at runtime, but its beta types
// omit that call overload. Use the same middleware entry as `export default auth`;
// a callback wrapper would override Auth.js's default unauthenticated redirect.
const authenticatePage = auth as unknown as NextMiddleware;

const NO_REFERRER_CAPABILITY_ROUTES = new Set([
  "/unsubscribe",
  "/request-appeal",
  "/register",
  "/register-account",
  "/tutee-signup/account",
  "/tutee/account",
  "/signup/account",
  "/tutee-signup/appeal",
]);

const STRICT_ORIGIN_CAPABILITY_ROUTES = new Set([
  "/reset-password",
  "/history/claim",
]);

function capabilityRouteReferrerPolicy(pathname: string): string | null {
  if (NO_REFERRER_CAPABILITY_ROUTES.has(pathname)) return "no-referrer";
  if (STRICT_ORIGIN_CAPABILITY_ROUTES.has(pathname)) return "strict-origin";
  return null;
}

function applyDocumentCspAndHeaders(
  response: Response,
  request: NextRequest,
): Response {
  const nonce = generateCspNonce();
  const csp = buildEnforcedCsp({
    nonce,
    isDev: process.env.NODE_ENV === "development",
    upgradeInsecureRequests: isHttpsRequest(request),
  });
  attachProxyRequestHeaderOverrides(response, request.headers, {
    [CSP_NONCE_HEADER]: nonce,
    "content-security-policy": csp,
  });
  const capabilityReferrerPolicy = capabilityRouteReferrerPolicy(
    request.nextUrl.pathname,
  );
  if (capabilityReferrerPolicy && !response.headers.has("Referrer-Policy")) {
    response.headers.set("Referrer-Policy", capabilityReferrerPolicy);
  }
  applyBoundarySecurityHeaders(response, { csp });
  return response;
}

function clearLingeringPendingTwoFactorOnSigninGet(
  response: Response,
  request: NextRequest,
): void {
  if (
    request.method !== "GET" ||
    request.nextUrl.pathname !== "/signin" ||
    (!request.cookies.has(HOST_PENDING_2FA_COOKIE) &&
      !request.cookies.has(LEGACY_PENDING_2FA_COOKIE))
  ) {
    return;
  }
  // A fresh GET /signin always renders the password step (including account switching);
  // clear any lingering pending 2FA cookies (both __Host- and legacy) so they cannot be replayed.
  if (request.cookies.has(HOST_PENDING_2FA_COOKIE)) {
    response.headers.append(
      "set-cookie",
      `${HOST_PENDING_2FA_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0; Secure`,
    );
  }
  if (request.cookies.has(LEGACY_PENDING_2FA_COOKIE)) {
    const secureFlag = isHttpsRequest(request) ? "; Secure" : "";
    response.headers.append(
      "set-cookie",
      `${LEGACY_PENDING_2FA_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secureFlag}`,
    );
  }
}

const SANDBOXED_BINARY_API_CSP =
  "default-src 'none'; frame-ancestors 'none'; sandbox";

function isSandboxedBinaryApiPath(pathname: string): boolean {
  return (
    pathname.startsWith("/api/images/") ||
    pathname.startsWith("/api/help/images/") ||
    pathname === "/api/signin-qr" ||
    pathname === "/api/public-qr"
  );
}

function apiCspForPath(pathname: string): string {
  return isSandboxedBinaryApiPath(pathname)
    ? SANDBOXED_BINARY_API_CSP
    : API_ENFORCED_CSP;
}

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

function configuredAuthOrigins(): ReadonlySet<string> {
  const origins = new Set<string>();
  for (const raw of [process.env.AUTH_URL, process.env.NEXTAUTH_URL]) {
    if (!raw) continue;
    try {
      const parsed = new URL(raw);
      if (
        (parsed.protocol === "http:" || parsed.protocol === "https:") &&
        parsed.origin !== "null"
      ) {
        origins.add(parsed.origin);
      }
    } catch {
      // Ignore malformed env values; fail closed to request.nextUrl.origin only.
    }
  }
  return origins;
}

/** Auth.js's built-in unauthenticated redirect clones `request.nextUrl`, copying
 * arbitrary query params (such as `?reason=password-changed` or `?token=...`)
 * onto `/signin` and emitting an absolute `callbackUrl`. Rewrite it to a clean
 * `/signin` redirect carrying only a sanitized relative `callbackUrl`. */
function sanitizeUnauthenticatedSignInRedirect(
  response: Response,
  request: NextRequest,
): void {
  const location = response.headers.get("location");
  if (!location) return;
  try {
    const target = new URL(location, request.url);
    const allowedOrigins = configuredAuthOrigins();
    if (
      target.pathname !== "/signin" ||
      (target.origin !== request.nextUrl.origin &&
        !allowedOrigins.has(target.origin))
    ) {
      return;
    }
    const cleanSignIn = new URL("/signin", target.origin);
    const destination = stripTokenQueryParam(
      returnDestination(
        `${request.nextUrl.pathname}${request.nextUrl.search}`,
        request.nextUrl.origin,
      ),
      request.nextUrl.origin,
    );
    if (destination !== "/") {
      cleanSignIn.searchParams.set("callbackUrl", destination);
    }
    response.headers.set("location", cleanSignIn.toString());
  } catch {
    // Leave non-URL redirect locations untouched.
  }
}

function apiPassThrough(pathname: string): NextResponse {
  const response = NextResponse.next();
  applyBoundarySecurityHeaders(response, {
    csp: apiCspForPath(pathname),
    skipReferrerPolicy: true,
  });
  return response;
}

export default async function proxy(
  request: NextRequest,
  event: NextFetchEvent,
) {
  // The standalone recipient report reuses Management's licensed Geist face.
  // Only these non-sensitive assets bypass auth, never an arbitrary font path.
  if (
    request.nextUrl.pathname === "/report-assets/geist-sans.woff2" ||
    request.nextUrl.pathname === "/report-assets/OFL.txt" ||
    (request.method === "GET" &&
      request.nextUrl.pathname.startsWith("/api/i18n/bundle/"))
  ) {
    return apiPassThrough(request.nextUrl.pathname);
  }
  // The capability is checked by these two report-only handlers. A stale site
  // session must not redirect a school recipient away from their report link.
  // Report routes own their bespoke stricter CSP and Referrer-Policy headers.
  if (
    /^\/reports\/service-hours\/[^/]+(?:\/csv)?\/?$/.test(
      request.nextUrl.pathname,
    )
  ) {
    const response = NextResponse.next();
    applyBoundarySecurityHeaders(response, { skipReferrerPolicy: true });
    return response;
  }
  // Bodyless GET /api/trpc/health readiness probes bypass shutdown in-flight
  // tracking and DB-backed session recovery, preserving probeHealth()'s
  // bounded timeout, coalescing, caching, and immediate 503 during drain.
  if (isHealthProbeRequest(request))
    return apiPassThrough(request.nextUrl.pathname);
  // Read-only live-auth polling endpoints enforce fail-closed live Postgres
  // session checks inside their own handlers (and track in-flight requests
  // themselves). Bypassing proxy session recovery avoids duplicate User PK
  // queries per poll; on 401/mismatch the client reloads through proxy.ts.
  if (
    request.method === "GET" &&
    (request.nextUrl.pathname === "/api/schedule-fingerprint" ||
      request.nextUrl.pathname === "/api/session-identity" ||
      request.nextUrl.pathname === "/api/schedule-events" ||
      request.nextUrl.pathname === "/api/internal/metrics" ||
      request.nextUrl.pathname === "/api/internal/status")
  )
    return apiPassThrough(request.nextUrl.pathname);
  return withInFlightRequest(async () => {
    const isApi = request.nextUrl.pathname.startsWith("/api/");
    const recovery = await recoverInvalidSession(
      request,
      runtimeAuthConfig.secret,
      (token) => checkSessionCurrent(db, token, { requireAuthTime: true }),
    );
    if (recovery) {
      if (isApi) {
        applyBoundarySecurityHeaders(recovery, {
          csp: apiCspForPath(request.nextUrl.pathname),
          skipReferrerPolicy: true,
        });
        return recovery;
      }
      clearLingeringPendingTwoFactorOnSigninGet(recovery, request);
      return applyDocumentCspAndHeaders(recovery, request);
    }
    if (isApi) return apiPassThrough(request.nextUrl.pathname);
    const response = await authenticatePage(request, event);
    if (response && response.status >= 300 && response.status < 400) {
      sanitizeUnauthenticatedSignInRedirect(response, request);
      response.headers.set("Cache-Control", "private, no-store");
      const existingVary = response.headers.get("Vary");
      if (!existingVary) {
        response.headers.set("Vary", "Cookie");
      } else if (
        !existingVary
          .split(",")
          .map((token) => token.trim().toLowerCase())
          .includes("cookie")
      ) {
        response.headers.set("Vary", `${existingVary}, Cookie`);
      }
    }
    if (
      response &&
      request.nextUrl.pathname === "/signin" &&
      request.cookies.has(SESSION_RECOVERY_COOKIE)
    ) {
      // The sign-in render still reads the incoming marker, then the response
      // consumes it so a later voluntary sign-out has no stale recovery notice.
      const secureFlag = isHttpsRequest(request) ? "; Secure" : "";
      response.headers.append(
        "set-cookie",
        `${SESSION_RECOVERY_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secureFlag}`,
      );
    }
    if (response) {
      clearLingeringPendingTwoFactorOnSigninGet(response, request);
    }
    const finalResponse = response
      ? withoutSessionRefreshCookies(response, request)
      : NextResponse.next();
    return applyDocumentCspAndHeaders(finalResponse, request);
  }).catch((error: unknown) => {
    if (error instanceof ShutdownAdmissionClosedError) {
      if (request.nextUrl.pathname.startsWith("/api/")) {
        const response = Response.json(
          { error: "Service shutting down" },
          {
            status: 503,
            headers: { "Cache-Control": "private, no-store" },
          },
        );
        applyBoundarySecurityHeaders(response, {
          csp: apiCspForPath(request.nextUrl.pathname),
          skipReferrerPolicy: true,
        });
        return response;
      }
      const response = new Response("Service shutting down", {
        status: 503,
        headers: {
          "Content-Type": "text/plain; charset=utf-8",
          "Cache-Control": "private, no-store",
        },
      });
      return applyDocumentCspAndHeaders(response, request);
    }
    throw error;
  });
}

export const config = {
  // APIs participate in invalid-cookie cleanup but enforce their own authorization.
  // The file-based tab icon must also load before sign-in. Match its exact path
  // rather than exempting every PNG-looking URL from authentication.
  matcher: ["/((?!_next/static|_next/image|favicon.ico|icon\\.png$).*)"],
};
