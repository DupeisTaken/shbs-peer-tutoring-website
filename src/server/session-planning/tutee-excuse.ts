import { TRPCError } from "@trpc/server";
import {
  classifyTuteeExcuseSubmission,
  countEffectiveExcusedAbsenceKeys,
  isActiveTuteeExcuse,
  isEffectiveTuteeExcuse,
  planExcuseAutoRedCard,
  selectAutoExcuseCardsToInvalidateOnRevocation,
  type TuteeExcuseCountRecord,
} from "~/lib/tutee-excuse";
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
import { lockPolicy, requirePolicy } from "~/server/policy-acceptance";
import { getFeatures } from "~/server/program/features";
import { getProgramTimeZone } from "~/server/program/time-zone-reader";
import { getProgramTimingSettings } from "~/server/program/timing-settings-reader";
import { requireSchoolParticipation } from "~/server/school-departure";
import { requireParticipantSourceParticipation } from "~/server/participant-source-restrictions";
import { ownedStudentIds } from "~/server/student-ownership";
import {
  executionParticipantId,
  executionPlanTutorId,
  executionSourceIds,
  executionSourceIdsBatch,
} from "~/server/participant-execution";
import { resolveAndLockTuteeProfiles } from "~/server/corrections/card";
import {
  notifyPunishmentRemovalReinstatementReview,
  syncPunishmentRemoval,
} from "~/server/discipline/removal";
import { lockUsernameNamespace } from "~/server/auth/username-namespace";
import { lockCorrectionAssignments } from "~/server/recovery/adapters/correction-state";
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
  filterCurrentSessionPlanIds,
  isSessionPlanSourceCurrent,
} from "./index";

type Actor = { id: string; tutorId?: string | null };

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

/** Collect owned tutee IDs plus any scheduled/pinned participant IDs on `cohortId`. */
async function resolveCohortTuteeCandidates(
  tx: TransactionDb,
  actorId: string,
  cohortId: string,
): Promise<string[]> {
  const owned = await ownedStudentIds(tx, actorId);
  const candidates = new Set<string>(owned);
  if (typeof tx.sessionPlanParticipant?.findMany === "function") {
    const participants = await tx.sessionPlanParticipant.findMany({
      where: { cohortId, status: "SCHEDULED" },
      select: { id: true, tuteeId: true },
    });
    for (const participant of participants) {
      const execId = await resolveParticipantExecutionTuteeId(tx, participant);
      if (candidates.has(participant.tuteeId) || candidates.has(execId)) {
        candidates.add(participant.tuteeId);
        candidates.add(execId);
      }
    }
  }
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
  options?: { excludeCohortId?: string; excludeBlockKey?: string; now?: Date },
): Promise<number> {
  const uniqueIds = [...new Set(tuteeIds)];
  if (uniqueIds.length === 0) return 0;

  const [excuses, sessions] = await Promise.all([
    typeof tx.sessionTuteeExcuse?.findMany === "function"
      ? tx.sessionTuteeExcuse.findMany({
          where: {
            tuteeId: { in: uniqueIds },
            status: { in: ["EXCUSED", "APPROVED"] },
            ...(options?.excludeCohortId
              ? { cohortId: { not: options.excludeCohortId } }
              : {}),
            cohort: {
              status: { not: "CANCELLED" },
              refreshSuppressed: false,
              sourceInvalidated: false,
              participants: {
                some: {
                  tuteeId: { in: uniqueIds },
                  status: "SCHEDULED",
                },
              },
            },
          },
          select: {
            cohortId: true,
            cohort: {
              select: {
                planId: true,
                startsAt: true,
                endsAt: true,
                plan: {
                  select: {
                    termId: true,
                    term: { select: { active: true } },
                  },
                },
                sessions: { select: { id: true }, take: 1 },
              },
            },
          },
        })
      : Promise.resolve([]),
    typeof tx.sessionTutee?.findMany === "function"
      ? tx.sessionTutee.findMany({
          where: {
            tuteeId: { in: uniqueIds },
            ...(options?.excludeCohortId
              ? {
                  session: {
                    OR: [
                      { planningCohortId: null },
                      { planningCohortId: { not: options.excludeCohortId } },
                    ],
                  },
                }
              : {}),
          },
          select: {
            status: true,
            session: {
              select: {
                id: true,
                mergeGroupId: true,
                planningCohortId: true,
                tutorStatus: true,
              },
            },
          },
        })
      : Promise.resolve([]),
  ]);

  const activeUnrecordedPlanIds = [
    ...new Set(
      excuses
        .filter(
          (row) =>
            row.cohort?.plan?.term?.active === true &&
            (row.cohort.sessions?.length ?? 0) === 0,
        )
        .map((row) => row.cohort.planId),
    ),
  ];
  const [currentPlanIds, refreshSchedules]: [
    Set<string>,
    Map<string, SessionRefreshSchedule>,
  ] = activeUnrecordedPlanIds.length
    ? await Promise.all([
        filterCurrentSessionPlanIds(tx, activeUnrecordedPlanIds, {
          readOnly: true,
        }),
        typeof tx.scheduledProgramRefresh?.findMany === "function"
          ? readSessionRefreshSchedules(tx)
          : Promise.resolve(new Map<string, SessionRefreshSchedule>()),
      ])
    : [new Set<string>(), new Map<string, SessionRefreshSchedule>()];

  const now = options?.now ?? new Date();
  const records: TuteeExcuseCountRecord[] = [];
  for (const row of excuses) {
    if (
      row.cohort?.plan?.term?.active === true &&
      (row.cohort.sessions?.length ?? 0) === 0
    ) {
      if (!currentPlanIds.has(row.cohort.planId)) continue;
      if (
        row.cohort.startsAt &&
        row.cohort.endsAt &&
        row.cohort.plan.termId &&
        sessionRefreshSuppressed(
          { startsAt: row.cohort.startsAt, endsAt: row.cohort.endsAt },
          refreshSchedules.get(row.cohort.plan.termId),
          now,
        )
      ) {
        continue;
      }
    }
    const key = `cohort:${row.cohortId}`;
    if (options?.excludeBlockKey && key === options.excludeBlockKey) continue;
    records.push({
      key,
      kind: "EXCUSED",
    });
  }
  for (const row of sessions) {
    const key = row.session.planningCohortId
      ? `cohort:${row.session.planningCohortId}`
      : `block:${row.session.mergeGroupId ?? row.session.id}`;
    if (options?.excludeBlockKey && key === options.excludeBlockKey) continue;
    if (
      row.session.tutorStatus === "TUTOR_ABSENT" ||
      row.status !== "EXCUSED_ABSENT"
    ) {
      records.push({ key, kind: "OVERRIDDEN" });
    } else {
      records.push({ key, kind: "EXCUSED" });
    }
  }

  return countEffectiveExcusedAbsenceKeys(records).size;
}

/**
 * Evaluate whether a newly effective tutee self-excuse crossed a configured multiple
 * of excused absences (default 3) and, if so, auto-issue 1 VALID RED DisciplinaryCard
 * linked to `excuseId`, notify the tutee, and optionally run `syncPunishmentRemoval`.
 */
export async function maybeAwardExcuseRedCard(
  tx: TransactionDb,
  params: {
    excuseId: string;
    cohortId: string;
    tuteeId: string;
    subjectLabel: string;
    now: Date;
    /** Set true when caller runs `syncPunishmentRemoval` later in the same transaction. */
    deferRemovalSync?: boolean;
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

  // An existing card for this excuse counts as already awarded unless it was
  // system-invalidated (reviewedById === null) when a prior excuse was cancelled.
  // Also cap against existing VALID auto-excuse red cards so a reinstated tutee
  // whose punishment-triggering future cohort was cancelled does not receive a
  // duplicate auto red card when re-crossing the same milestone.
  const [previousExcusedCount, existingForExcuse, validAutoExcuseCardsCount] =
    await Promise.all([
      countTuteeEffectiveExcusedAbsences(tx, tuteeIds, {
        excludeCohortId: params.cohortId,
        now: params.now,
      }),
      typeof tx.disciplinaryCard?.findFirst === "function"
        ? tx.disciplinaryCard.findFirst({
            where: {
              excuseId: params.excuseId,
              OR: [
                { reviewStatus: { not: "INVALID" } },
                { reviewedById: { not: null } },
              ],
            },
            select: { id: true },
          })
        : Promise.resolve(null),
      typeof tx.disciplinaryCard?.count === "function"
        ? tx.disciplinaryCard.count({
            where: {
              tuteeId: { in: tuteeIds },
              source: "AUTO",
              color: "RED",
              reviewStatus: "VALID",
              excuseId: { not: null },
            },
          })
        : Promise.resolve(0),
    ]);

  const plan = planExcuseAutoRedCard({
    previousExcusedCount,
    threshold,
    disciplineEnabled: features.DISCIPLINE,
    alreadyEffective: false,
    alreadyAwardedForExcuse: Boolean(existingForExcuse),
  });

  const cappedByExistingAutoCards =
    threshold > 0 &&
    validAutoExcuseCardsCount >= Math.floor(plan.nextExcusedCount / threshold);

  if (!plan.shouldAwardRedCard || cappedByExistingAutoCards) {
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
      reason: `Reached ${plan.nextExcusedCount} excused absences (auto-issued red card per ${threshold} excused absences).`,
      excuseId: params.excuseId,
      sessionId: null,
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
 * System-invalidate excess `VALID` auto-issued excuse red cards when an effective excuse
 * is cancelled before the session starts or overridden by `PRESENT` / `TUTOR_ABSENT`.
 * Only system-invalidates (`reviewedById: null`) so staff/appeal decisions remain distinct.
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
    /** Set true when an Admin/Head caller immediately runs `syncPunishmentRemoval`. */
    skipRemovalReviewNotice?: boolean;
    /** Optional per-transition set to emit at most one removal review notice per canonical tutee. */
    notifiedRemovalReviewTuteeIds?: Set<string>;
  },
): Promise<number> {
  if (typeof tx.disciplinaryCard?.findMany !== "function") return 0;
  const timing = await getProgramTimingSettings(tx);
  const threshold = timing.tuteeExcusedAbsencesPerRedCard;
  if (threshold <= 0 && !params.revokedExcuseId) return 0;

  const canonicalTuteeId = await executionParticipantId(
    tx,
    "TUTEE",
    params.tuteeId,
  );
  const tuteeIds = await executionSourceIds(tx, "TUTEE", canonicalTuteeId);

  const [remainingExcusedCount, validAutoCards] = await Promise.all([
    countTuteeEffectiveExcusedAbsences(tx, tuteeIds, {
      excludeCohortId: params.excludeCohortId,
      excludeBlockKey: params.excludeBlockKey,
      now: params.now,
    }),
    tx.disciplinaryCard.findMany({
      where: {
        tuteeId: { in: tuteeIds },
        source: "AUTO",
        color: "RED",
        reviewStatus: "VALID",
        excuseId: { not: null },
      },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      select: {
        id: true,
        excuseId: true,
        createdAt: true,
      },
    }),
  ]);

  const idsToInvalidate = selectAutoExcuseCardsToInvalidateOnRevocation({
    remainingExcusedCount,
    threshold,
    validAutoExcuseCards: validAutoCards.filter(
      (c): c is { id: string; excuseId: string; createdAt: Date } =>
        Boolean(c.excuseId),
    ),
    revokedExcuseId: params.revokedExcuseId,
  });

  if (idsToInvalidate.length === 0) return 0;

  const updated = await tx.disciplinaryCard.updateMany({
    where: {
      id: { in: idsToInvalidate },
      reviewStatus: "VALID",
    },
    data: {
      reviewStatus: "INVALID",
      reviewNote: params.reason,
      reviewedAt: params.now,
      reviewedById: null,
    },
  });

  if (
    updated.count > 0 &&
    !params.skipRemovalReviewNotice &&
    !params.notifiedRemovalReviewTuteeIds?.has(canonicalTuteeId) &&
    typeof notifyPunishmentRemovalReinstatementReview === "function"
  ) {
    const notified = await notifyPunishmentRemovalReinstatementReview(tx, {
      tuteeId: canonicalTuteeId,
      reason: params.reason,
    });
    if (notified) {
      params.notifiedRemovalReviewTuteeIds?.add(canonicalTuteeId);
    }
  }

  return updated.count;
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
  if (typeof tx.sessionTuteeExcuse?.findMany !== "function") {
    return { cancelledCount: 0, invalidatedCardCount: 0 };
  }
  if (params.tuteeIds?.length === 0) {
    return { cancelledCount: 0, invalidatedCardCount: 0 };
  }

  const statuses: ("EXCUSED" | "APPROVED" | "PENDING_TUTOR" | "REJECTED")[] =
    params.includeRejected
      ? ["EXCUSED", "APPROVED", "PENDING_TUTOR", "REJECTED"]
      : ["EXCUSED", "APPROVED", "PENDING_TUTOR"];

  const excuses = await tx.sessionTuteeExcuse.findMany({
    where: {
      cohortId: params.cohortId,
      status: { in: statuses },
      ...(params.tuteeIds
        ? { tuteeId: { in: [...new Set(params.tuteeIds)] } }
        : {}),
    },
    select: {
      id: true,
      tuteeId: true,
      status: true,
    },
  });
  if (excuses.length === 0) {
    return { cancelledCount: 0, invalidatedCardCount: 0 };
  }

  await tx.sessionTuteeExcuse.updateMany({
    where: { id: { in: excuses.map((e) => e.id) } },
    data: {
      status: "CANCELLED",
      cancelledAt: params.now,
      ...(params.includeRejected
        ? { reviewedAt: null, reviewedById: null, reviewNote: null }
        : {}),
      version: { increment: 1 },
    },
  });

  const effectiveExcuses = excuses.filter((e) =>
    isEffectiveTuteeExcuse(e.status),
  );
  if (effectiveExcuses.length === 0) {
    return { cancelledCount: excuses.length, invalidatedCardCount: 0 };
  }

  const preservedCanonicalIds = new Set<string>();
  for (const preservedId of params.preserveExcuseCardsForTuteeIds ?? []) {
    preservedCanonicalIds.add(
      await executionParticipantId(tx, "TUTEE", preservedId),
    );
  }

  // Look up participants by planId (not cohortId) so split/shared reschedules that
  // already moved SessionPlanParticipant.cohortId still resolve SessionParticipantExecution.
  const cohortRow =
    typeof tx.sessionPlanCohort?.findUnique === "function"
      ? await tx.sessionPlanCohort.findUnique({
          where: { id: params.cohortId },
          select: { planId: true },
        })
      : null;
  const effectiveSourceTuteeIds = [
    ...new Set(effectiveExcuses.map((e) => e.tuteeId)),
  ];
  const participants =
    cohortRow && typeof tx.sessionPlanParticipant?.findMany === "function"
      ? await tx.sessionPlanParticipant.findMany({
          where: {
            planId: cohortRow.planId,
            tuteeId: { in: effectiveSourceTuteeIds },
          },
          select: { id: true, tuteeId: true },
        })
      : [];
  const participantBySourceTuteeId = new Map(
    participants.map((p) => [p.tuteeId, p]),
  );

  const resolvedExcuses: Array<{
    excuse: (typeof effectiveExcuses)[number];
    canonicalTuteeId: string;
  }> = [];
  for (const excuse of effectiveExcuses) {
    const participant = participantBySourceTuteeId.get(excuse.tuteeId);
    const canonicalTuteeId = participant
      ? await resolveParticipantExecutionTuteeId(tx, participant)
      : await executionParticipantId(tx, "TUTEE", excuse.tuteeId);
    resolvedExcuses.push({ excuse, canonicalTuteeId });
  }
  resolvedExcuses.sort(
    (a, b) =>
      a.canonicalTuteeId.localeCompare(b.canonicalTuteeId) ||
      a.excuse.id.localeCompare(b.excuse.id),
  );

  let invalidatedCardCount = 0;
  for (const { excuse, canonicalTuteeId } of resolvedExcuses) {
    if (preservedCanonicalIds.has(canonicalTuteeId)) continue;
    invalidatedCardCount += await reconcileExcuseAutoRedCardOnRevocation(tx, {
      tuteeId: canonicalTuteeId,
      revokedExcuseId: excuse.id,
      reason: params.reason,
      now: params.now,
      excludeCohortId: params.cohortId,
      notifiedRemovalReviewTuteeIds: params.notifiedRemovalReviewTuteeIds,
    });
  }

  return { cancelledCount: excuses.length, invalidatedCardCount };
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
      const owned = await ownedStudentIds(tx, actor.id);
      const ownedSet = new Set(owned);

      let scopedTuteeIds: string[] = [];
      let alreadyEffectiveOnCohort = false;
      let existingExcuseId: string | null = null;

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
              existingExcuseId = existingExcuse?.id ?? null;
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
        existingForExcuse,
        validAutoExcuseCardsCount,
      ] = await Promise.all([
        getFeatures(tx),
        getProgramTimingSettings(tx),
        countTuteeEffectiveExcusedAbsences(tx, scopedTuteeIds, {
          excludeCohortId: input?.cohortId,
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
        existingExcuseId && typeof tx.disciplinaryCard?.findFirst === "function"
          ? tx.disciplinaryCard.findFirst({
              where: {
                excuseId: existingExcuseId,
                OR: [
                  { reviewStatus: { not: "INVALID" } },
                  { reviewedById: { not: null } },
                ],
              },
              select: { id: true },
            })
          : Promise.resolve(null),
        scopedTuteeIds.length && typeof tx.disciplinaryCard?.count === "function"
          ? tx.disciplinaryCard.count({
              where: {
                tuteeId: { in: scopedTuteeIds },
                source: "AUTO",
                color: "RED",
                reviewStatus: "VALID",
                excuseId: { not: null },
              },
            })
          : Promise.resolve(0),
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
        alreadyAwardedForExcuse: Boolean(existingForExcuse),
      });

      const cappedByExistingAutoCards =
        threshold > 0 &&
        validAutoExcuseCardsCount >=
          Math.floor(plan.nextExcusedCount / threshold);
      const willAwardRedCard =
        plan.shouldAwardRedCard && !cappedByExistingAutoCards;
      const excusesUntilNextRedCard =
        features.DISCIPLINE &&
        threshold > 0 &&
        validAutoExcuseCardsCount > Math.floor(pastExcusedCount / threshold)
          ? (validAutoExcuseCardsCount + 1) * threshold - pastExcusedCount
          : plan.excusesUntilNextRedCard;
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
  input: { cohortId: string; reason: string },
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
    await lockExcuseMutationEntry(
      tx,
      actor.id,
      () => resolveCohortTuteeCandidates(tx, actor.id, input.cohortId),
      "tutee-policy",
    );
    const account = await assertLiveActorAccount(tx, actor.id);
    if (!account.tuteeMember) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "Only active tutees can excuse a scheduled session.",
      });
    }
    await requirePolicy(tx, actor.id, "tutee-policy");

    const cohort = await tx.sessionPlanCohort.findUnique({
      where: { id: input.cohortId },
      include: {
        plan: {
          include: {
            term: { select: { active: true } },
            assignments: true,
            tutor: { include: { user: true } },
          },
        },
        participants: { include: { tutee: true } },
        sessions: { select: { id: true }, take: 1 },
        tuteeExcuses: true,
      },
    });
    if (!cohort) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: "Scheduled session not found.",
      });
    }
    const refreshSchedule = (await readSessionRefreshSchedules(tx)).get(
      cohort.plan.termId,
    );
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

    const owned = new Set(await ownedStudentIds(tx, actor.id));
    let matchedParticipant: (typeof cohort.participants)[number] | null = null;
    let execTuteeId: string | null = null;
    for (const participant of cohort.participants) {
      if (participant.status !== "SCHEDULED") continue;
      const resolvedId = await resolveParticipantExecutionTuteeId(
        tx,
        participant,
      );
      if (owned.has(participant.tuteeId) || owned.has(resolvedId)) {
        matchedParticipant = participant;
        execTuteeId = resolvedId;
        break;
      }
    }
    if (!matchedParticipant || !execTuteeId) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "You are not scheduled for this session.",
      });
    }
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
    const existing = cohort.tuteeExcuses.find(
      (e) => e.tuteeId === matchedParticipant.tuteeId,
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

    const subjects =
      [...new Set(cohort.plan.assignments.map((a) => a.subject))].join(" + ") ||
      "Tutoring";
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
      });
      redCardAwarded = cardOutcome.redCardAwarded;
      removedByDiscipline = cardOutcome.removedByDiscipline;
    }

    return {
      id: saved.id,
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
  input: { cohortId: string },
  now = new Date(),
) {
  return inTransaction(db, async (tx) => {
    await lockExcuseMutationEntry(
      tx,
      actor.id,
      () => resolveCohortTuteeCandidates(tx, actor.id, input.cohortId),
      "tutee-policy",
    );
    const account = await assertLiveActorAccount(tx, actor.id);
    if (!account.tuteeMember) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "Only active tutees can cancel an absence excuse.",
      });
    }
    await requirePolicy(tx, actor.id, "tutee-policy");

    const cohort = await tx.sessionPlanCohort.findUnique({
      where: { id: input.cohortId },
      include: {
        plan: {
          include: {
            term: { select: { active: true } },
            assignments: true,
            tutor: { include: { user: true } },
          },
        },
        participants: { include: { tutee: true } },
        sessions: { select: { id: true }, take: 1 },
        tuteeExcuses: true,
      },
    });
    if (!cohort) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: "Scheduled session not found.",
      });
    }
    const refreshSchedule = (await readSessionRefreshSchedules(tx)).get(
      cohort.plan.termId,
    );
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

    const owned = new Set(await ownedStudentIds(tx, actor.id));
    let matchedParticipant: (typeof cohort.participants)[number] | null = null;
    let execTuteeId: string | null = null;
    for (const participant of cohort.participants) {
      if (participant.status !== "SCHEDULED") continue;
      const resolvedId = await resolveParticipantExecutionTuteeId(
        tx,
        participant,
      );
      if (owned.has(participant.tuteeId) || owned.has(resolvedId)) {
        matchedParticipant = participant;
        execTuteeId = resolvedId;
        break;
      }
    }
    if (!matchedParticipant || !execTuteeId) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "You are not scheduled for this session.",
      });
    }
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
    if (!existing || existing.status === "CANCELLED") {
      return { ok: true };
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
      });
    }

    const subjects =
      [...new Set(cohort.plan.assignments.map((a) => a.subject))].join(" + ") ||
      "Tutoring";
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
    await lockExcuseMutationEntry(
      tx,
      actor.id,
      async () => {
        const preExcuse = await tx.sessionTuteeExcuse.findUnique({
          where: { id: input.excuseId },
          select: { cohortId: true, tuteeId: true },
        });
        if (!preExcuse) return [];
        const ids = new Set<string>([preExcuse.tuteeId]);
        if (typeof tx.sessionPlanParticipant?.findFirst === "function") {
          const participant = await tx.sessionPlanParticipant.findFirst({
            where: {
              cohortId: preExcuse.cohortId,
              tuteeId: preExcuse.tuteeId,
            },
            select: { id: true, tuteeId: true },
          });
          if (participant) {
            ids.add(await resolveParticipantExecutionTuteeId(tx, participant));
          }
        }
        return [...ids].sort();
      },
      "tutor-policy",
    );
    const account = await assertLiveActorAccount(tx, actor.id);

    const excuse = await tx.sessionTuteeExcuse.findUnique({
      where: { id: input.excuseId },
      include: {
        tutee: true,
        cohort: {
          include: {
            plan: {
              include: {
                term: { select: { active: true } },
                assignments: true,
                tutor: true,
              },
            },
            sessions: { select: { id: true }, take: 1 },
          },
        },
      },
    });
    if (!excuse) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: "Excuse request not found.",
      });
    }
    const liveTutorId = await executionPlanTutorId(
      tx,
      excuse.cohort.plan.id,
      excuse.cohort.plan.tutorId,
    );
    const liveTutor = await tx.tutor.findUnique({
      where: { id: liveTutorId },
      select: { status: true },
    });
    if (
      account.tutorId !== liveTutorId ||
      account.tutorAccessRevoked ||
      liveTutor?.status !== "ACTIVE"
    ) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "Only the assigned active tutor can review this excuse request.",
      });
    }
    await requireParticipantSourceParticipation(tx, "TUTOR", liveTutorId);
    await requirePolicy(tx, actor.id, "tutor-policy");

    const reviewRefreshSchedule = (await readSessionRefreshSchedules(tx)).get(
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

    const subjects =
      [...new Set(excuse.cohort.plan.assignments.map((a) => a.subject))].join(
        " + ",
      ) || "Tutoring";
    const timeZone = await getProgramTimeZone(tx);
    const whenEn = notificationInstant(excuse.cohort.startsAt, timeZone, "en");
    const whenZh = notificationInstant(excuse.cohort.startsAt, timeZone, "zh");
    const matchedReviewParticipant =
      typeof tx.sessionPlanParticipant?.findFirst === "function"
        ? await tx.sessionPlanParticipant.findFirst({
            where: {
              cohortId: excuse.cohortId,
              tuteeId: excuse.tuteeId,
            },
            select: { id: true, tuteeId: true },
          })
        : null;
    const execTuteeId = matchedReviewParticipant
      ? await resolveParticipantExecutionTuteeId(tx, matchedReviewParticipant)
      : await executionParticipantId(tx, "TUTEE", excuse.tuteeId);
    const recipients = await notificationTuteeRecipients(tx, [
      ...new Set([excuse.tuteeId, execTuteeId]),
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
      });
      redCardAwarded = cardOutcome.redCardAwarded;
      removedByDiscipline = cardOutcome.removedByDiscipline;
    }

    return {
      id: updated.id,
      status: updated.status,
      reviewedAt: updated.reviewedAt,
      reviewNote: updated.reviewNote,
      redCardAwarded,
      removedByDiscipline,
    };
  });
}
