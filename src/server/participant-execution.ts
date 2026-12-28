import { TRPCError } from "@trpc/server";
import type { Prisma } from "../../generated/prisma";
import type { DomainDb, TransactionDb } from "./transactions";
import { z } from "zod";
import { participantSourceRestrictions } from "./participant-source-restrictions";
import { isExtraSourcePlan } from "~/lib/session-planning";

export type ParticipantKind = "TUTOR" | "TUTEE";

/** Operational identity is explicit authority, never inferred from directory or
 * history membership. The permanent source rows remain attribution evidence. */
export async function executionParticipantId(db: DomainDb, kind: ParticipantKind, sourceId: string) {
  const visited = new Set<string>();
  let current = sourceId;
  for (;;) {
    if (visited.has(current)) throw new TRPCError({ code: "CONFLICT", message: "Participation execution needs review." });
    visited.add(current);
    const mapping = await db.participantConsolidation.findUnique({ where: { kind_sourceId: { kind, sourceId: current } } });
    if (!mapping?.active) return current;
    current = mapping.targetId;
  }
}

/** Batched equivalent of executionParticipantId: resolves every sourceId in one DB query. */
export async function executionParticipantIdsBatch(
  db: DomainDb,
  kind: ParticipantKind,
  sourceIds: readonly string[],
): Promise<Map<string, string>> {
  const uniqueIds = [...new Set(sourceIds)];
  const resolved = new Map<string, string>();
  if (!uniqueIds.length) return resolved;
  const rows = await db.participantConsolidation.findMany({
    where: { kind, active: true },
    select: { sourceId: true, targetId: true },
  });
  const targetBySource = new Map(rows.map((row) => [row.sourceId, row.targetId]));
  for (const sourceId of uniqueIds) {
    const visited = new Set<string>();
    let current = sourceId;
    for (;;) {
      if (visited.has(current))
        throw new TRPCError({ code: "CONFLICT", message: "Participation execution needs review." });
      visited.add(current);
      const next = targetBySource.get(current);
      if (!next) {
        resolved.set(sourceId, current);
        break;
      }
      current = next;
    }
  }
  return resolved;
}

/** Only used to enumerate actionable original work, never as private history access. */
export async function executionSourceIds(db: DomainDb, kind: ParticipantKind, targetId: string) {
  const byTarget = await executionSourceIdsBatch(db, kind, [targetId]);
  return byTarget.get(targetId) ?? [targetId];
}

/** Batched equivalent of executionSourceIds: resolves reverse consolidation closure in one DB query. */
export async function executionSourceIdsBatch(
  db: DomainDb,
  kind: ParticipantKind,
  targetIds: readonly string[],
): Promise<Map<string, string[]>> {
  const uniqueTargets = [...new Set(targetIds)];
  const result = new Map<string, string[]>();
  if (!uniqueTargets.length) return result;
  const rows = await db.participantConsolidation.findMany({
    where: { kind, active: true },
    select: { sourceId: true, targetId: true },
    orderBy: { sourceId: "asc" },
  });
  const sourcesByTarget = new Map<string, string[]>();
  for (const row of rows) {
    const bucket = sourcesByTarget.get(row.targetId);
    if (bucket) bucket.push(row.sourceId);
    else sourcesByTarget.set(row.targetId, [row.sourceId]);
  }
  for (const targetId of uniqueTargets) {
    const ids = new Set([targetId]);
    const queue = [targetId];
    while (queue.length) {
      const current = queue.pop()!;
      const incoming = sourcesByTarget.get(current);
      if (!incoming) continue;
      for (const sourceId of incoming) {
        if (!ids.has(sourceId)) {
          ids.add(sourceId);
          queue.push(sourceId);
        }
      }
    }
    result.set(targetId, [...ids]);
  }
  return result;
}

/** Original recurring assignments are retained for history but cease to reserve
 * current work once an exact successor commits. Keep this out of history queries. */
export async function supersededPairingIds(db: DomainDb, candidates?: string[]) {
  if (candidates?.length === 0) return [];
  const rows = await db.pairingExecutionSuccessor.findMany({
    ...(candidates ? { where: { sourcePairingId: { in: candidates } } } : {}),
    select: { sourcePairingId: true },
  });
  return rows.map((row) => row.sourcePairingId);
}

/**
 * Canonical Prisma filter identifying a surviving active-term pairing served by an
 * eligible active tutor. Used whenever a tutor stops serving or an admission/departure
 * is reversed so multi-tutor students retain ACTIVE status if and only if they still
 * have at least one non-superseded active-term pairing with an eligible tutor.
 */
export function survivingActiveTermPairingWhere(
  superseded: readonly string[],
  activeTermId?: string,
): Prisma.PairingTuteeWhereInput {
  return {
    pairing: {
      ...(superseded.length ? { id: { notIn: [...superseded] } } : {}),
      ...(activeTermId ? { termId: activeTermId } : {}),
      term: { active: true },
      tutor: {
        status: "ACTIVE",
        OR: [
          { user: null },
          {
            user: {
              role: { not: "VIEWER" },
              tutorAccessRevoked: false,
              suspendedAt: null,
              mergedIntoId: null,
              recoveryVoidedAt: null,
              OR: [
                { schoolDeparture: { is: null } },
                { schoolDeparture: { is: { reason: null } } },
              ],
            },
          },
        ],
      },
    },
  };
}

/** Pure equivalent of `survivingActiveTermPairingWhere` for invariant/property verification. */
export function isSurvivingActiveTermPairing(
  candidate: {
    pairingId: string;
    termActive: boolean;
    tutorStatus: string;
    tutorUser: {
      role: string;
      tutorAccessRevoked: boolean;
      suspendedAt: Date | null;
      mergedIntoId: string | null;
      recoveryVoidedAt: Date | null;
      schoolDepartureReason: string | null;
    } | null;
  },
  supersededIds: ReadonlySet<string>,
): boolean {
  if (!candidate.termActive) return false;
  if (supersededIds.has(candidate.pairingId)) return false;
  if (candidate.tutorStatus !== "ACTIVE") return false;
  if (!candidate.tutorUser) return true;
  const u = candidate.tutorUser;
  return (
    u.role !== "VIEWER" &&
    !u.tutorAccessRevoked &&
    u.suspendedAt === null &&
    u.mergedIntoId === null &&
    u.recoveryVoidedAt === null &&
    u.schoolDepartureReason === null
  );
}

/**
 * Canonical Prisma filter for current active tutees shown on the Dashboard's
 * Current Tutees breakdown. Excludes all INACTIVE rows (so accumulated
 * past-term archive records never distort current-term metrics) as well as
 * stale prior-term ACTIVE rows that hold no surviving pairing in `activeTermId`,
 * while retaining current-term intakes, undated staff-created ACTIVE rows, and
 * consolidated/reinstated prior-term tutees holding a live pairing in
 * `activeTermId` (note: `/admin/tutees`'s `isHistoricalTutee` only inspects
 * `status` and `intakeTermId`, and flagging request invalidity does not detach
 * active pairings, so Dashboard Active reflects live participation).
 */
export function currentActiveTuteeWhere(
  activeTermId: string | null,
  superseded: readonly string[],
): Prisma.TuteeWhereInput {
  if (!activeTermId) {
    return {
      status: "ACTIVE",
      intakeTermId: null,
    };
  }
  return {
    status: "ACTIVE",
    OR: [
      { intakeTermId: null },
      { intakeTermId: activeTermId },
      {
        pairings: {
          some: survivingActiveTermPairingWhere(superseded, activeTermId),
        },
      },
    ],
  };
}

/** Pure equivalent of `currentActiveTuteeWhere` for invariant/property verification. */
export function isCurrentActiveTutee(
  row: {
    status: string;
    intakeTermId: string | null;
    pairings: readonly {
      pairingId: string;
      termId: string;
      termActive: boolean;
      tutorStatus: string;
      tutorUser: {
        role: string;
        tutorAccessRevoked: boolean;
        suspendedAt: Date | null;
        mergedIntoId: string | null;
        recoveryVoidedAt: Date | null;
        schoolDepartureReason: string | null;
      } | null;
    }[];
  },
  activeTermId: string | null,
  supersededIds: ReadonlySet<string>,
): boolean {
  if (row.status !== "ACTIVE") return false;
  if (row.intakeTermId === null) return true;
  if (!activeTermId) return false;
  if (row.intakeTermId === activeTermId) return true;
  return row.pairings.some(
    (pairing) =>
      pairing.termId === activeTermId &&
      isSurvivingActiveTermPairing(pairing, supersededIds),
  );
}

/**
 * Re-queue ACTIVE tutees (ACTIVE -> PENDING) that have no surviving non-superseded
 * active-term pairing served by an eligible active tutor. Returns the exact number
 * of tutee rows transitioned to PENDING.
 */
export async function requeueStrandedActiveTermTutees(
  tx: TransactionDb,
  tuteeIds: readonly string[],
): Promise<number> {
  const uniqueIds = [...new Set(tuteeIds)];
  if (uniqueIds.length === 0) return 0;
  const superseded = await supersededPairingIds(tx);
  const updated = await tx.tutee.updateMany({
    where: {
      id: { in: uniqueIds },
      status: "ACTIVE",
      pairings: {
        none: survivingActiveTermPairingWhere(superseded),
      },
    },
    data: { status: "PENDING" },
  });
  return updated?.count ?? 0;
}

/**
 * Disbanded pairings (no remaining non-INACTIVE tutees) stay in the database
 * for attendance, audit and reinstatement evidence, but are hidden from active
 * pairings views. Members of an active-term saved group remain visible as long
 * as at least one non-superseded member still has a current tutee so incomplete
 * groups stay visible for repair or splitting.
 */
export function activePairingRosterWhere(
  superseded: readonly string[],
): Prisma.PairingWhereInput {
  const populated: Prisma.PairingWhereInput = {
    tutees: { some: { tutee: { status: { not: "INACTIVE" } } } },
  };
  return {
    OR: [
      populated,
      {
        group: {
          pairings: {
            some: {
              ...(superseded.length ? { id: { notIn: [...superseded] } } : {}),
              term: { active: true },
              ...populated,
            },
          },
        },
      },
    ],
  };
}

/**
 * Release schedule and room reservations on active-term pairings that no longer
 * have any current (non-INACTIVE) tutees. Standalone pairings release immediately;
 * saved PairingGroup members release together only when every non-superseded
 * active-term member in the group is empty (preserving partially-empty groups
 * that still need repair or splitting).
 *
 * The Pairing rows stay in the database for attendance, audit and reinstatement
 * history, while freeing their room and tutor slot for future assignments.
 * Disciplinary and voluntary removals (`finalizeRemoval`) also call this helper
 * so disbanded pairings do not strand room reservations; `hasUnchangedRemovalOrigin`
 * exempts the same-event disbanded release so card-correction reinstatement still
 * restores membership on the unscheduled row, while disbanded rows stay hidden
 * from active rosters via `activePairingRosterWhere`.
 */
export async function releaseDisbandedPairingReservations(
  tx: TransactionDb,
  pairingIds: readonly string[],
): Promise<string[]> {
  const uniqueIds = [...new Set(pairingIds)].sort();
  if (!uniqueIds.length) return [];
  const superseded = await supersededPairingIds(tx);
  const candidates = await tx.pairing.findMany({
    where: {
      id: { in: uniqueIds, notIn: superseded },
      term: { active: true },
    },
    select: {
      id: true,
      groupId: true,
      scheduleConfirmed: true,
      roomId: true,
      roomNeedsAssignment: true,
      roomShortageKey: true,
      tutees: {
        where: { tutee: { status: { not: "INACTIVE" } } },
        select: { tuteeId: true },
        take: 1,
      },
    },
    orderBy: { id: "asc" },
  });

  const emptyStandalone: string[] = [];
  const candidateGroupIds = new Set<string>();
  for (const row of candidates) {
    if (row.tutees.length > 0) continue;
    if (row.groupId) candidateGroupIds.add(row.groupId);
    else if (
      row.scheduleConfirmed ||
      row.roomId !== null ||
      row.roomNeedsAssignment ||
      row.roomShortageKey !== null
    ) {
      emptyStandalone.push(row.id);
    }
  }

  const emptyGroupMembers: string[] = [];
  const emptyGroupIds: string[] = [];
  if (candidateGroupIds.size > 0) {
    const groupMembers = await tx.pairing.findMany({
      where: {
        groupId: { in: [...candidateGroupIds].sort() },
        id: { notIn: superseded },
        term: { active: true },
      },
      select: {
        id: true,
        groupId: true,
        scheduleConfirmed: true,
        roomId: true,
        roomNeedsAssignment: true,
        roomShortageKey: true,
        tutees: {
          where: { tutee: { status: { not: "INACTIVE" } } },
          select: { tuteeId: true },
          take: 1,
        },
      },
      orderBy: { id: "asc" },
    });
    const byGroup = new Map<string, typeof groupMembers>();
    for (const member of groupMembers) {
      if (!member.groupId) continue;
      const list = byGroup.get(member.groupId) ?? [];
      list.push(member);
      byGroup.set(member.groupId, list);
    }
    for (const [groupId, members] of byGroup) {
      if (members.every((member) => member.tutees.length === 0)) {
        emptyGroupIds.push(groupId);
        for (const member of members) {
          if (
            member.groupId !== null ||
            member.scheduleConfirmed ||
            member.roomId !== null ||
            member.roomNeedsAssignment ||
            member.roomShortageKey !== null
          ) {
            emptyGroupMembers.push(member.id);
          }
        }
      }
    }
  }

  const toRelease = [...new Set([...emptyStandalone, ...emptyGroupMembers])].sort();
  if (!toRelease.length && !emptyGroupIds.length) return [];

  if (toRelease.length) {
    await tx.pairing.updateMany({
      where: { id: { in: toRelease } },
      data: {
        groupId: null,
        scheduleConfirmed: false,
        roomId: null,
        roomNeedsAssignment: false,
        roomShortageKey: null,
        roomVersion: { increment: 1 },
      },
    });
  }
  if (emptyGroupIds.length) {
    await tx.pairingGroup.deleteMany({
      where: { id: { in: emptyGroupIds }, pairings: { none: {} } },
    });
  }
  return toRelease;
}

export async function assertOperationalPairing(db: DomainDb, id: string) {
  const successor = await db.pairingExecutionSuccessor.findUnique({ where: { sourcePairingId: id } });
  if (successor) throw new TRPCError({ code: "CONFLICT", message: "This assignment was transferred. Open its current execution assignment before changing it." });
}

export async function executionPairingId(db: DomainDb, sourcePairingId: string) {
  const seen = new Set<string>();
  let id = sourcePairingId;
  for (;;) {
    if (seen.has(id)) throw new TRPCError({ code: "CONFLICT", message: "Assignment execution needs review." });
    seen.add(id);
    const row = await db.pairingExecutionSuccessor.findUnique({ where: { sourcePairingId: id } });
    if (!row) return id;
    id = row.targetPairingId;
  }
}

/** Excluding a current recurrence also excludes its own retained publication
 * evidence; unrelated aliases and other sources still reserve their intervals. */
export async function pairingEvidenceIds(db: DomainDb, currentIds: readonly string[]) {
  const ids = new Set(currentIds);
  let frontier = [...ids];
  while (frontier.length) {
    const rows = await db.pairingExecutionSuccessor.findMany({ where: { targetPairingId: { in: frontier } }, select: { sourcePairingId: true } });
    frontier = rows.map((row) => row.sourcePairingId).filter((id) => !ids.has(id));
    for (const id of frontier) ids.add(id);
  }
  return [...ids];
}

/** A published plan's execution is pinned at review time; later source aliases
 * cannot reinterpret its actor without another explicit transfer revision. */
export async function executionPlanTutorId(db: DomainDb, planId: string, originalTutorId: string) {
  const row = await db.sessionPlanExecution.findUnique({ where: { planId } });
  return row?.tutorId ?? originalTutorId;
}

export async function executionResponseActor(db: DomainDb, response: { id: string; actorUserId: string; actorKey: string }) {
  const row = await db.sessionResponseExecution.findUnique({ where: { responseId: response.id } });
  return row ? { userId: row.userId, actorKey: `${row.profileKind.toLowerCase()}:${row.profileId}` } : { userId: response.actorUserId, actorKey: response.actorKey };
}

/** Only pending-response authority is projected. Returned original actor keys
 * still address immutable offer slots and rejection history. */
export async function executionResponseOwnerIds(db: DomainDb, responseIds: string[]) {
  const rows = responseIds.length ? await db.sessionResponseExecution.findMany({ where: { responseId: { in: responseIds } } }) : [];
  return new Map(rows.map((row) => [row.responseId, row.userId]));
}

export const executionAssignments = z.array(z.object({ sourcePairingId: z.string(), targetPairingId: z.string() }));

/** Revalidate the pinned execution projection, including independent later roster
 * edits. A transfer receipt is not a blanket exception to source freshness. */
export async function transferredPlanIsCurrent(db: DomainDb, plan: {
  id: string; termId: string; kind?: string; generationKey?: string; term: { active: boolean };
  assignments: readonly { pairingId: string; subject: string; tuteeIds: unknown }[];
  participants: readonly { id: string; tuteeId: string }[];
  continuationMembers: readonly { pairingId: string; tuteeId: string; releasedAt: Date | null }[];
}, allowEndedTerm: boolean, addition?: { pairingId: string; tuteeId: string }, snapshot?: { planId: string; tutorId: string; assignments: unknown } | null, readOnly = false) {
  const execution = snapshot === undefined ? await db.sessionPlanExecution.findUnique({ where: { planId: plan.id } }) : snapshot;
  if (!execution) return null;
  if (!plan.term.active && !allowEndedTerm) return false;
  if (!readOnly) {
    // Active planning & transferred execution User rows are pre-locked ahead of
    // lockSessionPlanning via lockPlanningEntry / lockActivePlanningUsers so
    // canonical lock order (User -> planned-room-schedule -> session-planning)
    // is preserved without acquiring User FOR SHARE after session-planning.
    await db.$queryRaw`SELECT id FROM "Tutor" WHERE id=${execution.tutorId} FOR SHARE`;
  }
  const tutor = await db.tutor.findUnique({ where: { id: execution.tutorId }, include: { user: { include: { schoolDeparture: true } } } });
  if (tutor?.status !== "ACTIVE" || !tutor.user || tutor.user.role === "VIEWER" || tutor.user.suspendedAt || tutor.user.mergedIntoId || tutor.user.recoveryVoidedAt || tutor.user.tutorAccessRevoked || tutor.user.schoolDeparture?.reason) return false;
  if ((await participantSourceRestrictions(db, "TUTOR", execution.tutorId)).blockers.length) return false;
  // Ended published lessons retain their captured roster just like ordinary plans.
  if (!plan.term.active && allowEndedTerm) return true;
  const mappings = executionAssignments.parse(execution.assignments);
  const students = await db.sessionParticipantExecution.findMany({ where: { participantId: { in: plan.participants.map((row) => row.id) } } });
  const byOriginal = new Map(plan.participants.map((row) => [row.tuteeId, students.find((mapping) => mapping.participantId === row.id)?.tuteeId ?? row.tuteeId]));
  const learnerIds = [...new Set(byOriginal.values())].sort();
  for (const id of learnerIds) if ((await participantSourceRestrictions(db, "TUTEE", id)).blockers.length) return false;
  const pairingIds = mappings.map((row) => row.targetPairingId).sort();
  if (!readOnly) {
    await db.$queryRaw`SELECT id FROM "Tutee" WHERE id=ANY(${learnerIds}::text[]) ORDER BY id FOR SHARE`;
    await db.$queryRaw`SELECT id FROM "Pairing" WHERE id=ANY(${pairingIds}::text[]) ORDER BY id FOR UPDATE`;
    await db.$queryRaw`SELECT "pairingId","tuteeId" FROM "PairingTutee" WHERE "pairingId"=ANY(${pairingIds}::text[]) ORDER BY "pairingId","tuteeId" FOR SHARE`;
  }
  const targets = await db.pairing.findMany({ where: { id: { in: mappings.map((row) => row.targetPairingId) } }, include: { tutees: { where: { tutee: { status: { not: "INACTIVE" } } }, select: { tuteeId: true } } } });
  if (!allowEndedTerm && (plan.kind !== "EXTRA" || isExtraSourcePlan(plan))) {
    // Live recurring plans must match the current teaching unit: standalone
    // pairings cannot be grouped, and grouped plans must cover the whole group.
    if (targets.length !== plan.assignments.length) return false;
    if (targets.length === 1) {
      if (targets[0]!.groupId !== null) return false;
    } else if (targets.length > 1) {
      const groupId = targets[0]!.groupId;
      if (!groupId || !targets.every((row) => row.groupId === groupId)) return false;
      const superseded = await supersededPairingIds(db);
      const liveGroupMembers = await db.pairing.findMany({
        where: { id: { notIn: superseded }, groupId },
        select: { id: true },
      });
      if (
        liveGroupMembers.length !== targets.length ||
        !liveGroupMembers.every((member) => targets.some((target) => target.id === member.id))
      )
        return false;
    }
  }
  const requestMappings = await db.studentRequestExecutionAssignment.findMany({ where: { pairingId: { in: pairingIds }, releasedAt: null } });
  const openRequests = await db.studentSurvey.findMany({ where: { id: { in: requestMappings.map((row) => row.surveyId) }, state: "OPEN" }, select: { id: true, tuteeId: true } });
  const activeRequests = requestMappings.filter((row) => openRequests.some((request) => request.id === row.surveyId && request.tuteeId === row.sourceTuteeId));
  return plan.assignments.every((original) => {
    const targetId = mappings.find((row) => row.sourcePairingId === original.pairingId)?.targetPairingId;
    const target = targets.find((row) => row.id === targetId);
    if (target?.tutorId !== execution.tutorId || target.termId !== plan.termId || target.subject !== original.subject) return false;
    const released = new Set(plan.continuationMembers.filter((row) => row.pairingId === original.pairingId && row.releasedAt).map((row) => row.tuteeId));
    const expected = [...new Set([
      ...z.array(z.string()).parse(original.tuteeIds),
      ...plan.continuationMembers.filter((row) => row.pairingId === original.pairingId).map((row) => row.tuteeId),
      ...(addition?.pairingId === original.pairingId ? [addition.tuteeId] : []),
    ].filter((value) => !released.has(value)).map((value) => byOriginal.get(value) ?? value))].sort();
    // A released original participant must not be revived by another request's
    // shared physical roster row, nor make the remaining peers' plan stale.
    const releasedExecutors = new Set([...released].map((value) => byOriginal.get(value) ?? value).filter((value) => !expected.includes(value)));
    const sharedReleased = new Set(activeRequests.filter((row) => row.pairingId === target.id && releasedExecutors.has(row.tuteeId) && !released.has(row.sourceTuteeId)).map((row) => row.tuteeId));
    return JSON.stringify(expected) === JSON.stringify(target.tutees.map((row) => row.tuteeId).filter((value) => !sharedReleased.has(value)).sort());
  });
}
