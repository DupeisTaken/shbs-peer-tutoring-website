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

/**
 * Return the active bounded local window containing `now` for `schedule`, or
 * `null` outside that weekly window or for an invalid time zone.
 */
export function currentWeeklyWindow(
  now: Date,
  timeZone: string,
  schedule: WeeklyReminderSchedule,
): WeeklyReminderWindow | null {
  if (!isProgramTimeZone(timeZone) || !Number.isFinite(now.getTime())) {
    return null;
  }
  const dateKey = programDateKey(now, timeZone);
  if (isoWeekdayOfDateKey(dateKey) !== schedule.weekday) {
    return null;
  }
  let scheduledAt: Date;
  try {
    scheduledAt = parseProgramDateTime(
      `${dateKey}T${schedule.localTime}`,
      timeZone,
    );
  } catch {
    return null;
  }
  const windowEnd = new Date(scheduledAt.getTime() + schedule.windowMs);
  if (
    now.getTime() < scheduledAt.getTime() ||
    now.getTime() >= windowEnd.getTime()
  ) {
    return null;
  }
  return { dateKey, scheduledAt, windowEnd, timeZone };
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
  if (!isProgramTimeZone(timeZone) || !Number.isFinite(nowMs)) return null;
  let dateKey = programDateKey(new Date(nowMs), timeZone);
  for (let offset = 0; offset < 15; offset++) {
    if (isoWeekdayOfDateKey(dateKey) === schedule.weekday) {
      try {
        const scheduledMs = parseProgramDateTime(
          `${dateKey}T${schedule.localTime}`,
          timeZone,
        ).getTime();
        const windowEndMs = scheduledMs + schedule.windowMs;
        if (nowMs < windowEndMs) {
          return Math.max(nowMs, scheduledMs);
        }
      } catch {
        // Ignore unparseable DST edge dates and scan to the next matching weekday.
      }
    }
    dateKey = nextCalendarDate(dateKey);
  }
  return null;
}
