import { trustedClientIp } from "~/server/auth/client-ip";
import { readBoundedRequestBody } from "~/server/bounded-request-body";
import {
  appealBody,
  requestAppealStatus,
  submitRequestAppeal,
} from "~/server/email/request-appeal";
import {
  REQUEST_APPEAL_TOKEN_MAX,
  verifyRequestAppealToken,
} from "~/server/email/request-appeal-token";
import { emailOrigin } from "~/server/email/urls";
import { rateLimit } from "~/server/rate-limit";
import {
  ShutdownAdmissionClosedError,
  withInFlightRequest,
} from "~/server/shutdown";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const MAX_BODY_BYTES = 12_000;
const headers = {
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
};
const invalid = (status = 400) =>
  Response.json({ status: "invalid" }, { status, headers });
const unavailable = () =>
  Response.json({ status: "unavailable" }, { status: 503, headers });
function admitIp(request: Request) {
  const limit = rateLimit(
    `request-appeal:ip:${trustedClientIp(request.headers)}`,
    { max: 60, windowMs: 60_000 },
  );
  return limit.ok
    ? { status: "ready" as const }
    : {
        status: "throttled" as const,
        retryAfter: Math.max(1, Math.ceil(limit.retryAfterMs / 1000)),
      };
}
function admit(token: string) {
  if (!token || token.length > REQUEST_APPEAL_TOKEN_MAX)
    return { status: "invalid" as const };
  const id = verifyRequestAppealToken(token);
  if (!id) return { status: "invalid" as const };
  // Process-local bursts bound database reads; one immutable appeal per flag is
  // the durable cross-replica accepted-write limit. Check per-token before global
  // so one valid token cannot exhaust the global pool. Invalid tokens allocate no key.
  const local = rateLimit(`request-appeal:${id}`, { max: 30, windowMs: 60_000 });
  const global = local.ok
    ? rateLimit("request-appeal:global", { max: 600, windowMs: 60_000 })
    : local;
  return global.ok
    ? { status: "ready" as const }
    : {
        status: "throttled" as const,
        retryAfter: Math.max(1, Math.ceil(global.retryAfterMs / 1000)),
      };
}
function refused(admission: ReturnType<typeof admit>) {
  return admission.status === "throttled"
    ? Response.json(
        { status: "throttled" },
        {
          status: 429,
          headers: { ...headers, "Retry-After": String(admission.retryAfter) },
        },
      )
    : invalid();
}
/** Mail-scanner GETs only read a narrow capability projection. */
export async function GET(request: Request) {
  return withInFlightRequest(async () => {
    try {
      const ipAdmission = admitIp(request);
      if (ipAdmission.status !== "ready") return refused(ipAdmission);
      const token = new URL(request.url).searchParams.get("token") ?? "";
      const admission = admit(token);
      if (admission.status !== "ready") return refused(admission);
      return Response.json(await requestAppealStatus(token), { headers });
    } catch {
      return unavailable();
    }
  }).catch((error: unknown) => {
    if (error instanceof ShutdownAdmissionClosedError) return unavailable();
    throw error;
  });
}
export async function POST(request: Request) {
  return withInFlightRequest(async () => {
    try {
      const ipAdmission = admitIp(request);
      if (ipAdmission.status !== "ready") return refused(ipAdmission);
      const rawFetchSite = request.headers.get("sec-fetch-site");
      if (
        rawFetchSite !== null &&
        rawFetchSite.trim().toLowerCase() !== "same-origin"
      )
        return invalid(403);
      if (request.headers.get("origin") !== emailOrigin()) return invalid(403);
      if (
        request.headers
          .get("content-type")
          ?.split(";")[0]
          ?.trim()
          .toLowerCase() !== "application/json"
      )
        return invalid(415);
      const bodyResult = await readBoundedRequestBody(request, {
        maxBytes: MAX_BODY_BYTES,
      });
      if (bodyResult.status === "too_large") return invalid(413);
      if (bodyResult.status === "timeout") return invalid(408);
      if (bodyResult.status === "invalid") return invalid();
      let input: unknown;
      try {
        input = JSON.parse(bodyResult.body.toString("utf8"));
      } catch {
        return invalid();
      }
      if (!input || typeof input !== "object" || Array.isArray(input))
        return invalid();
      const { token, body } = input as Record<string, unknown>;
      if (typeof token !== "string") return invalid();
      const admission = admit(token);
      if (admission.status !== "ready") return refused(admission);
      const parsed = appealBody.safeParse(body);
      if (!parsed.success) return invalid();
      return Response.json(await submitRequestAppeal(token, parsed.data), {
        headers,
      });
    } catch {
      return unavailable();
    }
  }).catch((error: unknown) => {
    if (error instanceof ShutdownAdmissionClosedError) return unavailable();
    throw error;
  });
}
