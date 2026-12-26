import { createHash } from "node:crypto";
import { trustedClientIp } from "~/server/auth/client-ip";
import { db } from "~/server/db";
import { peekRateLimit, rateLimit } from "~/server/rate-limit";
import { sessionCalendarFeed } from "~/server/session-planning-calendar";
import {
  ShutdownAdmissionClosedError,
  withInFlightRequest,
} from "~/server/shutdown";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const CALENDAR_GLOBAL_MAX = 600;
const CALENDAR_GLOBAL_WINDOW_MS = 60_000;
const CALENDAR_IP_MAX = 60;
const CALENDAR_TOKEN_MAX = 30;
const CALENDAR_WINDOW_MS = 60_000;
const CALENDAR_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

const headers = {
  "Cache-Control": "private, no-store",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "X-Robots-Tag": "noindex, nofollow, noarchive",
};

function throttled(retryAfterMs: number) {
  return new Response("Too many requests.", {
    status: 429,
    headers: {
      ...headers,
      "Retry-After": String(Math.max(1, Math.ceil(retryAfterMs / 1000))),
    },
  });
}

function tokenBucketHash(token: string): string {
  return createHash("sha256").update(token).digest("hex").slice(0, 32);
}

function calendarEtag(calendar: string): string {
  return `"${createHash("sha256").update(calendar).digest("hex").slice(0, 32)}"`;
}

function matchesIfNoneMatch(headerValue: string | null, etag: string): boolean {
  if (!headerValue) return false;
  const normalizedTarget = etag.replace(/^W\//, "");
  return headerValue
    .split(",")
    .map((candidate) => candidate.trim())
    .some(
      (candidate) =>
        candidate === "*" || candidate.replace(/^W\//, "") === normalizedTarget,
    );
}

/** Calendar clients cannot use an interactive sign-in cookie. This opaque read-only
 * capability is validated by the service on every fetch; GET never decides a request. */
export async function GET(
  request: Request,
  context: { params: Promise<{ token: string }> },
) {
  return withInFlightRequest(async () => {
    const ip = trustedClientIp(request.headers);
    const ipLimit = rateLimit(`session-calendar:ip:${ip}`, {
      max: CALENDAR_IP_MAX,
      windowMs: CALENDAR_WINDOW_MS,
    });
    if (!ipLimit.ok) return throttled(ipLimit.retryAfterMs);

    const { token } = await context.params;
    if (!CALENDAR_TOKEN_PATTERN.test(token)) {
      return new Response("Calendar unavailable.", { status: 404, headers });
    }

    const tokenKey = `session-calendar:token:${tokenBucketHash(token)}`;
    // Reject an already-throttled hot token before charging the global quota,
    // without allocating a new entry for unknown/unverified tokens.
    const existingTokenLimit = peekRateLimit(tokenKey, {
      max: CALENDAR_TOKEN_MAX,
      windowMs: CALENDAR_WINDOW_MS,
    });
    if (!existingTokenLimit.ok) return throttled(existingTokenLimit.retryAfterMs);

    // Enforce the global budget before allocating a new per-token bucket so
    // distributed floods with distinct random tokens cannot exhaust the namespace.
    const globalLimit = rateLimit("session-calendar:global", {
      max: CALENDAR_GLOBAL_MAX,
      windowMs: CALENDAR_GLOBAL_WINDOW_MS,
    });
    if (!globalLimit.ok) return throttled(globalLimit.retryAfterMs);

    const tokenLimit = rateLimit(tokenKey, {
      max: CALENDAR_TOKEN_MAX,
      windowMs: CALENDAR_WINDOW_MS,
    });
    if (!tokenLimit.ok) return throttled(tokenLimit.retryAfterMs);

    try {
      const calendar = await sessionCalendarFeed(db, token);
      if (!calendar) return new Response("Calendar unavailable.", { status: 404, headers });
      const etag = calendarEtag(calendar);
      if (matchesIfNoneMatch(request.headers.get("if-none-match"), etag)) {
        return new Response(null, {
          status: 304,
          headers: { ...headers, ETag: etag },
        });
      }
      return new Response(calendar, {
        headers: { ...headers, ETag: etag, "Content-Type": "text/calendar; charset=utf-8", "Content-Disposition": 'inline; filename="tutoring-sessions.ics"' },
      });
    } catch {
      // Never log/reflect a capability, roster identity, database or configuration exception.
      return new Response("Calendar temporarily unavailable.", { status: 503, headers });
    }
  }).catch((error: unknown) => {
    if (error instanceof ShutdownAdmissionClosedError) {
      return new Response("Calendar temporarily unavailable.", {
        status: 503,
        headers,
      });
    }
    throw error;
  });
}
