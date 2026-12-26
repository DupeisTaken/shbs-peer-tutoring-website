import { createHash, timingSafeEqual } from "node:crypto";
import { trustedClientIp } from "~/server/auth/client-ip";
import { logWarn } from "~/server/observability/logger";
import { rateLimit } from "~/server/rate-limit";

const PROXY_FORWARDING_HEADERS = [
  "x-signup-client-ip",
  "x-forwarded-for",
  "x-real-ip",
  "forwarded",
] as const;

const INTERNAL_OPS_WINDOW_MS = 60_000;
const INTERNAL_OPS_MAX_PER_IP = 120;

type InternalAccessState = typeof globalThis & {
  shbsInternalOpsTokenWarned?: boolean;
};

function hasProxyForwardingHeaders(request: Request): boolean {
  return PROXY_FORWARDING_HEADERS.some((name) =>
    Boolean(request.headers.get(name)?.trim()),
  );
}

function buildErrorResponse(
  status: number,
  message: string,
  format: "text" | "json",
  extraHeaders?: Record<string, string>,
): Response {
  const headers: Record<string, string> = {
    "Cache-Control": "private, no-store",
    "X-Content-Type-Options": "nosniff",
    ...extraHeaders,
  };
  if (format === "json") {
    return Response.json({ error: message }, { status, headers });
  }
  return new Response(message, { status, headers });
}

function warnUnsetTokenOnceInProduction(): void {
  if (process.env.NODE_ENV !== "production") return;
  const state = globalThis as InternalAccessState;
  if (state.shbsInternalOpsTokenWarned) return;
  state.shbsInternalOpsTokenWarned = true;
  logWarn("internal-access", "ops_metrics_token_unset", {
    mode: "direct_loopback_only",
  });
}

/** Reset one-time startup warning state (for isolated unit tests). */
export function resetInternalAccessForTest(): void {
  (globalThis as InternalAccessState).shbsInternalOpsTokenWarned = false;
}

/**
 * Centralized guard for `/api/internal/metrics` and `/api/internal/status`.
 *
 * - Enforces bounded per-IP rate limiting before token checks or DB queries.
 * - When `OPS_METRICS_TOKEN` is configured, requires constant-time Bearer auth.
 * - When `OPS_METRICS_TOKEN` is unset in production, emits a one-time warning
 *   and fails closed with 404 whenever any forwarding header is present. Note
 *   that Next.js 16 `base-server.js` populates `x-forwarded-for` from the socket
 *   address even on loopback requests, so production deployments must provision
 *   `OPS_METRICS_TOKEN` (32+ chars) for `/api/internal/status` and `/api/internal/metrics`.
 */
export function checkInternalAccess(
  request: Request,
  options?: { format?: "text" | "json" },
): Response | null {
  const format = options?.format ?? "text";

  const ip = trustedClientIp(request.headers);
  const ipLimit = rateLimit(`internal-ops:ip:${ip}`, {
    max: INTERNAL_OPS_MAX_PER_IP,
    windowMs: INTERNAL_OPS_WINDOW_MS,
  });
  if (!ipLimit.ok) {
    return buildErrorResponse(429, "Too Many Requests", format, {
      "Retry-After": String(
        Math.max(1, Math.ceil(ipLimit.retryAfterMs / 1000)),
      ),
    });
  }

  const expected = process.env.OPS_METRICS_TOKEN?.trim();
  if (!expected) {
    warnUnsetTokenOnceInProduction();
    if (
      process.env.NODE_ENV === "production" &&
      hasProxyForwardingHeaders(request)
    ) {
      return buildErrorResponse(404, "Not Found", format);
    }
    return null;
  }

  const header = request.headers.get("authorization");
  if (!header) {
    return buildErrorResponse(401, "Unauthorized", format);
  }
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  if (!match?.[1]) {
    return buildErrorResponse(401, "Unauthorized", format);
  }
  const providedHash = createHash("sha256").update(match[1], "utf8").digest();
  const expectedHash = createHash("sha256").update(expected, "utf8").digest();
  if (!timingSafeEqual(providedHash, expectedHash)) {
    return buildErrorResponse(401, "Unauthorized", format);
  }
  return null;
}
