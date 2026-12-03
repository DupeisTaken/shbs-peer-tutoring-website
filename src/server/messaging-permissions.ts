import { TRPCError } from "@trpc/server";
import type { Prisma } from "../../generated/prisma";
import {
  defaultMessageGroups,
  MESSAGE_GROUPS,
  type MessageGroup,
} from "~/lib/messaging";
import { ownedStudentIds } from "./student-ownership";
import { findAccountPolicy } from "./policy-acceptance";
import type { DomainDb } from "./transactions";
import { executionAssignments, supersededPairingIds } from "./participant-execution";
import { readCurrentSessionReminderCohort } from "./session-planning";
import { portalAccess } from "~/lib/portal-access";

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
      Boolean(await findAccountPolicy(db, senderId, "tutee-policy"))) &&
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
      {
        mergedIntoId: null,
        recoveryVoidedAt: null,
        suspendedAt: null,
        role: { not: "VIEWER" },
        id: { not: senderId, notIn: restricted.map((r) => r.userId) },
        OR: [
          { schoolDeparture: { is: null } },
          { schoolDeparture: { is: { reason: null } } },
        ],
      },
      ...(permission.source === "DEFAULT"
        ? []
        : [await eligibleMessageRecipients(db, senderId)]),
    ],
  };
}

/** One directional rule powers search, new sends and replies. Historical read is independent. */
export async function eligibleMessageRecipients(
  db: DomainDb,
  senderId: string,
): Promise<Prisma.UserWhereInput> {
  const permission = await effectiveMessagePermission(db, senderId);
  if (
    permission.restricted ||
    permission.user.suspendedAt ||
    permission.user.mergedIntoId ||
    permission.user.recoveryVoidedAt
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
    const current = await db.pairing.findMany({
      where: {
        id: { notIn: await supersededPairingIds(db) },
        term: { active: true },
        tutees: { some: { tuteeId: { in: students } } },
      },
      select: {
        id: true,
        tutorId: true,
        tutees: { select: { tuteeId: true } },
      },
    });
    const currentTutors = [...new Set(current.map((p) => p.tutorId))];
    const departed = Boolean(permission.user.schoolDeparture?.reason);
    const activeTuteeParticipationAllowed =
      !(groups.has("CURRENT_TUTORS") || groups.has("SAME_GROUP")) ||
      !permission.user.tutorId ||
      departed ||
      Boolean(await findAccountPolicy(db, senderId, "tutee-policy"));
    if (activeTuteeParticipationAllowed && groups.has("CURRENT_TUTORS"))
      union.push({ tutorId: { in: currentTutors }, tutorAccessRevoked: false });
    if (groups.has("PAST_TUTORS")) {
      const history = await db.messageTutorAssignment.findMany({
        where: { tuteeId: { in: students }, tutorId: { notIn: currentTutors } },
      });
      union.push({
        tutorId: { in: history.map((h) => h.tutorId) },
        tutorAccessRevoked: false,
      });
    }
    if (activeTuteeParticipationAllowed && groups.has("SAME_GROUP")) {
      // Membership in the exact scheduled pairing, never merely the same slot or quarter.
      const peers = [
        ...new Set(current.flatMap((p) => p.tutees.map((t) => t.tuteeId))),
      ];
      const owners = await db.studentProfileOwnership.findMany({
        where: { tuteeId: { in: peers } },
        select: { userId: true },
      });
      union.push({
        OR: [
          { studentId: { in: peers } },
          { id: { in: owners.map((o) => o.userId) } },
        ],
      });
    }
  }
  const restricted = await db.messageRestriction.findMany({
    where: { restricted: true },
    select: { userId: true },
  });
  const available: Prisma.UserWhereInput = {
    mergedIntoId: null,
    recoveryVoidedAt: null,
    id: { not: senderId, notIn: restricted.map((r) => r.userId) },
    suspendedAt: null,
  };
  // Do not represent ALL as OR:[{}]: empty logical filters can be normalized away by Prisma.
  // An empty override is a deliberate denial, not an omitted logical condition.
  if (!groups.has("ALL_USERS") && union.length === 0) return { id: { in: [] } };
  return groups.has("ALL_USERS")
    ? available
    : { AND: [available, { OR: union }] };
}
