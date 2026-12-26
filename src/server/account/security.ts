import { TRPCError } from "@trpc/server";
import { notificationInAppEvent } from "~/lib/notification-details";
import { lockAccountProfile } from "~/server/account-profile";
import { verifyPasswordConfirmationAsync } from "~/server/auth/password-confirmation";
import { lockUsernameNamespace } from "~/server/auth/username-namespace";
import { isEmailDeliveryAvailable } from "~/server/email/sender";
import { notifyAdmins } from "~/server/notifications/create";
import { getFeatures } from "~/server/program/features";
import {
  inTransaction,
  lockEntity,
  type DomainDb,
} from "~/server/transactions";

/** The caller's suspension state + their latest appeal — drives the /suspended screen. */
export async function getAccountSuspension(db: DomainDb, userId: string) {
  return inTransaction(
    db,
    async (tx) => {
      const user = await tx.user.findUniqueOrThrow({
        where: { id: userId },
        select: { suspendedAt: true, suspendedReason: true },
      });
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
  const user = await db.user.findUniqueOrThrow({
    where: { id: userId },
    select: {
      suspendedAt: true,
      name: true,
      mergedIntoId: true,
      recoveryVoidedAt: true,
    },
  });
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
 * stolen session from silently weakening or strengthening authentication. Enabling also checks
 * both the program flag and real delivery availability; disabling remains possible during an
 * email outage so an administrator can recover an affected account.
 */
export async function setAccountTwoFactorEnabled(
  db: DomainDb,
  userId: string,
  input: { enabled: boolean; currentPassword: string },
) {
  return inTransaction(db, async (tx) => {
    await lockAccountProfile(tx, userId);
    const user = await tx.user.findUniqueOrThrow({
      where: { id: userId },
      select: {
        passwordHash: true,
        suspendedAt: true,
        mergedIntoId: true,
        recoveryVoidedAt: true,
        emailVerifiedAt: true,
        mustChangePassword: true,
      },
    });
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

    if (input.enabled) {
      const { EMAIL_2FA } = await getFeatures(tx);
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
    return { ok: true, enabled: input.enabled };
  });
}
