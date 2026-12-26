import { TRPCError } from "@trpc/server";
import type { Prisma } from "../../generated/prisma";
import {
  defaultMessageGroups,
  MESSAGE_GROUPS,
  type MessageGroup,
} from "~/lib/messaging";
import {
  accountHistoryIds,
  accountHistoryIdsBatch,
  accountHistoryReaderIdsBatch,
} from "./account-history";
import { ownedStudentIds } from "./student-ownership";
import { findAccountPolicy, publishedPolicy } from "./policy-acceptance";
import type { DomainDb } from "./transactions";
import { executionAssignments, supersededPairingIds } from "./participant-execution";
import { readCurrentSessionReminderCohort } from "./session-planning";
import { portalAccess } from "~/lib/portal-access";

/** Pure sender gate for general direct messaging (effectiveMessagePermission -> send/recipients).
 * Departed, restricted, suspended, merged, and recovery-voided accounts cannot send.
 * Read-only VIEWER accounts retain their configured role/override policy (default MANAGEMENT)
 * while being excluded from active tutee groups and from recipient availability. */
export function canSendDirectMessage(input: {
  restricted: boolean;
  suspendedAt: Date | null;
  mergedIntoId: string | null;
  recoveryVoidedAt: Date | null;
  departed: boolean;
}): boolean {
  return (
    !input.restricted &&
    input.suspendedAt === null &&
    input.mergedIntoId === null &&
    input.recoveryVoidedAt === null &&
    !input.departed
  );
}

/** Pure active-tutee participation gate for CURRENT_TUTORS / SAME_GROUP.
 * Departed accounts, read-only VIEWERs, and accounts without active tutee
 * membership (`!tuteeMember`) never qualify; dual-role tutor+tutee accounts
 * additionally require acceptance of the currently published tutee-policy revision. */
export function canUseActiveTuteeMessaging(input: {
  role: string;
  departed: boolean;
  hasTutorLink: boolean;
  tuteeMember: boolean;
  hasCurrentTuteePolicy: boolean;
}): boolean {
  if (input.departed || input.role === "VIEWER" || !input.tuteeMember) {
    return false;
  }
  return !input.hasTutorLink || input.hasCurrentTuteePolicy;
}

/** Shared recipient availability filter for live direct & session messaging.
 * Excludes self, restricted, suspended, merged, recovery-voided, departed, and VIEWER accounts. */
export function availableMessageRecipientWhere(
  senderId: string,
  restrictedUserIds: readonly string[],
): Prisma.UserWhereInput {
  return {
    mergedIntoId: null,
    recoveryVoidedAt: null,
    suspendedAt: null,
    role: { not: "VIEWER" },
    id: { not: senderId, notIn: [...restrictedUserIds] },
    OR: [
      { schoolDeparture: { is: null } },
      { schoolDeparture: { is: { reason: null } } },
    ],
  };
}

async function hasCurrentTuteePolicyAcceptance(
  db: DomainDb,
  userId: string,
): Promise<boolean> {
  const policy = await publishedPolicy(db, "tutee-policy");
  if (!policy) return false;
  return Boolean(
    await findAccountPolicy(db, userId, "tutee-policy", policy.revision),
  );
}

export async function effectiveMessagePermission(db: DomainDb, userId: string) {
  const user = await db.user.findUnique({
    where: { id: userId },
    include: { schoolDeparture: true },
  });
  if (!user) throw new TRPCError({ code: "NOT_FOUND" });
  const [override, role, restriction] = await Promise.all([
    db.messagePermission.findUnique({ where: { scope: `USER:${userId}` } }),
    db.messagePermission.findUnique({ where: { scope: `ROLE:${user.role}` } }),
    db.messageRestriction.findUnique({ where: { userId } }),
  ]);
  const raw =
    override?.groups ?? role?.groups ?? defaultMessageGroups(user.role);
  // Unknown stored groups fail closed rather than accidentally widening a contact list.
  const groups = raw.filter((g): g is MessageGroup =>
    MESSAGE_GROUPS.includes(g as MessageGroup),
  );
  return {
    user,
    groups,
    source: override
      ? ("USER" as const)
      : role
        ? ("ROLE" as const)
        : ("DEFAULT" as const),
    restricted: restriction?.restricted ?? false,
  };
}

/** Session coordination grants only the current tutor ↔ assigned tutee edge.
 * Explicit management overrides and restrictions still take precedence. */
export async function eligibleSessionMessageRecipients(
  db: DomainDb,
  senderId: string,
  cohortId: string,
  options?: { readOnly?: boolean; prelockedUsers?: boolean },
): Promise<Prisma.UserWhereInput> {
  const denied = { id: { in: [] as string[] } };
  const permission = await effectiveMessagePermission(db, senderId);
  const sender = await db.user.findUnique({
    where: { id: senderId },
    include: { schoolDeparture: true, tutor: true },
  });
  if (
    !sender ||
    sender.recoveryVoidedAt ||
    !portalAccess(sender).canParticipate ||
    permission.restricted
  )
    return denied;
  const cohort = await readCurrentSessionReminderCohort(db, cohortId, options);
  if (!cohort) return denied;
  const execution = await db.sessionPlanExecution.findUnique({ where: { planId: cohort.planId } });
  const pairingIds = execution ? executionAssignments.parse(execution.assignments).map((row) => row.targetPairingId) : cohort.plan.assignments.map((row) => row.pairingId);
  const live = await db.pairing.findMany({
    where: {
      id: { in: pairingIds },
      tutorId: cohort.plan.tutorId,
      termId: cohort.plan.termId,
    },
    include: { tutees: true },
  });
  const students = cohort.plan.participants
    .filter((row) => row.cohortId === cohortId && row.status === "SCHEDULED" && row.tutee.status === "ACTIVE")
    .map((p) => p.tuteeId)
    .filter((id) => live.some((p) => p.tutees.some((t) => t.tuteeId === id)));
  let edge: Prisma.UserWhereInput;
  if (
    sender.tutorId === cohort.plan.tutorId &&
    !sender.tutorAccessRevoked &&
    sender.tutor?.status === "ACTIVE"
  ) {
    const owners = await db.studentProfileOwnership.findMany({
      where: { tuteeId: { in: students } },
      select: { userId: true },
    });
    edge = {
      OR: [
        { studentId: { in: students } },
        { id: { in: owners.map((o) => o.userId) } },
      ],
    };
  } else if (
    sender.tuteeMember &&
    (!sender.tutorId ||
      (await hasCurrentTuteePolicyAcceptance(db, senderId))) &&
    (await ownedStudentIds(db, senderId)).some((id) => students.includes(id))
  ) {
    edge = { tutorId: cohort.plan.tutorId, tutorAccessRevoked: false };
  } else return denied;
  const restricted = await db.messageRestriction.findMany({
    where: { restricted: true },
    select: { userId: true },
  });
  return {
    AND: [
      edge,
      availableMessageRecipientWhere(
        senderId,
        restricted.map((r) => r.userId),
      ),
      ...(permission.source === "DEFAULT"
        ? []
        : [await eligibleMessageRecipients(db, senderId)]),
    ],
  };
}

/**
 * Resolve historical cohort inbox counterpart user IDs (including merged account
 * history) independently of live send-eligibility, departure, restriction, or
 * cohort completion/invalidation.
 *
 * Fails closed (`[]`) unless the caller (or a merged predecessor in `ownIds`)
 * belongs/belonged to `cohortId` as its tutor or one of its cohort participants,
 * and returns peers strictly along the tutor ↔ cohort-tutee edge (never tutee ↔ tutee).
 */
export async function historicalSessionMessagePeerIds(
  db: DomainDb,
  userId: string,
  cohortId: string,
  ownIds?: readonly string[],
): Promise<string[]> {
  const callerIds = ownIds
    ? [...new Set(ownIds)]
    : await accountHistoryIds(db, userId);
  if (!callerIds.length) return [];

  const cohort = await db.sessionPlanCohort.findUnique({
    where: { id: cohortId },
    select: {
      id: true,
      planId: true,
      plan: {
        select: {
          tutorId: true,
          participants: {
            where: { cohortId },
            select: { id: true, tuteeId: true },
          },
        },
      },
      sessions: {
        select: {
          tutorId: true,
          tutees: { select: { tuteeId: true } },
        },
      },
    },
  });
  if (!cohort) return [];

  const participantIds = cohort.plan.participants.map((p) => p.id);
  const [execution, participantExecutions] = await Promise.all([
    db.sessionPlanExecution.findUnique({
      where: { planId: cohort.planId },
      select: { tutorId: true },
    }),
    participantIds.length
      ? db.sessionParticipantExecution.findMany({
          where: { participantId: { in: participantIds } },
          select: { tuteeId: true },
        })
      : [],
  ]);

  const cohortTutorIds = [
    ...new Set([
      cohort.plan.tutorId,
      ...(execution?.tutorId ? [execution.tutorId] : []),
      ...cohort.sessions.map((s) => s.tutorId),
    ]),
  ];
  const cohortTuteeIds = [
    ...new Set([
      ...cohort.plan.participants.map((p) => p.tuteeId),
      ...participantExecutions.map((row) => row.tuteeId),
      ...cohort.sessions.flatMap((s) => s.tutees.map((t) => t.tuteeId)),
    ]),
  ];
  if (!cohortTuteeIds.length) return [];

  const [callerUsers, callerTutorOwnerships, callerStudentOwnerships] =
    await Promise.all([
      db.user.findMany({
        where: { id: { in: callerIds } },
        select: { id: true, tutorId: true, studentId: true },
      }),
      db.tutorProfileOwnership.findMany({
        where: { userId: { in: callerIds }, tutorId: { in: cohortTutorIds } },
        select: { tutorId: true },
      }),
      db.studentProfileOwnership.findMany({
        where: { userId: { in: callerIds }, tuteeId: { in: cohortTuteeIds } },
        select: { tuteeId: true },
      }),
    ]);

  const isCohortTutor =
    callerTutorOwnerships.length > 0 ||
    callerUsers.some(
      (u) => u.tutorId !== null && cohortTutorIds.includes(u.tutorId),
    );
  const isCohortTutee =
    callerStudentOwnerships.length > 0 ||
    callerUsers.some(
      (u) => u.studentId !== null && cohortTuteeIds.includes(u.studentId),
    );
  if (!isCohortTutor && !isCohortTutee) return [];

  const directPeerUserIds = new Set<string>();
  if (isCohortTutor) {
    const [tuteeUsers, tuteeOwners] = await Promise.all([
      db.user.findMany({
        where: { studentId: { in: cohortTuteeIds } },
        select: { id: true },
      }),
      db.studentProfileOwnership.findMany({
        where: { tuteeId: { in: cohortTuteeIds } },
        select: { userId: true },
      }),
    ]);
    for (const u of tuteeUsers) directPeerUserIds.add(u.id);
    for (const o of tuteeOwners) directPeerUserIds.add(o.userId);
  }
  if (isCohortTutee) {
    const [tutorUsers, tutorOwners] = await Promise.all([
      db.user.findMany({
        where: { tutorId: { in: cohortTutorIds } },
        select: { id: true },
      }),
      db.tutorProfileOwnership.findMany({
        where: { tutorId: { in: cohortTutorIds } },
        select: { userId: true },
      }),
    ]);
    for (const u of tutorUsers) directPeerUserIds.add(u.id);
    for (const o of tutorOwners) directPeerUserIds.add(o.userId);
  }
  if (!directPeerUserIds.size) return [];

  const directIds = [...directPeerUserIds];
  // Resolve retired direct peer IDs to their live readers so merged peer histories
  // stay visible, while preserving direct IDs for retired/quarantined rows.
  const liveReaders = await accountHistoryReaderIdsBatch(db, directIds);
  const readerIds = [
    ...new Set([
      ...directIds,
      ...[...liveReaders.values()].filter((id): id is string => id !== null),
    ]),
  ];
  const peerHistory = await accountHistoryIdsBatch(db, readerIds);
  const callerSet = new Set(callerIds);
  const resolved = new Set<string>();
  for (const id of directIds) {
    if (!callerSet.has(id)) resolved.add(id);
  }
  for (const historyIds of peerHistory.values()) {
    for (const id of historyIds) {
      if (!callerSet.has(id)) resolved.add(id);
    }
  }
  return [...resolved].sort();
}

/** One directional rule powers search, new sends and replies. Historical read is independent. */
export async function eligibleMessageRecipients(
  db: DomainDb,
  senderId: string,
): Promise<Prisma.UserWhereInput> {
  const permission = await effectiveMessagePermission(db, senderId);
  const departed = Boolean(permission.user.schoolDeparture?.reason);
  if (
    !canSendDirectMessage({
      restricted: permission.restricted,
      suspendedAt: permission.user.suspendedAt,
      mergedIntoId: permission.user.mergedIntoId,
      recoveryVoidedAt: permission.user.recoveryVoidedAt,
      departed,
    })
  )
    return { id: { in: [] } };
  const groups = new Set(permission.groups);
  const union: Prisma.UserWhereInput[] = [];
  if (groups.has("MANAGEMENT"))
    union.push({ role: { in: ["HEAD", "ADMIN", "COORDINATOR"] } });
  if (
    ["CURRENT_TUTORS", "PAST_TUTORS", "SAME_GROUP"].some((g) =>
      groups.has(g as MessageGroup),
    )
  ) {
    const students = await ownedStudentIds(db, senderId);
    const current = students.length
      ? await db.pairing.findMany({
          where: {
            id: { notIn: await supersededPairingIds(db) },
            term: { active: true },
            tutor: { status: "ACTIVE" },
            tutees: {
              some: {
                tuteeId: { in: students },
                tutee: { status: { not: "INACTIVE" } },
              },
            },
          },
          select: {
            id: true,
            tutorId: true,
            tutees: {
              where: { tutee: { status: { not: "INACTIVE" } } },
              select: { tuteeId: true },
            },
          },
        })
      : [];
    const currentTutors = [...new Set(current.map((p) => p.tutorId))];
    const wantsActiveTuteeGroup =
      groups.has("CURRENT_TUTORS") || groups.has("SAME_GROUP");
    const hasCurrentTuteePolicy =
      wantsActiveTuteeGroup &&
      !departed &&
      permission.user.role !== "VIEWER" &&
      Boolean(permission.user.tutorId) &&
      permission.user.tuteeMember
        ? await hasCurrentTuteePolicyAcceptance(db, senderId)
        : false;
    const activeTuteeParticipationAllowed =
      !wantsActiveTuteeGroup ||
      canUseActiveTuteeMessaging({
        role: permission.user.role,
        departed,
        hasTutorLink: Boolean(permission.user.tutorId),
        tuteeMember: permission.user.tuteeMember,
        hasCurrentTuteePolicy,
      });
    if (activeTuteeParticipationAllowed && groups.has("CURRENT_TUTORS"))
      union.push({ tutorId: { in: currentTutors }, tutorAccessRevoked: false });
    if (groups.has("PAST_TUTORS")) {
      const history = students.length
        ? await db.messageTutorAssignment.findMany({
            where: {
              tuteeId: { in: students },
              tutorId: { notIn: currentTutors },
            },
          })
        : [];
      const pastTutorIds = [...new Set(history.map((h) => h.tutorId))];
      const retainedOwners = pastTutorIds.length
        ? await db.tutorProfileOwnership.findMany({
            where: { tutorId: { in: pastTutorIds } },
            select: { userId: true },
          })
        : [];
      union.push({
        OR: [
          { tutorId: { in: pastTutorIds }, tutorAccessRevoked: false },
          { id: { in: [...new Set(retainedOwners.map((o) => o.userId))] } },
        ],
      });
    }
    if (activeTuteeParticipationAllowed && groups.has("SAME_GROUP")) {
      // Membership in the exact scheduled pairing, never merely the same slot or quarter.
      const peers = [
        ...new Set(current.flatMap((p) => p.tutees.map((t) => t.tuteeId))),
      ];
      const owners = peers.length
        ? await db.studentProfileOwnership.findMany({
            where: { tuteeId: { in: peers } },
            select: { userId: true },
          })
        : [];
      union.push({
        OR: [
          { studentId: { in: peers } },
          { id: { in: [...new Set(owners.map((o) => o.userId))] } },
        ],
      });
    }
  }
  const restricted = await db.messageRestriction.findMany({
    where: { restricted: true },
    select: { userId: true },
  });
  const available = availableMessageRecipientWhere(
    senderId,
    restricted.map((r) => r.userId),
  );
  // Do not represent ALL as OR:[{}]: empty logical filters can be normalized away by Prisma.
  // An empty override is a deliberate denial, not an omitted logical condition.
  if (!groups.has("ALL_USERS") && union.length === 0) return { id: { in: [] } };
  return groups.has("ALL_USERS")
    ? available
    : { AND: [available, { OR: union }] };
}
