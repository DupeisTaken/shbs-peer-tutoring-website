import { getToken } from "next-auth/jwt";
import { TRPC_BATCH_OPTIONS } from "~/lib/trpc-batch";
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
export const RECORD_TRANSFER_MAX_BODY_BYTES = 32 * 1_048_576;

/** Single-procedure verified-auth paths that accept 5 MiB transfer archives + JSON/SuperJSON overhead. */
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

export function ingressMaxBodyBytes(
  paths: readonly string[],
  hasVerifiedSession: boolean,
): number {
  if (!hasVerifiedSession || paths.length === 0) {
    return DEFAULT_TRPC_MAX_BODY_BYTES;
  }
  if (paths.some((p) => !p || signupLane(p) !== null)) {
    return DEFAULT_TRPC_MAX_BODY_BYTES;
  }
  const singlePath = paths.length === 1 ? paths[0] : undefined;
  if (singlePath !== undefined && RECORD_TRANSFER_BODY_PATHS.has(singlePath)) {
    return RECORD_TRANSFER_MAX_BODY_BYTES;
  }
  if (paths.every((p) => EXTENDED_AUTH_BODY_PATHS.has(p))) {
    return MEDIUM_TRPC_MAX_BODY_BYTES;
  }
  return DEFAULT_TRPC_MAX_BODY_BYTES;
}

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
// /api/trpc/health stays exempt. Session cookies are cryptographically verified via
// Auth.js JWT decryption before entering the auth pool, bypassing unauthenticated
// rate limits, or unlocking larger procedure-scoped body caps.
const SESSION_COOKIE_PAIR_RE =
  /^((?:__Secure-)?authjs\.session-token)(?:\.(0|[1-9]\d*))?$/;
const COMPACT_JWE_RE =
  /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;
const MAX_SESSION_COOKIE_CHUNKS = 16;
const MAX_SESSION_COOKIE_VALUE_BYTES = 16_384;
const AUTH_IN_FLIGHT_MAX = 32;
const PUBLIC_IN_FLIGHT_MAX = 32;
export const LARGE_TRANSFER_IN_FLIGHT_MAX = 2;
const SATURATION_WARN_INTERVAL_MS = 10_000;

interface SessionCookieCandidate {
  cookieName: string;
  cookieHeader: string;
}

function configuredAuthSecrets(): string[] {
  const secrets: string[] = [];
  if (process.env.AUTH_SECRET) secrets.push(process.env.AUTH_SECRET);
  const rotated = Object.keys(process.env)
    .map((key) => {
      const match = /^AUTH_SECRET_(\d+)$/.exec(key);
      return match ? { index: Number(match[1]), value: process.env[key] } : null;
    })
    .filter(
      (entry): entry is { index: number; value: string } =>
        entry !== null && Boolean(entry.value),
    )
    .sort((a, b) => a.index - b.index);
  for (const entry of rotated) secrets.push(entry.value);
  if (secrets.length === 0 && process.env.NEXTAUTH_SECRET) {
    secrets.push(process.env.NEXTAUTH_SECRET);
  }
  return secrets;
}

function decodeCookieValue(raw: string): string | null {
  const trimmed =
    raw.length >= 2 && raw.startsWith('"') && raw.endsWith('"')
      ? raw.slice(1, -1)
      : raw;
  if (!trimmed.includes("%")) return trimmed;
  try {
    return decodeURIComponent(trimmed);
  } catch {
    return null;
  }
}

/**
 * Synchronous fast-path extractor for Auth.js session cookies.
 * Returns null immediately when no syntactically valid compact JWE cookie is
 * present, avoiding async crypto work on anonymous and dummy-cookie traffic.
 */
function extractSessionCookieCandidates(
  cookieHeader: string | null,
): SessionCookieCandidate[] | null {
  if (!cookieHeader?.includes("authjs.session-token")) {
    return null;
  }
  type Group = {
    single?: { raw: string; decoded: string };
    chunks: Map<number, { rawName: string; raw: string; decoded: string }>;
    oversized: boolean;
  };
  const groups = new Map<string, Group>();
  const seenNames = new Set<string>();

  for (const part of cookieHeader.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const rawName = part.slice(0, eq).trim();
    if (!rawName || seenNames.has(rawName)) continue;
    const match = SESSION_COOKIE_PAIR_RE.exec(rawName);
    if (!match) continue;
    seenNames.add(rawName);
    const baseName = match[1]!;
    const chunkIndexStr = match[2];
    const rawValue = part.slice(eq + 1).trim();
    const decoded = decodeCookieValue(rawValue);
    let group = groups.get(baseName);
    if (!group) {
      group = { chunks: new Map(), oversized: false };
      groups.set(baseName, group);
    }
    if (decoded === null || decoded.length > MAX_SESSION_COOKIE_VALUE_BYTES) {
      group.oversized = true;
      continue;
    }
    if (chunkIndexStr === undefined) {
      group.single = { raw: rawValue, decoded };
    } else {
      const idx = Number(chunkIndexStr);
      if (!Number.isSafeInteger(idx) || idx >= MAX_SESSION_COOKIE_CHUNKS) {
        group.oversized = true;
        continue;
      }
      group.chunks.set(idx, { rawName, raw: rawValue, decoded });
    }
  }

  const candidates: SessionCookieCandidate[] = [];
  for (const [cookieName, group] of groups) {
    if (group.oversized) continue;
    if (group.single && group.chunks.size === 0) {
      if (COMPACT_JWE_RE.test(group.single.decoded)) {
        candidates.push({
          cookieName,
          cookieHeader: `${cookieName}=${group.single.raw}`,
        });
      }
      continue;
    }
    if (group.chunks.size > 0 && !group.single) {
      let combined = "";
      const pairs: string[] = [];
      let contiguous = true;
      for (let i = 0; i < group.chunks.size; i++) {
        const chunk = group.chunks.get(i);
        if (!chunk) {
          contiguous = false;
          break;
        }
        combined += chunk.decoded;
        if (combined.length > MAX_SESSION_COOKIE_VALUE_BYTES) {
          contiguous = false;
          break;
        }
        pairs.push(`${chunk.rawName}=${chunk.raw}`);
      }
      if (contiguous && COMPACT_JWE_RE.test(combined)) {
        candidates.push({
          cookieName,
          cookieHeader: pairs.join("; "),
        });
      }
    }
  }
  return candidates.length > 0 ? candidates : null;
}

async function verifySessionCookieCandidates(
  candidates: readonly SessionCookieCandidate[],
): Promise<boolean> {
  const secrets = configuredAuthSecrets();
  if (secrets.length === 0) return false;
  const secret = secrets.length === 1 ? secrets[0]! : secrets;
  for (const candidate of candidates) {
    try {
      const token = await getToken({
        req: { headers: new Headers({ cookie: candidate.cookieHeader }) },
        cookieName: candidate.cookieName,
        secret,
      });
      if (token && typeof token.sub === "string" && token.sub.length > 0) {
        return true;
      }
    } catch {
      // Fail closed on decryption/format errors and check any remaining namespace.
    }
  }
  return false;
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
  return verifySessionCookieCandidates(candidates);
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
    const isSignupPath = lanes.some(Boolean);
    const sessionCandidates = isSignupPath
      ? null
      : extractSessionCookieCandidates(req.headers.get("cookie"));
    const hasVerifiedSession = sessionCandidates
      ? await verifySessionCookieCandidates(sessionCandidates)
      : false;
    const publicRequest = isSignupPath || !hasVerifiedSession;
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
      if (!hasVerifiedSession && !countedSignupLane) {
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
      // Body caps are scoped by procedure and verified session: 32 MiB is restricted
      // to single-operation recordTransfer preview/import, 2 MiB to allowlisted
      // CMS/import/policy procedures, and 32 KiB everywhere else.
      const maxBytes = ingressMaxBodyBytes(paths, hasVerifiedSession);
      if (Number(req.headers.get("content-length")) > maxBytes)
        return reject(413, "Request too large", 60, pool);
      const isLargeTransfer =
        hasVerifiedSession &&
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
