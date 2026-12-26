import { isEmailCodeFormat } from "~/lib/registration-code";
import { PASSWORD_MAX_LENGTH } from "~/lib/password-contract";
import { continueInEmailedInvitation } from "~/server/auth/legacy-invitation";
import { optionalPersonNameFields } from "~/lib/person-name";
import { preferredLatinNameSchema } from "~/lib/username";
import { isSchoolYear } from "~/lib/period";
/**
 * Public self-registration flow (no auth). A prospective tutor turns a mixed five-character registration code
 * (issued + handed out by an admin/coordinator) into a fully-verified account at /register:
 *   check       -> validate the code, return any prefill / email binding
 *   sendEmailCode -> email a four-digit code to the chosen address
 *   verifyEmail -> confirm that emailed code
 *   complete    -> set name / grade / password, creating + linking the Tutor and login
 *
 * Every step re-validates the plaintext code and is rate-limited (per IP + per code) on top of the
 * code's own attempt counter. See src/server/auth/registration.ts for the core logic.
 */
import { TRPCError } from "@trpc/server";
import { z } from "zod";

import { createTRPCRouter, publicProcedure } from "~/server/api/trpc";
import { peekRateLimit, rateLimit } from "~/server/rate-limit";
import { withSignupAdmission } from "~/server/signup-admission";
import { isEmailDeliveryAvailable } from "~/server/email/sender";
import { trustedClientIp } from "~/server/auth/client-ip";
import {
  registrationCompletionProof,
  confirmEmailCode,
  resolveUsableCode,
  setEmailVerification,
} from "~/server/auth/registration";
import { normalizeRegCode, normalizeEmailCode } from "~/server/auth/code";
import { hashesEqual } from "~/server/auth/timing-safe";
import {
  abortStagedAccountInvitation,
  deliverAccountInvitation,
  dispatchStagedAccountInvitation,
  stageAccountInvitation,
  type StagedAccountInvitation,
} from "~/server/auth/account-invitations";
import { databaseScope } from "~/server/db-scope";
import { inTransaction } from "~/server/transactions";
import { lockUsernameNamespace } from "~/server/auth/username";

/** The admin-issued security key: normalized (uppercase, separators stripped) to 5 alphanumerics.
 *  Validity (existence/expiry/use) is checked by lookup, so a wrong-but-well-formed code yields a
 *  friendly "not valid" rather than a raw schema error. */
const codeInput = z
  .string()
  .transform(normalizeRegCode)
  .pipe(z.string().regex(/^[0-9A-Z]{5}$/));
/** New mailbox codes have six digits; outstanding 4-digit and five-character codes stay valid. */
const emailCodeInput = z
  .string()
  .max(30)
  .transform(normalizeEmailCode)
  .refine(isEmailCodeFormat);

/** Resolve client IP exclusively from the trusted reverse-proxy boundary. */
function clientIp(headers: Headers): string {
  return trustedClientIp(headers);
}

/** Throw a friendly TRPCError for a code-resolution failure. */
function codeError(error: string): never {
  const message =
    error === "used"
      ? "This registration code has already been used."
      : error === "expired"
        ? "This registration code has expired. Ask for a new one."
        : error === "too-many-attempts"
          ? "Too many attempts on this code. Ask for a new one."
          : "That registration code isn't valid.";
  throw new TRPCError({ code: "BAD_REQUEST", message });
}

const REG_RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000;
const REG_MAX_PER_IP = 150;
const REG_MAX_GLOBAL = 600;

function enforceRateLimit(key: string, max: number): void {
  const res = rateLimit(key, { max, windowMs: REG_RATE_LIMIT_WINDOW_MS });
  if (!res.ok) {
    throw new TRPCError({
      code: "TOO_MANY_REQUESTS",
      message: "Too many attempts. Please wait a few minutes and try again.",
    });
  }
}

function enforcePeekRateLimit(key: string, max: number): void {
  const res = peekRateLimit(key, { max, windowMs: REG_RATE_LIMIT_WINDOW_MS });
  if (!res.ok) {
    throw new TRPCError({
      code: "TOO_MANY_REQUESTS",
      message: "Too many attempts. Please wait a few minutes and try again.",
    });
  }
}

/**
 * Enforce per-IP, existing-code peek, and global limits BEFORE DB lookup so
 * random/invalid codes never allocate per-code rate-limit buckets. Charge the
 * per-code bucket only after `resolveUsableCode` confirms the code exists.
 */
async function resolveCodeWithRateLimits(
  headers: Headers,
  perCodeKey: string,
  perCodeMax: number,
  code: string,
) {
  const ip = clientIp(headers);
  enforceRateLimit(`reg:ip:${ip}`, REG_MAX_PER_IP);
  enforcePeekRateLimit(perCodeKey, perCodeMax);
  enforceRateLimit("reg:global", REG_MAX_GLOBAL);

  const resolved = await resolveUsableCode(code);
  if (resolved.ok || resolved.error !== "not-found") {
    enforceRateLimit(perCodeKey, perCodeMax);
  }
  if (!resolved.ok) codeError(resolved.error);
  return resolved.row;
}

export const registrationRouter = createTRPCRouter({
  /** Validate a code without exposing pre-verification PII or account kind. */
  check: publicProcedure
    .input(z.object({ code: codeInput }))
    .mutation(async ({ ctx, input }) => {
      const row = await resolveCodeWithRateLimits(
        ctx.headers,
        `reg:code:${input.code}`,
        10,
        input.code,
      );
      return {
        ok: true,
        emailVerified: !!row.emailVerifiedAt,
      };
    }),

  /** Stage email verification and email a six-digit code to the chosen address. */
  sendEmailCode: publicProcedure
    .input(z.object({ code: codeInput, email: z.string().trim().email() }))
    .mutation(async ({ ctx, input }) =>
      withSignupAdmission(
        ctx.db,
        ctx.headers,
        "mail",
        input.email,
        async () => {
          if (!isEmailDeliveryAvailable("SECURITY")) {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message:
                "Email verification is temporarily unavailable. Contact the program team.",
            });
          }
          const row = await resolveCodeWithRateLimits(
            ctx.headers,
            `reg:email:${input.code}`,
            6,
            input.code,
          );

          const topLevel =
            !databaseScope.getStore() && "$transaction" in ctx.db;
          let stagedInvitation: StagedAccountInvitation | undefined;
          let prepared: {
            codeId: string;
            stagedHash: string;
            regPrior: {
              pendingEmail: string | null;
              emailCodeHash: string | null;
              emailCodeExpiresAt: Date | null;
              emailCodeAttempts: number;
              emailVerifiedAt: Date | null;
            };
            invitation: StagedAccountInvitation;
          };
          try {
            prepared = await inTransaction(ctx.db, async (tx) => {
              await lockUsernameNamespace(tx);
              const staged = await setEmailVerification(row, input.email, tx);
              if (!staged.ok) {
                if (staged.error === "conflict") {
                  throw new TRPCError({
                    code: "CONFLICT",
                    message:
                      "This registration code changed. Please try again.",
                  });
                }
                throw new TRPCError({
                  code: "BAD_REQUEST",
                  message: "This code is tied to a different email address.",
                });
              }
              const refreshed = await tx.registrationCode.findUniqueOrThrow({
                where: { id: row.id },
              });
              stagedInvitation = await stageAccountInvitation(
                tx,
                {
                  kind: refreshed.kind,
                  email: input.email,
                  code: staged.emailCode,
                  sourceKey: `staff:${refreshed.id}:${refreshed.emailCodeHash}`,
                  source: {
                    type: "staff",
                    id: refreshed.id,
                    challenge: refreshed.emailCodeHash!,
                  },
                },
                { deferSend: topLevel },
              );
              return {
                codeId: refreshed.id,
                stagedHash: staged.stagedHash,
                regPrior: staged.prior,
                invitation: stagedInvitation,
              };
            });
          } catch (error) {
            abortStagedAccountInvitation(stagedInvitation, error);
            throw error;
          }

          // Deliver outside the transaction so SMTP I/O never holds `lockUsernameNamespace`
          // or rolls back a delivered code on the 20s tx timeout. Restore RegistrationCode
          // ONLY when AccountInvitation compensation actually matched and committed so
          // post-SMTP audit errors or concurrent guesses never create split-brain state.
          const invitation = await dispatchStagedAccountInvitation(
            ctx.db,
            prepared.invitation,
            {
              onSendCompensated: async () => {
                await ctx.db.registrationCode.updateMany({
                  where: {
                    id: prepared.codeId,
                    usedAt: null,
                    emailCodeHash: prepared.stagedHash,
                    emailVerifiedAt: null,
                    emailCodeAttempts: 0,
                  },
                  data: prepared.regPrior,
                });
              },
            },
          );
          return { ok: true, ...invitation };
        },
      ),
    ),

  /** Compatibility verifier for outstanding staff invitation mail. */
  verifyEmail: publicProcedure
    .input(z.object({ code: codeInput, emailCode: emailCodeInput }))
    .mutation(async ({ ctx, input }) => {
      const row = await resolveCodeWithRateLimits(
        ctx.headers,
        `reg:verify:${input.code}`,
        10,
        input.code,
      );

      const confirmed = await confirmEmailCode(row, input.emailCode);
      if (!confirmed.ok) {
        const message =
          confirmed.error === "expired"
            ? "That code expired. Request a new one."
            : confirmed.error === "too-many-attempts"
              ? "Too many attempts. Request a new code."
              : confirmed.error === "no-pending"
                ? "Send yourself a verification code first."
                : "That code is incorrect.";
        throw new TRPCError({ code: "BAD_REQUEST", message });
      }
      return { ok: true, completionProof: confirmed.completionProof };
    }),

  /** Exchange old browser proof for the shared invitation; no credential write here. */
  complete: publicProcedure
    .input(
      z.object({
        code: codeInput,
        completionProof: z.string().regex(/^[a-f0-9]{64}$/),
        ...optionalPersonNameFields,
        firstName: optionalPersonNameFields.firstName.unwrap(),
        lastName: optionalPersonNameFields.lastName.unwrap(),
        preferredLatinName: preferredLatinNameSchema,
        alternativeNames: z.string().trim().max(200).optional(),
        gradeLevel: z.number().int().min(1).max(12).nullable().optional(),
        gradeSchoolYear: z.string().refine(isSchoolYear).nullable().optional(),
        password: z.string().min(8).max(PASSWORD_MAX_LENGTH),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const row = await resolveCodeWithRateLimits(
        ctx.headers,
        `reg:complete:${input.code}`,
        10,
        input.code,
      );
      if (
        !row.emailVerifiedAt ||
        !row.emailCodeHash ||
        !row.pendingEmail ||
        !hashesEqual(
          input.completionProof,
          registrationCompletionProof(
            "invitation",
            row.id,
            row.emailCodeHash,
            row.emailVerifiedAt,
          ),
        )
      )
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Verify your email before finishing.",
        });
      // Cached pre-deployment clients exchange their valid proof for the shared invitation.
      // This adapter never creates credentials or attaches participation on the old endpoint.
      await deliverAccountInvitation(ctx.db, {
        kind: row.kind,
        email: row.pendingEmail,
        sourceKey: "staff:" + row.id + ":" + row.emailCodeHash,
        source: { type: "staff", id: row.id, challenge: row.emailCodeHash },
      });
      return continueInEmailedInvitation();
    }),
});
