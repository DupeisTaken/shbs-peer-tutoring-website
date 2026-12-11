import { TRPC_BATCH_OPTIONS } from "~/lib/trpc-batch";
import { readBoundedRequestBody } from "~/server/bounded-request-body";
import { isHealthProbeRequest } from "~/server/health-probe";
import { logWarn } from "./observability/logger";
import {
  recordIngressRejection,
  setIngressInFlight,
} from "./observability/metrics";
import { rateLimit } from "~/server/rate-limit";
import { withInFlightRequest } from "./shutdown";
import {
  SignupRetry,
  signupBurst,
  signupNetwork,
  type SignupLane,
} from "./signup-admission";

const TRPC_UNAUTH_BURST_WINDOW_MS = 60_000;
const TRPC_UNAUTH_BURST_MAX_PER_IP = 240;
const TRPC_UNAUTH_BURST_MAX_GLOBAL = 1_200;

export function signupLane(path: string): SignupLane | null {
  if (
    [
      "tutee.requestSignup",
      "tutee.submitSurvey",
      "tutee.resendSurvey",
      "viewer.start",
      "crew.submitApplication",
      "crew.requestStatus",
      "program.verifySignupCaptcha",
      "accountInvitation.email",
      "accountInvitation.sendVerification",
      "accountInvitation.fromSurvey",
      "registration.sendEmailCode",
      "application.submit",
      "tuteeHistory.startAccount",
    ].includes(path)
  )
    return "mail";
  if (
    [
      "tutee.confirmSurvey",
      "tutee.inspectSurvey",
      "tutee.signupReceipt",
      "studentWorkflow.inspectSignupAppeal",
      "studentWorkflow.appealSignup",
      "accountInvitation.review",
      "accountInvitation.enter",
      "accountInvitation.verify",
      "accountInvitation.verifySurvey",
      "accountInvitation.complete",
      "registration.check",
      "registration.verifyEmail",
      "registration.complete",
      "viewer.verify",
      "viewer.complete",
      "crew.verifyApplication",
      "tuteeHistory.verifyAccount",
      "tuteeHistory.completeAccount",
    ].includes(path)
  )
    return "complete";
  if (
    [
      "tutee.signupOptions",
      "tutee.surveyPolicy",
      "tutee.policy",
      "program.profilePolicy",
      "program.nameFieldPolicy",
      "program.features",
      "program.captchaPublic",
      "crew.applicationStatus",
      "accountInvitation.inspect",
      "application.options",
      "application.policy",
      "studentWorkflow.policyStatus",
      "i18n.languages",
    ].includes(path)
  )
    return "read";
  return null;
}

// Kept ahead of tRPC parsing and auth(). Separate concurrency pools keep public signup
// and unauthenticated traffic spikes from starving authenticated staff traffic, and
// /api/trpc/health stays exempt.
const SESSION_COOKIE_RE =
  /(?:^|;\s*)(?:__Secure-)?authjs\.session-token(?:\.\d+)?=/;
const AUTH_IN_FLIGHT_MAX = 32;
const PUBLIC_IN_FLIGHT_MAX = 32;
const SATURATION_WARN_INTERVAL_MS = 10_000;

export interface IngressStats {
  authInFlight: number;
  authMax: number;
  publicInFlight: number;
  publicMax: number;
  rejections: {
    auth: number;
    public: number;
    other: number;
  };
}

type IngressState = typeof globalThis & {
  shbsIngressAuthInFlight?: number;
  shbsIngressPublicInFlight?: number;
  shbsIngressAuthRejections?: number;
  shbsIngressPublicRejections?: number;
  shbsIngressOtherRejections?: number;
  shbsIngressLastSatWarnAt?: number;
};

function getIngressState(): IngressState {
  return globalThis;
}

export function getIngressStats(): IngressStats {
  const s = getIngressState();
  return {
    authInFlight: s.shbsIngressAuthInFlight ?? 0,
    authMax: AUTH_IN_FLIGHT_MAX,
    publicInFlight: s.shbsIngressPublicInFlight ?? 0,
    publicMax: PUBLIC_IN_FLIGHT_MAX,
    rejections: {
      auth: s.shbsIngressAuthRejections ?? 0,
      public: s.shbsIngressPublicRejections ?? 0,
      other: s.shbsIngressOtherRejections ?? 0,
    },
  };
}

export async function signupIngress(
  req: Request,
  handle: (request: Request) => Promise<Response>,
): Promise<Response> {
  const s = getIngressState();
  const reject = (
    status: number,
    message: string,
    retry = 60,
    pool: "auth" | "public" | "unknown" = "unknown",
  ) => {
    recordIngressRejection(pool, status);
    if (pool === "auth") {
      s.shbsIngressAuthRejections = (s.shbsIngressAuthRejections ?? 0) + 1;
    } else if (pool === "public") {
      s.shbsIngressPublicRejections = (s.shbsIngressPublicRejections ?? 0) + 1;
    } else {
      s.shbsIngressOtherRejections = (s.shbsIngressOtherRejections ?? 0) + 1;
    }
    if (status === 429) {
      const now = Date.now();
      if (now - (s.shbsIngressLastSatWarnAt ?? 0) >= SATURATION_WARN_INTERVAL_MS) {
        s.shbsIngressLastSatWarnAt = now;
        logWarn("ingress", "rate_limited", {
          pool,
          status,
          retryAfterSeconds: retry,
          authInFlight: s.shbsIngressAuthInFlight ?? 0,
          publicInFlight: s.shbsIngressPublicInFlight ?? 0,
        });
      }
    }
    // Match tRPC's SuperJSON error envelope so browser clients retain translated codes.
    const error = { error: { json: { message, code: status === 429 ? -32029 : -32600,
      data: { code: status === 429 ? "TOO_MANY_REQUESTS" : "BAD_REQUEST", httpStatus: status, retryAfterSeconds: retry } } } };
    return Response.json(
      new URL(req.url).searchParams.get("batch") === "1" && req.headers.get("trpc-accept") !== "application/jsonl" && req.headers.get("accept") !== "application/jsonl" ? [error] : error,
      {
        status,
        headers: { "Retry-After": String(retry), "Cache-Control": "no-store" },
      },
    );
  };
  const url = new URL(req.url);
  if (url.search.length > 32_768) return reject(413, "Request too large");
  let paths: string[];
  try {
    paths = decodeURIComponent(
      url.pathname.split("/api/trpc/")[1] ?? "",
    ).split(",");
  } catch (error) {
    if (error instanceof URIError) return reject(400, "Invalid path");
    throw error;
  }
  // Bodyless GET health probes bypass global concurrency caps and shutdown in-flight
  // tracking so liveness/readiness checks return 503 immediately during shutdown
  // without blocking drain.
  if (isHealthProbeRequest(req)) {
    return handle(req);
  }
  return withInFlightRequest(async () => {
    if (paths.length > TRPC_BATCH_OPTIONS.maxItems)
      return reject(413, "Too many batched operations");
    const lanes = paths.map(signupLane);
    const hasSessionCookie = SESSION_COOKIE_RE.test(
      req.headers.get("cookie") ?? "",
    );
    const publicRequest = lanes.some(Boolean) || !hasSessionCookie;
    const pool = publicRequest ? "public" : "auth";
    if (publicRequest) {
      if ((s.shbsIngressPublicInFlight ?? 0) >= PUBLIC_IN_FLIGHT_MAX)
        return reject(429, "SIGNUP_RETRY", 5, "public");
      s.shbsIngressPublicInFlight = (s.shbsIngressPublicInFlight ?? 0) + 1;
      setIngressInFlight("public", s.shbsIngressPublicInFlight);
    } else {
      if ((s.shbsIngressAuthInFlight ?? 0) >= AUTH_IN_FLIGHT_MAX)
        return reject(429, "SIGNUP_RETRY", 5, "auth");
      s.shbsIngressAuthInFlight = (s.shbsIngressAuthInFlight ?? 0) + 1;
      setIngressInFlight("auth", s.shbsIngressAuthInFlight);
    }
    try {
      // Count every public operation, including malformed JSON/input, and mixed batches.
      const network = signupNetwork(req.headers);
      let countedSignupLane = false;
      for (const lane of lanes) {
        if (lane) {
          countedSignupLane = true;
          signupBurst(lane, network);
        }
      }
      // Also bound unauthenticated traffic hitting non-signup tRPC paths (e.g.
      // probing protected/unknown procedures) before JSON parsing or auth().
      if (!hasSessionCookie && !countedSignupLane) {
        const ipLimit = rateLimit(`trpc-unauth:ip:${network}`, {
          max: TRPC_UNAUTH_BURST_MAX_PER_IP,
          windowMs: TRPC_UNAUTH_BURST_WINDOW_MS,
        });
        if (!ipLimit.ok) {
          return reject(
            429,
            "SIGNUP_RETRY",
            Math.max(1, Math.ceil(ipLimit.retryAfterMs / 1000)),
            pool,
          );
        }
        const globalLimit = rateLimit("trpc-unauth:global", {
          max: TRPC_UNAUTH_BURST_MAX_GLOBAL,
          windowMs: TRPC_UNAUTH_BURST_WINDOW_MS,
        });
        if (!globalLimit.ok) {
          return reject(
            429,
            "SIGNUP_RETRY",
            Math.max(1, Math.ceil(globalLimit.retryAfterMs / 1000)),
            pool,
          );
        }
      }
      // Record-transfer accepts 5 MiB plus JSON escaping/base64 overhead.
      const maxBytes = publicRequest ? 32_768 : 32 * 1_048_576;
      if (Number(req.headers.get("content-length")) > maxBytes)
        return reject(413, "Request too large", 60, pool);
      let guarded = req;
      if (req.body) {
        const bodyResult = await readBoundedRequestBody(req, { maxBytes });
        if (bodyResult.status === "too_large")
          return reject(413, "Request too large", 60, pool);
        if (bodyResult.status === "timeout")
          return reject(408, "Request timed out", 60, pool);
        if (bodyResult.status === "invalid")
          return reject(400, "Invalid request body", 60, pool);
        // Next can proxy its Request; Undici's copy constructor reads private state
        // through that proxy and fails. Rebuild from the public HTTP properties.
        guarded = new Request(req.url, {
          method: req.method,
          headers: req.headers,
          signal: req.signal,
          body: new Uint8Array(bodyResult.body),
        });
      }
      return await handle(guarded);
    } catch (error) {
      const cause: unknown = error instanceof Error ? error.cause : null;
      if (cause instanceof SignupRetry)
        return reject(429, "SIGNUP_RETRY", cause.retryAfterSeconds, pool);
      if (error instanceof URIError)
        return reject(400, "Invalid path", 60, pool);
      throw error;
    } finally {
      if (publicRequest) {
        s.shbsIngressPublicInFlight = Math.max(
          0,
          (s.shbsIngressPublicInFlight ?? 1) - 1,
        );
        setIngressInFlight("public", s.shbsIngressPublicInFlight);
      } else {
        s.shbsIngressAuthInFlight = Math.max(
          0,
          (s.shbsIngressAuthInFlight ?? 1) - 1,
        );
        setIngressInFlight("auth", s.shbsIngressAuthInFlight);
      }
    }
  });
}
