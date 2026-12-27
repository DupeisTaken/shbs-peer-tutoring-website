import { NextRequest } from "next/server";
import { isAppRouterDispatchRegistered } from "~/server/api/dispatch";
import { databaseScope } from "~/server/db-scope";
import { handlers } from "~/server/auth";
import { trustedClientIp } from "~/server/auth/client-ip";
import { readBoundedRequestBody } from "~/server/bounded-request-body";
import { emailOrigin } from "~/server/email/urls";
import { rateLimit } from "~/server/rate-limit";
import {
  ShutdownAdmissionClosedError,
  withInFlightRequest,
} from "~/server/shutdown";

const MAX_AUTH_POST_BYTES = 16 * 1024;
const AUTH_ROUTE_WINDOW_MS = 60_000;
// A school shares one public IP; keep per-IP headroom for bell-window sign-in cohorts
// (compare `SIGNIN_MAX_PER_IP = 1000` in `credentials.ts`) while per-account limits protect credentials.
const AUTH_GET_MAX_PER_IP = 600;
const AUTH_GET_MAX_GLOBAL = 2_400;
const AUTH_POST_MAX_PER_IP = 600;
const AUTH_POST_MAX_GLOBAL = 1_800;

function rejectAuthBody(
  status: number,
  message: string,
  extraHeaders?: Record<string, string>,
): Response {
  return Response.json(
    { error: message },
    {
      status,
      headers: {
        "Cache-Control": "no-store",
        Vary: "Cookie",
        "X-Content-Type-Options": "nosniff",
        ...extraHeaders,
      },
    },
  );
}

/**
 * Clone response headers so Auth.js responses always carry `Cache-Control: private, no-store`
 * and `Vary: Cookie` while preserving every `Set-Cookie`, status, and `Location` header.
 */
function withAuthResponseHeaders(res: Response): Response {
  const headers = new Headers(res.headers);
  headers.set("Cache-Control", "private, no-store");
  const existingVary = headers.get("Vary");
  if (!existingVary) {
    headers.set("Vary", "Cookie");
  } else if (
    !existingVary
      .split(",")
      .map((token) => token.trim().toLowerCase())
      .includes("cookie")
  ) {
    headers.set("Vary", `${existingVary}, Cookie`);
  }
  return new Response(res.body, {
    status: res.status,
    statusText: res.statusText,
    headers,
  });
}

/**
 * Bound unauthenticated Auth.js HTTP traffic per trusted network and globally before
 * CSRF/session/credentials handlers touch crypto or PostgreSQL. Per-IP is checked first
 * so one abusive client cannot exhaust the shared global budget.
 */
function enforceAuthRouteRateLimit(
  request: NextRequest,
  method: "get" | "post",
): Response | null {
  const ip = trustedClientIp(request.headers);
  const ipLimit = rateLimit(`auth-route:${method}:ip:${ip}`, {
    max: method === "post" ? AUTH_POST_MAX_PER_IP : AUTH_GET_MAX_PER_IP,
    windowMs: AUTH_ROUTE_WINDOW_MS,
  });
  if (!ipLimit.ok) {
    return rejectAuthBody(429, "Too many requests", {
      "Retry-After": String(Math.max(1, Math.ceil(ipLimit.retryAfterMs / 1000))),
    });
  }
  const globalLimit = rateLimit(`auth-route:${method}:global`, {
    max: method === "post" ? AUTH_POST_MAX_GLOBAL : AUTH_GET_MAX_GLOBAL,
    windowMs: AUTH_ROUTE_WINDOW_MS,
  });
  if (!globalLimit.ok) {
    return rejectAuthBody(429, "Too many requests", {
      "Retry-After": String(
        Math.max(1, Math.ceil(globalLimit.retryAfterMs / 1000)),
      ),
    });
  }
  return null;
}

export function GET(request: NextRequest) {
  return withInFlightRequest(async () => {
    const limited = enforceAuthRouteRateLimit(request, "get");
    if (limited) return limited;
    return withAuthResponseHeaders(await handlers.GET(request));
  }).catch((error: unknown) => {
    if (error instanceof ShutdownAdmissionClosedError) {
      return rejectAuthBody(503, "Service shutting down");
    }
    throw error;
  });
}

function checkAuthPostPerimeter(request: NextRequest): Response | null {
  const rawFetchSite = request.headers.get("sec-fetch-site");
  if (
    rawFetchSite !== null &&
    rawFetchSite.trim().toLowerCase() !== "same-origin"
  ) {
    return rejectAuthBody(403, "Forbidden");
  }
  const originHeader = request.headers.get("origin")?.trim() ?? null;
  const isProduction = process.env.NODE_ENV === "production";
  if (!originHeader) {
    return isProduction ? rejectAuthBody(403, "Forbidden") : null;
  }
  const hasConfiguredAuthUrl = Boolean(process.env.AUTH_URL?.trim());
  const allowedOrigins = new Set<string>();
  try {
    allowedOrigins.add(emailOrigin());
  } catch {
    if (isProduction) {
      return rejectAuthBody(503, "Service unavailable");
    }
  }
  if (!isProduction && !hasConfiguredAuthUrl) {
    try {
      allowedOrigins.add(new URL(request.url).origin);
    } catch {
      // Ignore malformed URL; fail closed below.
    }
  }
  if (!allowedOrigins.has(originHeader)) {
    return rejectAuthBody(403, "Forbidden");
  }
  return null;
}

export function POST(request: NextRequest) {
  return withInFlightRequest(async () => {
    const perimeterRejected = checkAuthPostPerimeter(request);
    if (perimeterRejected) return perimeterRejected;

    const limited = enforceAuthRouteRateLimit(request, "post");
    if (limited) return limited;

    const contentLengthRaw = request.headers.get("content-length");
    if (contentLengthRaw !== null) {
      const contentLength = Number(contentLengthRaw);
      if (
        Number.isFinite(contentLength) &&
        contentLength > MAX_AUTH_POST_BYTES
      ) {
        return rejectAuthBody(413, "Request too large");
      }
    }

    let guarded = request;
    if (request.body) {
      const result = await readBoundedRequestBody(request, {
        maxBytes: MAX_AUTH_POST_BYTES,
      });
      if (result.status === "too_large") {
        return rejectAuthBody(413, "Request too large");
      }
      if (result.status === "timeout") {
        return rejectAuthBody(408, "Request timed out");
      }
      if (result.status === "invalid") {
        return rejectAuthBody(400, "Invalid request body");
      }
      guarded = new NextRequest(request.url, {
        method: request.method,
        headers: request.headers,
        body: new Uint8Array(result.body),
      });
    }

    if (!isAppRouterDispatchRegistered(databaseScope)) {
      await import("~/server/api/root");
    }

    return withAuthResponseHeaders(await handlers.POST(guarded));
  }).catch((error: unknown) => {
    if (error instanceof ShutdownAdmissionClosedError) {
      return rejectAuthBody(503, "Service shutting down");
    }
    throw error;
  });
}
