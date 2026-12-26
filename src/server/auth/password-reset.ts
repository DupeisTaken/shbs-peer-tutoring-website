import { signinIdentifiers } from "./signin-identifiers";
import { lockAccountProfile } from "~/server/account-profile";
import { lockUsernameNamespace } from "./username-namespace";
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
import { hashPasswordAsync, newPasswordPolicyError } from "./password";
import { TRPCError } from "@trpc/server";
import { rateLimit } from "~/server/rate-limit";
import { logWarn } from "~/server/observability/logger";
import { recordAudit } from "~/server/audit/log";
import {
  inTransaction,
  lockEntity,
  type DomainDb,
} from "~/server/transactions";
import { newPasswordLengthError } from "~/lib/password-contract";

type PasswordResetTokenPurpose = "RESET" | "SETUP";

/**
 * Purpose-scoped supersession: revokes prior unconsumed tokens of the SAME explicit `purpose`
 * only AFTER SMTP accepts the replacement link, so:
 * 1) a failed SMTP resend never destroys a user's existing working setup/reset grant, and
 * 2) a public forgot-password RESET request never revokes an active SETUP link (whether
 *    7-day staff verification, 60-minute onboarding/alternate setup, or a pre-migration LEGACY row).
 */
async function supersedePriorPasswordTokens(
  database: DomainDb,
  userId: string,
  purpose: PasswordResetTokenPurpose,
  excludeTokenId: string,
): Promise<void> {
  const tokenDelegate = database.passwordResetToken as
    | Partial<typeof database.passwordResetToken>
    | undefined;
  if (typeof tokenDelegate?.updateMany !== "function") {
    return;
  }
  try {
    await tokenDelegate.updateMany({
      where: {
        userId,
        purpose,
        consumedAt: null,
        id: { not: excludeTokenId },
      },
      data: { consumedAt: new Date() },
    });
  } catch (error) {
    logWarn("password-reset", "supersede_prior_tokens_failed", {
      userId,
      purpose,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

/** Staff can resend setup to an existing account ID, never to a client-supplied address.
 * Uses the existing email-proof/password setup flow and does not alter any participation link. */
export async function issueAccountVerification(
  userId: string,
  actorId?: string,
  database: DomainDb = db,
): Promise<{ emailed: boolean }> {
  const receipt: DirectEmailReceipt = { emailed: false };
  if (!isEmailDeliveryAvailable("SECURITY")) return receipt;
  const token = randomBytes(32).toString("hex");
  const recipient = await inTransaction(database, async (tx) => {
    // Canonical lock order: username-namespace -> account-profile:* -> sorted User locks
    // (FOR UPDATE for target, FOR SHARE for distinct actor) -> account-verification:*.
    await lockUsernameNamespace(tx);
    await lockEntity(tx, `account-profile:${userId}`);
    const rowLockIds = actorId
      ? [...new Set([actorId, userId])].sort()
      : [userId];
    for (const id of rowLockIds) {
      if (id === userId) {
        await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${id} FOR UPDATE`;
      } else {
        await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${id} FOR SHARE`;
      }
    }
    if (actorId) {
      const currentActor = await tx.user.findUnique({ where: { id: actorId } });
      if (
        !currentActor ||
        !["COORDINATOR", "ADMIN", "HEAD"].includes(currentActor.role) ||
        currentActor.suspendedAt ||
        currentActor.mergedIntoId ||
        currentActor.recoveryVoidedAt
      ) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "Management access required.",
        });
      }
    }
    await lockEntity(tx, `account-verification:${userId}`);
    const user = await tx.user.findUniqueOrThrow({ where: { id: userId } });
    if (user.mergedIntoId || user.recoveryVoidedAt)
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
    const now = new Date();
    const created = (await tx.passwordResetToken.create({
      data: {
        userId,
        targetEmail: user.email,
        purpose: "SETUP",
        tokenHash: hashToken(token),
        createdAt: now,
        expiresAt: new Date(now.getTime() + SETUP_TOKEN_TTL_MINUTES * 60_000),
      },
    })) as { id?: string } | undefined;
    return {
      email: user.email,
      locale: normalizeEmailLocale(user.emailLocale),
      tokenId: created?.id ?? null,
    };
  });
  const link = `${appBaseUrl()}/reset-password?token=${token}`;
  await sendEmailWithReceipt(
    {
      category: "SECURITY",
      to: recipient.email,
      ...linkedEmailCopy({
        locale: recipient.locale,
        preview: emailText(recipient.locale, {
          en: "Verify your email and choose a password within 7 days.",
          zh: "请在 7 天内验证邮箱并设置登录密码。",
        }),
        subject: emailText(recipient.locale, { en: "Finish Account Setup", zh: "完成账号设置" }),
        eyebrow: emailText(recipient.locale, { en: "ACCOUNT SETUP", zh: "账号设置" }),
        body: emailText(recipient.locale, {
          en: "The program team sent you this link to verify your email and choose a password. Your existing tutor or tutee participation stays the same. This link expires in 7 days.\n\nIf you weren't expecting this, ignore this email.",
          zh: "项目团队为你发送了此链接，用于验证邮箱并设置密码。你现有的辅导伙伴或学习伙伴身份不受影响。链接 7 天内有效。\n\n如果你没有申请账号，忽略此邮件即可。",
        }),
        action: { label: emailText(recipient.locale, { en: "Set up your account", zh: "设置账号" }), url: link },
      }),
    },
    receipt,
    async ({ deferred }) => {
      if (recipient.tokenId) {
        await supersedePriorPasswordTokens(
          deferred ? db : database,
          userId,
          "SETUP",
          recipient.tokenId,
        );
      }
    },
  );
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
const PASSWORD_RESET_TOKEN_RE = /^[a-f0-9]{64}$/i;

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

/**
 * Authenticated onboarding setup delivery: binds directly to `userId` under
 * canonical lock order (`username-namespace` -> `account-profile:${userId}` ->
 * `User FOR UPDATE`), verifies live email, suspension, retirement, and
 * onboarding state under lock, and returns the exact post-commit delivery
 * receipt so callers do not falsely report `{ sent: true }` when no setup
 * email was emitted.
 */
export async function issueOnboardingSetup(
  userId: string,
  database: DomainDb = db,
): Promise<DirectEmailReceipt> {
  const receipt: DirectEmailReceipt = { emailed: false };
  if (!isEmailDeliveryAvailable("SECURITY")) return receipt;
  const id = userId.trim();
  if (!id) return receipt;

  const token = randomBytes(32).toString("hex");
  const issued = await inTransaction(database, async (tx) => {
    // Canonical lock order: username-namespace -> account-profile:* -> User FOR UPDATE.
    await lockUsernameNamespace(tx);
    await lockEntity(tx, `account-profile:${id}`);
    const locked = await tx.$queryRaw<
      Array<{ id: string }>
    >`SELECT id FROM "User" WHERE id = ${id} FOR UPDATE`;
    if (Array.isArray(locked) && locked.length === 0) return false;
    const current = await tx.user.findUniqueOrThrow({ where: { id } });
    const liveEmail = current.email?.trim().toLowerCase();
    if (
      !liveEmail ||
      current.mergedIntoId ||
      current.recoveryVoidedAt ||
      current.suspendedAt ||
      (current.emailVerifiedAt && !current.mustChangePassword)
    )
      return false;
    const address = await tx.accountEmail.findUnique({
      where: { email: liveEmail },
    });
    if (address?.userId !== id) return false;
    const now = new Date();
    const created = (await tx.passwordResetToken.create({
      data: {
        userId: id,
        targetEmail: liveEmail,
        purpose: "SETUP",
        tokenHash: hashToken(token),
        createdAt: now,
        expiresAt: new Date(now.getTime() + TOKEN_TTL_MINUTES * 60_000),
      },
    })) as { id?: string } | undefined;
    return {
      email: liveEmail,
      locale: normalizeEmailLocale(current.emailLocale),
      tokenId: created?.id ?? null,
    };
  });
  if (issued) {
    await deliverResetLink(
      issued.email,
      token,
      issued.locale,
      receipt,
      "setup",
      async ({ deferred }) => {
        if (issued.tokenId) {
          await supersedePriorPasswordTokens(
            deferred ? db : database,
            id,
            "SETUP",
            issued.tokenId,
          );
        }
      },
    );
  }
  return receipt;
}

/** Staff setup needs the exact post-commit outcome; public recovery deliberately
 * discards it so unknown accounts and delivery failures cannot expose identity. */
async function issuePasswordResetDelivery(
  identifier: string,
  mode: "reset" | "setup" = "reset",
  actorId?: string,
  database: DomainDb = db,
  auditTutorSetup?: { tutorId: string },
): Promise<DirectEmailReceipt> {
  const receipt: DirectEmailReceipt = { emailed: false };
  if (!isEmailDeliveryAvailable("SECURITY")) return receipt;

  const id = identifier.trim().toLowerCase();
  if (!id) return receipt;

  const user = await database.user.findFirst({
    where: {
      mergedIntoId: null,
      recoveryVoidedAt: null,
      OR: signinIdentifiers(id),
    },
    select: {
      id: true,
      email: true,
      emails: { where: { verifiedAt: { not: null } }, select: { email: true } },
    },
  });
  if (!user) {
    if (actorId) {
      await inTransaction(database, async (tx) => {
        await lockUsernameNamespace(tx);
        await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${actorId} FOR SHARE`;
        const currentActor = await tx.user.findUnique({ where: { id: actorId } });
        if (
          !currentActor ||
          !["COORDINATOR", "ADMIN", "HEAD"].includes(currentActor.role) ||
          currentActor.suspendedAt ||
          currentActor.mergedIntoId ||
          currentActor.recoveryVoidedAt
        ) {
          throw new TRPCError({
            code: "FORBIDDEN",
            message: "Management access required.",
          });
        }
      });
    }
    return receipt; // silently no-op — don't reveal whether the account exists
  }

  // Canonical per-user cap across primary email, secondary emails, and username aliases.
  // Silently return the identical receipt so anti-enumeration is preserved.
  if (
    !actorId &&
    mode === "reset" &&
    !rateLimit(`pwreset:user:${user.id}`, {
      max: 3,
      windowMs: 60 * 60_000,
    }).ok
  ) {
    return receipt;
  }

  const targetEmail = user.emails.some((address) => address.email === id)
    ? id
    : user.email;
  const token = randomBytes(32).toString("hex");
  const issued = await inTransaction(database, async (tx) => {
    // Canonical lock order: username-namespace -> account-profile:* -> sorted User locks.
    await lockUsernameNamespace(tx);
    await lockEntity(tx, `account-profile:${user.id}`);
    const rowLockIds = actorId
      ? [...new Set([actorId, user.id])].sort()
      : [user.id];
    for (const rowId of rowLockIds) {
      if (rowId === user.id) {
        await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${rowId} FOR UPDATE`;
      } else {
        await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${rowId} FOR SHARE`;
      }
    }
    let liveActorName: string | null = null;
    if (actorId) {
      const currentActor = await tx.user.findUnique({ where: { id: actorId } });
      if (
        !currentActor ||
        !["COORDINATOR", "ADMIN", "HEAD"].includes(currentActor.role) ||
        currentActor.suspendedAt ||
        currentActor.mergedIntoId ||
        currentActor.recoveryVoidedAt
      ) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "Management access required.",
        });
      }
      liveActorName = currentActor.name ?? currentActor.username ?? null;
      if (
        mode === "reset" &&
        !rateLimit(`pwreset:user:${user.id}`, {
          max: 3,
          windowMs: 60 * 60_000,
        }).ok
      ) {
        return false;
      }
    }
    const address = await tx.accountEmail.findUnique({
      where: { email: targetEmail },
    });
    const current = await tx.user.findUniqueOrThrow({ where: { id: user.id } });
    if (
      current.mergedIntoId ||
      current.recoveryVoidedAt ||
      (mode === "setup" &&
        (current.suspendedAt ||
          (current.emailVerifiedAt && !current.mustChangePassword))) ||
      address?.userId !== user.id ||
      (current.email !== targetEmail && !address.verifiedAt)
    )
      return false;
    const now = new Date();
    const tokenPurpose: PasswordResetTokenPurpose =
      mode === "setup" ? "SETUP" : "RESET";
    const created = (await tx.passwordResetToken.create({
      data: {
        userId: user.id,
        targetEmail,
        purpose: tokenPurpose,
        tokenHash: hashToken(token),
        createdAt: now,
        expiresAt: new Date(now.getTime() + TOKEN_TTL_MINUTES * 60_000),
      },
    })) as { id?: string } | undefined;
    if (auditTutorSetup && actorId) {
      const lockedTutor = await tx.tutor.findUnique({
        where: { id: auditTutorSetup.tutorId },
        select: { englishName: true },
      });
      const trimmedName = lockedTutor?.englishName?.trim() ?? "";
      const tutorLabel = trimmedName.length > 0 ? trimmedName : "tutor";
      await recordAudit(
        {
          userId: actorId,
          userName: liveActorName,
          operation: "admin.sendTutorSetup",
          action: `Requested account setup email for ${tutorLabel}`,
          entity: "Tutor",
          entityId: auditTutorSetup.tutorId,
        },
        tx,
      );
    }
    return {
      locale: normalizeEmailLocale(current.emailLocale),
      purpose: tokenPurpose,
      tokenId: created?.id ?? null,
    };
  });
  if (issued) {
    await deliverResetLink(
      targetEmail,
      token,
      issued.locale,
      receipt,
      mode,
      async ({ deferred }) => {
        if (issued.tokenId) {
          await supersedePriorPasswordTokens(
            deferred ? db : database,
            user.id,
            issued.purpose,
            issued.tokenId,
          );
        }
      },
    );
  }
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
  onAccepted?: (ctx: { deferred: boolean }) => Promise<void>,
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
          ? { en: "Finish Account Setup", zh: "完成账号设置" }
          : { en: "Reset Your Password", zh: "重置密码" },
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
  }, receipt, onAccepted);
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
  database: DomainDb = db,
): Promise<{ username: string | null; email: string } | null> {
  // Reject before even inspecting the grant: invalid new credentials must not
  // consume proof, rotate a session, or incur password hashing work.
  const passwordError =
    newPasswordLengthError(newPassword) ?? newPasswordPolicyError(newPassword);
  if (passwordError)
    throw new TRPCError({ code: "BAD_REQUEST", message: passwordError });
  const normalizedToken = token.trim();
  if (!PASSWORD_RESET_TOKEN_RE.test(normalizedToken)) return null;
  const tokenHash = hashToken(normalizedToken);

  const record = await database.passwordResetToken.findUnique({
    where: { tokenHash },
  });
  if (!record) return null;
  return inTransaction(database, async (tx) => {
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
      include: { tutor: { select: { username: true } } },
    });
    const address = await tx.accountEmail.findUnique({
      where: { email: grant.targetEmail },
    });
    if (
      account.mergedIntoId ||
      account.recoveryVoidedAt ||
      address?.userId !== account.id ||
      (address.email !== account.email && !address.verifiedAt)
    )
      return null;
    const identityPasswordError = newPasswordPolicyError(newPassword, {
      email: account.email,
      username: account.username ?? account.tutor?.username,
    });
    if (identityPasswordError)
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: identityPasswordError,
      });
    const now = new Date();
    const updated = await tx.user.update({
      where: { id: account.id },
      data: {
        passwordHash: await hashPasswordAsync(newPassword),
        mustChangePassword: false,
        ...(address.email === account.email
          ? { emailVerifiedAt: now }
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
      data: { consumedAt: now },
    });
    // Revoke any unconsumed 2FA or password-change step-up codes issued prior to reset.
    await tx.emailVerificationCode.updateMany({
      where: {
        userId: account.id,
        purpose: { in: ["LOGIN_2FA", "PASSWORD_CHANGE"] },
        consumedAt: null,
      },
      data: { consumedAt: now },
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
  database: DomainDb = db,
  options?: { recordSetupAudit?: boolean },
): Promise<
  { ok: true; delivery: DirectEmailReceipt } | { ok: false; error: "no-tutor" | "no-email" }
> {
  if (!isEmailDeliveryAvailable("SECURITY"))
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message:
        "Email delivery must be configured before sending account setup links.",
    });
  const tutor = await database.tutor.findUnique({
    where: { id: tutorId },
    include: { user: true, retainedOwner: { select: { tutorId: true } } },
  });
  if (!tutor) return { ok: false, error: "no-tutor" };
  if (tutor.user && (tutor.user.mergedIntoId || tutor.user.recoveryVoidedAt))
    throw new TRPCError({
      code: "CONFLICT",
      message: "This tutor's linked login was retired or recovery-voided.",
    });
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
    // Re-verify the tutor-user link, live email, and management authority atomically under
    // canonical lock order: username-namespace -> account-profile -> sorted User -> Tutor FOR UPDATE.
    const linkedUserId = tutor.user.id;
    const token = randomBytes(32).toString("hex");
    const delivery: DirectEmailReceipt = { emailed: false };
    const issued = await inTransaction(database, async (tx) => {
      await lockUsernameNamespace(tx);
      await lockEntity(tx, `account-profile:${linkedUserId}`);
      const rowLockIds = [...new Set([actorId, linkedUserId])].sort();
      for (const rowId of rowLockIds) {
        if (rowId === linkedUserId) {
          await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${rowId} FOR UPDATE`;
        } else {
          await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${rowId} FOR SHARE`;
        }
      }
      const currentActor = await tx.user.findUnique({
        where: { id: actorId },
      });
      if (
        !currentActor ||
        !["COORDINATOR", "ADMIN", "HEAD"].includes(currentActor.role) ||
        currentActor.suspendedAt ||
        currentActor.mergedIntoId ||
        currentActor.recoveryVoidedAt
      ) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "Management access required.",
        });
      }
      await tx.$queryRaw`SELECT id FROM "Tutor" WHERE id = ${tutorId} FOR UPDATE`;
      const currentTutor = await tx.tutor.findUnique({
        where: { id: tutorId },
        include: {
          user: {
            select: {
              id: true,
              email: true,
              emailLocale: true,
              mergedIntoId: true,
              recoveryVoidedAt: true,
            },
          },
        },
      });
      if (currentTutor?.user?.id !== linkedUserId) {
        throw new TRPCError({
          code: "CONFLICT",
          message:
            "This tutor's linked login changed while sending setup. Refresh and try again.",
        });
      }
      if (
        currentTutor.user.mergedIntoId ||
        currentTutor.user.recoveryVoidedAt
      ) {
        throw new TRPCError({
          code: "CONFLICT",
          message: "This tutor's linked login was retired or recovery-voided.",
        });
      }
      const liveEmail = currentTutor.user.email?.trim().toLowerCase();
      if (!liveEmail || liveEmail !== email) {
        throw new TRPCError({
          code: "CONFLICT",
          message:
            "This tutor's linked email changed while sending setup. Refresh and try again.",
        });
      }
      const address = await tx.accountEmail.findUnique({
        where: { email: liveEmail },
      });
      if (address?.userId !== linkedUserId) {
        throw new TRPCError({
          code: "CONFLICT",
          message:
            "This tutor's linked email changed while sending setup. Refresh and try again.",
        });
      }
      if (
        !rateLimit(`pwreset:user:${linkedUserId}`, {
          max: 3,
          windowMs: 60 * 60_000,
        }).ok
      ) {
        return false;
      }
      const now = new Date();
      const created = (await tx.passwordResetToken.create({
        data: {
          userId: linkedUserId,
          targetEmail: liveEmail,
          purpose: "RESET",
          tokenHash: hashToken(token),
          createdAt: now,
          expiresAt: new Date(now.getTime() + TOKEN_TTL_MINUTES * 60_000),
        },
      })) as { id?: string } | undefined;
      if (options?.recordSetupAudit) {
        const liveActorName = currentActor.name ?? currentActor.username ?? null;
        const trimmedName = currentTutor.englishName?.trim() ?? "";
        const tutorLabel = trimmedName.length > 0 ? trimmedName : "tutor";
        await recordAudit(
          {
            userId: actorId,
            userName: liveActorName,
            operation: "admin.sendTutorSetup",
            action: `Requested account setup email for ${tutorLabel}`,
            entity: "Tutor",
            entityId: tutorId,
          },
          tx,
        );
      }
      return {
        userId: linkedUserId,
        email: liveEmail,
        locale: normalizeEmailLocale(currentTutor.user.emailLocale),
        tokenId: created?.id ?? null,
      };
    });
    if (issued) {
      await deliverResetLink(
        issued.email,
        token,
        issued.locale,
        delivery,
        "reset",
        async ({ deferred }) => {
          if (issued.tokenId) {
            await supersedePriorPasswordTokens(
              deferred ? db : database,
              issued.userId,
              "RESET",
              issued.tokenId,
            );
          }
        },
      );
    }
    return { ok: true, delivery };
  }
  const { issueRegistrationCode, setEmailVerification } =
    await import("./registration");
  const { deliverAccountInvitation } = await import("./account-invitations");
  const delivery: DirectEmailReceipt = { emailed: false };
  const actor = await database.user.findUnique({ where: { id: actorId } });
  if (
    !actor ||
    !["ADMIN", "HEAD"].includes(actor.role) ||
    actor.suspendedAt ||
    actor.mergedIntoId ||
    actor.recoveryVoidedAt
  )
    throw new TRPCError({
      code: "FORBIDDEN",
      message:
        "Only Admin or Head can provision tutor access. Existing account setup links may be resent.",
    });
  // An accountless roster is not a login. Only recipient redemption creates credentials or links
  // participation; the staff action merely authorizes and delivers the typed Tutor invitation.
  await inTransaction(
    database,
    async (tx) => {
      const { lockUsernameNamespace } = await import("./username");
      await lockUsernameNamespace(tx);
      await lockAccountProfile(tx, actor.id);
      const currentActor = await tx.user.findUnique({
        where: { id: actor.id },
      });
      if (
        !currentActor ||
        !["ADMIN", "HEAD"].includes(currentActor.role) ||
        currentActor.suspendedAt ||
        currentActor.mergedIntoId ||
        currentActor.recoveryVoidedAt
      )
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
          user: {
            select: { id: true, mergedIntoId: true, recoveryVoidedAt: true },
          },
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
      if (currentTutor.user) {
        if (currentTutor.user.mergedIntoId || currentTutor.user.recoveryVoidedAt)
          throw new TRPCError({
            code: "CONFLICT",
            message: "This tutor's linked login was retired or recovery-voided.",
          });
        throw new TRPCError({
          code: "CONFLICT",
          message:
            "This tutor now has an attached login. Refresh before sending setup.",
        });
      }
      const currentEmail = currentTutor.email?.trim().toLowerCase();
      if (!currentEmail)
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Add an email for this tutor before sending a setup link.",
        });
      const liveActorName = currentActor.name ?? currentActor.username ?? null;
      const issued = await issueRegistrationCode(
        {
          tutorId,
          email: currentEmail,
          kind: "TUTOR",
          label: currentTutor.englishName?.trim() || null,
          issuedById: currentActor.id,
          issuedByName: liveActorName,
          skipLock: true,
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
      if (options?.recordSetupAudit) {
        await recordAudit(
          {
            userId: currentActor.id,
            userName: liveActorName,
            operation: "admin.sendTutorSetup",
            action: `Requested account setup email for ${currentTutor.englishName?.trim() || "tutor"}`,
            entity: "Tutor",
            entityId: tutorId,
          },
          tx,
        );
      }
    },
    { timeout: 20000 },
  );
  return { ok: true, delivery };
}
