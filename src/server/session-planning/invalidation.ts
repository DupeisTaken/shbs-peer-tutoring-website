import { isExtraSourcePlan, extraSessionWindowStatus, EXTRA_SOURCE_GENERATION_PREFIX } from "~/lib/session-planning";
import { lockActivePlanningUsers } from "./source-locks";
import { readSessionRefreshSchedules, effectiveOfferCutoffAt } from "./refresh-boundary";
import { programDateKey } from "~/lib/program-time";
import type { TransactionDb } from "~/server/transactions";
import { getProgramTimeZone } from "~/server/program/time-zone-reader";
import { pairingEvidenceIds } from "~/server/participant-execution";
import { lockSessionPlanning, planInclude, requestInclude, INVALIDATED_SCHEDULE_FINGERPRINT } from "./core";
import { notifyPlanChange } from "./notices";
import { loadSourceEvidence, sourceIsCurrent, reconcileCohortExcuses } from "./source-currency";
import { closeRequest } from "./request-settlement";


/** Existing lifecycle writers may call this under their room fence; reads also catch stale requests. */
export async function invalidateSessionPlansForPairings(
  tx: TransactionDb,
  pairingIds: string[],
  now = new Date(),
  options: {
    prelockedUsers?: boolean;
    preserveExcuseCardsForTuteeIds?: readonly string[];
  } = {},
) {
  if (!options.prelockedUsers) {
    await lockActivePlanningUsers(tx, [], { pairingIds });
  }
  await lockSessionPlanning(tx);
  const plans = await tx.sessionPlan.findMany({
    where: {
      assignments: { some: { pairingId: { in: await pairingEvidenceIds(tx, pairingIds) } } },
      OR: [
        {
          cohorts: {
            some: {
              status: "SCHEDULED",
              startsAt: { gt: now },
              sessions: { none: {} },
            },
          },
        },
        {
          cohorts: {
            some: {
              startsAt: { gt: now },
              status: { not: "RECORDED" },
              sessions: { none: {} },
              participants: { some: { OR: [{ calendarSuppressed: true }, { tutoringPauseSuppressed: true }] } },
            },
          },
        },
        {
          requests: {
            some: { status: { in: ["PENDING", "SPLIT_REQUESTED"] } },
          },
        },
      ],
    },
    include: planInclude,
  });
  const evidence = await loadSourceEvidence(tx, plans);
  const notifiedRemovalReviewTuteeIds = new Set<string>();
  for (const plan of plans) {
    if (await sourceIsCurrent(tx, plan, false, evidence)) continue;
    const cohorts = await tx.sessionPlanCohort.findMany({
      where: {
        planId: plan.id,
        startsAt: { gt: now },
        status: { not: "RECORDED" },
        sessions: { none: {} },
        OR: [
          { status: "SCHEDULED" },
          { participants: { some: { OR: [{ calendarSuppressed: true }, { tutoringPauseSuppressed: true }] } } },
        ],
      },
    });
    for (const cohort of cohorts) {
      const cancelled = await tx.sessionPlanCohort.update({
        where: { id: cohort.id },
        data: {
          status: "CANCELLED",
          sourceInvalidated: false,
          version: { increment: 1 },
        },
      });
      await tx.sessionPlanParticipant.updateMany({
        where: { cohortId: cohort.id },
        data: {
          status: "CANCELLED",
          calendarSuppressed: false,
          tutoringPauseSuppressed: false,
          version: { increment: 1 },
        },
      });
      await reconcileCohortExcuses(tx, {
        cohortId: cohort.id,
        preserveExcuseCardsForTuteeIds: options.preserveExcuseCardsForTuteeIds,
        reason: "Session cancelled because pairing membership changed.",
        now,
        notifiedRemovalReviewTuteeIds,
      });
      await notifyPlanChange(tx, plan, cancelled, "cancelled");
    }
    const requests = await tx.sessionPlanningRequest.findMany({
      where: {
        planId: plan.id,
        status: { in: ["PENDING", "SPLIT_REQUESTED"] },
      },
      include: requestInclude,
    });
    if (isExtraSourcePlan(plan) && requests.length > 0) {
      await tx.sessionPlanCohort.updateMany({
        where: { planId: plan.id, sourceInvalidated: false },
        data: { sourceInvalidated: true, version: { increment: 1 } },
      });
    }
    for (const request of requests)
      await closeRequest(tx, request, "STALE", "stale", now);
    if (plan.kind === "REGULAR" && cohorts.length > 0) {
      const retainedCohorts = await tx.sessionPlanCohort.count({
        where: {
          planId: plan.id,
          OR: [
            { startsAt: { lte: now } },
            { status: { in: ["SCHEDULED", "RECORDED"] } },
            { sessions: { some: {} } },
          ],
        },
      });
      if (retainedCohorts === 0)
        await tx.sessionPlan.update({
          where: { id: plan.id },
          data: { sourceScheduleFingerprint: INVALIDATED_SCHEDULE_FINGERPRINT },
        });
    }
  }
}


/**
 * Reconcile open scheduling requests after a term's endDate is tightened.
 * Any PENDING request whose current offer falls after `endDateKey` can no
 * longer be confirmed (`validateTarget` rejects dates past `Term.endDate`), so
 * close it as STALE immediately and release any orphaned `extra-source:` anchor
 * cohort while preserving already-started/recorded sessions.
 */
export async function reconcilePendingRequestsAfterTermEnd(
  tx: TransactionDb,
  termId: string,
  endDateKey: string | null,
  now = new Date(),
): Promise<{
  staleRequestsClosed: number;
  futureScheduledAfterEndDate: number;
}> {
  if (!endDateKey) {
    return { staleRequestsClosed: 0, futureScheduledAfterEndDate: 0 };
  }
  const timeZone = await getProgramTimeZone(tx);
  const today = programDateKey(now, timeZone);
  const refreshSchedules = await readSessionRefreshSchedules(tx);
  const termRefresh = refreshSchedules.get(termId);
  const termEndPassed = !extraSessionWindowStatus({
    today,
    termStartDate: null,
    termEndDate: endDateKey,
    refreshExecuteAt: null,
    now,
    timeZone,
  }).allowed;

  const openRequests = await tx.sessionPlanningRequest.findMany({
    where: {
      status: { in: ["PENDING", "SPLIT_REQUESTED"] },
      kind: { not: "CANCEL" },
      plan: { termId },
    },
    include: requestInclude,
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
  });
  let staleRequestsClosed = 0;
  for (const request of openRequests) {
    if (request.status === "SPLIT_REQUESTED") {
      if (!termEndPassed) continue;
      await closeRequest(tx, request, "STALE", "stale", now);
      staleRequestsClosed += 1;
      continue;
    }
    const offer = request.offers.find(
      (row) => row.id === request.currentOfferId,
    );
    if (!offer || offer.date <= endDateKey) continue;
    const source = await tx.sessionPlanCohort.findUnique({
      where: { id: request.cohortId },
      select: { startsAt: true },
    });
    const cutoffAt = effectiveOfferCutoffAt(
      offer.cutoffAt,
      offer.startsAt,
      source?.startsAt ?? offer.startsAt,
    );
    if (cutoffAt <= now) {
      await closeRequest(tx, request, "EXPIRED", "deadline_missed", now);
      continue;
    }
    await closeRequest(tx, request, "STALE", "stale", now);
    staleRequestsClosed += 1;
  }
  const futureScheduledAfterEndDate = await tx.sessionPlanCohort.count({
    where: {
      status: "SCHEDULED",
      refreshSuppressed: false,
      sourceInvalidated: false,
      startsAt: { gt: now },
      date: { gt: endDateKey },
      ...(termRefresh?.state === "SCHEDULED"
        ? { endsAt: { lte: termRefresh.executeAt } }
        : {}),
      participants: { some: { status: "SCHEDULED" } },
      plan: {
        termId,
        NOT: {
          generationKey: { startsWith: EXTRA_SOURCE_GENERATION_PREFIX },
        },
      },
    },
  });
  return { staleRequestsClosed, futureScheduledAfterEndDate };
}
