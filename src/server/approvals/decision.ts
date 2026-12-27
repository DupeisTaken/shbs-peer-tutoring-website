import { TRPCError } from "@trpc/server";
import type { Session } from "next-auth";
import superjson from "superjson";
import { z } from "zod";
import {
  APPROVAL_OPERATIONS,
  APPROVAL_POLICY_VERSION,
  HEAD_TARGET_PROTECTED_OPERATIONS,
  classifyApproval,
  humanizeOperation,
  proposalConfirmation,
  type ApprovalAuthority,
} from "~/lib/approval-policy";
import { isAssignmentOperation } from "~/lib/assignment-qualification";
import { notificationInAppEvent } from "~/lib/notification-details";
import {
  applyAccountProfileLockPlan,
  planAccountProfileLocks,
} from "~/server/account-profile-lock";
import { createRegisteredCaller } from "~/server/api/dispatch";
import {
  canRequestProposal,
  fingerprint,
  parseProposal,
  proposalAuthority,
  proposalTargets,
  TRANSLATION_DESTINATION_APPROVAL_OPERATIONS,
} from "~/server/approvals";
import { approvalNotificationDetail } from "~/server/approvals/notification-detail";
import {
  isAttendanceApproval,
  lockAttendanceApproval,
  lockAttendanceApprovalTarget,
} from "~/server/attendance-approval";
import { lockAttendanceSchedule } from "~/server/attendance-schedule-lock";
import { lockUsernameNamespace } from "~/server/auth/username-namespace";
import {
  isSerializationFailure,
  retryUsernameSnapshot,
} from "~/server/auth/username-snapshot";
import { db } from "~/server/db";
import { approvalScope, databaseScope } from "~/server/db-scope";
import { invalidateHomeCache } from "~/server/home/cache";
import {
  isDeadlockError,
  isLockNotAvailableError,
} from "~/server/pg-errors";
import { lockNextRecruitment } from "~/server/program/next-recruitment";
import {
  isSerializationOrSnapshotConflict,
  lockEntity,
  withIsolationScope,
} from "~/server/transactions";
import { isOwnSelfServiceRequest, requestAuthority } from "./queries";
import {
  ACCOUNT_PROFILE_LOCK_OPERATIONS,
  approvalSettingLockKey,
  CALENDAR_APPROVAL_OPERATIONS,
  extractCheckpointId,
  extractPayloadString,
  extractPayloadUserId,
  isIdentityApprovalOperation,
  isPeriodIdentityApprovalOperation,
  LEADERSHIP_LOCK_OPERATIONS,
  NEXT_RECRUITMENT_APPROVAL_OPERATIONS,
  resolveApprovalProfileLockIds,
} from "./replay-locks";

export function buildApprovalDecisionNotification(params: {
  request: {
    id: string;
    operation: string;
    requesterId: string;
    payload: unknown;
    targets: unknown;
  };
  requester: {
    role: string;
    tutorId: string | null;
    tutorAccessRevoked: boolean;
    suspendedAt: Date | null;
    mergedIntoId: string | null;
    recoveryVoidedAt: Date | null;
  } | null;
  reviewerName: string;
  approve: boolean;
  note: string;
}) {
  const { request, requester, reviewerName, approve, note } = params;
  if (
    !requester ||
    requester.suspendedAt ||
    requester.mergedIntoId ||
    requester.recoveryVoidedAt
  ) {
    return null;
  }
  const isStaffRequester = ["HEAD", "ADMIN", "COORDINATOR"].includes(
    requester.role,
  );
  const isSelfService = isOwnSelfServiceRequest(request);
  const redact = !isStaffRequester && !isSelfService;
  const event = approve ? "management_approved" : "management_rejected";
  const link = isStaffRequester
    ? `/admin/approvals?request=${encodeURIComponent(request.id)}`
    : request.operation === "admin.setMemberships" &&
        isSelfService &&
        requester.role === "VIEWER"
      ? "/my-account#account-access"
      : "/my-account";

  return {
    userId: request.requesterId,
    title: `Change ${approve ? "approved" : "rejected"}`,
    ...notificationInAppEvent(
      event,
      {},
      redact
        ? undefined
        : approvalNotificationDetail(
            request.operation,
            // Names and target IDs are JSON scalars; decoding is not
            // needed and must not prevent rejecting malformed legacy input.
            (request.payload as { json?: unknown } | null)?.json,
            request.targets,
            approve ? "approved" : "rejected",
          ),
    ),
    body: redact ? null : `${reviewerName}: ${note}`,
    link,
  };
}

export interface DecideApprovalInput {
  id: string;
  approve: boolean;
  note: string;
  ticket?: string;
  overrideTicket?: string;
  confirmPassword?: string;
}

export interface DecideApprovalContext {
  db: typeof db;
  session: Session;
  headers: Headers;
  [key: string]: unknown;
}

/** Approval is a single atomic transition: revalidation, live change, decision, audit,
 * and notifications either all commit or all roll back. The requester is never impersonated. */
export async function decideApprovalRequest(
  ctx: DecideApprovalContext,
  input: DecideApprovalInput,
) {
  // Classify only the immutable operation; authorization and proposal evidence are
  // re-read below while locked. Other approvals retain serializable isolation.
  const initial = input.approve
    ? await ctx.db.approvalRequest.findUnique({
        where: { id: input.id },
        select: { operation: true, requesterId: true, payload: true },
      })
    : null;
  const initialCheckpointId =
    initial?.operation === "recovery.restoreCheckpoint"
      ? extractCheckpointId(initial.payload)
      : null;
  const initialCheckpointAdapter = initialCheckpointId
    ? ((
        await ctx.db.recoveryCheckpoint.findUnique({
          where: { id: initialCheckpointId },
          select: { adapter: true },
        })
      )?.adapter ?? null)
    : null;
  const attendanceCheckpointRestore = initialCheckpointAdapter === "ATTENDANCE";
  const attendanceApproval = initial && isAttendanceApproval(initial.operation);
  const studentReviewApproval =
    initial?.operation === "studentWorkflow.resolveReview";
  const calendarApproval =
    !!initial && CALENDAR_APPROVAL_OPERATIONS.has(initial.operation);
  const profilePolicyApproval =
    initial?.operation === "program.setProfilePolicy" ||
    initial?.operation === "program.setNameFields";
  // Fence identity-capable replays before profile locks or mutation callbacks. A stale
  // Serializable snapshot may retry here; no callback/email has executed at that point.
  const identityApproval =
    !!initial && isIdentityApprovalOperation(initial.operation);
  const profileLockIds = (() => {
    if (!initial) return [] as string[];
    const ids: string[] = [];
    if (
      initial.operation === "recovery.voidAdmission" ||
      initial.operation === "studentWorkflow.headEditSignup" ||
      initial.operation === "studentWorkflow.headUnassign" ||
      initial.operation === "studentWorkflow.resolveReview" ||
      initial.operation === "historicalAcademics.correctBatch" ||
      (initial.operation === "recovery.restoreCheckpoint" &&
        initialCheckpointAdapter === "STUDENT_WORKFLOW")
    )
      ids.push(ctx.session.user.id);
    if (ACCOUNT_PROFILE_LOCK_OPERATIONS.includes(initial.operation)) {
      const targetUserId = extractPayloadUserId(initial.payload);
      if (targetUserId) ids.push(targetUserId);
    }
    return [...new Set(ids)].sort();
  })();
  const periodIdentityApproval =
    !!initial && isPeriodIdentityApprovalOperation(initial.operation);
  const nextRecruitmentPreLock =
    !!initial &&
    (initial.operation === "program.setTimeZone" ||
      (initial.operation === "program.setFeaturePending" &&
        extractPayloadString(initial.payload, "key") === "QUARTER_SYSTEM"));
  const nextRecruitmentApproval =
    !!initial &&
    NEXT_RECRUITMENT_APPROVAL_OPERATIONS.includes(initial.operation);
  const decisionIsolation = attendanceApproval
    ? ("ReadCommitted" as const)
    : ("Serializable" as const);
  const runDecision = () =>
    ctx.db.$transaction(
      async (tx) =>
        withIsolationScope(decisionIsolation, () =>
          databaseScope.run(tx, () =>
            approvalScope.run(input.id, async () => {
              // Match checkpoint.ts lock ordering: attendance schedule precedes program:period.
              if (attendanceCheckpointRestore) await lockAttendanceSchedule(tx);
              const attendancePatrolId =
                attendanceApproval &&
                input.approve &&
                initial.operation === "corrections.correctPatrol"
                  ? extractPayloadString(initial.payload, "id")
                  : null;
              const attendanceDecodedValue = (() => {
                if (
                  !attendanceApproval ||
                  !input.approve ||
                  initial.operation !== "corrections.correctAttendance"
                ) {
                  return undefined;
                }
                try {
                  return superjson.deserialize(
                    initial.payload as unknown as Parameters<
                      typeof superjson.deserialize
                    >[0],
                  );
                } catch {
                  return undefined;
                }
              })();
              if (nextRecruitmentApproval) {
                await lockNextRecruitment(tx);
                try {
                  // Both reviewers lock two actors. Leadership transfer holds
                  // the namespace while changing Head then Admin, so take it
                  // before sorted SHARE locks to avoid opposing actor order.
                  await lockUsernameNamespace(tx);
                  // Program refresh checkpoints lock every active/pending participant's
                  // account-profile:* and User row FOR UPDATE; pre-lock them here so
                  // Head/Admin accounts who also hold participant profiles never upgrade
                  // FOR SHARE -> FOR UPDATE or invert approval:${id} -> account-profile:*.
                  const sortedRefreshProfileLockIds =
                    initial.operation === "admin.refresh"
                      ? await resolveApprovalProfileLockIds(
                          tx,
                          initial.operation,
                          initial.payload,
                          profileLockIds,
                        )
                      : [];
                  // Read authority only after the period wait. SHARE also rejects
                  // an older Serializable snapshot when a role changed meanwhile.
                  await applyAccountProfileLockPlan(
                    tx,
                    planAccountProfileLocks(sortedRefreshProfileLockIds, [
                      ctx.session.user.id,
                      initial.requesterId,
                    ]),
                  );
                } catch (cause) {
                  if (isSerializationFailure(cause))
                    throw new TRPCError({
                      code: "CONFLICT",
                      message: "NEXT_RECRUITMENT_CHANGED",
                      cause,
                    });
                  throw cause;
                }
              } else if (attendanceApproval) {
                await lockAttendanceApproval(
                  tx,
                  initial.operation,
                  [ctx.session.user.id, initial.requesterId],
                  {
                    value:
                      initial.operation === "corrections.correctAttendance"
                        ? attendanceDecodedValue
                        : attendancePatrolId
                          ? { id: attendancePatrolId }
                          : undefined,
                    actorId: ctx.session.user.id,
                    deferDomainLocks: true,
                  },
                );
              } else {
                // These callbacks reenter the period barrier. Match signup, timezone/mode
                // and withdrawal scope capture before identity/approval locks.
                if (nextRecruitmentPreLock) await lockNextRecruitment(tx);
                else if (periodIdentityApproval || studentReviewApproval)
                  await lockEntity(tx, "program:period");
                if (profilePolicyApproval) {
                  // Match canonical lock order: username-namespace -> program:profile-policy ->
                  // EXCLUSIVE table locks before any User read/lock so replay never upgrades
                  // ROW SHARE -> EXCLUSIVE on "User".
                  await lockUsernameNamespace(tx);
                  await lockEntity(tx, "program:profile-policy");
                  await tx.$executeRaw`LOCK TABLE "User", "Tutor", "Tutee" IN EXCLUSIVE MODE`;
                } else if (identityApproval) {
                  await lockUsernameNamespace(tx);
                  // Match direct setting lock order (email-notifications, secondary-email-binding,
                  // timing settings, CAPTCHA, signup fields): setting barrier precedes User row locks so replay
                  // never inverts setting -> User FOR SHARE against direct program or account writers.
                  const settingLockKey = approvalSettingLockKey(
                    initial.operation,
                  );
                  if (settingLockKey) await lockEntity(tx, settingLockKey);
                  // Direct translation/CMS/i18n writers hold translation:destinations immediately
                  // after identity:username-namespace and before any account-profile:*, User row,
                  // home:images, home:layout:*, or i18n:languages lock; match that order before
                  // profile/User/approval locks.
                  if (
                    TRANSLATION_DESTINATION_APPROVAL_OPERATIONS.has(
                      initial.operation,
                    )
                  )
                    await lockEntity(tx, "translation:destinations");
                  // Match direct leadership/suspension/appeal lock order:
                  // program:leadership precedes account-profile:* and User row locks.
                  if (LEADERSHIP_LOCK_OPERATIONS.includes(initial.operation))
                    await lockEntity(tx, "program:leadership");
                  const sortedProfileLockIds =
                    await resolveApprovalProfileLockIds(
                      tx,
                      initial.operation,
                      initial.payload,
                      profileLockIds,
                      ctx.session.user.id,
                      initial.requesterId,
                    );
                  // Account-profile-locking replays (and admission recovery on the
                  // acting reviewer) acquire account-profile locks before approval:${id}
                  // and FOR UPDATE on matching User rows so replay never inverts lock
                  // order or upgrades FOR SHARE -> FOR UPDATE.
                  // Freeze actors and locked account targets after the shared identity barrier.
                  // This also rejects a Serializable snapshot taken before a role changed.
                  await applyAccountProfileLockPlan(
                    tx,
                    planAccountProfileLocks(sortedProfileLockIds, [
                      ctx.session.user.id,
                      initial.requesterId,
                    ]),
                  );
                } else {
                  // Rejections (approve: false) and any non-prelocked approvals must still
                  // fence username-namespace and lock the acting reviewer FOR SHARE before
                  // approval:${id} and before reading currentReviewer, preventing TOCTOU
                  // against concurrent ReadCommitted demotion/suspension/head-transfer writers.
                  await lockUsernameNamespace(tx);
                  if (
                    initial &&
                    TRANSLATION_DESTINATION_APPROVAL_OPERATIONS.has(
                      initial.operation,
                    )
                  )
                    await lockEntity(tx, "translation:destinations");
                  await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${ctx.session.user.id} FOR SHARE`;
                }
              }
              await lockEntity(tx, `approval:${input.id}`);
              const currentReviewer = await tx.user.findUnique({
                where: { id: ctx.session.user.id },
                select: {
                  role: true,
                  suspendedAt: true,
                  mergedIntoId: true,
                  recoveryVoidedAt: true,
                },
              });
              if (
                !currentReviewer ||
                currentReviewer.suspendedAt ||
                currentReviewer.mergedIntoId ||
                currentReviewer.recoveryVoidedAt ||
                !["HEAD", "ADMIN"].includes(currentReviewer.role)
              )
                throw new TRPCError({
                  code: "FORBIDDEN",
                  message: "Administrator access required.",
                });
              const request = await tx.approvalRequest.findUnique({
                where: { id: input.id },
              });
              if (!request)
                throw new TRPCError({
                  code: "NOT_FOUND",
                  message: "Approval request not found.",
                });
              if (input.approve && !initial)
                throw new TRPCError({
                  code: "CONFLICT",
                  message:
                    "The approval request changed. Reload before reviewing it.",
                });
              if (
                initial?.operation &&
                (request.operation !== initial.operation ||
                  request.requesterId !== initial.requesterId)
              )
                throw new TRPCError({
                  code: "CONFLICT",
                  message:
                    "The approval request changed. Reload before reviewing it.",
                });
              let decodedValue: unknown;
              let decodedOk = false;
              try {
                decodedValue = superjson.deserialize(
                  request.payload as unknown as Parameters<
                    typeof superjson.deserialize
                  >[0],
                );
                decodedOk = true;
              } catch {
                decodedValue = undefined;
              }
              // Always resolve live authority before approving OR rejecting so Head-only
              // operations (such as PROGRAM_REFRESH checkpoint restores) cannot be rejected
              // or approved by regular Admins.
              let liveAuthority: ApprovalAuthority | null = null;
              if (
                decodedOk &&
                Object.hasOwn(APPROVAL_OPERATIONS, request.operation)
              ) {
                try {
                  liveAuthority = await proposalAuthority(
                    tx,
                    request.operation,
                    decodedValue,
                    { prelockedNamespace: true },
                  );
                } catch (error) {
                  if (
                    input.approve ||
                    isSerializationOrSnapshotConflict(error) ||
                    isDeadlockError(error) ||
                    isLockNotAvailableError(error) ||
                    !(error instanceof TRPCError || error instanceof z.ZodError)
                  )
                    throw error;
                  if (request.operation === "recovery.restoreCheckpoint") {
                    // Never downgrade a pending checkpoint restore to stored ADMIN
                    // authority if live adapter authority resolution throws.
                    liveAuthority = classifyApproval(
                      request.operation,
                      {},
                      { checkpointRequiresHead: true },
                    );
                  } else if (
                    HEAD_TARGET_PROTECTED_OPERATIONS.has(request.operation)
                  ) {
                    // Never downgrade a pending Head-protected account operation
                    // to stored ADMIN authority if live target resolution throws.
                    liveAuthority = classifyApproval(
                      request.operation,
                      {},
                      { currentAccountRole: "HEAD" },
                    );
                  } else {
                    liveAuthority =
                      (
                        request.targets as {
                          reviewAuthority?: ApprovalAuthority;
                        } | null
                      )?.reviewAuthority ?? requestAuthority(request);
                  }
                }
              }
              const authority = liveAuthority ?? requestAuthority(request);
              if (
                !authority?.reviewerRoles.includes(
                  currentReviewer.role as "HEAD" | "ADMIN",
                )
              )
                throw new TRPCError({
                  code: "FORBIDDEN",
                  message:
                    "Your current role cannot review this management change.",
                });
              if (request.state !== "PENDING")
                throw new TRPCError({
                  code: "CONFLICT",
                  message: "This request has already been decided.",
                });
              // Only the current active Head may review their own pending proposal.
              if (
                request.requesterId === ctx.session.user.id &&
                currentReviewer.role !== "HEAD"
              )
                throw new TRPCError({
                  code: "FORBIDDEN",
                  message:
                    "A different administrator must review your request.",
                });
              if (input.approve) {
                const requester = await tx.user.findUnique({
                  where: { id: request.requesterId },
                  select: {
                    role: true,
                    suspendedAt: true,
                    mergedIntoId: true,
                    recoveryVoidedAt: true,
                  },
                });
                if (
                  !requester ||
                  requester.suspendedAt ||
                  requester.mergedIntoId ||
                  requester.recoveryVoidedAt
                )
                  throw new TRPCError({
                    code: "CONFLICT",
                    message:
                      "The requester no longer has active management access. Reject this request.",
                  });
                const value: unknown = decodedOk
                  ? decodedValue
                  : superjson.deserialize(
                      request.payload as unknown as Parameters<
                        typeof superjson.deserialize
                      >[0],
                    );
                await parseProposal(request.operation, value);
                const recheckAuthority =
                  liveAuthority ??
                  (await proposalAuthority(tx, request.operation, value, {
                    prelockedNamespace: true,
                  }));
                const evidence = request.targets as Record<string, unknown>;
                // Legacy self-service evidence is accepted only for the same owner and a
                // non-management rank; a stored request never grants current role authority.
                const participantSelfService =
                  evidence.participantSelfService === true ||
                  !Object.hasOwn(evidence, "authorityContext");
                if (
                  !recheckAuthority ||
                  !canRequestProposal(
                    recheckAuthority,
                    requester.role,
                    request.requesterId,
                    request.operation,
                    value,
                    participantSelfService,
                  )
                )
                  throw new TRPCError({
                    code: "CONFLICT",
                    message:
                      "The requester can no longer submit this change. Reject it and request a fresh proposal.",
                  });
                if (
                  !recheckAuthority.reviewerRoles.includes(
                    currentReviewer.role as "HEAD" | "ADMIN",
                  )
                )
                  throw new TRPCError({
                    code: "FORBIDDEN",
                    message: "Only Head may apply this management change.",
                  });
                if (
                  (request.operation === "admin.setUserRole" ||
                    request.operation === "admin.setMemberships") &&
                  !input.confirmPassword
                )
                  throw new TRPCError({
                    code: "BAD_REQUEST",
                    message:
                      "Enter your current password to confirm this change.",
                  });
                if (attendanceApproval)
                  await lockAttendanceApprovalTarget(
                    tx,
                    request.operation,
                    value,
                    {
                      prelockedPatrolId: attendancePatrolId,
                      acquireDeferredDomainLocks: true,
                    },
                  );
                if (request.operation === "translationReview.decide") {
                  const { assertTranslationReviewTarget } =
                    await import("~/server/translation-destination");
                  await assertTranslationReviewTarget(
                    tx,
                    request.operation,
                    value,
                  );
                }
                const targets = await proposalTargets(
                  tx,
                  request.operation,
                  request.payload,
                  // Preserve legacy fingerprints: only recompute optional room
                  // context when the immutable request originally captured it.
                  Object.hasOwn(request.targets as object, "roomBlockContext"),
                  Object.hasOwn(request.targets as object, "authorityContext"),
                  request.requesterId,
                  // Capture versions are chosen from stored evidence, never from
                  // today's schema: pending pre-upgrade proposals stay compatible.
                  !!evidence.reviewPresentation &&
                    typeof evidence.reviewPresentation === "object" &&
                    "version" in evidence.reviewPresentation &&
                    evidence.reviewPresentation.version === 1,
                  // Display references are independently versioned; existing
                  // v1 presentation captures never acquire new joins at replay.
                  !!evidence.reviewReferences &&
                    typeof evidence.reviewReferences === "object" &&
                    !Array.isArray(evidence.reviewReferences) &&
                    "version" in evidence.reviewReferences &&
                    evidence.reviewReferences.version === 1,
                  { prelockedScope: true },
                );
                if (
                  targets &&
                  typeof targets === "object" &&
                  !Array.isArray(targets)
                ) {
                  if (
                    request.targets &&
                    typeof request.targets === "object" &&
                    !Array.isArray(request.targets) &&
                    request.targets.reviewAuthority
                  )
                    targets.reviewAuthority = request.targets.reviewAuthority;
                  if (evidence.participantSelfService)
                    targets.participantSelfService = true;
                  if (evidence.reviewPolicyVersion !== undefined)
                    targets.reviewPolicyVersion =
                      evidence.reviewPolicyVersion as number;
                }
                if (fingerprint(targets) !== request.fingerprint)
                  throw new TRPCError({
                    code: "CONFLICT",
                    message:
                      "The affected records changed. Reject this request and ask for a fresh proposal.",
                  });
                // The allowlist and original input parser above precede this dynamic dispatch.
                const caller = createRegisteredCaller(
                  {
                    ...ctx,
                    db,
                  },
                  databaseScope,
                );
                const [router, method] = request.operation.split(".");
                // A coordinator's consumed/expired confirmation is evidence of their proposal,
                // not authority for the reviewer. The original handler consumes the fresh ticket.
                const confirmation = proposalConfirmation(
                  request.operation,
                  value,
                );
                if (confirmation && !input.ticket)
                  throw new TRPCError({
                    code: "PRECONDITION_FAILED",
                    message:
                      "Open the consequence dialog before applying this change.",
                  });
                const replayValue =
                  request.operation === "admin.setUserRole" ||
                  request.operation === "admin.setMemberships"
                    ? {
                        ...(value as object),
                        confirmPassword: input.confirmPassword,
                      }
                    : confirmation
                      ? {
                          ...(value as object),
                          ...([
                            "studentWorkflow.headEditSignup",
                            "studentWorkflow.headUnassign",
                            "studentWorkflow.resolveSignupAppeal",
                          ].includes(request.operation)
                            ? { signedTicket: input.ticket }
                            : { ticket: input.ticket }),
                        }
                      : value;
                // Each reviewer acknowledges current eligibility with their own one-use evidence.
                await caller[router!]![method!]!(
                  isAssignmentOperation(request.operation)
                    ? {
                        ...(replayValue as object),
                        overrideTicket: input.overrideTicket,
                      }
                    : replayValue,
                );
              }
              const reviewer = await tx.user.findUniqueOrThrow({
                where: { id: ctx.session.user.id },
                select: { name: true, username: true },
              });
              const reviewerName =
                reviewer.name ?? reviewer.username ?? ctx.session.user.id;
              const state = input.approve ? "APPROVED" : "REJECTED";
              const result = await tx.approvalRequest.update({
                where: { id: request.id },
                data: {
                  state,
                  reviewerId: ctx.session.user.id,
                  reviewerName,
                  reviewNote: input.note,
                  reviewedAt: new Date(),
                },
              });
              const requester = await tx.user.findUnique({
                where: { id: request.requesterId },
                select: {
                  role: true,
                  tutorId: true,
                  tutorAccessRevoked: true,
                  suspendedAt: true,
                  mergedIntoId: true,
                  recoveryVoidedAt: true,
                },
              });
              await tx.auditLog.create({
                data: {
                  userId: ctx.session.user.id,
                  userName: reviewerName,
                  action: `${input.approve ? "Approved and applied" : "Rejected"}: ${humanizeOperation(request.operation)}`,
                  entity: "ApprovalRequest",
                  entityId: request.id,
                  approvalId: request.id,
                  operation: request.operation,
                  kind: "DECISION",
                  details: {
                    outcome: state,
                    note: input.note,
                    requesterId: request.requesterId,
                    requesterName: request.requesterName,
                    requesterRole: requester?.role ?? "UNAVAILABLE",
                    reviewerRole: currentReviewer.role,
                    category: authority.category,
                    reviewPolicyVersion: APPROVAL_POLICY_VERSION,
                    submittedPolicyVersion:
                      (request.targets as { reviewPolicyVersion?: number })
                        .reviewPolicyVersion ?? 1,
                  },
                },
              });
              const notification = buildApprovalDecisionNotification({
                request,
                requester,
                reviewerName,
                approve: input.approve,
                note: input.note,
              });
              if (notification)
                await tx.notification.create({ data: notification });
              return result;
            }),
          ),
        ),
      {
        isolationLevel: decisionIsolation,
        timeout: 20000,
      },
    );
  const usesNamespaceFence =
    identityApproval ||
    (!nextRecruitmentApproval && !profilePolicyApproval && !attendanceApproval);
  const result = await (
    usesNamespaceFence ? retryUsernameSnapshot(runDecision) : runDecision()
  ).catch((cause: unknown) => {
    // The calendar lock prevents deadlock, but a Serializable snapshot taken
    // before the wait may still conflict. Keep the rolled-back proposal for
    // fresh review; never replay a callback through the identity-only retry.
    if (calendarApproval && isSerializationFailure(cause))
      throw new TRPCError({
        code: "CONFLICT",
        message: "The school calendar changed. Reload before reviewing again.",
        cause,
      });
    if (studentReviewApproval && isSerializationFailure(cause))
      throw new TRPCError({
        code: "CONFLICT",
        message: "The tutee review changed. Reload before reviewing again.",
        cause,
      });
    if (isSerializationOrSnapshotConflict(cause))
      throw new TRPCError({
        code: "CONFLICT",
        message:
          "The underlying records changed while this approval was being decided. Reload before reviewing again.",
        cause,
      });
    throw cause;
  });
  // SMTP happens only after the durable decision commits. A failed send is explicitly retryable.
  if (input.approve && result.operation.startsWith("home.")) {
    invalidateHomeCache();
  }
  let emailSent: boolean | null = null;
  if (input.approve && result.operation === "studentWorkflow.assign") {
    // All delivery preparation is post-commit too. A lookup/publication outage
    // must not reject an already-applied decision and invite replay.
    emailSent = false;
    try {
      const payload = z
        .object({ id: z.string() })
        .parse(
          superjson.deserialize(
            result.payload as unknown as Parameters<
              typeof superjson.deserialize
            >[0],
          ),
        );
      const survey = await ctx.db.studentSurvey.findUnique({
        where: { id: payload.id },
      });
      if (survey && !survey.confirmedAt) {
        const { resendSurveyResult } = await import("~/server/student-survey");
        emailSent = (await resendSurveyResult(ctx.db, survey.email, false))
          .emailSent;
      } else if (survey?.confirmedAt) emailSent = null;
    } catch {
      emailSent = false;
    }
  }
  return { ...result, emailSent };
}
