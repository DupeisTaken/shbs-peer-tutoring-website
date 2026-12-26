import type { Prisma } from "../../../generated/prisma";
import { isExtraSourcePlan } from "~/lib/session-planning";
import {
  effectiveOfferCutoffAt,
  sessionExceedsRefresh,
  sessionRefreshSuppressed,
  type SessionRefreshSchedule,
} from "~/server/session-planning/refresh-boundary";
import type { DomainDb } from "~/server/transactions";

export function dateInWeek(
  date: string | null | undefined,
  weekStartDate: string,
  weekEndDate: string,
): boolean {
  return Boolean(date && date >= weekStartDate && date <= weekEndDate);
}

/**
 * Count actionable pending reschedule requests, split requests, and tutor
 * suggestions touching the target week for the given user.
 */
export async function countPendingReschedules(
  client: DomainDb,
  userId: string,
  activeTutorId: string | null,
  activeTuteeIds: readonly string[],
  execPlanIds: readonly string[],
  weekStartDate: string,
  weekEndDate: string,
  refreshSchedules: ReadonlyMap<string, SessionRefreshSchedule>,
  now: Date,
): Promise<number> {
  if (typeof client.sessionPlanningRequest?.findMany !== "function") {
    return 0;
  }

  const activeTuteeIdSet = new Set(activeTuteeIds);

  const transferredResponses =
    typeof client.sessionResponseExecution?.findMany === "function"
      ? await client.sessionResponseExecution.findMany({
          where: { userId },
          select: { responseId: true },
        })
      : [];
  const transferredResponseIds = transferredResponses.map(
    (row) => row.responseId,
  );

  const requestOr: Prisma.SessionPlanningRequestWhereInput[] = [
    {
      status: "PENDING",
      offers: {
        some: {
          responses: {
            some: {
              state: "PENDING",
              ...(transferredResponseIds.length > 0
                ? {
                    OR: [
                      { actorUserId: userId },
                      { id: { in: transferredResponseIds } },
                    ],
                  }
                : { actorUserId: userId }),
            },
          },
        },
      },
    },
  ];
  if (activeTutorId) {
    requestOr.push({
      status: "SPLIT_REQUESTED",
      plan:
        execPlanIds.length > 0
          ? {
              OR: [
                { tutorId: activeTutorId },
                { id: { in: [...execPlanIds] } },
              ],
            }
          : { tutorId: activeTutorId },
    });
  }

  const candidateRequests = await client.sessionPlanningRequest.findMany({
    where: { OR: requestOr },
    select: {
      id: true,
      kind: true,
      status: true,
      cohortId: true,
      currentOfferId: true,
      plan: {
        select: {
          id: true,
          tutorId: true,
          originalDate: true,
          termId: true,
          participants: { select: { id: true, tuteeId: true } },
        },
      },
      offers: {
        select: {
          id: true,
          date: true,
          startsAt: true,
          endsAt: true,
          cutoffAt: true,
          responses: {
            where: { state: "PENDING" },
            select: {
              id: true,
              actorKey: true,
              actorUserId: true,
              deadline: true,
            },
          },
        },
      },
    },
  });

  const candidateSuggestions =
    activeTutorId &&
    typeof client.sessionPlanningSuggestion?.findMany === "function"
      ? await client.sessionPlanningSuggestion.findMany({
          where: {
            usedAt: null,
            plan:
              execPlanIds.length > 0
                ? {
                    OR: [
                      { tutorId: activeTutorId },
                      { id: { in: [...execPlanIds] } },
                    ],
                  }
                : { tutorId: activeTutorId },
          },
          select: {
            id: true,
            planId: true,
            cohortId: true,
            sourceVersion: true,
            date: true,
            plan: {
              select: { tutorId: true, originalDate: true, termId: true },
            },
          },
        })
      : [];

  if (candidateRequests.length === 0 && candidateSuggestions.length === 0) {
    return 0;
  }

  const cohortIds = [
    ...new Set([
      ...candidateRequests.map((req) => req.cohortId),
      ...candidateSuggestions.map((sug) => sug.cohortId),
    ]),
  ];
  const planIds = [
    ...new Set([
      ...candidateRequests.map((req) => req.plan.id),
      ...candidateSuggestions.map((sug) => sug.planId),
    ]),
  ];
  const currentResponseIds = candidateRequests.flatMap((req) => {
    if (req.status !== "PENDING" || !req.currentOfferId) return [];
    const currentOffer = req.offers.find(
      (offer) => offer.id === req.currentOfferId,
    );
    return currentOffer ? currentOffer.responses.map((res) => res.id) : [];
  });
  const requestParticipantIds = [
    ...new Set(
      candidateRequests.flatMap((req) =>
        (req.plan.participants ?? []).map((participant) => participant.id),
      ),
    ),
  ];

  const [cohorts, planExecutions, responseExecutions, participantExecutions] =
    await Promise.all([
      cohortIds.length > 0
        ? client.sessionPlanCohort.findMany({
            where: { id: { in: cohortIds } },
            select: {
              id: true,
              date: true,
              startsAt: true,
              endsAt: true,
              status: true,
              version: true,
              sourceInvalidated: true,
              refreshSuppressed: true,
              plan: { select: { termId: true, generationKey: true } },
            },
          })
        : Promise.resolve([]),
      planIds.length > 0 &&
      typeof client.sessionPlanExecution?.findMany === "function"
        ? client.sessionPlanExecution.findMany({
            where: { planId: { in: planIds } },
            select: { planId: true, tutorId: true },
          })
        : Promise.resolve([]),
      currentResponseIds.length > 0 &&
      typeof client.sessionResponseExecution?.findMany === "function"
        ? client.sessionResponseExecution.findMany({
            where: { responseId: { in: currentResponseIds } },
            select: {
              responseId: true,
              userId: true,
              profileKind: true,
              profileId: true,
            },
          })
        : Promise.resolve([]),
      requestParticipantIds.length > 0 &&
      typeof client.sessionParticipantExecution?.findMany === "function"
        ? client.sessionParticipantExecution.findMany({
            where: { participantId: { in: requestParticipantIds } },
            select: { participantId: true, tuteeId: true },
          })
        : Promise.resolve([]),
    ]);

  const cohortById = new Map(cohorts.map((row) => [row.id, row]));
  const planTutorById = new Map(
    planExecutions.map((row) => [row.planId, row.tutorId]),
  );
  const responseExecById = new Map(
    responseExecutions.map((row) => [row.responseId, row]),
  );
  const participantTuteeById = new Map(
    participantExecutions.map((row) => [row.participantId, row.tuteeId]),
  );

  // Lazy-load active TUTEE consolidations only if a candidate tutee response
  // references a source profile ID not directly in activeTuteeIdSet.
  let consolidatedTuteeTargetBySource: Map<string, string> | null = null;
  const resolveConsolidatedTuteeId = async (id: string): Promise<string> => {
    if (activeTuteeIdSet.has(id) || activeTuteeIdSet.size === 0) return id;
    if (consolidatedTuteeTargetBySource === null) {
      const rows =
        typeof client.participantConsolidation?.findMany === "function"
          ? await client.participantConsolidation.findMany({
              where: { kind: "TUTEE", active: true },
              select: { sourceId: true, targetId: true },
            })
          : [];
      consolidatedTuteeTargetBySource = new Map(
        rows.map((row) => [row.sourceId, row.targetId]),
      );
    }
    const visited = new Set<string>();
    let current = id;
    while (!visited.has(current)) {
      visited.add(current);
      const next = consolidatedTuteeTargetBySource.get(current);
      if (!next) return current;
      current = next;
    }
    return current;
  };

  let count = 0;

  for (const req of candidateRequests) {
    const cohort = cohortById.get(req.cohortId);
    const isExtraSourceAnchor =
      req.kind === "EXTRA" && isExtraSourcePlan(cohort?.plan);
    if (
      !cohort ||
      (cohort.status !== "SCHEDULED" && !isExtraSourceAnchor) ||
      cohort.sourceInvalidated ||
      cohort.refreshSuppressed ||
      cohort.startsAt <= now
    ) {
      continue;
    }
    const termId = cohort.plan?.termId ?? req.plan.termId;
    const refreshSchedule = termId ? refreshSchedules.get(termId) : undefined;
    if (sessionRefreshSuppressed(cohort, refreshSchedule, now)) {
      continue;
    }

    const currentOffer = req.currentOfferId
      ? req.offers.find((offer) => offer.id === req.currentOfferId)
      : undefined;
    const touchesWeek = isExtraSourceAnchor
      ? dateInWeek(currentOffer?.date ?? cohort.date, weekStartDate, weekEndDate)
      : dateInWeek(req.plan.originalDate, weekStartDate, weekEndDate) ||
        dateInWeek(cohort.date, weekStartDate, weekEndDate) ||
        dateInWeek(currentOffer?.date, weekStartDate, weekEndDate);
    if (!touchesWeek) continue;

    if (req.status === "SPLIT_REQUESTED") {
      if (currentOffer && sessionExceedsRefresh(currentOffer, refreshSchedule)) {
        continue;
      }
      const effectiveTutorId =
        planTutorById.get(req.plan.id) ?? req.plan.tutorId;
      if (activeTutorId && effectiveTutorId === activeTutorId) {
        count++;
      }
      continue;
    }

    if (req.status === "PENDING" && currentOffer) {
      if (sessionExceedsRefresh(currentOffer, refreshSchedule)) {
        continue;
      }
      const effectiveCutoffAt = effectiveOfferCutoffAt(
        currentOffer.cutoffAt,
        currentOffer.startsAt,
        cohort.startsAt,
      );
      if (effectiveCutoffAt <= now) {
        continue;
      }

      let userHasPendingResponse = false;
      for (const res of currentOffer.responses) {
        if (res.deadline !== null && res.deadline <= now) {
          continue;
        }
        const exec = responseExecById.get(res.id);
        const effectiveUserId = exec?.userId ?? res.actorUserId;
        if (effectiveUserId !== userId) {
          continue;
        }
        if (exec?.profileKind && exec.profileId) {
          const kind = exec.profileKind.toLowerCase();
          if (kind === "tutor") {
            if (activeTutorId !== null && exec.profileId === activeTutorId) {
              userHasPendingResponse = true;
              break;
            }
          } else if (kind === "tutee") {
            const resolvedTuteeId = await resolveConsolidatedTuteeId(
              exec.profileId,
            );
            if (activeTuteeIdSet.has(resolvedTuteeId)) {
              userHasPendingResponse = true;
              break;
            }
          }
          continue;
        }

        if (res.actorKey.startsWith("tutor:")) {
          if (!activeTutorId) continue;
          const rawTutorId = res.actorKey.slice("tutor:".length);
          const effectiveTutorId =
            rawTutorId === req.plan.tutorId
              ? (planTutorById.get(req.plan.id) ?? rawTutorId)
              : rawTutorId;
          if (effectiveTutorId === activeTutorId) {
            userHasPendingResponse = true;
            break;
          }
        } else if (res.actorKey.startsWith("tutee:")) {
          if (activeTuteeIdSet.size === 0) continue;
          const rawTuteeId = res.actorKey.slice("tutee:".length);
          const participant = (req.plan.participants ?? []).find(
            (row) => row.tuteeId === rawTuteeId,
          );
          const mappedTuteeId = participant
            ? (participantTuteeById.get(participant.id) ?? rawTuteeId)
            : rawTuteeId;
          const resolvedTuteeId =
            await resolveConsolidatedTuteeId(mappedTuteeId);
          if (activeTuteeIdSet.has(resolvedTuteeId)) {
            userHasPendingResponse = true;
            break;
          }
        }
      }
      if (userHasPendingResponse) count++;
    }
  }

  for (const sug of candidateSuggestions) {
    const effectiveTutorId = planTutorById.get(sug.planId) ?? sug.plan.tutorId;
    if (!activeTutorId || effectiveTutorId !== activeTutorId) continue;

    const cohort = cohortById.get(sug.cohortId);
    if (
      cohort?.status !== "SCHEDULED" ||
      cohort.sourceInvalidated ||
      cohort.refreshSuppressed ||
      cohort.version !== sug.sourceVersion ||
      cohort.startsAt <= now
    ) {
      continue;
    }
    const termId = cohort.plan?.termId ?? sug.plan.termId;
    const refreshSchedule = termId ? refreshSchedules.get(termId) : undefined;
    if (sessionRefreshSuppressed(cohort, refreshSchedule, now)) {
      continue;
    }

    const touchesWeek =
      dateInWeek(sug.date, weekStartDate, weekEndDate) ||
      dateInWeek(sug.plan.originalDate, weekStartDate, weekEndDate) ||
      dateInWeek(cohort.date, weekStartDate, weekEndDate);
    if (touchesWeek) count++;
  }

  return count;
}
