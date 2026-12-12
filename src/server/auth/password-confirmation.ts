import { TRPCError } from "@trpc/server";
import { rateLimit } from "~/server/rate-limit";
import { verifyPassword, verifyPasswordAsync } from "./password";
import { PASSWORD_MAX_LENGTH } from "~/lib/password-contract";

export const PASSWORD_CONFIRMATION_MAX_LENGTH = PASSWORD_MAX_LENGTH;
export const PASSWORD_CONFIRMATION_MAX_ATTEMPTS = 10;
export const PASSWORD_CONFIRMATION_WINDOW_MS = 15 * 60_000;

/**
 * Reserve the caller's stable account confirmation slot synchronously before any
 * scrypt work or `await` so failed surrounding transactions never refund attempts
 * and concurrent calls cannot oversubscribe the 10-attempt window.
 */
function reservePasswordConfirmationAttempt(
  userId: string,
  password: string,
): void {
  // Enforce at the hashing boundary as well as route schemas: internal callers count too.
  if (!password || password.length > PASSWORD_CONFIRMATION_MAX_LENGTH)
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Enter a password of 1–1024 characters.",
    });
  if (
    !rateLimit(`password-confirmation:${userId}`, {
      max: PASSWORD_CONFIRMATION_MAX_ATTEMPTS,
      windowMs: PASSWORD_CONFIRMATION_WINDOW_MS,
    }).ok
  )
    throw new TRPCError({
      code: "TOO_MANY_REQUESTS",
      message:
        "Too many password confirmations. Wait fifteen minutes before trying again.",
    });
}

/** All authenticated password checks share the caller's stable account ID, never an IP,
 * action name, session or target account. Reserve before synchronous scrypt; a failed
 * surrounding transaction must not refund the attempt. Success also consumes a slot:
 * later MFA/action failures cannot turn a correct password into an unlimited hash path.
 * Recovery is expiry only; denied calls do not slide the window forward. This uses the
 * application's single-process limiter (restart resets it; replicas require shared storage).
 */
export function verifyPasswordConfirmation(
  userId: string,
  password: string,
  passwordHash: string | null,
): passwordHash is string {
  reservePasswordConfirmationAttempt(userId, password);
  return !!passwordHash && verifyPassword(password, passwordHash);
}

/**
 * Non-blocking password confirmation on Node's libuv threadpool for web request paths.
 * Reserves the per-user rate-limit slot synchronously before awaiting `verifyPasswordAsync`
 * so concurrent requests and rolled-back transactions preserve identical budget semantics.
 */
export async function verifyPasswordConfirmationAsync(
  userId: string,
  password: string,
  passwordHash: string | null,
): Promise<boolean> {
  reservePasswordConfirmationAttempt(userId, password);
  return !!passwordHash && (await verifyPasswordAsync(password, passwordHash));
}
