import {
  assertEmailAvailable as available,
  MAX_SECONDARY_EMAILS,
  associatedAccountEmails,
  normalizeEmail,
} from "./account-emails";
import { lockAccountProfile } from "~/server/account-profile";
import { lockUsernameNamespace } from "~/server/auth/username-namespace";
import { TRPCError } from "@trpc/server";
import { rateLimit } from "~/server/rate-limit";
import { db } from "~/server/db";
import { getFeatures } from "~/server/program/features";
import { inTransaction, lockEntity, type DomainDb } from "~/server/transactions";
import { emailSender, isEmailDeliveryAvailable } from "~/server/email/sender";
import { codeEmailCopy } from "~/server/email/direct-email-copy";
import { emailText, normalizeEmailLocale } from "~/lib/email-locale";
import { hashCode, freshEmailCode } from "./registration";
import { verifyPasswordConfirmationAsync } from "./password-confirmation";
import { stepUpErrorMessage, verifySecurityStepUpCode } from "./step-up";
import { hashesEqual } from "~/server/auth/timing-safe";

/** Map Prisma unique-constraint violations (P2002) to HTTP 409 CONFLICT. */
function isUniqueConstraintError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const record = error as { code?: unknown; cause?: unknown };
  if (record.code === "P2002") return true;
  return isUniqueConstraintError(record.cause);
}

/** Reauthentication plus proof of the destination replaces unsafe email-only identity relinking. */
export async function requestEmailChange(
  userId: string,
  email: string,
  password: string,
  database: DomainDb = db,
  stepUpCode?: string,
): Promise<void> {
  if (
    !rateLimit(`email-change:password:${userId}`, {
      max: 5,
      windowMs: 15 * 60000,
    }).ok
  )
    throw new TRPCError({
      code: "TOO_MANY_REQUESTS",
      message: "Too many attempts. Try again later.",
    });
  const user = await database.user.findUniqueOrThrow({
    where: { id: userId },
    omit: { passwordHash: false },
  });
  if (user.mustChangePassword === true || user.emailVerifiedAt === null)
    throw new TRPCError({
      code: "FORBIDDEN",
      message:
        "Confirm your email address and password before making account changes.",
    });
  if (
    !(await verifyPasswordConfirmationAsync(userId, password, user.passwordHash)) ||
    !user.passwordHash
  )
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Current password is incorrect.",
    });
  if (!isEmailDeliveryAvailable("SECURITY"))
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message:
        "Email delivery must be configured before changing an account email.",
    });
  const targetEmail = email.trim().toLowerCase();
  let code = "";
  let locale = normalizeEmailLocale(user.emailLocale);
  let createdCodeId = "";
  const txResult = await inTransaction(database, async (tx) => {
    await lockEntity(tx, "program:period");
    await lockUsernameNamespace(tx);
    await lockAccountProfile(tx, userId);
    // Password verification before the transaction is only an early rejection. Recheck the
    // locked identity so an in-flight request cannot issue proof after retirement/rotation.
    const current = await tx.user.findUniqueOrThrow({
      where: { id: userId },
      omit: { passwordHash: false },
    });
    locale = normalizeEmailLocale(current.emailLocale);
    if (
      current.mergedIntoId ||
      current.recoveryVoidedAt ||
      current.suspendedAt ||
      current.passwordHash !== user.passwordHash
    )
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "Account changed. Sign in again before requesting a code.",
      });
    if (
      current.mustChangePassword === true ||
      current.emailVerifiedAt === null
    )
      throw new TRPCError({
        code: "FORBIDDEN",
        message:
          "Confirm your email address and password before making account changes.",
      });
    if (current.twoFactorEnabled) {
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
          "request_email_change",
          stepUpCode,
          tx,
          { skipLock: true },
        );
        if (!verified.ok) {
          return { ok: false as const, error: verified.error };
        }
      }
    }
    await lockEntity(tx, `email-change:${userId}`);
    await available(tx, userId, targetEmail);
    const recent = await tx.emailVerificationCode.findFirst({
      where: {
        userId,
        purpose: "EMAIL_CHANGE",
        createdAt: { gt: new Date(Date.now() - 60000) },
      },
    });
    if (recent)
      throw new TRPCError({
        code: "TOO_MANY_REQUESTS",
        message: "Wait one minute before requesting another code.",
      });
    const previous = await tx.emailVerificationCode.findFirst({
      where: { userId, purpose: "EMAIL_CHANGE" },
      orderBy: { createdAt: "desc" },
      select: { codeHash: true },
    });
    code = freshEmailCode([previous?.codeHash]);
    await tx.emailVerificationCode.updateMany({
      where: { userId, purpose: "EMAIL_CHANGE", consumedAt: null },
      data: { consumedAt: new Date() },
    });
    const created = await tx.emailVerificationCode.create({
      data: {
        userId,
        purpose: "EMAIL_CHANGE",
        targetEmail,
        codeHash: hashCode(code),
        expiresAt: new Date(Date.now() + 10 * 60000),
      },
      select: { id: true },
    });
    createdCodeId = created.id;
    return { ok: true as const };
  });
  if (!txResult.ok) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: stepUpErrorMessage(txResult.error),
    });
  }
  try {
    await emailSender.send({
      category: "SECURITY",
      to: targetEmail,
      ...codeEmailCopy({
        locale,
        preview: emailText(locale, {
          en: "Enter this 6-digit code within 10 minutes to update your primary email.",
          zh: "请在 10 分钟内输入 6 位验证码以更换主邮箱。",
        }),
        subject: emailText(locale, {
          en: "Verify New Primary Email",
          zh: "验证新主邮箱",
        }),
        code,
        eyebrow: emailText(locale, { en: "EMAIL VERIFICATION", zh: "邮箱验证" }),
        body: emailText(locale, {
          en: "Enter this 6-digit code on the website to make this your new primary email. It expires in 10 minutes.\n\nDidn't request this? Ignore this email—your primary email won't change.",
          zh: "请在网站输入此 6 位验证码，将此邮箱设为你的新主邮箱，10 分钟内有效。\n\n如果这不是你的操作，忽略此邮件即可，你的主邮箱不会改变。",
        }),
      }),
    });
  } catch (err) {
    // Delete the undelivered row so the 60s cooldown check doesn't block a retry after SMTP errors.
    if (createdCodeId) {
      try {
        await database.emailVerificationCode.deleteMany({
          where: { id: createdCodeId, consumedAt: null },
        });
      } catch {
        // Preserve the original delivery failure.
      }
    }
    throw err;
  }
}

/** Code consumption and both sides of the User/Tutor identity change commit together. */
export async function confirmEmailChange(
  userId: string,
  code: string,
  database: DomainDb = db,
): Promise<boolean> {
  return inTransaction(database, async (tx) => {
    await lockUsernameNamespace(tx);
    await lockEntity(tx, "secondary-email-binding-setting");
    await lockAccountProfile(tx, userId);
    await lockEntity(tx, `email-change:${userId}`);
    const row = await tx.emailVerificationCode.findFirst({
      where: { userId, purpose: "EMAIL_CHANGE", consumedAt: null },
      orderBy: { createdAt: "desc" },
    });
    if (!row?.targetEmail || row.expiresAt <= new Date() || row.attempts >= 5)
      return false;
    if (!hashesEqual(hashCode(code), row.codeHash)) {
      await tx.emailVerificationCode.update({
        where: { id: row.id },
        data: { attempts: { increment: 1 } },
      });
      return false;
    }
    const before = await tx.user.findUniqueOrThrow({ where: { id: userId } });
    if (before.mergedIntoId || before.recoveryVoidedAt || before.suspendedAt)
      return false;
    if (before.mustChangePassword === true || before.emailVerifiedAt === null)
      throw new TRPCError({
        code: "FORBIDDEN",
        message:
          "Confirm your email address and password before making account changes.",
      });
    await available(tx, userId, row.targetEmail);
    const previousEmail = before.email ? normalizeEmail(before.email) : null;
    if (previousEmail === row.targetEmail) return false;
    const [settings, emails] = await Promise.all([
      tx.programSettings.findUnique({
        where: { id: "program" },
        select: { secondaryEmailBindingEnabled: true },
      }),
      associatedAccountEmails(tx, userId),
    ]);
    const secondaryEmailBindingEnabled =
      settings?.secondaryEmailBindingEnabled ?? true;
    // associatedAccountEmails unions verified AccountEmail rows with pending
    // SECONDARY_EMAIL challenges; only a verified owned alias counts as already bound.
    const targetIsOwnedAlias = emails.some(
      (address) => address.email === row.targetEmail && address.verifiedAt !== null,
    );
    const replacesPrimary = !secondaryEmailBindingEnabled && !targetIsOwnedAlias;
    if (
      !replacesPrimary &&
      !emails.some((address) => address.email === row.targetEmail) &&
      before.emailVerifiedAt &&
      emails.length >= MAX_SECONDARY_EMAILS + 1
    )
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "Remove a secondary address before adding another.",
      });
    await tx.emailVerificationCode.update({
      where: { id: row.id },
      data: { consumedAt: new Date() },
    });
    try {
      await tx.user.update({
        where: { id: userId },
        data: { email: row.targetEmail, emailVerifiedAt: new Date() },
      });
      // When secondary-email binding is disabled, changing to a brand-new primary
      // replaces the previous primary instead of retaining it as a new secondary alias.
      // Deleting after User.update lets the DB trigger insert the new primary and
      // queue primary_changed security notices before revoking the removed alias.
      if (replacesPrimary && previousEmail) {
        const now = new Date();
        await tx.accountEmail.deleteMany({
          where: { userId, email: previousEmail },
        });
        await tx.passwordResetToken.updateMany({
          where: { userId, targetEmail: previousEmail, consumedAt: null },
          data: { consumedAt: now },
        });
        await tx.emailVerificationCode.updateMany({
          where: {
            userId,
            consumedAt: null,
            OR: [
              { targetEmail: previousEmail },
              { purpose: { in: ["LOGIN_2FA", "PASSWORD_CHANGE"] } },
            ],
          },
          data: { consumedAt: now },
        });
      }
      // A replacement can complete a pending secondary challenge for this account.
      await tx.emailVerificationCode.updateMany({
        where: {
          userId,
          purpose: "SECONDARY_EMAIL",
          targetEmail: row.targetEmail,
          consumedAt: null,
        },
        data: { consumedAt: new Date() },
      });
      if (before.tutorId)
        await tx.tutor.update({
          where: { id: before.tutorId },
          data: { email: row.targetEmail },
        });
      if (before.studentId)
        await tx.tutee.update({
          where: { id: before.studentId },
          data: { email: row.targetEmail },
        });
    } catch (error) {
      if (isUniqueConstraintError(error)) {
        throw new TRPCError({
          code: "CONFLICT",
          message: "That address is unavailable.",
          cause: error,
        });
      }
      throw error;
    }
    await tx.auditLog.create({
      data: {
        userId,
        userName: before.name ?? before.username ?? null,
        action: "Verified account email change",
        entity: "User",
        entityId: userId,
        operation: "account.confirmEmailChange",
      },
    });
    return true;
  });
}
