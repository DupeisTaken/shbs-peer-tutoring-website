import type { Prisma } from "../../../generated/prisma";
import { addPlanningDays, plannedWindow, resolvePlanningCalendarDay } from "~/lib/session-planning";
import { baselineCalendarWeekday, timetableWeekdayMatchesPlan } from "./room-occupancy";
import { type SessionRefreshSchedule, sessionExceedsRefresh } from "./refresh-boundary";
import { createProgramDateTimeParser, storedCalendarDateKey } from "~/lib/program-time";
import { type createSchoolCalendarSnapshot } from "~/lib/school-calendar";
import { type TutoringPauseRange, isRegularTutoringPaused } from "~/lib/tutoring-policy";
import type { Plan, Cohort } from "./core";


export function regularPublicationRevision(generationKey: string, baseKey: string) {
  if (generationKey === baseKey) return 0;
  if (!generationKey.startsWith(`${baseKey}:r`)) return null;
  const suffix = generationKey.slice(baseKey.length + 2);
  return /^[1-9]\d*$/.test(suffix) ? Number(suffix) : null;
}


export function continuationPublication(
  plan: Pick<Plan, "generationKey" | "originalDate">,
) {
  const marker = `:${plan.originalDate}:continuation`;
  const index = plan.generationKey.lastIndexOf(marker);
  if (index < 0) return null;
  const suffix = plan.generationKey.slice(index + marker.length);
  if (suffix && !/^:\d+$/.test(suffix)) return null;
  return {
    sourceDate: plan.generationKey.slice(0, index + marker.length),
    revision: suffix ? Number(suffix.slice(1)) : 0,
  };
}


export function latestContinuationPublications<
  T extends Pick<Plan, "generationKey" | "originalDate">,
>(plans: T[]) {
  const latest = new Map<string, T>();
  for (const plan of plans) {
    const identity = continuationPublication(plan);
    if (!identity) continue;
    const previous = latest.get(identity.sourceDate);
    if (
      !previous ||
      continuationPublication(previous)!.revision < identity.revision
    )
      latest.set(identity.sourceDate, plan);
  }
  return latest;
}


/** Check whether a cohort's effective timetable weekday still matches its plan.
 * Unmoved pre-cutover cohorts keep `originalDate`'s baseline weekday; pre-cutover
 * cohorts moved onto the pairing's new recurring slot (`cohortDate !== originalDate`)
 * match either their own date's baseline weekday or the pairing's `scheduleDayOfWeek`. */
export function cohortTimetableWeekdayMatchesPlan(
  effectiveTimetableWeekday: number | null,
  cohortDate: string,
  originalDate: string,
  scheduleDayOfWeek: number | null | undefined,
  preCutover: boolean,
): boolean {
  if (preCutover && cohortDate !== originalDate) {
    if (effectiveTimetableWeekday === null) return false;
    return (
      effectiveTimetableWeekday === baselineCalendarWeekday(cohortDate) ||
      (scheduleDayOfWeek != null &&
        effectiveTimetableWeekday === scheduleDayOfWeek)
    );
  }
  return timetableWeekdayMatchesPlan(
    effectiveTimetableWeekday,
    originalDate,
    scheduleDayOfWeek,
    preCutover,
  );
}


/** Automatic publication only materializes sessions that have not started yet,
 * matching `validateTarget`'s future-start invariant so already-started or
 * in-progress windows (`startsAt <= now < endsAt`) are never fabricated or
 * turned into permanent CANCELLED tombstones. */
export function isAutoPublicationWindowEligible(
  window: { startsAt: Date; endsAt: Date },
  now: Date,
): boolean {
  return window.startsAt.getTime() > now.getTime();
}

export type RecurringSchedule = Pick<
  Prisma.PairingGetPayload<Record<string, never>>,
  "dayOfWeek" | "startMin" | "endMin" | "scheduleConfirmed"
>;

export type PairingScheduleDetail = RecurringSchedule & {
  roomId: string | null;
  scheduleEffectiveFrom: string | null;
};

export type NewScheduleMove = {
  date: string;
  startMin: number;
  endMin: number;
  startsAt: Date;
  roomId: string | null;
  roomName: string | null;
};


/**
 * Compute whether a kept pre-cutover regular cohort is eligible to move onto its
 * pairing's new recurring slot within the same school week. Explicitly agreed
 * reschedules are never eligible so one-off tutee agreements stay protected.
 */
export function resolveNewScheduleMove(
  row: Pick<
    Cohort,
    "date" | "startMin" | "endMin" | "startsAt" | "roomId" | "status" | "rescheduled"
  > & {
    plan: Pick<Plan, "kind" | "termId" | "originalDate" | "timeZone" | "term">;
    participants: readonly { status: string; scheduleOverride: boolean }[];
  },
  pairing: PairingScheduleDetail | undefined,
  calendar: ReturnType<typeof createSchoolCalendarSnapshot>,
  tutoringPauses: readonly TutoringPauseRange[],
  refreshSchedules: ReadonlyMap<string, SessionRefreshSchedule>,
  roomNameById: ReadonlyMap<string, string>,
  now: Date,
  parseDateTime: ReturnType<typeof createProgramDateTimeParser> = createProgramDateTimeParser(),
): (NewScheduleMove & { endsAt: Date }) | null {
  if (
    !pairing ||
    !pairing.scheduleConfirmed ||
    !pairing.scheduleEffectiveFrom ||
    row.plan.kind !== "REGULAR" ||
    row.status !== "SCHEDULED" ||
    row.rescheduled ||
    row.startsAt <= now ||
    row.date >= pairing.scheduleEffectiveFrom ||
    row.plan.originalDate >= pairing.scheduleEffectiveFrom
  )
    return null;
  const scheduledPeople = row.participants.filter((p) => p.status === "SCHEDULED");
  if (!scheduledPeople.length || scheduledPeople.some((p) => p.scheduleOverride))
    return null;
  const origWeekday = new Date(`${row.plan.originalDate}T00:00:00Z`).getUTCDay() || 7;
  const weekMonday = addPlanningDays(row.plan.originalDate, 1 - origWeekday);
  let targetDate: string | null = null;
  for (let offset = 0; offset <= 6; offset++) {
    const candidate = addPlanningDays(weekMonday, offset);
    const day = calendar.resolve(candidate);
    if (
      day.isSchoolDay &&
      day.effectiveTimetableWeekday === pairing.dayOfWeek &&
      !isRegularTutoringPaused(candidate, tutoringPauses)
    ) {
      targetDate = candidate;
      break;
    }
  }
  if (!targetDate) return null;
  if (
    (row.plan.term.startDate &&
      targetDate < storedCalendarDateKey(row.plan.term.startDate)) ||
    (row.plan.term.endDate &&
      targetDate > storedCalendarDateKey(row.plan.term.endDate))
  )
    return null;
  let targetWindow: ReturnType<typeof plannedWindow>;
  try {
    targetWindow = plannedWindow(
      {
        date: targetDate,
        startMin: pairing.startMin,
        roomId: pairing.roomId,
        online: false,
      },
      row.plan.timeZone,
      parseDateTime,
    );
  } catch {
    return null;
  }
  if (
    targetWindow.startsAt <= now ||
    sessionExceedsRefresh(targetWindow, refreshSchedules.get(row.plan.termId))
  )
    return null;
  if (
    row.date === targetWindow.date &&
    row.startMin === targetWindow.startMin &&
    row.endMin === targetWindow.endMin
  )
    return null;
  return {
    date: targetWindow.date,
    startMin: targetWindow.startMin,
    endMin: targetWindow.endMin,
    startsAt: targetWindow.startsAt,
    endsAt: targetWindow.endsAt,
    roomId: targetWindow.roomId,
    roomName: targetWindow.roomId ? (roomNameById.get(targetWindow.roomId) ?? null) : null,
  };
}


/** Adapter accepts the extended calendar shape without changing its owning writer/schema. */
export function resolvePlanningTimetableDay(
  date: string,
  overrides: Parameters<typeof resolvePlanningCalendarDay>[1],
) {
  return resolvePlanningCalendarDay(date, overrides);
}
