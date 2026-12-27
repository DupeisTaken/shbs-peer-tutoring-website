import { TRPCError } from "@trpc/server";
import { db } from "~/server/db";
import { notifyAfterCommit, recordTxNotifications } from "~/server/db-scope";
import type { NotifyEntry } from "~/server/realtime/model-channels";
import { lockAccountProfile } from "~/server/account-profile";
import { lockUsernameNamespace } from "~/server/auth/username-namespace";
import {
  hasActiveTransactionScope,
  inTransaction,
  lockEntity,
  type DomainDb,
  type TransactionDb,
} from "~/server/transactions";
import { rateLimit } from "~/server/rate-limit";
import { getFeatures } from "~/server/program/features";
import { emailSender, isEmailDeliveryAvailable } from "~/server/email/sender";
import { codeEmailCopy } from "~/server/email/direct-email-copy";
import { DEFAULT_EMAIL_LOCALE, emailText, normalizeEmailLocale, type EmailLocale } from "~/lib/email-locale";
import { verifyPasswordConfirmationAsync } from "./password-confirmation";
import { hashCode, freshEmailCode } from "./registration";
import { normalizeEmailCode } from "./code";
import { stepUpErrorMessage, verifySecurityStepUpCode } from "./step-up";
import { hashesEqual } from "~/server/auth/timing-safe";

export const MAX_SECONDARY_EMAILS = 5;
export const normalizeEmail = (email: string) => email.trim().toLowerCase();
const NOTIFICATION_WORKER_NOTIFY: readonly NotifyEntry[] = [
  { channel: "shbs_workers", payload: "notifications" },
];

/** Share the administrator's lock so disabling cannot race a new binding or proof. */
async function requireSecondaryEmailBinding(tx: TransactionDb) {
  await lockEntity(tx, "secondary-email-binding-setting");
  const settings = await tx.programSettings.findUnique({
    where: { id: "program" },
  });
  if (!(settings?.secondaryEmailBindingEnabled ?? true))
    throw new TRPCError({
      code: "FORBIDDEN",
      message:
        "Secondary-email binding is disabled by the program administrator.",
    });
}

/** Pending challenges are account-local UI state, never ownership of an address.
 * Keep expired challenges visible for resend/cancel, without blocking another account.
 * The same union drives both the settings list and the five-secondary limit.
 */
export async function associatedAccountEmails(
  tx: TransactionDb,
  userId: string,
) {
  const [owned, pending] = await Promise.all([
    tx.accountEmail.findMany({
      where: { userId },
      orderBy: { createdAt: "asc" },
      select: { email: true, verifiedAt: true },
    }),
    tx.emailVerificationCode.findMany({
      where: {
        userId,
        purpose: "SECONDARY_EMAIL",
        consumedAt: null,
        targetEmail: { not: null },
      },
      distinct: ["targetEmail"],
      orderBy: { createdAt: "asc" },
      select: { targetEmail: true },
    }),
  ]);
  const emails = new Map(owned.map((address) => [address.email, address]));
  for (const challenge of pending) {
    if (challenge.targetEmail && !emails.has(challenge.targetEmail))
      emails.set(challenge.targetEmail, {
        email: challenge.targetEmail,
        verifiedAt: null,
      });
  }
  return [...emails.values()];
}

/** All email writers lock User first; ownership is ultimately enforced by the address registry. */
export async function authenticateEmailAction(
  tx: TransactionDb,
  userId: string,
  password: string,
  options?: { skipLock?: boolean },
) {
  if (
    !rateLimit(`account-emails:${userId}`, { max: 15, windowMs: 15 * 60_000 })
      .ok
  )
    throw new TRPCError({
      code: "TOO_MANY_REQUESTS",
      message: "Too many attempts. Try again later.",
    });
  if (!options?.skipLock) await lockAccountProfile(tx, userId);
  const user = await tx.user.findUniqueOrThrow({
    where: { id: userId },
    omit: { passwordHash: false },
  });
  if (user.mergedIntoId || user.recoveryVoidedAt || user.suspendedAt)
    throw new TRPCError({
      code: "FORBIDDEN",
      message: user.suspendedAt
        ? "Suspended accounts cannot manage email addresses."
        : "This login has been retired.",
    });
  if (user.mustChangePassword === true || user.emailVerifiedAt === null)
    throw new TRPCError({
      code: "FORBIDDEN",
      message:
        "Confirm your email address and password before making account changes.",
    });
  if (!(await verifyPasswordConfirmationAsync(userId, password, user.passwordHash)))
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Current password is incorrect.",
    });
  return user;
}

/** Never infer participation ownership from an email. Check both current account and roster owners. */
export async function assertEmailAvailable(
  tx: TransactionDb,
  userId: string,
  email: string,
) {
  const me = await tx.user.findUniqueOrThrow({ where: { id: userId } });
  if (me.mergedIntoId || me.recoveryVoidedAt || me.suspendedAt)
    throw new TRPCError({
      code: "FORBIDDEN",
      message: me.suspendedAt
        ? "Suspended accounts cannot manage email addresses."
        : "This login has been retired.",
    });
  const [address, tutor, tutee] = await Promise.all([
    tx.accountEmail.findUnique({ where: { email } }),
    tx.tutor.findFirst({
      where: {
        email: { equals: email, mode: "insensitive" },
        id: { not: me.tutorId ?? "" },
      },
      select: { id: true },
    }),
    tx.tutee.findFirst({
      where: {
        email: { equals: email, mode: "insensitive" },
        id: { not: me.studentId ?? "" },
        user: { isNot: null },
      },
      select: { id: true },
    }),
  ]);
  if ((address && address.userId !== userId) || tutor || tutee)
    throw new TRPCError({
      code: "CONFLICT",
      message: "That address is unavailable.",
    });
}

/** Add/resend does not activate an alias. Each address gets its own expiring challenge. */
export async function requestSecondaryEmail(
  userId: string,
  inputEmail: string,
  password: string,
  database: DomainDb = db,
  stepUpCode?: string,
) {
  if (!isEmailDeliveryAvailable("SECURITY"))
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: "Email delivery is unavailable.",
    });
  const email = normalizeEmail(inputEmail);
  let code = "";
  let emailLocale: EmailLocale = DEFAULT_EMAIL_LOCALE;
  const txResult = await inTransaction(database, async (tx) => {
    await lockEntity(tx, "program:period");
    await lockUsernameNamespace(tx);
    await requireSecondaryEmailBinding(tx);
    const user = await authenticateEmailAction(tx, userId, password);
    if (user.twoFactorEnabled) {
      const { EMAIL_2FA } = await getFeatures(tx);
      if (EMAIL_2FA) {
        if (!stepUpCode) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "Request a verification code first.",
          });
        }
        const verified = await verifySecurityStepUpCode(
          userId,
          "request_secondary_email",
          stepUpCode,
          tx,
          { skipLock: true },
        );
        if (!verified.ok) {
          return { ok: false as const, error: verified.error };
        }
      }
    }
    emailLocale = normalizeEmailLocale(user.emailLocale);
    if (email === user.email)
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "This is already your primary email.",
      });
    await assertEmailAvailable(tx, userId, email);
    const address = await tx.accountEmail.findUnique({ where: { email } });
    if (address?.verifiedAt)
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "This address is already verified.",
      });
    const emails = await associatedAccountEmails(tx, userId);
    if (
      !emails.some((entry) => entry.email === email) &&
      emails.length >= MAX_SECONDARY_EMAILS + 1
    )
      throw new TRPCError({
        code: "BAD_REQUEST",
        message:
          "You can keep up to five secondary addresses. Remove one first.",
      });
    const recent = await tx.emailVerificationCode.findFirst({
      where: {
        userId,
        purpose: "SECONDARY_EMAIL",
        targetEmail: email,
        createdAt: { gt: new Date(Date.now() - 60_000) },
      },
    });
    if (recent)
      throw new TRPCError({
        code: "TOO_MANY_REQUESTS",
        message: "Wait one minute before resending.",
      });
    const previous = await tx.emailVerificationCode.findFirst({
      where: { userId, purpose: "SECONDARY_EMAIL", targetEmail: email },
      orderBy: { createdAt: "desc" },
      select: { codeHash: true },
    });
    code = freshEmailCode([previous?.codeHash]);
    await tx.emailVerificationCode.updateMany({
      where: {
        userId,
        purpose: "SECONDARY_EMAIL",
        targetEmail: email,
        consumedAt: null,
      },
      data: { consumedAt: new Date() },
    });
    const created = await tx.emailVerificationCode.create({
      data: {
        userId,
        purpose: "SECONDARY_EMAIL",
        targetEmail: email,
        codeHash: hashCode(code),
        expiresAt: new Date(Date.now() + 600_000),
      },
    });
    await tx.auditLog.create({
      data: {
        userId,
        userName: user.name ?? user.username ?? null,
        action: "Requested secondary email verification",
        entity: "User",
        entityId: userId,
        operation: "account.requestSecondaryEmail",
      },
    });
    return { ok: true as const, challenge: created };
  });
  if (!txResult.ok) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: stepUpErrorMessage(txResult.error),
    });
  }
  const challenge = txResult.challenge;
  try {
    await emailSender.send({
      category: "SECURITY",
      to: email,
      ...codeEmailCopy({
        locale: emailLocale,
        preview: emailText(emailLocale, {
          en: "Enter this 6-digit code within 10 minutes to add your secondary email.",
          zh: "请在 10 分钟内输入 6 位验证码以添加备用邮箱。",
        }),
        subject: emailText(emailLocale, { en: "Verify Secondary Email", zh: "验证备用邮箱" }),
        code,
        eyebrow: emailText(emailLocale, { en: "EMAIL VERIFICATION", zh: "邮箱验证" }),
        body: emailText(emailLocale, {
          en: "Enter this 6-digit code on the website to add this secondary email to your account. It expires in 10 minutes.\n\nDidn't request this? Ignore this email—nothing will be added.",
          zh: "请在网站输入此 6 位验证码，将此邮箱添加为你的备用邮箱，10 分钟内有效。\n\n如果这不是你的操作，忽略此邮件即可，不会添加任何邮箱。",
        }),
      }),
    });
  } catch (error) {
    // Delete only this failed delivery's unconsumed challenge so an SMTP error
    // doesn't trigger the 60s resend cooldown or leave an unusable row.
    try {
      await database.emailVerificationCode.deleteMany({
        where: { id: challenge.id, consumedAt: null },
      });
    } catch {
      // Preserve the original delivery failure.
    }
    throw error;
  }
}

export async function confirmSecondaryEmail(
  userId: string,
  inputEmail: string,
  code: string,
  database: DomainDb = db,
) {
  const email = normalizeEmail(inputEmail);
  let queuedSecurityNotice = false;
  let notifyBuffered = false;
  const confirmed = await inTransaction(database, async (tx) => {
    queuedSecurityNotice = false;
    notifyBuffered = false;
    await lockUsernameNamespace(tx);
    await requireSecondaryEmailBinding(tx);
    await lockAccountProfile(tx, userId);
    // Recheck after the same lock used by combine: admitted requests may have waited behind it.
    const owner = await tx.user.findUniqueOrThrow({ where: { id: userId } });
    if (owner.mergedIntoId || owner.recoveryVoidedAt || owner.suspendedAt)
      return false;
    if (owner.mustChangePassword === true || owner.emailVerifiedAt === null)
      throw new TRPCError({
        code: "FORBIDDEN",
        message:
          "Confirm your email address and password before making account changes.",
      });
    const row = await tx.emailVerificationCode.findFirst({
      where: {
        userId,
        purpose: "SECONDARY_EMAIL",
        targetEmail: email,
        consumedAt: null,
      },
      orderBy: { createdAt: "desc" },
    });
    if (!row || row.expiresAt <= new Date() || row.attempts >= 5) return false;
    if (!hashesEqual(hashCode(normalizeEmailCode(code)), row.codeHash)) {
      await tx.emailVerificationCode.update({
        where: { id: row.id },
        data: { attempts: { increment: 1 } },
      });
      return false;
    }
    // Different accounts can request the same address. Only proof can claim it,
    // with PostgreSQL's unique key also arbitrating races with legacy signup writers.
    await lockEntity(tx, `account-email:${email}`);
    const address = await tx.accountEmail.findUnique({ where: { email } });
    if (address?.userId === userId) return false;
    await assertEmailAvailable(tx, userId, email);
    const emails = await associatedAccountEmails(tx, userId);
    if (emails.length > MAX_SECONDARY_EMAILS + 1)
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "Remove a secondary address before adding another.",
      });
    const claimed = await tx.accountEmail.createMany({
      data: [{ email, userId, verifiedAt: new Date() }],
      skipDuplicates: true,
    });
    if (!claimed.count)
      throw new TRPCError({
        code: "CONFLICT",
        message: "That address is unavailable.",
      });
    await tx.emailVerificationCode.update({
      where: { id: row.id },
      data: { consumedAt: new Date() },
    });
    await tx.$executeRaw`SELECT queue_account_email(${userId}, 'security', 'secondary_added')`;
    queuedSecurityNotice = true;
    notifyBuffered = recordTxNotifications(NOTIFICATION_WORKER_NOTIFY, database);
    await tx.auditLog.create({
      data: {
        userId,
        userName: owner.name ?? owner.username ?? null,
        action: "Verified secondary email",
        entity: "User",
        entityId: userId,
        operation: "account.confirmSecondaryEmail",
      },
    });
    return true;
  });
  if (
    confirmed &&
    queuedSecurityNotice &&
    !notifyBuffered &&
    "$transaction" in database &&
    !hasActiveTransactionScope()
  ) {
    notifyAfterCommit(database, NOTIFICATION_WORKER_NOTIFY);
  }
  return confirmed;
}

/** Changing the primary preserves ID/roles/history and only updates explicitly linked contact rows. */
export async function promoteEmail(
  tx: TransactionDb,
  userId: string,
  email: string,
) {
  const user = await tx.user.findUniqueOrThrow({ where: { id: userId } });
  if (user.mergedIntoId || user.recoveryVoidedAt || user.suspendedAt)
    throw new TRPCError({
      code: "FORBIDDEN",
      message: user.suspendedAt
        ? "Suspended accounts cannot manage email addresses."
        : "This login has been retired.",
    });
  if (user.mustChangePassword === true || user.emailVerifiedAt === null)
    throw new TRPCError({
      code: "FORBIDDEN",
      message:
        "Confirm your email address and password before making account changes.",
    });
  if (email === user.email) return;
  await assertEmailAvailable(tx, userId, email);
  const address = await tx.accountEmail.findUnique({ where: { email } });
  if (!address?.verifiedAt || address.userId !== userId)
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Verify this address before making it primary.",
    });
  await tx.user.update({
    where: { id: userId },
    data: { email, emailVerifiedAt: address.verifiedAt },
  });
  if (user.tutorId)
    await tx.tutor.update({ where: { id: user.tutorId }, data: { email } });
  if (user.studentId)
    await tx.tutee.update({ where: { id: user.studentId }, data: { email } });
  await tx.auditLog.create({
    data: {
      userId,
      userName: user.name ?? user.username ?? null,
      action: "Promoted secondary email to primary",
      entity: "User",
      entityId: userId,
      operation: "account.manageSecondaryEmail",
    },
  });
}

export async function manageSecondaryEmail(
  userId: string,
  inputEmail: string,
  password: string,
  action: "primary" | "remove",
  database: DomainDb = db,
  stepUpCode?: string,
) {
  const email = normalizeEmail(inputEmail);
  let queuedSecurityNotice = false;
  let notifyBuffered = false;
  const txResult = await inTransaction(database, async (tx) => {
    queuedSecurityNotice = false;
    notifyBuffered = false;
    await lockEntity(tx, "program:period");
    await lockUsernameNamespace(tx);
    const user = await authenticateEmailAction(tx, userId, password);
    if (user.twoFactorEnabled) {
      const { EMAIL_2FA } = await getFeatures(tx);
      if (EMAIL_2FA) {
        if (!isEmailDeliveryAvailable("SECURITY")) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: "Email delivery is unavailable. Contact the program team.",
          });
        }
        if (!stepUpCode) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "Request a verification code first.",
          });
        }
        const verified = await verifySecurityStepUpCode(
          userId,
          "manage_secondary_email",
          stepUpCode,
          tx,
          { skipLock: true },
        );
        if (!verified.ok) {
          return { ok: false as const, error: verified.error };
        }
      }
    }
    const address = await tx.accountEmail.findUnique({ where: { email } });
    const pending = await tx.emailVerificationCode.findFirst({
      where: {
        userId,
        purpose: "SECONDARY_EMAIL",
        targetEmail: email,
        consumedAt: null,
      },
    });
    if (address?.userId !== userId && !pending)
      throw new TRPCError({
        code: "NOT_FOUND",
        message: "Email address not found.",
      });
    if (action === "primary") {
      await promoteEmail(tx, userId, email);
      return { ok: true as const };
    }
    if (email === user.email)
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "Choose another primary email before removing this address.",
      });
    // A pending challenge can outlive a different person's successful claim.
    // Cancellation must never remove that person's verified registry row.
    if (address?.userId === userId) {
      await tx.accountEmail.delete({ where: { email } });
      // Skip any pending non-security deliveries queued for a removed verified address.
      if (
        address.verifiedAt &&
        typeof tx.emailDelivery?.updateMany === "function"
      ) {
        await tx.emailDelivery.updateMany({
          where: {
            userId,
            recipient: email,
            status: "PENDING",
            category: { not: "security" },
          },
          data: {
            status: "SKIPPED",
            completedAt: new Date(),
            leaseUntil: null,
          },
        });
      }
    }
    // The removed address cannot be recovered via an old grant, even if later re-added.
    await tx.passwordResetToken.updateMany({
      where: { userId, targetEmail: email, consumedAt: null },
      data: { consumedAt: new Date() },
    });
    await tx.emailVerificationCode.updateMany({
      where: {
        userId,
        consumedAt: null,
        OR: [
          { targetEmail: email },
          { purpose: { in: ["LOGIN_2FA", "PASSWORD_CHANGE"] } },
        ],
      },
      data: { consumedAt: new Date() },
    });
    if (address?.userId === userId && address.verifiedAt) {
      await tx.$executeRaw`SELECT queue_account_email(${userId}, 'security', 'secondary_removed')`;
      queuedSecurityNotice = true;
      notifyBuffered = recordTxNotifications(
        NOTIFICATION_WORKER_NOTIFY,
        database,
      );
    }
    await tx.auditLog.create({
      data: {
        userId,
        userName: user.name ?? user.username ?? null,
        action: "Removed secondary email",
        entity: "User",
        entityId: userId,
        operation: "account.manageSecondaryEmail",
      },
    });
    return { ok: true as const };
  });
  if (!txResult.ok) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: stepUpErrorMessage(txResult.error),
    });
  }
  if (
    queuedSecurityNotice &&
    !notifyBuffered &&
    "$transaction" in database &&
    !hasActiveTransactionScope()
  ) {
    notifyAfterCommit(database, NOTIFICATION_WORKER_NOTIFY);
  }
}
