import { trustedClientIp } from "~/server/auth/client-ip";
import { readBoundedRequestBody } from "~/server/bounded-request-body";
import {
  getUnsubscribeStatus,
  isValidUnsubscribeCategoryList,
  unsubscribeFromEmail,
} from "~/server/email/unsubscribe";
import {
  MAX_UNSUBSCRIBE_TOKEN_LENGTH,
  verifyUnsubscribeToken,
} from "~/server/email/unsubscribe-token";
import { emailOrigin } from "~/server/email/urls";
import { rateLimit } from "~/server/rate-limit";
import {
  ShutdownAdmissionClosedError,
  withInFlightRequest,
} from "~/server/shutdown";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const MAX_BODY_BYTES = 2048;
const UNSUBSCRIBE_GLOBAL_MAX = 600;
const UNSUBSCRIBE_GLOBAL_WINDOW_MS = 60_000;
const UNSUBSCRIBE_IP_MAX = 60;
const UNSUBSCRIBE_TOKEN_MAX = 20;
const UNSUBSCRIBE_WINDOW_MS = 15 * 60_000;

const headers = {
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
};
const invalid = (status = 400) =>
  Response.json({ status: "invalid" }, { status, headers });
const unavailable = () =>
  Response.json({ status: "unavailable" }, { status: 503, headers });
const throttled = (retryAfterMs: number) =>
  Response.json(
    { status: "rate_limited" },
    {
      status: 429,
      headers: {
        ...headers,
        "Retry-After": String(Math.max(1, Math.ceil(retryAfterMs / 1000))),
      },
    },
  );

function enforceIpRateLimit(request: Request): Response | null {
  const ip = trustedClientIp(request.headers);
  const ipLimit = rateLimit(`unsubscribe:ip:${ip}`, {
    max: UNSUBSCRIBE_IP_MAX,
    windowMs: UNSUBSCRIBE_WINDOW_MS,
  });
  if (!ipLimit.ok) return throttled(ipLimit.retryAfterMs);
  return null;
}

function enforceGlobalRateLimit(): Response | null {
  const globalLimit = rateLimit("unsubscribe:global", {
    max: UNSUBSCRIBE_GLOBAL_MAX,
    windowMs: UNSUBSCRIBE_GLOBAL_WINDOW_MS,
  });
  if (!globalLimit.ok) return throttled(globalLimit.retryAfterMs);
  return null;
}

function enforceTokenRateLimit(deliveryId: string): Response | null {
  const tokenLimit = rateLimit(`unsubscribe:token:${deliveryId}`, {
    max: UNSUBSCRIBE_TOKEN_MAX,
    windowMs: UNSUBSCRIBE_WINDOW_MS,
  });
  if (!tokenLimit.ok) return throttled(tokenLimit.retryAfterMs);
  return null;
}

export async function GET(request: Request) {
  return withInFlightRequest(async () => {
    const ipLimited = enforceIpRateLimit(request);
    if (ipLimited) return ipLimited;

    const token = new URL(request.url).searchParams.get("token") ?? "";
    if (!token || token.length > MAX_UNSUBSCRIBE_TOKEN_LENGTH) return invalid();

    try {
      const deliveryId = verifyUnsubscribeToken(token);
      if (!deliveryId) return invalid();

      const tokenLimited = enforceTokenRateLimit(deliveryId);
      if (tokenLimited) return tokenLimited;

      const globalLimited = enforceGlobalRateLimit();
      if (globalLimited) return globalLimited;

      return Response.json(await getUnsubscribeStatus(token), { headers });
    } catch {
      return unavailable();
    }
  }).catch((error: unknown) => {
    if (error instanceof ShutdownAdmissionClosedError) return unavailable();
    throw error;
  });
}

/** Browser confirmation is intentional: GET and mail-scanner visits never change preferences. */
export async function POST(request: Request) {
  return withInFlightRequest(async () => {
    const ipLimited = enforceIpRateLimit(request);
    if (ipLimited) return ipLimited;

    try {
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
      // Bound the stream as well as Content-Length, which is absent for chunked requests.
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
      const { token, scope, categories } = input as Record<string, unknown>;
      const validScope =
        scope === "category" || scope === "all" || scope === "selected";
      const selectedCategories =
        scope === "selected" && isValidUnsubscribeCategoryList(categories)
          ? categories
          : null;
      if (
        typeof token !== "string" ||
        !token ||
        token.length > MAX_UNSUBSCRIBE_TOKEN_LENGTH ||
        !validScope ||
        (scope === "selected" && !selectedCategories) ||
        (scope !== "selected" && categories !== undefined)
      )
        return invalid();

      const deliveryId = verifyUnsubscribeToken(token);
      if (!deliveryId) return invalid();

      const tokenLimited = enforceTokenRateLimit(deliveryId);
      if (tokenLimited) return tokenLimited;

      const globalLimited = enforceGlobalRateLimit();
      if (globalLimited) return globalLimited;

      const result =
        scope === "selected"
          ? await unsubscribeFromEmail(token, "selected", selectedCategories!)
          : await unsubscribeFromEmail(token, scope);
      return Response.json(result, { headers });
    } catch {
      // Do not reflect tokens, addresses, connection errors or secret configuration to callers.
      return unavailable();
    }
  }).catch((error: unknown) => {
    if (error instanceof ShutdownAdmissionClosedError) return unavailable();
    throw error;
  });
}
