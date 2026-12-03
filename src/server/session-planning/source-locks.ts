import type { TransactionDb } from "~/server/transactions";

export type PlanningSource = {
  tutorId: string;
  tuteeIds: readonly string[];
  pairingIds: readonly string[];
};

/** Lock all active-term planning participants' User rows (plus any explicit actor IDs)
 * in sorted ascending order BEFORE acquiring planned-room-schedule / session-planning,
 * preserving the canonical User -> planned-room-schedule -> session-planning lock DAG. */
export async function lockActivePlanningUsers(
  tx: TransactionDb,
  extraUserIds: readonly string[] = [],
  options?: { nowait?: boolean; pairingIds?: readonly string[] },
): Promise<void> {
  const collected = new Set<string>(extraUserIds);
  if (typeof tx.pairing?.findMany === "function") {
    const pairings = await tx.pairing.findMany({
      where: options?.pairingIds?.length
        ? {
            OR: [
              { term: { active: true } },
              { id: { in: [...options.pairingIds] } },
            ],
          }
        : { term: { active: true } },
      select: { tutorId: true, tutees: { select: { tuteeId: true } } },
    });
    const tutorIds = [...new Set(pairings.map((p) => p.tutorId))];
    const tuteeIds = [
      ...new Set(pairings.flatMap((p) => p.tutees.map((t) => t.tuteeId))),
    ];
    if (
      tuteeIds.length &&
      typeof tx.studentProfileOwnership?.findMany === "function"
    ) {
      const owners = await tx.studentProfileOwnership.findMany({
        where: { tuteeId: { in: tuteeIds } },
        select: { userId: true },
      });
      for (const row of owners) collected.add(row.userId);
    }
    if (
      (tutorIds.length || tuteeIds.length) &&
      typeof tx.user?.findMany === "function"
    ) {
      const linked = await tx.user.findMany({
        where: {
          OR: [
            ...(tutorIds.length ? [{ tutorId: { in: tutorIds } }] : []),
            ...(tuteeIds.length ? [{ studentId: { in: tuteeIds } }] : []),
          ],
        },
        select: { id: true },
      });
      for (const row of linked) collected.add(row.id);
    }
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
