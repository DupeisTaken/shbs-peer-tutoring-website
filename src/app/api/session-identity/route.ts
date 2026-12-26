import { createHash } from "node:crypto";
import { auth } from "~/server/auth";
import { trustedClientIp } from "~/server/auth/client-ip";
import { sessionIdentity } from "~/lib/session-identity";
import { rateLimit } from "~/server/rate-limit";
import {
  ShutdownAdmissionClosedError,
  withInFlightRequest,
} from "~/server/shutdown";

const IDENTITY_WINDOW_MS = 60_000;
// Match campus shared-NAT headroom of `/api/schedule-fingerprint` and `/api/schedule-events`.
const IDENTITY_MAX_PER_IP = 600;
const IDENTITY_MAX_GLOBAL = 2_400;
const IDENTITY_BASE_HEADERS = {
  "Cache-Control": "private, no-store",
  Vary: "Cookie, Sec-Fetch-Site",
  "X-Content-Type-Options": "nosniff",
} as const;

function isDisallowedFetchSite(request?: Request): boolean {
  const site = request?.headers.get("sec-fetch-site")?.trim().toLowerCase();
  return site === "cross-site" || site === "same-site";
}

function identityEtag(identity: string): string {
  return `"${createHash("sha256").update(identity).digest("hex").slice(0, 12)}"`;
}

function etagMatches(ifNoneMatch: string | null, etag: string): boolean {
  if (!ifNoneMatch) return false;
  const trimmed = ifNoneMatch.trim();
  if (trimmed === "*") return true;
  const normalize = (tag: string) => tag.trim().replace(/^W\//, "");
  const expected = normalize(etag);
  return trimmed.split(",").some((candidate) => normalize(candidate) === expected);
}

function throttledIdentityResponse(retryAfterMs: number): Response {
  return new Response(null, {
    status: 429,
    headers: {
      ...IDENTITY_BASE_HEADERS,
      "Retry-After": String(Math.max(1, Math.ceil(retryAfterMs / 1000))),
    },
  });
}

/** Identity checks must be read-only: an in-flight /api/auth/session response can
 * renew an old JWT cookie after a concurrent sign-out has already cleared it. */
export async function GET(request?: Request) {
  return withInFlightRequest(async () => {
    if (isDisallowedFetchSite(request)) {
      return new Response(null, { status: 403, headers: IDENTITY_BASE_HEADERS });
    }

    const ip = trustedClientIp(request?.headers);
    const ipLimit = rateLimit(`live-poll:identity:ip:${ip}`, {
      max: IDENTITY_MAX_PER_IP,
      windowMs: IDENTITY_WINDOW_MS,
    });
    if (!ipLimit.ok) return throttledIdentityResponse(ipLimit.retryAfterMs);

    const globalLimit = rateLimit("live-poll:identity:global", {
      max: IDENTITY_MAX_GLOBAL,
      windowMs: IDENTITY_WINDOW_MS,
    });
    if (!globalLimit.ok) {
      return throttledIdentityResponse(globalLimit.retryAfterMs);
    }

    const identity = sessionIdentity(await auth());
    const etag = identityEtag(identity);
    const headers = {
      ...IDENTITY_BASE_HEADERS,
      ETag: etag,
    };
    if (
      request &&
      etagMatches(request.headers.get("if-none-match"), etag)
    ) {
      return new Response(null, { status: 304, headers });
    }
    return Response.json({ identity }, { headers });
  }).catch((error: unknown) => {
    if (error instanceof ShutdownAdmissionClosedError) {
      return Response.json(
        { error: "Service shutting down" },
        {
          status: 503,
          headers: {
            "Cache-Control": "private, no-store",
            "X-Content-Type-Options": "nosniff",
          },
        },
      );
    }
    throw error;
  });
}
