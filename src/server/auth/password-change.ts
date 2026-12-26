import { TRPCError } from "@trpc/server";
import { z } from "zod";
import {
  NEW_PASSWORD_MIN_LENGTH,
  PASSWORD_MAX_LENGTH,
} from "~/lib/password-contract";
import { lockAccountProfile } from "~/server/account-profile";
import { databaseScope } from "~/server/db-scope";
import { isEmailDeliveryAvailable } from "~/server/email/sender";
import { getFeatures } from "~/server/program/features";
import {
  inTransaction,
  lockEntity,
  type DomainDb,
} from "~/server/transactions";
import { maskEmail } from "./mask";
import * as passwordModule from "./password";
import { verifyPasswordConfirmationAsync } from "./password-confirmation";
import { changeVerifiedPassword } from "./session-version";
import { issueStepUpCode, verifyStepUpCode } from "./step-up";

export const requestPasswordChangeCodeInput = z.object({
  currentPassword: z.string().min(1).max(PASSWORD_MAX_LENGTH),
});

export const changePasswordInput = z.object({
  currentPassword: z.string().min(1).max(PASSWORD_MAX_LENGTH),
  newPassword: z
    .string()
    .min(NEW_PASSWORD_MIN_LENGTH, "Use at least 8 characters.")
    .max(PASSWORD_MAX_LENGTH),
  code: z.string().trim().max(30).optional(),
});

/**
 * Shared step-1 password-change flow used by both `account.requestPasswordChangeCode`
 * and `tutor.requestPasswordChangeCode`. Verifies the current password asynchronously
 * and binds the emailed step-up code to `expectedPasswordHash`.
 */
export async function requestSelfPasswordChangeCode(
  db: DomainDb,
  userId: string,
  input: z.infer<typeof requestPasswordChangeCodeInput>,
): Promise<{ sent: true; email: string }> {
  const user = await db.user.findUniqueOrThrow({
    where: { id: userId },
    select: {
      passwordHash: true,
      emailVerifiedAt: true,
      mustChangePassword: true,
    },
  });
  if (user.mustChangePassword === true || user.emailVerifiedAt === null) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message:
        "Confirm your email address and password before making account changes.",
    });
  }
  if (
    !(await verifyPasswordConfirmationAsync(
      userId,
      input.currentPassword,
      user.passwordHash,
    )) ||
    !user.passwordHash
  ) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Current password is incorrect.",
    });
  }
  const { EMAIL_2FA } = await getFeatures(db);
  if (!EMAIL_2FA) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message:
        "Email two-factor authentication is disabled for this program.",
    });
  }
  if (!isEmailDeliveryAvailable("SECURITY")) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Email delivery is unavailable. Contact the program team.",
    });
  }
  const { email } = await issueStepUpCode(userId, "PASSWORD_CHANGE", db, {
    expectedPasswordHash: user.passwordHash,
  });
  return { sent: true, email: maskEmail(email) };
}

/**
 * Shared step-2 password-change flow used by both `account.changePassword` and
 * `tutor.changePassword`. Verifies the current password asynchronously, then runs
 * live eligibility checks, `EMAIL_2FA` step-up verification, and conditional password
 * rotation inside one canonical locked transaction (`program:period` -> `lockAccountProfile`).
 */
export async function changeSelfPassword(
  db: DomainDb,
  userId: string,
  input: z.infer<typeof changePasswordInput>,
): Promise<{ ok: true }> {
  const user = await db.user.findUniqueOrThrow({
    where: { id: userId },
    select: {
      passwordHash: true,
      emailVerifiedAt: true,
      mustChangePassword: true,
    },
  });
  if (user.mustChangePassword === true || user.emailVerifiedAt === null) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message:
        "Confirm your email address and password before making account changes.",
    });
  }
  if (
    !(await verifyPasswordConfirmationAsync(
      userId,
      input.currentPassword,
      user.passwordHash,
    )) ||
    !user.passwordHash
  ) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Current password is incorrect.",
    });
  }
  const verifiedPasswordHash = user.passwordHash;
  const result = await inTransaction(db, (tx) =>
    databaseScope.run(databaseScope.getStore() ?? tx, async () => {
      // Canonical lock order: program:period (feature toggles / refresh) ->
      // username-namespace -> account-profile -> User FOR UPDATE.
      await lockEntity(tx, "program:period");
      await lockAccountProfile(tx, userId);
      const liveUser = await tx.user.findUniqueOrThrow({
        where: { id: userId },
        select: {
          email: true,
          username: true,
          emailVerifiedAt: true,
          mustChangePassword: true,
          suspendedAt: true,
          mergedIntoId: true,
          recoveryVoidedAt: true,
        },
      });
      if (liveUser.mergedIntoId || liveUser.recoveryVoidedAt) {
        throw new TRPCError({ code: "UNAUTHORIZED" });
      }
      if (liveUser.suspendedAt) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "Your account is suspended.",
        });
      }
      if (
        liveUser.mustChangePassword === true ||
        liveUser.emailVerifiedAt === null
      ) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message:
            "Confirm your email address and password before making account changes.",
        });
      }
      if (
        Object.hasOwn(passwordModule, "newPasswordPolicyError") &&
        typeof passwordModule.newPasswordPolicyError === "function"
      ) {
        const policyError = passwordModule.newPasswordPolicyError(
          input.newPassword,
          {
            email: liveUser.email,
            username: liveUser.username,
          },
        );
        if (policyError) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: policyError,
          });
        }
      }
      // The program flag gates the emailed step-up code. With the feature off, a verified current
      // password is sufficient; with it on, a delivery outage fails closed below.
      const { EMAIL_2FA } = await getFeatures(tx);
      if (EMAIL_2FA) {
        if (!isEmailDeliveryAvailable("SECURITY")) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message:
              "Email delivery is unavailable. Contact the program team.",
          });
        }
        if (!input.code) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "Request a verification code first.",
          });
        }
        const verified = await verifyStepUpCode(
          userId,
          "PASSWORD_CHANGE",
          input.code,
          tx,
        );
        if (!verified.ok) {
          // Return rather than throw so failed guess attempt increments commit.
          return { ok: false as const, error: verified.error };
        }
      }
      await changeVerifiedPassword(
        tx,
        userId,
        verifiedPasswordHash,
        input.newPassword,
      );
      return { ok: true as const };
    }),
  );
  if (!result.ok) {
    const message =
      result.error === "expired"
        ? "That code has expired. Request a new one."
        : result.error === "too-many-attempts"
          ? "Too many attempts. Request a new code."
          : result.error === "no-code"
            ? "Request a verification code first."
            : "That code is incorrect.";
    throw new TRPCError({ code: "BAD_REQUEST", message });
  }
  return { ok: true };
}
