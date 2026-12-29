import type { z } from "zod";
import {
  type datedRoomScheduleInput,
  type DatedRoomEvent,
  type DatedRoomScheduleDay,
} from "~/lib/dated-room-schedule";
import { calendarIsoWeekday } from "~/lib/schedule-notices";
import { pairingEntries } from "~/lib/pairing-groups";
import { createSchoolCalendarSnapshot, schoolCalendarRangeDates } from "~/lib/school-calendar";
import { isRegularTutoringPaused } from "~/lib/tutoring-policy";
import {
  plannedWindow,
  planningWeeks,
} from "~/lib/session-planning";
import { programDateKey, storedCalendarDateKey } from "~/lib/program-time";
import { getProgramTimeZone } from "~/server/program/time-zone-reader";
import {
  activePairingRosterWhere,
  executionAssignments,
  supersededPairingIds,
} from "~/server/participant-execution";
import { programRoomOrder } from "~/server/room-order";
import {
  evaluateOrdinaryCohorts,
  isOrdinaryRegularCohort,
  type OrdinaryCohortStatus,
} from "~/server/session-planning/room-occupancy";
import { INVALIDATED_SCHEDULE_FINGERPRINT } from "~/server/session-planning/core";
import {
  isPendingOfferHoldLive,
  readSessionRefreshSchedules,
  readSessionRequestSources,
  sessionRefreshSuppressed,
} from "~/server/session-planning/refresh-boundary";
import type { DomainDb } from "~/server/transactions";

const COHORT_QUERY_LIMIT = 2000;
const REQUEST_QUERY_LIMIT = 500;

/**
 * Read-only, privacy-safe dated room occupancy for active tutors over a bounded
 * date range (`<= 14` days). Combines:
 * 1. Confirmed dated `SessionPlanCohort` rows (regular, rescheduled, extra),
 *    pruning stale un-reconciled ordinary projections via `evaluateOrdinaryCohorts`.
 * 2. Live `PENDING` reschedule/extra room holds (anonymized as `PENDING_HOLD`).
 * 3. Projected recurring pairings for dates beyond the materialized planning
 *    horizon (respecting school closures, timetable swaps, pauses, and cutovers).
 * 4. `RoomUnavailability` blocks mapped to each date's civil weekday.
 *
 * Never exposes tutee names, private notes, or negotiation text.
 */
export async function datedRoomSchedule(
  db: DomainDb,
  tutorId: string,
  input: z.infer<typeof datedRoomScheduleInput>,
  now = new Date(),
) {
  const dates = schoolCalendarRangeDates(input.from, input.to);
  const timeZone = await getProgramTimeZone(db);
  const today = programDateKey(now, timeZone);
  const weeks = planningWeeks(now, timeZone);

  const [
    superseded,
    rooms,
    schoolCalendarRows,
    tutoringPauses,
    blocks,
    cohorts,
    pendingRequests,
    refreshSchedules,
    activeTerm,
  ] = await Promise.all([
    supersededPairingIds(db),
    db.room.findMany({
      orderBy: [...programRoomOrder],
      select: { id: true, name: true },
    }),
    db.schoolCalendarDay.findMany({
      where: { date: { gte: input.from, lte: input.to } },
      select: {
        date: true,
        isSchoolDay: true,
        timetableWeekday: true,
        active: true,
        version: true,
        scheduleRevision: true,
      },
    }),
    db.programCalendarDay.findMany({
      where: { active: true, schedulingEffect: "PAUSE_REGULAR" },
      select: { date: true, endDate: true, active: true, schedulingEffect: true },
    }),
    db.roomUnavailability.findMany({
      where: input.roomId ? { roomId: input.roomId } : undefined,
      select: {
        id: true,
        roomId: true,
        dayOfWeek: true,
        startMin: true,
        endMin: true,
        reason: true,
      },
    }),
    db.sessionPlanCohort.findMany({
      where: {
        date: { gte: input.from, lte: input.to },
        status: { in: ["SCHEDULED", "RECORDED"] },
        refreshSuppressed: false,
        online: false,
        roomId: input.roomId ?? { not: null },
      },
      include: {
        plan: {
          select: {
            id: true,
            kind: true,
            termId: true,
            tutorId: true,
            originalDate: true,
            tutor: {
              select: {
                id: true,
                englishName: true,
                username: true,
                user: { select: { username: true } },
              },
            },
            assignments: {
              select: { pairingId: true, subject: true, primary: true },
            },
            _count: {
              select: {
                requests: {
                  where: { status: { in: ["PENDING", "SPLIT_REQUESTED"] } },
                },
              },
            },
          },
        },
        participants: {
          where: { status: { in: ["SCHEDULED", "RECORDED"] } },
          select: { id: true, scheduleOverride: true },
        },
      },
      take: COHORT_QUERY_LIMIT + 1,
    }),
    db.sessionPlanningRequest.findMany({
      where: {
        status: "PENDING",
        kind: { not: "CANCEL" },
        offers: {
          some: {
            date: { gte: input.from, lte: input.to },
            online: false,
            roomId: input.roomId ?? { not: null },
          },
        },
      },
      include: {
        offers: {
          select: {
            id: true,
            date: true,
            startMin: true,
            endMin: true,
            startsAt: true,
            endsAt: true,
            roomId: true,
            online: true,
            cutoffAt: true,
          },
        },
        plan: { select: { termId: true, tutorId: true } },
      },
      take: REQUEST_QUERY_LIMIT + 1,
    }),
    readSessionRefreshSchedules(db),
    db.term.findFirst({
      where: { active: true },
      select: { id: true, startDate: true, endDate: true },
    }),
  ]);

  const truncated =
    cohorts.length > COHORT_QUERY_LIMIT ||
    pendingRequests.length > REQUEST_QUERY_LIMIT;
  if (cohorts.length > COHORT_QUERY_LIMIT) {
    cohorts.length = COHORT_QUERY_LIMIT;
  }
  if (pendingRequests.length > REQUEST_QUERY_LIMIT) {
    pendingRequests.length = REQUEST_QUERY_LIMIT;
  }

  const calendarSnapshot = createSchoolCalendarSnapshot(schoolCalendarRows);
  const allowedRoomIds = new Set(
    input.roomId
      ? rooms.filter((room) => room.id === input.roomId).map((room) => room.id)
      : rooms.map((room) => room.id),
  );

  // Resolve any transferred plan execution tutor IDs across both cohorts and pending holds.
  const planIds = [
    ...new Set([
      ...cohorts.map((cohort) => cohort.planId),
      ...pendingRequests.map((request) => request.planId),
    ]),
  ];
  const executions = planIds.length
    ? await db.sessionPlanExecution.findMany({
        where: { planId: { in: planIds } },
        select: { planId: true, tutorId: true, assignments: true },
      })
    : [];
  const executionByPlanId = new Map(executions.map((row) => [row.planId, row]));

  const tutorById = new Map(
    cohorts.map((cohort) => [cohort.plan.tutorId, cohort.plan.tutor]),
  );
  const remappedTutorIds = [
    ...new Set(
      executions
        .map((row) => row.tutorId)
        .filter((id) => !tutorById.has(id)),
    ),
  ];
  const remappedTutors = remappedTutorIds.length
    ? await db.tutor.findMany({
        where: { id: { in: remappedTutorIds } },
        select: {
          id: true,
          englishName: true,
          username: true,
          user: { select: { username: true } },
        },
      })
    : [];
  for (const tutor of remappedTutors) {
    tutorById.set(tutor.id, tutor);
  }

  // Filter out stale future ordinary projections whose live pairing moved/split/changed room.
  const liveCohorts = cohorts.filter(
    (cohort) =>
      cohort.roomId &&
      allowedRoomIds.has(cohort.roomId) &&
      cohort.participants.length > 0 &&
      !sessionRefreshSuppressed(
        cohort,
        refreshSchedules.get(cohort.plan.termId),
        now,
      ),
  );

  // Pending negotiations defer ordinary reconciliation, so their original
  // cohort still holds its room even after a weekly pairing edit.
  const ordinaryCandidates = liveCohorts.filter(
    (cohort) =>
      cohort.status === "SCHEDULED" &&
      cohort.startsAt > now &&
      isOrdinaryRegularCohort(cohort) &&
      cohort.participants.every((person) => !person.scheduleOverride) &&
      (cohort.plan._count?.requests ?? 0) === 0,
  );

  const ordinaryStatus = ordinaryCandidates.length
    ? await evaluateOrdinaryCohorts(
        db,
        ordinaryCandidates,
        calendarSnapshot,
        new Set(),
        executions,
      )
    : new Map<string, OrdinaryCohortStatus>();
  const ordinaryCandidateIds = new Set(ordinaryCandidates.map((c) => c.id));

  const eventsByDate = new Map<string, DatedRoomEvent[]>(
    dates.map((date) => [date, []]),
  );

  for (const cohort of liveCohorts) {
    if (!cohort.roomId) continue;
    if (
      ordinaryCandidateIds.has(cohort.id) &&
      (ordinaryStatus.get(cohort.id)?.roomLive === false ||
        isRegularTutoringPaused(cohort.date, tutoringPauses))
    ) {
      continue;
    }
    const execution = executionByPlanId.get(cohort.planId);
    const effectiveTutorId = execution?.tutorId ?? cohort.plan.tutorId;
    const tutorInfo =
      effectiveTutorId === cohort.plan.tutorId
        ? cohort.plan.tutor
        : (tutorById.get(effectiveTutorId) ?? cohort.plan.tutor);
    const subjects = [
      ...new Set(
        [...cohort.plan.assignments]
          .sort((a, b) => Number(b.primary) - Number(a.primary))
          .map((a) => a.subject),
      ),
    ];
    const kind: DatedRoomEvent["kind"] =
      cohort.plan.kind === "EXTRA"
        ? "EXTRA"
        : cohort.rescheduled || cohort.date !== cohort.plan.originalDate
          ? "RESCHEDULED"
          : "REGULAR";

    eventsByDate.get(cohort.date)?.push({
      id: `cohort:${cohort.id}`,
      cohortId: cohort.id,
      roomId: cohort.roomId,
      date: cohort.date,
      startMin: cohort.startMin,
      endMin: cohort.endMin,
      kind,
      subject: subjects.join(" / ") || null,
      tutorName: tutorInfo.englishName,
      tutorUsername: tutorInfo.user?.username ?? tutorInfo.username ?? null,
      isMine: effectiveTutorId === tutorId,
      reason: null,
      projected: false,
    });
  }

  // Overlay live PENDING reschedule/extra room holds without revealing private details.
  if (pendingRequests.length > 0) {
    const requestSources = await readSessionRequestSources(
      db,
      pendingRequests,
    );
    for (const request of pendingRequests) {
      const offer = request.offers.find(
        (row) => row.id === request.currentOfferId,
      );
      if (
        !offer ||
        offer.online ||
        !offer.roomId ||
        !allowedRoomIds.has(offer.roomId) ||
        offer.date < input.from ||
        offer.date > input.to
      )
        continue;
      if (
        !isPendingOfferHoldLive({
          requestKind: request.kind,
          offer,
          source: requestSources.get(request.cohortId),
          termId: request.plan.termId,
          schedules: refreshSchedules,
          now,
        })
      )
        continue;
      const pendingExecution = executionByPlanId.get(request.planId);
      const pendingTutorId = pendingExecution?.tutorId ?? request.plan.tutorId;
      eventsByDate.get(offer.date)?.push({
        id: `hold:${request.id}:${offer.id}`,
        cohortId: null,
        roomId: offer.roomId,
        date: offer.date,
        startMin: offer.startMin,
        endMin: offer.endMin,
        kind: "PENDING_HOLD",
        subject: null,
        tutorName: null,
        tutorUsername: null,
        isMine: pendingTutorId === tutorId,
        reason: null,
        projected: false,
      });
    }
  }

  // Project confirmed recurring pairings for unmaterialized dates from today onward
  // (including Sundays before weekly materialization runs and future weeks beyond prepareEnd).
  const futureProjectionDates = dates.filter((date) => date >= today);
  if (futureProjectionDates.length > 0 && activeTerm) {
    const termStart = activeTerm.startDate
      ? storedCalendarDateKey(activeTerm.startDate)
      : null;
    const termEnd = activeTerm.endDate
      ? storedCalendarDateKey(activeTerm.endDate)
      : null;
    const scheduledRefresh = refreshSchedules.get(activeTerm.id);

    const [pairings, existingPlansOnDates] = await Promise.all([
      db.pairing.findMany({
        where: {
          id: { notIn: superseded },
          termId: activeTerm.id,
          tutor: { status: "ACTIVE" },
          ...activePairingRosterWhere(superseded),
        },
        orderBy: { id: "asc" },
        select: {
          id: true,
          groupId: true,
          group: { select: { primaryPairingId: true } },
          scheduleConfirmed: true,
          timeSlotId: true,
          subject: true,
          tutorId: true,
          roomId: true,
          dayOfWeek: true,
          startMin: true,
          endMin: true,
          scheduleEffectiveFrom: true,
          tutees: {
            where: { tutee: { status: { not: "INACTIVE" } } },
            select: { tuteeId: true },
          },
          tutor: {
            select: {
              englishName: true,
              username: true,
              user: { select: { username: true } },
            },
          },
        },
      }),
      db.sessionPlan.findMany({
        where: {
          kind: "REGULAR",
          originalDate: { in: futureProjectionDates },
          sourceScheduleFingerprint: { not: INVALIDATED_SCHEDULE_FINGERPRINT },
        },
        select: {
          id: true,
          originalDate: true,
          assignments: { select: { pairingId: true } },
        },
      }),
    ]);

    const futurePlanIds = existingPlansOnDates.map((plan) => plan.id);
    const futureExecutions = futurePlanIds.length
      ? await db.sessionPlanExecution.findMany({
          where: { planId: { in: futurePlanIds } },
          select: { planId: true, assignments: true },
        })
      : [];
    const futureExecByPlanId = new Map(
      futureExecutions.map((row) => [row.planId, row]),
    );

    const materializedKeys = new Set<string>();
    for (const plan of existingPlansOnDates) {
      for (const assignment of plan.assignments) {
        materializedKeys.add(`${plan.originalDate}:${assignment.pairingId}`);
      }
      const exec = futureExecByPlanId.get(plan.id);
      if (exec) {
        for (const remapped of executionAssignments.parse(exec.assignments)) {
          materializedKeys.add(
            `${plan.originalDate}:${remapped.targetPairingId}`,
          );
        }
      }
    }

    // Reuse publication grouping rules (`pairingEntries`) so incomplete/needsRepair
    // groups never project phantom lessons and primary effective dates match publication.
    type RoomUnit = {
      key: string;
      pairingIds: string[];
      roomId: string;
      dayOfWeek: number;
      startMin: number;
      endMin: number;
      effectiveFrom: string | null;
      subjects: string[];
      tutorId: string;
      tutorName: string;
      tutorUsername: string | null;
    };
    const units: RoomUnit[] = [];
    for (const entry of pairingEntries(pairings)) {
      const primary = entry.primary;
      const awaitingSchedule =
        entry.groupStatus === "awaiting" ||
        (!entry.groupId && !primary.scheduleConfirmed);
      if (awaitingSchedule || entry.groupStatus === "needsRepair") continue;
      if (
        !primary.roomId ||
        !allowedRoomIds.has(primary.roomId) ||
        (input.roomId && primary.roomId !== input.roomId) ||
        primary.dayOfWeek == null ||
        primary.startMin == null ||
        primary.endMin == null ||
        primary.startMin > 1395 ||
        (Array.isArray(primary.tutees) && primary.tutees.length === 0)
      ) {
        continue;
      }
      units.push({
        key: entry.groupId ? `group:${entry.groupId}` : `pairing:${primary.id}`,
        pairingIds: entry.pairings.map((row) => row.id),
        roomId: primary.roomId,
        dayOfWeek: primary.dayOfWeek,
        startMin: primary.startMin,
        endMin: primary.endMin,
        effectiveFrom: primary.scheduleEffectiveFrom,
        subjects: [...new Set(entry.pairings.map((row) => row.subject))],
        tutorId: primary.tutorId,
        tutorName: primary.tutor.englishName,
        tutorUsername:
          primary.tutor.user?.username ?? primary.tutor.username ?? null,
      });
    }

    for (const date of futureProjectionDates) {
      if (termStart && date < termStart) continue;
      if (termEnd && date > termEnd) continue;
      const day = calendarSnapshot.resolve(date);
      if (!day.isSchoolDay || day.effectiveTimetableWeekday === null) continue;
      if (isRegularTutoringPaused(date, tutoringPauses)) continue;

      for (const unit of units) {
        if (unit.dayOfWeek !== day.effectiveTimetableWeekday) continue;
        if (unit.effectiveFrom && date < unit.effectiveFrom) continue;
        if (
          unit.pairingIds.some((id) => materializedKeys.has(`${date}:${id}`))
        ) {
          continue;
        }
        let slot: ReturnType<typeof plannedWindow>;
        try {
          slot = plannedWindow(
            { date, startMin: unit.startMin, online: false },
            timeZone,
          );
          if (slot.startsAt <= now) continue;
          if (
            scheduledRefresh?.state === "SCHEDULED" &&
            sessionRefreshSuppressed(slot, scheduledRefresh, now)
          ) {
            continue;
          }
        } catch {
          continue;
        }
        eventsByDate.get(date)?.push({
          id: `projected:${date}:${unit.key}`,
          cohortId: null,
          roomId: unit.roomId,
          date,
          startMin: slot.startMin,
          endMin: slot.endMin,
          kind: "REGULAR",
          subject: unit.subjects.join(" / "),
          tutorName: unit.tutorName,
          tutorUsername: unit.tutorUsername,
          isMine: unit.tutorId === tutorId,
          reason: null,
          projected: true,
        });
      }
    }
  }

  // Add recurring room blackouts on their physical civil weekday.
  for (const date of dates) {
    const civilWeekday = calendarIsoWeekday(date);
    const list = eventsByDate.get(date)!;
    for (const block of blocks) {
      if (block.dayOfWeek !== civilWeekday || !allowedRoomIds.has(block.roomId))
        continue;
      list.push({
        id: `block:${date}:${block.id}`,
        cohortId: null,
        roomId: block.roomId,
        date,
        startMin: block.startMin,
        endMin: block.endMin,
        kind: "BLOCKED",
        subject: null,
        tutorName: null,
        tutorUsername: null,
        isMine: false,
        reason: block.reason,
        projected: false,
      });
    }
  }

  const days: DatedRoomScheduleDay[] = dates.map((date) => {
    const resolved = calendarSnapshot.resolve(date);
    const events = (eventsByDate.get(date) ?? []).sort(
      (a, b) =>
        a.startMin - b.startMin ||
        a.endMin - b.endMin ||
        a.id.localeCompare(b.id),
    );
    return {
      date,
      civilWeekday: calendarIsoWeekday(date),
      isSchoolDay: resolved.isSchoolDay,
      effectiveTimetableWeekday: resolved.effectiveTimetableWeekday,
      tutoringPaused: isRegularTutoringPaused(date, tutoringPauses),
      events,
    };
  });

  return {
    rooms,
    days,
    myTutorId: tutorId,
    timeZone,
    today,
    weekStart: weeks.start,
    truncated,
  };
}
