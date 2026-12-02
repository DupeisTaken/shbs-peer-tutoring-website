import { signinIdentifiers } from "./signin-identifiers";
import { lockAccountProfile } from "~/server/account-profile";
/**
 * Forgot-password flow. The reset link is emailed via the configured provider (Aliyun Direct
 * Mail — see src/server/email/sender.ts). When email isn't configured, the sender logs the
 * message in dev (so the link is still visible) and warns in production. Node runtime only.
 */
import { createHash, randomBytes } from "crypto";

import { db } from "~/server/db";
import { isEmailDeliveryAvailable } from "~/server/email/sender";
import { sendEmailWithReceipt, type DirectEmailReceipt } from "~/server/email/direct-delivery";
import { linkedEmailCopy } from "~/server/email/direct-email-copy";
import { emailText, normalizeEmailLocale, type EmailLocale } from "~/lib/email-locale";
import { emailOrigin } from "~/server/email/urls";
import { hashPasswordAsync } from "./password";
import { TRPCError } from "@trpc/server";
import { lockEntity } from "~/server/transactions";
import { newPasswordLengthError } from "~/lib/password-contract";

/** Staff can resend setup to an existing account ID, never to a client-supplied address.
 * Uses the existing email-proof/password setup flow and does not alter any participation link. */
export async function issueAccountVerification(
  userId: string,
): Promise<{ emailed: boolean }> {
  const receipt: DirectEmailReceipt = { emailed: false };
  if (!isEmailDeliveryAvailable("SECURITY")) return receipt;
  const token = randomBytes(32).toString("hex");
  const recipient = await db.$transaction(async (tx) => {
    await lockEntity(tx, `account-verification:${userId}`);
    await lockAccountProfile(tx, userId);
    const user = await tx.user.findUniqueOrThrow({ where: { id: userId } });
    if (user.mergedIntoId)
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "This login has been retired.",
      });
    if (user.emailVerifiedAt)
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "This account email is already verified.",
      });
    const recent = await tx.passwordResetToken.count({
      where: { userId, createdAt: { gt: new Date(Date.now() - 60_000) } },
    });
    if (recent)
      throw new TRPCError({
        code: "TOO_MANY_REQUESTS",
        message: "Wait one minute before sending another verification link.",
      });
    await tx.passwordResetToken.create({
      data: {
        userId,
        targetEmail: user.email,
        tokenHash: hashToken(token),
        expiresAt: new Date(Date.now() + SETUP_TOKEN_TTL_MINUTES * 60_000),
      },
    });
    return { email: user.email, locale: normalizeEmailLocale(user.emailLocale) };
  });
  const link = `${appBaseUrl()}/reset-password?token=${token}`;
  await sendEmailWithReceipt({
    category: "SECURITY",
    to: recipient.email,
    ...linkedEmailCopy({
      locale: recipient.locale,
      preview: emailText(recipient.locale, {
        en: "Verify your email and choose a password within 7 days.",
        zh: "请在 7 天内验证邮箱并设置登录密码。",
      }),
      subject: emailText(recipient.locale, { en: "Finish setting up your account", zh: "完成账号验证与设置" }),
      eyebrow: emailText(recipient.locale, { en: "ACCOUNT SETUP", zh: "账号设置" }),
      body: emailText(recipient.locale, {
        en: "The program team sent you this link to verify your email and choose a password. Your existing tutor or tutee participation stays the same. This link expires in 7 days.\n\nIf you weren't expecting this, ignore this email.",
        zh: "项目团队为你发送了此链接，用于验证邮箱并设置密码。你现有的辅导伙伴或学习伙伴身份不受影响。链接 7 天内有效。\n\n如果你没有申请账号，忽略此邮件即可。",
      }),
      action: { label: emailText(recipient.locale, { en: "Set up your account", zh: "设置账号" }), url: link },
    }),
  }, receipt);
  return receipt;
}

/** How long an issued reset token stays valid. */
const TOKEN_TTL_MINUTES = 60;

/** New-account setup links live longer than a routine reset — the tutor may not be expecting it. */
const SETUP_TOKEN_TTL_MINUTES = 7 * 24 * 60; // 7 days

/** Base URL for links in emails (no trailing slash). */
function appBaseUrl(): string {
  return emailOrigin();
}

/** SHA-256 of the token (the plaintext token is high-entropy, so a fast hash is fine). */
function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/**
 * Issue a password-reset token for whoever matches `identifier` (email or tutor username),
 * and "send" the reset link. Always resolves the same way regardless of whether an account
 * was found — callers must show an identical message either way (no account enumeration).
 */
export async function issuePasswordReset(
  identifier: string,
  options?: { mode?: "reset" | "setup" },
): Promise<void> {
  await issuePasswordResetDelivery(identifier, options?.mode ?? "reset");
}

/** Staff setup needs the exact post-commit outcome; public recovery deliberately
 * discards it so unknown accounts and delivery failures cannot expose identity. */
async function issuePasswordResetDelivery(
  identifier: string,
  mode: "reset" | "setup" = "reset",
): Promise<DirectEmailReceipt> {
  const receipt: DirectEmailReceipt = { emailed: false };
  if (!isEmailDeliveryAvailable("SECURITY")) return receipt;

  const id = identifier.trim().toLowerCase();
  if (!id) return receipt;

  const user = await db.user.findFirst({
    where: { mergedIntoId: null, OR: signinIdentifiers(id) },
    select: {
      id: true,
      email: true,
      emails: { where: { verifiedAt: { not: null } }, select: { email: true } },
    },
  });
  if (!user) return receipt; // silently no-op — don't reveal whether the account exists

  const targetEmail = user.emails.some((address) => address.email === id)
    ? id
    : user.email;
  const token = randomBytes(32).toString("hex");
  const issued = await db.$transaction(async (tx) => {
    await lockAccountProfile(tx, user.id);
    const address = await tx.accountEmail.findUnique({
      where: { email: targetEmail },
    });
    const current = await tx.user.findUniqueOrThrow({ where: { id: user.id } });
    if (
      current.mergedIntoId ||
      address?.userId !== user.id ||
      (current.email !== targetEmail && !address.verifiedAt)
    )
      return false;
    await tx.passwordResetToken.create({
      data: {
        userId: user.id,
        targetEmail,
        tokenHash: hashToken(token),
        expiresAt: new Date(Date.now() + TOKEN_TTL_MINUTES * 60_000),
      },
    });
    return { locale: normalizeEmailLocale(current.emailLocale) };
  });
  if (issued) await deliverResetLink(targetEmail, token, issued.locale, receipt, mode);
  return receipt;
}

/**
 * Email the reset link. With a provider configured this sends a real message; otherwise the
 * sender logs it in dev (link included) and warns in production.
 */
async function deliverResetLink(
  to: string,
  token: string,
  locale: EmailLocale,
  receipt: DirectEmailReceipt,
  mode: "reset" | "setup" = "reset",
): Promise<void> {
  const link = `${appBaseUrl()}/reset-password?token=${token}`;
  const isSetup = mode === "setup";

  await sendEmailWithReceipt({
    category: "SECURITY",
    to,
    ...linkedEmailCopy({
      locale,
      preview: emailText(
        locale,
        isSetup
          ? {
              en: `Use the link inside within ${TOKEN_TTL_MINUTES} minutes to confirm your email and set your password.`,
              zh: `请在 ${TOKEN_TTL_MINUTES} 分钟内打开链接以确认邮箱并设置密码。`,
            }
          : {
              en: `Use the link inside within ${TOKEN_TTL_MINUTES} minutes to choose a new password.`,
              zh: `请在 ${TOKEN_TTL_MINUTES} 分钟内打开链接设置新密码。`,
            },
      ),
      subject: emailText(
        locale,
        isSetup
          ? { en: "Finish setting up your account", zh: "完成账号验证与设置" }
          : { en: "Reset your password", zh: "重置密码" },
      ),
      eyebrow: emailText(
        locale,
        isSetup
          ? { en: "ACCOUNT SETUP", zh: "账号设置" }
          : { en: "ACCOUNT RECOVERY", zh: "账号恢复" },
      ),
      body: emailText(
        locale,
        isSetup
          ? {
              en: `Use the button below to confirm your email and set your password. This link expires in ${TOKEN_TTL_MINUTES} minutes.\n\nIf you didn't request this, ignore this email.`,
              zh: `点击下方按钮即可确认邮箱并设置密码，链接 ${TOKEN_TTL_MINUTES} 分钟内有效。\n\n如果这不是你的操作，忽略此邮件即可。`,
            }
          : {
              en: `Use the button below to choose a new password. This link expires in ${TOKEN_TTL_MINUTES} minutes.\n\nDidn't request a password reset? Ignore this email—your password won't change.`,
              zh: `点击下方按钮即可设置新密码，链接 ${TOKEN_TTL_MINUTES} 分钟内有效。\n\n如果这不是你的操作，忽略此邮件即可，你的密码不会改变。`,
            },
      ),
      action: {
        label: emailText(
          locale,
          isSetup
            ? { en: "Set up your account", zh: "设置账号" }
            : { en: "Reset password", zh: "重置密码" },
        ),
        url: link,
      },
    }),
  }, receipt);
}

/**
 * Consume a reset token and set a new password. Returns true on success, false if the
 * token is unknown, expired, or already used. Single-use: the token is marked consumed.
 */
/**
 * Consume a reset token and set a new password. On success returns the account's sign-in
 * identifiers (linked tutor username, if any, + email) so the UI can remind the user of the
 * username tied to the email they just proved they control. Returns null on an invalid/expired
 * token. Verifying the emailed link IS the email check.
 */
export async function resetPassword(
  token: string,
  newPassword: string,
): Promise<{ username: string | null; email: string } | null> {
  // Reject before even inspecting the grant: invalid new credentials must not
  // consume proof, rotate a session, or incur password hashing work.
  const passwordError = newPasswordLengthError(newPassword);
  if (passwordError)
    throw new TRPCError({ code: "BAD_REQUEST", message: passwordError });
  const tokenHash = hashToken(token.trim());

  const record = await db.passwordResetToken.findUnique({
    where: { tokenHash },
  });
  if (!record) return null;
  return db.$transaction(async (tx) => {
    await lockAccountProfile(tx, record.userId);
    const grant = await tx.passwordResetToken.findUnique({
      where: { id: record.id },
    });
    if (
      !grant ||
      grant.consumedAt ||
      grant.expiresAt <= new Date() ||
      !grant.targetEmail
    )
      return null;
    const account = await tx.user.findUniqueOrThrow({
      where: { id: grant.userId },
    });
    const address = await tx.accountEmail.findUnique({
      where: { email: grant.targetEmail },
    });
    if (
      account.mergedIntoId ||
      address?.userId !== account.id ||
      (address.email !== account.email && !address.verifiedAt)
    )
      return null;
    const updated = await tx.user.update({
      where: { id: account.id },
      data: {
        passwordHash: await hashPasswordAsync(newPassword),
        mustChangePassword: false,
        ...(address.email === account.email
          ? { emailVerifiedAt: new Date() }
          : {}),
      },
      select: {
        email: true,
        username: true,
        tutor: { select: { username: true } },
      },
    });
    await tx.passwordResetToken.updateMany({
      where: { userId: account.id, consumedAt: null },
      data: { consumedAt: new Date() },
    });
    return {
      username: updated.username ?? updated.tutor?.username ?? null,
      email: updated.email,
    };
  });
}

/**
 * Invite an accountless tutor through recipient-owned redemption, or send deliberate recovery
 * for an existing linked login. Staff never receive a credential or bearer secret.
 */
export async function issueTutorSetupLink(
  tutorId: string,
  actorId: string,
): Promise<
  { ok: true; delivery: DirectEmailReceipt } | { ok: false; error: "no-tutor" | "no-email" }
> {
  if (!isEmailDeliveryAvailable("SECURITY"))
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message:
        "Email delivery must be configured before sending account setup links.",
    });
  const tutor = await db.tutor.findUnique({
    where: { id: tutorId },
    include: { user: true, retainedOwner: { select: { tutorId: true } } },
  });
  if (!tutor) return { ok: false, error: "no-tutor" };
  if (!tutor.user && tutor.retainedOwner)
    throw new TRPCError({
      code: "BAD_REQUEST",
      message:
        "This tutor record has a retained historical owner. Use existing account recovery.",
    });
  const email = (tutor.user?.email ?? tutor.email)?.trim().toLowerCase();
  if (!email) return { ok: false, error: "no-email" };
  if (tutor.user) {
    // Existing-account recovery remains deliberate and never returns a bearer secret to staff.
    const delivery = await issuePasswordResetDelivery(tutor.user.email);
    return { ok: true, delivery };
  }
  const { issueRegistrationCode, setEmailVerification } =
    await import("./registration");
  const { deliverAccountInvitation } = await import("./account-invitations");
  const delivery: DirectEmailReceipt = { emailed: false };
  const actor = await db.user.findUnique({ where: { id: actorId } });
  if (!actor || !["ADMIN", "HEAD"].includes(actor.role) || actor.suspendedAt || actor.mergedIntoId)
    throw new TRPCError({
      code: "FORBIDDEN",
      message:
        "Only Admin or Head can provision tutor access. Existing account setup links may be resent.",
    });
  // An accountless roster is not a login. Only recipient redemption creates credentials or links
  // participation; the staff action merely authorizes and delivers the typed Tutor invitation.
  await db.$transaction(
    async (tx) => {
      const { lockUsernameNamespace } = await import("./username");
      await lockUsernameNamespace(tx);
      await lockAccountProfile(tx, actor.id);
      const currentActor = await tx.user.findUnique({
        where: { id: actor.id },
      });
      if (!currentActor || !["ADMIN", "HEAD"].includes(currentActor.role) || currentActor.suspendedAt || currentActor.mergedIntoId)
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "Only Admin or Head can provision tutor access.",
        });
      // Match history linking/combination: namespace -> account -> Tutor row.
      // The preflight may predate a committed owner or login attachment; only
      // this locked read can authorize an accountless invitation and recipient.
      await tx.$queryRaw`SELECT id FROM "Tutor" WHERE id = ${tutorId} FOR UPDATE`;
      const currentTutor = await tx.tutor.findUnique({
        where: { id: tutorId },
        include: {
          user: { select: { id: true } },
          retainedOwner: { select: { tutorId: true } },
        },
      });
      if (!currentTutor)
        throw new TRPCError({ code: "NOT_FOUND", message: "Tutor not found." });
      if (currentTutor.retainedOwner)
        throw new TRPCError({
          code: "BAD_REQUEST",
          message:
            "This tutor record has a retained historical owner. Use existing account recovery.",
        });
      if (currentTutor.user)
        throw new TRPCError({
          code: "CONFLICT",
          message:
            "This tutor now has an attached login. Refresh before sending setup.",
        });
      const currentEmail = currentTutor.email?.trim().toLowerCase();
      if (!currentEmail)
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Add an email for this tutor before sending a setup link.",
        });
      const issued = await issueRegistrationCode(
        {
          tutorId,
          email: currentEmail,
          kind: "TUTOR",
          label: currentTutor.englishName?.trim() || null,
          issuedById: actor.id,
          issuedByName: actor.name,
        },
        tx,
      );
      const row = await tx.registrationCode.findUniqueOrThrow({
        where: { id: issued.id },
      });
      const staged = await setEmailVerification(row, currentEmail, tx);
      if (!staged.ok)
        throw new TRPCError({
          code: "CONFLICT",
          message: "Invitation changed. Retry sending setup.",
        });
      const current = await tx.registrationCode.findUniqueOrThrow({
        where: { id: issued.id },
      });
      await deliverAccountInvitation(tx, {
        kind: "TUTOR",
        email: currentEmail,
        code: staged.emailCode,
        // This fresh source never replaces an earlier usable invitation. The
        // receipt reports the later SMTP outcome without undoing committed grants.
        deliveryReceipt: delivery,
        sourceKey: "staff:" + current.id + ":" + current.emailCodeHash,
        source: {
          type: "staff",
          id: current.id,
          challenge: current.emailCodeHash!,
        },
      });
    },
    { timeout: 20000 },
  );
  return { ok: true, delivery };
}
