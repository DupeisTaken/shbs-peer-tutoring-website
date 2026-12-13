import type { TransactionDb } from "~/server/transactions";
import { pairingEvidenceIds } from "~/server/participant-execution";

export type PlanningSource = {
  tutorId: string;
  tuteeIds: readonly string[];
  pairingIds: readonly string[];
};

function asArray<T>(value: T[] | undefined | null): T[] {
  return Array.isArray(value) ? value : [];
}

/** Lock all active-term planning participants' User rows (including transferred
 * execution tutors, participants, and response owners, plus any explicit actor IDs)
 * in sorted ascending order BEFORE acquiring planned-room-schedule / session-planning,
 * preserving the canonical User -> planned-room-schedule -> session-planning lock DAG. */
export async function lockActivePlanningUsers(
  tx: TransactionDb,
  extraUserIds: readonly string[] = [],
  options?: { nowait?: boolean; pairingIds?: readonly string[] },
): Promise<void> {
  const collected = new Set<string>(extraUserIds);
  const tutorIdSet = new Set<string>();
  const tuteeIdSet = new Set<string>();

  if (typeof tx.pairing?.findMany === "function") {
    const pairings = asArray(
      await tx.pairing.findMany({
        where: options?.pairingIds?.length
          ? {
              OR: [
                { term: { active: true } },
                { id: { in: [...options.pairingIds] } },
              ],
            }
          : { term: { active: true } },
        select: { tutorId: true, tutees: { select: { tuteeId: true } } },
      }),
    );
    for (const pairing of pairings) {
      tutorIdSet.add(pairing.tutorId);
      for (const member of pairing.tutees) tuteeIdSet.add(member.tuteeId);
    }
  }

  // Also pre-lock Users backing transferred execution projections so
  // transferredPlanIsCurrent and response handlers never lock User FOR SHARE
  // after lockSessionPlanning. Fast-path when no transfer rows exist.
  const [planExecutionsRaw, participantExecutionsRaw, responseExecutionsRaw] =
    await Promise.all([
      typeof tx.sessionPlanExecution?.findMany === "function"
        ? tx.sessionPlanExecution.findMany({
            select: { planId: true, tutorId: true },
          })
        : Promise.resolve([] as Array<{ planId: string; tutorId: string }>),
      typeof tx.sessionParticipantExecution?.findMany === "function"
        ? tx.sessionParticipantExecution.findMany({
            select: { participantId: true, tuteeId: true },
          })
        : Promise.resolve([] as Array<{ participantId: string; tuteeId: string }>),
      typeof tx.sessionResponseExecution?.findMany === "function"
        ? tx.sessionResponseExecution.findMany({
            select: { responseId: true, userId: true },
          })
        : Promise.resolve([] as Array<{ responseId: string; userId: string }>),
    ]);
  const planExecutions = asArray(planExecutionsRaw);
  const participantExecutions = asArray(participantExecutionsRaw);
  const responseExecutions = asArray(responseExecutionsRaw);

  if (
    planExecutions.length ||
    participantExecutions.length ||
    responseExecutions.length
  ) {
    const evidencePairingIds = options?.pairingIds?.length
      ? typeof tx.pairingExecutionSuccessor?.findMany === "function"
        ? await pairingEvidenceIds(tx, options.pairingIds)
        : [...options.pairingIds]
      : [];
    const planScope = evidencePairingIds.length
      ? {
          OR: [
            { term: { active: true } },
            {
              assignments: {
                some: { pairingId: { in: evidencePairingIds } },
              },
            },
          ],
        }
      : { term: { active: true } };

    if (planExecutions.length) {
      if (typeof tx.sessionPlan?.findMany === "function") {
        const activePlans = asArray(
          await tx.sessionPlan.findMany({
            where: {
              id: { in: [...new Set(planExecutions.map((row) => row.planId))] },
              ...planScope,
            },
            select: { id: true },
          }),
        );
        const activePlanIds = new Set(activePlans.map((plan) => plan.id));
        for (const row of planExecutions) {
          if (activePlanIds.has(row.planId)) tutorIdSet.add(row.tutorId);
        }
      } else {
        for (const row of planExecutions) tutorIdSet.add(row.tutorId);
      }
    }

    if (participantExecutions.length) {
      if (typeof tx.sessionPlanParticipant?.findMany === "function") {
        const activeParticipants = asArray(
          await tx.sessionPlanParticipant.findMany({
            where: {
              id: {
                in: [
                  ...new Set(
                    participantExecutions.map((row) => row.participantId),
                  ),
                ],
              },
              plan: planScope,
            },
            select: { id: true },
          }),
        );
        const activeParticipantIds = new Set(
          activeParticipants.map((row) => row.id),
        );
        for (const row of participantExecutions) {
          if (activeParticipantIds.has(row.participantId)) {
            tuteeIdSet.add(row.tuteeId);
          }
        }
      } else {
        for (const row of participantExecutions) tuteeIdSet.add(row.tuteeId);
      }
    }

    if (responseExecutions.length) {
      if (typeof tx.sessionPlanningResponse?.findMany === "function") {
        const activeResponses = asArray(
          await tx.sessionPlanningResponse.findMany({
            where: {
              id: {
                in: [
                  ...new Set(responseExecutions.map((row) => row.responseId)),
                ],
              },
              offer: { request: { plan: planScope } },
            },
            select: { id: true },
          }),
        );
        const activeResponseIds = new Set(activeResponses.map((row) => row.id));
        for (const row of responseExecutions) {
          if (activeResponseIds.has(row.responseId)) collected.add(row.userId);
        }
      } else {
        for (const row of responseExecutions) collected.add(row.userId);
      }
    }
  }

  const tutorIds = [...tutorIdSet];
  const tuteeIds = [...tuteeIdSet];
  if (
    tuteeIds.length &&
    typeof tx.studentProfileOwnership?.findMany === "function"
  ) {
    const owners = asArray(
      await tx.studentProfileOwnership.findMany({
        where: { tuteeId: { in: tuteeIds } },
        select: { userId: true },
      }),
    );
    for (const row of owners) collected.add(row.userId);
  }
  if (
    (tutorIds.length || tuteeIds.length) &&
    typeof tx.user?.findMany === "function"
  ) {
    const linked = asArray(
      await tx.user.findMany({
        where: {
          OR: [
            ...(tutorIds.length ? [{ tutorId: { in: tutorIds } }] : []),
            ...(tuteeIds.length ? [{ studentId: { in: tuteeIds } }] : []),
          ],
        },
        select: { id: true },
      }),
    );
    for (const row of linked) collected.add(row.id);
  }

  const userIds = [...collected].sort();
  if (!userIds.length) return;
  if (options?.nowait) {
    await tx.$queryRaw`SELECT id FROM "User" WHERE id=ANY(${userIds}::text[]) ORDER BY id FOR SHARE NOWAIT`;
  } else {
    await tx.$queryRaw`SELECT id FROM "User" WHERE id=ANY(${userIds}::text[]) ORDER BY id FOR SHARE`;
  }
}

/** Batch the existing source fence in one globally ordered pass. This only locks:
 * callers must re-read source evidence after waiting, before deciding authority.
 * Neither ownership discovery nor a successful lock is an eligibility snapshot.
 */
export async function lockPlanningSources(
  tx: TransactionDb,
  sources: readonly PlanningSource[],
  options?: { skipUserLock?: boolean },
): Promise<void> {
  if (!sources.length) return;
  const tutorIds = [...new Set(sources.map((source) => source.tutorId))].sort();
  const tuteeIds = [
    ...new Set(sources.flatMap((source) => source.tuteeIds)),
  ].sort();
  const pairingIds = [
    ...new Set(sources.flatMap((source) => source.pairingIds)),
  ].sort();
  if (!options?.skipUserLock) {
    // Lock retained owners as well as directly attached accounts, just as the
    // isolated source checker does; a retained owner never suppresses a live link.
    const owners = await tx.studentProfileOwnership.findMany({
      where: { tuteeId: { in: tuteeIds } },
      select: { userId: true },
    });
    const linked = await tx.user.findMany({
      where: {
        OR: [{ tutorId: { in: tutorIds } }, { studentId: { in: tuteeIds } }],
      },
      select: { id: true },
    });
    const userIds = [
      ...new Set([
        ...owners.map((row) => row.userId),
        ...linked.map((row) => row.id),
      ]),
    ].sort();

    await tx.$queryRaw`SELECT id FROM "User" WHERE id=ANY(${userIds}::text[]) ORDER BY id FOR SHARE`;
  }
  await tx.$queryRaw`SELECT id FROM "Tutor" WHERE id=ANY(${tutorIds}::text[]) ORDER BY id FOR SHARE`;
  await tx.$queryRaw`SELECT id FROM "Tutee" WHERE id=ANY(${tuteeIds}::text[]) ORDER BY id FOR SHARE`;
  // Parent UPDATE locks fence new FK roster joins; SHARE on current joins fences
  // removal. Keep this order/strength identical to isolated source verification.
  await tx.$queryRaw`SELECT id FROM "Pairing" WHERE id=ANY(${pairingIds}::text[]) ORDER BY id FOR UPDATE`;
  await tx.$queryRaw`SELECT "pairingId","tuteeId" FROM "PairingTutee" WHERE "pairingId"=ANY(${pairingIds}::text[]) ORDER BY "pairingId","tuteeId" FOR SHARE`;
}
