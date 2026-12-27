import { getToken } from "next-auth/jwt";
import { TRPC_BATCH_OPTIONS } from "~/lib/trpc-batch";
import { isSessionAbsoluteExpired } from "~/server/auth/config";
import { shouldUseSecureCookiePrefix } from "~/server/auth/pending-two-factor";
import {
  configuredAuthSecrets,
  extractSessionCookieCandidates,
  isSecureSessionCookieName,
  type SessionCookieCandidate,
} from "~/server/auth/session-cookies";
import { toResponseBytes } from "~/server/binary-body";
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

export const DEFAULT_TRPC_MAX_BODY_BYTES = 32_768;
export const MEDIUM_TRPC_MAX_BODY_BYTES = 2 * 1_048_576;
export const RECORD_TRANSFER_MAX_BODY_BYTES = 10 * 1_048_576;

/** Single-procedure verified-auth paths that accept 5 MiB transfer archives + JSON/SuperJSON overhead,
 * capped at 10 MiB (10,485,760 bytes) at app ingress (Caddy enforces a stricter decimal 10MB = 10,000,000-byte proxy ceiling). */
export const RECORD_TRANSFER_BODY_PATHS: ReadonlySet<string> = new Set([
  "recordTransfer.preview",
  "recordTransfer.import",
]);

/** Verified-auth CMS, bulk-import, and editable-policy procedures that legitimately exceed 32 KiB. */
export const EXTENDED_AUTH_BODY_PATHS: ReadonlySet<string> = new Set([
  "admin.importCourseGroups",
  "admin.importSubjects",
  "admin.upsertPolicy",
  "historicalAcademics.preview",
  "historicalAcademics.correctBatch",
  "home.setLayout",
  "home.createNews",
  "home.setNewsTranslation",
  "home.createSection",
  "home.setSectionTranslation",
  "home.setContent",
  "localization.setString",
]);

export interface VerifiedIngressSession {
  userId: string;
  role: string;
  canTranslate: boolean;
}

const ELEVATED_INGRESS_ROLES: ReadonlySet<string> = new Set([
  "HEAD",
  "ADMIN",
  "COORDINATOR",
]);

const RECORD_TRANSFER_INGRESS_ROLES: ReadonlySet<string> = new Set([
  "HEAD",
  "ADMIN",
]);

/** Extended-body procedures accessible to assigned translators (`canTranslate`) as well as elevated staff. */
const TRANSLATOR_EXTENDED_BODY_PATHS: ReadonlySet<string> = new Set([
  "home.setNewsTranslation",
  "home.setSectionTranslation",
  "home.setContent",
  "localization.setString",
]);

export function canAcquireLargeTransferSlot(
  session: VerifiedIngressSession | null | undefined,
): boolean {
  return Boolean(session && RECORD_TRANSFER_INGRESS_ROLES.has(session.role));
}

function canUseExtendedBodyPath(
  path: string,
  session: VerifiedIngressSession,
): boolean {
  if (!EXTENDED_AUTH_BODY_PATHS.has(path)) return false;
  if (ELEVATED_INGRESS_ROLES.has(session.role)) return true;
  return session.canTranslate && TRANSLATOR_EXTENDED_BODY_PATHS.has(path);
}

export function ingressMaxBodyBytes(
  paths: readonly string[],
  session: boolean | VerifiedIngressSession | null,
): number {
  const verified: VerifiedIngressSession | null =
    typeof session === "boolean"
      ? session
        ? { userId: "", role: "ADMIN", canTranslate: true }
        : null
      : session;
  if (!verified || paths.length === 0) {
    return DEFAULT_TRPC_MAX_BODY_BYTES;
  }
  if (paths.some((p) => !p || signupLane(p) !== null)) {
    return DEFAULT_TRPC_MAX_BODY_BYTES;
  }
  const singlePath = paths.length === 1 ? paths[0] : undefined;
  if (singlePath !== undefined && RECORD_TRANSFER_BODY_PATHS.has(singlePath)) {
    return canAcquireLargeTransferSlot(verified)
      ? RECORD_TRANSFER_MAX_BODY_BYTES
      : DEFAULT_TRPC_MAX_BODY_BYTES;
  }
  if (paths.every((p) => canUseExtendedBodyPath(p, verified))) {
    return MEDIUM_TRPC_MAX_BODY_BYTES;
  }
  return DEFAULT_TRPC_MAX_BODY_BYTES;
}

/** Shared read-only app-chrome/config procedures routinely batched alongside
 * authenticated queries; verified sessions retain auth-pool isolation on these
 * without widening pre-rate-limit cookie verification onto pure public-signup reads. */
const SHARED_CONFIG_READ_PATHS: ReadonlySet<string> = new Set([
  "program.profilePolicy",
  "program.nameFieldPolicy",
  "program.features",
  "studentWorkflow.policyStatus",
  "i18n.languages",
]);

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
      "tutee.signupBootstrap",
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
// /api/trpc/health stays exempt. Session cookies are cryptographically verified via
// Auth.js JWT decryption before entering the auth pool, bypassing unauthenticated
// rate limits, or unlocking larger procedure-scoped body caps.
const AUTH_IN_FLIGHT_MAX = 32;
export const MAX_AUTH_IN_FLIGHT_PER_USER = 6;
const PUBLIC_IN_FLIGHT_MAX = 32;
export const LARGE_TRANSFER_IN_FLIGHT_MAX = 1;
const TRPC_AUTH_OP_WINDOW_MS = 60_000;
export const TRPC_AUTH_MAX_OPS_PER_USER = 600;
const SATURATION_WARN_INTERVAL_MS = 10_000;

async function verifySessionCookieCandidates(
  candidates: readonly SessionCookieCandidate[],
): Promise<VerifiedIngressSession | null> {
  const secrets = configuredAuthSecrets();
  if (secrets.length === 0) return null;
  const secret = secrets.length === 1 ? secrets[0]! : secrets;
  const requireSecure = shouldUseSecureCookiePrefix();
  for (const candidate of candidates) {
    if (requireSecure && !isSecureSessionCookieName(candidate.cookieName)) {
      continue;
    }
    try {
      const token = await getToken({
        req: { headers: new Headers({ cookie: candidate.cookieHeader }) },
        cookieName: candidate.cookieName,
        secret,
      });
      if (
        token &&
        typeof token.sub === "string" &&
        token.sub.length > 0 &&
        !isSessionAbsoluteExpired(token.authTime, token.role)
      ) {
        const role = typeof token.role === "string" ? token.role : "";
        const suspended = Boolean(token.suspended);
        return {
          userId: token.sub,
          role: suspended ? "" : role,
          canTranslate:
            !suspended && role !== "VIEWER" && Boolean(token.canTranslate),
        };
      }
    } catch {
      // Fail closed on decryption/format errors and check any remaining namespace.
    }
  }
  return null;
}

/**
 * Cryptographically verifies whether a `Cookie` header carries a valid,
 * non-expired Auth.js session JWT (single or chunked) with a non-empty subject.
 * Fails closed when no signing secret is configured or decryption fails.
 */
export async function hasVerifiedSessionCookie(
  cookieHeader: string | null,
): Promise<boolean> {
  const candidates = extractSessionCookieCandidates(cookieHeader);
  if (!candidates) return false;
  return (await verifySessionCookieCandidates(candidates)) !== null;
}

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
  shbsIngressAuthInFlightByUser?: Map<string, number>;
  shbsIngressPublicInFlight?: number;
  shbsIngressLargeTransferInFlight?: number;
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
    const hasNonSignupOp = lanes.some((lane) => lane === null);
    // Keep pure public-signup routes (mail, complete, and signup-only reads) on
    // the unverified public signup path when no non-signup operation is present,
    // so forged cookies never trigger JWT decryption ahead of public signup burst
    // limits. Mixed batches containing non-signup operations and shared config
    // read procedures (program.features, program.profilePolicy, etc.) verify the
    // session cookie so verified traffic retains auth-pool isolation.
    const hasStrictPublicSignupPath = paths.some((p, i) => {
      const lane = lanes[i];
      return (
        lane !== null && (lane !== "read" || !SHARED_CONFIG_READ_PATHS.has(p))
      );
    });
    const sessionCandidates =
      hasNonSignupOp || !hasStrictPublicSignupPath
        ? extractSessionCookieCandidates(req.headers.get("cookie"))
        : null;
    const verifiedSession = sessionCandidates
      ? await verifySessionCookieCandidates(sessionCandidates)
      : null;
    const verifiedUserId = verifiedSession?.userId ?? null;
    const hasVerifiedSession = verifiedSession !== null;
    const publicRequest =
      (!hasNonSignupOp && hasStrictPublicSignupPath) || !hasVerifiedSession;
    const pool = publicRequest ? "public" : "auth";
    let acquiredAuthUserId: string | null = null;
    if (publicRequest || verifiedUserId === null) {
      if ((s.shbsIngressPublicInFlight ?? 0) >= PUBLIC_IN_FLIGHT_MAX)
        return reject(429, "SIGNUP_RETRY", 5, "public");
      s.shbsIngressPublicInFlight = (s.shbsIngressPublicInFlight ?? 0) + 1;
      setIngressInFlight("public", s.shbsIngressPublicInFlight);
    } else {
      if ((s.shbsIngressAuthInFlight ?? 0) >= AUTH_IN_FLIGHT_MAX)
        return reject(429, "SIGNUP_RETRY", 5, "auth");
      const byUser = (s.shbsIngressAuthInFlightByUser ??= new Map<
        string,
        number
      >());
      const userInFlight = byUser.get(verifiedUserId) ?? 0;
      if (userInFlight >= MAX_AUTH_IN_FLIGHT_PER_USER)
        return reject(429, "SIGNUP_RETRY", 5, "auth");
      s.shbsIngressAuthInFlight = (s.shbsIngressAuthInFlight ?? 0) + 1;
      byUser.set(verifiedUserId, userInFlight + 1);
      acquiredAuthUserId = verifiedUserId;
      setIngressInFlight("auth", s.shbsIngressAuthInFlight);
    }
    try {
      // Count every public operation, including malformed JSON/input, and mixed batches.
      // Verified signed-in users calling shared "read" config procedures are metered by
      // trpc-auth:user:<userId> below rather than shared-IP unauthenticated read bursts.
      const network = signupNetwork(req.headers);
      let nonSignupOps = 0;
      for (let i = 0; i < lanes.length; i++) {
        const lane = lanes[i];
        const opPath = paths[i] ?? "";
        if (lane) {
          if (
            lane !== "read" ||
            !hasVerifiedSession ||
            !SHARED_CONFIG_READ_PATHS.has(opPath)
          ) {
            signupBurst(lane, network);
          }
        } else {
          nonSignupOps++;
        }
      }
      // Bound EVERY non-signup procedure in unauthenticated requests (including mixed
      // batches containing both signup and protected/unknown procedures) before JSON
      // parsing or auth(). Check per-IP before global so one abusive IP cannot drain
      // the shared global budget.
      if (!hasVerifiedSession && nonSignupOps > 0) {
        for (let i = 0; i < nonSignupOps; i++) {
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
        }
        for (let i = 0; i < nonSignupOps; i++) {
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
      }
      // Enforce per-user op rate limit across every batched op on verified auth traffic.
      if (verifiedUserId !== null) {
        const opCount = paths.length;
        for (let i = 0; i < opCount; i++) {
          const userOpLimit = rateLimit(`trpc-auth:user:${verifiedUserId}`, {
            max: TRPC_AUTH_MAX_OPS_PER_USER,
            windowMs: TRPC_AUTH_OP_WINDOW_MS,
          });
          if (!userOpLimit.ok) {
            return reject(
              429,
              "SIGNUP_RETRY",
              Math.max(1, Math.ceil(userOpLimit.retryAfterMs / 1000)),
              pool,
            );
          }
        }
      }
      // Body caps are scoped by procedure AND verified JWT role/capability: 10 MiB
      // and the singleton large-transfer slot are restricted to ADMIN/HEAD on
      // recordTransfer preview/import, 2 MiB to elevated staff / translators on
      // allowlisted CMS/import/policy procedures, and 32 KiB everywhere else.
      const maxBytes = ingressMaxBodyBytes(paths, verifiedSession);
      if (Number(req.headers.get("content-length")) > maxBytes)
        return reject(413, "Request too large", 60, pool);
      const isLargeTransfer =
        canAcquireLargeTransferSlot(verifiedSession) &&
        paths.length === 1 &&
        paths[0] !== undefined &&
        RECORD_TRANSFER_BODY_PATHS.has(paths[0]);
      let acquiredLargeTransfer = false;
      if (isLargeTransfer) {
        if (
          (s.shbsIngressLargeTransferInFlight ?? 0) >=
          LARGE_TRANSFER_IN_FLIGHT_MAX
        ) {
          return reject(429, "SIGNUP_RETRY", 5, pool);
        }
        s.shbsIngressLargeTransferInFlight =
          (s.shbsIngressLargeTransferInFlight ?? 0) + 1;
        acquiredLargeTransfer = true;
      }
      try {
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
          // through that proxy and fails. Rebuild from the public HTTP properties
          // without copying the underlying body buffer.
          guarded = new Request(req.url, {
            method: req.method,
            headers: req.headers,
            signal: req.signal,
            body: toResponseBytes(bodyResult.body),
          });
        }
        return await handle(guarded);
      } finally {
        if (acquiredLargeTransfer) {
          s.shbsIngressLargeTransferInFlight = Math.max(
            0,
            (s.shbsIngressLargeTransferInFlight ?? 1) - 1,
          );
        }
      }
    } catch (error) {
      const cause: unknown = error instanceof Error ? error.cause : null;
      if (cause instanceof SignupRetry)
        return reject(429, "SIGNUP_RETRY", cause.retryAfterSeconds, pool);
      if (error instanceof URIError)
        return reject(400, "Invalid path", 60, pool);
      throw error;
    } finally {
      if (publicRequest || verifiedUserId === null) {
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
        if (acquiredAuthUserId !== null && s.shbsIngressAuthInFlightByUser) {
          const remaining =
            (s.shbsIngressAuthInFlightByUser.get(acquiredAuthUserId) ?? 1) - 1;
          if (remaining <= 0) {
            s.shbsIngressAuthInFlightByUser.delete(acquiredAuthUserId);
          } else {
            s.shbsIngressAuthInFlightByUser.set(acquiredAuthUserId, remaining);
          }
        }
        setIngressInFlight("auth", s.shbsIngressAuthInFlight);
      }
    }
  });
}
