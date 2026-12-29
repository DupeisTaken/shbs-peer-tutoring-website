import {
  nextCalendarDate,
  resolveSchoolCalendarDay,
  type SchoolCalendarOverride,
} from "./school-calendar";

export type ProgramNoticeEntry = {
  date: string;
  endDate?: string;
  reason: string;
  schedulingEffect?: string;
};

export type ScheduleNoticeItem =
  | {
      kind: "closure";
      id: string;
      from: string;
      to: string;
      dayCount: number;
      isActive: boolean;
      daysUntil: number;
    }
  | {
      kind: "timetableSwap";
      id: string;
      from: string;
      to: string;
      civilWeekday: number;
      effectiveTimetableWeekday: number;
      isWeekendMakeUp: boolean;
      pausedByProgram?: boolean;
      isActive: boolean;
      daysUntil: number;
    }
  | {
      kind: "programPause";
      id: string;
      from: string;
      to: string;
      dayCount: number;
      reason: string;
      isActive: boolean;
      daysUntil: number;
    }
  | {
      kind: "programNotice";
      id: string;
      from: string;
      to: string;
      dayCount: number;
      reason: string;
      isActive: boolean;
      daysUntil: number;
    };

export type PastProgramNoticeItem = {
  id: string;
  from: string;
  to: string;
  dayCount: number;
  reason: string;
  isPause: boolean;
};

const DAY_MS = 86_400_000;

/** Whole UTC calendar days between two YYYY-MM-DD labels (positive when `target` is in the future). */
export function calendarDayDiff(from: string, target: string): number {
  return Math.round((Date.parse(target) - Date.parse(from)) / DAY_MS);
}

/** Inclusive calendar day count between `from` and `to` (minimum 1). */
export function inclusiveCalendarDays(from: string, to: string): number {
  return Math.max(1, calendarDayDiff(from, to) + 1);
}

/** ISO weekday (1=Mon..7=Sun) for a YYYY-MM-DD label without local timezone shifts. */
export function calendarIsoWeekday(date: string): number {
  return new Date(`${date}T00:00:00Z`).getUTCDay() || 7;
}

/**
 * Group contiguous school closures (`isSchoolDay === false`) into single date
 * spans while keeping timetable swaps and weekend make-up days individual.
 */
export function summarizeSchoolCalendarOverrides(
  overrides: readonly SchoolCalendarOverride[],
  today: string,
): Extract<ScheduleNoticeItem, { kind: "closure" | "timetableSwap" }>[] {
  const activeOverrides = overrides.filter((day) => day.active !== false);
  const uniqueDates = [...new Set(activeOverrides.map((day) => day.date))].sort(
    (a, b) => a.localeCompare(b),
  );
  const resolved = uniqueDates.map((date) =>
    resolveSchoolCalendarDay(date, activeOverrides),
  );

  const items: Extract<
    ScheduleNoticeItem,
    { kind: "closure" | "timetableSwap" }
  >[] = [];

  let closureStart: string | null = null;
  let closureEnd: string | null = null;

  const flushClosure = () => {
    if (!closureStart || !closureEnd) return;
    items.push({
      kind: "closure",
      id: `closure:${closureStart}:${closureEnd}`,
      from: closureStart,
      to: closureEnd,
      dayCount: inclusiveCalendarDays(closureStart, closureEnd),
      isActive: closureStart <= today && closureEnd >= today,
      daysUntil: calendarDayDiff(today, closureStart),
    });
    closureStart = null;
    closureEnd = null;
  };

  for (const day of resolved) {
    if (!day.isSchoolDay) {
      if (closureEnd && nextCalendarDate(closureEnd) === day.date) {
        closureEnd = day.date;
      } else {
        flushClosure();
        closureStart = day.date;
        closureEnd = day.date;
      }
      continue;
    }

    flushClosure();
    if (day.effectiveTimetableWeekday !== null) {
      const civilWeekday = calendarIsoWeekday(day.date);
      if (civilWeekday >= 6 || day.effectiveTimetableWeekday !== civilWeekday) {
        items.push({
          kind: "timetableSwap",
          id: `swap:${day.date}`,
          from: day.date,
          to: day.date,
          civilWeekday,
          effectiveTimetableWeekday: day.effectiveTimetableWeekday,
          isWeekendMakeUp: civilWeekday >= 6,
          isActive: day.date === today,
          daysUntil: calendarDayDiff(today, day.date),
        });
      }
    }
  }
  flushClosure();

  return items;
}

/**
 * Combine participant-visible school calendar overrides and program tutoring
 * notices/pauses into one chronological list of active + upcoming items, with
 * ended program notices partitioned into a newest-first past list.
 */
export function partitionScheduleNotices({
  today,
  programDays,
  schoolDays,
}: {
  today: string;
  programDays: readonly ProgramNoticeEntry[];
  schoolDays: readonly SchoolCalendarOverride[];
}): {
  upcoming: ScheduleNoticeItem[];
  past: PastProgramNoticeItem[];
} {
  const schoolItems = summarizeSchoolCalendarOverrides(schoolDays, today).filter(
    (item) => item.to >= today,
  );

  const upcomingProgram: ScheduleNoticeItem[] = [];
  const past: PastProgramNoticeItem[] = [];

  for (const day of programDays) {
    const to = day.endDate && day.endDate >= day.date ? day.endDate : day.date;
    const isPause = day.schedulingEffect === "PAUSE_REGULAR";
    const dayCount = inclusiveCalendarDays(day.date, to);
    if (to < today) {
      past.push({
        id: `past:${day.date}:${to}`,
        from: day.date,
        to,
        dayCount,
        reason: day.reason,
        isPause,
      });
    } else {
      upcomingProgram.push({
        kind: isPause ? "programPause" : "programNotice",
        id: `program:${day.date}:${to}`,
        from: day.date,
        to,
        dayCount,
        reason: day.reason,
        isActive: day.date <= today && to >= today,
        daysUntil: calendarDayDiff(today, day.date),
      });
    }
  }

  const kindOrder: Record<ScheduleNoticeItem["kind"], number> = {
    closure: 0,
    timetableSwap: 1,
    programPause: 2,
    programNotice: 3,
  };

  const pauseRanges = upcomingProgram
    .filter((item) => item.kind === "programPause")
    .map((item) => ({ from: item.from, to: item.to }));

  const enrichedSchoolItems = schoolItems.map((item) =>
    item.kind === "timetableSwap" &&
    pauseRanges.some(
      (range) => item.from >= range.from && item.from <= range.to,
    )
      ? { ...item, pausedByProgram: true }
      : item,
  );

  const upcoming = [...enrichedSchoolItems, ...upcomingProgram].sort(
    (a, b) =>
      a.from.localeCompare(b.from) ||
      a.to.localeCompare(b.to) ||
      kindOrder[a.kind] - kindOrder[b.kind] ||
      a.id.localeCompare(b.id),
  );

  past.sort(
    (a, b) =>
      b.to.localeCompare(a.to) ||
      b.from.localeCompare(a.from) ||
      a.id.localeCompare(b.id),
  );

  return { upcoming, past };
}

export type UrgentScheduleNoticeSelection = {
  primary: Exclude<ScheduleNoticeItem, { kind: "programNotice" }>;
  urgentCount: number;
  totalUpcomingCount: number;
};

/**
 * Select the nearest active or imminent (within `windowDays`, default 7)
 * scheduling-impact change (closure, tutoring pause, or timetable swap) for the
 * compact summary strip above the participant agenda. Informational-only notices,
 * past notices, and changes further out stay strictly in the full card below.
 */
export function selectUrgentScheduleNotice(
  upcoming: readonly ScheduleNoticeItem[],
  windowDays = 7,
): UrgentScheduleNoticeSelection | null {
  const kindPriority: Record<
    Exclude<ScheduleNoticeItem, { kind: "programNotice" }>["kind"],
    number
  > = {
    closure: 0,
    programPause: 1,
    timetableSwap: 2,
  };

  const urgent = upcoming
    .filter(
      (
        item,
      ): item is Exclude<ScheduleNoticeItem, { kind: "programNotice" }> =>
        item.kind !== "programNotice" &&
        (item.isActive || (item.daysUntil >= 0 && item.daysUntil <= windowDays)),
    )
    .sort(
      (a, b) =>
        Number(b.isActive) - Number(a.isActive) ||
        a.from.localeCompare(b.from) ||
        kindPriority[a.kind] - kindPriority[b.kind] ||
        a.id.localeCompare(b.id),
    );

  const primary = urgent[0];
  if (!primary) return null;
  return {
    primary,
    urgentCount: urgent.length,
    totalUpcomingCount: upcoming.length,
  };
}
