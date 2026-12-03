import { createHmac, timingSafeEqual } from "node:crypto";
import { env } from "~/env";

export const PENDING_2FA_COOKIE = "shbs-pending-2fa";
/** Absolute cap on a pending 2FA session from initial password verification. */
export const PENDING_2FA_MAX_LIFETIME_MS = 15 * 60_000;
/** Maximum code resends permitted within a single password-verified 2FA flow. */
export const PENDING_2FA_MAX_RESENDS = 3;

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

/** Extract the raw `shbs-pending-2fa` value from a `Cookie` header. */
export function extractPendingTwoFactorFromHeader(
  cookieHeader: string | null | undefined,
): string | null {
  if (!cookieHeader) return null;
  for (const part of cookieHeader.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const name = part.slice(0, eq).trim();
    if (name === PENDING_2FA_COOKIE) {
      const value = part.slice(eq + 1).trim();
      try {
        return decodeURIComponent(value);
      } catch {
        return value;
      }
    }
  }
  return null;
}

export function pendingTwoFactorCookieOptions(maxAgeSeconds: number) {
  return {
    path: "/",
    httpOnly: true,
    sameSite: "lax" as const,
    secure: process.env.NODE_ENV === "production",
    maxAge: Math.max(0, Math.floor(maxAgeSeconds)),
  };
}
