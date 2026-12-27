import { createHmac, timingSafeEqual } from "node:crypto";
import { env } from "~/env";

export const LEGACY_PENDING_2FA_COOKIE = "shbs-pending-2fa";
export const HOST_PENDING_2FA_COOKIE = "__Host-shbs-pending-2fa";
export const PENDING_2FA_COOKIE = LEGACY_PENDING_2FA_COOKIE;
/** Absolute cap on a pending 2FA session from initial password verification. */
export const PENDING_2FA_MAX_LIFETIME_MS = 15 * 60_000;
/** Maximum code resends permitted within a single password-verified 2FA flow. */
export const PENDING_2FA_MAX_RESENDS = 3;

/** Use `__Host-` / `__Secure-` cookie prefixes in production HTTPS while preserving HTTP dev. */
export function shouldUseSecureCookiePrefix(): boolean {
  if (process.env.NODE_ENV !== "production") return false;
  const configuredOrigin = (
    process.env.AUTH_URL ??
    process.env.NEXTAUTH_URL ??
    ""
  ).trim();
  if (configuredOrigin.toLowerCase().startsWith("http://")) return false;
  return true;
}

export function pendingTwoFactorCookieName(): string {
  return shouldUseSecureCookiePrefix()
    ? HOST_PENDING_2FA_COOKIE
    : LEGACY_PENDING_2FA_COOKIE;
}

export function readPendingTwoFactorFromCookies(cookieStore: {
  get(name: string): { value: string } | undefined;
}): string | null {
  if (shouldUseSecureCookiePrefix()) {
    return cookieStore.get(HOST_PENDING_2FA_COOKIE)?.value ?? null;
  }
  return (
    cookieStore.get(HOST_PENDING_2FA_COOKIE)?.value ??
    cookieStore.get(LEGACY_PENDING_2FA_COOKIE)?.value ??
    null
  );
}

export interface PendingTwoFactorPayload {
  userId: string;
  sessionVersion: number;
  codeRowId: string;
  /** Expiry timestamp in ms since Unix epoch. */
  expiresAt: number;
  /** Immutable timestamp in ms when the password-verified 2FA challenge started. */
  issuedAt: number;
  /** Number of resend rotations performed since `issuedAt`. */
  resendCount: number;
}

function pendingSecret(): string {
  if (env.AUTH_SECRET) return env.AUTH_SECRET;
  if (process.env.NODE_ENV === "production") {
    throw new Error(
      "AUTH_SECRET must be set in production (it signs pending 2FA challenges).",
    );
  }
  return "dev-insecure-pending-2fa-secret";
}

function signPayload(encodedPayload: string): Buffer {
  return createHmac("sha256", pendingSecret())
    .update(`pending-2fa:${encodedPayload}`)
    .digest();
}

/** Sign a short-lived pending 2FA cookie bound to user, session generation, code row, and expiry. */
export function serializePendingTwoFactorCookie(
  payload: PendingTwoFactorPayload,
): string {
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString(
    "base64url",
  );
  const sig = signPayload(encoded).toString("base64url");
  return `${encoded}.${sig}`;
}

/** Verify signature, structure, and expiry of a pending 2FA cookie. Fails closed to `null`. */
export function parsePendingTwoFactorCookie(
  raw: string | null | undefined,
  now = Date.now(),
): PendingTwoFactorPayload | null {
  if (!raw || raw.length > 2048) return null;
  const dot = raw.indexOf(".");
  if (dot <= 0 || dot !== raw.lastIndexOf(".")) return null;
  const encoded = raw.slice(0, dot);
  const sigStr = raw.slice(dot + 1);
  if (!sigStr) return null;

  const expected = signPayload(encoded);
  let actual: Buffer;
  try {
    actual = Buffer.from(sigStr, "base64url");
  } catch {
    return null;
  }
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }
  const { userId, sessionVersion, codeRowId, expiresAt, issuedAt, resendCount } =
    parsed as Record<string, unknown>;
  if (
    typeof userId !== "string" ||
    userId.length === 0 ||
    !Number.isSafeInteger(sessionVersion) ||
    (sessionVersion as number) < 0 ||
    typeof codeRowId !== "string" ||
    codeRowId.length === 0 ||
    typeof issuedAt !== "number" ||
    !Number.isFinite(issuedAt) ||
    issuedAt <= 0 ||
    typeof expiresAt !== "number" ||
    !Number.isFinite(expiresAt) ||
    expiresAt < issuedAt ||
    expiresAt > issuedAt + PENDING_2FA_MAX_LIFETIME_MS ||
    expiresAt <= now ||
    issuedAt + PENDING_2FA_MAX_LIFETIME_MS <= now ||
    !Number.isSafeInteger(resendCount) ||
    (resendCount as number) < 0 ||
    (resendCount as number) > PENDING_2FA_MAX_RESENDS
  ) {
    return null;
  }
  return {
    userId,
    sessionVersion: sessionVersion as number,
    codeRowId,
    expiresAt,
    issuedAt,
    resendCount: resendCount as number,
  };
}

/** Extract the pending 2FA cookie from a `Cookie` header (`__Host-` only on production HTTPS). */
export function extractPendingTwoFactorFromHeader(
  cookieHeader: string | null | undefined,
): string | null {
  if (!cookieHeader) return null;
  const requireHostPrefix = shouldUseSecureCookiePrefix();
  let legacyValue: string | null = null;
  for (const part of cookieHeader.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const name = part.slice(0, eq).trim();
    if (name !== HOST_PENDING_2FA_COOKIE && name !== LEGACY_PENDING_2FA_COOKIE) {
      continue;
    }
    const raw = part.slice(eq + 1).trim();
    let decoded: string;
    try {
      decoded = decodeURIComponent(raw);
    } catch {
      decoded = raw;
    }
    if (name === HOST_PENDING_2FA_COOKIE) return decoded;
    if (!requireHostPrefix) legacyValue ??= decoded;
  }
  return legacyValue;
}

export function pendingTwoFactorCookieOptions(maxAgeSeconds: number) {
  return {
    path: "/",
    httpOnly: true,
    sameSite: "lax" as const,
    secure: shouldUseSecureCookiePrefix(),
    maxAge: Math.max(0, Math.floor(maxAgeSeconds)),
  };
}
