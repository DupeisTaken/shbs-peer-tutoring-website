/**
 * Step-up verification via an emailed one-time code.
 *
 * Used to re-confirm a signed-in user before a sensitive change — currently changing a password
 * (purpose PASSWORD_CHANGE). A fresh 4-digit code is emailed; only its HMAC hash is stored in
 * `EmailVerificationCode` (keyed with AUTH_SECRET, never the plaintext). Verification is
 * constant-time, single-use, expiring, row-locked, and attempt-capped.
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
import { verificationPurposeLabels } from "~/server/email/required-notice-details";
import { hashCode, freshEmailCode } from "./registration";
import { hashesEqual } from "~/server/auth/timing-safe";

/** How long an emailed step-up code stays valid. */
export const STEP_UP_CODE_TTL_MINUTES = 15;
/** Max guesses before a code is rejected (defence in depth). */
const MAX_STEP_UP_ATTEMPTS = 6;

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
      where: { userId, purpose: purpose, consumedAt: null },
      orderBy: { createdAt: "desc" },
      select: { codeHash: true },
    });
    code = freshEmailCode([previous?.codeHash]);
    await tx.emailVerificationCode.deleteMany({
      where: { userId, purpose, consumedAt: null },
    });
    await tx.emailVerificationCode.create({
      data: { userId, purpose, codeHash: hashCode(code), expiresAt },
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
        en: `Enter this 4-digit code within ${STEP_UP_CODE_TTL_MINUTES} minutes to ${action.en}.`,
        zh: `请在 ${STEP_UP_CODE_TTL_MINUTES} 分钟内输入 4 位验证码以${action.zh}。`,
      }),
      subject: emailText(locale, {
        en: `Verification code to ${action.en}`,
        zh: `${action.zh}验证码`,
      }),
      code,
      eyebrow: emailText(locale, { en: "ACCOUNT SECURITY", zh: "账号安全" }),
      body: emailText(locale, {
        en: `Enter this 4-digit code on the website to ${action.en}. It expires in ${STEP_UP_CODE_TTL_MINUTES} minutes.\n\nNothing changes until you enter the code. If you didn't request this, ignore this email and consider updating your password.`,
        zh: `请在网站输入此 4 位验证码以${action.zh}，验证码 ${STEP_UP_CODE_TTL_MINUTES} 分钟内有效。\n\n输入验证码前不会生效。如果这不是你的操作，请忽略此邮件并留意账号密码安全。`,
      }),
    }),
  });

  return { email: issued.user.email };
}

export type StepUpError =
  "no-code" | "expired" | "too-many-attempts" | "incorrect";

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
  const candidateHash = hashCode(code);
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
