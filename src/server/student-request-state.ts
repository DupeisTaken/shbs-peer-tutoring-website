import { requireParticipantSourceParticipation } from "./participant-source-restrictions";
import { executionParticipantId, executionSourceIds } from "./participant-execution";
import { droppedSignupSubjects } from "./student-signup-state";
import { quarterBlockAccountWhere } from "./history-row-ownership";
import { releaseStudentRequestExecution, studentRequestExecutionAssignments } from "./student-request-execution";
import { notificationSchedule } from "~/lib/notification-facts";
import {
  notificationData,
  namedNotificationDetail,
} from "./notifications/core";
import { currentStudentSignupPayload } from "./student-signup-answers";
import { managementNotificationRecipients } from "./notifications/core";
import type { NotificationEvent } from "~/lib/notification-events";
import {
  assertRequestProcessable,
  lockLegacySignupReview,
  lockStudentRequestReview,
  lockTuteeReviewsWithPlan,
  planTwoPhaseTuteeLocks,
  type StudentRequestLockSurvey,
  type TwoPhaseTuteeLockPlan,
} from "./request-review";
export {
  planTwoPhaseTuteeLocks,
  type StudentRequestLockSurvey,
  type TwoPhaseTuteeLockPlan,
};
import { recordDomainAudit } from "./audit/evidence";
import { withRecoveryDeliverySource, type RecoveryDeliverySource } from "./recovery/delivery-effects";
import { TRPCError } from "@trpc/server";
import type { StudentSurvey } from "../../generated/prisma";
import {
  afterCommitDatabase,
  approvalScope,
  auditCaptureScope,
  databaseScope,
} from "./db-scope";
import {
  inTransaction,
  safeErrorMeta,
  type DomainDb,
  type TransactionDb,
} from "./transactions";

import { getProgramTimingSettings } from "~/server/program/timing-settings-reader";
import { signupVerificationWindowMs } from "~/lib/program-timing";

export const VERIFICATION_WEEK_MS = 7 * 24 * 60 * 60_000;
const EXPIRE_STUDENT_REQUESTS_BATCH_LIMIT = 100;

export async function notifyRequest(
  tx: TransactionDb,
  row: StudentSurvey,
  event: NotificationEvent,
  detail?: { en: string; zh: string },
  pairingId?: string | null,
  recoverySource?: RecoveryDeliverySource,
) {
  const answers = currentStudentSignupPayload(row);
  const name =
    typeof answers.englishName === "string" ? answers.englishName : null;
  const isSubjectDropEvent = event.startsWith("student_subject_drop_");
  const assignments =
    event === "student_subject_reopened" || (isSubjectDropEvent && !pairingId)
      ? []
      : (await studentRequestExecutionAssignments(tx, row)).filter(
          (assignment) =>
            !isSubjectDropEvent || assignment.pairingId === pairingId,
        );
  const links = assignments.length
    ? await tx.pairingTutee.findMany({
        where: { OR: assignments.map(({ pairingId, tuteeId }) => ({ pairingId, tuteeId })) },
        select: { pairing: { select: { tutorId: true } } },
      })
    : [];
  const owner = row.tuteeId
    ? await tx.studentProfileOwnership.findUnique({
        where: { tuteeId: row.tuteeId },
      })
    : null;
  const managers = await managementNotificationRecipients(tx, event);
  const users = await tx.user.findMany({
    where: {
      suspendedAt: null,
      mergedIntoId: null,
      recoveryVoidedAt: null,
      OR: [
        { id: { in: managers.map((manager) => manager.id) } },
        ...(owner
          ? [{ id: owner.userId }]
          : row.tuteeId
            ? [{ studentId: row.tuteeId }]
            : []),
        {
          tutorId: { in: links.map((l) => l.pairing.tutorId) },
          tutorAccessRevoked: false,
        },
      ],
    },
    select: { id: true, role: true, email: true },
  });
  const scheduleDetail =
    pairingId && event.startsWith("student_schedule_review_")
      ? await studentScheduleDetail(tx, pairingId, name ?? "—", event)
      : undefined;
  const period =
    event.startsWith("student_withdrawal_") && row.intakeTermId
      ? await tx.term.findUnique({
          where: { id: row.intakeTermId },
          select: { name: true },
        })
      : null;
  const withdrawal = period
    ? namedNotificationDetail(event, `${name ?? "—"} (${period.name})`)
    : undefined;
  await withRecoveryDeliverySource(
    tx,
    recoverySource ?? { entity: "StudentSurvey", recordId: row.id },
    () =>
      tx.notification.createMany({
        data: users.map((user) => ({
          userId: user.id,
          ...notificationData(
            event,
            undefined,
            detail ??
              scheduleDetail ??
              withdrawal ??
              (name ? namedNotificationDetail(event, name) : undefined),
          ),
          link: ["HEAD", "ADMIN"].includes(user.role)
            ? `/admin/requests#request-survey-${row.id}`
            : user.id === owner?.userId || user.email === row.email
              ? "/student"
              : "/dashboard",
        })),
      }),
  );
}

/** Capture the affected assignment before detaching it; never include conflict reasons. */
export async function studentScheduleDetail(
  tx: TransactionDb,
  pairingId: string,
  name: string,
  event: NotificationEvent,
) {
  const pairing = await tx.pairing.findUnique({
    where: { id: pairingId },
    select: {
      subject: true,
      dayOfWeek: true,
      startMin: true,
      endMin: true,
      tutor: { select: { englishName: true } },
    },
  });
  if (!pairing) return namedNotificationDetail(event, name);
  const result =
    event === "student_schedule_review_approved"
      ? {
          en: "Schedule conflict approved; this original request releases its assignment. Other independently assigned requests remain in effect.",
          zh: "时间冲突已通过，本原始申请解除对应分配，其他独立申请的分配继续有效。",
        }
      : event === "student_schedule_review_declined"
        ? {
            en: "Schedule conflict declined; the assignment remains unchanged.",
            zh: "时间冲突未通过，分配保持不变。",
          }
        : {
            en: "Schedule conflict awaits review; the assignment remains unchanged.",
            zh: "时间冲突待审核，分配暂不变更。",
          };
  return {
    en: `${name} / Tutor ${pairing.tutor.englishName} / ${pairing.subject}, ${notificationSchedule(pairing, "en")}: ${result.en}`,
    zh: `${name} / 辅导伙伴 ${pairing.tutor.englishName} / ${pairing.subject}，${notificationSchedule(pairing, "zh")}：${result.zh}`,
  };
}

/** Terminal transitions keep evidence, remove roster membership, and cannot be undone. */
export async function closeStudentRequest(
  tx: TransactionDb,
  row: StudentSurvey,
  state: "DISQUALIFIED" | "RECALLED" | "ABORTED" | "INVALID_REJECTED",
  now = new Date(),
) {
  if (row.state !== "OPEN")
    throw new TRPCError({
      code: "CONFLICT",
      message: "This request is already processed.",
    });
  const events = {
    RECALLED: "student_request_recalled",
    DISQUALIFIED: "student_request_expired",
    ABORTED: "student_withdrawal_approved",
    INVALID_REJECTED: "student_signup_rejected",
  } as const;
  const claimed = await tx.studentSurvey.updateMany({
    where: { id: row.id, state: "OPEN" },
    data: { state, resolvedAt: now },
  });
  if (!claimed.count) throw new TRPCError({ code: "CONFLICT", message: "This request is already processed." });
  // Journal the decision before its notice, retaining the pre-detach recipients.
  await notifyRequest(tx, row, events[state]);
  const released = await releaseStudentRequestExecution(tx, row, { now });
  await tx.studentRequestReview.updateMany({
    where: { surveyId: row.id, state: "PENDING" },
    data: { state: "DENIED", resolvedAt: now },
  });
  await tx.studentSignupAppeal.updateMany({
    where: { surveyId: row.id, state: "PENDING" },
    data: { state: "REJECTED", resolvedAt: now },
  });
  return released;
}

/** Run both periodically and before workflow writes; downtime never extends a deadline. */
export async function expireStudentRequests(
  db: DomainDb,
  now = new Date(),
  limit = EXPIRE_STUDENT_REQUESTS_BATCH_LIMIT,
) {
  // Never check out a separate pooled connection or transaction while an outer
  // transaction (e.g. runAuditedMutation or approval replay) already holds a
  // connection and locks; tRPC mutations run eager expiry before entering
  // runAuditedMutation, and individual workflow writers enforce verificationDueAt inline.
  if (approvalScope.getStore() || databaseScope.getStore()) return 0;
  const rootDb = afterCommitDatabase(db);
  // Exit caller databaseScope and auditCaptureScope so system expiry runs in its
  // own short transactions without lock-order inversion or audit diff contamination.
  // auditActorScope stays intact so system audits preserve initiatingActor attribution.
  return databaseScope.exit(() =>
    auditCaptureScope.exit(async () => {
      const bounded = Math.max(
        1,
        Math.min(500, Math.floor(limit) || EXPIRE_STUDENT_REQUESTS_BATCH_LIMIT),
      );
      const due = await rootDb.studentSurvey.findMany({
        where: {
          state: "OPEN",
          confirmedAt: null,
          verificationDueAt: { lte: now },
        },
        orderBy: [{ email: "asc" }, { id: "asc" }],
        take: bounded,
        select: { id: true, email: true },
      });
      let count = 0;
      let firstError: Error | undefined;
      for (const item of due) {
        try {
          count += await inTransaction(rootDb, async (tx) => {
            const { withAutomaticRecoveryCheckpoint } =
              await import("~/server/recovery/checkpoint");
            return withAutomaticRecoveryCheckpoint(
              tx,
              { adapter: "STUDENT_WORKFLOW", sourceId: item.id },
              null,
              async () => {
                // captureCheckpoint + studentWorkflowCheckpointAdapter.lock already
                // acquire program:period -> username-namespace -> account-profile:*
                // -> course-catalogue -> room-schedule -> session-planning ->
                // student-survey:<email> -> signup-fields in canonical order.
                const row = await tx.studentSurvey.findUniqueOrThrow({
                  where: { id: item.id },
                });
                if (
                  row.state !== "OPEN" ||
                  row.confirmedAt ||
                  !row.verificationDueAt ||
                  row.verificationDueAt > now
                )
                  return 0;
                const tutee = row.tuteeId
                  ? await tx.tutee.findUnique({
                      where: { id: row.tuteeId },
                      select: { status: true },
                    })
                  : null;
                const released = await closeStudentRequest(
                  tx,
                  row,
                  "DISQUALIFIED",
                  now,
                );
                await recordDomainAudit(tx, {
                  operation: "system.expireStudentRequest",
                  entity: "StudentSurvey",
                  entityId: row.id,
                  action: "Expired unverified student request",
                  system: true,
                  before: row,
                  after: { id: row.id, state: "DISQUALIFIED", resolvedAt: now },
                  reason: "Verification deadline passed without confirmation",
                  effects: {
                    tuteeId: row.tuteeId,
                    beforeStatus: tutee?.status ?? null,
                    executionStatuses: released.statuses,
                    removedPairingIds: released.removedPairingIds,
                    retainedPairingIds: released.retainedPairingIds,
                    pendingReviews: "DENIED",
                  },
                });
                return 1;
              },
            );
          });
        } catch (error) {
          firstError ??=
            error instanceof Error
              ? error
              : new Error("Failed to expire overdue student request");
          console.error(
            "[student-requests] failed to expire overdue student request",
            safeErrorMeta(error),
          );
        }
      }
      if (count === 0 && firstError) throw firstError;
      return count;
    }),
  );
}

export type AssignableSubjectCheck = {
  subject?: string;
  subjectId?: string;
  subjects?: readonly string[];
  subjectIds?: readonly string[];
  surveyId?: string;
};

/**
 * Map raw tutee IDs through an execution-target lookup (defaulting to the raw ID
 * when unconsolidated), deduplicate, and sort strictly in ascending UTF-16 code-unit
 * order so batched `syncPunishmentRemoval` calls never process consolidated `Tutee`
 * rows in descending execution-ID order (#1425).
 */
export function planCanonicalExecutionTargets(
  rawTuteeIds: readonly string[],
  executionTargetByRaw: ReadonlyMap<string, string>,
): string[] {
  return [
    ...new Set(
      rawTuteeIds.map(
        (tuteeId) => executionTargetByRaw.get(tuteeId) ?? tuteeId,
      ),
    ),
  ].sort();
}

/**
 * Acquire student-request and tutee locks in canonical two-phase DAG order via the
 * shared `request-review` implementation:
 * - Phase 1: all `student-survey:<email>` + `"StudentSurvey" FOR UPDATE` locks
 *   strictly in ascending `(email, id, tuteeId)` order.
 * - Phase 2: all `tutee:<id>` + `"Tutee" FOR UPDATE` locks (via `lockLegacySignupReview`)
 *   strictly in ascending `tuteeId` order.
 */
export async function lockStudentRequestsInCanonicalOrder(
  tx: TransactionDb,
  tuteeIds: readonly string[],
): Promise<TwoPhaseTuteeLockPlan> {
  return lockTuteeReviewsWithPlan(tx, tuteeIds);
}

async function assertSubjectsNotDroppedOnSurvey(
  tx: TransactionDb,
  survey: Pick<StudentSurvey, "id" | "payload" | "currentPayload">,
  requestedNames: ReadonlySet<string>,
  requestedIds: ReadonlySet<string>,
) {
  if (!requestedNames.size && !requestedIds.size) return;
  const answers = currentStudentSignupPayload(survey);
  const choiceIds = [
    typeof answers.firstChoiceId === "string" ? answers.firstChoiceId : null,
    typeof answers.secondChoiceId === "string" ? answers.secondChoiceId : null,
  ];
  const dropped = await droppedSignupSubjects(tx, survey.id, choiceIds);
  if (!dropped.subjectIds.length) return;
  if (dropped.subjectIds.some((id) => requestedIds.has(id))) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: "This subject was dropped by the tutee and is locked until reopened.",
    });
  }
  if (requestedNames.size && typeof tx.subject?.findMany === "function") {
    const droppedSubjects = await tx.subject.findMany({
      where: { id: { in: dropped.subjectIds } },
      select: { id: true, name: true },
    });
    if (droppedSubjects.some((subject) => requestedNames.has(subject.name))) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: "This subject was dropped by the tutee and is locked until reopened.",
      });
    }
  }
}

async function assertConsolidatedSurveysNotDropped(
  tx: TransactionDb,
  tuteeId: string,
  requestedNames: ReadonlySet<string>,
  requestedIds: ReadonlySet<string>,
  options?: {
    intakeTermId?: string | null;
    explicitSurveyId?: string;
    excludeSurveyId?: string;
  },
) {
  if (typeof tx.studentSurvey?.findMany !== "function") return;
  const sourceIds =
    typeof tx.participantConsolidation?.findMany === "function"
      ? await executionSourceIds(tx, "TUTEE", tuteeId)
      : [tuteeId];
  const orClauses: Array<{ tuteeId?: { in: string[] }; id?: string }> = [];
  if (sourceIds.length) orClauses.push({ tuteeId: { in: sourceIds } });
  if (options?.explicitSurveyId) orClauses.push({ id: options.explicitSurveyId });
  if (!orClauses.length) return;
  const candidateSurveys = await tx.studentSurvey.findMany({
    where: {
      state: "OPEN",
      ...(options?.intakeTermId ? { intakeTermId: options.intakeTermId } : {}),
      ...(options?.excludeSurveyId
        ? { id: { not: options.excludeSurveyId } }
        : {}),
      OR: orClauses,
    },
    select: { id: true, payload: true, currentPayload: true },
  });
  for (const candidate of candidateSurveys) {
    await assertSubjectsNotDroppedOnSurvey(
      tx,
      candidate,
      requestedNames,
      requestedIds,
    );
  }
}

/** All legacy assignment/status entrypoints must honor terminal survey state too. */
export async function assertStudentRequestAssignable(
  tx: TransactionDb,
  tuteeId: string,
  subjectCheck?: AssignableSubjectCheck,
  options?: { prelocked?: boolean },
) {
  const requestedNames = new Set(
    [
      ...(subjectCheck?.subject ? [subjectCheck.subject] : []),
      ...(subjectCheck?.subjects ?? []),
    ].filter((value): value is string => typeof value === "string" && value.length > 0),
  );
  const requestedIds = new Set(
    [
      ...(subjectCheck?.subjectId ? [subjectCheck.subjectId] : []),
      ...(subjectCheck?.subjectIds ?? []),
    ].filter((value): value is string => typeof value === "string" && value.length > 0),
  );
  const hasSubjectCheck = requestedNames.size > 0 || requestedIds.size > 0;
  await requireParticipantSourceParticipation(tx, "TUTEE", tuteeId);
  if ((await executionParticipantId(tx, "TUTEE", tuteeId)) !== tuteeId) {
    throw new TRPCError({
      code: "CONFLICT",
      message:
        "This tutee profile was consolidated into another active profile. Review the current roster before assigning or reactivating it.",
    });
  }
  // A malformed later survey attachment cannot turn a closed legacy source into
  // a fresh intake. Ordinary resubmission owns a new profile and request ID.
  if (await tx.legacySignupDecline.findUnique({ where: { tuteeId } }))
    throw new TRPCError({ code: "PRECONDITION_FAILED", message: "This signup was declined. A new request is required." });
  const row = await tx.studentSurvey.findUnique({ where: { tuteeId } });
  if (!row) {
    // Share the legacy review lock, including the first flag when no metadata row exists.
    if (!options?.prelocked) await lockLegacySignupReview(tx, tuteeId);
    if (await tx.legacySignupDecline.findUnique({ where: { tuteeId } }))
      throw new TRPCError({ code: "PRECONDITION_FAILED", message: "This signup was declined. A new request is required." });
    const invalidity = await tx.tuteeRequestInvalidity.findUnique({
      where: { tuteeId },
    });
    if (invalidity) assertRequestProcessable(invalidity);
    // Manual withdrawals are terminal for their quarter just like survey withdrawals.
    const term = await tx.term.findFirst({
      where: { active: true },
      orderBy: { createdAt: "desc" },
    });
    // Aggregate withdrawal can close this manual sibling without fabricating an
    // APPROVED review for it. Only explicit current/retained account ownership
    // projects the durable period restriction; contact and Person matches do not.
    const [direct, retained] = await Promise.all([
      tx.user.findMany({ where: { studentId: tuteeId }, select: { id: true } }),
      tx.studentProfileOwnership.findUnique({ where: { tuteeId } }),
    ]);
    const ownerIds = [...new Set([...direct.map((user) => user.id), ...(retained ? [retained.userId] : [])])];
    if (ownerIds.length > 1)
      throw new TRPCError({ code: "CONFLICT", message: "Current and retained enrollment ownership conflict. Review ownership before assignment." });
    const accountBlocked = term && ownerIds[0]
      ? await tx.studentQuarterBlock.count({ where: { intakeTermId: term.id, AND: [await quarterBlockAccountWhere(tx, ownerIds[0])] } })
      : 0;
    if (
      term &&
      (accountBlocked || await tx.studentRequestReview.findFirst({
        where: {
          legacyTuteeId: tuteeId,
          legacyIntakeTermId: term.id,
          kind: "STUDENT_ABORT",
          state: "APPROVED",
        },
      }))
    )
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message:
          "This tutee withdrew from the current quarter and cannot be reassigned.",
      });
    // A canonical consolidated tutee profile may execute assignments for an OPEN
    // source survey; enforce active dropped-subject locks on those source surveys too.
    if (hasSubjectCheck) {
      await assertConsolidatedSurveysNotDropped(
        tx,
        tuteeId,
        requestedNames,
        requestedIds,
        {
          intakeTermId: term?.id ?? null,
          explicitSurveyId: subjectCheck?.surveyId,
        },
      );
    }
    return;
  }
  if (!options?.prelocked) await lockStudentRequestReview(tx, row);
  const current = await tx.studentSurvey.findUniqueOrThrow({
    where: { id: row.id },
  });
  assertRequestProcessable(current);
  if (
    current.state !== "OPEN" ||
    (!current.confirmedAt &&
      current.verificationDueAt &&
      current.verificationDueAt <= new Date())
  )
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message:
        "This request is closed or its verification deadline has passed. A new submission is required.",
    });
  if (hasSubjectCheck) {
    await assertSubjectsNotDroppedOnSurvey(
      tx,
      current,
      requestedNames,
      requestedIds,
    );
    await assertConsolidatedSurveysNotDropped(
      tx,
      tuteeId,
      requestedNames,
      requestedIds,
      {
        intakeTermId: current.intakeTermId,
        explicitSurveyId: subjectCheck?.surveyId,
        excludeSurveyId: current.id,
      },
    );
  }
}

export async function stampStudentAssignment(
  tx: TransactionDb,
  tuteeId: string,
) {
  const now = new Date();
  const timing = await getProgramTimingSettings(tx);
  const windowMs = signupVerificationWindowMs(
    timing.signupVerificationWindowDays,
  );
  await tx.studentSurvey.updateMany({
    where: { tuteeId, state: "OPEN", firstAssignedAt: null },
    data: {
      firstAssignedAt: now,
      verificationDueAt: new Date(+now + windowMs),
    },
  });
}
