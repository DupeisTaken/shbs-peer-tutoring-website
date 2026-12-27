import { TRPCError } from "@trpc/server";
import { notificationInAppEvent } from "~/lib/notification-details";
import { lockAccountProfile } from "~/server/account-profile";
import { maskEmail } from "~/server/auth/mask";
import { verifyPasswordConfirmationAsync } from "~/server/auth/password-confirmation";
import {
  issueSecurityStepUpCode,
  stepUpErrorMessage,
  verifySecurityStepUpCode,
  type SecurityStepUpOperation,
} from "~/server/auth/step-up";
import { lockUsernameNamespace } from "~/server/auth/username-namespace";
import { isEmailDeliveryAvailable } from "~/server/email/sender";
import { notifyAdmins } from "~/server/notifications/create";
import { getFeatures } from "~/server/program/features";
import { rateLimit } from "~/server/rate-limit";
import {
  inTransaction,
  lockEntity,
  type DomainDb,
} from "~/server/transactions";

/** Issue an existing-factor security step-up code bound to the caller, operation, and sessionVersion. */
export async function requestSecurityStepUpCode(
  db: DomainDb,
  userId: string,
  input: {
    operation: SecurityStepUpOperation;
    currentPassword: string;
  },
) {
  if (
    !rateLimit(`security-step-up:${userId}`, {
      max: 6,
      windowMs: 15 * 60_000,
      namespace: "authenticated",
    }).ok
  ) {
    throw new TRPCError({
      code: "TOO_MANY_REQUESTS",
      message: "Too many attempts. Try again later.",
    });
  }
  const user = await db.user.findUnique({
    where: { id: userId },
    select: {
      passwordHash: true,
      emailVerifiedAt: true,
      mustChangePassword: true,
      twoFactorEnabled: true,
    },
  });
  if (!user) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: "Account not found.",
    });
  }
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
  const { email } = await issueSecurityStepUpCode(
    userId,
    input.operation,
    db,
    { expectedPasswordHash: user.passwordHash },
  );
  return { sent: true as const, email: maskEmail(email) };
}

/** The caller's suspension state + their latest appeal — drives the /suspended screen. */
export async function getAccountSuspension(db: DomainDb, userId: string) {
  return inTransaction(
    db,
    async (tx) => {
      let user: { suspendedAt: Date | null; suspendedReason: string | null } | null;
      try {
        user = await tx.user.findUniqueOrThrow({
          where: { id: userId },
          select: { suspendedAt: true, suspendedReason: true },
        });
      } catch (err) {
        if (
          typeof err === "object" &&
          err !== null &&
          "code" in err &&
          (err as { code?: unknown }).code === "P2025"
        ) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Account not found.",
          });
        }
        throw err;
      }
      if (!user) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Account not found.",
        });
      }
      if (!user.suspendedAt) {
        return {
          suspended: false,
          reason: user.suspendedReason,
          appeal: null,
        };
      }
      const latestAppeal = await tx.accountAppeal.findFirst({
        where: { userId },
        orderBy: { createdAt: "desc" },
        select: { id: true, state: true, message: true, createdAt: true },
      });
      const appeal = !latestAppeal
        ? null
        : latestAppeal.state === "PENDING" ||
            latestAppeal.createdAt >= user.suspendedAt
          ? latestAppeal
          : await tx.accountAppeal.findFirst({
              where: { userId, state: "PENDING" },
              orderBy: { createdAt: "desc" },
              select: {
                id: true,
                state: true,
                message: true,
                createdAt: true,
              },
            });
      return {
        suspended: true,
        reason: user.suspendedReason,
        appeal,
      };
    },
    { isolationLevel: "RepeatableRead" },
  );
}

/** Submit an appeal for reinstatement (suspended accounts only; one pending at a time). */
export async function submitAccountAppeal(
  db: DomainDb,
  userId: string,
  message: string,
) {
  // The audited transaction keeps this order through notification creation.
  // The User row also fences reinstatement, suspension and credential writes.
  await lockUsernameNamespace(db);
  await lockEntity(db, "program:leadership");
  await lockAccountProfile(db, userId);
  const user = await db.user.findUnique({
    where: { id: userId },
    select: {
      suspendedAt: true,
      name: true,
      mergedIntoId: true,
      recoveryVoidedAt: true,
    },
  });
  if (!user) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: "Account not found.",
    });
  }
  if (user.mergedIntoId || user.recoveryVoidedAt)
    throw new TRPCError({
      code: "UNAUTHORIZED",
      message: "Sign in again to continue.",
    });
  if (!user.suspendedAt) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Your account is not suspended.",
    });
  }
  const open = await db.accountAppeal.findFirst({
    where: { userId, state: "PENDING" },
    select: { id: true },
  });
  if (open) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "You already have a pending appeal.",
    });
  }
  await db.accountAppeal.create({
    data: { userId, message },
  });
  await notifyAdmins(
    {
      ...notificationInAppEvent("account_appeal_requested", undefined, {
        en: `${user.name ?? "A suspended user"} submitted an account suspension appeal.`,
        zh: `${user.name ?? "一位账号被暂停的用户"}提交了账号暂停申诉。`,
      }),
      title: "Account appeal",
      body: `${user.name ?? "A suspended user"} submitted an appeal.`,
      link: "/admin/users",
    },
    undefined,
    db,
  );
  return { ok: true };
}

/**
 * Enable or disable login email 2FA for the caller. Requiring the current password prevents a
 * stolen session from silently weakening or strengthening authentication. When EMAIL_2FA is
 * enabled and 2FA is currently on, disabling requires an existing-factor step-up code sent to
 * the user's current verified primary email (no silent SMTP-outage downgrade).
 */
export async function setAccountTwoFactorEnabled(
  db: DomainDb,
  userId: string,
  input: { enabled: boolean; currentPassword: string; stepUpCode?: string },
) {
  const result = await inTransaction(db, async (tx) => {
    await lockEntity(tx, "program:period");
    await lockAccountProfile(tx, userId);
    const user = await tx.user.findUnique({
      where: { id: userId },
      select: {
        passwordHash: true,
        twoFactorEnabled: true,
        suspendedAt: true,
        mergedIntoId: true,
        recoveryVoidedAt: true,
        emailVerifiedAt: true,
        mustChangePassword: true,
      },
    });
    if (!user) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: "Account not found.",
      });
    }
    if (user.mergedIntoId || user.recoveryVoidedAt) {
      throw new TRPCError({ code: "UNAUTHORIZED" });
    }
    if (user.suspendedAt) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "Suspended accounts cannot change two-factor settings.",
      });
    }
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

    const { EMAIL_2FA } = await getFeatures(tx);
    if (input.enabled) {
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
    } else if (EMAIL_2FA && user.twoFactorEnabled) {
      if (!isEmailDeliveryAvailable("SECURITY")) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: "Email delivery is unavailable. Contact the program team.",
        });
      }
      if (!input.stepUpCode) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Request a verification code first.",
        });
      }
      const verified = await verifySecurityStepUpCode(
        userId,
        "disable_2fa",
        input.stepUpCode,
        tx,
        { skipLock: true },
      );
      if (!verified.ok) {
        return { ok: false as const, error: verified.error };
      }
    }

    try {
      await tx.user.update({
        where: {
          id: userId,
          passwordHash: user.passwordHash,
          suspendedAt: null,
          mergedIntoId: null,
          recoveryVoidedAt: null,
        },
        data: { twoFactorEnabled: input.enabled },
      });
    } catch (error) {
      if (
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        error.code === "P2025"
      ) {
        throw new TRPCError({
          code: "CONFLICT",
          message: "Your account state changed. Reload and try again.",
        });
      }
      throw error;
    }
    const codes = (
      tx as Partial<Pick<DomainDb, "emailVerificationCode">>
    ).emailVerificationCode;
    if (codes) {
      await codes.updateMany({
        where: {
          userId,
          purpose: "LOGIN_2FA",
          consumedAt: null,
        },
        data: { consumedAt: new Date() },
      });
    }
    return { ok: true as const, enabled: input.enabled };
  });
  if (!result.ok) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: stepUpErrorMessage(result.error),
    });
  }
  return result;
}

/**
 * Self-service "sign out all devices": stamps `sessionRevokedAt` (which triggers the DB-owned
 * `sessionVersion` increment), revokes outstanding login/step-up codes, and records an AuditLog.
 */
export function revokeAllAccountSessions(db: DomainDb, userId: string) {
  return inTransaction(db, async (tx) => {
    await lockAccountProfile(tx, userId);
    const user = await tx.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        name: true,
        username: true,
        suspendedAt: true,
        mergedIntoId: true,
        recoveryVoidedAt: true,
      },
    });
    if (!user) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: "Account not found.",
      });
    }
    if (user.mergedIntoId || user.recoveryVoidedAt) {
      throw new TRPCError({ code: "UNAUTHORIZED" });
    }
    if (user.suspendedAt) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "Suspended accounts cannot manage sessions.",
      });
    }
    const now = new Date();
    await tx.user.update({
      where: { id: user.id },
      data: { sessionRevokedAt: now },
    });
    await tx.emailVerificationCode.updateMany({
      where: {
        userId: user.id,
        purpose: { in: ["LOGIN_2FA", "PASSWORD_CHANGE"] },
        consumedAt: null,
      },
      data: { consumedAt: now },
    });
    await tx.auditLog.create({
      data: {
        userId: user.id,
        userName: user.name ?? user.username ?? null,
        operation: "account.revokeAllSessions",
        action: "Revoked all active sessions",
        entity: "User",
        entityId: user.id,
      },
    });
    return { ok: true as const, revokedAt: now };
  });
}
