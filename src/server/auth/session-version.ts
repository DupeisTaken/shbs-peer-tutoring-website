import { inTransaction, type DomainDb } from "~/server/transactions";
import { TRPCError } from "@trpc/server";
import { hashPasswordAsync } from "./password";
import { newPasswordLengthError } from "../../lib/password-contract";

/** Both Auth.js and the HTTP cookie-cleanup boundary use the same fail-closed comparison.
 * A missing version is a pre-migration session, not generation zero. Never cache this check. */
export async function isSessionCurrent(
  db: Pick<DomainDb, "user">,
  token: { sub?: string; sessionVersion?: unknown },
): Promise<boolean> {
  if (!token.sub || !Number.isSafeInteger(token.sessionVersion)) return false;
  const user = await db.user.findUnique({ where: { id: token.sub }, select: { sessionVersion: true, mergedIntoId: true, recoveryVoidedAt: true } });
  return !!user && !user.mergedIntoId && !user.recoveryVoidedAt && user.sessionVersion === token.sessionVersion;
}

/** A verified current password authorizes exactly one password update. The conditional write
 * prevents a request paused after verification from overwriting a later reset/change. The DB
 * trigger advances sessionVersion in the same write, including for other password writers.
 * Any unconsumed LOGIN_2FA / PASSWORD_CHANGE codes for this user are invalidated atomically
 * in the same transaction while leaving prior step-up proof consumption committed. */
export async function changeVerifiedPassword(
  db: Pick<DomainDb, "user"> & Partial<Pick<DomainDb, "emailVerificationCode">>,
  userId: string,
  verifiedHash: string,
  newPassword: string,
) {
  const passwordError = newPasswordLengthError(newPassword);
  if (passwordError)
    throw new TRPCError({ code: "BAD_REQUEST", message: passwordError });
  const nextPasswordHash = await hashPasswordAsync(newPassword);
  await inTransaction(db as DomainDb, async (tx) => {
    const changed = await tx.user.updateMany({
      where: {
        id: userId,
        passwordHash: verifiedHash,
        suspendedAt: null,
        mergedIntoId: null,
        recoveryVoidedAt: null,
      },
      data: {
        passwordHash: nextPasswordHash,
        mustChangePassword: false,
      },
    });
    if (changed.count !== 1)
      throw new TRPCError({
        code: "CONFLICT",
        message:
          "Your credentials changed. Sign in again before changing your password.",
      });
    const codes = (
      tx as Partial<Pick<DomainDb, "emailVerificationCode">>
    ).emailVerificationCode;
    if (codes) {
      await codes.updateMany({
        where: {
          userId,
          purpose: { in: ["LOGIN_2FA", "PASSWORD_CHANGE"] },
          consumedAt: null,
        },
        data: { consumedAt: new Date() },
      });
    }
  });
}
