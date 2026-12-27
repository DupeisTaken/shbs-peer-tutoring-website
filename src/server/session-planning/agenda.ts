import { accountHistoryIds } from "../account-history";
import type { Prisma } from "../../../generated/prisma";
import {
  isExtraSourcePlan,
  assignmentRoster,
  compareOwnedOfferResponses,
  EXTRA_SOURCE_PLAN_KIND,
  EXTRA_SOURCE_GENERATION_PREFIX,
  isPendingResponseDueTimeout,
  planningWeeks,
  eligibleExtraPairingDefaultDate,
  DEFAULT_EXTRA_START_MIN,
  plannedWindow,
  addPlanningDays,
  extraSessionWindowStatus,
} from "~/lib/session-planning";
import { termDateKey } from "~/lib/period-end-date";
import {
  effectiveOfferCutoffAt,
  readSessionRefreshSchedules,
  sessionRefreshSuppressed,
  type SessionRefreshSchedule,
  sessionExceedsRefresh,
} from "./refresh-boundary";
import { sessionNoticeContext } from "~/server/session-planning-notice-copy";
import { pairingEntries } from "~/lib/pairing-groups";
import { programDateKey, createProgramDateTimeParser } from "~/lib/program-time";
import { createSchoolCalendarSnapshot } from "~/lib/school-calendar";
import { type TutoringPauseRange, isRegularTutoringPaused } from "~/lib/tutoring-policy";
import { type TransactionDb, type DomainDb, inTransaction } from "~/server/transactions";
import { isLivePrismaClient } from "~/server/db-scope";
import { ownedStudentIds } from "~/server/student-ownership";
import { getProgramAgendaSettings } from "~/server/program/timing-settings-reader";
import { DEFAULT_PROGRAM_TIMING_SETTINGS } from "~/lib/program-timing";
import { type TuteeExcuseStatus, areAllCohortTuteesExcused } from "~/lib/tutee-excuse";
import { findAccountPolicy } from "~/server/policy-acceptance";
import { executionAssignments, supersededPairingIds, executionParticipantId, executionParticipantIdsBatch } from "~/server/participant-execution";
import { type Actor, actorAccount, fail, ids, requestInclude, extraPairingInclude, type Plan, type Request } from "./core";
import { pauseRanges } from "./pause-policy";
import { type RecurringSchedule, type NewScheduleMove, type PairingScheduleDetail, resolveNewScheduleMove } from "./schedule-calc";
import { filterCurrentSessionPlanIds } from "./source-currency";


async function agendaActorContext(
  tx: TransactionDb,
  actor: Actor,
  role: "tutor" | "tutee",
  history = false,
) {
  // Historical evidence follows exact private ownership, independently of a
  // current participation capability or a transferred execution identity.
  const account = history ? await tx.user.findUnique({ where: { id: actor.id } }) : await actorAccount(tx, actor, true);
  if (!account || account.mergedIntoId || account.recoveryVoidedAt || account.suspendedAt)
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


const agendaCohortBaseSelect = {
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

const agendaCohortWithTermSelect = {
  ...agendaCohortBaseSelect,
  plan: {
    select: {
      ...agendaCohortBaseSelect.plan.select,
      term: true,
    },
  },
} satisfies Prisma.SessionPlanCohortSelect;

type AgendaTuteeExcuse = Prisma.SessionTuteeExcuseGetPayload<Record<string, never>>;

type RawAgendaCohortBaseRow = Prisma.SessionPlanCohortGetPayload<{
  select: typeof agendaCohortBaseSelect;
}>;

type RawAgendaCohortWithTermRow = Prisma.SessionPlanCohortGetPayload<{
  select: typeof agendaCohortWithTermSelect;
}>;

type AgendaCohortParticipant =
  RawAgendaCohortBaseRow["plan"]["participants"][number];

type AgendaCohortRow = Omit<RawAgendaCohortBaseRow, "plan"> & {
  plan: RawAgendaCohortBaseRow["plan"] & { term?: Plan["term"] };
  participants: AgendaCohortParticipant[];
  tuteeExcuses?: AgendaTuteeExcuse[];
};

function toAgendaCohortRow(
  row: RawAgendaCohortBaseRow | RawAgendaCohortWithTermRow,
): AgendaCohortRow {
  return {
    ...row,
    participants: row.plan.participants.filter(
      (person) => person.cohortId === row.id,
    ),
  };
}


async function loadCohortExcuses(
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


type LiveAgendaEligibility =
  | {
      role: "tutor";
      tutorId: string;
    }
  | {
      role: "tutee";
      currentStudentIds: string[];
      currentStudentIdSet: ReadonlySet<string>;
    };

type LiveFutureAgendaVisibility =
  | {
      role: "tutor";
      allowedPlanIds: string[];
      visibility: Prisma.SessionPlanWhereInput;
    }
  | {
      role: "tutee";
      allowedParticipantIds: string[];
      allowedPlanIds: string[] | null;
      visibility: Prisma.SessionPlanWhereInput;
    };

/**
 * Resolve live operational participation eligibility without throwing or scanning
 * session plans/participants. Returns `null` when the caller is inactive, revoked,
 * departed, unconsented, or a VIEWER — allowing `readSessionAgendaHistory` to serve
 * retained historical records while withholding unfinished/future cohorts and
 * redacting third-party excuse text.
 */
async function tryLiveAgendaEligibility(
  tx: TransactionDb,
  actor: Actor,
  role: "tutor" | "tutee",
  preloaded: Pick<
    Awaited<ReturnType<typeof agendaActorContext>>,
    "account" | "owned" | "tutor"
  >,
): Promise<LiveAgendaEligibility | null> {
  const { account, owned, tutor } = preloaded;
  if (
    !account ||
    account.role === "VIEWER" ||
    account.suspendedAt ||
    account.mergedIntoId ||
    account.recoveryVoidedAt
  ) {
    return null;
  }
  const departure = await tx.schoolDeparture.findUnique({
    where: { userId: actor.id },
    select: { reason: true },
  });
  if (departure?.reason) return null;

  if (role === "tutor") {
    if (!account.tutorId || account.tutorAccessRevoked) return null;
    if (tutor?.status !== "ACTIVE") return null;
    return { role: "tutor", tutorId: tutor.id };
  }

  if (
    !account.tuteeMember ||
    (account.tutorId &&
      !(await findAccountPolicy(tx, account.id, "tutee-policy")))
  ) {
    return null;
  }
  const currentStudentIds = owned.length
    ? (
        await tx.tutee.findMany({
          where: { id: { in: owned }, status: "ACTIVE" },
          select: { id: true },
        })
      ).map((row) => row.id)
    : [];
  if (!currentStudentIds.length) return null;
  return {
    role: "tutee",
    currentStudentIds,
    currentStudentIdSet: new Set(currentStudentIds),
  };
}

/**
 * Resolve live execution visibility restricted strictly to unfinished/future
 * non-extra-source cohorts (`endsAt > now`). Only called for `view === "all"`
 * when `tryLiveAgendaEligibility` confirms the caller is currently eligible.
 */
async function resolveLiveFutureAgendaVisibility(
  tx: TransactionDb,
  eligibility: LiveAgendaEligibility,
  now: Date,
): Promise<LiveFutureAgendaVisibility | null> {
  if (eligibility.role === "tutor") {
    const native = await tx.sessionPlan.findMany({
      where: {
        tutorId: eligibility.tutorId,
        generationKey: {
          not: { startsWith: EXTRA_SOURCE_GENERATION_PREFIX },
        },
        cohorts: { some: { endsAt: { gt: now } } },
      },
      select: { id: true },
    });
    const nativeIds = native.map((row) => row.id);
    // SessionPlanExecution has no Prisma @relation to SessionPlan, so filter
    // incoming execution transfers directly in PostgreSQL against non-extra-source
    // plans that still have an unfinished/future cohort (`endsAt > now`).
    const [outgoing, incoming] = await Promise.all([
      nativeIds.length
        ? tx.sessionPlanExecution.findMany({
            where: { planId: { in: nativeIds } },
            select: { planId: true, tutorId: true },
          })
        : Promise.resolve([]),
      isLivePrismaClient(tx)
        ? tx.$queryRaw<{ planId: string }[]>`
            SELECT e."planId"
            FROM "SessionPlanExecution" e
            INNER JOIN "SessionPlan" p ON p.id = e."planId"
            WHERE e."tutorId" = ${eligibility.tutorId}
              AND NOT starts_with(p."generationKey", ${EXTRA_SOURCE_GENERATION_PREFIX})
              AND EXISTS (
                SELECT 1
                FROM "SessionPlanCohort" c
                WHERE c."planId" = p.id
                  AND c."endsAt" > ${now}
              )
          `
        : tx.sessionPlanExecution.findMany({
            where: { tutorId: eligibility.tutorId },
            select: { planId: true },
          }),
    ]);
    const outgoingByPlanId = new Map(
      outgoing.map((row) => [row.planId, row.tutorId]),
    );
    const allowedPlanIdSet = new Set<string>();
    for (const id of nativeIds) {
      const executorId = outgoingByPlanId.get(id);
      if (!executorId || executorId === eligibility.tutorId) {
        allowedPlanIdSet.add(id);
      }
    }
    for (const row of incoming) {
      allowedPlanIdSet.add(row.planId);
    }
    if (!allowedPlanIdSet.size) return null;
    const allowedPlanIds = [...allowedPlanIdSet];
    return {
      role: "tutor",
      allowedPlanIds,
      visibility: { id: { in: allowedPlanIds } },
    };
  }

  const native = await tx.sessionPlanParticipant.findMany({
    where: {
      tuteeId: { in: eligibility.currentStudentIds },
      cohort: {
        endsAt: { gt: now },
        plan: {
          generationKey: {
            not: { startsWith: EXTRA_SOURCE_GENERATION_PREFIX },
          },
        },
      },
    },
    select: { id: true, planId: true },
  });
  const nativeIds = native.map((row) => row.id);
  // SessionParticipantExecution has no Prisma @relation to SessionPlanParticipant,
  // so constrain incoming execution transfers in PostgreSQL to unfinished/future
  // non-extra-source cohorts (`endsAt > now`) rather than loading historical rows.
  const [outgoing, incoming] = await Promise.all([
    nativeIds.length
      ? tx.sessionParticipantExecution.findMany({
          where: { participantId: { in: nativeIds } },
          select: { participantId: true, tuteeId: true },
        })
      : Promise.resolve([]),
    isLivePrismaClient(tx)
      ? tx.$queryRaw<{ participantId: string; planId: string }[]>`
          SELECT e."participantId", sp."planId"
          FROM "SessionParticipantExecution" e
          INNER JOIN "SessionPlanParticipant" sp ON sp.id = e."participantId"
          INNER JOIN "SessionPlanCohort" c ON c.id = sp."cohortId"
          INNER JOIN "SessionPlan" p ON p.id = c."planId"
          WHERE e."tuteeId" = ANY(${eligibility.currentStudentIds}::text[])
            AND c."endsAt" > ${now}
            AND NOT starts_with(p."generationKey", ${EXTRA_SOURCE_GENERATION_PREFIX})
        `
      : tx.sessionParticipantExecution
          .findMany({
            where: { tuteeId: { in: eligibility.currentStudentIds } },
            select: { participantId: true },
          })
          .then((rows) =>
            rows.map((row) => ({
              participantId: row.participantId,
              planId: undefined as unknown as string,
            })),
          ),
  ]);
  const outgoingByParticipantId = new Map(
    outgoing.map((mapping) => [mapping.participantId, mapping.tuteeId]),
  );
  const allowedParticipantIdSet = new Set<string>();
  const allowedPlanIdSet = new Set<string>();
  let hasAllPlanIds = true;
  for (const row of native) {
    const executorTuteeId = outgoingByParticipantId.get(row.id);
    if (!executorTuteeId || eligibility.currentStudentIdSet.has(executorTuteeId)) {
      allowedParticipantIdSet.add(row.id);
      if (typeof row.planId === "string") allowedPlanIdSet.add(row.planId);
      else hasAllPlanIds = false;
    }
  }
  for (const row of incoming) {
    allowedParticipantIdSet.add(row.participantId);
    if (typeof row.planId === "string") allowedPlanIdSet.add(row.planId);
    else hasAllPlanIds = false;
  }
  if (!allowedParticipantIdSet.size) return null;
  const allowedParticipantIds = [...allowedParticipantIdSet];
  return {
    role: "tutee",
    allowedParticipantIds,
    allowedPlanIds: hasAllPlanIds ? [...allowedPlanIdSet] : null,
    visibility: { participants: { some: { id: { in: allowedParticipantIds } } } },
  };
}


/** History reads captured planning evidence, never live Pairings or actual attendance.
 * A fully moved/cancelled source can have no remaining cohort joins; its immutable
 * published assignment roster still identifies the planned source participants. */
function projectAgendaCohort(
  row: AgendaCohortRow,
  role: "tutor" | "tutee",
  { owned, tutor }: Awaited<ReturnType<typeof agendaActorContext>>,
  roomNameById: ReadonlyMap<string, string>,
  calendarSnapshot: ReturnType<typeof createSchoolCalendarSnapshot>,
  now: Date,
  history = false,
  tutoringPauses: readonly TutoringPauseRange[] = [],
  recurringSchedule?: RecurringSchedule | null,
  newScheduleMove?: NewScheduleMove | null,
  redactThirdPartyExcuseText?: (tuteeId: string) => boolean,
) {
  if (!history && row.refreshSuppressed) return [];
  const roster = row.participants.filter(
    (person) => person.status === "SCHEDULED",
  );
  const pauseReasons = row.participants.filter((person) => person.tutoringPauseSuppressed &&
    (role === "tutor" || owned.includes(person.tuteeId)));
  const policyPaused = isRegularTutoringPaused(row.date, tutoringPauses);
  const paused = policyPaused ? pauseReasons : [];
  const restorationBlocked = !history && !policyPaused && pauseReasons.length > 0;
  const ordinaryUnavailable = !history && !policyPaused && row.participants.some((person) =>
    person.calendarSuppressed && person.status === "CANCELLED" && (role === "tutor" || owned.includes(person.tuteeId)));
  const isExtraSource = isExtraSourcePlan(row.plan);
  const activePersonal = roster.filter((person) => role === "tutor" || owned.includes(person.tuteeId));
  const eligible = isExtraSource
    ? row.participants.filter((person) => role === "tutor" || owned.includes(person.tuteeId))
    : activePersonal.length
      ? activePersonal
      : paused;
  const tutoringPaused = !isExtraSource && paused.length > 0 && !activePersonal.length;
  const earliestRecordedAt = row.sessions.reduce<Date | null>(
    (earliest, session) => {
      const createdAt = (session as { createdAt?: Date }).createdAt;
      if (!createdAt) return earliest;
      return !earliest || createdAt.getTime() < earliest.getTime()
        ? createdAt
        : earliest;
    },
    null,
  );
  const rosterAsOf =
    earliestRecordedAt && earliestRecordedAt.getTime() < row.startsAt.getTime()
      ? earliestRecordedAt
      : row.startsAt;
  const capturedIds = new Set(
    row.plan.assignments.flatMap((assignment) =>
      assignmentRoster(row.plan, assignment, rosterAsOf),
    ),
  );
  const captured = row.plan.participants.filter((person) =>
    capturedIds.has(person.tuteeId),
  );
  const displayRoster =
    history && !row.participants.length ? captured : row.participants;
  if (
    role === "tutee" &&
    !displayRoster.some((person) => owned.includes(person.tuteeId))
  )
    return [];
  const personal =
    role === "tutee"
      ? displayRoster.filter((person) => owned.includes(person.tuteeId))
      : history
        ? displayRoster
        : eligible;
  const personalIds = new Set(personal.map((person) => person.tuteeId));
  const activePersonalAssignments = row.plan.assignments.filter((assignment) =>
    assignmentRoster(row.plan, assignment, rosterAsOf).some((id) =>
      personalIds.has(id),
    ),
  );
  const assignments =
    activePersonalAssignments.length > 0 || !history
      ? activePersonalAssignments
      : row.plan.assignments.filter((assignment) => {
          const historicalIds = new Set([
            ...ids(assignment.tuteeIds),
            ...row.plan.continuationMembers
              .filter((member) => member.pairingId === assignment.pairingId)
              .map((member) => member.tuteeId),
          ]);
          return [...historicalIds].some((id) => personalIds.has(id));
        });
  const sorted = [...assignments].sort(
    (a, b) =>
      Number(b.primary) - Number(a.primary) ||
      a.pairingId.localeCompare(b.pairingId),
  );
  const excuseByTuteeId = new Map(
    (row.tuteeExcuses ?? []).map((excuse) => [excuse.tuteeId, excuse]),
  );
  const excuseStatusByTuteeId = new Map<string, TuteeExcuseStatus>(
    (row.tuteeExcuses ?? []).map((excuse) => [
      excuse.tuteeId,
      excuse.status,
    ]),
  );
  const activeRosterTuteeIds = roster.map((person) => person.tuteeId);
  const allTuteesExcused = areAllCohortTuteesExcused(
    activeRosterTuteeIds,
    excuseStatusByTuteeId,
  );
  const pendingExcuseCount =
    row.status === "SCHEDULED" && !row.sessions.length && !row.refreshSuppressed
      ? activeRosterTuteeIds.filter(
          (id) => excuseStatusByTuteeId.get(id) === "PENDING_TUTOR",
        ).length
      : 0;
  const projectExcuse = (tuteeId: string) => {
    const excuse = excuseByTuteeId.get(tuteeId);
    if (!excuse || excuse.status === "CANCELLED") return null;
    const redact = redactThirdPartyExcuseText?.(tuteeId) ?? false;
    return {
      id: excuse.id,
      version: excuse.version,
      status: excuse.status,
      isLate: excuse.isLate,
      reason: redact ? "" : excuse.reason,
      submittedAt: excuse.submittedAt,
      reviewedAt: excuse.reviewedAt,
      reviewNote: redact ? null : excuse.reviewNote,
    };
  };
  const myOwnedPerson =
    role === "tutee"
      ? (history ? displayRoster : eligible).find((person) =>
          owned.includes(person.tuteeId),
        )
      : undefined;
  const myExcuse = myOwnedPerson ? projectExcuse(myOwnedPerson.tuteeId) : null;
  const tutorExcuseSummary: {
    allTuteesExcused?: boolean;
    pendingExcuseCount?: number;
  } =
    role === "tutor"
      ? {
          ...(allTuteesExcused ? { allTuteesExcused: true } : {}),
          ...(pendingExcuseCount > 0 ? { pendingExcuseCount } : {}),
        }
      : {};
  const tuteeExcuseSummary: {
    myExcuse?: NonNullable<ReturnType<typeof projectExcuse>> | null;
  } = role === "tutee" && myExcuse ? { myExcuse } : {};
  return [
    {
      id: row.id,
      planId: row.planId,
      version: row.version,
      date: row.date,
      ...(row.plan.timeZone ? { timeZone: row.plan.timeZone } : {}),
      startMin: row.startMin,
      endMin: row.endMin,
      startsAt: row.startsAt,
      endsAt: row.endsAt,
      roomId: row.roomId,
      roomName: row.roomId ? (roomNameById.get(row.roomId) ?? null) : null,
      online: row.online,
      kind: isExtraSource ? EXTRA_SOURCE_PLAN_KIND : row.plan.kind,
      rescheduled:
        role === "tutee"
          ? personal.some((person) => person.scheduleOverride)
          : row.rescheduled || roster.some((person) => person.scheduleOverride),
      schoolClosed: !calendarSnapshot.resolve(row.date).isSchoolDay,
      unavailable: isExtraSource
        ? row.sourceInvalidated
        : restorationBlocked || (!activePersonal.length && ordinaryUnavailable) || (row.sourceInvalidated && !paused.length),
      ...(!isExtraSource && paused.length ? {
        tutoringPaused,
        canArrangeException: !history && !row.refreshSuppressed && !row.sessions.length && row.startsAt > now,
        pausedTutees: paused.map((person) => ({ id: person.tuteeId, name: person.tutee.englishName })),
      } : {}),
      status:
        row.refreshSuppressed ? "CANCELLED" : role === "tutee" &&
        personal.every((person) => person.status === "CANCELLED")
          ? "CANCELLED"
          : row.sessions.length
            ? "RECORDED"
            : history
              ? row.status
              : !roster.length
                ? "CANCELLED"
                : row.status,
      subjects: [...new Set(assignments.map((item) => item.subject))],
      pairingIds: sorted.map((item) => item.pairingId),
      primaryPairingId: sorted[0]?.pairingId ?? null,
      ...(recurringSchedule === undefined ? {} : { recurringSchedule }),
      ...(newScheduleMove ? { newScheduleMove } : {}),
      tutorId: row.plan.tutorId,
      tutorName: row.plan.tutor.englishName,
      ...tutorExcuseSummary,
      ...tuteeExcuseSummary,
      tutees: (role === "tutor"
        ? history
          ? displayRoster
          : eligible
        : (history ? displayRoster : eligible).filter((person) =>
            owned.includes(person.tuteeId),
          )
      ).map(
        (
          person,
        ): {
          id: string;
          name: string;
          excuse?: ReturnType<typeof projectExcuse>;
        } => {
          const excuse = projectExcuse(person.tuteeId);
          return excuse
            ? { id: person.tuteeId, name: person.tutee.englishName, excuse }
            : { id: person.tuteeId, name: person.tutee.englishName };
        },
      ),
      needsAttendance:
        !row.refreshSuppressed &&
        !row.sessions.length &&
        roster.length > 0 &&
        row.status === "SCHEDULED" &&
        row.endsAt <= now &&
        !allTuteesExcused,
      // Attendance opens as soon as the planned session's school day begins (blocked on prior days)
      // and is restricted to scheduled, unrecorded sessions.
      canRecordAttendance:
        !row.refreshSuppressed &&
        !history &&
        role === "tutor" &&
        tutor?.status === "ACTIVE" &&
        !row.sessions.length &&
        roster.length > 0 &&
        sorted.length > 0 &&
        row.status === "SCHEDULED" &&
        row.date <= programDateKey(now, row.plan.timeZone),
    },
  ];
}


export type SessionAgendaHistoryInput = {
  role: "tutor" | "tutee";
  view?: "history" | "all";
  cursor?: { startsAt: Date; id: string };
  limit?: number;
};


/** Planned commitments, ended or recorded by default. This read never publishes
 * plans, settles responses or rebuilds historical attendance from mutable recurring Pairings. */
export async function readSessionAgendaHistory(
  db: DomainDb,
  actor: Actor,
  input: SessionAgendaHistoryInput,
  now = new Date(),
) {
  return inTransaction(
    db,
    async (tx) => {
      const context = await agendaActorContext(tx, actor, input.role, true);
      const liveEligibility = await tryLiveAgendaEligibility(
        tx,
        actor,
        input.role,
        context,
      );
      const liveFuture =
        input.view === "all" && liveEligibility
          ? await resolveLiveFutureAgendaVisibility(tx, liveEligibility, now)
          : null;
      const limit = Math.min(50, Math.max(1, input.limit ?? 50));
      const nonExtraSourceFilter: Prisma.SessionPlanCohortWhereInput = {
        plan: {
          generationKey: {
            not: { startsWith: EXTRA_SOURCE_GENERATION_PREFIX },
          },
        },
      };
      // Include same-day attendance recorded before the planned end time so
      // early submissions move immediately into History instead of vanishing.
      // Exclude refresh-suppressed cohorts and (for tutees) cohorts where the
      // learner's own participation was cancelled, so future CANCELLED cards
      // never leak into History before endsAt.
      const earlyRecorded: Prisma.SessionPlanCohortWhereInput = {
        refreshSuppressed: false,
        OR: [{ status: "RECORDED" }, { sessions: { some: {} } }],
        ...(input.role === "tutee"
          ? {
              participants: {
                some: {
                  tuteeId: { in: context.owned },
                  status: { not: "CANCELLED" },
                },
              },
            }
          : {}),
      };
      const tuteeHistoryFilter: Prisma.SessionPlanCohortWhereInput | null =
        input.role === "tutee"
          ? {
              OR: [
                {
                  participants: {
                    some: { tuteeId: { in: context.owned } },
                  },
                },
                {
                  participants: { none: {} },
                  plan: {
                    OR: [
                      {
                        assignments: {
                          some: {
                            OR: context.owned.map((id) => ({
                              tuteeIds: { array_contains: [id] },
                            })),
                          },
                        },
                      },
                      {
                        continuationMembers: {
                          some: { tuteeId: { in: context.owned } },
                        },
                      },
                    ],
                  },
                },
              ],
            }
          : null;
      const historyBranchWhere: Prisma.SessionPlanCohortWhereInput = {
        plan: context.visibility,
        AND: [
          { OR: [{ endsAt: { lte: now } }, earlyRecorded] },
          ...(tuteeHistoryFilter ? [tuteeHistoryFilter] : []),
        ],
      };
      // For `view: "all"`, compose (a) retained historical records + (b) unfinished/future
      // cohorts strictly gated by live participation eligibility and execution ownership
      // BEFORE applying `(startsAt, id)` cursor pagination.
      const liveFutureBranchWhere: Prisma.SessionPlanCohortWhereInput | null =
        liveFuture
          ? {
              plan: liveFuture.visibility,
              AND: [
                { endsAt: { gt: now } },
                ...(liveFuture.role === "tutee"
                  ? [
                      {
                        participants: {
                          some: {
                            id: { in: liveFuture.allowedParticipantIds },
                          },
                        },
                      },
                    ]
                  : []),
              ],
            }
          : null;
      const branchWhere: Prisma.SessionPlanCohortWhereInput =
        liveFutureBranchWhere
          ? { OR: [historyBranchWhere, liveFutureBranchWhere] }
          : historyBranchWhere;
      // Push candidate plan IDs to the top-level AND so PostgreSQL narrows via
      // SessionPlanCohort(planId) instead of scanning all cohorts under the OR.
      const candidatePlanIds =
        context.allowedPlanIds !== null &&
        liveFuture?.allowedPlanIds !== null
          ? [
              ...new Set([
                ...context.allowedPlanIds,
                ...(liveFuture?.allowedPlanIds ?? []),
              ]),
            ]
          : null;
      if (candidatePlanIds !== null && candidatePlanIds.length === 0) {
        return { cohorts: [], nextCursor: null };
      }
      const where: Prisma.SessionPlanCohortWhereInput = {
        AND: [
          ...(candidatePlanIds !== null
            ? [{ planId: { in: candidatePlanIds } }]
            : []),
          nonExtraSourceFilter,
          branchWhere,
          ...(input.cursor
            ? [
                {
                  OR: [
                    { startsAt: { lt: input.cursor.startsAt } },
                    {
                      startsAt: input.cursor.startsAt,
                      id: { lt: input.cursor.id },
                    },
                  ],
                },
              ]
            : []),
        ],
      };
      const rows = (
        await tx.sessionPlanCohort.findMany({
          where,
          select: agendaCohortBaseSelect,
          orderBy: [{ startsAt: "desc" }, { id: "desc" }],
          take: limit + 1,
        })
      ).map(toAgendaCohortRow);
      const page = rows.slice(0, limit);
      const pagePlanIds = [...new Set(page.map((row) => row.planId))];
      const pageParticipantIds =
        input.role === "tutee"
          ? [...new Set(page.flatMap((row) => row.participants.map((p) => p.id)))]
          : [];
      const [
        rooms,
        calendar,
        refreshSchedules,
        excusesByCohort,
        planExecutions,
        participantExecutions,
      ] = await Promise.all([
        tx.room.findMany({ select: { id: true, name: true } }),
        tx.schoolCalendarDay.findMany(),
        readSessionRefreshSchedules(tx),
        loadCohortExcuses(
          tx,
          page.map((row) => row.id),
        ),
        input.role === "tutor" && pagePlanIds.length
          ? tx.sessionPlanExecution.findMany({
              where: { planId: { in: pagePlanIds } },
              select: { planId: true, tutorId: true },
            })
          : Promise.resolve([]),
        input.role === "tutee" && pageParticipantIds.length
          ? tx.sessionParticipantExecution.findMany({
              where: { participantId: { in: pageParticipantIds } },
              select: { participantId: true, tuteeId: true },
            })
          : Promise.resolve([]),
      ]);
      const planExecByPlanId = new Map(
        planExecutions.map((row) => [row.planId, row.tutorId]),
      );
      const participantExecById = new Map(
        participantExecutions.map((row) => [row.participantId, row.tuteeId]),
      );
      const roomNameById = new Map(rooms.map((room) => [room.id, room.name]));
      const calendarSnapshot = createSchoolCalendarSnapshot(calendar);
      const last = page.at(-1);
      return {
        cohorts: page.flatMap((row) => {
          let rowContext = context;
          let redactExcuseText: (tuteeId: string) => boolean;
          if (input.role === "tutor") {
            const liveTutorId =
              planExecByPlanId.get(row.planId) ?? row.plan.tutorId;
            const isLiveExecutor =
              liveEligibility?.role === "tutor" &&
              liveEligibility.tutorId === liveTutorId;
            redactExcuseText = () => !isLiveExecutor;
          } else {
            const liveExecutedSourceTuteeIds = new Set<string>();
            if (liveEligibility?.role === "tutee") {
              for (const person of row.participants) {
                const liveTuteeId =
                  participantExecById.get(person.id) ?? person.tuteeId;
                if (liveEligibility.currentStudentIdSet.has(liveTuteeId)) {
                  liveExecutedSourceTuteeIds.add(person.tuteeId);
                }
              }
            }
            if (
              input.view === "all" &&
              row.endsAt > now &&
              liveExecutedSourceTuteeIds.size > 0
            ) {
              rowContext = {
                ...context,
                owned: [
                  ...new Set([...context.owned, ...liveExecutedSourceTuteeIds]),
                ],
              };
            }
            redactExcuseText = (tuteeId: string) =>
              !liveExecutedSourceTuteeIds.has(tuteeId);
          }
          return projectAgendaCohort(
            {
              ...row,
              tuteeExcuses: excusesByCohort.get(row.id) ?? [],
              refreshSuppressed:
                row.refreshSuppressed ||
                (!row.sessions.length &&
                  sessionRefreshSuppressed(
                    row,
                    refreshSchedules.get(row.plan.termId),
                    now,
                  )),
            },
            input.role,
            rowContext,
            roomNameById,
            calendarSnapshot,
            now,
            true,
            undefined,
            undefined,
            undefined,
            redactExcuseText,
          );
        }),
        // The cursor belongs to the last source row, not a mutable count or offset.
        nextCursor:
          rows.length > limit && last
            ? { startsAt: last.startsAt, id: last.id }
            : null,
      };
    },
    { isolationLevel: "RepeatableRead" },
  );
}


/** Pure eligibility predicate matching `proposeSession`'s suggestion version and
 * source-cohort writability checks so obsolete suggestions are excluded before pagination. */
export function isFormalizableSuggestion(
  suggestion: {
    usedAt: Date | null;
    cohortId: string;
    tuteeId: string;
    actorUserId: string;
    sourceVersion: number;
  },
  source:
    | {
        id: string;
        date: string;
        startsAt: Date;
        endsAt: Date;
        status: string;
        version: number;
        sourceInvalidated: boolean;
        refreshSuppressed: boolean;
        sessions: readonly unknown[];
        plan: {
          termId: string;
          participants: readonly {
            cohortId: string | null;
            tuteeId: string;
            status: string;
            tutoringPauseSuppressed: boolean;
          }[];
        };
      }
    | undefined,
  options: {
    now: Date;
    refreshSchedule?: SessionRefreshSchedule | null;
    tutoringPauses: readonly {
      date: string;
      endDate: string;
      schedulingEffect?: string;
      active?: boolean;
    }[];
    ownerUserId?: string | null;
  },
): boolean {
  if (suggestion.usedAt !== null) return false;
  if (source?.id !== suggestion.cohortId) return false;
  if (suggestion.sourceVersion !== source.version) return false;
  if (
    source.refreshSuppressed ||
    sessionRefreshSuppressed(
      source,
      options.refreshSchedule ?? undefined,
      options.now,
    )
  ) {
    return false;
  }
  if (source.startsAt <= options.now) return false;
  if (source.status === "RECORDED" || source.sessions.length > 0) return false;
  const pausedSource =
    source.plan.participants.some(
      (person) =>
        person.cohortId === source.id && person.tutoringPauseSuppressed,
    ) && isRegularTutoringPaused(source.date, options.tutoringPauses);
  if (source.status !== "SCHEDULED" && !pausedSource) return false;
  if (source.sourceInvalidated && !pausedSource) return false;
  const participantEligible = source.plan.participants.some(
    (person) =>
      person.cohortId === source.id &&
      person.tuteeId === suggestion.tuteeId &&
      (person.status === "SCHEDULED" ||
        (pausedSource && person.tutoringPauseSuppressed)),
  );
  if (!participantEligible) return false;
  if (
    options.ownerUserId !== undefined &&
    options.ownerUserId !== suggestion.actorUserId
  ) {
    return false;
  }
  return true;
}


export async function readSessionAgenda(
  db: DomainDb,
  actor: Actor,
  role: "tutor" | "tutee",
  now = new Date(),
  options: {
    includeRecurringSchedule?: boolean;
    compactNotices?: boolean;
    activeCalendarOnly?: boolean;
  } = {},
) {
  return inTransaction(
    db,
    async (tx) => {
      const context = await agendaActorContext(tx, actor, role);
      const { owned, account, tutor, visibility, allowedPlanIds } = context;
      const hasVisiblePlans =
        !isLivePrismaClient(tx) ||
        allowedPlanIds === null ||
        allowedPlanIds.length > 0;
      const planScopeWhere: Prisma.SessionPlanCohortWhereInput =
        allowedPlanIds !== null
          ? { planId: { in: allowedPlanIds } }
          : { plan: visibility };
      const includeTermForMoves = Boolean(
        options.includeRecurringSchedule && role === "tutor",
      );
      const hydrateCohortsByWhere = async (
        where: Prisma.SessionPlanCohortWhereInput,
      ): Promise<AgendaCohortRow[]> => {
        if (includeTermForMoves) {
          return (
            await tx.sessionPlanCohort.findMany({
              where,
              select: agendaCohortWithTermSelect,
            })
          ).map(toAgendaCohortRow);
        }
        return (
          await tx.sessionPlanCohort.findMany({
            where,
            select: agendaCohortBaseSelect,
          })
        ).map(toAgendaCohortRow);
      };
      const agendaSettings = await getProgramAgendaSettings(tx);
      const timeZone = agendaSettings.timeZone;
      const publication = {
        ...planningWeeks(now, timeZone),
        timeZone,
        normalized: 0,
      };
    const [requests, tutoringPauses, refreshSchedules] = await Promise.all([
      hasVisiblePlans
        ? tx.sessionPlanningRequest.findMany({
            where: {
              ...(allowedPlanIds !== null
                ? { planId: { in: allowedPlanIds } }
                : { plan: visibility }),
              status: { in: ["PENDING", "SPLIT_REQUESTED"] },
            },
            include: requestInclude,
            orderBy: { createdAt: "desc" },
            take: 100,
          })
        : Promise.resolve([]),
      pauseRanges(tx),
      readSessionRefreshSchedules(tx),
    ]);
    // Exclude obsolete suggestions (e.g. cohort version bumped by a group split,
    // cancelled/started/recorded cohort, or departed learner) before applying
    // the 100-item agenda cap so stale rows never crowd out formalizable suggestions.
    const suggestionPageLimit = 100;
    const maxSuggestionScanBatches = 50;
    const suggestionCohortsById = new Map<string, AgendaCohortRow>();
    const missingSuggestionCohortIds = new Set<string>();
    const suggestions: Awaited<
      ReturnType<typeof tx.sessionPlanningSuggestion.findMany>
    > = [];
    let suggestionCursor: { createdAt: Date; id: string } | null = null;
    for (
      let batchIndex = 0;
      hasVisiblePlans &&
      batchIndex < maxSuggestionScanBatches &&
      suggestions.length < suggestionPageLimit;
      batchIndex++
    ) {
      const suggestionWhere: Prisma.SessionPlanningSuggestionWhereInput = {
        usedAt: null,
        ...(allowedPlanIds !== null
          ? { planId: { in: allowedPlanIds } }
          : { plan: visibility }),
        ...(role === "tutee" ? { tuteeId: { in: owned } } : {}),
        ...(suggestionCursor
          ? {
              OR: [
                { createdAt: { lt: suggestionCursor.createdAt } },
                {
                  createdAt: suggestionCursor.createdAt,
                  id: { lt: suggestionCursor.id },
                },
              ],
            }
          : {}),
      };
      const batch = await tx.sessionPlanningSuggestion.findMany({
        where: suggestionWhere,
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: suggestionPageLimit,
      });
      if (!batch.length) break;
      const uncachedCohortIds = [
        ...new Set(
          batch
            .map((suggestion) => suggestion.cohortId)
            .filter(
              (id) =>
                !suggestionCohortsById.has(id) &&
                !missingSuggestionCohortIds.has(id),
            ),
        ),
      ];
      if (uncachedCohortIds.length) {
        const loadedCohorts = await hydrateCohortsByWhere({
          ...planScopeWhere,
          id: { in: uncachedCohortIds },
        });
        const loadedIds = new Set<string>();
        for (const row of loadedCohorts) {
          suggestionCohortsById.set(row.id, row);
          loadedIds.add(row.id);
        }
        for (const id of uncachedCohortIds) {
          if (!loadedIds.has(id)) missingSuggestionCohortIds.add(id);
        }
      }
      for (const suggestion of batch) {
        if (suggestions.length >= suggestionPageLimit) break;
        const source = suggestionCohortsById.get(suggestion.cohortId);
        if (
          isFormalizableSuggestion(suggestion, source, {
            now,
            refreshSchedule: source
              ? refreshSchedules.get(source.plan.termId)
              : undefined,
            tutoringPauses,
          })
        ) {
          suggestions.push(suggestion);
        }
      }
      if (batch.length < suggestionPageLimit) break;
      const last = batch.at(-1)!;
      suggestionCursor = { createdAt: last.createdAt, id: last.id };
    }
    const cachedSourceCohorts = [
      ...new Set([
        ...suggestions.map((suggestion) => suggestion.cohortId),
        ...requests.map((request) => request.cohortId),
      ]),
    ].flatMap((id) => {
      const row = suggestionCohortsById.get(id);
      return row ? [row] : [];
    });
    const sourceIds = [
      ...new Set(
        requests
          .map((request) => request.cohortId)
          .filter((id) => !suggestionCohortsById.has(id)),
      ),
    ];
    // Bound publication and overdue work independently: old attendance backlog
    // cannot consume every slot and hide this week's actionable sessions. Sources
    // of loaded requests/suggestions remain available regardless of those limits.
    // Query bounded cohort IDs first, deduplicate, then hydrate ONCE with a narrow select.
    const nonExtraPlanFilter: Prisma.SessionPlanWhereInput =
      allowedPlanIds !== null
        ? {
            AND: [
              {
                generationKey: {
                  not: { startsWith: EXTRA_SOURCE_GENERATION_PREFIX },
                },
              },
            ],
          }
        : {
            AND: [
              visibility,
              {
                generationKey: {
                  not: { startsWith: EXTRA_SOURCE_GENERATION_PREFIX },
                },
              },
            ],
          };
    const [windowIdRows, backlogIdRows, futureExtraIdRows] = hasVisiblePlans
      ? await Promise.all([
          tx.sessionPlanCohort.findMany({
            where: {
              ...(allowedPlanIds !== null
                ? { planId: { in: allowedPlanIds } }
                : {}),
              plan: nonExtraPlanFilter,
              refreshSuppressed: false,
              date: { gte: publication.start, lte: publication.end },
            },
            select: { id: true },
            orderBy: [{ startsAt: "asc" }, { id: "asc" }],
            take: 300,
          }),
          tx.sessionPlanCohort.findMany({
            where: {
              ...(allowedPlanIds !== null
                ? { planId: { in: allowedPlanIds } }
                : {}),
              plan: nonExtraPlanFilter,
              refreshSuppressed: false,
              endsAt: { lte: now },
              status: "SCHEDULED",
              sessions: { none: {} },
            },
            select: { id: true },
            orderBy: [{ startsAt: "desc" }, { id: "desc" }],
            take: 301,
          }),
          // All can manage agreed extras beyond the publication window. Keep this
          // live authority separate from read-only historical regular sessions.
          tx.sessionPlanCohort.findMany({
            where: {
              ...(allowedPlanIds !== null
                ? { planId: { in: allowedPlanIds } }
                : {}),
              plan:
                allowedPlanIds !== null
                  ? { kind: "EXTRA" }
                  : { AND: [visibility, { kind: "EXTRA" }] },
              refreshSuppressed: false,
              date: { gt: publication.end },
              startsAt: { gt: now },
              status: "SCHEDULED",
              sessions: { none: {} },
            },
            select: { id: true },
            orderBy: [{ startsAt: "asc" }, { id: "asc" }],
            take: 300,
          }),
        ])
      : [[], [], []];
    const neededCohortIds = [
      ...new Set([
        ...windowIdRows.map((row) => row.id),
        ...backlogIdRows.slice(0, 300).map((row) => row.id),
        ...sourceIds,
        ...futureExtraIdRows.map((row) => row.id),
      ]),
    ];
    const cachedNeededCohorts = neededCohortIds.flatMap((id) => {
      const row = suggestionCohortsById.get(id);
      return row ? [row] : [];
    });
    const toHydrateIds = neededCohortIds.filter(
      (id) => !suggestionCohortsById.has(id),
    );
    const hydratedRows = toHydrateIds.length
      ? await hydrateCohortsByWhere({
          ...planScopeWhere,
          id: { in: toHydrateIds },
        })
      : [];
    const rows = [
      ...new Map(
        [
          ...hydratedRows,
          ...cachedNeededCohorts,
          ...cachedSourceCohorts,
        ].map((row) => [row.id, row]),
      ).values(),
    ].sort(
      (left, right) =>
        left.startsAt.getTime() - right.startsAt.getTime() ||
        left.id.localeCompare(right.id),
    );
    const [roomRows, calendar, excusesByCohort] = await Promise.all([
      tx.room.findMany({
        orderBy: { name: "asc" },
        select: { id: true, name: true },
      }),
      tx.schoolCalendarDay.findMany(),
      loadCohortExcuses(
        tx,
        rows.map((row) => row.id),
      ),
    ]);
    const roomNameById = new Map(roomRows.map((room) => [room.id, room.name]));
    const calendarSnapshot = createSchoolCalendarSnapshot(calendar);
    const rowById = new Map(rows.map((row) => [row.id, row]));
    const plansWithPendingMoveBlocker = new Set<string>();
    for (const req of requests) {
      if (
        req.kind !== "EXTRA" &&
        (req.status === "PENDING" || req.status === "SPLIT_REQUESTED")
      ) {
        plansWithPendingMoveBlocker.add(req.planId);
      }
    }
    const tuteeNameById = new Map<string, string>();
    for (const item of rows) {
      for (const person of item.plan.participants) {
        if (!tuteeNameById.has(person.tuteeId)) {
          tuteeNameById.set(person.tuteeId, person.tutee.englishName);
        }
      }
    }
    // Read execution only for the bounded agenda results. Published actors and
    // roster keys remain the evidence used to match consent and personal access.
    const liveRows = rows.filter((row) => !row.sessions.length);
    const planIds = [...new Set(liveRows.map((row) => row.planId))];
    const relevantPlans = role === "tutee"
      ? [...rows.map((row) => row.plan), ...requests.map((request) => request.plan)]
      : liveRows.map((row) => row.plan);
    const participantIds = [...new Set(relevantPlans.flatMap((plan) => plan.participants.map((person) => person.id)))];
    const currentResponses = requests.flatMap((request) =>
      request.offers.find((offer) => offer.id === request.currentOfferId)?.responses ?? []);
    const [planExecutions, participantExecutions, responseExecutions] = await Promise.all([
      planIds.length ? tx.sessionPlanExecution.findMany({ where: { planId: { in: planIds } } }) : [],
      participantIds.length ? tx.sessionParticipantExecution.findMany({ where: { participantId: { in: participantIds } }, select: { participantId: true, tuteeId: true } }) : [],
      currentResponses.length ? tx.sessionResponseExecution.findMany({ where: { responseId: { in: currentResponses.map((response) => response.id) } }, select: { responseId: true, userId: true, profileKind: true, profileId: true } }) : [],
    ]);
    const executionByPlan = new Map(planExecutions.map((row) => [row.planId, row]));
    // A dated move or mapped school day is not the recurring assignment's slot.
    // Only the extra-session picker requests current clocks; ordinary agenda
    // callers retain their existing projection and perform no additional read.
    const currentPairingIds = options.includeRecurringSchedule ? [...new Set(rows.flatMap((row) => {
      const execution = executionByPlan.get(row.planId);
      const mappings = execution ? new Map(executionAssignments.parse(execution.assignments)
        .map((mapping) => [mapping.sourcePairingId, mapping.targetPairingId])) : null;
      return row.plan.assignments.map((assignment) => mappings?.get(assignment.pairingId) ?? assignment.pairingId);
    }))] : [];
    const canTutorWrite =
      role === "tutor" &&
      tutor?.status === "ACTIVE" &&
      !account.tutorAccessRevoked;
    const [currentPairings, tutorExtraPairings] = await Promise.all([
      currentPairingIds.length
        ? tx.pairing.findMany({
            where: { id: { in: currentPairingIds } },
            select: {
              id: true,
              dayOfWeek: true,
              startMin: true,
              endMin: true,
              scheduleConfirmed: true,
              roomId: true,
              scheduleEffectiveFrom: true,
            },
          })
        : Promise.resolve([]),
      canTutorWrite &&
      options.includeRecurringSchedule &&
      tutor?.id &&
      typeof tx.pairing?.findMany === "function"
        ? tx.pairing.findMany({
            where: {
              tutorId: tutor.id,
              term: { active: true },
              tutor: { status: "ACTIVE" },
            },
            include: extraPairingInclude,
            orderBy: { id: "asc" },
          })
        : Promise.resolve([]),
    ]);
    const extraPairingSources = (() => {
      if (!options.includeRecurringSchedule || !canTutorWrite) return undefined;
      return tutorExtraPairings;
    })();
    const activeExtraPairingSources = await (async () => {
      if (!extraPairingSources) return undefined;
      if (!extraPairingSources.length) return [];
      const superseded =
        typeof tx.pairingExecutionSuccessor?.findMany === "function"
          ? new Set(
              await supersededPairingIds(
                tx,
                extraPairingSources.map((row) => row.id),
              ),
            )
          : new Set<string>();
      const liveRows = extraPairingSources.filter(
        (row) => !superseded.has(row.id),
      );
      const today = publication.today;
      const result: {
        id: string;
        primaryPairingId: string;
        pairingIds: string[];
        subjects: string[];
        tutees: { id: string; name: string }[];
        roomId: string | null;
        roomName: string | null;
        recurringSchedule: RecurringSchedule;
        defaultDate: string;
        defaultStartMin: number;
      }[] = [];
      for (const entry of pairingEntries(liveRows)) {
        if (entry.groupStatus === "needsRepair") continue;
        const tuteeById = new Map<string, { id: string; name: string }>();
        for (const pairing of entry.pairings) {
          for (const member of pairing.tutees) {
            if (!tuteeById.has(member.tuteeId)) {
              tuteeById.set(member.tuteeId, {
                id: member.tuteeId,
                name: member.tutee.englishName,
              });
            }
          }
        }
        const sortedTuteeIds = [...tuteeById.keys()].sort();
        if (!sortedTuteeIds.length) continue;
        const term = entry.primary.term;
        const refresh = refreshSchedules.get(term.id);
        const termStartDate = termDateKey(term.startDate);
        const termEndDate = termDateKey(term.endDate);
        const refreshExecuteAt =
          refresh?.state === "SCHEDULED" ? refresh.executeAt : null;
        let defaultDate = eligibleExtraPairingDefaultDate({
          today,
          termStartDate,
          termEndDate,
          refreshExecuteAt,
          now,
          timeZone,
        });
        if (!defaultDate) continue;
        const defaultStartMin =
          entry.primary.scheduleConfirmed &&
          entry.primary.startMin >= 0 &&
          entry.primary.startMin <= 1395
            ? entry.primary.startMin
            : DEFAULT_EXTRA_START_MIN;
        // If today's default start clock has already passed, prefill tomorrow
        // when tomorrow still fits within the term and refresh boundary.
        if (defaultDate === today) {
          let todaySlotPassed = false;
          try {
            todaySlotPassed =
              plannedWindow(
                { date: today, startMin: defaultStartMin, online: true },
                timeZone,
              ).startsAt <= now;
          } catch {
            todaySlotPassed = false;
          }
          if (todaySlotPassed) {
            const tomorrow = addPlanningDays(today, 1);
            const nextDate = eligibleExtraPairingDefaultDate({
              today,
              termStartDate:
                termStartDate && termStartDate > tomorrow
                  ? termStartDate
                  : tomorrow,
              termEndDate,
              refreshExecuteAt,
              now,
              timeZone,
            });
            if (nextDate) defaultDate = nextDate;
          }
        }
        result.push({
          id: entry.id,
          primaryPairingId: entry.primary.id,
          pairingIds: entry.pairings.map((row) => row.id),
          subjects: [...new Set(entry.pairings.map((row) => row.subject))],
          tutees: sortedTuteeIds.map((id) => tuteeById.get(id)!),
          roomId: entry.primary.roomId,
          roomName: entry.primary.roomId
            ? (roomNameById.get(entry.primary.roomId) ?? null)
            : null,
          recurringSchedule: {
            dayOfWeek: entry.primary.dayOfWeek,
            startMin: entry.primary.startMin,
            endMin: entry.primary.endMin,
            scheduleConfirmed: entry.primary.scheduleConfirmed,
          },
          defaultDate,
          defaultStartMin,
        });
      }
      return result;
    })();
    const recurringSchedules = new Map<string, RecurringSchedule>(
      currentPairings.map(({ id, dayOfWeek, startMin, endMin, scheduleConfirmed }) => [
        id,
        { dayOfWeek, startMin, endMin, scheduleConfirmed },
      ]),
    );
    const currentPairingDetails = new Map<string, PairingScheduleDetail>(
      currentPairings.map(({ id, ...detail }) => [id, detail]),
    );
    const agendaDateTimeParser = options.includeRecurringSchedule
      ? createProgramDateTimeParser()
      : null;
    const executingStudent = new Map(participantExecutions.map((row) => [row.participantId, row.tuteeId]));
    const executionByResponse = new Map(responseExecutions.map((row) => [row.responseId, row]));
    const pendingIds = new Set(currentResponses.filter((response) => response.state === "PENDING").map((response) => response.id));
    const pendingExecutions = responseExecutions.filter((row) => pendingIds.has(row.responseId));
    const tutorIds = [...new Set([...planExecutions.map((row) => row.tutorId), ...pendingExecutions.filter((row) => row.profileKind === "TUTOR").map((row) => row.profileId)])];
    const studentIds = [...new Set([...executingStudent.values(), ...pendingExecutions.filter((row) => row.profileKind === "TUTEE").map((row) => row.profileId)])];
    const [tutorProfiles, studentProfiles] = await Promise.all([
      tutorIds.length ? tx.tutor.findMany({ where: { id: { in: tutorIds } }, select: { id: true, englishName: true } }) : [],
      studentIds.length ? tx.tutee.findMany({ where: { id: { in: studentIds } }, select: { id: true, englishName: true } }) : [],
    ]);
    const tutorNames = new Map(tutorProfiles.map((row) => [row.id, row.englishName]));
    const studentNames = new Map(studentProfiles.map((row) => [row.id, row.englishName]));
    const currentStudents = new Set(context.currentStudentIds);
    const ownedSources = (plan: {
      participants: readonly { id: string; tuteeId: string }[];
    }) =>
      plan.participants
        .filter((person) =>
          currentStudents.has(
            executingStudent.get(person.id) ?? person.tuteeId,
          ),
        )
        .map((person) => person.tuteeId);
    const projectedEntries: {
      row: AgendaCohortRow;
      projectedRows: ReturnType<typeof projectAgendaCohort>;
    }[] = [];
    const pausedPlanIds: string[] = [];
    const seenPausedPlanIds = new Set<string>();
    const redactLiveExcuseText =
      role === "tutor" && tutor?.status !== "ACTIVE" ? () => true : undefined;
    for (const row of rows) {
      if (
        row.refreshSuppressed ||
        (!row.sessions.length &&
          sessionRefreshSuppressed(
            row,
            refreshSchedules.get(row.plan.termId),
            now,
          ))
      )
        continue;
      const rowContext =
        role === "tutee"
          ? { ...context, owned: ownedSources(row.plan) }
          : context;
      const projectedRows = projectAgendaCohort(
        { ...row, tuteeExcuses: excusesByCohort.get(row.id) ?? [] },
        role,
        rowContext,
        roomNameById,
        calendarSnapshot,
        now,
        false,
        tutoringPauses,
        options.includeRecurringSchedule ? null : undefined,
        options.includeRecurringSchedule ? null : undefined,
        redactLiveExcuseText,
      );
      if (
        projectedRows.some((projected) => projected.canArrangeException) &&
        !seenPausedPlanIds.has(row.planId)
      ) {
        seenPausedPlanIds.add(row.planId);
        pausedPlanIds.push(row.planId);
      }
      projectedEntries.push({ row, projectedRows });
    }
    const currentPausedPlanIds = pausedPlanIds.length
      ? await filterCurrentSessionPlanIds(tx, pausedPlanIds, { readOnly: true })
      : new Set<string>();
    const cohorts = [];
    for (const { row, projectedRows } of projectedEntries) {
      if (
        projectedRows.some((projected) => projected.canArrangeException) &&
        !currentPausedPlanIds.has(row.planId)
      ) {
        for (const projected of projectedRows) {
          projected.canArrangeException = false;
          projected.unavailable = true;
        }
      }
      const execution = executionByPlan.get(row.planId);
      if (execution && !row.sessions.length) {
        const assignmentMap = new Map(executionAssignments.parse(execution.assignments).map((mapping) => [mapping.sourcePairingId, mapping.targetPairingId]));
        const studentMap = new Map(row.participants.map((person) => [person.tuteeId, executingStudent.get(person.id)]));
        for (const projected of projectedRows) {
          projected.tutorId = execution.tutorId;
          projected.tutorName = tutorNames.get(execution.tutorId) ?? fail("The executing tutor profile is unavailable.", "CONFLICT");
          projected.pairingIds = projected.pairingIds.map((pairingId) => assignmentMap.get(pairingId) ?? pairingId);
          projected.primaryPairingId = projected.primaryPairingId ? assignmentMap.get(projected.primaryPairingId) ?? projected.primaryPairingId : null;
          projected.tutees = projected.tutees.map((person) => {
            const id = studentMap.get(person.id);
            return id
              ? {
                  id,
                  name:
                    studentNames.get(id) ??
                    fail("The executing learner profile is unavailable.", "CONFLICT"),
                  ...(person.excuse ? { excuse: person.excuse } : {}),
                }
              : person;
          });
          if (projected.pausedTutees) projected.pausedTutees = projected.pausedTutees.map((person) => {
            const id = studentMap.get(person.id);
            return id ? { id, name: studentNames.get(id) ?? fail("The executing learner profile is unavailable.", "CONFLICT") } : person;
          });
        }
      }
      if (options.includeRecurringSchedule)
        for (const projected of projectedRows) {
          projected.recurringSchedule = projected.primaryPairingId
            ? recurringSchedules.get(projected.primaryPairingId) ?? null
            : null;
          const hasPendingMoveBlocker = plansWithPendingMoveBlocker.has(row.planId);
          if (
            role === "tutor" &&
            !projected.tutoringPaused &&
            !projected.unavailable &&
            !hasPendingMoveBlocker &&
            projected.primaryPairingId &&
            agendaDateTimeParser &&
            row.plan.term
          ) {
            const move = resolveNewScheduleMove(
              { ...row, plan: { ...row.plan, term: row.plan.term } },
              currentPairingDetails.get(projected.primaryPairingId),
              calendarSnapshot,
              tutoringPauses,
              refreshSchedules,
              roomNameById,
              now,
              agendaDateTimeParser,
            );
            if (move) {
              projected.newScheduleMove = {
                date: move.date,
                startMin: move.startMin,
                endMin: move.endMin,
                startsAt: move.startsAt,
                roomId: move.roomId,
                roomName: move.roomName,
              };
            }
          }
        }
      cohorts.push(...projectedRows);
    }
    const explicitOfferIds = new Set<string>();
    const unpausedOfferIds: string[] = [];
    for (const request of requests) {
      const offer = request.offers.find((row) => row.id === request.currentOfferId);
      if (!offer) continue;
      if (isRegularTutoringPaused(offer.date, tutoringPauses)) {
        explicitOfferIds.add(offer.id);
      } else {
        unpausedOfferIds.push(offer.id);
      }
    }
    if (unpausedOfferIds.length) {
      const explicitNotices = await tx.sessionNotice.findMany({
        where: {
          offerId: { in: unpausedOfferIds },
          attemptStartedAt: { not: null },
          context: { path: ["requiresExplicitAcceptance"], equals: true },
        },
        select: { offerId: true },
        distinct: ["offerId"],
      });
      for (const row of explicitNotices) {
        if (row.offerId) explicitOfferIds.add(row.offerId);
      }
    }
    const projected = [];
    for (const request of requests) {
      const source = rowById.get(request.cohortId);
      const offer = request.offers.find((row) => row.id === request.currentOfferId);
      if (source && (source.refreshSuppressed || sessionRefreshSuppressed(source, refreshSchedules.get(source.plan.termId), now)) ||
        offer && sessionExceedsRefresh(offer, refreshSchedules.get(request.plan.termId))) continue;
      const requestOwned = role === "tutee" ? ownedSources(request.plan) : owned;
      if (
        role === "tutee" &&
        !ids(request.participantIds).some((id) => requestOwned.includes(id))
      )
        continue;
      const responseName = (response: Request["offers"][number]["responses"][number]) => {
        const pin = response.state === "PENDING" ? executionByResponse.get(response.id) : undefined;
        if (pin) {
          const names = pin.profileKind === "TUTOR" ? tutorNames : studentNames;
          return names.get(pin.profileId) ?? fail("The executing response profile is unavailable.", "CONFLICT");
        }
        return response.actorKey.startsWith("tutor:") ? request.plan.tutor.englishName
          : request.plan.participants.find((person) => `tutee:${person.tuteeId}` === response.actorKey)?.tutee.englishName ?? "Tutee";
      };
      const responses =
        offer?.responses
          .filter(
            (response) =>
              role === "tutor" ||
              (executionByResponse.get(response.id)?.userId ?? response.actorUserId) === actor.id ||
              response.actorKey.startsWith("tutor:"),
          )
          .map((response) => ({
            id: response.id,
            actorKey: response.actorKey,
            name: responseName(response),
            state: response.state,
            deadline: response.deadline,
            deliveredAt: response.deliveredAt,
            acceptedBy: response.acceptedBy,
            isMe: (executionByResponse.get(response.id)?.userId ?? response.actorUserId) === actor.id,
          })) ?? [];
      const requiresExplicitAcceptance = Boolean(
        offer && explicitOfferIds.has(offer.id),
      );
      const effectiveCutoffAt = offer
        ? effectiveOfferCutoffAt(
            offer.cutoffAt,
            offer.startsAt,
            source?.startsAt ?? offer.startsAt,
          )
        : null;
      const cutoffReached = Boolean(
        effectiveCutoffAt && effectiveCutoffAt.getTime() <= now.getTime(),
      );
      const hasOpenPendingResponse =
        offer?.responses.some(
          (response) =>
            response.state === "PENDING" &&
            !isPendingResponseDueTimeout(response, {
              now,
              requiresExplicitAcceptance,
              cutoffReached,
            }),
        ) ?? false;
      const myResponses = responses
        .filter((response) => response.isMe)
        .sort((a, b) =>
          compareOwnedOfferResponses(a, b, {
            now,
            requiresExplicitAcceptance,
            cutoffReached,
          }),
        );
      const myResponse = myResponses[0] ?? null;
      projected.push({
        id: request.id,
        version: request.version,
        planId: request.planId,
        cohortId: request.cohortId,
        kind: request.kind,
        scope: request.scope,
        status: request.status,
        stage: request.stage,
        participantIds:
          role === "tutor"
            ? ids(request.participantIds)
            : ids(request.participantIds).filter((id) => requestOwned.includes(id)),
        currentOffer: offer
          ? {
              id: offer.id,
              date: offer.date,
              startMin: offer.startMin,
              endMin: offer.endMin,
              roomId: offer.roomId,
              online: offer.online,
              startsAt: offer.startsAt,
              endsAt: offer.endsAt,
              cutoffAt: offer.cutoffAt,
              ...(requiresExplicitAcceptance ? { requiresExplicitAcceptance: true } : {}),
              responses,
              myResponse,
              schoolClosed: !calendarSnapshot.resolve(offer.date).isSchoolDay,
              canReject:
                request.status === "PENDING" &&
                !cutoffReached &&
                myResponse?.state === "PENDING" &&
                !isPendingResponseDueTimeout(myResponse, {
                  now,
                  requiresExplicitAcceptance,
                  cutoffReached,
                }) &&
                (request.scope === "ONE" ||
                  !ids(request.rejectionKeys).includes(myResponse.actorKey)),
              canRequestSplit:
                request.kind !== "CANCEL" &&
                request.status === "PENDING" &&
                !cutoffReached &&
                hasOpenPendingResponse &&
                request.scope === "ALL" &&
                myResponses.some((response) =>
                  ids(request.rejectionKeys).includes(response.actorKey),
                ),
            }
          : null,
      });
    }
    const notices = await tx.sessionNotice.findMany({
      where: options.compactNotices
        ? {
            recipientUserId: actor.id,
            OR: [{ status: { not: "SENT" } }, { event: "deadline_missed" }],
          }
        : { recipientUserId: actor.id },
      orderBy: { createdAt: "desc" },
      take: 50,
      select: {
        id: true,
        requestId: true,
        event: true,
        status: true,
        lastError: true,
        acceptedAt: true,
        createdAt: true,
        context: true,
      },
    });
    const referencedRequestCohortIds = new Set(
      projected.map((request) => request.cohortId),
    );
    const visibleCohorts = cohorts.filter(
      (cohort) =>
        cohort.kind !== EXTRA_SOURCE_PLAN_KIND ||
        referencedRequestCohortIds.has(cohort.id),
    );
    // Optional at the type boundary for older consumers/fixtures, but always
    // returned by this reader. Newest work is bounded without claiming a total.
    const projectedCohortById = new Map(
      visibleCohorts.map((cohort) => [cohort.id, cohort]),
    );
    const suggestionOwnerByTuteeId = new Map<string, string | null>();
    if (
      suggestions.length > 0 &&
      typeof tx.studentProfileOwnership?.findMany === "function" &&
      typeof tx.user?.findMany === "function"
    ) {
      const rawTuteeIds = [...new Set(suggestions.map((row) => row.tuteeId))];
      const operationalByRaw =
        typeof tx.participantConsolidation?.findMany === "function"
          ? await executionParticipantIdsBatch(tx, "TUTEE", rawTuteeIds)
          : new Map(
              await Promise.all(
                rawTuteeIds.map(
                  async (rawId) =>
                    [rawId, await executionParticipantId(tx, "TUTEE", rawId)] as const,
                ),
              ),
            );
      const operationalIds = [...new Set(operationalByRaw.values())];
      const [ownerships, directUsers] = await Promise.all([
        tx.studentProfileOwnership.findMany({
          where: { tuteeId: { in: operationalIds } },
          select: { tuteeId: true, userId: true },
        }),
        tx.user.findMany({
          where: { studentId: { in: operationalIds } },
          select: { id: true, studentId: true },
        }),
      ]);
      const ownerByOp = new Map<string, string>();
      for (const user of directUsers) {
        if (user.studentId) ownerByOp.set(user.studentId, user.id);
      }
      for (const ownership of ownerships) {
        ownerByOp.set(ownership.tuteeId, ownership.userId);
      }
      for (const rawId of rawTuteeIds) {
        const opId = operationalByRaw.get(rawId) ?? rawId;
        suggestionOwnerByTuteeId.set(rawId, ownerByOp.get(opId) ?? null);
      }
    }
    const visibleSuggestions = [];
    for (const suggestion of suggestions) {
      const source = rowById.get(suggestion.cohortId);
      const projectedCohort = projectedCohortById.get(suggestion.cohortId);
      if (
        !projectedCohort ||
        projectedCohort.unavailable ||
        !isFormalizableSuggestion(suggestion, source, {
          now,
          refreshSchedule: source
            ? refreshSchedules.get(source.plan.termId)
            : undefined,
          tutoringPauses,
          ...(suggestionOwnerByTuteeId.has(suggestion.tuteeId)
            ? { ownerUserId: suggestionOwnerByTuteeId.get(suggestion.tuteeId) }
            : {}),
        })
      ) {
        continue;
      }
      const sourcePlan = source?.plan;
      if (
        role === "tutor" ||
        (sourcePlan && ownedSources(sourcePlan).includes(suggestion.tuteeId))
      ) {
        visibleSuggestions.push(suggestion);
      }
    }
    const backlogPage: { attendanceBacklogHasMore?: boolean } = {
      attendanceBacklogHasMore: backlogIdRows.length > 300,
    };
    const visibleCalendarDays = options.activeCalendarOnly
      ? calendar.filter(
          (day: { date: string; active?: boolean }) =>
            day.active !== false && day.date >= publication.start,
        )
      : calendar;
    const activeTerm =
      typeof tx.term?.findFirst === "function"
        ? await tx.term.findFirst({
            where: { active: true },
            orderBy: { createdAt: "desc" },
            select: { id: true, startDate: true, endDate: true },
          })
        : null;
    const activeTermStartDate = termDateKey(activeTerm?.startDate);
    const activeTermEndDate = termDateKey(activeTerm?.endDate);
    const activeTermRefresh = activeTerm
      ? refreshSchedules.get(activeTerm.id)
      : undefined;
    const extraSessionWindow = activeTerm
      ? {
          ...extraSessionWindowStatus({
            today: publication.today,
            termStartDate: activeTermStartDate,
            termEndDate: activeTermEndDate,
            refreshExecuteAt:
              activeTermRefresh?.state === "SCHEDULED"
                ? activeTermRefresh.executeAt
                : null,
            now,
            timeZone: publication.timeZone,
          }),
          endDate: activeTermEndDate,
        }
      : undefined;
    return {
      ...backlogPage,
      timeZone: publication.timeZone,
      ...(extraSessionWindow ? { extraSessionWindow } : {}),
      ...(agendaSettings.tuteeSessionExcuseCutoffDays !==
        DEFAULT_PROGRAM_TIMING_SETTINGS.tuteeSessionExcuseCutoffDays ||
      agendaSettings.tuteeSessionExcuseCutoffTimeEnabled !==
        DEFAULT_PROGRAM_TIMING_SETTINGS.tuteeSessionExcuseCutoffTimeEnabled ||
      agendaSettings.tuteeSessionExcuseCutoffMinutes !==
        DEFAULT_PROGRAM_TIMING_SETTINGS.tuteeSessionExcuseCutoffMinutes
        ? {
            tuteeExcuseCutoff: {
              cutoffDays: agendaSettings.tuteeSessionExcuseCutoffDays,
              cutoffTimeEnabled:
                agendaSettings.tuteeSessionExcuseCutoffTimeEnabled,
              cutoffMinutes: agendaSettings.tuteeSessionExcuseCutoffMinutes,
            },
          }
        : {}),
      windowStart: publication.start,
      windowEnd: publication.end,
      canTutorWrite,
      ...(activeExtraPairingSources !== undefined
        ? { extraPairingSources: activeExtraPairingSources }
        : {}),
      weeklyPublication: {
        // Deprecated compatibility field; never expose the publisher's global
        // diagnostic count through an individual participant's agenda.
        unavailable: 0,
        normalized: publication.normalized,
        preparedThrough: publication.prepareEnd,
      },
      rooms: roomRows,
      ...(tutoringPauses.length ? {
        tutoringPauses: tutoringPauses.map(({ date, endDate, schedulingEffect, active }) => ({ date, endDate, schedulingEffect, active })),
      } : {}),
      schoolCalendarDays: visibleCalendarDays.map(
        (day: {
          date: string;
          isSchoolDay: boolean;
          timetableWeekday?: number | null;
          active?: boolean;
        }) => ({
          date: day.date,
          isSchoolDay: day.isSchoolDay,
          timetableWeekday: day.timetableWeekday ?? null,
          active: day.active !== false,
        }),
      ),
      cohorts: visibleCohorts,
      requests: projected,
      suggestions: visibleSuggestions.map((row) => {
        const source = rowById.get(row.cohortId);
        const execution = source && !source.sessions.length ? executionByPlan.get(row.planId) : undefined;
        const participant = source?.participants.find((person) => person.tuteeId === row.tuteeId);
        const mappedTuteeId =
          execution && participant
            ? (executingStudent.get(participant.id) ?? row.tuteeId)
            : row.tuteeId;
        const mappedTuteeName =
          (mappedTuteeId !== row.tuteeId ? studentNames.get(mappedTuteeId) : undefined) ??
          tuteeNameById.get(row.tuteeId) ??
          "Tutee";
        return {
          id: row.id,
          planId: row.planId,
          cohortId: row.cohortId,
          tuteeId: mappedTuteeId,
          date: row.date,
          startMin: row.startMin,
          roomId: row.roomId,
          online: row.online,
          version: row.version,
          sourceVersion: row.sourceVersion,
          tuteeName: mappedTuteeName,
        };
      }),
      notices: notices.map((row) => ({
        ...row,
        context: sessionNoticeContext(row.context),
        actionRequired: row.event === "deadline_missed",
      })),
    };
    },
    { isolationLevel: "RepeatableRead" },
  );
}
