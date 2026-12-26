import { TRPCError } from "@trpc/server";
import { auth } from "~/server/auth";
import { trustedClientIp } from "~/server/auth/client-ip";
import {
  hasSessionCookie,
  readRequestSessionToken,
} from "~/server/auth/request-token";
import { db } from "~/server/db";
import { rateLimit } from "~/server/rate-limit";
import {
  ShutdownAdmissionClosedError,
  withInFlightRequest,
} from "~/server/shutdown";
import {
  readSchedulePollFingerprint,
  type SchedulePollFingerprint,
} from "~/server/session-planning/poll-fingerprint";

const FP_WINDOW_MS = 60_000;
// A school shares one public IP; keep per-IP headroom for fallback polling while
// per-user and authenticated-global limits still bound individual and aggregate load.
const FP_MAX_PER_IP = 600;
const FP_MAX_GLOBAL = 2_400;
const FP_MAX_PER_USER = 60;
const FP_BASE_HEADERS = {
  "Cache-Control": "private, no-store",
  Vary: "Cookie, Sec-Fetch-Site",
  "X-Content-Type-Options": "nosniff",
} as const;

function isDisallowedFetchSite(request: Request): boolean {
  const site = request.headers.get("sec-fetch-site")?.trim().toLowerCase();
  return site === "cross-site" || site === "same-site";
}

function throttledFingerprintResponse(retryAfterMs: number): Response {
  return new Response(null, {
    status: 429,
    headers: {
      ...FP_BASE_HEADERS,
      "Retry-After": String(Math.max(1, Math.ceil(retryAfterMs / 1000))),
    },
  });
}

function fingerprintEtag(fp: SchedulePollFingerprint): string {
  return `"${fp.agenda}.${fp.calendar}.${fp.interviews ?? ""}.${fp.meetings ?? ""}"`;
}

function etagMatches(ifNoneMatch: string | null, etag: string): boolean {
  if (!ifNoneMatch) return false;
  const trimmed = ifNoneMatch.trim();
  if (trimmed === "*") return true;
  const normalize = (tag: string) => tag.trim().replace(/^W\//, "");
  const expected = normalize(etag);
  return trimmed.split(",").some((candidate) => normalize(candidate) === expected);
}

/**
 * Ultra-lightweight schedule revision fingerprint endpoint with HTTP ETag / 304 Not Modified.
 * Unchanged polls return a 0-byte 304 body while still running full fail-closed live auth,
 * historyAccessRevision, and role checks inside one single-SQL materialized CTE.
 */
export async function GET(request: Request) {
  return withInFlightRequest(async () => {
    if (isDisallowedFetchSite(request)) {
      return new Response(null, { status: 403, headers: FP_BASE_HEADERS });
    }

    const ip = trustedClientIp(request.headers);
    const ipLimit = rateLimit(`live-poll:fp:ip:${ip}`, {
      max: FP_MAX_PER_IP,
      windowMs: FP_WINDOW_MS,
    });
    if (!ipLimit.ok) return throttledFingerprintResponse(ipLimit.retryAfterMs);

    let actor:
      | {
          id: string;
          tutorId?: string | null;
          historyAccessRevision?: number | null;
          sessionVersion?: number | null;
          authTime?: unknown;
          requireAuthTime?: boolean;
        }
      | null = null;
    if (hasSessionCookie(request)) {
      const token = await readRequestSessionToken(request);
      if (!token?.sub || !Number.isSafeInteger(token.sessionVersion)) {
        return new Response(null, { status: 401, headers: FP_BASE_HEADERS });
      }
      actor = {
        id: token.sub,
        tutorId: token.tutorId ?? null,
        historyAccessRevision: token.historyAccessRevision ?? 0,
        sessionVersion: token.sessionVersion,
        authTime: token.authTime,
        requireAuthTime: true,
      };
    } else {
      const session = await auth();
      if (!session?.user) {
        return new Response(null, { status: 401, headers: FP_BASE_HEADERS });
      }
      actor = {
        id: session.user.id,
        tutorId: session.tutorId,
        historyAccessRevision: session.historyAccessRevision,
      };
    }
    const userLimit = rateLimit(`live-poll:fp:user:${actor.id}`, {
      max: FP_MAX_PER_USER,
      windowMs: FP_WINDOW_MS,
    });
    if (!userLimit.ok) {
      return throttledFingerprintResponse(userLimit.retryAfterMs);
    }
    // Charge global poll capacity only after session auth succeeds so unauthenticated
    // cookie-less traffic cannot starve signed-in schedule polling.
    const globalLimit = rateLimit("live-poll:fp:global", {
      max: FP_MAX_GLOBAL,
      windowMs: FP_WINDOW_MS,
    });
    if (!globalLimit.ok) {
      return throttledFingerprintResponse(globalLimit.retryAfterMs);
    }

    const { searchParams } = new URL(request.url);
    const roleParam = searchParams.get("role");
    if (roleParam !== "tutor" && roleParam !== "tutee") {
      return Response.json(
        { error: "Invalid role." },
        { status: 400, headers: FP_BASE_HEADERS },
      );
    }
    try {
      const fp = await readSchedulePollFingerprint(db, actor, {
        role: roleParam,
        includeRecurringSchedule: searchParams.get("r") === "1",
        includeInterviews: searchParams.get("i") === "1",
        includeMeetings: searchParams.get("m") === "1",
      });
      const etag = fingerprintEtag(fp);
      const headers = {
        ...FP_BASE_HEADERS,
        ETag: etag,
      };
      if (etagMatches(request.headers.get("if-none-match"), etag)) {
        return new Response(null, { status: 304, headers });
      }
      return Response.json(
        {
          a: fp.agenda,
          c: fp.calendar,
          ...(fp.interviews !== undefined ? { i: fp.interviews } : {}),
          ...(fp.meetings !== undefined ? { m: fp.meetings } : {}),
        },
        { headers },
      );
    } catch (error) {
      if (error instanceof TRPCError) {
        const status =
          error.code === "UNAUTHORIZED"
            ? 401
            : error.code === "FORBIDDEN"
              ? 403
              : 400;
        return new Response(null, { status, headers: FP_BASE_HEADERS });
      }
      throw error;
    }
  }).catch((error: unknown) => {
    if (error instanceof ShutdownAdmissionClosedError) {
      return new Response(null, {
        status: 503,
        headers: { "Cache-Control": "private, no-store" },
      });
    }
    throw error;
  });
}
