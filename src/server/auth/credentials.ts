import { cache } from "react";
import { PASSWORD_MAX_LENGTH } from "~/lib/password-contract";
import { signinIdentifiers } from "./signin-identifiers";
import { db } from "~/server/db";
import { rateLimit } from "~/server/rate-limit";
import { trustedClientIp } from "./client-ip";
import { verifyPasswordAsync } from "./password";

export const SIGNIN_WINDOW_MS = 15 * 60_000;
// A school shares one public IP; keep the tight per-account guard without locking out the class.
export const SIGNIN_MAX_PER_IP = 1000;
export const SIGNIN_MAX_PER_IDENTIFIER = 10;
export const SIGNIN_MAX_GLOBAL = 3_000;
/** Matches `credentialsSchema` in `src/server/auth/index.ts`. */
export const SIGNIN_IDENTIFIER_MAX_LENGTH = 320;
/**
 * Valid syntactically well-formed scrypt2 hash (16-byte salt, 64-byte key, N=32768/r=8/p=1)
 * used to equalize scrypt work when an identifier resolves to no password-enabled account.
 */
export const DUMMY_SCRYPT_HASH = [
  "scrypt2",
  "32768",
  "8",
  "1",
  "00".repeat(16),
  "00".repeat(64),
].join("$");

export type SigninPasswordResult =
  | {
      ok: true;
      user: {
        id: string;
        name: string | null;
        email: string;
        twoFactorEnabled: boolean;
        sessionVersion: number;
      };
    }
  | { ok: false; reason: "invalid" | "rate_limited" };

/** Resolve client IP exclusively from the trusted reverse-proxy boundary. */
export function clientIpFromRequest(request: Request | undefined): string {
  return trustedClientIp(request?.headers);
}

/**
 * Request-scoped lookup so the sign-in Server Action's 2FA routing check and Auth.js
 * `authorize` share one 4-way OR user query per POST without caching across requests.
 */
const loadSigninUser = cache(async (identifier: string) => {
  return db.user.findFirst({
    where: {
      mergedIntoId: null,
      recoveryVoidedAt: null,
      OR: signinIdentifiers(identifier),
    },
    select: {
      id: true,
      name: true,
      email: true,
      passwordHash: true,
      recoveryVoidedAt: true,
      suspendedAt: true,
      twoFactorEnabled: true,
      sessionVersion: true,
    },
  });
});

/**
 * Look up only the sign-in routing state. This intentionally does not verify a password or consume
 * a rate-limit attempt; Auth.js remains the sole verifier for ordinary, non-2FA sign-ins.
 */
export async function findSigninTwoFactorUser(
  identifierInput: string,
): Promise<{ id: string; twoFactorEnabled: boolean } | null> {
  if (identifierInput.length > SIGNIN_IDENTIFIER_MAX_LENGTH) return null;
  const identifier = identifierInput.trim().toLowerCase();
  if (!identifier) return null;

  const user = await loadSigninUser(identifier);
  return user ? { id: user.id, twoFactorEnabled: user.twoFactorEnabled } : null;
}

/**
 * Verify a username/email + password pair with the same brute-force guards used by Auth.js.
 * The result deliberately does not distinguish unknown identifiers from bad passwords.
 */
export async function verifySigninPassword(
  identifierInput: string,
  password: string,
  ip: string,
): Promise<SigninPasswordResult> {
  if (identifierInput.length > SIGNIN_IDENTIFIER_MAX_LENGTH)
    return { ok: false, reason: "invalid" };
  const identifier = identifierInput.trim().toLowerCase();
  if (!identifier || !password || password.length > PASSWORD_MAX_LENGTH)
    return { ok: false, reason: "invalid" };

  const withinLimit =
    rateLimit(`signin:ip:${ip}`, {
      max: SIGNIN_MAX_PER_IP,
      windowMs: SIGNIN_WINDOW_MS,
    }).ok &&
    rateLimit(`signin:id:${identifier}`, {
      max: SIGNIN_MAX_PER_IDENTIFIER,
      windowMs: SIGNIN_WINDOW_MS,
    }).ok &&
    rateLimit("signin:global", {
      max: SIGNIN_MAX_GLOBAL,
      windowMs: SIGNIN_WINDOW_MS,
    }).ok;
  if (!withinLimit) return { ok: false, reason: "rate_limited" };

  const user = await loadSigninUser(identifier);
  // Charge a canonical per-user bucket so aliases (primary email, username, tutor
  // username, verified secondary emails) share one brute-force budget.
  if (
    user &&
    !user.recoveryVoidedAt &&
    !rateLimit(`signin:user:${user.id}`, {
      max: SIGNIN_MAX_PER_IDENTIFIER,
      windowMs: SIGNIN_WINDOW_MS,
    }).ok
  ) {
    return { ok: false, reason: "rate_limited" };
  }
  // Suspension removes participation permissions, not proof of identity. A verified login
  // is necessary to reach the restricted suspension/appeal page; API middleware gates access.
  // Always run dummy scrypt work for missing/passwordless/voided accounts to equalize timing.
  try {
    if (!user?.passwordHash || user.recoveryVoidedAt) {
      await verifyPasswordAsync(password, DUMMY_SCRYPT_HASH);
      return { ok: false, reason: "invalid" };
    }
    if (!(await verifyPasswordAsync(password, user.passwordHash)))
      return { ok: false, reason: "invalid" };
  } catch (error) {
    if (error instanceof Error && error.name === "ScryptOverloadedError") {
      return { ok: false, reason: "rate_limited" };
    }
    throw error;
  }

  return {
    ok: true,
    user: {
      id: user.id,
      name: user.name,
      email: user.email,
      twoFactorEnabled: user.twoFactorEnabled,
      // Carry the generation read alongside the verified hash, not a later refreshed value.
      sessionVersion: user.sessionVersion,
    },
  };
}
