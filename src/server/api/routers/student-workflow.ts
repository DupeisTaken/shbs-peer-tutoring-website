import { applyLegacyStudentWithdrawal } from "~/server/legacy-student-withdrawal";
import { readCurrentStudentSignupRestriction } from "~/server/student-intake-restriction";
import {
  continuationInput,
  continuationStatus,
  joinContinuation,
  continuationReceipt,
} from "~/server/student-continuation";
import {
  assertRequestProcessable,
  requestInvalidityInput,
  setStudentRequestInvalidity,
} from "~/server/request-invalidity";
import { ownedStudentIds } from "~/server/student-ownership";
import { z } from "zod";
import {
  createTRPCRouter,
  publicProcedure,
  protectedProcedure,
  adminProcedure,
  activeTutorProcedure,
  tutorProcedure,
} from "../trpc";
import {
  actionNames,
  type StudentAction,
  prepareStudentAction,
  cancelStudentAction,
  consumeStudentAction,
  acceptStudentPolicy,
  studentPolicyStatus,
  assignStudentRequest,
  editStudentAvailability,
  recallStudentRequest,
  applyStudentAbort,
  studentAbortReceipt,
  applySubjectDrop,
  reopenDroppedSubject,
  applyScheduleRejection,
  resolveStudentReview,
  studentRequestRows,
  studentScheduleRequestSources,
  batchStudentScheduleRequestSources,
} from "~/server/student-workflow";
import { resendSurveyResult, surveyLimit } from "~/server/student-survey";
import { withSignupAdmission } from "~/server/signup-admission";
import { inTransaction, lockEntity } from "~/server/transactions";
import { lockUsernameNamespace } from "~/server/auth/username-namespace";
import { expireStudentRequests } from "~/server/student-request-state";
import { getSignupSettingsBundle } from "~/server/program/signup-fields";
import { missingPhoneForStoredContact } from "~/lib/signup-contact-config";
import { TRPCError } from "@trpc/server";
import { supersededPairingIds } from "~/server/participant-execution";
import {
  inspectOwnedStudentSignup,
  editOwnedStudentSignup,
  studentSignupEditInput,
} from "~/server/student-signup-editor";
import { editStudentSignupAnswers } from "~/server/student-signup-state";
import {
  headSignupUnassignInput,
  unassignStudentSignup,
} from "~/server/student-signup-management";
import {
  signupAppealTokenInput,
  signupAppealInput,
  ownedSignupAppealInput,
  resolveSignupAppealInput,
  inspectSignupAppeal,
  appealStudentSignup,
  resolveStudentSignupAppeal,
  retrySignupNotices,
} from "~/server/student-signup-appeals";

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
  legacyParticipation: protectedProcedure.query(async ({ ctx }) => {
    const [ids, account, term] = await Promise.all([
      ownedStudentIds(ctx.db, ctx.session.user.id),
      ctx.db.user.findUnique({
        where: { id: ctx.session.user.id },
        select: { studentId: true },
      }),
      ctx.db.term.findFirst({
        where: { active: true },
        orderBy: { createdAt: "desc" },
      }),
    ]);
    if (!term || !ids.length) return [];
    const reviews = await ctx.db.studentRequestReview.findMany({
      where: {
        legacyTuteeId: { in: ids },
        legacyIntakeTermId: term.id,
        kind: "STUDENT_ABORT",
      },
      orderBy: { createdAt: "desc" },
    });
    const withdrawalTuteeIds = [
      ...new Set(
        reviews.flatMap((r) => (r.legacyTuteeId ? [r.legacyTuteeId] : [])),
      ),
    ];
    const [students, surveys] = await Promise.all([
      ctx.db.tutee.findMany({
        where: {
          id: { in: ids },
          OR: [
            ...(withdrawalTuteeIds.length
              ? [{ id: { in: withdrawalTuteeIds } }]
              : []),
            { intakeTermId: term.id },
            ...(account?.studentId
              ? [
                  {
                    id: account.studentId,
                    intakeTermId: null,
                    status: { not: "INACTIVE" as const },
                  },
                ]
              : []),
            { pairings: { some: { pairing: { termId: term.id } } } },
          ],
        },
        select: { id: true, englishName: true, status: true },
      }),
      ctx.db.studentSurvey.findMany({
        where: { tuteeId: { in: ids } },
        select: { tuteeId: true },
      }),
    ]);
    const surveyTuteeIds = new Set(
      surveys.flatMap((survey) => (survey.tuteeId ? [survey.tuteeId] : [])),
    );
    return students
      .filter((student) => !surveyTuteeIds.has(student.id))
      .map((student) => ({
        ...student,
        reviews: reviews
          .filter((review) => review.legacyTuteeId === student.id)
          .map((review) => ({
            id: review.id,
            state: review.state,
            createdAt: review.createdAt,
            resolvedAt: review.resolvedAt,
          })),
      }));
  }),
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
  legacyReviews: adminProcedure.query(async ({ ctx }) => {
    const term = await ctx.db.term.findFirst({
      where: { active: true },
      orderBy: { createdAt: "desc" },
    });
    if (!term) return [];
    const reviews = await ctx.db.studentRequestReview.findMany({
      where: { surveyId: null, legacyIntakeTermId: term.id },
      orderBy: { createdAt: "asc" },
    });
    const tutees = await ctx.db.tutee.findMany({
      where: { id: { in: reviews.map((r) => r.legacyTuteeId!) } },
      select: { id: true, englishName: true },
    });
    const pairings = await ctx.db.pairing.findMany({
      where: {
        id: { in: reviews.flatMap((r) => (r.pairingId ? [r.pairingId] : [])) },
      },
      select: {
        id: true,
        subject: true,
        tutor: { select: { englishName: true } },
      },
    });
    return reviews.map((r) => ({
      id: r.id,
      legacyTuteeId: r.legacyTuteeId,
      name: tutees.find((t) => t.id === r.legacyTuteeId)?.englishName ?? "—",
      kind: r.kind,
      reason: r.reason,
      state: r.state,
      createdAt: r.createdAt,
      resolvedAt: r.resolvedAt,
      pairingId: r.pairingId,
      assignment: pairings.find((p) => p.id === r.pairingId) ?? null,
    }));
  }),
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
    .mutation(async ({ ctx, input }) => {
      // Canonical lock order: program:period -> username-namespace -> User FOR SHARE
      // -> live staff verification before querying StudentSurvey; deliver post-commit.
      const { email } = await inTransaction(ctx.db, async (tx) => {
        await lockEntity(tx, "program:period");
        await lockUsernameNamespace(tx);
        await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${ctx.session.user.id} FOR SHARE`;
        const actor = await tx.user.findUnique({
          where: { id: ctx.session.user.id },
          select: {
            role: true,
            suspendedAt: true,
            mergedIntoId: true,
            recoveryVoidedAt: true,
          },
        });
        if (
          !actor ||
          !["HEAD", "ADMIN", "COORDINATOR"].includes(actor.role) ||
          actor.suspendedAt ||
          actor.mergedIntoId ||
          actor.recoveryVoidedAt
        )
          throw new TRPCError({ code: "FORBIDDEN" });
        const row = await tx.studentSurvey.findUniqueOrThrow({
          where: { id: input.id },
        });
        assertRequestProcessable(row);
        const term = await tx.term.findUnique({
          where: { id: row.intakeTermId },
        });
        if (
          row.state !== "OPEN" ||
          row.confirmedAt ||
          !term?.active ||
          (row.verificationDueAt && row.verificationDueAt <= new Date())
        )
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message:
              "Only current unverified requests can receive a signup link.",
          });
        return { email: row.email };
      });
      return resendSurveyResult(ctx.db, email);
    }),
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
  tutorRoster: tutorProcedure.query(async ({ ctx }) => {
    await expireStudentRequests(ctx.db);
    const assigned = await ctx.db.pairingTutee.findMany({
      where: {
        pairingId: { notIn: await supersededPairingIds(ctx.db) },
        pairing: { tutorId: ctx.session.tutorId, term: { active: true } },
      },
      include: {
        pairing: { select: { termId: true } },
        tutee: {
          include: {
            user: { select: { email: true } },
            availabilities: { include: { slot: true } },
          },
        },
      },
    });
    const activeMembers = assigned
      .filter((member) => member.tutee.status !== "INACTIVE")
      .map((member) => ({
        pairingId: member.pairingId,
        tuteeId: member.tuteeId,
        termId: member.pairing.termId,
      }));
    const [
      requestSourcesByKey,
      legacyReviews,
      signupSettingsBundle,
      callerTutor,
    ] = await Promise.all([
      batchStudentScheduleRequestSources(
        ctx.db,
        ctx.session.tutorId,
        activeMembers,
      ),
      assigned.length
        ? ctx.db.studentRequestReview.findMany({
            where: {
              legacyTuteeId: { in: assigned.map((a) => a.tuteeId) },
              state: "PENDING",
            },
          })
        : Promise.resolve([]),
      getSignupSettingsBundle(ctx.db),
      ctx.db.tutor.findUnique({
        where: { id: ctx.session.tutorId },
        select: { status: true },
      }),
    ]);
    const activeTutor =
      callerTutor?.status === "ACTIVE" && ctx.portalAccess.canParticipate;
    return assigned.map((a) => {
      const activeMember = a.tutee.status !== "INACTIVE";
      const canViewContact = activeTutor && activeMember;
      const sources = activeMember
        ? (requestSourcesByKey.get(`${a.pairingId}:${a.tuteeId}`)?.sources ??
          [])
        : [];
      const unverified = sources.filter((source) => !source.verified);
      const deadlines = unverified
        .flatMap((source) =>
          source.verificationDueAt ? [source.verificationDueAt] : [],
        )
        .sort((left, right) => +left - +right);
      const edits = sources
        .flatMap((source) => (source.editedAt ? [source.editedAt] : []))
        .sort((left, right) => +right - +left);
      const trimmedUserEmail = a.tutee.user?.email?.trim();
      const trimmedTuteeEmail = a.tutee.email?.trim();
      const resolvedEmail =
        trimmedUserEmail && trimmedUserEmail.length > 0
          ? trimmedUserEmail
          : trimmedTuteeEmail && trimmedTuteeEmail.length > 0
            ? trimmedTuteeEmail
            : null;
      const email = canViewContact ? resolvedEmail : null;
      const phone =
        canViewContact && a.tutee.phone?.trim() ? a.tutee.phone.trim() : null;
      const contact =
        canViewContact && a.tutee.preferredContact?.trim()
          ? a.tutee.preferredContact.trim()
          : null;
      const contactMissingPhone = canViewContact
        ? missingPhoneForStoredContact(
            contact,
            phone,
            signupSettingsBundle.contactConfig,
          )
        : false;
      return {
        tuteeId: a.tuteeId,
        pairingId: a.pairingId,
        managed: sources.length > 0,
        editedAt: edits[0] ?? null,
        verified: !unverified.length,
        verificationDueAt: deadlines[0] ?? null,
        email,
        phone,
        contact,
        contactMissingPhone,
        slots: canViewContact ? a.tutee.availabilities.map((x) => x.slot) : [],
        // A pending review for one request cannot block selecting another source.
        pending: sources.length
          ? sources.every((source) => source.pending)
          : legacyReviews.some(
              (review) =>
                review.legacyTuteeId === a.tuteeId &&
                review.pairingId === a.pairingId,
            ),
      };
    });
  }),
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
