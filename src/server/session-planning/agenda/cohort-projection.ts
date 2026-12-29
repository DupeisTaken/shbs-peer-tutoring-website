import type { Prisma } from "../../../../generated/prisma";
import {
  isExtraSourcePlan,
  assignmentRoster,
  EXTRA_SOURCE_PLAN_KIND,
} from "~/lib/session-planning";
import {
  type SessionRefreshSchedule,
  sessionRefreshSuppressed,
} from "../refresh-boundary";
import {
  programDateKey,
  type createProgramDateTimeParser,
} from "~/lib/program-time";
import type { createSchoolCalendarSnapshot } from "~/lib/school-calendar";
import {
  type TutoringPauseRange,
  isRegularTutoringPaused,
} from "~/lib/tutoring-policy";
import type { TransactionDb } from "~/server/transactions";
import {
  type TuteeExcuseStatus,
  areAllCohortTuteesExcused,
} from "~/lib/tutee-excuse";
import { executionAssignments } from "~/server/participant-execution";
import { fail, ids } from "../core";
import {
  type RecurringSchedule,
  type NewScheduleMove,
  type PairingScheduleDetail,
  resolveNewScheduleMove,
} from "../schedule-calc";
import { filterCurrentSessionPlanIds } from "../source-currency";
import type {
  AgendaActorContext,
  AgendaCohortRow,
  AgendaTuteeExcuse,
} from "./shared";

/** History reads captured planning evidence, never live Pairings or actual attendance.
 * A fully moved/cancelled source can have no remaining cohort joins; its immutable
 * published assignment roster still identifies the planned source participants. */
export function projectAgendaCohort(
  row: AgendaCohortRow,
  role: "tutor" | "tutee",
  { owned, tutor }: AgendaActorContext,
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
  const pauseReasons = row.participants.filter(
    (person) =>
      person.tutoringPauseSuppressed &&
      (role === "tutor" || owned.includes(person.tuteeId)),
  );
  const policyPaused = isRegularTutoringPaused(row.date, tutoringPauses);
  const paused = policyPaused ? pauseReasons : [];
  const restorationBlocked =
    !history && !policyPaused && pauseReasons.length > 0;
  const ordinaryUnavailable =
    !history &&
    !policyPaused &&
    row.participants.some(
      (person) =>
        person.calendarSuppressed &&
        person.status === "CANCELLED" &&
        (role === "tutor" || owned.includes(person.tuteeId)),
    );
  const isExtraSource = isExtraSourcePlan(row.plan);
  const activePersonal = roster.filter(
    (person) => role === "tutor" || owned.includes(person.tuteeId),
  );
  const eligible = isExtraSource
    ? row.participants.filter(
        (person) => role === "tutor" || owned.includes(person.tuteeId),
      )
    : activePersonal.length
      ? activePersonal
      : paused;
  const tutoringPaused =
    !isExtraSource && paused.length > 0 && !activePersonal.length;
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
    (row.tuteeExcuses ?? []).map((excuse) => [excuse.tuteeId, excuse.status]),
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
        row.plan.kind === "EXTRA"
          ? row.rescheduled
          : role === "tutee"
            ? personal.some((person) => person.scheduleOverride)
            : row.rescheduled ||
              roster.some((person) => person.scheduleOverride),
      schoolClosed: !calendarSnapshot.resolve(row.date).isSchoolDay,
      unavailable: isExtraSource
        ? row.sourceInvalidated
        : restorationBlocked ||
          (!activePersonal.length && ordinaryUnavailable) ||
          (row.sourceInvalidated && !paused.length),
      ...(!isExtraSource && paused.length
        ? {
            tutoringPaused,
            canArrangeException:
              !history &&
              !row.refreshSuppressed &&
              !row.sessions.length &&
              row.startsAt > now,
            pausedTutees: paused.map((person) => ({
              id: person.tuteeId,
              name: person.tutee.englishName,
            })),
          }
        : {}),
      status: row.refreshSuppressed
        ? "CANCELLED"
        : role === "tutee" &&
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

export type ProjectedAgendaCohort = ReturnType<
  typeof projectAgendaCohort
>[number];

export async function projectLiveAgendaCohorts(
  tx: TransactionDb,
  params: {
    rows: AgendaCohortRow[];
    role: "tutor" | "tutee";
    context: AgendaActorContext;
    ownedSources: (plan: {
      participants: readonly { id: string; tuteeId: string }[];
    }) => string[];
    excusesByCohort: ReadonlyMap<string, AgendaTuteeExcuse[]>;
    refreshSchedules: ReadonlyMap<string, SessionRefreshSchedule>;
    roomNameById: ReadonlyMap<string, string>;
    calendarSnapshot: ReturnType<typeof createSchoolCalendarSnapshot>;
    tutoringPauses: readonly TutoringPauseRange[];
    now: Date;
    includeRecurringSchedule: boolean;
    executionByPlan: ReadonlyMap<
      string,
      { tutorId: string; assignments: Prisma.JsonValue }
    >;
    executingStudent: ReadonlyMap<string, string>;
    tutorNames: ReadonlyMap<string, string>;
    studentNames: ReadonlyMap<string, string>;
    recurringSchedules: ReadonlyMap<string, RecurringSchedule>;
    currentPairingDetails: ReadonlyMap<string, PairingScheduleDetail>;
    plansWithPendingMoveBlocker: ReadonlySet<string>;
    agendaDateTimeParser: ReturnType<typeof createProgramDateTimeParser> | null;
  },
): Promise<ProjectedAgendaCohort[]> {
  const {
    rows,
    role,
    context,
    ownedSources,
    excusesByCohort,
    refreshSchedules,
    roomNameById,
    calendarSnapshot,
    tutoringPauses,
    now,
    includeRecurringSchedule,
    executionByPlan,
    executingStudent,
    tutorNames,
    studentNames,
    recurringSchedules,
    currentPairingDetails,
    plansWithPendingMoveBlocker,
    agendaDateTimeParser,
  } = params;
  const { tutor } = context;

  const projectedEntries: {
    row: AgendaCohortRow;
    projectedRows: ProjectedAgendaCohort[];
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
      includeRecurringSchedule ? null : undefined,
      includeRecurringSchedule ? null : undefined,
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

  const cohorts: ProjectedAgendaCohort[] = [];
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
      const assignmentMap = new Map(
        executionAssignments
          .parse(execution.assignments)
          .map((mapping) => [mapping.sourcePairingId, mapping.targetPairingId]),
      );
      const studentMap = new Map(
        row.participants.map((person) => [
          person.tuteeId,
          executingStudent.get(person.id),
        ]),
      );
      for (const projected of projectedRows) {
        projected.tutorId = execution.tutorId;
        projected.tutorName =
          tutorNames.get(execution.tutorId) ??
          fail("The executing tutor profile is unavailable.", "CONFLICT");
        projected.pairingIds = projected.pairingIds.map(
          (pairingId) => assignmentMap.get(pairingId) ?? pairingId,
        );
        projected.primaryPairingId = projected.primaryPairingId
          ? (assignmentMap.get(projected.primaryPairingId) ??
            projected.primaryPairingId)
          : null;
        projected.tutees = projected.tutees.map((person) => {
          const id = studentMap.get(person.id);
          return id
            ? {
                id,
                name:
                  studentNames.get(id) ??
                  fail(
                    "The executing learner profile is unavailable.",
                    "CONFLICT",
                  ),
                ...(person.excuse ? { excuse: person.excuse } : {}),
              }
            : person;
        });
        if (projected.pausedTutees)
          projected.pausedTutees = projected.pausedTutees.map((person) => {
            const id = studentMap.get(person.id);
            return id
              ? {
                  id,
                  name:
                    studentNames.get(id) ??
                    fail(
                      "The executing learner profile is unavailable.",
                      "CONFLICT",
                    ),
                }
              : person;
          });
      }
    }
    if (includeRecurringSchedule)
      for (const projected of projectedRows) {
        projected.recurringSchedule = projected.primaryPairingId
          ? (recurringSchedules.get(projected.primaryPairingId) ?? null)
          : null;
        const hasPendingMoveBlocker = plansWithPendingMoveBlocker.has(
          row.planId,
        );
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
  return cohorts;
}
