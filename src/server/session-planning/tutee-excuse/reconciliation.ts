import {
  filterPlanSubjectsForTutees,
  isEffectiveTuteeExcuse,
} from "~/lib/tutee-excuse";
import type {
  SessionTutorStatus,
  TuteeAttendanceStatus,
} from "~/lib/service-hours";
import { notificationInAppEvent } from "~/lib/notification-details";
import { notificationInstant } from "~/lib/notification-facts";
import { notifyUsers } from "~/server/notifications/core";
import { getProgramTimeZone } from "~/server/program/time-zone-reader";
import {
  executionParticipantId,
  executionSourceIds,
} from "~/server/participant-execution";
import type { TransactionDb } from "~/server/transactions";
import { notificationTuteeRecipients } from "../notification-recipients";
import type { SessionRefreshSchedule } from "../refresh-boundary";
import {
  reconcileCohortExcusesOnLifecycleChange as reconcileCohortExcusesOnLifecycleChangeBase,
  reconcileExcuseAutoRedCardOnRevocation as reconcileExcuseAutoRedCardOnRevocationBase,
} from "../tutee-excuse-reconciliation";
import { filterCurrentSessionPlanIds } from "../source-currency";
import { maybeAwardExcuseRedCard } from "./red-cards";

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
