import { z } from "zod";
import {
  addCivilDays,
  computeNextWeeklyWakeMs,
  currentWeeklyWindow,
  isWeeklyReminderDue,
  isoWeekdayOfDateKey,
  type WeeklyReminderSchedule,
} from "./weekly-window";

export const WEEKLY_SCHEDULE_CATEGORY = "weekly_schedule" as const;
export const WEEKLY_SCHEDULE_EVENT = "weekly_schedule_reminder" as const;

/** ISO weekday for weekly schedule reminders: Sunday (7). */
export const WEEKLY_SCHEDULE_WEEKDAY = 7;
export const WEEKLY_SCHEDULE_LOCAL_TIME = "16:00" as const;

/**
 * Bounded 60-minute delivery window starting Sunday 16:00 in the program time zone.
 * Survives brief restarts/deployments without sending stale catch-up digests
 * late Sunday night or during the week.
 */
export const WEEKLY_SCHEDULE_WINDOW_MS = 60 * 60_000;

const WEEKLY_SCHEDULE_SPEC: WeeklyReminderSchedule = {
  weekday: WEEKLY_SCHEDULE_WEEKDAY,
  localTime: WEEKLY_SCHEDULE_LOCAL_TIME,
  windowMs: WEEKLY_SCHEDULE_WINDOW_MS,
};

/** Maximum schedule items serialized into a single weekly digest email. */
export const WEEKLY_SCHEDULE_MAX_ITEMS = 50;

export type WeeklyScheduleWindow = {
  /** Sunday YYYY-MM-DD when the weekly digest fires. */
  sendDate: string;
  /** Coming Monday YYYY-MM-DD (inclusive start of the digest week). */
  weekStartDate: string;
  /** Coming Sunday YYYY-MM-DD (inclusive end of the digest week). */
  weekEndDate: string;
  scheduledAt: Date;
  windowEnd: Date;
  timeZone: string;
};

const dateKeySchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

export const weeklyScheduleItemSchema = z.object({
  id: z.string().min(1).max(200),
  kind: z.enum(["tutoring", "meeting", "interview"]),
  role: z.enum(["tutor", "tutee"]),
  date: dateKeySchema,
  startsAt: z.iso.datetime(),
  endsAt: z.iso.datetime().nullable(),
  title: z.string().min(1).max(160),
  partnerLabel: z.string().min(1).max(200).nullable(),
  location: z
    .object({
      online: z.boolean(),
      roomName: z.string().min(1).max(80).nullable(),
    })
    .nullable(),
  tag: z.enum(["rescheduled", "extra", "exception"]).nullable(),
});

export type WeeklyScheduleItem = z.infer<typeof weeklyScheduleItemSchema>;

export const weeklyScheduleCalendarNoticeSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("school_day_override"),
    date: dateKeySchema,
    isSchoolDay: z.boolean(),
    timetableWeekday: z.number().int().min(1).max(7).nullable(),
  }),
  z.object({
    kind: z.literal("tutoring_pause"),
    startDate: dateKeySchema,
    endDate: dateKeySchema,
    schedulingEffect: z.string().min(1).max(40),
  }),
]);

export type WeeklyScheduleCalendarNotice = z.infer<
  typeof weeklyScheduleCalendarNoticeSchema
>;

export const weeklyScheduleRoleScopeSchema = z.enum(["tutor", "tutee", "both"]);
export type WeeklyScheduleRoleScope = z.infer<
  typeof weeklyScheduleRoleScopeSchema
>;

export const weeklyScheduleContextSchema = z.object({
  kind: z.literal("weekly_schedule"),
  sendDate: dateKeySchema,
  weekStartDate: dateKeySchema,
  weekEndDate: dateKeySchema,
  scheduledAt: z.iso.datetime(),
  timeZone: z.string().min(1),
  roleScope: weeklyScheduleRoleScopeSchema,
  items: z.array(weeklyScheduleItemSchema).min(1).max(WEEKLY_SCHEDULE_MAX_ITEMS),
  truncatedCount: z.number().int().min(0).default(0),
  calendarNotices: z.array(weeklyScheduleCalendarNoticeSchema).max(14),
  pendingRescheduleCount: z.number().int().min(0),
  fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
});

export type WeeklyScheduleContext = z.infer<typeof weeklyScheduleContextSchema>;

export function parseWeeklyScheduleContext(
  context: unknown,
): WeeklyScheduleContext | null {
  const result = weeklyScheduleContextSchema.safeParse(context);
  return result.success ? result.data : null;
}

/** ISO weekday (1 = Monday .. 7 = Sunday) for a calendar date label `YYYY-MM-DD`. */
export const weeklyScheduleIsoWeekday = isoWeekdayOfDateKey;

/** Add `days` civil calendar days to a `YYYY-MM-DD` date key. */
export const addWeeklyScheduleDays = addCivilDays;

/**
 * Return the active Sunday 16:00–17:00 local window containing `now`, or `null`
 * outside that weekly window.
 */
export function currentWeeklyScheduleWindow(
  now: Date,
  timeZone: string,
): WeeklyScheduleWindow | null {
  const window = currentWeeklyWindow(now, timeZone, WEEKLY_SCHEDULE_SPEC);
  if (!window) return null;
  return {
    sendDate: window.dateKey,
    weekStartDate: addCivilDays(window.dateKey, 1),
    weekEndDate: addCivilDays(window.dateKey, 7),
    scheduledAt: window.scheduledAt,
    windowEnd: window.windowEnd,
    timeZone: window.timeZone,
  };
}

/** Whether `now` is still inside the bounded weekly window starting at `scheduledAt`. */
export function isWeeklyScheduleReminderDue(
  scheduledAt: Date,
  now: Date,
): boolean {
  return isWeeklyReminderDue(scheduledAt, now, WEEKLY_SCHEDULE_WINDOW_MS);
}

/**
 * Compute the next wake timestamp (ms) for weekly Sunday 16:00 schedule reminders
 * in `timeZone`. Returns `nowMs` when already inside Sunday 16:00–17:00, or the
 * exact upcoming Sunday 16:00 instant otherwise.
 */
export function computeNextWeeklyScheduleWakeMs(
  nowMs: number,
  timeZone: string,
): number | null {
  return computeNextWeeklyWakeMs(nowMs, timeZone, WEEKLY_SCHEDULE_SPEC);
}

/** Determine the recipient's role scope from the included weekly items. */
export function resolveWeeklyScheduleRoleScope(
  items: readonly Pick<WeeklyScheduleItem, "role">[],
): WeeklyScheduleRoleScope {
  let hasTutor = false;
  let hasTutee = false;
  for (const item of items) {
    if (item.role === "tutor") hasTutor = true;
    else hasTutee = true;
  }
  if (hasTutor && hasTutee) return "both";
  return hasTutor ? "tutor" : "tutee";
}

/** Primary destination for managing/rescheduling next week's sessions. */
export function weeklyScheduleDestination(
  roleScope: WeeklyScheduleRoleScope,
): "/schedule#sessions" | "/student?view=schedule#sessions" {
  return roleScope === "tutee"
    ? "/student?view=schedule#sessions"
    : "/schedule#sessions";
}
