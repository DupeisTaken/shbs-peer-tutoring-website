import {
  isProgramTimeZone,
  parseProgramDateTime,
  programDateKey,
} from "~/lib/program-time";
import { nextCalendarDate } from "~/lib/school-calendar";

/**
 * Shared parameterized weekly-window scheduling mechanics for recurring reminder
 * jobs. Keep this module pure (no `server-only`, no DB/env imports) so offline
 * preview scripts and unit tests can import reminder definitions directly.
 */

export type WeeklyReminderSchedule = {
  /** ISO weekday (1 = Monday .. 7 = Sunday). */
  weekday: number;
  /** Local wall-clock time `HH:MM` in the program time zone. */
  localTime: string;
  /** Bounded delivery window duration in milliseconds. */
  windowMs: number;
};

export type WeeklyReminderWindow = {
  /** Program-local calendar date `YYYY-MM-DD` for this weekly trigger. */
  dateKey: string;
  scheduledAt: Date;
  windowEnd: Date;
  timeZone: string;
};

/** ISO weekday (1 = Monday .. 7 = Sunday) for a calendar date label `YYYY-MM-DD`. */
export function isoWeekdayOfDateKey(dateKey: string): number {
  const day = new Date(`${dateKey}T12:00:00Z`).getUTCDay();
  return day === 0 ? 7 : day;
}

/** Add `days` civil calendar days to a `YYYY-MM-DD` date key. */
export function addCivilDays(dateKey: string, days: number): string {
  const value = new Date(`${dateKey}T12:00:00Z`);
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
}

function isValidWeeklySchedule(schedule: WeeklyReminderSchedule): boolean {
  return (
    Number.isInteger(schedule.weekday) &&
    schedule.weekday >= 1 &&
    schedule.weekday <= 7 &&
    Number.isFinite(schedule.windowMs) &&
    schedule.windowMs > 0
  );
}

/**
 * Return the active bounded local window containing `now` for `schedule`, or
 * `null` outside that weekly window or for an invalid time zone/schedule.
 * Scans backward across candidate civil dates so windows crossing local midnight
 * (or spanning DST transitions) remain active until `scheduledAt + windowMs`.
 */
export function currentWeeklyWindow(
  now: Date,
  timeZone: string,
  schedule: WeeklyReminderSchedule,
): WeeklyReminderWindow | null {
  if (
    !isProgramTimeZone(timeZone) ||
    !Number.isFinite(now.getTime()) ||
    !isValidWeeklySchedule(schedule)
  ) {
    return null;
  }
  const nowMs = now.getTime();
  const today = programDateKey(now, timeZone);
  const lookbackDays = Math.min(7, Math.ceil(schedule.windowMs / 86_400_000) + 1);
  for (let delta = 0; delta <= lookbackDays; delta++) {
    const dateKey = delta === 0 ? today : addCivilDays(today, -delta);
    if (isoWeekdayOfDateKey(dateKey) !== schedule.weekday) continue;
    let scheduledAt: Date;
    try {
      scheduledAt = parseProgramDateTime(
        `${dateKey}T${schedule.localTime}`,
        timeZone,
      );
    } catch {
      continue;
    }
    const windowEnd = new Date(scheduledAt.getTime() + schedule.windowMs);
    if (nowMs >= scheduledAt.getTime() && nowMs < windowEnd.getTime()) {
      return { dateKey, scheduledAt, windowEnd, timeZone };
    }
  }
  return null;
}

/** Whether `now` is still inside the bounded weekly window starting at `scheduledAt`. */
export function isWeeklyReminderDue(
  scheduledAt: Date,
  now: Date,
  windowMs: number,
): boolean {
  const dueMs = scheduledAt.getTime();
  const nowMs = now.getTime();
  return (
    Number.isFinite(dueMs) &&
    Number.isFinite(nowMs) &&
    Number.isFinite(windowMs) &&
    windowMs > 0 &&
    nowMs >= dueMs &&
    nowMs < dueMs + windowMs
  );
}

/**
 * Compute the next wake timestamp (ms) for a weekly reminder in `timeZone`.
 * Returns `nowMs` when already inside the active window, or the exact upcoming
 * local trigger instant otherwise.
 */
export function computeNextWeeklyWakeMs(
  nowMs: number,
  timeZone: string,
  schedule: WeeklyReminderSchedule,
): number | null {
  if (
    !isProgramTimeZone(timeZone) ||
    !Number.isFinite(nowMs) ||
    !isValidWeeklySchedule(schedule)
  ) {
    return null;
  }
  if (currentWeeklyWindow(new Date(nowMs), timeZone, schedule)) {
    return nowMs;
  }
  let dateKey = programDateKey(new Date(nowMs), timeZone);
  for (let offset = 0; offset < 15; offset++) {
    if (isoWeekdayOfDateKey(dateKey) === schedule.weekday) {
      try {
        const scheduledMs = parseProgramDateTime(
          `${dateKey}T${schedule.localTime}`,
          timeZone,
        ).getTime();
        if (scheduledMs > nowMs) {
          return scheduledMs;
        }
      } catch {
        // Ignore unparseable DST edge dates and scan to the next matching weekday.
      }
    }
    dateKey = nextCalendarDate(dateKey);
  }
  return null;
}
