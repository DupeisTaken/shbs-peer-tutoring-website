import { isEmailCodeFormat } from "~/lib/registration-code";
import { PASSWORD_MAX_LENGTH } from "~/lib/password-contract";
import { continueInEmailedInvitation } from "~/server/auth/legacy-invitation";
import { optionalPersonNameFields } from "~/lib/person-name";
import { captchaGrantInput } from "~/lib/captcha";
import { withProtectedSignup } from "~/server/captcha";
/**
 * Public mailbox verification issues a distinct typed invitation. New accounts receive
 * read-only Viewer access; existing recipients retain their memberships and sign in.
 * Availability and request admission remain source-owned.
 */
import { TRPCError } from "@trpc/server";
import { z } from "zod";

import { createTRPCRouter, publicProcedure } from "~/server/api/trpc";
import { withSignupAdmission, signupMetric } from "~/server/signup-admission";
import { emailSender, isEmailDeliveryAvailable } from "~/server/email/sender";
import { codeEmailCopy } from "~/server/email/direct-email-copy";
import { emailLocaleFromHeaders, emailText, normalizeEmailLocale } from "~/lib/email-locale";
import { getFeatures } from "~/server/program/features";
import { normalizeEmailCode } from "~/server/auth/code";
import {
  VIEWER_CODE_TTL_MINUTES,
  startViewerSignup,
  verifyViewerCode,
} from "~/server/auth/viewer-signup";
import type { db as dbClient } from "~/server/db";
import { inTransaction } from "~/server/transactions";
import { lockUsernameNamespace } from "~/server/auth/username-namespace";
import { invitationEmailOwner, issueViewerAccountInvitation } from "~/server/auth/account-invitations";

async function assertEnabled(db: typeof dbClient): Promise<void> {
  const features = await getFeatures(db);
  if (!features.VIEWER_SIGNUP) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "Viewer registration is currently closed.",
    });
  }
}

export const viewerRouter = createTRPCRouter({
  /** Stage a signup + email a four-digit verification code. */
  start: publicProcedure
    .input(
      z.object({
        captchaGrant: captchaGrantInput,
        ...optionalPersonNameFields,
        name: z.string().trim().max(200),
        affiliation: z.string().trim().min(1).max(200),
        email: z.string().trim().email().max(254),
      }),
    )
    .mutation(async ({ ctx, input }) =>
      withProtectedSignup(
        ctx.db,
        ctx.headers,
        "viewer.start",
        input.email,
        input.captchaGrant,
        async () => {
          await assertEnabled(ctx.db);
          if (!isEmailDeliveryAvailable("SECURITY")) {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message:
                "Email verification is temporarily unavailable. Contact the program team.",
            });
          }

          const email = input.email.trim().toLowerCase();
          try {
            // Commit the staged challenge and release the global username-namespace lock
            // BEFORE SMTP I/O so mail latency never stalls unrelated identity/invitation writes.
            const staged = await inTransaction(ctx.db, async (tx) => {
              await lockUsernameNamespace(tx);
              const prior = await tx.viewerSignup.findUnique({
                where: { email },
              });
              const sourceLocale = emailLocaleFromHeaders(ctx.headers);
              const res = await startViewerSignup(
                { ...input, emailLocale: sourceLocale },
                tx,
              );
              if (!res.ok) throw new Error("Could not stage mailbox challenge");
              const owner = await invitationEmailOwner(tx, email);
              const current = await tx.viewerSignup.findUniqueOrThrow({
                where: { email },
                select: { emailLocale: true, codeHash: true },
              });
              const locale = normalizeEmailLocale(
                owner?.emailLocale ?? current.emailLocale,
              );
              return {
                code: res.code,
                codeHash: current.codeHash,
                locale,
                prior,
              };
            });

            try {
              await emailSender.send({
                category: "SECURITY",
                signup: true,
                to: email,
                ...codeEmailCopy({
                  locale: staged.locale,
                  preview: emailText(staged.locale, {
                    en: `Enter this 6-digit code within ${VIEWER_CODE_TTL_MINUTES} minutes to finish Viewer signup.`,
                    zh: `请在 ${VIEWER_CODE_TTL_MINUTES} 分钟内输入 6 位验证码以完成观察员注册。`,
                  }),
                  subject: emailText(staged.locale, {
                    en: "Verify Viewer Signup",
                    zh: "验证观察员注册",
                  }),
                  code: staged.code,
                  eyebrow: emailText(staged.locale, {
                    en: "EMAIL VERIFICATION",
                    zh: "邮箱验证",
                  }),
                  body: emailText(staged.locale, {
                    en: `Enter this 6-digit code to finish signing up for a read-only Viewer account. It expires in ${VIEWER_CODE_TTL_MINUTES} minutes.\n\nDidn't request this? Ignore this email.`,
                    zh: `输入此 6 位验证码以完成只读观察员账号注册，${VIEWER_CODE_TTL_MINUTES} 分钟内有效。\n\n如非本人申请，忽略此邮件即可。`,
                  }),
                }),
              });
            } catch (sendError) {
              // Compensate only if our staged challenge is still the active unverified row.
              try {
                await inTransaction(ctx.db, async (tx) => {
                  await lockUsernameNamespace(tx);
                  await tx.$queryRaw`SELECT id FROM "ViewerSignup" WHERE email = ${email} FOR UPDATE`;
                  const current = await tx.viewerSignup.findUnique({
                    where: { email },
                  });
                  if (
                    current?.codeHash !== staged.codeHash ||
                    current.verifiedAt !== null ||
                    current.usedAt !== null
                  )
                    return;
                  const guard = {
                    email,
                    codeHash: staged.codeHash,
                    verifiedAt: null,
                    usedAt: null,
                  };
                  if (staged.prior) {
                    await tx.viewerSignup.updateMany({
                      where: guard,
                      data: {
                        emailLocale: staged.prior.emailLocale,
                        firstName: staged.prior.firstName,
                        lastName: staged.prior.lastName,
                        preferredName: staged.prior.preferredName,
                        alternativeNames: staged.prior.alternativeNames,
                        name: staged.prior.name,
                        affiliation: staged.prior.affiliation,
                        codeHash: staged.prior.codeHash,
                        codeExpiresAt: staged.prior.codeExpiresAt,
                        attempts: staged.prior.attempts,
                        verifiedAt: staged.prior.verifiedAt,
                        usedAt: staged.prior.usedAt,
                      },
                    });
                  } else {
                    await tx.viewerSignup.deleteMany({ where: guard });
                  }
                });
              } catch {
                // Preserve the original SMTP failure.
              }
              throw sendError;
            }
          } catch (error) {
            if (error instanceof TRPCError) throw error;
            signupMetric("delivery-failed");
            throw new TRPCError({
              code: "SERVICE_UNAVAILABLE",
              message: "SIGNUP_MAIL_FAILED",
            });
          }
          return { ok: true };
        },
      ),
    ),

  /** Confirm the emailed code. */
  verify: publicProcedure
    .input(
      z.object({
        email: z.string().trim().email().max(254),
        code: z
          .string()
          .max(30)
          .transform(normalizeEmailCode)
          .refine(isEmailCodeFormat),
      }),
    )
    .mutation(async ({ ctx, input }) =>
      withSignupAdmission(
        ctx.db,
        ctx.headers,
        "complete",
        input.email,
        async () => {
          await assertEnabled(ctx.db);

          const res = await verifyViewerCode(input.email, input.code, ctx.db);
          if (!res.ok) {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: "That verification code is invalid or has expired.",
            });
          }
          const invitation = await issueViewerAccountInvitation(
            ctx.db,
            input.email,
            res.completionProof,
            true,
          );
          return {
            ok: true,
            completionProof: res.completionProof,
            ...invitation,
          };
        },
      ),
    ),

  /** Exchange outstanding verification proof for a recipient invitation without writing credentials. */
  complete: publicProcedure
    .input(
      z.object({
        email: z.string().trim().email().max(254),
        password: z.string().min(8).max(PASSWORD_MAX_LENGTH),
        completionProof: z.string().regex(/^[a-f0-9]{64}$/),
      }),
    )
    .mutation(async ({ ctx, input }) =>
      withSignupAdmission(
        ctx.db,
        ctx.headers,
        "complete",
        input.email,
        async () => {
          await assertEnabled(ctx.db);

          await issueViewerAccountInvitation(
            ctx.db,
            input.email,
            input.completionProof,
          );
          return continueInEmailedInvitation();
        },
      ),
    ),
});
