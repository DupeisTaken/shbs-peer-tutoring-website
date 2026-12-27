import { TRPCError } from "@trpc/server";
import {
  classifyTuteeExcuseSubmission,
  filterPlanSubjectsForTutees,
  formatExcuseAutoRedCardReason,
  isActiveTuteeExcuse,
  isEffectiveTuteeExcuse,
  parseExcuseAutoRedCardReason,
  planExcuseAutoRedCard,
  type AutoExcuseCardSnapshot,
  type PlanAssignmentSubjectSource,
  type PlanContinuationMemberSource,
} from "~/lib/tutee-excuse";
import type {
  SessionTutorStatus,
  TuteeAttendanceStatus,
} from "~/lib/service-hours";
export {
  filterPlanSubjectsForTutees,
  type PlanAssignmentSubjectSource,
  type PlanContinuationMemberSource,
};
import {
  REDS_FOR_REMOVAL,
  standingFromCounts,
  type DisciplineStanding,
} from "~/lib/discipline";
import { notificationInAppEvent } from "~/lib/notification-details";
import { notificationInstant } from "~/lib/notification-facts";
import type { PolicySlug } from "~/lib/policy-evidence";
import {
  notifyTutors,
  notifyUsers,
} from "~/server/notifications/core";
import {
  findAccountPolicy,
  lockPolicy,
  requirePolicy,
} from "~/server/policy-acceptance";
import { getFeatures } from "~/server/program/features";
import { getProgramTimeZone } from "~/server/program/time-zone-reader";
import { getProgramTimingSettings } from "~/server/program/timing-settings-reader";
import { requireSchoolParticipation } from "~/server/school-departure-guards";
import {
  participantSourceRestrictions,
  requireParticipantSourceParticipation,
} from "~/server/participant-source-restrictions";
import { ownedStudentIds } from "~/server/student-ownership";
import {
  executionParticipantId,
  executionPlanTutorId,
  executionSourceIds,
  executionSourceIdsBatch,
} from "~/server/participant-execution";
import { resolveAndLockTuteeProfiles } from "~/server/corrections/tutee-lock-plan";
import { syncPunishmentRemoval } from "~/server/discipline/removal";
import { lockUsernameNamespace } from "~/server/auth/username-namespace";
import { lockCorrectionAssignments } from "~/server/corrections/lock-state";
import {
  lockLegacySignupReview,
  lockStudentRequestReview,
} from "~/server/request-review";
import {
  inTransaction,
  lockEntity,
  type DomainDb,
  type TransactionDb,
} from "~/server/transactions";
import { notificationTuteeRecipients } from "./notification-recipients";
import {
  readSessionRefreshSchedules,
  sessionRefreshSuppressed,
  type SessionRefreshSchedule,
} from "./refresh-boundary";
import {
  countTuteeEffectiveExcusedAbsences as countTuteeEffectiveExcusedAbsencesBase,
  reconcileCohortExcusesOnLifecycleChange as reconcileCohortExcusesOnLifecycleChangeBase,
  reconcileExcuseAutoRedCardOnRevocation as reconcileExcuseAutoRedCardOnRevocationBase,
} from "./tutee-excuse-reconciliation";
import {
  filterCurrentSessionPlanIds,
  isSessionPlanSourceCurrent,
} from "./source-currency";

type Actor = { id: string; tutorId?: string | null };

const STALE_SESSION_CONFLICT_MESSAGE =
  "The session changed. Reload before continuing.";
const EXCUSE_NOT_FOUND_MESSAGE = "Excuse request not found.";
const SCHEDULED_SESSION_NOT_FOUND_MESSAGE = "Scheduled session not found.";

function staleSessionConflict(): never {
  throw new TRPCError({
    code: "CONFLICT",
    message: STALE_SESSION_CONFLICT_MESSAGE,
  });
}

function excuseNotFound(): never {
  throw new TRPCError({
    code: "NOT_FOUND",
    message: EXCUSE_NOT_FOUND_MESSAGE,
  });
}

function scheduledSessionNotFound(): never {
  throw new TRPCError({
    code: "NOT_FOUND",
    message: SCHEDULED_SESSION_NOT_FOUND_MESSAGE,
  });
}

async function resolveParticipantExecutionTuteeId(
  tx: TransactionDb,
  participant: { id: string; tuteeId: string },
): Promise<string> {
  const pinned = await tx.sessionParticipantExecution.findUnique({
    where: { participantId: participant.id },
    select: { tuteeId: true },
  });
  return executionParticipantId(tx, "TUTEE", pinned?.tuteeId ?? participant.tuteeId);
}

async function assertLiveActorAccount(tx: TransactionDb, actorId: string) {
  const account = await tx.user.findUnique({ where: { id: actorId } });
  if (
    !account ||
    account.role === "VIEWER" ||
    account.suspendedAt ||
    account.mergedIntoId ||
    account.recoveryVoidedAt
  ) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "This account cannot update session absences.",
    });
  }
  await requireSchoolParticipation(tx, actorId);
  return account;
}

/**
 * Discover active-term pairing co-tutees for a set of tutee IDs so every `student-survey:*`
 * and `tutee:*` lock is acquired in ascending order before `syncPunishmentRemoval` /
 * `tuteeCheckpointAdapter.lock` inspects shared active pairings.
 */
async function activePairingCoTuteeIds(
  tx: TransactionDb,
  tuteeIds: readonly string[],
): Promise<string[]> {
  if (tuteeIds.length === 0 || typeof tx.pairingTutee?.findMany !== "function") {
    return [];
  }
  const ownMemberships = await tx.pairingTutee.findMany({
    where: {
      tuteeId: { in: [...new Set(tuteeIds)] },
      pairing: { term: { active: true } },
    },
    select: { pairingId: true },
  });
  const pairingIds = [...new Set(ownMemberships.map((m) => m.pairingId))];
  if (pairingIds.length === 0) return [];
  const coMembers = await tx.pairingTutee.findMany({
    where: { pairingId: { in: pairingIds } },
    select: { tuteeId: true },
  });
  return [...new Set(coMembers.map((m) => m.tuteeId))].sort();
}

/**
 * Canonical lock order for excuse mutations that may auto-issue or auto-invalidate
 * disciplinary cards and trigger `syncPunishmentRemoval(..., { prelockedProfiles: true })`:
 * program:period -> username-namespace -> resolve candidates (including pinned executions) ->
 * account-profile:* -> User FOR UPDATE/SHARE -> policy -> course-catalogue ->
 * planned-room-schedule -> session-planning -> two-phase sorted student-survey:* ->
 * sorted tutee:* / Tutee FOR UPDATE (incl. active-pairing co-tutees).
 */
async function lockExcuseMutationEntry(
  tx: TransactionDb,
  actorId: string,
  resolveCandidateTuteeIds: () => Promise<readonly string[]>,
  policySlug: PolicySlug,
) {
  await lockEntity(tx, "program:period");
  await lockUsernameNamespace(tx);
  const candidateTuteeIds = await resolveCandidateTuteeIds();
  const profilePlan = await resolveAndLockTuteeProfiles(
    tx,
    actorId,
    candidateTuteeIds,
  );
  await lockPolicy(tx, policySlug);
  await lockCorrectionAssignments(tx);
  const coTuteeIds = await activePairingCoTuteeIds(tx, profilePlan.tuteeIds);
  const scopeTuteeIds = [
    ...new Set([...profilePlan.tuteeIds, ...coTuteeIds]),
  ].sort();

  // Phase 1: lock all student-survey:* rows in strictly ascending (email, id, tuteeId) order
  // so multi-tutee scopes never interleave survey and tutee locks or invert email order.
  const surveys: Array<{ tuteeId: string; id: string; email: string }> = [];
  if (typeof tx.studentSurvey?.findUnique === "function") {
    const seenSurveyIds = new Set<string>();
    for (const tuteeId of scopeTuteeIds) {
      const survey = await tx.studentSurvey.findUnique({
        where: { tuteeId },
        select: { id: true, email: true },
      });
      if (survey && !seenSurveyIds.has(survey.id)) {
        seenSurveyIds.add(survey.id);
        surveys.push({ tuteeId, id: survey.id, email: survey.email });
      }
    }
  }
  surveys.sort((left, right) => {
    if (left.email !== right.email) return left.email < right.email ? -1 : 1;
    if (left.id !== right.id) return left.id < right.id ? -1 : 1;
    return left.tuteeId < right.tuteeId
      ? -1
      : left.tuteeId > right.tuteeId
        ? 1
        : 0;
  });
  for (const survey of surveys) {
    await lockStudentRequestReview(tx, survey);
  }

  // Phase 2: lock all tutee:* advisory locks + Tutee FOR UPDATE in ascending tuteeId order.
  for (const tuteeId of scopeTuteeIds) {
    await lockLegacySignupReview(tx, tuteeId);
  }
  return profilePlan;
}

async function assertEligibleTuteeActor(
  tx: TransactionDb,
  actorId: string,
  nonTuteeMessage: string,
) {
  const account = await assertLiveActorAccount(tx, actorId);
  if (!account.tuteeMember) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: nonTuteeMessage,
    });
  }
  await requirePolicy(tx, actorId, "tutee-policy");
  return account;
}

async function findOwnedScheduledParticipant<
  TParticipant extends { id: string; tuteeId: string; status: string },
>(
  tx: TransactionDb,
  actorId: string,
  participants: readonly TParticipant[],
): Promise<{ participant: TParticipant; execTuteeId: string } | null> {
  const owned = new Set(await ownedStudentIds(tx, actorId));
  for (const participant of participants) {
    if (participant.status !== "SCHEDULED") continue;
    const resolvedId = await resolveParticipantExecutionTuteeId(
      tx,
      participant,
    );
    if (owned.has(participant.tuteeId) || owned.has(resolvedId)) {
      return { participant, execTuteeId: resolvedId };
    }
  }
  return null;
}

/** Collect owned tutee IDs plus any scheduled/pinned participant IDs on `cohortId`,
 * failing closed with uniform NOT_FOUND if the cohort does not exist or has no
 * live scheduled participant owned by `actorId`. */
async function resolveCohortTuteeCandidates(
  tx: TransactionDb,
  actorId: string,
  cohortId: string,
): Promise<string[]> {
  const owned = await ownedStudentIds(tx, actorId);
  const ownedSet = new Set<string>(owned);
  const candidates = new Set<string>(owned);
  const cohort = await tx.sessionPlanCohort.findUnique({
    where: { id: cohortId },
    select: {
      id: true,
      participants: {
        select: { id: true, tuteeId: true, status: true },
      },
    },
  });
  if (!cohort) scheduledSessionNotFound();
  let matched = false;
  for (const participant of cohort.participants) {
    if (participant.status !== "SCHEDULED") continue;
    const execId = await resolveParticipantExecutionTuteeId(tx, participant);
    if (ownedSet.has(participant.tuteeId) || ownedSet.has(execId)) {
      matched = true;
      candidates.add(participant.tuteeId);
      candidates.add(execId);
    }
  }
  if (!matched) scheduledSessionNotFound();
  return [...candidates].sort();
}

/**
 * Count all-time effective excused absences across the given consolidated/owned tutee IDs,
 * deduplicating merged multi-subject blocks and letting recorded PRESENT / UNEXCUSED_ABSENT /
 * TUTOR_ABSENT rows override any self-excuse on the same cohort.
 */
export async function countTuteeEffectiveExcusedAbsences(
  tx: TransactionDb,
  tuteeIds: readonly string[],
  options?: {
    excludeCohortId?: string;
    excludeBlockKey?: string;
    now?: Date;
    refreshSchedules?: ReadonlyMap<string, SessionRefreshSchedule>;
  },
): Promise<number> {
  return countTuteeEffectiveExcusedAbsencesBase(tx, tuteeIds, {
    ...options,
    filterCurrentPlanIds: filterCurrentSessionPlanIds,
  });
}

/**
 * Load all relevant auto-issued excuse red cards across `tuteeIds` (excluding
 * system-invalidated cards and unrelated unexcused-absence auto cards).
 * Includes both excuse-linked (`excuseId != null`) and retroactive attendance-correction
 * excuse-threshold cards (`excuseId == null` with canonical excuse-milestone reason).
 */
async function readAutoExcuseCardSnapshots(
  tx: TransactionDb,
  tuteeIds: readonly string[],
): Promise<AutoExcuseCardSnapshot[]> {
  const uniqueIds = [...new Set(tuteeIds)];
  if (
    uniqueIds.length === 0 ||
    typeof tx.disciplinaryCard?.findMany !== "function"
  ) {
    return [];
  }
  const [excuseLinkedRows, correctionRows] = await Promise.all([
    tx.disciplinaryCard.findMany({
      where: {
        tuteeId: { in: uniqueIds },
        source: "AUTO",
        color: "RED",
        excuseId: { not: null },
        OR: [
          { reviewStatus: { not: "INVALID" } },
          { reviewedById: { not: null } },
        ],
      },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      select: {
        id: true,
        excuseId: true,
        sessionId: true,
        reviewStatus: true,
        reviewedById: true,
        reason: true,
        createdAt: true,
      },
    }),
    tx.disciplinaryCard.findMany({
      where: {
        tuteeId: { in: uniqueIds },
        source: "AUTO",
        color: "RED",
        excuseId: null,
        reason: { startsWith: "Reached " },
        OR: [
          { reviewStatus: { not: "INVALID" } },
          { reviewedById: { not: null } },
        ],
      },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      select: {
        id: true,
        excuseId: true,
        sessionId: true,
        reviewStatus: true,
        reviewedById: true,
        reason: true,
        createdAt: true,
      },
    }),
  ]);
  const byId = new Map<string, AutoExcuseCardSnapshot>();
  for (const row of excuseLinkedRows) {
    if (typeof row.excuseId !== "string") continue;
    byId.set(row.id, {
      id: row.id,
      excuseId: row.excuseId,
      reviewStatus: row.reviewStatus,
      reviewedById: row.reviewedById,
      reason: row.reason,
      createdAt: row.createdAt,
    });
  }
  for (const row of correctionRows) {
    if (
      row.excuseId != null ||
      parseExcuseAutoRedCardReason(row.reason) === null ||
      byId.has(row.id)
    ) {
      continue;
    }
    byId.set(row.id, {
      id: row.id,
      excuseId: row.sessionId ? `session:${row.sessionId}` : "",
      reviewStatus: row.reviewStatus,
      reviewedById: row.reviewedById,
      reason: row.reason,
      createdAt: row.createdAt,
    });
  }
  return [...byId.values()].sort(
    (a, b) =>
      b.createdAt.getTime() - a.createdAt.getTime() ||
      b.id.localeCompare(a.id),
  );
}

/**
 * Evaluate whether a newly effective excused absence crossed a configured multiple
 * of excused absences (default 3) and, if so, auto-issue 1 VALID RED DisciplinaryCard
 * linked to `excuseId` (or `sessionId` for retroactive admin corrections without an
 * excuse row), notify the tutee, and optionally run `syncPunishmentRemoval`.
 */
export async function maybeAwardExcuseRedCard(
  tx: TransactionDb,
  params: {
    excuseId?: string | null;
    cohortId?: string | null;
    sessionId?: string | null;
    excludeBlockKey?: string;
    tuteeId: string;
    subjectLabel: string;
    now: Date;
    /** Set true when caller runs `syncPunishmentRemoval` later in the same transaction. */
    deferRemovalSync?: boolean;
    refreshSchedules?: ReadonlyMap<string, SessionRefreshSchedule>;
  },
): Promise<{
  redCardAwarded: boolean;
  removedByDiscipline: boolean;
  totalExcusedCount: number;
  canonicalTuteeId: string;
}> {
  const [features, timing] = await Promise.all([
    getFeatures(tx),
    getProgramTimingSettings(tx),
  ]);
  const threshold = timing.tuteeExcusedAbsencesPerRedCard;
  const canonicalTuteeId = await executionParticipantId(
    tx,
    "TUTEE",
    params.tuteeId,
  );
  const tuteeIds = await executionSourceIds(tx, "TUTEE", canonicalTuteeId);

  const [previousExcusedCount, existingAutoExcuseCards] = await Promise.all([
    countTuteeEffectiveExcusedAbsences(tx, tuteeIds, {
      excludeCohortId: params.cohortId ?? undefined,
      excludeBlockKey: params.cohortId ? undefined : params.excludeBlockKey,
      now: params.now,
      refreshSchedules: params.refreshSchedules,
    }),
    readAutoExcuseCardSnapshots(tx, tuteeIds),
  ]);

  const plan = planExcuseAutoRedCard({
    previousExcusedCount,
    threshold,
    disciplineEnabled: features.DISCIPLINE,
    alreadyEffective: false,
    existingAutoExcuseCards,
  });

  if (!plan.shouldAwardRedCard) {
    return {
      redCardAwarded: false,
      removedByDiscipline: false,
      totalExcusedCount: plan.nextExcusedCount,
      canonicalTuteeId,
    };
  }

  await tx.disciplinaryCard.create({
    data: {
      tuteeId: canonicalTuteeId,
      color: "RED",
      source: "AUTO",
      reviewStatus: "VALID",
      reason: formatExcuseAutoRedCardReason(plan.nextExcusedCount, threshold),
      excuseId: params.excuseId ?? null,
      sessionId: params.excuseId ? null : (params.sessionId ?? null),
      issuedByTutorId: null,
    },
  });

  const recipients = await notificationTuteeRecipients(tx, [
    ...new Set([params.tuteeId, canonicalTuteeId]),
  ]);
  const recipientUserIds = [...new Set(recipients.map((r) => r.user.id))];
  if (recipientUserIds.length > 0) {
    await notifyUsers(
      recipientUserIds,
      {
        ...notificationInAppEvent("tutee_excuse_red_card", undefined, {
          en: `A red card was automatically issued because you reached ${plan.nextExcusedCount} excused absences (1 red card per ${threshold} excused absences; ${params.subjectLabel}). You may appeal this card in your Tutee portal.`,
          zh: `由于你已累计请假缺席 ${plan.nextExcusedCount} 次（每 ${threshold} 次请假自动记 1 张红牌；${params.subjectLabel}），系统已自动发放 1 张红牌。如有特殊情况，可在学习伙伴页面提出申诉。`,
        }),
        title: "Automatic red card issued",
        body: `You received an automatic red card after reaching ${plan.nextExcusedCount} excused absences.`,
        link: "/student?view=support",
      },
      tx,
    );
  }

  let removedByDiscipline = false;
  if (!params.deferRemovalSync) {
    const synced = await syncPunishmentRemoval(tx, canonicalTuteeId, {
      prelockedProfiles: true,
    });
    removedByDiscipline = synced.removed;
  }

  return {
    redCardAwarded: true,
    removedByDiscipline,
    totalExcusedCount: plan.nextExcusedCount,
    canonicalTuteeId,
  };
}

/**
 * Reconcile any cohort excuse transitions and auto-excuse red-card side effects
 * that were deferred during an overlapping attendance submission hold when the
 * hold is later released via `decideSessionFlag(..., "DISMISS")` or
 * `correctAttendance`. Idempotent for non-overlap holds whose excuses were
 * already settled inline during `submitAttendance`.
 */
export async function reconcileDeferredCohortExcusesOnHoldRelease(
  tx: TransactionDb,
  params: {
    cohortId: string;
    tutorStatus: SessionTutorStatus;
    tutees: readonly {
      tuteeId: string;
      status: TuteeAttendanceStatus;
    }[];
    reviewerUserId: string;
    now: Date;
    disciplineEnabled: boolean;
    skipRemovalReviewNotice?: boolean;
    notifiedRemovalReviewTuteeIds?: Set<string>;
  },
): Promise<{
  excuseAutoRedSyncTuteeIds: string[];
  settledPendingTuteeIds: Set<string>;
}> {
  const excuseAutoRedSyncTuteeIds: string[] = [];
  const settledPendingTuteeIds = new Set<string>();
  if (typeof tx.sessionTuteeExcuse?.findMany !== "function") {
    return { excuseAutoRedSyncTuteeIds, settledPendingTuteeIds };
  }

  const [cohortExcuses, cohortParticipants] = await Promise.all([
    tx.sessionTuteeExcuse.findMany({
      where: { cohortId: params.cohortId },
      include: {
        cohort: {
          select: {
            planId: true,
            startsAt: true,
            plan: {
              select: {
                termId: true,
                assignments: {
                  orderBy: [
                    { primary: "desc" },
                    { subject: "asc" },
                    { pairingId: "asc" },
                  ],
                  select: {
                    pairingId: true,
                    primary: true,
                    subject: true,
                    tuteeIds: true,
                  },
                },
                continuationMembers: {
                  select: {
                    pairingId: true,
                    tuteeId: true,
                    releasedAt: true,
                  },
                },
              },
            },
          },
        },
      },
    }),
    typeof tx.sessionPlanParticipant?.findMany === "function"
      ? tx.sessionPlanParticipant.findMany({
          where: { cohortId: params.cohortId },
          select: { id: true, tuteeId: true },
        })
      : Promise.resolve([]),
  ]);
  if (cohortExcuses.length === 0) {
    return { excuseAutoRedSyncTuteeIds, settledPendingTuteeIds };
  }

  const pinnedExecutions =
    cohortParticipants.length > 0 &&
    typeof tx.sessionParticipantExecution?.findMany === "function"
      ? await tx.sessionParticipantExecution.findMany({
          where: {
            participantId: { in: cohortParticipants.map((p) => p.id) },
          },
          select: { participantId: true, tuteeId: true },
        })
      : [];
  const pinnedByParticipant = new Map(
    pinnedExecutions.map((p) => [p.participantId, p.tuteeId]),
  );
  const pinnedTuteeBySource = new Map<string, string>();
  const execTuteeBySource = new Map<string, string>();
  for (const participant of cohortParticipants) {
    const pinnedId = pinnedByParticipant.get(participant.id);
    if (pinnedId) {
      pinnedTuteeBySource.set(participant.tuteeId, pinnedId);
    }
    const pinnedOrRaw = pinnedId ?? participant.tuteeId;
    const execId = await executionParticipantId(tx, "TUTEE", pinnedOrRaw);
    execTuteeBySource.set(participant.tuteeId, execId);
  }

  if (params.tutorStatus === "TUTOR_ABSENT") {
    const pendingExcuses = cohortExcuses.filter(
      (excuse) => excuse.status === "PENDING_TUTOR",
    );
    if (pendingExcuses.length > 0) {
      await tx.sessionTuteeExcuse.updateMany({
        where: {
          cohortId: params.cohortId,
          status: "PENDING_TUTOR",
        },
        data: {
          status: "CANCELLED",
          cancelledAt: params.now,
          version: { increment: 1 },
        },
      });
      for (const excuse of pendingExcuses) {
        settledPendingTuteeIds.add(excuse.tuteeId);
        const pinnedId = pinnedTuteeBySource.get(excuse.tuteeId);
        if (pinnedId) settledPendingTuteeIds.add(pinnedId);
        const execId =
          execTuteeBySource.get(excuse.tuteeId) ??
          (await executionParticipantId(tx, "TUTEE", excuse.tuteeId));
        settledPendingTuteeIds.add(execId);
      }
    }
    const effectiveExcuses = cohortExcuses.filter((excuse) =>
      isEffectiveTuteeExcuse(excuse.status),
    );
    for (const excuse of effectiveExcuses) {
      const execId =
        execTuteeBySource.get(excuse.tuteeId) ??
        (await executionParticipantId(tx, "TUTEE", excuse.tuteeId));
      await reconcileExcuseAutoRedCardOnRevocation(tx, {
        tuteeId: execId,
        revokedExcuseId: excuse.id,
        reason: "Tutor absent; session did not take place.",
        now: params.now,
        excludeCohortId: params.cohortId,
        skipRemovalReviewNotice: params.skipRemovalReviewNotice,
        notifiedRemovalReviewTuteeIds: params.notifiedRemovalReviewTuteeIds,
      });
    }
    return { excuseAutoRedSyncTuteeIds, settledPendingTuteeIds };
  }

  const excuseByTuteeId = new Map<string, (typeof cohortExcuses)[number]>();
  for (const excuse of cohortExcuses) {
    excuseByTuteeId.set(excuse.tuteeId, excuse);
    const pinnedId = pinnedTuteeBySource.get(excuse.tuteeId);
    if (pinnedId) {
      excuseByTuteeId.set(pinnedId, excuse);
    }
    const execId =
      execTuteeBySource.get(excuse.tuteeId) ??
      (await executionParticipantId(tx, "TUTEE", excuse.tuteeId));
    excuseByTuteeId.set(execId, excuse);
  }

  const statusByTutee = new Map<string, TuteeAttendanceStatus>();
  for (const row of params.tutees) {
    statusByTutee.set(row.tuteeId, row.status);
  }
  const sortedTuteeIds = [...statusByTutee.keys()].sort();
  const processedExcuseIds = new Set<string>();
  let tz: string | null = null;

  for (const tuteeId of sortedTuteeIds) {
    const status = statusByTutee.get(tuteeId)!;
    const excuse =
      excuseByTuteeId.get(tuteeId) ??
      excuseByTuteeId.get(await executionParticipantId(tx, "TUTEE", tuteeId));
    if (!excuse || processedExcuseIds.has(excuse.id)) continue;
    processedExcuseIds.add(excuse.id);

    const execTuteeId =
      execTuteeBySource.get(excuse.tuteeId) ??
      (await executionParticipantId(tx, "TUTEE", excuse.tuteeId));

    if (excuse.status === "PENDING_TUTOR") {
      settledPendingTuteeIds.add(tuteeId);
      settledPendingTuteeIds.add(excuse.tuteeId);
      settledPendingTuteeIds.add(execTuteeId);
      if (status === "PRESENT") {
        await tx.sessionTuteeExcuse.update({
          where: { id: excuse.id },
          data: {
            status: "CANCELLED",
            cancelledAt: params.now,
            version: { increment: 1 },
          },
        });
        continue;
      }
      const decision: "APPROVED" | "REJECTED" =
        status === "EXCUSED_ABSENT" ? "APPROVED" : "REJECTED";
      await tx.sessionTuteeExcuse.update({
        where: { id: excuse.id },
        data: {
          status: decision,
          reviewedAt: params.now,
          reviewedById: params.reviewerUserId,
          version: { increment: 1 },
        },
      });
      const pinnedTuteeId = pinnedTuteeBySource.get(excuse.tuteeId);
      const subjectTuteeIds = [
        ...new Set([
          excuse.tuteeId,
          execTuteeId,
          ...(pinnedTuteeId ? [pinnedTuteeId] : []),
          ...(await executionSourceIds(tx, "TUTEE", execTuteeId)),
        ]),
      ];
      const subjects =
        filterPlanSubjectsForTutees(
          excuse.cohort.plan.assignments,
          subjectTuteeIds,
          excuse.cohort.plan.continuationMembers,
          excuse.cohort.startsAt,
        ).join(" + ") || "Tutoring";
      tz ??= await getProgramTimeZone(tx);
      const whenEn = notificationInstant(excuse.cohort.startsAt, tz, "en");
      const whenZh = notificationInstant(excuse.cohort.startsAt, tz, "zh");
      const recipients = await notificationTuteeRecipients(tx, [
        ...new Set([excuse.tuteeId, execTuteeId]),
      ]);
      const recipientUserIds = [
        ...new Set(recipients.map((recipient) => recipient.user.id)),
      ];
      if (recipientUserIds.length > 0) {
        const event =
          decision === "APPROVED"
            ? "tutee_excuse_approved"
            : "tutee_excuse_rejected";
        await notifyUsers(
          recipientUserIds,
          {
            ...notificationInAppEvent(event, undefined, {
              en:
                decision === "APPROVED"
                  ? `Your late absence excuse for ${subjects} on ${whenEn} was approved.`
                  : `Your late absence excuse for ${subjects} on ${whenEn} was declined by your tutor.`,
              zh:
                decision === "APPROVED"
                  ? `你提交的 ${whenZh} ${subjects} 辅导逾期请假已获辅导伙伴批准。`
                  : `你提交的 ${whenZh} ${subjects} 辅导逾期请假未被辅导伙伴批准。`,
            }),
            title:
              decision === "APPROVED"
                ? "Absence excuse approved"
                : "Absence excuse declined",
            body:
              decision === "APPROVED"
                ? `Your late excuse for ${subjects} was approved.`
                : `Your late excuse for ${subjects} was declined.`,
            link: `/student?view=schedule#session-${params.cohortId}`,
          },
          tx,
        );
      }
      if (decision === "APPROVED" && params.disciplineEnabled) {
        const cardOutcome = await maybeAwardExcuseRedCard(tx, {
          excuseId: excuse.id,
          cohortId: params.cohortId,
          tuteeId: execTuteeId,
          subjectLabel: subjects,
          now: params.now,
          deferRemovalSync: true,
        });
        if (cardOutcome.redCardAwarded) {
          excuseAutoRedSyncTuteeIds.push(cardOutcome.canonicalTuteeId);
        }
      }
    } else if (isEffectiveTuteeExcuse(excuse.status) && status === "PRESENT") {
      await reconcileExcuseAutoRedCardOnRevocation(tx, {
        tuteeId: execTuteeId,
        revokedExcuseId: excuse.id,
        reason: "Tutee attended session.",
        now: params.now,
        excludeCohortId: params.cohortId,
        skipRemovalReviewNotice: params.skipRemovalReviewNotice,
        notifiedRemovalReviewTuteeIds: params.notifiedRemovalReviewTuteeIds,
      });
    }
  }

  return { excuseAutoRedSyncTuteeIds, settledPendingTuteeIds };
}

/**
 * System-invalidate excess `VALID` auto-issued excuse red cards when an effective excuse
 * is cancelled before the session starts or overridden by `PRESENT` / `TUTOR_ABSENT`.
 * Only system-invalidates unreviewed cards (`reviewedById: null` and no `REJECTED`
 * `StudentAppeal`) so staff/appeal decisions remain distinct (#1392, #1426).
 */
export async function reconcileExcuseAutoRedCardOnRevocation(
  tx: TransactionDb,
  params: {
    tuteeId: string;
    revokedExcuseId?: string | null;
    reason: string;
    now: Date;
    excludeCohortId?: string;
    excludeBlockKey?: string;
    refreshSchedules?: ReadonlyMap<string, SessionRefreshSchedule>;
    /** Set true when an Admin/Head caller immediately runs `syncPunishmentRemoval`. */
    skipRemovalReviewNotice?: boolean;
    /** Optional per-transition set to emit at most one removal review notice per canonical tutee. */
    notifiedRemovalReviewTuteeIds?: Set<string>;
  },
): Promise<number> {
  return reconcileExcuseAutoRedCardOnRevocationBase(tx, {
    ...params,
    filterCurrentPlanIds: filterCurrentSessionPlanIds,
  });
}

/**
 * Cancel/reset `SessionTuteeExcuse` rows on a cohort affected by a session-planning
 * lifecycle transition (in-place reschedule, split/shared reschedule, cancellation,
 * pause, closure, refresh suppression, participant release, or pairing invalidation),
 * and reconcile any auto-issued excuse red cards for affected effective excuses.
 *
 * Never hard-deletes excuse rows so `DisciplinaryCard.excuseId` FK links remain
 * intact when an anti-bypass card stays `VALID` across other remaining excuses.
 */
export async function reconcileCohortExcusesOnLifecycleChange(
  tx: TransactionDb,
  params: {
    cohortId: string;
    tuteeIds?: readonly string[];
    includeRejected?: boolean;
    preserveExcuseCardsForTuteeIds?: readonly string[];
    reason: string;
    now: Date;
    notifiedRemovalReviewTuteeIds?: Set<string>;
  },
): Promise<{ cancelledCount: number; invalidatedCardCount: number }> {
  return reconcileCohortExcusesOnLifecycleChangeBase(tx, {
    ...params,
    filterCurrentPlanIds: filterCurrentSessionPlanIds,
  });
}

export type TuteeExcuseSummary = {
  pastExcusedCount: number;
  excusedAbsencesPerRedCard: number;
  disciplineEnabled: boolean;
  alreadyEffectiveOnCohort: boolean;
  willAwardRedCard: boolean;
  willTriggerRemoval: boolean;
  excusesUntilNextRedCard: number | null;
  standing: DisciplineStanding;
  recentCards: {
    id: string;
    color: "YELLOW" | "RED";
    source: "TUTOR" | "AUTO";
    reviewStatus: "PENDING" | "VALID" | "INVALID";
    reason: string | null;
    createdAt: Date;
  }[];
};

/**
 * Read the signed-in tutee's total past excused absence count, disciplinary standing,
 * recent punishment record, and whether excusing `cohortId` will cross the automatic
 * red-card threshold.
 */
export async function readTuteeExcuseSummary(
  db: DomainDb,
  actor: Actor,
  input?: { cohortId?: string },
  now = new Date(),
): Promise<TuteeExcuseSummary> {
  return inTransaction(
    db,
    async (tx) => {
      const account = await assertLiveActorAccount(tx, actor.id);
      if (!account.tuteeMember) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "Only active tutees can view absence excuse standing.",
        });
      }
      if (
        account.tutorId &&
        !(await findAccountPolicy(tx, actor.id, "tutee-policy"))
      ) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: "Accept the tutee policy before participating.",
        });
      }
      const owned = await ownedStudentIds(tx, actor.id);
      const ownedSet = new Set(owned);

      let scopedTuteeIds: string[] = [];
      let alreadyEffectiveOnCohort = false;

      if (input?.cohortId) {
        const cohort = await tx.sessionPlanCohort.findUnique({
          where: { id: input.cohortId },
          include: {
            participants: { select: { id: true, tuteeId: true, status: true } },
            tuteeExcuses: { select: { id: true, tuteeId: true, status: true } },
          },
        });
        if (cohort) {
          for (const participant of cohort.participants) {
            if (participant.status !== "SCHEDULED") continue;
            const resolvedId = await resolveParticipantExecutionTuteeId(
              tx,
              participant,
            );
            if (ownedSet.has(participant.tuteeId) || ownedSet.has(resolvedId)) {
              const existingExcuse = cohort.tuteeExcuses.find(
                (e) => e.tuteeId === participant.tuteeId,
              );
              alreadyEffectiveOnCohort = isEffectiveTuteeExcuse(
                existingExcuse?.status,
              );
              const canonicalId = await executionParticipantId(
                tx,
                "TUTEE",
                resolvedId,
              );
              scopedTuteeIds = await executionSourceIds(
                tx,
                "TUTEE",
                canonicalId,
              );
              break;
            }
          }
        }
      }

      if (scopedTuteeIds.length === 0 && owned.length > 0) {
        const sourceMap = await executionSourceIdsBatch(tx, "TUTEE", owned);
        scopedTuteeIds = [
          ...new Set([...owned, ...[...sourceMap.values()].flat()]),
        ];
      }

      const [
        features,
        timing,
        pastExcusedCount,
        cardGroups,
        recentCards,
        existingAutoExcuseCards,
      ] = await Promise.all([
        getFeatures(tx),
        getProgramTimingSettings(tx),
        countTuteeEffectiveExcusedAbsences(tx, scopedTuteeIds, {
          excludeCohortId: input?.cohortId,
          now,
        }),
        scopedTuteeIds.length
          ? tx.disciplinaryCard.groupBy({
              by: ["color", "reviewStatus"],
              where: {
                tuteeId: { in: scopedTuteeIds },
                reviewStatus: { in: ["VALID", "PENDING"] },
              },
              _count: { _all: true },
            })
          : Promise.resolve([]),
        scopedTuteeIds.length
          ? tx.disciplinaryCard.findMany({
              where: {
                tuteeId: { in: scopedTuteeIds },
                reviewStatus: { in: ["VALID", "PENDING"] },
              },
              orderBy: [{ createdAt: "desc" }, { id: "desc" }],
              take: 10,
              select: {
                id: true,
                color: true,
                source: true,
                reviewStatus: true,
                reason: true,
                createdAt: true,
              },
            })
          : Promise.resolve([]),
        readAutoExcuseCardSnapshots(tx, scopedTuteeIds),
      ]);

      const counts = {
        validYellow: 0,
        validRed: 0,
        pendingYellow: 0,
        pendingRed: 0,
      };
      for (const row of cardGroups) {
        if (row.reviewStatus === "VALID") {
          if (row.color === "YELLOW") counts.validYellow += row._count._all;
          else counts.validRed += row._count._all;
        } else if (row.reviewStatus === "PENDING") {
          if (row.color === "YELLOW") counts.pendingYellow += row._count._all;
          else counts.pendingRed += row._count._all;
        }
      }
      const standing = standingFromCounts(counts);

      const threshold = timing.tuteeExcusedAbsencesPerRedCard;
      const plan = planExcuseAutoRedCard({
        previousExcusedCount: pastExcusedCount,
        threshold,
        disciplineEnabled: features.DISCIPLINE,
        alreadyEffective: alreadyEffectiveOnCohort,
        existingAutoExcuseCards,
      });

      const willAwardRedCard = plan.shouldAwardRedCard;
      const excusesUntilNextRedCard = plan.excusesUntilNextRedCard;
      const willTriggerRemoval =
        willAwardRedCard && standing.effectiveReds + 1 >= REDS_FOR_REMOVAL;

      return {
        pastExcusedCount,
        excusedAbsencesPerRedCard: threshold,
        disciplineEnabled: features.DISCIPLINE,
        alreadyEffectiveOnCohort,
        willAwardRedCard,
        willTriggerRemoval,
        excusesUntilNextRedCard,
        standing,
        recentCards,
      };
    },
    { isolationLevel: "RepeatableRead" },
  );
}

/**
 * Tutee self-excuses an absence from a dated session cohort.
 * - On or before the configured advance cutoff (default: by 22:00 the day before the session): immediately EXCUSED.
 * - After the cutoff (while attendance is still unrecorded): PENDING_TUTOR for tutor review.
 * - Reaching a multiple of `tuteeExcusedAbsencesPerRedCard` (default 3) automatically awards
 *   a VALID RED DisciplinaryCard and runs `syncPunishmentRemoval`.
 */
export async function excuseTuteeSession(
  db: DomainDb,
  actor: Actor,
  input: {
    cohortId: string;
    reason: string;
    expectedCohortVersion: number;
    expectedExcuseVersion: number | null;
  },
  now = new Date(),
) {
  const reason = input.reason.trim();
  if (!reason || reason.length > 500) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Enter a brief reason for your absence.",
    });
  }

  return inTransaction(db, async (tx) => {
    // Pre-lock authorization gate (zero locks held): reject ineligible callers
    // before touching `input.cohortId`, and return uniform NOT_FOUND for both
    // nonexistent and foreign sessions so unauthorized tutees never acquire
    // advisory/profile/co-tutee locks or enumerate cohort IDs.
    await assertEligibleTuteeActor(
      tx,
      actor.id,
      "Only active tutees can excuse a scheduled session.",
    );
    await resolveCohortTuteeCandidates(tx, actor.id, input.cohortId);

    await lockExcuseMutationEntry(
      tx,
      actor.id,
      () => resolveCohortTuteeCandidates(tx, actor.id, input.cohortId),
      "tutee-policy",
    );
    await assertEligibleTuteeActor(
      tx,
      actor.id,
      "Only active tutees can excuse a scheduled session.",
    );

    const cohort = await tx.sessionPlanCohort.findUnique({
      where: { id: input.cohortId },
      include: {
        plan: {
          include: {
            term: { select: { active: true } },
            assignments: {
              orderBy: [
                { primary: "desc" },
                { subject: "asc" },
                { pairingId: "asc" },
              ],
            },
            continuationMembers: {
              select: { pairingId: true, tuteeId: true, releasedAt: true },
            },
            tutor: { include: { user: true } },
          },
        },
        participants: { include: { tutee: true } },
        sessions: { select: { id: true }, take: 1 },
        tuteeExcuses: true,
      },
    });
    if (!cohort) scheduledSessionNotFound();

    const matched = await findOwnedScheduledParticipant(
      tx,
      actor.id,
      cohort.participants,
    );
    if (!matched) scheduledSessionNotFound();
    const { participant: matchedParticipant, execTuteeId } = matched;
    const liveTutee =
      execTuteeId === matchedParticipant.tuteeId
        ? matchedParticipant.tutee
        : await tx.tutee.findUnique({ where: { id: execTuteeId } });
    if (liveTutee?.status !== "ACTIVE") {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "Only active tutees can excuse a scheduled session.",
      });
    }
    await requireParticipantSourceParticipation(tx, "TUTEE", execTuteeId);

    const existing = cohort.tuteeExcuses.find(
      (e) => e.tuteeId === matchedParticipant.tuteeId,
    );
    if (cohort.version !== input.expectedCohortVersion) {
      staleSessionConflict();
    }
    if (input.expectedExcuseVersion === null) {
      if (existing && existing.status !== "CANCELLED") {
        staleSessionConflict();
      }
    } else if (
      !existing ||
      existing.status === "CANCELLED" ||
      existing.version !== input.expectedExcuseVersion
    ) {
      staleSessionConflict();
    }

    const refreshSchedules = await readSessionRefreshSchedules(tx);
    const refreshSchedule = refreshSchedules.get(cohort.plan.termId);
    if (
      !cohort.plan.term.active ||
      cohort.status !== "SCHEDULED" ||
      cohort.refreshSuppressed ||
      cohort.sourceInvalidated ||
      sessionRefreshSuppressed(cohort, refreshSchedule, now) ||
      !(await isSessionPlanSourceCurrent(tx, cohort.planId, {
        readOnly: true,
      }))
    ) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "This session is no longer scheduled.",
      });
    }
    if (cohort.sessions.length > 0) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "Attendance has already been recorded for this session.",
      });
    }

    const timing = await getProgramTimingSettings(tx);
    const classification = classifyTuteeExcuseSubmission(
      cohort.startsAt,
      now,
      {
        cutoffDays: timing.tuteeSessionExcuseCutoffDays,
        cutoffTimeEnabled: timing.tuteeSessionExcuseCutoffTimeEnabled,
        cutoffMinutes: timing.tuteeSessionExcuseCutoffMinutes,
        timeZone: cohort.plan.timeZone,
        sessionDate: cohort.date,
      },
    );
    if (existing?.status === "REJECTED") {
      throw new TRPCError({
        code: "CONFLICT",
        message:
          "Your tutor already reviewed an excuse request for this session.",
      });
    }

    // Editing a reason on an already-active excuse (EXCUSED, APPROVED, or PENDING_TUTOR)
    // preserves its existing status so cutoff changes never silently reclassify an edit.
    const keepActiveStatus = Boolean(
      existing && isActiveTuteeExcuse(existing.status),
    );
    const keepEffective = Boolean(
      existing && isEffectiveTuteeExcuse(existing.status),
    );
    const nextStatus = keepActiveStatus
      ? existing!.status
      : classification.status;
    const nextIsLate = keepActiveStatus
      ? existing!.isLate
      : classification.isLate;
    const clearStaleReview = existing?.status === "CANCELLED";

    const saved = existing
      ? await tx.sessionTuteeExcuse.update({
          where: { id: existing.id },
          data: {
            submittedById: actor.id,
            status: nextStatus,
            isLate: nextIsLate,
            reason,
            submittedAt: now,
            cancelledAt: null,
            ...(clearStaleReview
              ? { reviewedAt: null, reviewedById: null, reviewNote: null }
              : {}),
            version: { increment: 1 },
          },
        })
      : await tx.sessionTuteeExcuse.create({
          data: {
            cohortId: cohort.id,
            tuteeId: matchedParticipant.tuteeId,
            submittedById: actor.id,
            status: nextStatus,
            isLate: nextIsLate,
            reason,
            submittedAt: now,
          },
        });

    // Bump cohort version so any tutor holding an open AttendanceForm snapshot
    // reloads the latest excuse state instead of silently overwriting it.
    await tx.sessionPlanCohort.update({
      where: { id: cohort.id },
      data: { version: { increment: 1 } },
    });

    const subjectTuteeIds = [
      ...new Set([
        matchedParticipant.tuteeId,
        ...(await executionSourceIds(tx, "TUTEE", execTuteeId)),
      ]),
    ];
    const subjects =
      filterPlanSubjectsForTutees(
        cohort.plan.assignments,
        subjectTuteeIds,
        cohort.plan.continuationMembers,
        cohort.startsAt,
      ).join(" + ") || "Tutoring";
    const timeZone = await getProgramTimeZone(tx);
    const whenEn = notificationInstant(cohort.startsAt, timeZone, "en");
    const whenZh = notificationInstant(cohort.startsAt, timeZone, "zh");
    const tuteeName = liveTutee.englishName;
    const liveTutorId = await executionPlanTutorId(
      tx,
      cohort.plan.id,
      cohort.plan.tutorId,
    );

    if (nextStatus === "PENDING_TUTOR") {
      await notifyTutors(
        [liveTutorId],
        {
          ...notificationInAppEvent("tutee_late_excuse_requested", undefined, {
            en: `${tuteeName} submitted a late absence excuse for ${subjects} on ${whenEn}. Review it to approve or mark unexcused in attendance.`,
            zh: `${tuteeName} 提交了 ${whenZh} ${subjects} 辅导的逾期请假申请。请审核批准，或在考勤中拒绝并记为无故缺席。`,
          }),
          title: "Late tutee excuse awaiting review",
          body: `${tuteeName} requested a late excuse for ${subjects}.`,
          link: `/schedule#session-${cohort.id}`,
        },
        tx,
      );
    } else {
      await notifyTutors(
        [liveTutorId],
        {
          ...notificationInAppEvent("tutee_session_excused", undefined, {
            en: `${tuteeName} excused their absence for ${subjects} on ${whenEn}.`,
            zh: `${tuteeName} 已请假缺席 ${whenZh} 的 ${subjects} 辅导。`,
          }),
          title: "Tutee excused absence",
          body: `${tuteeName} will miss ${subjects}.`,
          link: `/schedule#session-${cohort.id}`,
        },
        tx,
      );
    }

    let redCardAwarded = false;
    let removedByDiscipline = false;
    if (!keepEffective && isEffectiveTuteeExcuse(nextStatus)) {
      const cardOutcome = await maybeAwardExcuseRedCard(tx, {
        excuseId: saved.id,
        cohortId: cohort.id,
        tuteeId: execTuteeId,
        subjectLabel: subjects,
        now,
        refreshSchedules,
      });
      redCardAwarded = cardOutcome.redCardAwarded;
      removedByDiscipline = cardOutcome.removedByDiscipline;
    }

    return {
      id: saved.id,
      version: saved.version,
      status: saved.status,
      isLate: saved.isLate,
      reason: saved.reason,
      submittedAt: saved.submittedAt,
      redCardAwarded,
      removedByDiscipline,
    };
  });
}

/**
 * Tutee withdraws an active self-excuse before the session starts and before
 * attendance is recorded. If the cancelled excuse had triggered an automatic
 * red card (or pushes effective excuses below the threshold), system-invalidates it.
 */
export async function cancelTuteeSessionExcuse(
  db: DomainDb,
  actor: Actor,
  input: {
    cohortId: string;
    expectedCohortVersion: number;
    expectedExcuseVersion: number;
  },
  now = new Date(),
) {
  return inTransaction(db, async (tx) => {
    // Pre-lock authorization gate (zero locks held): reject ineligible callers
    // before touching `input.cohortId`, and return uniform NOT_FOUND for both
    // nonexistent and foreign sessions so unauthorized tutees never acquire
    // advisory/profile/co-tutee locks or enumerate cohort IDs.
    await assertEligibleTuteeActor(
      tx,
      actor.id,
      "Only active tutees can cancel an absence excuse.",
    );
    await resolveCohortTuteeCandidates(tx, actor.id, input.cohortId);

    await lockExcuseMutationEntry(
      tx,
      actor.id,
      () => resolveCohortTuteeCandidates(tx, actor.id, input.cohortId),
      "tutee-policy",
    );
    await assertEligibleTuteeActor(
      tx,
      actor.id,
      "Only active tutees can cancel an absence excuse.",
    );

    const cohort = await tx.sessionPlanCohort.findUnique({
      where: { id: input.cohortId },
      include: {
        plan: {
          include: {
            term: { select: { active: true } },
            assignments: {
              orderBy: [
                { primary: "desc" },
                { subject: "asc" },
                { pairingId: "asc" },
              ],
            },
            continuationMembers: {
              select: { pairingId: true, tuteeId: true, releasedAt: true },
            },
            tutor: { include: { user: true } },
          },
        },
        participants: { include: { tutee: true } },
        sessions: { select: { id: true }, take: 1 },
        tuteeExcuses: true,
      },
    });
    if (!cohort) scheduledSessionNotFound();

    const matched = await findOwnedScheduledParticipant(
      tx,
      actor.id,
      cohort.participants,
    );
    if (!matched) scheduledSessionNotFound();
    const { participant: matchedParticipant, execTuteeId } = matched;
    const liveTutee =
      execTuteeId === matchedParticipant.tuteeId
        ? matchedParticipant.tutee
        : await tx.tutee.findUnique({ where: { id: execTuteeId } });
    if (liveTutee?.status !== "ACTIVE") {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "Only active tutees can cancel an absence excuse.",
      });
    }
    await requireParticipantSourceParticipation(tx, "TUTEE", execTuteeId);

    const existing = cohort.tuteeExcuses.find(
      (e) => e.tuteeId === matchedParticipant.tuteeId,
    );
    if (
      cohort.version !== input.expectedCohortVersion ||
      !existing ||
      existing.status === "CANCELLED" ||
      existing.version !== input.expectedExcuseVersion
    ) {
      staleSessionConflict();
    }

    const refreshSchedules = await readSessionRefreshSchedules(tx);
    const refreshSchedule = refreshSchedules.get(cohort.plan.termId);
    if (
      !cohort.plan.term.active ||
      cohort.status !== "SCHEDULED" ||
      cohort.refreshSuppressed ||
      cohort.sourceInvalidated ||
      sessionRefreshSuppressed(cohort, refreshSchedule, now) ||
      !(await isSessionPlanSourceCurrent(tx, cohort.planId, {
        readOnly: true,
      }))
    ) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "This session is no longer scheduled.",
      });
    }
    if (cohort.sessions.length > 0) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "Attendance has already been recorded for this session.",
      });
    }
    if (now.getTime() >= cohort.startsAt.getTime()) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "An excuse cannot be cancelled after the session has started.",
      });
    }
    if (!isActiveTuteeExcuse(existing.status)) {
      throw new TRPCError({
        code: "CONFLICT",
        message:
          "This excuse has already been decided and cannot be cancelled.",
      });
    }

    const wasEffective = isEffectiveTuteeExcuse(existing.status);
    await tx.sessionTuteeExcuse.update({
      where: { id: existing.id },
      data: {
        status: "CANCELLED",
        cancelledAt: now,
        version: { increment: 1 },
      },
    });
    await tx.sessionPlanCohort.update({
      where: { id: cohort.id },
      data: { version: { increment: 1 } },
    });

    if (wasEffective) {
      await reconcileExcuseAutoRedCardOnRevocation(tx, {
        tuteeId: execTuteeId,
        revokedExcuseId: existing.id,
        reason: "Excuse cancelled before session.",
        now,
        refreshSchedules,
      });
    }

    const subjectTuteeIds = [
      ...new Set([
        matchedParticipant.tuteeId,
        ...(await executionSourceIds(tx, "TUTEE", execTuteeId)),
      ]),
    ];
    const subjects =
      filterPlanSubjectsForTutees(
        cohort.plan.assignments,
        subjectTuteeIds,
        cohort.plan.continuationMembers,
        cohort.startsAt,
      ).join(" + ") || "Tutoring";
    const timeZone = await getProgramTimeZone(tx);
    const whenEn = notificationInstant(cohort.startsAt, timeZone, "en");
    const whenZh = notificationInstant(cohort.startsAt, timeZone, "zh");
    const liveTutorId = await executionPlanTutorId(
      tx,
      cohort.plan.id,
      cohort.plan.tutorId,
    );

    await notifyTutors(
      [liveTutorId],
      {
        ...notificationInAppEvent("tutee_excuse_cancelled", undefined, {
          en: `${liveTutee.englishName} cancelled their absence excuse for ${subjects} on ${whenEn}.`,
          zh: `${liveTutee.englishName} 已取消 ${whenZh} ${subjects} 辅导的请假。`,
        }),
        title: "Tutee excuse cancelled",
        body: `${liveTutee.englishName} cancelled their excuse for ${subjects}.`,
        link: `/schedule#session-${cohort.id}`,
      },
      tx,
    );

    return { ok: true };
  });
}

async function assertEligibleActiveTutor(tx: TransactionDb, actorId: string) {
  const account = await assertLiveActorAccount(tx, actorId);
  if (!account.tutorId || account.tutorAccessRevoked) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "Active tutor access is required.",
    });
  }
  const callerTutor = await tx.tutor.findUnique({
    where: { id: account.tutorId },
    select: { status: true },
  });
  if (callerTutor?.status !== "ACTIVE") {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "Active tutor access is required.",
    });
  }
  await requireParticipantSourceParticipation(tx, "TUTOR", account.tutorId);
  await requirePolicy(tx, actorId, "tutor-policy");
  return account as typeof account & { tutorId: string };
}

/**
 * Resolve the live `SCHEDULED` participant on `cohortId` matching `excuseTuteeId`
 * directly or across consolidated/pinned execution aliases.
 */
async function resolveReviewScheduledParticipant(
  tx: TransactionDb,
  cohortId: string,
  excuseTuteeId: string,
) {
  const canonicalId = await executionParticipantId(tx, "TUTEE", excuseTuteeId);
  const sourceIds = new Set(
    await executionSourceIds(tx, "TUTEE", canonicalId),
  );
  sourceIds.add(excuseTuteeId);
  sourceIds.add(canonicalId);

  const participants =
    typeof tx.sessionPlanParticipant?.findMany === "function"
      ? await tx.sessionPlanParticipant.findMany({
          where: { cohortId, status: "SCHEDULED" },
          include: { tutee: true },
        })
      : [];

  const exact = participants.find((p) => p.tuteeId === excuseTuteeId);
  if (exact) {
    const execTuteeId = await resolveParticipantExecutionTuteeId(tx, exact);
    return { participant: exact, execTuteeId };
  }
  for (const participant of participants) {
    const execTuteeId = await resolveParticipantExecutionTuteeId(
      tx,
      participant,
    );
    if (sourceIds.has(participant.tuteeId) || sourceIds.has(execTuteeId)) {
      return { participant, execTuteeId };
    }
  }
  return null;
}

/**
 * Tutor approves or rejects a tutee's late absence excuse (`PENDING_TUTOR`).
 * Approving evaluates the auto red-card threshold; rejecting clears the excuse so
 * the tutor can record UNEXCUSED_ABSENT in attendance.
 */
export async function reviewTuteeSessionExcuse(
  db: DomainDb,
  actor: Actor,
  input: {
    excuseId: string;
    decision: "APPROVE" | "REJECT";
    note?: string;
    expectedVersion: number;
    expectedCohortVersion: number;
  },
  now = new Date(),
) {
  if (!actor.tutorId) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "Active tutor access is required.",
    });
  }
  const note = input.note?.trim() ? input.note.trim() : null;

  return inTransaction(db, async (tx) => {
    // Pre-lock authorization gate (zero locks held): reject ineligible callers
    // before touching `input.excuseId`, and return a uniform NOT_FOUND for both
    // nonexistent and foreign excuses so unauthorized tutors never acquire
    // target/co-tutee exclusive locks or learn whether an excuse ID exists.
    const preAccount = await assertEligibleActiveTutor(tx, actor.id);
    const preExcuse = await tx.sessionTuteeExcuse.findUnique({
      where: { id: input.excuseId },
      select: {
        id: true,
        cohort: {
          select: {
            plan: { select: { id: true, tutorId: true } },
          },
        },
      },
    });
    if (!preExcuse) excuseNotFound();
    const preLiveTutorId = await executionPlanTutorId(
      tx,
      preExcuse.cohort.plan.id,
      preExcuse.cohort.plan.tutorId,
    );
    if (preLiveTutorId !== preAccount.tutorId) excuseNotFound();

    await lockExcuseMutationEntry(
      tx,
      actor.id,
      async () => {
        const lockedAccount = await tx.user.findUnique({
          where: { id: actor.id },
          select: { tutorId: true, tutorAccessRevoked: true },
        });
        if (!lockedAccount?.tutorId || lockedAccount.tutorAccessRevoked) {
          throw new TRPCError({
            code: "FORBIDDEN",
            message: "Active tutor access is required.",
          });
        }
        const candidateExcuse = await tx.sessionTuteeExcuse.findUnique({
          where: { id: input.excuseId },
          select: {
            cohortId: true,
            tuteeId: true,
            cohort: {
              select: {
                plan: { select: { id: true, tutorId: true } },
              },
            },
          },
        });
        if (!candidateExcuse) excuseNotFound();
        const candidateTutorId = await executionPlanTutorId(
          tx,
          candidateExcuse.cohort.plan.id,
          candidateExcuse.cohort.plan.tutorId,
        );
        if (candidateTutorId !== lockedAccount.tutorId) excuseNotFound();

        const ids = new Set<string>([candidateExcuse.tuteeId]);
        const matched = await resolveReviewScheduledParticipant(
          tx,
          candidateExcuse.cohortId,
          candidateExcuse.tuteeId,
        );
        if (matched) {
          ids.add(matched.participant.tuteeId);
          ids.add(matched.execTuteeId);
        }
        return [...ids].sort();
      },
      "tutor-policy",
    );

    // Post-lock re-verification eliminates TOCTOU races on tutor/plan transfer
    // and caller eligibility before inspecting versions or mutating state.
    const account = await assertEligibleActiveTutor(tx, actor.id);

    const excuse = await tx.sessionTuteeExcuse.findUnique({
      where: { id: input.excuseId },
      include: {
        tutee: true,
        cohort: {
          include: {
            plan: {
              include: {
                term: { select: { active: true } },
                assignments: {
                  orderBy: [
                    { primary: "desc" },
                    { subject: "asc" },
                    { pairingId: "asc" },
                  ],
                },
                continuationMembers: {
                  select: { pairingId: true, tuteeId: true, releasedAt: true },
                },
                tutor: true,
              },
            },
            sessions: { select: { id: true }, take: 1 },
          },
        },
      },
    });
    if (!excuse) excuseNotFound();
    const liveTutorId = await executionPlanTutorId(
      tx,
      excuse.cohort.plan.id,
      excuse.cohort.plan.tutorId,
    );
    if (account.tutorId !== liveTutorId) excuseNotFound();

    if (
      excuse.version !== input.expectedVersion ||
      excuse.cohort.version !== input.expectedCohortVersion
    ) {
      staleSessionConflict();
    }

    const reviewRefreshSchedules = await readSessionRefreshSchedules(tx);
    const reviewRefreshSchedule = reviewRefreshSchedules.get(
      excuse.cohort.plan.termId,
    );
    if (
      !excuse.cohort.plan.term.active ||
      excuse.cohort.status !== "SCHEDULED" ||
      excuse.cohort.refreshSuppressed ||
      excuse.cohort.sourceInvalidated ||
      sessionRefreshSuppressed(excuse.cohort, reviewRefreshSchedule, now) ||
      !(await isSessionPlanSourceCurrent(tx, excuse.cohort.planId, {
        readOnly: true,
      }))
    ) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "This session is no longer scheduled.",
      });
    }
    if (excuse.cohort.sessions.length > 0) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "Attendance has already been recorded for this session.",
      });
    }
    if (excuse.status !== "PENDING_TUTOR") {
      throw new TRPCError({
        code: "CONFLICT",
        message: "This excuse request is no longer pending review.",
      });
    }

    // Verify live scheduled participation, active tutee status, and source
    // participation before mutating the excuse or awarding disciplinary cards.
    const matchedReviewParticipant = await resolveReviewScheduledParticipant(
      tx,
      excuse.cohortId,
      excuse.tuteeId,
    );
    if (!matchedReviewParticipant) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "This learner is no longer scheduled for this session.",
      });
    }
    const execTuteeId = matchedReviewParticipant.execTuteeId;
    const liveTutee =
      execTuteeId === matchedReviewParticipant.participant.tuteeId
        ? matchedReviewParticipant.participant.tutee
        : await tx.tutee.findUnique({ where: { id: execTuteeId } });
    if (liveTutee?.status !== "ACTIVE") {
      throw new TRPCError({
        code: "CONFLICT",
        message: "This learner is no longer active in the program.",
      });
    }
    const tuteeRestrictions = await participantSourceRestrictions(
      tx,
      "TUTEE",
      execTuteeId,
    );
    if (tuteeRestrictions.blockers.length > 0) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "This learner is no longer eligible for this session.",
      });
    }

    const nextStatus =
      input.decision === "APPROVE" ? "APPROVED" : "REJECTED";
    const updated = await tx.sessionTuteeExcuse.update({
      where: { id: excuse.id },
      data: {
        status: nextStatus,
        reviewedAt: now,
        reviewedById: actor.id,
        reviewNote: note,
        version: { increment: 1 },
      },
    });
    await tx.sessionPlanCohort.update({
      where: { id: excuse.cohortId },
      data: { version: { increment: 1 } },
    });

    const timeZone = await getProgramTimeZone(tx);
    const whenEn = notificationInstant(excuse.cohort.startsAt, timeZone, "en");
    const whenZh = notificationInstant(excuse.cohort.startsAt, timeZone, "zh");
    const subjectTuteeIds = [
      ...new Set([
        excuse.tuteeId,
        matchedReviewParticipant.participant.tuteeId,
        ...(await executionSourceIds(tx, "TUTEE", execTuteeId)),
      ]),
    ];
    const subjects =
      filterPlanSubjectsForTutees(
        excuse.cohort.plan.assignments,
        subjectTuteeIds,
        excuse.cohort.plan.continuationMembers,
        excuse.cohort.startsAt,
      ).join(" + ") || "Tutoring";
    const recipients = await notificationTuteeRecipients(tx, [
      ...new Set([
        excuse.tuteeId,
        matchedReviewParticipant.participant.tuteeId,
        execTuteeId,
      ]),
    ]);
    const recipientUserIds = [...new Set(recipients.map((r) => r.user.id))];

    if (recipientUserIds.length > 0) {
      const event =
        nextStatus === "APPROVED"
          ? "tutee_excuse_approved"
          : "tutee_excuse_rejected";
      await notifyUsers(
        recipientUserIds,
        {
          ...notificationInAppEvent(event, undefined, {
            en:
              nextStatus === "APPROVED"
                ? `Your late absence excuse for ${subjects} on ${whenEn} was approved.`
                : `Your late absence excuse for ${subjects} on ${whenEn} was declined by your tutor.`,
            zh:
              nextStatus === "APPROVED"
                ? `你提交的 ${whenZh} ${subjects} 辅导逾期请假已获辅导伙伴批准。`
                : `你提交的 ${whenZh} ${subjects} 辅导逾期请假未被辅导伙伴批准。`,
          }),
          title:
            nextStatus === "APPROVED"
              ? "Absence excuse approved"
              : "Absence excuse declined",
          body:
            nextStatus === "APPROVED"
              ? `Your late excuse for ${subjects} was approved.`
              : `Your late excuse for ${subjects} was declined.`,
          link: `/student?view=schedule#session-${excuse.cohort.id}`,
        },
        tx,
      );
    }

    let redCardAwarded = false;
    let removedByDiscipline = false;
    if (nextStatus === "APPROVED") {
      const cardOutcome = await maybeAwardExcuseRedCard(tx, {
        excuseId: updated.id,
        cohortId: excuse.cohortId,
        tuteeId: execTuteeId,
        subjectLabel: subjects,
        now,
        refreshSchedules: reviewRefreshSchedules,
      });
      redCardAwarded = cardOutcome.redCardAwarded;
      removedByDiscipline = cardOutcome.removedByDiscipline;
    }

    return {
      id: updated.id,
      version: updated.version,
      status: updated.status,
      reviewedAt: updated.reviewedAt,
      reviewNote: updated.reviewNote,
      redCardAwarded,
      removedByDiscipline,
    };
  });
}
