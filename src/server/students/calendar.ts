import { DEFAULT_TIME_ZONE } from "~/i18n/config";
import { programDateKey, programDayEnd } from "~/lib/program-time";
import {
  resolveSchoolCalendarDay,
  type SchoolCalendarOverride,
} from "~/lib/school-calendar";

export function shiftDateKey(dateKey: string, days: number) {
  const date = new Date(`${dateKey}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

/** Weekday deadline uses the configured school calendar; staff may still correct cards independently. */
export function appealDeadline(
  date: Date,
  overrides: readonly SchoolCalendarOverride[] = [],
  timeZone = DEFAULT_TIME_ZONE,
  windowSchoolDays = 5,
) {
  const day = new Date(`${programDateKey(date, timeZone)}T00:00:00Z`);
  for (let remaining = Math.max(1, windowSchoolDays); remaining > 0; ) {
    day.setUTCDate(day.getUTCDate() + 1);
    // Timetable substitutions never change counting; reset overrides use ordinary weekdays.
    if (
      resolveSchoolCalendarDay(day.toISOString().slice(0, 10), overrides)
        .isSchoolDay
    )
      remaining--;
  }
  return programDayEnd(day.toISOString().slice(0, 10), timeZone);
}
