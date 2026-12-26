import { createHash } from "node:crypto";
import { emailLocaleFromHeaders } from "~/lib/email-locale";
import { continueInEmailedInvitation } from "~/server/auth/legacy-invitation";
import { captchaGrantInput } from "~/lib/captcha";
import { publicCaptcha, withProtectedSignup } from "~/server/captcha";
import {
  withSignupAdmission,
  withSignupLease,
} from "~/server/signup-admission";
import { readPublicSignupTransition } from "~/server/program/public-signup-transition";
import { readStudentSignupRestriction } from "~/server/student-intake-restriction";
import { databaseScope } from "~/server/db-scope";
import { inTransaction } from "~/server/transactions";
import { getSignupSettingsBundle } from "~/server/program/signup-fields";
import {
  ACTIVE_COURSE_SUBJECT_WHERE,
  courseChoices,
} from "~/server/course-choices";
import { issueSurveyAccountInvitation } from "~/server/auth/account-invitations";
import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { recoveryDraftReference } from "~/lib/recovery-workflow";
import { readRecoveryWorkflowDraft } from "~/server/recovery/workflow-draft";
import type { AppPrismaClient } from "~/server/db";
import {
  stageStudentSignupIntent,
  recoverStudentSignupIntent,
  resendStudentSignupIntent,
  studentSignupAdmissionLane,
} from "~/server/student-signup-intents";

import {
  createTRPCRouter,
  publicProcedure,
  protectedProcedure,
  adminProcedure,
} from "~/server/api/trpc";
import { localizedPolicy } from "~/server/policy";
import { publicSignupPolicy } from "~/server/policy-acceptance";
import { signedInSurveyAnswersInput } from "~/lib/student-signup";
import {
  resolveSignedInAccountPrefills,
  resolveSignedInSignupAccount,
  signedInAccountIdentityFields,
} from "~/server/auth/signed-in-signup";
import { ownedStudentIds } from "~/server/student-ownership";
import {
  recoverSignedInStudentSignup,
  submitSignedInStudentSignup,
} from "~/server/student-signup-signed-in";
import {
  surveyInput,
  surveyToken,
  resendSurvey,
  inspectSurvey,
  pendingSurveys,
} from "~/server/student-survey";

/**
 * Public-facing tutee signup. Anyone (no login) can submit the form; the record is
 * created with status PENDING for an admin to review and assign to a tutor. Subject
 * choices and available time slots are drawn from the admin-managed catalogs.
 */
// A school may share one public IP; keep the network burst allowance generous.
// The separate per-email limiter still constrains repeated requests and email delivery.
const publicSubmission = surveyInput.extend({
  // A newly accepted request must stay bound to the period the applicant reviewed.
  expectedTermId: z.string().min(1),
  captchaGrant: captchaGrantInput,
  clientKey: z.string().uuid(),
  recoveryDraft: recoveryDraftReference.optional(),
});
/** Completion must disclose an already committed signup even if a later change
 * makes its optional recovery draft unavailable. It never performs adoption. */
async function recoveryDraftAcknowledgement<T extends { intentId: string }>(
  db: AppPrismaClient,
  receipt: T,
  reference: z.infer<typeof recoveryDraftReference> | undefined,
  userId: string | undefined,
) {
  if (!reference) return receipt;
  let recoveryDraftState: "CONSUMED" | "PENDING_REVIEW" | "UNAVAILABLE" =
    "UNAVAILABLE";
  if (userId) {
    const intent = await db.studentSignupIntent.findUnique({
      where: { id: receipt.intentId },
      select: { surveyId: true, submittedByUserId: true },
    });
    if (intent?.submittedByUserId === userId) {
      try {
        const draft = await readRecoveryWorkflowDraft(
          db,
          { draftId: reference.draftId },
          { id: userId },
        );
        recoveryDraftState =
          draft.state === "CONSUMED" &&
          draft.submittedSurveyId === intent.surveyId &&
          draft.version === reference.expectedVersion + 1
            ? "CONSUMED"
            : "PENDING_REVIEW";
      } catch (error) {
        if (!(error instanceof TRPCError)) throw error;
      }
    }
  }
  return { ...receipt, recoveryDraftState };
}
async function submitTuteeSignup(
  db: AppPrismaClient,
  headers: Headers,
  input: z.infer<typeof publicSubmission>,
  userId?: string,
) {
  const answers = surveyInput.parse(input);
  // Bounded indexed precheck keeps fresh signups from entering and draining the
  // "complete" admission lane; locked recovery + a second check inside the
  // per-clientKey lease remain authoritative for retries and races.
  const keyHash = createHash("sha256").update(input.clientKey).digest("hex");
  const existingIntent = await db.studentSignupIntent.findUnique({
    where: { keyHash },
    select: { id: true },
  });
  if (existingIntent) {
    // Recover an accepted exact intent before consuming a fresh CAPTCHA/mail cooldown.
    // This completion lane cannot authorize or run another write or delivery.
    const accepted = await withSignupAdmission(
      db,
      headers,
      "complete",
      input.clientKey,
      () => recoverStudentSignupIntent(db, answers, input.clientKey, userId),
    );
    if (accepted)
      return recoveryDraftAcknowledgement(
        db,
        accepted,
        input.recoveryDraft,
        userId,
      );
  }
  if (input.recoveryDraft && !userId) {
    throw new TRPCError({ code: "UNAUTHORIZED" });
  }
  // Cover the pre-stage admission window without unbounded waits or a reusable CAPTCHA.
  const saved = await withSignupLease(
    db,
    studentSignupAdmissionLane(input.clientKey),
    async () => {
      const racedReceipt = await recoverStudentSignupIntent(
        db,
        answers,
        input.clientKey,
        userId,
        true,
      );
      if (racedReceipt) return racedReceipt;
      if (input.recoveryDraft && userId) {
        const draft = await readRecoveryWorkflowDraft(
          db,
          { draftId: input.recoveryDraft.draftId },
          { id: userId },
        );
        if (
          draft.state !== "PENDING_OWNER_REVIEW" ||
          draft.version !== input.recoveryDraft.expectedVersion
        )
          throw new TRPCError({
            code: "CONFLICT",
            message:
              "Review the current recovery draft before making a new submission.",
          });
      }
      return withProtectedSignup(
        db,
        headers,
        "tutee.submit",
        input.email,
        input.captchaGrant,
        async () =>
          stageStudentSignupIntent(
            db,
            answers,
            input.clientKey,
            userId,
            input.recoveryDraft,
            emailLocaleFromHeaders(headers),
          ),
      );
    },
    1,
  );
  return recoveryDraftAcknowledgement(db, saved, input.recoveryDraft, userId);
}

async function readTuteeSignupOptions(
  db: AppPrismaClient,
  session: {
    user: { id: string };
    historyAccessRevision?: number | null;
  } | null,
) {
  const [subjects, slots, settingsBundle] = await Promise.all([
    courseChoices(db, ACTIVE_COURSE_SUBJECT_WHERE),
    db.timeSlot.findMany({
      where: { active: true },
      orderBy: [{ dayOfWeek: "asc" }, { startMin: "asc" }],
      select: {
        id: true,
        label: true,
        dayOfWeek: true,
        startMin: true,
        endMin: true,
      },
    }),
    getSignupSettingsBundle(db),
  ]);
  const activeSlotIds = slots.map((slot) => slot.id);
  const ownsIntakeTx = "$transaction" in db && !databaseScope.getStore();
  const intake = await inTransaction(
    db,
    async (tx) => {
      if (ownsIntakeTx) {
        await tx.$executeRaw`SET TRANSACTION READ ONLY`;
      }
      const transition = await readPublicSignupTransition(tx);
      const signupRestriction = session?.user
        ? await readStudentSignupRestriction(
            tx,
            transition.current?.termId ?? null,
            session.user.id,
            {
              publicCaller: true,
              expectedHistoryRevision: session.historyAccessRevision ?? 0,
            },
          )
        : null;
      const resolvedAccount = session?.user
        ? await resolveSignedInSignupAccount(tx, session.user.id)
        : null;
      let signedInAccount:
        | {
            ready: false;
            needsOnboarding: true;
          }
        | {
            ready: true;
            needsOnboarding: false;
            name: string;
            firstName: string | null;
            lastName: string | null;
            preferredName: string | null;
            alternativeNames: string | null;
            legacyName: string | null;
            email: string;
            role: string;
            gradeLevel: string | null;
            phone: string | null;
            preferredContact: string | null;
            accountSlotIds: string[];
            hasOpenConfirmedRequest: boolean;
          }
        | null = null;
      if (resolvedAccount) {
        if (!resolvedAccount.ready) {
          signedInAccount = { ready: false, needsOnboarding: true };
        } else {
          const { user, verifiedEmails } = resolvedAccount;
          const termId = transition.current?.termId ?? null;
          const owned = await ownedStudentIds(tx, user.id);
          let hasOpenConfirmedRequest = false;
          if (termId) {
            hasOpenConfirmedRequest =
              (await tx.studentSurvey.count({
                where: {
                  intakeTermId: termId,
                  state: "OPEN",
                  confirmedAt: { not: null },
                  OR: [
                    { email: { in: verifiedEmails } },
                    ...(owned.length ? [{ tuteeId: { in: owned } }] : []),
                  ],
                },
              })) > 0;
          }
          const prefills = await resolveSignedInAccountPrefills(
            tx,
            user,
            verifiedEmails,
            owned,
            activeSlotIds,
          );
          signedInAccount = {
            ready: true,
            needsOnboarding: false,
            ...signedInAccountIdentityFields(user),
            role: user.role,
            gradeLevel:
              user.academicProfile?.status === "REPORTED" &&
              user.academicProfile.gradeLevel != null
                ? String(user.academicProfile.gradeLevel)
                : null,
            phone: prefills.phone,
            preferredContact: prefills.preferredContact,
            accountSlotIds: prefills.accountSlotIds,
            hasOpenConfirmedRequest,
          };
        }
      }
      return { transition, signupRestriction, signedInAccount };
    },
    { isolationLevel: "RepeatableRead" },
  );
  const { transition, signupRestriction, signedInAccount } = intake;
  return {
    subjects: subjects.map(({ id, name }) => ({ id, name })),
    slots,
    fields: settingsBundle.fields.tutee,
    contactConfig: settingsBundle.contactConfig,
    recruitment: {
      enabled: transition.current?.window.enabled ?? false,
      opensAt: transition.current?.window.opensAt ?? null,
      closesAt: transition.current?.window.closesAt ?? null,
      previewUrl: transition.current?.window.previewUrl ?? null,
      serverNow: transition.serverNow,
    },
    transition,
    signupRestriction,
    signedInAccount,
  };
}

export const tuteeRouter = createTRPCRouter({
  // Keep the previous endpoint name without retaining its unverified-account bypass.
  requestSignup: publicProcedure
    .input(publicSubmission)
    .mutation(({ ctx, input }) => {
      return submitTuteeSignup(
        ctx.db,
        ctx.headers,
        input,
        ctx.session?.user.id,
      );
    }),
  surveyPolicy: publicProcedure
    .input(z.object({ locale: z.string() }))
    .query(async ({ ctx, input }) => {
      return withSignupAdmission(ctx.db, ctx.headers, "read", undefined, () =>
        publicSignupPolicy(ctx.db, "tutee-policy", input.locale),
      );
    }),
  submitSurvey: publicProcedure
    .input(publicSubmission)
    .mutation(({ ctx, input }) => {
      return submitTuteeSignup(
        ctx.db,
        ctx.headers,
        input,
        ctx.session?.user.id,
      );
    }),
  submitSignedInSurvey: protectedProcedure
    .input(
      signedInSurveyAnswersInput.extend({
        clientKey: z.string().uuid(),
        recoveryDraft: recoveryDraftReference.optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const saved = await submitSignedInStudentSignup(
        ctx.db,
        ctx.session.user.id,
        signedInSurveyAnswersInput.parse(input),
        input.clientKey,
        input.recoveryDraft,
      );
      return recoveryDraftAcknowledgement(
        ctx.db,
        saved,
        input.recoveryDraft,
        ctx.session.user.id,
      );
    }),
  signedInSignupReceipt: protectedProcedure
    .input(
      z
        .object({
          clientKey: z.string().uuid(),
          answers: signedInSurveyAnswersInput.extend({
            recoveryDraft: recoveryDraftReference.optional(),
          }),
        })
        .strict(),
    )
    .mutation(async ({ ctx, input }) => {
      const receipt = await recoverSignedInStudentSignup(
        ctx.db,
        ctx.session.user.id,
        signedInSurveyAnswersInput.parse(input.answers),
        input.clientKey,
      );
      return receipt
        ? recoveryDraftAcknowledgement(
            ctx.db,
            receipt,
            input.answers.recoveryDraft,
            ctx.session.user.id,
          )
        : null;
    }),
  signupReceipt: publicProcedure
    .input(
      z
        .object({
          clientKey: z.string().uuid(),
          answers: surveyInput.extend({
            recoveryDraft: recoveryDraftReference.optional(),
          }),
        })
        .strict(),
    )
    .mutation(({ ctx, input }) =>
      withSignupAdmission(
        ctx.db,
        ctx.headers,
        "complete",
        input.clientKey,
        async () => {
          const receipt = await recoverStudentSignupIntent(
            ctx.db,
            surveyInput.parse(input.answers),
            input.clientKey,
            ctx.session?.user.id,
          );
          return receipt
            ? recoveryDraftAcknowledgement(
                ctx.db,
                receipt,
                input.answers.recoveryDraft,
                ctx.session?.user.id,
              )
            : null;
        },
      ),
    ),
  resendSurvey: publicProcedure
    .input(
      z.object({
        captchaGrant: captchaGrantInput,
        intentId: z.string().min(1).max(128).optional(),
        email: z
          .string()
          .trim()
          .email()
          .transform((v) => v.toLowerCase()),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      return withProtectedSignup(
        ctx.db,
        ctx.headers,
        "tutee.resend",
        input.email,
        input.captchaGrant,
        async () =>
          input.intentId
            ? resendStudentSignupIntent(ctx.db, input.intentId, input.email)
            : { emailSent: await resendSurvey(ctx.db, input.email) },
      );
    }),
  inspectSurvey: publicProcedure
    .input(z.object({ token: surveyToken }))
    .query(({ ctx, input }) =>
      withSignupAdmission(ctx.db, ctx.headers, "complete", input.token, () =>
        inspectSurvey(ctx.db, input.token),
      ),
    ),
  confirmSurvey: publicProcedure
    .input(
      z.object({
        token: surveyToken,
        password: z.string().min(8).max(200).optional(),
      }),
    )
    .mutation(({ ctx, input }) => {
      return withSignupAdmission(
        ctx.db,
        ctx.headers,
        "complete",
        input.token,
        async () => {
          await issueSurveyAccountInvitation(ctx.db, input.token);
          return continueInEmailedInvitation();
        },
      );
    }),
  pendingSurveys: adminProcedure.query(({ ctx }) => pendingSurveys(ctx.db)),

  /** Consolidated public signup bootstrap: combines options, policy, and CAPTCHA
   * public config under one durable DB read admission call. Legacy endpoints remain
   * intact for rolling deploys, other callers, and fresh CAPTCHA challenge checks. */
  signupBootstrap: publicProcedure
    .input(z.object({ locale: z.string() }))
    .query(async ({ ctx, input }) =>
      withSignupAdmission(ctx.db, ctx.headers, "read", undefined, async () => {
        const [options, policy, captcha] = await Promise.all([
          readTuteeSignupOptions(ctx.db, ctx.session),
          publicSignupPolicy(ctx.db, "tutee-policy", input.locale),
          publicCaptcha(ctx.db),
        ]);
        return {
          ...options,
          policy,
          captcha,
        };
      }),
    ),

  /** Options needed to render the public signup form: active subjects + active time slots. */
  signupOptions: publicProcedure.query(async ({ ctx }) =>
    withSignupAdmission(ctx.db, ctx.headers, "read", undefined, () =>
      readTuteeSignupOptions(ctx.db, ctx.session),
    ),
  ),

  /**
   * The tutee policy/handbook (admin-editable) shown in the signup agreement modal, in the
   * requested UI locale. Falls back to the English version when that language isn't translated.
   */
  policy: publicProcedure
    .input(z.object({ locale: z.string().optional() }).optional())
    .query(({ ctx, input }) =>
      withSignupAdmission(ctx.db, ctx.headers, "read", undefined, () =>
        localizedPolicy(ctx.db, "tutee-policy", input?.locale),
      ),
    ),
});
