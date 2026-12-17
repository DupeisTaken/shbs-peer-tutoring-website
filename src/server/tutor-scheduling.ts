import { supersededPairingIds } from "./participant-execution";
import { TRPCError } from "@trpc/server";
import { pairingGroupEligibility } from "~/lib/pairing-group-eligibility";
import {
  findTutorScheduleConflict,
  type TutorPlannedSchedule,
} from "~/lib/planned-scheduling";
import { lockPlannedRoomSchedule } from "~/server/room-bookings";
import type { TransactionDb } from "~/server/transactions";
import { assertSessionPlanningWeeklyAvailable } from "~/server/session-planning";

type PlannedTutorWrite = TutorPlannedSchedule & {
  preservedPlanIds?: readonly string[];
  id?: string;
  excludePairingIds?: readonly string[];
  tuteeIds?: readonly string[];
  effectiveFrom?: string | null;
};

export type ParticipantIdentityMaps = {
  tutor: ReadonlyMap<string, string>;
  tutee: ReadonlyMap<string, string>;
};

export type ParticipantPlannedSchedule = TutorPlannedSchedule & {
  id: string;
  tuteeIds?: readonly string[];
};

/** Canonical participant keys for one weekly schedule unit, joining dual-role
 * tutor/tutee profiles that belong to the same User when identity maps are supplied. */
export function scheduleParticipantKeys(
  schedule: { tutorId: string; tuteeIds?: readonly string[] },
  keys?: ParticipantIdentityMaps,
): Set<string> {
  const result = new Set<string>([
    keys?.tutor.get(schedule.tutorId) ?? `tutor:${schedule.tutorId}`,
  ]);
  for (const tuteeId of schedule.tuteeIds ?? []) {
    result.add(keys?.tutee.get(tuteeId) ?? `tutee:${tuteeId}`);
  }
  return result;
}

/** Find an overlapping confirmed weekly schedule sharing a tutor, a tutee, or a
 * dual-role User identity (when canonical identity maps are provided). */
export function findParticipantScheduleConflict<
  T extends ParticipantPlannedSchedule,
>(
  candidate: Omit<ParticipantPlannedSchedule, "id">,
  existing: readonly T[],
  excludeIds: readonly string[] = [],
  keys?: ParticipantIdentityMaps,
): T | undefined {
  if (!candidate.scheduleConfirmed) return undefined;
  const candidateKeys = scheduleParticipantKeys(candidate, keys);
  return existing.find((other) => {
    if (
      !other.scheduleConfirmed ||
      excludeIds.includes(other.id) ||
      other.termId !== candidate.termId ||
      other.dayOfWeek !== candidate.dayOfWeek ||
      !(candidate.startMin < other.endMin && candidate.endMin > other.startMin)
    )
      return false;
    const otherKeys = scheduleParticipantKeys(other, keys);
    for (const key of candidateKeys) {
      if (otherKeys.has(key)) return true;
    }
    return false;
  });
}

type OptionalIdentityDb = Partial<{
  user: Pick<TransactionDb["user"], "findMany">;
  tutorProfileOwnership: Pick<TransactionDb["tutorProfileOwnership"], "findMany">;
  studentProfileOwnership: Pick<
    TransactionDb["studentProfileOwnership"],
    "findMany"
  >;
  participantConsolidation: Pick<
    TransactionDb["participantConsolidation"],
    "findMany"
  >;
  pairingTutee: Pick<TransactionDb["pairingTutee"], "findMany">;
}>;

function expandConsolidationAliases(
  seedIds: readonly string[],
  rows: readonly { sourceId: string; targetId: string }[],
): string[] {
  const result = new Set(seedIds);
  if (!result.size || !rows.length) return [...result];
  const adjacency = new Map<string, string[]>();
  for (const row of rows) {
    const fwd = adjacency.get(row.sourceId) ?? [];
    fwd.push(row.targetId);
    adjacency.set(row.sourceId, fwd);
    const rev = adjacency.get(row.targetId) ?? [];
    rev.push(row.sourceId);
    adjacency.set(row.targetId, rev);
  }
  const queue = [...result];
  while (queue.length) {
    const current = queue.pop()!;
    for (const next of adjacency.get(current) ?? []) {
      if (!result.has(next)) {
        result.add(next);
        queue.push(next);
      }
    }
  }
  return [...result];
}

function asArray<T>(value: T[] | undefined | null): T[] {
  return Array.isArray(value) ? value : [];
}

function consolidationRoot(
  id: string,
  targetBySource: ReadonlyMap<string, string>,
): string {
  const visited = new Set<string>();
  let current = id;
  for (;;) {
    if (visited.has(current)) return current;
    visited.add(current);
    const next = targetBySource.get(current);
    if (!next) return current;
    current = next;
  }
}

/** Resolve all tutor/tutee profile IDs sharing canonical User or consolidation
 * identity with the given schedules, keeping direct User links authoritative over
 * retained profile ownerships and tolerating partial unit-test mock delegates. */
async function resolveParticipantScheduleScope(
  db: TransactionDb,
  seedTutorIds: readonly string[],
  seedTuteeIds: readonly string[],
): Promise<{
  tutorIds: string[];
  tuteeIds: string[];
  keys: ParticipantIdentityMaps;
}> {
  const opt = db as unknown as OptionalIdentityDb;
  let tutorIds = [...new Set(seedTutorIds.filter(Boolean))];
  let tuteeIds = [...new Set(seedTuteeIds.filter(Boolean))];

  const consolidations = asArray(
    typeof opt.participantConsolidation?.findMany === "function"
      ? await opt.participantConsolidation.findMany({
          where: { active: true },
          select: { kind: true, sourceId: true, targetId: true },
        })
      : [],
  );
  const tutorConsolidations = consolidations.filter(
    (row) => row.kind === "TUTOR",
  );
  const tuteeConsolidations = consolidations.filter(
    (row) => row.kind === "TUTEE",
  );
  tutorIds = expandConsolidationAliases(tutorIds, tutorConsolidations);
  tuteeIds = expandConsolidationAliases(tuteeIds, tuteeConsolidations);

  const tutorSet = new Set(tutorIds);
  const tuteeSet = new Set(tuteeIds);
  const tutorToUser = new Map<string, string>();
  const tuteeToUser = new Map<string, string>();

  // Direct User links take precedence over retained TutorProfileOwnership /
  // StudentProfileOwnership rows, matching session-planning/participants.ts.
  const [retainedTutorsRaw, retainedStudentsRaw, directUsersRaw] =
    await Promise.all([
      tutorIds.length &&
      typeof opt.tutorProfileOwnership?.findMany === "function"
        ? opt.tutorProfileOwnership.findMany({
            where: { tutorId: { in: tutorIds } },
            select: { tutorId: true, userId: true },
          })
        : Promise.resolve([] as Array<{ tutorId: string; userId: string }>),
      tuteeIds.length &&
      typeof opt.studentProfileOwnership?.findMany === "function"
        ? opt.studentProfileOwnership.findMany({
            where: { tuteeId: { in: tuteeIds } },
            select: { tuteeId: true, userId: true },
          })
        : Promise.resolve([] as Array<{ tuteeId: string; userId: string }>),
      (tutorIds.length || tuteeIds.length) &&
      typeof opt.user?.findMany === "function"
        ? opt.user.findMany({
            where: {
              OR: [
                ...(tutorIds.length ? [{ tutorId: { in: tutorIds } }] : []),
                ...(tuteeIds.length ? [{ studentId: { in: tuteeIds } }] : []),
              ],
            },
            select: { id: true, tutorId: true, studentId: true },
          })
        : Promise.resolve(
            [] as Array<{
              id: string;
              tutorId: string | null;
              studentId: string | null;
            }>,
          ),
    ]);
  const retainedTutors = asArray(retainedTutorsRaw);
  const retainedStudents = asArray(retainedStudentsRaw);
  const directUsers = asArray(directUsersRaw);

  // Filter defensively in JS so unit-test mocks returning unfiltered rows do not
  // link unrelated profiles. Apply retained ownership first, then overwrite with
  // authoritative direct User links BEFORE building matchedUserIds so stale
  // retained owners never leak into matchedUserIds.
  for (const row of retainedTutors) {
    if (row.tutorId && row.userId && tutorSet.has(row.tutorId)) {
      tutorToUser.set(row.tutorId, row.userId);
    }
  }
  for (const row of retainedStudents) {
    if (row.tuteeId && row.userId && tuteeSet.has(row.tuteeId)) {
      tuteeToUser.set(row.tuteeId, row.userId);
    }
  }
  const directTutorOwners = new Map<string, string>();
  const directTuteeOwners = new Map<string, string>();
  for (const row of directUsers) {
    const matchesTutor = Boolean(row.tutorId && tutorSet.has(row.tutorId));
    const matchesTutee = Boolean(row.studentId && tuteeSet.has(row.studentId));
    if (!matchesTutor && !matchesTutee) continue;
    if (row.tutorId && row.id) {
      tutorSet.add(row.tutorId);
      tutorToUser.set(row.tutorId, row.id);
      directTutorOwners.set(row.tutorId, row.id);
    }
    if (row.studentId && row.id) {
      tuteeSet.add(row.studentId);
      tuteeToUser.set(row.studentId, row.id);
      directTuteeOwners.set(row.studentId, row.id);
    }
  }
  const matchedUserIds = new Set<string>([
    ...tutorToUser.values(),
    ...tuteeToUser.values(),
  ]);

  // Expand from matched Users to all dual-role tutor/tutee profiles they own,
  // excluding retained ownership rows superseded by another User's direct link.
  if (matchedUserIds.size > 0) {
    const userIds = [...matchedUserIds];
    const [peerTutorsRaw, peerStudentsRaw, peerUsersRaw] = await Promise.all([
      typeof opt.tutorProfileOwnership?.findMany === "function"
        ? opt.tutorProfileOwnership.findMany({
            where: { userId: { in: userIds } },
            select: { tutorId: true, userId: true },
          })
        : Promise.resolve([] as Array<{ tutorId: string; userId: string }>),
      typeof opt.studentProfileOwnership?.findMany === "function"
        ? opt.studentProfileOwnership.findMany({
            where: { userId: { in: userIds } },
            select: { tuteeId: true, userId: true },
          })
        : Promise.resolve([] as Array<{ tuteeId: string; userId: string }>),
      typeof opt.user?.findMany === "function"
        ? opt.user.findMany({
            where: { id: { in: userIds } },
            select: { id: true, tutorId: true, studentId: true },
          })
        : Promise.resolve(
            [] as Array<{
              id: string;
              tutorId: string | null;
              studentId: string | null;
            }>,
          ),
    ]);
    const peerTutors = asArray(peerTutorsRaw);
    const peerStudents = asArray(peerStudentsRaw);
    const peerUsers = asArray(peerUsersRaw);
    for (const row of peerUsers) {
      if (!row.id || !matchedUserIds.has(row.id)) continue;
      if (row.tutorId) {
        tutorSet.add(row.tutorId);
        tutorToUser.set(row.tutorId, row.id);
        directTutorOwners.set(row.tutorId, row.id);
      }
      if (row.studentId) {
        tuteeSet.add(row.studentId);
        tuteeToUser.set(row.studentId, row.id);
        directTuteeOwners.set(row.studentId, row.id);
      }
    }
    const candidatePeerTutors = peerTutors.filter(
      (row) =>
        row.tutorId &&
        row.userId &&
        matchedUserIds.has(row.userId) &&
        !directTutorOwners.has(row.tutorId),
    );
    const candidatePeerStudents = peerStudents.filter(
      (row) =>
        row.tuteeId &&
        row.userId &&
        matchedUserIds.has(row.userId) &&
        !directTuteeOwners.has(row.tuteeId),
    );
    if (
      (candidatePeerTutors.length || candidatePeerStudents.length) &&
      typeof opt.user?.findMany === "function"
    ) {
      const candidateTutorIds = [
        ...new Set(candidatePeerTutors.map((row) => row.tutorId)),
      ];
      const candidateTuteeIds = [
        ...new Set(candidatePeerStudents.map((row) => row.tuteeId)),
      ];
      const candidateTutorSet = new Set(candidateTutorIds);
      const candidateTuteeSet = new Set(candidateTuteeIds);
      const reassignedUsers = asArray(
        await opt.user.findMany({
          where: {
            OR: [
              ...(candidateTutorIds.length
                ? [{ tutorId: { in: candidateTutorIds } }]
                : []),
              ...(candidateTuteeIds.length
                ? [{ studentId: { in: candidateTuteeIds } }]
                : []),
            ],
          },
          select: { id: true, tutorId: true, studentId: true },
        }),
      );
      for (const row of reassignedUsers) {
        if (!row.id) continue;
        if (row.tutorId && candidateTutorSet.has(row.tutorId)) {
          directTutorOwners.set(row.tutorId, row.id);
        }
        if (row.studentId && candidateTuteeSet.has(row.studentId)) {
          directTuteeOwners.set(row.studentId, row.id);
        }
      }
    }
    for (const row of candidatePeerTutors) {
      const directOwner = directTutorOwners.get(row.tutorId);
      if (directOwner && directOwner !== row.userId) continue;
      tutorSet.add(row.tutorId);
      if (!tutorToUser.has(row.tutorId))
        tutorToUser.set(row.tutorId, row.userId);
    }
    for (const row of candidatePeerStudents) {
      const directOwner = directTuteeOwners.get(row.tuteeId);
      if (directOwner && directOwner !== row.userId) continue;
      tuteeSet.add(row.tuteeId);
      if (!tuteeToUser.has(row.tuteeId))
        tuteeToUser.set(row.tuteeId, row.userId);
    }
  }

  const expandedTutorIds = expandConsolidationAliases(
    [...tutorSet],
    tutorConsolidations,
  );
  const expandedTuteeIds = expandConsolidationAliases(
    [...tuteeSet],
    tuteeConsolidations,
  );
  const canonicalKeyMap = (
    ids: readonly string[],
    prefix: "tutor" | "tutee",
    userMap: ReadonlyMap<string, string>,
    consolidationRows: readonly { sourceId: string; targetId: string }[],
  ) => {
    const targetBySource = new Map(
      consolidationRows.map((row) => [row.sourceId, row.targetId]),
    );
    const map = new Map<string, string>();
    for (const id of ids) {
      const root = consolidationRoot(id, targetBySource);
      const group = expandConsolidationAliases([id], consolidationRows).sort();
      const mappedUser =
        userMap.get(root) ??
        group
          .map((member) => userMap.get(member))
          .find((userId): userId is string => Boolean(userId));
      map.set(id, mappedUser ? `user:${mappedUser}` : `${prefix}:${root}`);
    }
    return map;
  };
  const keys = {
    tutor: canonicalKeyMap(
      expandedTutorIds,
      "tutor",
      tutorToUser,
      tutorConsolidations,
    ),
    tutee: canonicalKeyMap(
      expandedTuteeIds,
      "tutee",
      tuteeToUser,
      tuteeConsolidations,
    ),
  };
  return {
    tutorIds: expandedTutorIds,
    tuteeIds: expandedTuteeIds,
    keys,
  };
}

async function resolveScheduleTuteeIds(
  db: TransactionDb,
  schedule: { id?: string; tuteeIds?: readonly string[] },
  fallbackPairingIds?: readonly string[],
): Promise<readonly string[]> {
  if (schedule.tuteeIds !== undefined) return schedule.tuteeIds;
  const opt = db as unknown as OptionalIdentityDb;
  const pairingIds = [
    ...(schedule.id ? [schedule.id] : []),
    ...(fallbackPairingIds ?? []),
  ];
  if (!pairingIds.length || typeof opt.pairingTutee?.findMany !== "function")
    return [];
  const rows = asArray(
    await opt.pairingTutee.findMany({
      where: {
        pairingId: { in: pairingIds },
        tutee: { status: { not: "INACTIVE" } },
      },
      select: { tuteeId: true },
    }),
  );
  return [...new Set(rows.map((row) => row.tuteeId))];
}

/** Scheduling shares the existing period → tutor (when needed) → planned-room
 * lock order. Validate before room-mode/shortage returns: a roomless lesson still
 * occupies its tutor and active learners, and only valid explicit group members
 * share an interval. */
export async function assertTutorScheduleAvailable(
  db: TransactionDb,
  schedule: PlannedTutorWrite,
) {
  if (!schedule.scheduleConfirmed) return;
  await lockPlannedRoomSchedule(db);
  const excluded = [
    ...new Set([
      ...(schedule.excludePairingIds ?? []),
      ...(schedule.id ? [schedule.id] : []),
    ]),
  ];
  const effectiveTuteeIds = await resolveScheduleTuteeIds(db, schedule);
  const scope = await resolveParticipantScheduleScope(
    db,
    [schedule.tutorId],
    effectiveTuteeIds,
  );
  const hasExpandedParticipants =
    scope.tuteeIds.length > 0 ||
    scope.tutorIds.some((id) => id !== schedule.tutorId);

  const conflict = await db.pairing.findFirst({
    where: {
      AND: [{ id: { notIn: await supersededPairingIds(db) } }],
      ...(hasExpandedParticipants
        ? {
            OR: [
              {
                tutorId:
                  scope.tutorIds.length === 1
                    ? scope.tutorIds[0]!
                    : { in: scope.tutorIds },
              },
              ...(scope.tuteeIds.length
                ? [
                    {
                      tutees: {
                        some: {
                          tuteeId: { in: scope.tuteeIds },
                          tutee: { status: { not: "INACTIVE" as const } },
                        },
                      },
                    },
                  ]
                : []),
            ],
          }
        : { tutorId: schedule.tutorId }),
      termId: schedule.termId,
      scheduleConfirmed: true,
      dayOfWeek: schedule.dayOfWeek,
      startMin: { lt: schedule.endMin },
      endMin: { gt: schedule.startMin },
      ...(excluded.length ? { id: { notIn: excluded } } : {}),
    },
    select: { id: true, tutorId: true },
  });
  if (conflict) {
    const conflictTutorId: string | undefined = conflict.tutorId;
    throw new TRPCError({
      code: "CONFLICT",
      message:
        conflictTutorId === undefined || conflictTutorId === schedule.tutorId
          ? "This tutor already has another assigned teaching block during the selected time. Choose a different time or combine eligible assignments first."
          : "A participant in this assignment already has another overlapping weekly tutoring block during the selected time. Choose a different time.",
    });
  }
  // Validate only tutor/participant occupancy here; room availability runs after
  // room-mode resolution so an old automatic or released room never blocks a move.
  await assertSessionPlanningWeeklyAvailable(db, {
    tutorId: schedule.tutorId,
    termId: schedule.termId,
    dayOfWeek: schedule.dayOfWeek,
    startMin: schedule.startMin,
    excludePairingIds: excluded,
    tuteeIds: schedule.tuteeIds ?? effectiveTuteeIds,
    preservedPlanIds: schedule.preservedPlanIds,
    effectiveFrom: schedule.effectiveFrom,
  });
}

/** Slot propagation plans the complete final cohort before any reservations are
 * cleared. Excluding old cohort clocks alone would miss collisions within it. */
export async function assertTutorScheduleCohortAvailable(
  db: TransactionDb,
  units: readonly (PlannedTutorWrite & { memberIds: readonly string[] })[],
) {
  await lockPlannedRoomSchedule(db);
  const cohortIds = units.flatMap((unit) => [...unit.memberIds]);
  const planned = await Promise.all(
    units.map(async (unit, index) => ({
      ...unit,
      id: `cohort:${index}`,
      tuteeIds:
        unit.tuteeIds ?? (await resolveScheduleTuteeIds(db, unit, unit.memberIds)),
    })),
  );
  const confirmed = planned.filter((unit) => unit.scheduleConfirmed);
  const hasAnyTimeOverlap = confirmed.some((a, i) =>
    confirmed.some(
      (b, j) =>
        j > i &&
        a.termId === b.termId &&
        a.dayOfWeek === b.dayOfWeek &&
        a.startMin < b.endMin &&
        a.endMin > b.startMin,
    ),
  );
  const cohortScope = hasAnyTimeOverlap
    ? await resolveParticipantScheduleScope(
        db,
        confirmed.map((unit) => unit.tutorId),
        confirmed.flatMap((unit) => [...unit.tuteeIds]),
      )
    : undefined;
  for (const candidate of planned) {
    if (findTutorScheduleConflict(candidate, planned, [candidate.id]))
      throw new TRPCError({
        code: "CONFLICT",
        message:
          "That slot would overlap two independent teaching blocks for the same tutor in one program period.",
      });
    if (
      cohortScope &&
      findParticipantScheduleConflict(
        candidate,
        planned,
        [candidate.id],
        cohortScope.keys,
      )
    )
      throw new TRPCError({
        code: "CONFLICT",
        message:
          "That slot would overlap two independent tutoring blocks for the same participant in one program period.",
      });
  }
  for (const candidate of planned) {
    await assertTutorScheduleAvailable(db, {
      ...candidate,
      id: undefined,
      excludePairingIds: cohortIds,
    });
  }
}

type GroupChange = {
  pairingIds?: string[];
  tuteeIds?: string[];
  removePairingIds?: string[];
  removeTuteeIds?: string[];
  activateTuteeIds?: string[];
  replacement?: {
    id: string;
    subject: string;
    tuteeIds: string[];
    detach: boolean;
  };
};

/** Deliberate management edits must preserve an eligible group, or explicitly
 * split it first. Mandatory departures/discipline use their existing lifecycle:
 * projections flag the resulting group for repair without blocking departure. */
export async function assertPairingGroupsRemainEligible(
  db: TransactionDb,
  change: GroupChange,
) {
  await lockPlannedRoomSchedule(db);
  const pairingIds = [
    ...(change.pairingIds ?? []),
    ...(change.removePairingIds ?? []),
    ...(change.replacement ? [change.replacement.id] : []),
  ];
  const tuteeIds = [
    ...(change.tuteeIds ?? []),
    ...(change.removeTuteeIds ?? []),
    ...(change.activateTuteeIds ?? []),
  ];
  const affected = await db.pairing.findMany({
    where: {
        AND: [{ id: { notIn: await supersededPairingIds(db) } }],
      groupId: { not: null },
      term: { active: true },
      OR: [
        { id: { in: pairingIds } },
        { tutees: { some: { tuteeId: { in: tuteeIds } } } },
      ],
    },
    select: { groupId: true },
  });
  const groupIds = [
    ...new Set(affected.flatMap((row) => (row.groupId ? [row.groupId] : []))),
  ];
  if (!groupIds.length) return;
  const members = await db.pairing.findMany({
    where: {
        AND: [{ id: { notIn: await supersededPairingIds(db) } }], groupId: { in: groupIds } },
    select: {
      id: true,
      groupId: true,
      subject: true,
      tutees: {
        where: {
          OR: [
            { tutee: { status: { not: "INACTIVE" } } },
            { tuteeId: { in: change.activateTuteeIds ?? [] } },
          ],
        },
        select: { tuteeId: true },
      },
    },
  });
  const removedPairings = new Set(change.removePairingIds);
  const removedTutees = new Set(change.removeTuteeIds);
  for (const groupId of groupIds) {
    const prospective = members
      .filter(
        (row) =>
          row.groupId === groupId &&
          !removedPairings.has(row.id) &&
          !(change.replacement?.id === row.id && change.replacement.detach),
      )
      .map((row) => {
        const replacement =
          change.replacement?.id === row.id ? change.replacement : undefined;
        return {
          id: row.id,
          subject: replacement?.subject ?? row.subject,
          tutees: (
            replacement?.tuteeIds.map((tuteeId) => ({ tuteeId })) ?? row.tutees
          ).filter((row) => !removedTutees.has(row.tuteeId)),
        };
      });
    if (!pairingGroupEligibility(prospective).eligible)
      throw new TRPCError({
        code: "BAD_REQUEST",
        message:
          "This change would leave a combined group with incomplete student and subject coverage. Repair or split the group before editing its assignments.",
      });
  }
}

export type PairingGroupMemberTransition =
  | { action: "keep"; primaryPairingId: string }
  | { action: "reassign"; primaryPairingId: string }
  | { action: "dissolve"; detachPairingIds: string[] };

/**
 * Pure primary re-election / dissolution resolver after a member is detached or
 * deleted from a PairingGroup:
 * - Fewer than 2 remaining live members cannot form a valid combined group
 *   (`pairingGroupEligibility` requires 2..6), so the group dissolves and any
 *   lone remaining member detaches to standalone.
 * - With 2+ remaining live members, preserve `currentPrimaryPairingId` if it is
 *   still a live member; otherwise deterministically elect the lexicographically
 *   lowest remaining live member ID (matching `roomUnitMembers` tie-breaking).
 */
export function resolvePairingGroupPrimaryAfterRemoval(
  currentPrimaryPairingId: string,
  remainingLiveMemberIds: readonly string[],
): PairingGroupMemberTransition {
  const uniqueSorted = [...new Set(remainingLiveMemberIds)].sort((a, b) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  if (uniqueSorted.length < 2) {
    return { action: "dissolve", detachPairingIds: uniqueSorted };
  }
  if (uniqueSorted.includes(currentPrimaryPairingId)) {
    return { action: "keep", primaryPairingId: currentPrimaryPairingId };
  }
  return { action: "reassign", primaryPairingId: uniqueSorted[0]! };
}

/**
 * Atomically reconcile a PairingGroup's `primaryPairingId` (or dissolve an
 * under-sized remnant) after one of its members is detached or deleted.
 * Caller holds `lockPlannedRoomSchedule(db)` (or `lockSessionPlanning(db)`).
 */
export async function reconcilePairingGroupAfterMemberRemoval(
  db: TransactionDb,
  groupId: string | null | undefined,
): Promise<PairingGroupMemberTransition | null> {
  if (!groupId) return null;
  const group = await db.pairingGroup.findUnique({
    where: { id: groupId },
    select: { id: true, primaryPairingId: true },
  });
  if (!group) return null;
  const superseded = await supersededPairingIds(db);
  const remaining = await db.pairing.findMany({
    where: {
      groupId,
      ...(superseded.length ? { id: { notIn: superseded } } : {}),
    },
    select: { id: true },
    orderBy: { id: "asc" },
  });
  const transition = resolvePairingGroupPrimaryAfterRemoval(
    group.primaryPairingId,
    remaining.map((row) => row.id),
  );
  if (transition.action === "dissolve") {
    if (transition.detachPairingIds.length > 0) {
      await db.pairing.updateMany({
        where: { id: { in: transition.detachPairingIds }, groupId },
        data: { groupId: null, roomVersion: { increment: 1 } },
      });
    }
    await db.pairingGroup.deleteMany({
      where: { id: groupId, pairings: { none: {} } },
    });
  } else if (transition.action === "reassign") {
    await db.pairingGroup.update({
      where: { id: groupId },
      data: { primaryPairingId: transition.primaryPairingId },
    });
  }
  return transition;
}
