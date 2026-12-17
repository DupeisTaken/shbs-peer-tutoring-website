import { notificationInAppEvent } from "~/lib/notification-details";
import { z } from "zod";
import { TRPCError } from "@trpc/server";
import {
  activeTutorProcedure,
  adminOnlyProcedure,
  createTRPCRouter,
  tutorProcedure,
} from "~/server/api/trpc";
import { inTransaction, lockEntity } from "~/server/transactions";
import { lockUsernameNamespace } from "~/server/auth/username-namespace";
import { lockPolicy, requirePolicy } from "~/server/policy-acceptance";
import { lockCatalogue, eligibleSubjectIds } from "~/server/qualifications";
import {
  qualificationOptions,
  decideQualificationApplication,
} from "~/server/qualification-applications";
import { expectedUpdatedAt, staleConflict } from "~/server/concurrency";
import { assertRequestProcessable } from "~/server/request-invalidity";
import { notifyUsers } from "~/server/notifications/create";
import { qualificationSnapshot } from "~/lib/qualification-applications";
import { courseChoices } from "~/server/course-choices";
import {
  INTERVIEW_ID_MAX_LENGTH,
  MAX_INTERVIEW_PANEL_SIZE,
  interviewServiceInput,
} from "~/server/interview-hours";

export const qualificationApplicationRouter = createTRPCRouter({
  mine: tutorProcedure.query(({ ctx }) =>
    inTransaction(
      ctx.db,
      async (tx) => {
        const tutorId = ctx.session.tutorId;
        const [requests, options, eligible] = await Promise.all([
          tx.tutorApplication.findMany({
            where: { requestedTutorId: tutorId, type: { not: "INITIAL" } },
            orderBy: [{ createdAt: "desc" }, { id: "desc" }],
            select: {
              id: true,
              type: true,
              status: true,
              invalidatedAt: true,
              createdAt: true,
              updatedAt: true,
              recalledAt: true,
              interviewAt: true,
              decidedAt: true,
              decisionComment: true,
              qualificationReason: true,
              qualificationSnapshot: true,
              requestedSubject: { select: { id: true, name: true } },
            },
          }),
          qualificationOptions(tx, tutorId),
          eligibleSubjectIds(tx, tutorId),
        ]);
        const approved = (
          await courseChoices(tx, { id: { in: eligible } })
        ).map(({ id, name }) => ({ id, name }));
        const pending = new Set(
          requests
            .filter(
              (request) =>
                request.status === "PENDING" || request.status === "INTERVIEW",
            )
            .map((request) => request.requestedSubject?.id),
        );
        return {
          approved,
          options: options.filter((subject) => !pending.has(subject.id)),
          requests: requests.map(({ invalidatedAt, ...request }) => ({
            ...request,
            isInvalid: Boolean(invalidatedAt),
            qualificationSnapshot: qualificationSnapshot(
              request.qualificationSnapshot,
            ),
          })),
        };
      },
      { isolationLevel: "RepeatableRead" },
    ),
  ),

  submit: activeTutorProcedure
    .input(
      z
        .object({
          subjectId: z.string().min(1).max(INTERVIEW_ID_MAX_LENGTH),
          reason: z.string().trim().min(1).max(2000),
        })
        .strict(),
    )
    .mutation(({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        const tutorId = ctx.session.tutorId;
        // Canonical lock order: username-namespace -> User FOR SHARE -> live actor check
        // -> policy:tutor-policy -> catalogue -> qualification-request.
        await lockUsernameNamespace(tx);
        await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${ctx.session.user.id} FOR SHARE`;
        const user = await tx.user.findUniqueOrThrow({
          where: { id: ctx.session.user.id },
          include: { tutor: true, schoolDeparture: true },
        });
        if (
          user.role === "VIEWER" ||
          user.tutorId !== tutorId ||
          user.tutorAccessRevoked ||
          user.suspendedAt ||
          user.mergedIntoId ||
          user.recoveryVoidedAt ||
          user.schoolDeparture?.reason ||
          user.tutor?.status !== "ACTIVE"
        )
          throw new TRPCError({
            code: "FORBIDDEN",
            message: "An active tutor account is required.",
          });
        await lockPolicy(tx, "tutor-policy");
        await requirePolicy(tx, ctx.session.user.id, "tutor-policy");
        // Match catalogue/approval locking; one tutor cannot race two open requests for a variant.
        await lockCatalogue(tx);
        await lockEntity(tx, `qualification-request:${tutorId}`);
        if (
          await tx.tutorApplication.count({
            where: {
              requestedTutorId: tutorId,
              requestedSubjectId: input.subjectId,
              status: { in: ["PENDING", "INTERVIEW"] },
            },
          })
        )
          throw new TRPCError({
            code: "CONFLICT",
            message:
              "You already have an open request for this subject and level.",
          });
        const option = (await qualificationOptions(tx, tutorId)).find(
          (subject) => subject.id === input.subjectId,
        );
        if (!option)
          throw new TRPCError({
            code: "BAD_REQUEST",
            message:
              "Choose a new subject or a higher offered level that is not already approved.",
          });
        const request = await tx.tutorApplication.create({
          data: {
            type: option.type,
            requestedTutorId: tutorId,
            requestedSubjectId: input.subjectId,
            qualificationReason: input.reason,
            name: user.name ?? user.tutor.englishName,
            email: user.email,
            status: "PENDING",
            contactVerified: !!user.emailVerifiedAt,
            subjectIntents: { create: { subjectId: input.subjectId } },
          },
          select: { id: true },
        });
        const { managementReviewers } =
          await import("~/server/notifications/create");
        // Applicant self-review is forbidden even for Head in this separate domain.
        const reviewers = await managementReviewers(tx, { exclude: user.id });
        await notifyUsers(
          reviewers.map((reviewer) => reviewer.id),
          {
            ...notificationInAppEvent("qualification_requested", undefined, {
              en: `${user.tutor.englishName} requested the qualification ${option.name}.`,
              zh: `${user.tutor.englishName} 申请资格：${option.name}。`,
            }),
            title: "Additional qualification request",
            body: `${user.tutor.englishName}: ${option.name}`,
            link: `/admin/applications#application-${request.id}`,
          },
          tx,
        );
        return request;
      }),
    ),

  recall: activeTutorProcedure
    .input(
      z
        .object({
          id: z.string().min(1).max(INTERVIEW_ID_MAX_LENGTH),
          expectedUpdatedAt,
        })
        .strict(),
    )
    .mutation(({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        // Canonical lock order: username-namespace -> User FOR SHARE -> live actor check -> interview.
        await lockUsernameNamespace(tx);
        await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${ctx.session.user.id} FOR SHARE`;
        const user = await tx.user.findUniqueOrThrow({
          where: { id: ctx.session.user.id },
          include: { tutor: true, schoolDeparture: true },
        });
        if (
          user.role === "VIEWER" ||
          user.tutorId !== ctx.session.tutorId ||
          user.tutorAccessRevoked ||
          user.suspendedAt ||
          user.mergedIntoId ||
          user.recoveryVoidedAt ||
          user.schoolDeparture?.reason ||
          user.tutor?.status !== "ACTIVE"
        )
          throw new TRPCError({
            code: "FORBIDDEN",
            message: "An active tutor account is required.",
          });
        // Serialize against decisions, panel assignment, votes and scheduling.
        await lockEntity(tx, `interview:${input.id}`);
        const app = await tx.tutorApplication.findFirst({
          where: {
            id: input.id,
            requestedTutorId: user.tutorId,
            type: { not: "INITIAL" },
          },
        });
        if (!app)
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Qualification request not found.",
          });
        assertRequestProcessable(app);
        if (!["PENDING", "INTERVIEW"].includes(app.status))
          throw new TRPCError({
            code: "CONFLICT",
            message: "Only open qualification requests can be recalled.",
          });
        if (app.updatedAt.getTime() !== input.expectedUpdatedAt.getTime())
          staleConflict();
        await tx.tutorApplication.update({
          where: { id: app.id },
          data: {
            status: "RECALLED",
            recalledAt: new Date(),
            recalledById: user.id,
          },
        });
        await tx.auditLog.create({
          data: {
            userId: user.id,
            entity: "TutorApplication",
            entityId: app.id,
            action: "Recalled subject qualification request",
          },
        });
        return { ok: true };
      }),
    ),

  // This changes subject approval, never membership, so Admin and Head execute directly.
  // adminOnlyProcedure rejects coordinators before any proposal can be queued.
  decide: adminOnlyProcedure
    .input(
      z
        .object({
          id: z.string().min(1).max(INTERVIEW_ID_MAX_LENGTH),
          accept: z.boolean(),
          comment: z.string().trim().min(1).max(500),
          expectedUpdatedAt,
          // A repaired panel may have none of the earlier physical attendees.
          // Only the explicit retained-service path accepts that empty intersection.
          completion: interviewServiceInput
            .extend({
              attendedTutorIds: z
                .array(z.string().min(1).max(INTERVIEW_ID_MAX_LENGTH))
                .max(MAX_INTERVIEW_PANEL_SIZE),
            })
            .optional(),
          retainRecordedService: z.literal(true).optional(),
        })
        .superRefine((input, ctx) => {
          if (
            input.completion?.attendedTutorIds.length === 0 &&
            !input.retainRecordedService
          )
            ctx.addIssue({
              code: "custom",
              path: ["completion", "attendedTutorIds"],
              message: "Select at least one actual interview attendee.",
            });
          if (
            input.retainRecordedService &&
            (!input.accept || !input.completion)
          )
            ctx.addIssue({
              code: "custom",
              path: ["retainRecordedService"],
              message:
                "Retained service requires approval and the recorded completion evidence.",
            });
        }),
    )
    .mutation(({ ctx, input }) =>
      inTransaction(ctx.db, (tx) =>
        decideQualificationApplication(
          tx,
          {
            id: ctx.session.user.id,
            role: ctx.session.role,
            tutorId: ctx.session.tutorId,
          },
          input,
        ),
      ),
    ),
});
