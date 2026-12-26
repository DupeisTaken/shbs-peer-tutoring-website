import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { applyLegacyStudentWithdrawal } from "~/server/legacy-student-withdrawal";
import {
  requestInvalidityInput,
  setStudentRequestInvalidity,
} from "~/server/request-invalidity";
import { withSignupAdmission } from "~/server/signup-admission";
import {
  continuationInput,
  continuationReceipt,
  continuationStatus,
  joinContinuation,
} from "~/server/student-continuation";
import { readCurrentStudentSignupRestriction } from "~/server/student-intake-restriction";
import { expireStudentRequests } from "~/server/student-request-state";
import {
  appealStudentSignup,
  inspectSignupAppeal,
  ownedSignupAppealInput,
  resolveSignupAppealInput,
  resolveStudentSignupAppeal,
  retrySignupNotices,
  signupAppealInput,
  signupAppealTokenInput,
} from "~/server/student-signup-appeals";
import {
  editOwnedStudentSignup,
  inspectOwnedStudentSignup,
  studentSignupEditInput,
} from "~/server/student-signup-editor";
import {
  headSignupUnassignInput,
  unassignStudentSignup,
} from "~/server/student-signup-management";
import { editStudentSignupAnswers } from "~/server/student-signup-state";
import { surveyLimit } from "~/server/student-survey";
import {
  acceptStudentPolicy,
  actionNames,
  applyScheduleRejection,
  applyStudentAbort,
  applySubjectDrop,
  assignStudentRequest,
  cancelStudentAction,
  consumeStudentAction,
  editStudentAvailability,
  prepareStudentAction,
  recallStudentRequest,
  reopenDroppedSubject,
  resolveStudentReview,
  studentAbortReceipt,
  studentPolicyStatus,
  studentRequestRows,
  studentScheduleRequestSources,
  type StudentAction,
} from "~/server/student-workflow";
import {
  readLegacyStudentParticipation,
  readLegacyStudentReviews,
  readTutorStudentRoster,
  resendStudentSurveyLink,
} from "~/server/students/workflow-reads";
import {
  activeTutorProcedure,
  adminProcedure,
  createTRPCRouter,
  protectedProcedure,
  publicProcedure,
  tutorProcedure,
} from "../trpc";

const id = z.string().min(1).max(128);
const ticket = z.string().min(1).max(128);
const reason = z.string().trim().min(1).max(2000);

const STAFF_WORKFLOW_ACTIONS = new Set<StudentAction>([
  "ASSIGN",
  "APPROVE",
  "DENY",
  "SIGNUP_EDIT",
  "SIGNUP_UNASSIGN",
  "SIGNUP_APPEAL",
]);

const TUTEE_WORKFLOW_ACTIONS = new Set<StudentAction>([
  "RECALL",
  "ABORT",
  "SURVEY_ABORT",
  "SUBJECT_DROP",
  "SUBJECT_REOPEN",
]);

const STAFF_WORKFLOW_ROLES = new Set(["HEAD", "ADMIN", "COORDINATOR"]);

export const studentWorkflowRouter = createTRPCRouter({
  signupRestriction: protectedProcedure
    .input(
      z.object({
        displayedTermId: id.nullable(),
        snapshotKey: z.string().uuid(),
      }),
    )
    .query(({ ctx }) =>
      readCurrentStudentSignupRestriction(ctx.db, ctx.session.user.id),
    ),
  continuationStatus: protectedProcedure
    .input(z.object({ locale: z.string().max(12).optional() }).optional())
    .query(({ ctx, input }) =>
      continuationStatus(ctx.db, ctx.session.user.id, input?.locale),
    ),
  joinContinuation: protectedProcedure
    .input(continuationInput)
    .mutation(({ ctx, input }) =>
      joinContinuation(ctx.db, ctx.session.user.id, input),
    ),
  continuationReceipt: protectedProcedure
    .input(z.object({ clientKey: z.string().uuid() }).strict())
    .query(({ ctx, input }) =>
      continuationReceipt(ctx.db, ctx.session.user.id, input.clientKey),
    ),
  managedSignup: adminProcedure
    .input(z.object({ id }).strict())
    .query(({ ctx, input }) =>
      inspectOwnedStudentSignup(ctx.db, ctx.session.user.id, input.id, true),
    ),
  headEditSignup: adminProcedure
    .input(
      studentSignupEditInput
        .extend({
          signedTicket: ticket,
          releaseChangedAssignments: z.literal(true),
          reason: z.string().trim().min(1).max(1000).optional(),
        })
        .strict(),
    )
    .mutation(({ ctx, input }) =>
      editStudentSignupAnswers(
        ctx.db,
        ctx.session.user.id,
        input,
        {
          signedTicket: input.signedTicket,
          releaseChangedAssignments: true,
          reason: input.reason,
        },
        consumeStudentAction,
      ),
    ),
  headUnassign: adminProcedure
    .input(headSignupUnassignInput)
    .mutation(({ ctx, input }) =>
      unassignStudentSignup(ctx.db, ctx.session.user.id, input),
    ),
  inspectSignupAppeal: publicProcedure
    .input(signupAppealTokenInput)
    .mutation(({ ctx, input }) =>
      withSignupAdmission(ctx.db, ctx.headers, "complete", input.token, () =>
        inspectSignupAppeal(ctx.db, input.token),
      ),
    ),
  appealSignup: publicProcedure
    .input(signupAppealInput)
    .mutation(({ ctx, input }) =>
      withSignupAdmission(ctx.db, ctx.headers, "complete", input.token, () =>
        appealStudentSignup(ctx.db, input),
      ),
    ),
  appealOwnedSignup: protectedProcedure
    .input(ownedSignupAppealInput)
    .mutation(({ ctx, input }) =>
      appealStudentSignup(ctx.db, input, ctx.session.user.id),
    ),
  resolveSignupAppeal: adminProcedure
    .input(resolveSignupAppealInput)
    .mutation(({ ctx, input }) =>
      resolveStudentSignupAppeal(ctx.db, ctx.session.user.id, input),
    ),
  resendSignupNotice: adminProcedure
    .input(z.object({ id }).strict())
    .mutation(({ ctx, input }) =>
      retrySignupNotices(ctx.db, input.id, ctx.session.user.id),
    ),
  signup: protectedProcedure
    .input(z.object({ id }).strict())
    .query(({ ctx, input }) =>
      inspectOwnedStudentSignup(ctx.db, ctx.session.user.id, input.id),
    ),
  editSignup: protectedProcedure
    .input(studentSignupEditInput)
    .mutation(({ ctx, input }) =>
      editOwnedStudentSignup(ctx.db, ctx.session.user.id, input),
    ),
  prepareAction: protectedProcedure
    .input(
      z.object({
        action: z.enum(actionNames),
        target: z.string().min(1).max(300),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      if (ctx.portalAccess.departed) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message:
            "School departure is confirmed. Ask Admin or Head to review your return.",
        });
      }
      if (!ctx.portalAccess.canParticipate || ctx.session.role === "VIEWER") {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "This account cannot perform this action.",
        });
      }
      if (STAFF_WORKFLOW_ACTIONS.has(input.action)) {
        if (!STAFF_WORKFLOW_ROLES.has(ctx.session.role)) {
          throw new TRPCError({
            code: "FORBIDDEN",
            message: "Admin access required.",
          });
        }
      } else if (input.action === "SCHEDULE") {
        if (!ctx.session.tutorId) {
          throw new TRPCError({
            code: "FORBIDDEN",
            message: "This action requires an active tutor account.",
          });
        }
        const tutor = await ctx.db.tutor.findUnique({
          where: { id: ctx.session.tutorId },
          select: { status: true },
        });
        if (tutor?.status !== "ACTIVE") {
          throw new TRPCError({
            code: "FORBIDDEN",
            message: "This action requires an active tutor account.",
          });
        }
      } else if (input.action === "POLICY") {
        if (input.target.startsWith("tutor-policy:") && !ctx.session.tutorId) {
          throw new TRPCError({
            code: "FORBIDDEN",
            message: "This action requires a tutor account.",
          });
        }
      } else if (TUTEE_WORKFLOW_ACTIONS.has(input.action)) {
        const actor = await ctx.db.user.findUnique({
          where: { id: ctx.session.user.id },
          select: { tuteeMember: true },
        });
        if (!actor?.tuteeMember) {
          throw new TRPCError({
            code: "FORBIDDEN",
            message: "Accept the tutee policy before entering the tutee area.",
          });
        }
      }
      surveyLimit(`actions:${ctx.session.user.id}`, 100);
      return prepareStudentAction(
        ctx.db,
        ctx.session.user.id,
        input.action,
        input.target,
      );
    }),
  cancelAction: protectedProcedure
    .input(z.object({ ticket }))
    .mutation(({ ctx, input }) => {
      if (ctx.portalAccess.departed) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message:
            "School departure is confirmed. Ask Admin or Head to review your return.",
        });
      }
      if (!ctx.portalAccess.canParticipate || ctx.session.role === "VIEWER") {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "This account cannot perform this action.",
        });
      }
      return cancelStudentAction(ctx.db, ctx.session.user.id, input.ticket);
    }),
  policyStatus: publicProcedure
    .input(z.object({ tuteeEntry: z.boolean().default(false) }).optional())
    .query(({ ctx, input }) =>
      ctx.session?.user
        ? studentPolicyStatus(
            ctx.db,
            ctx.session.user.id,
            input?.tuteeEntry,
            ctx.session.historyAccessRevision ?? 0,
          )
        : null,
    ),
  acceptPolicy: protectedProcedure
    .input(
      z.object({
        revision: id,
        ticket,
        agreed: z.literal(true),
        slug: z.enum(["tutee-policy", "tutor-policy"]).default("tutee-policy"),
      }),
    )
    .mutation(({ ctx, input }) =>
      acceptStudentPolicy(
        ctx.db,
        ctx.session.user.id,
        input.revision,
        input.ticket,
        input.slug,
      ),
    ),
  mine: protectedProcedure.query(async ({ ctx }) => {
    const user = await ctx.db.user.findUnique({
      where: { id: ctx.session.user.id },
    });
    if (!user || user.suspendedAt) throw new TRPCError({ code: "FORBIDDEN" });
    await expireStudentRequests(ctx.db);
    const rows = await studentRequestRows(ctx.db, undefined, user.id);
    // Already scoped by retained/direct ownership, including explicitly owned unverified
    // materialized requests. A matching email never adds a row here.
    return rows;
  }),
  legacyParticipation: protectedProcedure.query(({ ctx }) =>
    readLegacyStudentParticipation(ctx.db, ctx.session.user.id),
  ),
  applyLegacyWithdrawal: protectedProcedure
    .input(z.object({ tuteeId: id, reason, ticket }).strict())
    .mutation(({ ctx, input }) =>
      applyLegacyStudentWithdrawal(
        ctx.db,
        ctx.session.user.id,
        input.tuteeId,
        input.reason,
        input.ticket,
      ),
    ),
  editAvailability: protectedProcedure
    .input(
      z
        .object({
          id,
          slotIds: z.array(id).min(1).max(100),
          expectedVersion: z.number().int().nonnegative(),
        })
        .strict(),
    )
    .mutation(({ ctx, input }) =>
      editStudentAvailability(
        ctx.db,
        ctx.session.user.id,
        input.id,
        input.slotIds,
        input.expectedVersion,
      ),
    ),
  recall: protectedProcedure
    .input(z.object({ id, ticket }))
    .mutation(({ ctx, input }) =>
      recallStudentRequest(ctx.db, ctx.session.user.id, input.id, input.ticket),
    ),
  applyAbort: protectedProcedure
    .input(z.object({ id, ticket, reason }))
    .mutation(({ ctx, input }) =>
      applyStudentAbort(
        ctx.db,
        ctx.session.user.id,
        input.id,
        input.reason,
        input.ticket,
      ),
    ),
  abortReceipt: protectedProcedure
    .input(
      z
        .object({ id, ticket, reasonHash: z.string().regex(/^[a-f0-9]{64}$/) })
        .strict(),
    )
    .query(({ ctx, input }) =>
      studentAbortReceipt(
        ctx.db,
        ctx.session.user.id,
        input.id,
        input.reasonHash,
        input.ticket,
      ),
    ),
  applySubjectDrop: protectedProcedure
    .input(z.object({ id, pairingId: id, ticket, reason }).strict())
    .mutation(({ ctx, input }) =>
      applySubjectDrop(
        ctx.db,
        ctx.session.user.id,
        input.id,
        input.pairingId,
        input.reason,
        input.ticket,
      ),
    ),
  reopenDroppedSubject: protectedProcedure
    .input(z.object({ id, reviewId: id, ticket }).strict())
    .mutation(({ ctx, input }) =>
      reopenDroppedSubject(
        ctx.db,
        ctx.session.user.id,
        input.id,
        input.reviewId,
        input.ticket,
      ),
    ),
  adminRequests: adminProcedure.query(async ({ ctx }) => {
    await expireStudentRequests(ctx.db);
    return studentRequestRows(ctx.db, undefined, undefined, true);
  }),
  setRequestInvalidity: adminProcedure
    .input(requestInvalidityInput)
    .mutation(({ ctx, input }) =>
      setStudentRequestInvalidity(ctx.db, input, ctx.session.user),
    ),
  legacyReviews: adminProcedure.query(({ ctx }) =>
    readLegacyStudentReviews(ctx.db),
  ),
  assign: adminProcedure
    .input(
      z.object({
        id,
        ticket,
        subjectId: id,
        tutorId: id,
        overrideTicket: ticket.optional(),
      }),
    )
    .mutation(({ ctx, input }) =>
      assignStudentRequest(
        ctx.db,
        input.id,
        ctx.session.user.id,
        input.ticket,
        input.subjectId,
        input.tutorId,
        input.overrideTicket,
      ),
    ),
  resend: adminProcedure
    .input(z.object({ id }))
    .mutation(({ ctx, input }) =>
      resendStudentSurveyLink(ctx.db, ctx.session.user.id, input.id),
    ),
  resolveReview: adminProcedure
    .input(z.object({ id, approve: z.boolean(), ticket }))
    .mutation(({ ctx, input }) =>
      resolveStudentReview(
        ctx.db,
        ctx.session.user.id,
        input.id,
        input.approve,
        input.ticket,
      ),
    ),
  tutorRoster: tutorProcedure.query(({ ctx }) =>
    readTutorStudentRoster(
      ctx.db,
      ctx.session.tutorId,
      ctx.portalAccess.canParticipate,
    ),
  ),
  rejectSchedule: activeTutorProcedure
    .input(
      z
        .object({
          tuteeId: id,
          pairingId: id,
          surveyId: id.optional(),
          reason,
          ticket,
        })
        .strict(),
    )
    .mutation(({ ctx, input }) =>
      applyScheduleRejection(
        ctx.db,
        ctx.session.user.id,
        ctx.session.tutorId,
        input.tuteeId,
        input.pairingId,
        input.reason,
        input.ticket,
        input.surveyId,
      ),
    ),
  scheduleRequestSources: activeTutorProcedure
    .input(z.object({ tuteeId: id, pairingId: id }).strict())
    .query(async ({ ctx, input }) => {
      await expireStudentRequests(ctx.db);
      return studentScheduleRequestSources(
        ctx.db,
        ctx.session.tutorId,
        input.tuteeId,
        input.pairingId,
      );
    }),
});
