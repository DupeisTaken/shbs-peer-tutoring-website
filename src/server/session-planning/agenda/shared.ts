import { accountHistoryIds } from "../../account-history";
import type { Prisma } from "../../../../generated/prisma";
import type { TransactionDb } from "~/server/transactions";
import { ownedStudentIds } from "~/server/student-ownership";
import { findAccountPolicy } from "~/server/policy-acceptance";
import { type Actor, actorAccount, fail, type Plan } from "../core";

export async function agendaActorContext(
  tx: TransactionDb,
  actor: Actor,
  role: "tutor" | "tutee",
  history = false,
) {
  // Historical evidence follows exact private ownership, independently of a
  // current participation capability or a transferred execution identity.
  const account = history
    ? await tx.user.findUnique({ where: { id: actor.id } })
    : await actorAccount(tx, actor, true);
  if (
    !account ||
    account.mergedIntoId ||
    account.recoveryVoidedAt ||
    account.suspendedAt
  )
    return fail("History access is unavailable.", "FORBIDDEN");
  // Tutor projections never consume student ownership; skip student queries on the tutor path.
  let owned: string[] = [];
  let currentStudentIds: string[] = [];
  if (role === "tutee") {
    owned = await ownedStudentIds(tx, actor.id);
    currentStudentIds = history
      ? owned
      : owned.length
        ? (
            await tx.tutee.findMany({
              where: { id: { in: owned }, status: "ACTIVE" },
              select: { id: true },
            })
          ).map((row) => row.id)
        : [];
  }
  if (
    !history &&
    role === "tutee" &&
    (!account.tuteeMember ||
      (account.tutorId &&
        !(await findAccountPolicy(tx, account.id, "tutee-policy"))))
  )
    return fail(
      "Accept the tutee policy before entering the tutee area.",
      "FORBIDDEN",
    );
  const tutor = account.tutorId
    ? await tx.tutor.findUnique({ where: { id: account.tutorId } })
    : null;
  if (!history && role === "tutor" && (!tutor || account.tutorAccessRevoked))
    return fail("Tutor access is required.", "FORBIDDEN");
  let visibility: Prisma.SessionPlanWhereInput;
  let allowedPlanIds: string[] | null = null;
  if (history) {
    const readerIds = await accountHistoryIds(tx, actor.id);
    if (role === "tutor") {
      let historyTutorIds: string[] = [];
      if (readerIds.length) {
        if (
          typeof tx.user?.findMany === "function" &&
          typeof tx.tutorProfileOwnership?.findMany === "function"
        ) {
          const [directUsers, retainedOwners] = await Promise.all([
            tx.user.findMany({
              where: { id: { in: readerIds }, tutorId: { not: null } },
              select: { tutorId: true },
            }),
            tx.tutorProfileOwnership.findMany({
              where: { userId: { in: readerIds } },
              select: { tutorId: true },
            }),
          ]);
          historyTutorIds = [
            ...new Set([
              ...directUsers
                .map((row) => row.tutorId)
                .filter((id): id is string => typeof id === "string"),
              ...retainedOwners.map((row) => row.tutorId),
            ]),
          ];
        } else {
          const tutors = await tx.tutor.findMany({
            where: {
              OR: [
                { user: { id: { in: readerIds } } },
                { retainedOwner: { userId: { in: readerIds } } },
              ],
            },
            select: { id: true },
          });
          historyTutorIds = tutors.map((row) => row.id);
        }
      }
      visibility = { tutorId: { in: historyTutorIds } };
      if (!historyTutorIds.length) {
        allowedPlanIds = [];
      } else if (typeof tx.sessionPlan?.findMany === "function") {
        const planRows = await tx.sessionPlan.findMany({
          where:
            historyTutorIds.length === 1
              ? { tutorId: historyTutorIds[0]! }
              : { tutorId: { in: historyTutorIds } },
          select: { id: true },
        });
        allowedPlanIds = planRows.map((row) => row.id);
      }
    } else {
      visibility = { participants: { some: { tuteeId: { in: owned } } } };
      if (!owned.length) {
        allowedPlanIds = [];
      } else if (typeof tx.sessionPlanParticipant?.findMany === "function") {
        const partRows = await tx.sessionPlanParticipant.findMany({
          where: { tuteeId: { in: owned } },
          select: { planId: true },
          distinct: ["planId"],
        });
        if (
          partRows.length === 0 ||
          partRows.every((row) => typeof row.planId === "string")
        ) {
          allowedPlanIds = [...new Set(partRows.map((row) => row.planId))];
        }
      }
    }
  } else if (role === "tutor") {
    const [native, incoming] = await Promise.all([
      tx.sessionPlan.findMany({
        where: { tutorId: tutor!.id },
        select: { id: true },
      }),
      tx.sessionPlanExecution.findMany({
        where: { tutorId: tutor!.id },
        select: { planId: true },
      }),
    ]);
    const nativeIds = native.map((row) => row.id);
    const outgoing = nativeIds.length
      ? await tx.sessionPlanExecution.findMany({
          where: { planId: { in: nativeIds } },
          select: { planId: true, tutorId: true },
        })
      : [];
    const outgoingByPlanId = new Map(
      outgoing.map((row) => [row.planId, row.tutorId]),
    );
    const allowedPlanIdSet = new Set<string>();
    for (const id of nativeIds) {
      const executorId = outgoingByPlanId.get(id);
      if (!executorId || executorId === tutor!.id) {
        allowedPlanIdSet.add(id);
      }
    }
    for (const row of incoming) {
      allowedPlanIdSet.add(row.planId);
    }
    allowedPlanIds = [...allowedPlanIdSet];
    visibility = { id: { in: allowedPlanIds } };
  } else {
    const [native, incoming] = await Promise.all([
      currentStudentIds.length
        ? tx.sessionPlanParticipant.findMany({
            where: { tuteeId: { in: currentStudentIds } },
            select: { id: true, tuteeId: true },
          })
        : Promise.resolve([]),
      currentStudentIds.length
        ? tx.sessionParticipantExecution.findMany({
            where: { tuteeId: { in: currentStudentIds } },
            select: { participantId: true },
          })
        : Promise.resolve([]),
    ]);
    const nativeIds = native.map((row) => row.id);
    const outgoing = nativeIds.length
      ? await tx.sessionParticipantExecution.findMany({
          where: { participantId: { in: nativeIds } },
          select: { participantId: true, tuteeId: true },
        })
      : [];
    const currentStudentSet = new Set(currentStudentIds);
    const outgoingByPartId = new Map(
      outgoing.map((mapping) => [mapping.participantId, mapping.tuteeId]),
    );
    const allowedIdSet = new Set<string>();
    for (const row of native) {
      const executorTuteeId = outgoingByPartId.get(row.id);
      if (!executorTuteeId || currentStudentSet.has(executorTuteeId)) {
        allowedIdSet.add(row.id);
      }
    }
    for (const row of incoming) {
      allowedIdSet.add(row.participantId);
    }
    const allowedIds = [...allowedIdSet];
    const allowedParticipantRows = allowedIds.length
      ? await tx.sessionPlanParticipant.findMany({
          where: { id: { in: allowedIds } },
          select: { tuteeId: true, planId: true },
        })
      : [];
    owned = [...new Set(allowedParticipantRows.map((row) => row.tuteeId))];
    if (!allowedIds.length) {
      allowedPlanIds = [];
      visibility = { id: { in: [] } };
    } else if (
      allowedParticipantRows.length > 0 &&
      allowedParticipantRows.every((row) => typeof row.planId === "string")
    ) {
      allowedPlanIds = [
        ...new Set(allowedParticipantRows.map((row) => row.planId)),
      ];
      visibility = { id: { in: allowedPlanIds } };
    } else {
      visibility = { participants: { some: { id: { in: allowedIds } } } };
    }
  }
  return { owned, currentStudentIds, account, tutor, visibility, allowedPlanIds };
}

export type AgendaActorContext = Awaited<ReturnType<typeof agendaActorContext>>;

export const agendaCohortBaseSelect = {
  id: true,
  planId: true,
  date: true,
  startMin: true,
  endMin: true,
  startsAt: true,
  endsAt: true,
  roomId: true,
  online: true,
  rescheduled: true,
  sourceInvalidated: true,
  refreshSuppressed: true,
  status: true,
  version: true,
  sessions: { select: { id: true, createdAt: true } },
  plan: {
    select: {
      id: true,
      generationKey: true,
      tutorId: true,
      termId: true,
      originalDate: true,
      timeZone: true,
      kind: true,
      assignments: {
        select: {
          pairingId: true,
          subject: true,
          tuteeIds: true,
          primary: true,
        },
      },
      continuationMembers: {
        select: {
          pairingId: true,
          tuteeId: true,
          joinedAt: true,
          releasedAt: true,
        },
      },
      participants: {
        select: {
          id: true,
          cohortId: true,
          tuteeId: true,
          status: true,
          scheduleOverride: true,
          calendarSuppressed: true,
          tutoringPauseSuppressed: true,
          tutee: { select: { englishName: true } },
        },
      },
      tutor: { select: { englishName: true } },
    },
  },
} satisfies Prisma.SessionPlanCohortSelect;

export const agendaCohortWithTermSelect = {
  ...agendaCohortBaseSelect,
  plan: {
    select: {
      ...agendaCohortBaseSelect.plan.select,
      term: true,
    },
  },
} satisfies Prisma.SessionPlanCohortSelect;

export type AgendaTuteeExcuse = Prisma.SessionTuteeExcuseGetPayload<
  Record<string, never>
>;

type RawAgendaCohortBaseRow = Prisma.SessionPlanCohortGetPayload<{
  select: typeof agendaCohortBaseSelect;
}>;

type RawAgendaCohortWithTermRow = Prisma.SessionPlanCohortGetPayload<{
  select: typeof agendaCohortWithTermSelect;
}>;

type AgendaCohortParticipant =
  RawAgendaCohortBaseRow["plan"]["participants"][number];

export type AgendaCohortRow = Omit<RawAgendaCohortBaseRow, "plan"> & {
  plan: RawAgendaCohortBaseRow["plan"] & { term?: Plan["term"] };
  participants: AgendaCohortParticipant[];
  tuteeExcuses?: AgendaTuteeExcuse[];
};

export function toAgendaCohortRow(
  row: RawAgendaCohortBaseRow | RawAgendaCohortWithTermRow,
): AgendaCohortRow {
  return {
    ...row,
    participants: row.plan.participants.filter(
      (person) => person.cohortId === row.id,
    ),
  };
}

export async function loadCohortExcuses(
  tx: TransactionDb,
  cohortIds: string[],
): Promise<Map<string, AgendaTuteeExcuse[]>> {
  const byCohort = new Map<string, AgendaTuteeExcuse[]>();
  if (
    !cohortIds.length ||
    typeof tx.sessionTuteeExcuse?.findMany !== "function"
  ) {
    return byCohort;
  }
  const rows = await tx.sessionTuteeExcuse.findMany({
    where: { cohortId: { in: cohortIds } },
  });
  for (const row of rows) {
    const list = byCohort.get(row.cohortId);
    if (list) list.push(row);
    else byCohort.set(row.cohortId, [row]);
  }
  return byCohort;
}
