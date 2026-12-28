import {
  formatExcuseAutoRedCardReason,
  parseExcuseAutoRedCardReason,
  planExcuseAutoRedCard,
  type AutoExcuseCardSnapshot,
} from "~/lib/tutee-excuse";
import { notificationInAppEvent } from "~/lib/notification-details";
import { notifyUsers } from "~/server/notifications/core";
import { getFeatures } from "~/server/program/features";
import { getProgramTimingSettings } from "~/server/program/timing-settings-reader";
import {
  executionParticipantId,
  executionSourceIds,
} from "~/server/participant-execution";
import { syncPunishmentRemoval } from "~/server/discipline/removal";
import type { TransactionDb } from "~/server/transactions";
import { notificationTuteeRecipients } from "../notification-recipients";
import type { SessionRefreshSchedule } from "../refresh-boundary";
import { countTuteeEffectiveExcusedAbsences as countTuteeEffectiveExcusedAbsencesBase } from "../tutee-excuse-reconciliation";
import { filterCurrentSessionPlanIds } from "../source-currency";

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
export async function readAutoExcuseCardSnapshots(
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
