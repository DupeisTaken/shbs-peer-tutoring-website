import { TRPCError } from "@trpc/server";
import type { Session } from "next-auth";
import superjson from "superjson";
import { z } from "zod";
import {
  APPROVAL_POLICY_VERSION,
  humanizeOperation,
  proposalConfirmation,
  type ApprovalAuthority,
} from "~/lib/approval-policy";
import { notificationInAppEvent } from "~/lib/notification-details";
import { enforceAssignmentQualification } from "~/server/assignment-qualification";
import { retryUsernameSnapshot } from "~/server/auth/username-snapshot";
import { db } from "~/server/db";
import { databaseScope } from "~/server/db-scope";
import { interviewCompletionInput } from "~/server/interview-hours";
import { validateInterviewDecision } from "~/server/interviews";
import { managementReviewers } from "~/server/notifications/create";
import { assertNextRecruitmentActor } from "~/server/program/next-recruitment";
import { validateRoomBlockProposal } from "~/server/room-block-proposals";
import {
  inTransaction,
  lockEntity,
  type TransactionDb,
} from "~/server/transactions";
import { applicationIdentityCorrectionInput } from "~/server/tutors/application-identity";
import type { Prisma } from "../../../generated/prisma";
import { canRequestProposal, proposalAuthority } from "./authority";
import { canonicalJson, fingerprint } from "./fingerprint";
import {
  acquireQueueLocks,
  CATALOGUE_AUTHORITY_OPERATIONS,
  QUEUE_ASSIGNMENT_OPERATIONS,
} from "./lock-plan";
import { approvalNotificationDetail } from "./notification-detail";
import { parseProposal } from "./parse";
import { captureProposalTargets } from "./targets/index";

type QueuedActor = {
  name: string | null;
  username: string | null;
  role: string;
};

/** Wrapper that shields deliberate domain TRPCErrors (e.g., CONFLICT from
 * interviewManagement.complete) from retryUsernameSnapshot's cause walk. */
class NonRetryableProposalError extends Error {
  constructor(readonly error: TRPCError) {
    super(error.message);
    this.name = "NonRetryableProposalError";
  }
}

async function persistQueuedProposal(
  tx: TransactionDb,
  params: {
    session: Session;
    actor: QueuedActor;
    authority: ApprovalAuthority;
    operation: string;
    value: unknown;
    payload: Prisma.InputJsonValue;
    targets: Record<string, Prisma.InputJsonValue>;
    digest: string;
  },
) {
  const {
    session,
    actor,
    authority,
    operation,
    value,
    payload,
    targets,
    digest,
  } = params;
  const requesterName = actor.name ?? actor.username ?? session.user.id;
  const request = await tx.approvalRequest.create({
    data: {
      requesterId: session.user.id,
      requesterName,
      operation,
      payload,
      targets,
      fingerprint: digest,
    },
  });
  await tx.auditLog.create({
    data: {
      userId: session.user.id,
      userName: requesterName,
      action: `Requested approval: ${humanizeOperation(operation)}`,
      entity: "ApprovalRequest",
      entityId: request.id,
      kind: "SUBMISSION",
      operation,
      approvalId: request.id,
      details: {
        outcome: "PENDING",
        requesterId: session.user.id,
        requesterRole: actor.role,
        category: authority.category,
        before: targets,
      },
    },
  });
  const headOnly =
    authority.reviewerRoles.includes("HEAD") &&
    !authority.reviewerRoles.includes("ADMIN");
  const reviewers = await managementReviewers(tx, {
    headOnly,
    exclude: session.user.id,
    allowHeadSelfReview: true,
  });
  await tx.notification.createMany({
    data: reviewers.map((u) => ({
      userId: u.id,
      title: headOnly
        ? "Management change awaiting Head approval"
        : "Management change awaiting approval",
      ...notificationInAppEvent(
        headOnly
          ? "management_head_review_pending"
          : "management_review_pending",
        {},
        approvalNotificationDetail(operation, value, targets, "pending"),
      ),
      body: `${requesterName}: ${humanizeOperation(operation)}`,
      link: `/admin/approvals?request=${encodeURIComponent(request.id)}`,
    })),
  });
  return request;
}

export async function queueProposal(
  session: Session,
  operation: string,
  input: unknown,
  options: { participantSelfService?: boolean; prelockedScope?: boolean } = {},
) {
  const payload = await parseProposal(operation, input);
  const value: unknown = superjson.deserialize(
    payload as unknown as Parameters<typeof superjson.deserialize>[0],
  );
  const valueFields =
    value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  const identityCorrection =
    operation === "admin.correctApplicationIdentity"
      ? applicationIdentityCorrectionInput.parse(value)
      : null;
  const interviewCompletion =
    operation === "interviewManagement.complete"
      ? interviewCompletionInput.parse(value)
      : null;
  const interviewDecision =
    operation === "tutor.decideInterview"
      ? z
          .object({ applicationId: z.string(), accept: z.boolean() })
          .parse(value)
      : null;
  const requiresRepeatableRead =
    operation === "recovery.restoreCheckpoint" ||
    operation === "recovery.voidAdmission";
  const run = async () => {
    try {
      return await inTransaction(
        db,
        async (tx) =>
          databaseScope.run(tx, async () => {
            await acquireQueueLocks(tx, {
              session,
              operation,
              value,
              valueFields,
              interviewCompletion,
              interviewDecision,
            });
            let actor = await tx.user.findUnique({
              where: { id: session.user.id },
              select: {
                name: true,
                username: true,
                role: true,
                suspendedAt: true,
                mergedIntoId: true,
                recoveryVoidedAt: true,
              },
            });
            const authority = await proposalAuthority(
              tx,
              operation,
              value,
              CATALOGUE_AUTHORITY_OPERATIONS.has(operation)
                ? { prelockedNamespace: true }
                : undefined,
            );
            if (
              !actor ||
              !authority ||
              actor.suspendedAt ||
              actor.mergedIntoId ||
              actor.recoveryVoidedAt ||
              !canRequestProposal(
                authority,
                actor.role,
                session.user.id,
                operation,
                value,
                options.participantSelfService,
              )
            )
              throw new TRPCError({
                code: "FORBIDDEN",
                message: "Your current role cannot submit this change.",
              });
          if (
            options.participantSelfService &&
            operation === "admin.setMemberships"
          ) {
            const { requireSchoolParticipation } =
              await import("~/server/school-departure");
            await requireSchoolParticipation(tx, session.user.id);
          }
          // Retry/double-click of the same unchanged proposal returns its existing request.
          await lockEntity(
            tx,
            `proposal:${session.user.id}:${operation}:${identityCorrection?.clientKey ?? fingerprint(payload)}`,
          );
          let interviewChairTutorId: string | null = null;
          if (interviewDecision) {
            // Verify assigned active interview-chair membership and current tutor policy
            // before reading application existence/type/status so non-chair callers cannot probe IDs.
            const chairUser = await tx.user.findUniqueOrThrow({
              where: { id: session.user.id },
              select: {
                tutorId: true,
                tutorAccessRevoked: true,
                schoolDeparture: { select: { reason: true } },
                tutor: { select: { status: true } },
              },
            });
            const chair =
              chairUser.tutorId &&
              !chairUser.tutorAccessRevoked &&
              !chairUser.schoolDeparture?.reason &&
              chairUser.tutor?.status === "ACTIVE"
                ? await tx.interviewAssignment.findUnique({
                    where: {
                      applicationId_tutorId: {
                        applicationId: interviewDecision.applicationId,
                        tutorId: chairUser.tutorId,
                      },
                    },
                    select: { isHead: true },
                  })
                : null;
            if (!chair?.isHead)
              throw new TRPCError({
                code: "FORBIDDEN",
                message: !["ADMIN", "HEAD"].includes(actor.role)
                  ? "Your current role cannot submit this change."
                  : "Only the assigned interview chair can propose its final decision.",
              });
            const { requirePolicy } =
              await import("~/server/policy-acceptance");
            await requirePolicy(tx, session.user.id, "tutor-policy");
            interviewChairTutorId = chairUser.tutorId;
          }
          if (identityCorrection) {
            const receipt = await tx.approvalRequest.findFirst({
              where: {
                requesterId: session.user.id,
                operation,
                payload: {
                  path: ["json", "clientKey"],
                  equals: identityCorrection.clientKey,
                },
              },
            });
            if (receipt) {
              // This is a semantic retry comparison, not an old review fingerprint:
              // PostgreSQL may reorder both payload and SuperJSON metadata keys.
              if (
                JSON.stringify(canonicalJson(receipt.payload)) !==
                JSON.stringify(canonicalJson(payload))
              )
                throw new TRPCError({
                  code: "CONFLICT",
                  message: "APPLICATION_IDENTITY_RETRY_CHANGED",
                });
              // The original proposal remains the receipt even after its target drifts.
              // Reopening it cannot recapture later evidence or duplicate notifications.
              if (receipt.state === "PENDING") return receipt;
              throw new TRPCError({
                code: "CONFLICT",
                message: "APPLICATION_IDENTITY_PROPOSAL_DECIDED",
              });
            }
          }
          if (QUEUE_ASSIGNMENT_OPERATIONS.has(operation)) {
            const { lockCatalogue } = await import("~/server/qualifications");
            await lockCatalogue(tx);
          }
          await validateRoomBlockProposal(tx, operation, value);
          if (operation === "translationReview.decide") {
            const { assertTranslationReviewTarget } =
              await import("~/server/translation-destination");
            await assertTranslationReviewTarget(tx, operation, value);
          }
          const targets = await captureProposalTargets(tx, operation, payload, {
            includeRoomBlockContext: true,
            includeAuthorityContext: true,
            actorId: session.user.id,
            includeReviewPresentation: true,
            includeReviewReferences: true,
            prelockedScope: true,
          });
          if (
            [
              "program.prepareNextRecruitment",
              "admin.refresh",
              "admin.scheduleRefresh",
              "admin.cancelRefresh",
            ].includes(operation)
          ) {
            // Capturing evidence may wait behind a refresh or mode edit. Retain the
            // requester's live authority under a row lock until the proposal commits.
            actor = await assertNextRecruitmentActor(
              tx,
              session.user.id,
              authority.requesterRoles,
            );
          }
          if (
            targets &&
            typeof targets === "object" &&
            !Array.isArray(targets)
          ) {
            targets.reviewAuthority = JSON.parse(
              JSON.stringify(authority),
            ) as Prisma.InputJsonValue;
            targets.reviewPolicyVersion = APPROVAL_POLICY_VERSION;
          }
          if (
            options.participantSelfService &&
            targets &&
            typeof targets === "object" &&
            !Array.isArray(targets)
          )
            targets.participantSelfService = true;
          const digest = fingerprint(targets);
          const existing = await tx.approvalRequest.findFirst({
            where: {
              requesterId: session.user.id,
              operation,
              payload: { equals: payload },
              fingerprint: digest,
              state: "PENDING",
            },
          });
          if (existing) return existing;
          if (
            options.participantSelfService &&
            operation === "admin.setMemberships"
          ) {
            const pendingMembership = await tx.approvalRequest.findFirst({
              where: {
                requesterId: session.user.id,
                operation: "admin.setMemberships",
                state: "PENDING",
              },
              select: { id: true },
            });
            if (pendingMembership) {
              throw new TRPCError({
                code: "CONFLICT",
                message:
                  "You already have a pending membership request. Cancel or wait for it before submitting another.",
              });
            }
          }
          // Allow at most one pending school-departure request per target account so varying
          // free-text explanations cannot flood management approval queues and notifications.
          if (
            operation === "departure.setState" &&
            typeof valueFields.userId === "string"
          ) {
            const pendingForTarget = await tx.approvalRequest.findFirst({
              where: {
                operation: "departure.setState",
                state: "PENDING",
                payload: {
                  path: ["json", "userId"],
                  equals: valueFields.userId,
                },
              },
              select: { id: true },
            });
            if (pendingForTarget) {
              throw new TRPCError({
                code: "CONFLICT",
                message:
                  "A school departure request for this account is already pending review.",
              });
            }
          }
          if (QUEUE_ASSIGNMENT_OPERATIONS.has(operation)) {
            await enforceAssignmentQualification(
              tx,
              session.user.id,
              operation,
              value,
            );
          }
          const confirmation = proposalConfirmation(operation, value);
          if (confirmation) {
            const { consumeStudentAction } =
              await import("~/server/student-workflow");
            const postedTicket = z
              .object({
                ticket: z.string().optional(),
                signedTicket: z.string().optional(),
              })
              .parse(value);
            const ticket = postedTicket.signedTicket ?? postedTicket.ticket;
            if (!ticket)
              throw new TRPCError({
                code: "BAD_REQUEST",
                message: "Open the confirmation first.",
              });
            await consumeStudentAction(
              tx,
              ticket,
              session.user.id,
              confirmation.action,
              confirmation.target,
            );
          }
          if (operation === "tutor.decideInterview") {
            const decision = z
              .object({ applicationId: z.string(), accept: z.boolean() })
              .parse(value);
            const before = await tx.tutorApplication.findUniqueOrThrow({
              where: { id: decision.applicationId },
              select: { type: true, status: true },
            });
            if (before.type !== "INITIAL" || before.status === "RECALLED")
              throw new TRPCError({
                code: "CONFLICT",
                message:
                  "This application cannot receive this interview decision.",
              });
            if (before.status !== "INTERVIEW")
              throw new TRPCError({
                code: "CONFLICT",
                message:
                  "This interview has already been decided. Reload its current outcome.",
              });
            await validateInterviewDecision(
              tx,
              decision.applicationId,
              decision.accept,
              interviewChairTutorId,
              decision.accept ? undefined : { chairEligibility: "recorded" },
            );
          }
          return persistQueuedProposal(tx, {
            session,
            actor,
            authority,
            operation,
            value,
            payload,
            targets,
            digest,
          });
        }),
        requiresRepeatableRead
          ? { isolationLevel: "RepeatableRead" }
          : undefined,
      );
    } catch (error) {
      if (
        error instanceof TRPCError &&
        error.code !== "INTERNAL_SERVER_ERROR"
      ) {
        throw new NonRetryableProposalError(error);
      }
      throw error;
    }
  };
  try {
    return await (databaseScope.getStore()
      ? run()
      : retryUsernameSnapshot(run));
  } catch (error) {
    if (error instanceof NonRetryableProposalError) throw error.error;
    throw error;
  }
}

/** Queue a pre-locked review proposal (`admin.decideAppeal` or `translationReview.decide`)
 * inside a transaction whose canonical fences and actor/target locks are already held. */
export async function queueProposalPrelocked(
  tx: TransactionDb,
  session: Session,
  operation: "admin.decideAppeal" | "translationReview.decide",
  input: unknown,
  options: { participantSelfService?: boolean } = {},
) {
  const payload = await parseProposal(operation, input);
  const value: unknown = superjson.deserialize(
    payload as unknown as Parameters<typeof superjson.deserialize>[0],
  );
  const actor = await tx.user.findUnique({
    where: { id: session.user.id },
    select: {
      name: true,
      username: true,
      role: true,
      suspendedAt: true,
      mergedIntoId: true,
      recoveryVoidedAt: true,
    },
  });
  const authority = await proposalAuthority(tx, operation, value);
  if (
    !actor ||
    !authority ||
    actor.suspendedAt ||
    actor.mergedIntoId ||
    actor.recoveryVoidedAt ||
    !canRequestProposal(
      authority,
      actor.role,
      session.user.id,
      operation,
      value,
      options.participantSelfService,
    )
  )
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "Your current role cannot submit this change.",
    });
  await lockEntity(
    tx,
    `proposal:${session.user.id}:${operation}:${fingerprint(payload)}`,
  );
  if (operation === "translationReview.decide") {
    const { assertTranslationReviewTarget } =
      await import("~/server/translation-destination");
    await assertTranslationReviewTarget(tx, operation, value);
  }
  const targets = await captureProposalTargets(tx, operation, payload, {
    includeRoomBlockContext: true,
    includeAuthorityContext: true,
    actorId: session.user.id,
    includeReviewPresentation: true,
    includeReviewReferences: true,
    prelockedScope: true,
  });
  if (targets && typeof targets === "object" && !Array.isArray(targets)) {
    targets.reviewAuthority = JSON.parse(
      JSON.stringify(authority),
    ) as Prisma.InputJsonValue;
    targets.reviewPolicyVersion = APPROVAL_POLICY_VERSION;
  }
  if (
    options.participantSelfService &&
    targets &&
    typeof targets === "object" &&
    !Array.isArray(targets)
  )
    targets.participantSelfService = true;
  const digest = fingerprint(targets);
  const existing = await tx.approvalRequest.findFirst({
    where: {
      requesterId: session.user.id,
      operation,
      payload: { equals: payload },
      fingerprint: digest,
      state: "PENDING",
    },
  });
  if (existing) return existing;
  return persistQueuedProposal(tx, {
    session,
    actor,
    authority,
    operation,
    value,
    payload,
    targets,
    digest,
  });
}
