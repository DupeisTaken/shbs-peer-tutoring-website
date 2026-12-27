import { TRPCError } from "@trpc/server";
import type { Prisma, Role, TutorStatus } from "../../generated/prisma";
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
import {
  findAccountPolicy,
  hasAccountPolicy,
  publishedPolicy,
} from "./policy-acceptance";
import { isLivePrismaClient } from "./db-scope";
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
    NOT: { schoolDeparture: { is: { reason: { not: null } } } },
  };
}

async function hasCurrentTuteePolicyAcceptance(
  db: DomainDb,
  userId: string,
  ownIds?: readonly string[],
): Promise<boolean> {
  const policy = await publishedPolicy(db, "tutee-policy");
  if (!policy) return false;
  // Single-account or empty families (`ownIds.length <= 1`) match `accountPolicyIds`
  // directly; merged families (`ownIds.length > 1`) must still run retirement-chain
  // consent verification inside `accountPolicyIds`.
  const policyUserIds =
    ownIds !== undefined && ownIds.length <= 1 ? ownIds : undefined;
  if (typeof hasAccountPolicy === "function") {
    return Boolean(
      policyUserIds !== undefined
        ? await hasAccountPolicy(
            db,
            userId,
            "tutee-policy",
            policy.revision,
            policyUserIds,
          )
        : await hasAccountPolicy(db, userId, "tutee-policy", policy.revision),
    );
  }
  return Boolean(
    policyUserIds !== undefined
      ? await findAccountPolicy(
          db,
          userId,
          "tutee-policy",
          policy.revision,
          policyUserIds,
        )
      : await findAccountPolicy(db, userId, "tutee-policy", policy.revision),
  );
}

export interface EffectiveMessagePermissionUser {
  id: string;
  role: Role;
  suspendedAt: Date | null;
  mergedIntoId: string | null;
  recoveryVoidedAt: Date | null;
  tutorId: string | null;
  studentId: string | null;
  tutorAccessRevoked: boolean;
  tuteeMember: boolean;
  schoolDeparture: {
    reason: string | null;
    observerRevoked: boolean;
    tutorDerived: boolean;
  } | null;
  tutor: { status: TutorStatus } | null;
}

export interface EffectiveMessagePermission {
  user: EffectiveMessagePermissionUser;
  groups: MessageGroup[];
  source: "USER" | "ROLE" | "DEFAULT";
  restricted: boolean;
}

export async function effectiveMessagePermission(
  db: DomainDb,
  userId: string,
): Promise<EffectiveMessagePermission> {
  if (isLivePrismaClient(db)) {
    const rows = await db.$queryRaw<
      Array<{
        id: string;
        role: Role;
        suspendedAt: Date | null;
        mergedIntoId: string | null;
        recoveryVoidedAt: Date | null;
        tutorId: string | null;
        studentId: string | null;
        tutorAccessRevoked: boolean;
        tuteeMember: boolean;
        departureUserId: string | null;
        departureReason: string | null;
        departureObserverRevoked: boolean | null;
        departureTutorDerived: boolean | null;
        tutorStatus: TutorStatus | null;
        userOverrideScope: string | null;
        userOverrideGroups: string[] | null;
        roleOverrideScope: string | null;
        roleOverrideGroups: string[] | null;
        restricted: boolean | null;
      }>
    >`
      SELECT
        u.id,
        u.role,
        u."suspendedAt",
        u."mergedIntoId",
        u."recoveryVoidedAt",
        u."tutorId",
        u."studentId",
        u."tutorAccessRevoked",
        u."tuteeMember",
        sd."userId" AS "departureUserId",
        sd.reason AS "departureReason",
        sd."observerRevoked" AS "departureObserverRevoked",
        sd."tutorDerived" AS "departureTutorDerived",
        t.status AS "tutorStatus",
        mp_user.scope AS "userOverrideScope",
        mp_user.groups AS "userOverrideGroups",
        mp_role.scope AS "roleOverrideScope",
        mp_role.groups AS "roleOverrideGroups",
        mr.restricted AS "restricted"
      FROM "User" u
      LEFT JOIN "SchoolDeparture" sd ON sd."userId" = u.id
      LEFT JOIN "Tutor" t ON t.id = u."tutorId"
      LEFT JOIN "MessagePermission" mp_user ON mp_user.scope = ('USER:' || u.id)
      LEFT JOIN "MessagePermission" mp_role ON mp_role.scope = ('ROLE:' || u.role::text)
      LEFT JOIN "MessageRestriction" mr ON mr."userId" = u.id
      WHERE u.id = ${userId}
      LIMIT 1
    `;
    const row = rows[0];
    if (!row) throw new TRPCError({ code: "NOT_FOUND" });
    const hasUserOverride = row.userOverrideScope !== null;
    const hasRoleOverride = row.roleOverrideScope !== null;
    const raw = hasUserOverride
      ? (row.userOverrideGroups ?? [])
      : hasRoleOverride
        ? (row.roleOverrideGroups ?? [])
        : defaultMessageGroups(row.role);
    // Unknown stored groups fail closed rather than accidentally widening a contact list.
    const groups = raw.filter((g): g is MessageGroup =>
      MESSAGE_GROUPS.includes(g as MessageGroup),
    );
    return {
      user: {
        id: row.id,
        role: row.role,
        suspendedAt: row.suspendedAt,
        mergedIntoId: row.mergedIntoId,
        recoveryVoidedAt: row.recoveryVoidedAt,
        tutorId: row.tutorId,
        studentId: row.studentId,
        tutorAccessRevoked: row.tutorAccessRevoked,
        tuteeMember: row.tuteeMember,
        schoolDeparture:
          row.departureUserId !== null
            ? {
                reason: row.departureReason,
                observerRevoked: Boolean(row.departureObserverRevoked),
                tutorDerived: Boolean(row.departureTutorDerived),
              }
            : null,
        tutor: row.tutorStatus !== null ? { status: row.tutorStatus } : null,
      },
      groups,
      source: hasUserOverride
        ? ("USER" as const)
        : hasRoleOverride
          ? ("ROLE" as const)
          : ("DEFAULT" as const),
      restricted: row.restricted ?? false,
    };
  }
  const user = await db.user.findUnique({
    where: { id: userId },
    select: {
      id: true,
      role: true,
      suspendedAt: true,
      mergedIntoId: true,
      recoveryVoidedAt: true,
      tutorId: true,
      studentId: true,
      tutorAccessRevoked: true,
      tuteeMember: true,
      schoolDeparture: {
        select: {
          reason: true,
          observerRevoked: true,
          tutorDerived: true,
        },
      },
      tutor: { select: { status: true } },
    },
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
  options?: {
    readOnly?: boolean;
    prelockedUsers?: boolean;
    candidateIds?: readonly string[];
    ownIds?: readonly string[];
  },
): Promise<Prisma.UserWhereInput> {
  const denied = { id: { in: [] as string[] } };
  const permission = await effectiveMessagePermission(db, senderId);
  const sender = permission.user;
  if (
    sender.recoveryVoidedAt ||
    !portalAccess(sender).canParticipate ||
    permission.restricted
  )
    return denied;
  const cohort = await readCurrentSessionReminderCohort(db, cohortId, options);
  if (!cohort) return denied;
  const execution = await db.sessionPlanExecution.findUnique({
    where: { planId: cohort.planId },
    select: { assignments: true },
  });
  const pairingIds = execution
    ? executionAssignments
        .parse(execution.assignments)
        .map((row) => row.targetPairingId)
    : cohort.plan.assignments.map((row) => row.pairingId);
  const live = await db.pairing.findMany({
    where: {
      id: { in: pairingIds },
      tutorId: cohort.plan.tutorId,
      termId: cohort.plan.termId,
    },
    include: { tutees: true },
  });
  const students = cohort.plan.participants
    .filter(
      (row) =>
        row.cohortId === cohortId &&
        row.status === "SCHEDULED" &&
        row.tutee.status === "ACTIVE",
    )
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
      (await hasCurrentTuteePolicyAcceptance(db, senderId, options?.ownIds))) &&
    (await ownedStudentIds(db, senderId)).some((id) => students.includes(id))
  ) {
    edge = { tutorId: cohort.plan.tutorId, tutorAccessRevoked: false };
  } else return denied;
  const candidateIds =
    options?.candidateIds !== undefined
      ? [...new Set(options.candidateIds)]
      : undefined;
  const restrictedUserIds =
    candidateIds?.length === 0
      ? []
      : (
          await db.messageRestriction.findMany({
            where:
              candidateIds !== undefined
                ? { restricted: true, userId: { in: candidateIds } }
                : { restricted: true },
            select: { userId: true },
          })
        ).map((r) => r.userId);
  return {
    AND: [
      edge,
      availableMessageRecipientWhere(senderId, restrictedUserIds),
      ...(permission.source === "DEFAULT"
        ? []
        : [
            await eligibleMessageRecipients(db, senderId, {
              permission,
              restrictedUserIds,
              ownIds: options?.ownIds,
            }),
          ]),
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
  options?: {
    candidateIds?: readonly string[];
    ownIds?: readonly string[];
    permission?: EffectiveMessagePermission;
    restrictedUserIds?: readonly string[];
  },
): Promise<Prisma.UserWhereInput> {
  const permission =
    options?.permission ?? (await effectiveMessagePermission(db, senderId));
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
        ? await hasCurrentTuteePolicyAcceptance(db, senderId, options?.ownIds)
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
  const restrictedUserIds =
    options?.restrictedUserIds ??
    (options?.candidateIds !== undefined
      ? options.candidateIds.length === 0
        ? []
        : (
            await db.messageRestriction.findMany({
              where: {
                restricted: true,
                userId: { in: [...new Set(options.candidateIds)] },
              },
              select: { userId: true },
            })
          ).map((r) => r.userId)
      : (
          await db.messageRestriction.findMany({
            where: { restricted: true },
            select: { userId: true },
          })
        ).map((r) => r.userId));
  const available = availableMessageRecipientWhere(senderId, restrictedUserIds);
  // Do not represent ALL as OR:[{}]: empty logical filters can be normalized away by Prisma.
  // An empty override is a deliberate denial, not an omitted logical condition.
  if (!groups.has("ALL_USERS") && union.length === 0) return { id: { in: [] } };
  return groups.has("ALL_USERS")
    ? available
    : { AND: [available, { OR: union }] };
}
