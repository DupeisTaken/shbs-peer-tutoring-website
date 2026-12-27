import { holdsSubmissionCredit } from "~/lib/attendance-submission";
import {
  countEffectiveExcusedAbsenceKeys,
  isEffectiveTuteeExcuse,
  parseExcuseAutoRedCardReason,
  selectAutoExcuseCardsToInvalidateOnRevocation,
  type AutoExcuseCardSnapshot,
  type TuteeExcuseCountRecord,
} from "~/lib/tutee-excuse";
import { getProgramTimingSettings } from "~/server/program/timing-settings-reader";
import {
  executionParticipantId,
  executionSourceIds,
} from "~/server/participant-execution";
import { notifyPunishmentRemovalReinstatementReview } from "~/server/discipline/reinstatement-notice";
import type { TransactionDb } from "~/server/transactions";
import {
  readSessionRefreshSchedules,
  sessionRefreshSuppressed,
  type SessionRefreshSchedule,
} from "./refresh-boundary";

export type FilterCurrentSessionPlanIdsFn = (
  tx: TransactionDb,
  planIds: readonly string[],
  options?: { allowEndedTerm?: boolean; readOnly?: boolean },
) => Promise<Set<string>>;

async function resolveParticipantExecutionTuteeId(
  tx: TransactionDb,
  participant: { id: string; tuteeId: string },
): Promise<string> {
  const pinned = await tx.sessionParticipantExecution.findUnique({
    where: { participantId: participant.id },
    select: { tuteeId: true },
  });
  return executionParticipantId(
    tx,
    "TUTEE",
    pinned?.tuteeId ?? participant.tuteeId,
  );
}

function isHeldOverlappingSubmissionFlag(flag: {
  state: string;
  expected: number;
  observed: number;
  decisionNote?: string | null;
}): boolean {
  return (
    holdsSubmissionCredit(flag) &&
    (flag.expected === -2 ||
      (typeof flag.decisionNote === "string" &&
        flag.decisionNote.includes("overlaps")))
  );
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
    filterCurrentPlanIds?: FilterCurrentSessionPlanIdsFn;
  },
): Promise<number> {
  const uniqueIds = [...new Set(tuteeIds)];
  if (uniqueIds.length === 0) return 0;

  const now = options?.now ?? new Date();
  const [excuses, sessions, refreshSchedules] = await Promise.all([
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
                flags: {
                  select: {
                    state: true,
                    expected: true,
                    observed: true,
                    decisionNote: true,
                  },
                },
              },
            },
          },
        })
      : Promise.resolve([]),
    options?.refreshSchedules
      ? Promise.resolve(options.refreshSchedules)
      : typeof tx.scheduledProgramRefresh?.findMany === "function"
        ? readSessionRefreshSchedules(tx)
        : Promise.resolve(new Map<string, SessionRefreshSchedule>()),
  ]);

  const activeUnrecordedPlanIds = [
    ...new Set(
      excuses
        .filter(
          (row) =>
            row.cohort?.plan?.term?.active === true &&
            (row.cohort.sessions?.length ?? 0) === 0 &&
            typeof row.cohort.planId === "string",
        )
        .map((row) => row.cohort.planId),
    ),
  ];
  const currentPlanIds =
    activeUnrecordedPlanIds.length && options?.filterCurrentPlanIds
      ? await options.filterCurrentPlanIds(tx, activeUnrecordedPlanIds, {
          readOnly: true,
        })
      : new Set<string>(activeUnrecordedPlanIds);

  const records: TuteeExcuseCountRecord[] = [];
  for (const row of excuses) {
    if (
      row.cohort?.plan?.term?.active === true &&
      (row.cohort.sessions?.length ?? 0) === 0 &&
      typeof row.cohort.planId === "string" &&
      !currentPlanIds.has(row.cohort.planId)
    ) {
      continue;
    }
    if (
      row.cohort?.startsAt &&
      row.cohort?.endsAt &&
      row.cohort?.plan?.termId &&
      sessionRefreshSuppressed(
        row.cohort,
        refreshSchedules.get(row.cohort.plan.termId),
        now,
      )
    ) {
      continue;
    }
    const key = `cohort:${row.cohortId}`;
    if (options?.excludeBlockKey && key === options.excludeBlockKey) continue;
    records.push({
      key,
      kind: "EXCUSED",
    });
  }
  const heldBlockIds = new Set<string>();
  const heldOverlapBlockIds = new Set<string>();
  const primaryIdsToCheck = new Set<string>();
  for (const row of sessions) {
    const blockId = row.session.mergeGroupId ?? row.session.id;
    const sessionFlags = (
      row.session as {
        flags?: readonly {
          state: string;
          expected: number;
          observed: number;
          decisionNote?: string | null;
        }[];
      }
    ).flags;
    if (sessionFlags?.some(holdsSubmissionCredit)) {
      heldBlockIds.add(blockId);
    }
    if (sessionFlags?.some(isHeldOverlappingSubmissionFlag)) {
      heldOverlapBlockIds.add(blockId);
    }
    if (
      !heldOverlapBlockIds.has(blockId) &&
      row.session.mergeGroupId &&
      row.session.mergeGroupId !== row.session.id
    ) {
      primaryIdsToCheck.add(row.session.mergeGroupId);
    }
  }
  const uncheckedPrimaryIds = [...primaryIdsToCheck];
  if (
    uncheckedPrimaryIds.length > 0 &&
    typeof tx.sessionFlag?.findMany === "function"
  ) {
    const primaryFlags = await tx.sessionFlag.findMany({
      where: { sessionId: { in: uncheckedPrimaryIds } },
      select: {
        sessionId: true,
        state: true,
        expected: true,
        observed: true,
        decisionNote: true,
      },
    });
    for (const flag of primaryFlags) {
      if (holdsSubmissionCredit(flag)) {
        heldBlockIds.add(flag.sessionId);
      }
      if (isHeldOverlappingSubmissionFlag(flag)) {
        heldOverlapBlockIds.add(flag.sessionId);
      }
    }
  }
  for (const row of sessions) {
    const blockId = row.session.mergeGroupId ?? row.session.id;
    if (heldOverlapBlockIds.has(blockId)) continue;
    const key = row.session.planningCohortId
      ? `cohort:${row.session.planningCohortId}`
      : `block:${blockId}`;
    if (options?.excludeBlockKey && key === options.excludeBlockKey) continue;
    if (
      row.session.tutorStatus === "TUTOR_ABSENT" ||
      row.status !== "EXCUSED_ABSENT"
    ) {
      records.push({ key, kind: "OVERRIDDEN" });
    } else {
      // A held submission-warning session (PENDING, WARNED, PENALIZED, ESCALATED)
      // must not independently credit an EXCUSED_ABSENT before admin approval:
      // already-approved excuses are counted via `excuses`, while deferred
      // PENDING_TUTOR excuses remain unapproved until hold dismissal.
      if (heldBlockIds.has(blockId)) continue;
      records.push({ key, kind: "EXCUSED" });
    }
  }

  return countEffectiveExcusedAbsenceKeys(records).size;
}

/**
 * Reconcile unreviewed automatic excuse red cards when an effective excused absence
 * is revoked (cancelled by tutee, superseded by tutor marking TUTOR_ABSENT / PRESENT,
 * or invalidated by a session-planning reschedule/cancellation/pause/closure).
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
    filterCurrentPlanIds?: FilterCurrentSessionPlanIdsFn;
  },
): Promise<number> {
  if (typeof tx.disciplinaryCard?.findMany !== "function") return 0;
  const timing = await getProgramTimingSettings(tx);
  const threshold = timing.tuteeExcusedAbsencesPerRedCard;
  const fallbackRevokedKey =
    params.revokedExcuseId ??
    (params.excludeBlockKey?.startsWith("block:")
      ? `session:${params.excludeBlockKey.slice("block:".length)}`
      : null);
  if (threshold <= 0 && !fallbackRevokedKey) return 0;

  const canonicalTuteeId = await executionParticipantId(
    tx,
    "TUTEE",
    params.tuteeId,
  );
  const tuteeIds = await executionSourceIds(tx, "TUTEE", canonicalTuteeId);

  const [
    remainingExcusedCount,
    excuseLinkedValidAutoCards,
    correctionValidAutoCards,
    excuseLinkedStaffReviewedValidCards,
    correctionStaffReviewedValidCards,
  ] = await Promise.all([
    countTuteeEffectiveExcusedAbsences(tx, tuteeIds, {
      excludeCohortId: params.excludeCohortId,
      excludeBlockKey: params.excludeBlockKey,
      now: params.now,
      refreshSchedules: params.refreshSchedules,
      filterCurrentPlanIds: params.filterCurrentPlanIds,
    }),
    tx.disciplinaryCard.findMany({
      where: {
        tuteeId: { in: tuteeIds },
        source: "AUTO",
        color: "RED",
        reviewStatus: "VALID",
        reviewedById: null,
        excuseId: { not: null },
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
        tuteeId: { in: tuteeIds },
        source: "AUTO",
        color: "RED",
        reviewStatus: "VALID",
        reviewedById: null,
        excuseId: null,
        reason: { startsWith: "Reached " },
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
        tuteeId: { in: tuteeIds },
        source: "AUTO",
        color: "RED",
        reviewStatus: "VALID",
        reviewedById: { not: null },
        excuseId: { not: null },
      },
      select: {
        id: true,
        excuseId: true,
        reason: true,
      },
    }),
    tx.disciplinaryCard.findMany({
      where: {
        tuteeId: { in: tuteeIds },
        source: "AUTO",
        color: "RED",
        reviewStatus: "VALID",
        reviewedById: { not: null },
        excuseId: null,
        reason: { startsWith: "Reached " },
      },
      select: {
        id: true,
        excuseId: true,
        reason: true,
      },
    }),
  ]);

  // Defense-in-depth (#1426): treat any historical VALID auto-excuse card with a
  // staff-REJECTED StudentAppeal as staff-reviewed even when `reviewedById` is null,
  // excluding it from revocation and counting it in `staffReviewedValidCards` for
  // milestone slot accounting.
  const validAutoCardMap = new Map<
    string,
    (typeof excuseLinkedValidAutoCards)[number]
  >();
  for (const card of excuseLinkedValidAutoCards) {
    if (typeof card.excuseId === "string") {
      validAutoCardMap.set(card.id, card);
    }
  }
  for (const card of correctionValidAutoCards) {
    if (
      card.excuseId == null &&
      parseExcuseAutoRedCardReason(card.reason) !== null &&
      !validAutoCardMap.has(card.id)
    ) {
      validAutoCardMap.set(card.id, card);
    }
  }
  const matchingValidAutoCards = [...validAutoCardMap.values()].sort(
    (a, b) =>
      b.createdAt.getTime() - a.createdAt.getTime() ||
      b.id.localeCompare(a.id),
  );
  const staffReviewedById = new Map<string, { reason: string | null }>();
  for (const card of excuseLinkedStaffReviewedValidCards) {
    const key = card.id ?? `exc:${staffReviewedById.size}`;
    staffReviewedById.set(key, { reason: card.reason });
  }
  for (const card of correctionStaffReviewedValidCards) {
    if (
      card.excuseId == null &&
      parseExcuseAutoRedCardReason(card.reason) !== null
    ) {
      const key = card.id ?? `corr:${staffReviewedById.size}`;
      if (!staffReviewedById.has(key)) {
        staffReviewedById.set(key, { reason: card.reason });
      }
    }
  }
  const matchingStaffReviewedValidCards = [...staffReviewedById.values()];
  const rejectedAppeals =
    matchingValidAutoCards.length > 0 &&
    typeof tx.studentAppeal?.findMany === "function"
      ? await tx.studentAppeal.findMany({
          where: {
            cardId: { in: matchingValidAutoCards.map((c) => c.id) },
            state: "REJECTED",
          },
          select: {
            cardId: true,
          },
        })
      : [];
  const rejectedAppealCardIds = new Set(rejectedAppeals.map((a) => a.cardId));

  const unreviewedValidAutoCards: AutoExcuseCardSnapshot[] = [];
  const effectiveStaffReviewedValidCards: Pick<
    AutoExcuseCardSnapshot,
    "reason"
  >[] = matchingStaffReviewedValidCards.map((card) => ({
    reason: card.reason,
  }));
  for (const card of matchingValidAutoCards) {
    if (rejectedAppealCardIds.has(card.id)) {
      effectiveStaffReviewedValidCards.push({ reason: card.reason });
    } else {
      unreviewedValidAutoCards.push({
        id: card.id,
        excuseId:
          card.excuseId ?? (card.sessionId ? `session:${card.sessionId}` : ""),
        reviewStatus: card.reviewStatus,
        reviewedById: card.reviewedById,
        reason: card.reason,
        createdAt: card.createdAt,
        hasRejectedAppeal: false,
      });
    }
  }

  const idsToInvalidate = selectAutoExcuseCardsToInvalidateOnRevocation({
    remainingExcusedCount,
    threshold,
    validAutoExcuseCards: unreviewedValidAutoCards,
    staffReviewedValidCards: effectiveStaffReviewedValidCards,
    revokedExcuseId: fallbackRevokedKey,
  });

  if (idsToInvalidate.length === 0) return 0;

  const updated = await tx.disciplinaryCard.updateMany({
    where: {
      id: { in: idsToInvalidate },
      reviewStatus: "VALID",
      reviewedById: null,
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
    filterCurrentPlanIds?: FilterCurrentSessionPlanIdsFn;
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
      filterCurrentPlanIds: params.filterCurrentPlanIds,
    });
  }

  return { cancelledCount: excuses.length, invalidatedCardCount };
}
