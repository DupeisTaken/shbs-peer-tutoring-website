/**
 * Step-up verification via an emailed one-time code.
 *
 * Used to re-confirm a signed-in user before a sensitive change — changing a password
 * (purpose PASSWORD_CHANGE) or, when login 2FA is enabled, changing security/email settings
 * (disable 2FA, primary/secondary email changes). A fresh 6-digit code is emailed to the
 * account's current verified primary email; only its HMAC hash is stored in
 * `EmailVerificationCode` (keyed with AUTH_SECRET, never the plaintext). Verification is
 * constant-time, single-use, expiring, row-locked, attempt-capped, and bound to
 * `(userId, operation, sessionVersion)`.
 *
 * When email isn't configured, the shared sender logs the code in development. Production fails
 * closed before creating a code so a sensitive flow cannot claim that undeliverable mail was sent.
 *
 * Node runtime only (DB + Node crypto + SMTP).
 */
import { TRPCError } from "@trpc/server";
import { emailText, normalizeEmailLocale } from "~/lib/email-locale";
import type { VerificationPurpose } from "../../../generated/prisma";

import { db } from "~/server/db";
import { lockAccountProfile } from "~/server/account-profile";
import { getFeatures } from "~/server/program/features";
import { inTransaction, lockEntity, type DomainDb } from "~/server/transactions";
import { emailSender, isEmailDeliveryAvailable } from "~/server/email/sender";
import { codeEmailCopy } from "~/server/email/direct-email-copy";
import {
  verificationPurposeLabels,
  verificationSubjectLabels,
} from "~/server/email/required-notice-details";
import { normalizeEmailCode } from "./code";
import { hashCode, freshEmailCode } from "./registration";
import { hashesEqual } from "~/server/auth/timing-safe";

/** How long an emailed step-up code stays valid. */
export const STEP_UP_CODE_TTL_MINUTES = 15;
/** Max guesses before a code is rejected (defence in depth). */
const MAX_STEP_UP_ATTEMPTS = 6;

export const SECURITY_STEP_UP_OPERATIONS = [
  "disable_2fa",
  "request_email_change",
  "request_secondary_email",
  "manage_secondary_email",
] as const;

export type SecurityStepUpOperation =
  (typeof SECURITY_STEP_UP_OPERATIONS)[number];

const securityStepUpActionLabels: Record<
  SecurityStepUpOperation,
  { en: string; zh: string }
> = {
  disable_2fa: {
    en: "turn off two-factor authentication",
    zh: "关闭双重验证",
  },
  request_email_change: {
    en: "request a primary email change",
    zh: "申请更改主邮箱",
  },
  request_secondary_email: {
    en: "add a secondary email address",
    zh: "添加备用邮箱",
  },
  manage_secondary_email: {
    en: "update your secondary email settings",
    zh: "更改备用邮箱设置",
  },
};

const securityStepUpSubjectLabels: Record<
  SecurityStepUpOperation,
  { en: string; zh: string }
> = {
  disable_2fa: {
    en: "Two-Factor Security Code",
    zh: "关闭双重验证确认码",
  },
  request_email_change: {
    en: "Primary Email Security Code",
    zh: "更改主邮箱确认码",
  },
  request_secondary_email: {
    en: "Secondary Email Security Code",
    zh: "添加备用邮箱确认码",
  },
  manage_secondary_email: {
    en: "Account Email Security Code",
    zh: "管理备用邮箱确认码",
  },
};

/** Bind each security-setting step-up code to `(operation, sessionVersion)` in `targetEmail`. */
export function securityStepUpScope(
  operation: SecurityStepUpOperation,
  sessionVersion: number,
): string {
  return `step-up:${operation}:sv:${sessionVersion}`;
}

function securityStepUpPrefix(operation: SecurityStepUpOperation): string {
  return `step-up:${operation}:`;
}

/**
 * Issue and email a fresh step-up code for a user. Supersedes any earlier unconsumed code for the
 * same purpose (they're deleted first, so only the newest is valid). Returns the user's email so
 * the caller can show a masked "sent to …" hint.
 */
export async function issueStepUpCode(
  userId: string,
  purpose: VerificationPurpose,
  database: DomainDb = db,
  options?: { expectedPasswordHash?: string },
): Promise<{ email: string }> {
  if (!isEmailDeliveryAvailable("SECURITY")) {
    throw new Error(
      "Email delivery is unavailable; refusing to issue a step-up code.",
    );
  }

  let code = "";
  const expiresAt = new Date(Date.now() + STEP_UP_CODE_TTL_MINUTES * 60_000);
  const issued = await inTransaction(database, async (tx) => {
    // Canonical lock order: program:period (feature toggles / refresh) ->
    // username-namespace -> account-profile -> User FOR UPDATE.
    await lockEntity(tx, "program:period");
    await lockAccountProfile(tx, userId);
    const current = await tx.user.findUniqueOrThrow({
      where: { id: userId },
      select: {
        email: true,
        emailLocale: true,
        name: true,
        suspendedAt: true,
        mergedIntoId: true,
        recoveryVoidedAt: true,
        mustChangePassword: true,
        emailVerifiedAt: true,
        passwordHash: true,
      },
    });
    if (current.mergedIntoId || current.recoveryVoidedAt) {
      throw new TRPCError({
        code: "UNAUTHORIZED",
        message: "This login has been retired.",
      });
    }
    if (current.suspendedAt) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "This login is suspended.",
      });
    }
    if (purpose === "PASSWORD_CHANGE") {
      if (
        current.mustChangePassword === true ||
        current.emailVerifiedAt === null
      ) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message:
            "Confirm your email address and password before making account changes.",
        });
      }
      if (!current.passwordHash) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Current password is incorrect.",
        });
      }
    }
    if (
      options?.expectedPasswordHash !== undefined &&
      current.passwordHash !== options.expectedPasswordHash
    ) {
      throw new TRPCError({
        code: "CONFLICT",
        message:
          "Your credentials changed. Sign in again before requesting a code.",
      });
    }
    if (purpose === "PASSWORD_CHANGE") {
      const { EMAIL_2FA } = await getFeatures(tx);
      if (!EMAIL_2FA) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message:
            "Email two-factor authentication is disabled for this program.",
        });
      }
    }
    const previous = await tx.emailVerificationCode.findFirst({
      where: { userId, purpose, targetEmail: null, consumedAt: null },
      orderBy: { createdAt: "desc" },
      select: { codeHash: true },
    });
    code = freshEmailCode([previous?.codeHash]);
    await tx.emailVerificationCode.deleteMany({
      where: { userId, purpose, targetEmail: null, consumedAt: null },
    });
    await tx.emailVerificationCode.create({
      data: {
        userId,
        purpose,
        targetEmail: null,
        codeHash: hashCode(code),
        expiresAt,
      },
    });
    return { user: current };
  });

  const action = verificationPurposeLabels[purpose];
  const locale = normalizeEmailLocale(issued.user.emailLocale);
  await emailSender.send({
    category: "SECURITY",
    to: issued.user.email,
    ...codeEmailCopy({
      locale,
      preview: emailText(locale, {
        en: `Enter this 6-digit code within ${STEP_UP_CODE_TTL_MINUTES} minutes to ${action.en}.`,
        zh: `请在 ${STEP_UP_CODE_TTL_MINUTES} 分钟内输入 6 位验证码以${action.zh}。`,
      }),
      subject: emailText(locale, verificationSubjectLabels[purpose]),
      code,
      eyebrow: emailText(locale, { en: "ACCOUNT SECURITY", zh: "账号安全" }),
      body: emailText(locale, {
        en: `Enter this 6-digit code on the website to ${action.en}. It expires in ${STEP_UP_CODE_TTL_MINUTES} minutes.\n\nNothing changes until you enter the code. If you didn't request this, ignore this email and consider updating your password.`,
        zh: `请在网站输入此 6 位验证码以${action.zh}，验证码 ${STEP_UP_CODE_TTL_MINUTES} 分钟内有效。\n\n输入验证码前不会生效。如果这不是你的操作，请忽略此邮件并留意账号密码安全。`,
      }),
    }),
  });

  return { email: issued.user.email };
}

/**
 * Issue a single-use existing-factor step-up code to the user's current verified primary email
 * for sensitive security settings when login 2FA is active (`EMAIL_2FA && twoFactorEnabled`).
 * Bound to `(userId, operation, sessionVersion)` and fails closed if mail delivery is unavailable.
 */
export async function issueSecurityStepUpCode(
  userId: string,
  operation: SecurityStepUpOperation,
  database: DomainDb = db,
  options?: { expectedPasswordHash?: string },
): Promise<{ email: string }> {
  if (!isEmailDeliveryAvailable("SECURITY")) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: "Email delivery is unavailable. Contact the program team.",
    });
  }

  let code = "";
  let createdRowId = "";
  const expiresAt = new Date(Date.now() + STEP_UP_CODE_TTL_MINUTES * 60_000);
  const issued = await inTransaction(database, async (tx) => {
    await lockEntity(tx, "program:period");
    await lockAccountProfile(tx, userId);
    const current = await tx.user.findUniqueOrThrow({
      where: { id: userId },
      select: {
        email: true,
        emailLocale: true,
        name: true,
        suspendedAt: true,
        mergedIntoId: true,
        recoveryVoidedAt: true,
        mustChangePassword: true,
        emailVerifiedAt: true,
        passwordHash: true,
        twoFactorEnabled: true,
        sessionVersion: true,
      },
    });
    if (current.mergedIntoId || current.recoveryVoidedAt) {
      throw new TRPCError({
        code: "UNAUTHORIZED",
        message: "This login has been retired.",
      });
    }
    if (current.suspendedAt) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "This login is suspended.",
      });
    }
    if (
      current.mustChangePassword === true ||
      current.emailVerifiedAt === null
    ) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message:
          "Confirm your email address and password before making account changes.",
      });
    }
    if (!current.passwordHash) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "Current password is incorrect.",
      });
    }
    if (
      options?.expectedPasswordHash !== undefined &&
      current.passwordHash !== options.expectedPasswordHash
    ) {
      throw new TRPCError({
        code: "CONFLICT",
        message:
          "Your credentials changed. Sign in again before requesting a code.",
      });
    }
    const { EMAIL_2FA } = await getFeatures(tx);
    if (!EMAIL_2FA || !current.twoFactorEnabled) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "Two-factor step-up verification is not active for this account.",
      });
    }
    const scope = securityStepUpScope(operation, current.sessionVersion);
    const prefix = securityStepUpPrefix(operation);
    const previous = await tx.emailVerificationCode.findFirst({
      where: {
        userId,
        purpose: "PASSWORD_CHANGE",
        targetEmail: { startsWith: prefix },
        consumedAt: null,
      },
      orderBy: { createdAt: "desc" },
      select: { codeHash: true },
    });
    code = freshEmailCode([previous?.codeHash]);
    await tx.emailVerificationCode.deleteMany({
      where: {
        userId,
        purpose: "PASSWORD_CHANGE",
        targetEmail: { startsWith: prefix },
        consumedAt: null,
      },
    });
    const created = await tx.emailVerificationCode.create({
      data: {
        userId,
        purpose: "PASSWORD_CHANGE",
        targetEmail: scope,
        codeHash: hashCode(code),
        expiresAt,
      },
      select: { id: true },
    });
    createdRowId = created.id;
    return { user: current };
  });

  const action = securityStepUpActionLabels[operation];
  const locale = normalizeEmailLocale(issued.user.emailLocale);
  try {
    await emailSender.send({
      category: "SECURITY",
      to: issued.user.email,
      ...codeEmailCopy({
        locale,
        preview: emailText(locale, {
          en: `Enter this 6-digit code within ${STEP_UP_CODE_TTL_MINUTES} minutes to ${action.en}.`,
          zh: `请在 ${STEP_UP_CODE_TTL_MINUTES} 分钟内输入 6 位验证码以${action.zh}。`,
        }),
        subject: emailText(locale, securityStepUpSubjectLabels[operation]),
        code,
        eyebrow: emailText(locale, { en: "ACCOUNT SECURITY", zh: "账号安全" }),
        body: emailText(locale, {
          en: `Enter this 6-digit code on the website to ${action.en}. It expires in ${STEP_UP_CODE_TTL_MINUTES} minutes.\n\nNothing changes until you enter the code. If you didn't request this, ignore this email and consider updating your password.`,
          zh: `请在网站输入此 6 位验证码以${action.zh}，验证码 ${STEP_UP_CODE_TTL_MINUTES} 分钟内有效。\n\n输入验证码前不会生效。如果这不是你的操作，请忽略此邮件并留意账号密码安全。`,
        }),
      }),
    });
  } catch (error) {
    if (createdRowId) {
      try {
        await database.emailVerificationCode.deleteMany({
          where: { id: createdRowId, consumedAt: null },
        });
      } catch {
        // Preserve the original delivery failure.
      }
    }
    throw error;
  }

  return { email: issued.user.email };
}

export type StepUpError =
  "no-code" | "expired" | "too-many-attempts" | "incorrect";

export function stepUpErrorMessage(error: StepUpError): string {
  return error === "expired"
    ? "That code has expired. Request a new one."
    : error === "too-many-attempts"
      ? "Too many attempts. Request a new code."
      : error === "no-code"
        ? "Request a verification code first."
        : "That code is incorrect.";
}

/**
 * Verify a step-up code inside a row-locked transaction. Checks the latest unconsumed code for
 * the purpose; on success marks it consumed and returns ok. A wrong guess increments `attempts`
 * and fails closed once the cap is hit. Returns a typed error reason rather than throwing.
 */
export async function verifyStepUpCode(
  userId: string,
  purpose: VerificationPurpose,
  code: string,
  database: DomainDb = db,
): Promise<{ ok: true } | { ok: false; error: StepUpError }> {
  if (!code || code.length > 30) {
    return { ok: false, error: "incorrect" };
  }
  const normalized = normalizeEmailCode(code);
  if (!normalized) {
    return { ok: false, error: "incorrect" };
  }
  const candidateHash = hashCode(normalized);
  return inTransaction(database, async (tx) => {
    await lockAccountProfile(tx, userId);
    const user = await tx.user.findUnique({
      where: { id: userId },
      select: {
        suspendedAt: true,
        mergedIntoId: true,
        recoveryVoidedAt: true,
      },
    });
    if (!user || user.mergedIntoId || user.recoveryVoidedAt) {
      throw new TRPCError({
        code: "UNAUTHORIZED",
        message: "This login has been retired.",
      });
    }
    if (user.suspendedAt) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "This login is suspended.",
      });
    }

    const locked = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM "EmailVerificationCode"
      WHERE "userId" = ${userId}
        AND purpose = ${purpose}::"VerificationPurpose"
        AND "targetEmail" IS NULL
        AND "consumedAt" IS NULL
      ORDER BY "createdAt" DESC
      LIMIT 1
      FOR UPDATE
    `;
    const lockedId = locked[0]?.id;
    if (!lockedId) return { ok: false, error: "no-code" as const };

    const row = await tx.emailVerificationCode.findUnique({
      where: { id: lockedId },
    });
    const now = new Date();
    if (!row || row.consumedAt) return { ok: false, error: "no-code" as const };
    if (row.expiresAt < now) return { ok: false, error: "expired" as const };
    if (row.attempts >= MAX_STEP_UP_ATTEMPTS)
      return { ok: false, error: "too-many-attempts" as const };

    if (!hashesEqual(row.codeHash, candidateHash)) {
      await tx.emailVerificationCode.update({
        where: { id: row.id },
        data: { attempts: { increment: 1 } },
      });
      return { ok: false, error: "incorrect" as const };
    }

    await tx.emailVerificationCode.update({
      where: { id: row.id },
      data: { consumedAt: now },
    });
    return { ok: true as const };
  });
}

/**
 * Verify and atomically consume an operation- and sessionVersion-bound security step-up code.
 * Must run inside the caller's locked transaction (or acquires `lockAccountProfile` when standalone).
 */
export async function verifySecurityStepUpCode(
  userId: string,
  operation: SecurityStepUpOperation,
  code: string,
  database: DomainDb = db,
  options?: { skipLock?: boolean },
): Promise<{ ok: true } | { ok: false; error: StepUpError }> {
  if (!code || code.length > 30) {
    return { ok: false, error: "incorrect" };
  }
  const normalized = normalizeEmailCode(code);
  if (!normalized) {
    return { ok: false, error: "incorrect" };
  }
  const candidateHash = hashCode(normalized);
  return inTransaction(database, async (tx) => {
    if (!options?.skipLock) {
      await lockAccountProfile(tx, userId);
    }
    const user = await tx.user.findUnique({
      where: { id: userId },
      select: {
        suspendedAt: true,
        mergedIntoId: true,
        recoveryVoidedAt: true,
        sessionVersion: true,
      },
    });
    if (!user || user.mergedIntoId || user.recoveryVoidedAt) {
      throw new TRPCError({
        code: "UNAUTHORIZED",
        message: "This login has been retired.",
      });
    }
    if (user.suspendedAt) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "This login is suspended.",
      });
    }

    const scope = securityStepUpScope(operation, user.sessionVersion);
    const locked = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM "EmailVerificationCode"
      WHERE "userId" = ${userId}
        AND purpose = 'PASSWORD_CHANGE'::"VerificationPurpose"
        AND "targetEmail" = ${scope}
        AND "consumedAt" IS NULL
      ORDER BY "createdAt" DESC
      LIMIT 1
      FOR UPDATE
    `;
    const lockedId = locked[0]?.id;
    if (!lockedId) return { ok: false, error: "no-code" as const };

    const row = await tx.emailVerificationCode.findUnique({
      where: { id: lockedId },
    });
    const now = new Date();
    if (!row || row.consumedAt) return { ok: false, error: "no-code" as const };
    if (row.expiresAt < now) return { ok: false, error: "expired" as const };
    if (row.attempts >= MAX_STEP_UP_ATTEMPTS)
      return { ok: false, error: "too-many-attempts" as const };

    if (!hashesEqual(row.codeHash, candidateHash)) {
      await tx.emailVerificationCode.update({
        where: { id: row.id },
        data: { attempts: { increment: 1 } },
      });
      return { ok: false, error: "incorrect" as const };
    }

    await tx.emailVerificationCode.update({
      where: { id: row.id },
      data: { consumedAt: now },
    });
    return { ok: true as const };
  });
}
