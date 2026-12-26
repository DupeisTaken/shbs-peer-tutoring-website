/**
 * Email-based login 2FA via a one-time code.
 *
 * Codes use six numeric digits, independently of mixed five-character invitation keys. Only the
 * HMAC hash is stored, codes are single-use, and each new login code supersedes older unconsumed
 * login codes for the same user.
 */
import { emailText, normalizeEmailLocale } from "~/lib/email-locale";

import {
  codeEmailCopy,
  codeValidityPhrasing,
  emailDeadline,
} from "~/server/email/direct-email-copy";
import { db } from "~/server/db";
import { emailSender, isEmailDeliveryAvailable } from "~/server/email/sender";
import { getProgramTimeZone } from "~/server/program/time-zone-reader";
import { normalizeEmailCode, EMAIL_CODE_LENGTH } from "./code";
import { hashCode, freshEmailCode } from "./registration";
import { hashesEqual } from "~/server/auth/timing-safe";

/** Length of the emailed code. */
export const CODE_LENGTH = EMAIL_CODE_LENGTH;
/** How long an issued code stays valid. */
export const CODE_TTL_MINUTES = 10;
/** Max verification attempts before a code is rejected. */
export const MAX_CODE_ATTEMPTS = 5;

/** Thrown when a pending 2FA flow can no longer be continued and the user must sign in again. */
export class LoginTwoFactorExpiredError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LoginTwoFactorExpiredError";
  }
}

export interface IssueLoginCodeOptions {
  /** On resend, lock and require this exact unconsumed, unexpired LOGIN_2FA row before superseding. */
  expectedCodeRowId?: string;
  /** Optional absolute expiry ceiling (e.g., pending-2FA lifetime cap from `issuedAt`). */
  maxExpiresAt?: Date;
}

/** Issue and email a fresh login code for a user. Returns the target email, code row id, and expiry. */
export async function issueLoginCode(
  userId: string,
  verifiedSessionVersion: number,
  options?: IssueLoginCodeOptions,
): Promise<{ email: string; codeRowId: string; expiresAt: Date }> {
  if (!isEmailDeliveryAvailable("SECURITY")) {
    throw new Error(
      "Email delivery is unavailable; refusing to issue a login code.",
    );
  }

  let code = "";
  const now = new Date();
  const rawExpiresAt = new Date(now.getTime() + CODE_TTL_MINUTES * 60_000);
  const expiresAt =
    options?.maxExpiresAt && options.maxExpiresAt < rawExpiresAt
      ? options.maxExpiresAt
      : rawExpiresAt;
  if (expiresAt <= now) {
    throw new LoginTwoFactorExpiredError(
      "Pending sign-in challenge has expired; sign in again.",
    );
  }

  const issued = await db.$transaction(async (tx) => {
    // Serialize with password rotation before issuing a code. A request whose password was
    // verified before the rotation must not create a fresh login grant afterward.
    await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${userId} FOR UPDATE`;
    const current = await tx.user.findUnique({
      where: { id: userId },
      select: {
        email: true,
        emailLocale: true,
        name: true,
        twoFactorEnabled: true,
        sessionVersion: true,
        mergedIntoId: true,
        recoveryVoidedAt: true,
      },
    });
    if (
      !current ||
      !current.twoFactorEnabled ||
      current.mergedIntoId ||
      current.recoveryVoidedAt ||
      current.sessionVersion !== verifiedSessionVersion
    )
      throw new LoginTwoFactorExpiredError(
        "Credentials changed; sign in again before requesting a login code.",
      );
    if (options?.expectedCodeRowId) {
      const locked = await tx.$queryRaw<{ id: string; attempts?: number }[]>`
        SELECT id, attempts FROM "EmailVerificationCode"
        WHERE id = ${options.expectedCodeRowId}
          AND "userId" = ${userId}
          AND purpose = 'LOGIN_2FA'::"VerificationPurpose"
          AND "consumedAt" IS NULL
          AND "expiresAt" > ${now}
          AND attempts < ${MAX_CODE_ATTEMPTS}
        FOR UPDATE
      `;
      const activeRow = locked[0];
      if (
        !activeRow?.id ||
        (typeof activeRow.attempts === "number" &&
          activeRow.attempts >= MAX_CODE_ATTEMPTS)
      ) {
        throw new LoginTwoFactorExpiredError(
          "Pending sign-in challenge expired, was already consumed, or exceeded maximum attempts.",
        );
      }
    }
    const previous = await tx.emailVerificationCode.findFirst({
      where: { userId, purpose: "LOGIN_2FA", consumedAt: null },
      orderBy: { createdAt: "desc" },
      select: { codeHash: true },
    });
    code = freshEmailCode([previous?.codeHash]);
    await tx.emailVerificationCode.deleteMany({
      where: { userId, purpose: "LOGIN_2FA", consumedAt: null },
    });
    const created = await tx.emailVerificationCode.create({
      data: {
        userId,
        purpose: "LOGIN_2FA",
        codeHash: hashCode(code),
        expiresAt,
      },
      select: { id: true },
    });
    const timeZone = await getProgramTimeZone(tx);
    return { user: current, codeRowId: created.id, timeZone };
  });

  const locale = normalizeEmailLocale(issued.user.emailLocale);
  const validity = codeValidityPhrasing(now, expiresAt, locale);
  const deadline = emailDeadline(
    { at: expiresAt, timeZone: issued.timeZone },
    { en: "Code expires", zh: "验证码有效期至" },
    locale,
  );
  try {
    await emailSender.send({
      category: "SECURITY",
      to: issued.user.email,
      ...codeEmailCopy({
        locale,
        preview: emailText(locale, {
          en: `Enter this 6-digit code ${validity.within} to finish signing in.`,
          zh: `${validity.within}输入 6 位验证码以完成登录。`,
        }),
        subject: emailText(locale, {
          en: "Sign-In Code",
          zh: "登录验证码",
        }),
        code,
        eyebrow: emailText(locale, {
          en: "SIGN IN",
          zh: "登录验证",
        }),
        body: [
          emailText(locale, {
            en: `Enter this 6-digit code on the website to finish signing in. It ${validity.expiresIn}.`,
            zh: `请在网站输入此 6 位验证码以完成登录，${validity.expiresIn}。`,
          }),
          deadline,
          emailText(locale, {
            en: "Didn't just try to sign in? Change your password right away or contact the program team.",
            zh: "如果刚才不是你在尝试登录，请立即修改密码或联系项目团队。",
          }),
        ].join("\n\n"),
      }),
    });
  } catch (err) {
    // Retire the undelivered code so an SMTP failure never leaves an unusable row or blocks retries.
    try {
      await db.emailVerificationCode.deleteMany({
        where: { id: issued.codeRowId, consumedAt: null },
      });
    } catch {
      // Preserve the original delivery failure.
    }
    throw err;
  }

  return { email: issued.user.email, codeRowId: issued.codeRowId, expiresAt };
}

/**
 * Verify and consume the active unexpired login code for a user inside a row-locked transaction.
 * When `expectedCodeRowId` is supplied (from the signed pending 2FA cookie), verification is
 * cryptographically pinned to that exact challenge row.
 */
export async function verifyLoginCode(
  userId: string,
  code: string,
  expectedCodeRowId?: string,
): Promise<boolean> {
  if (!code || code.length > 30) return false;
  const candidateHash = hashCode(normalizeEmailCode(code));
  return db.$transaction(async (tx) => {
    const locked = expectedCodeRowId
      ? await tx.$queryRaw<{ id: string }[]>`
          SELECT id FROM "EmailVerificationCode"
          WHERE id = ${expectedCodeRowId}
            AND "userId" = ${userId}
            AND purpose = 'LOGIN_2FA'::"VerificationPurpose"
            AND "consumedAt" IS NULL
          FOR UPDATE
        `
      : await tx.$queryRaw<{ id: string }[]>`
          SELECT id FROM "EmailVerificationCode"
          WHERE "userId" = ${userId}
            AND purpose = 'LOGIN_2FA'::"VerificationPurpose"
            AND "consumedAt" IS NULL
          ORDER BY "createdAt" DESC
          LIMIT 1
          FOR UPDATE
        `;
    const lockedId = locked[0]?.id;
    if (!lockedId) return false;

    const row = await tx.emailVerificationCode.findUnique({
      where: { id: lockedId },
    });
    const now = new Date();
    if (!row || row.consumedAt || row.expiresAt < now || row.attempts >= MAX_CODE_ATTEMPTS) {
      return false;
    }

    if (!hashesEqual(row.codeHash, candidateHash)) {
      await tx.emailVerificationCode.update({
        where: { id: row.id },
        data: { attempts: { increment: 1 } },
      });
      return false;
    }

    await tx.emailVerificationCode.update({
      where: { id: row.id },
      data: { consumedAt: now },
    });
    return true;
  });
}
