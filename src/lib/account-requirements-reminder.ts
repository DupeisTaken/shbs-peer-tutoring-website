import { z } from "zod";
import {
  isProgramTimeZone,
  parseProgramDateTime,
  programDateKey,
} from "./program-time";
import { nextCalendarDate } from "./school-calendar";
import {
  REQUIRED_PROFILE_FIELDS,
  type RequiredProfileField,
} from "./profile-completion";
import { applicablePolicySlugs, type PolicySlug } from "./policy-evidence";

export const ACCOUNT_REQUIREMENTS_CATEGORY = "account_requirements" as const;
export const ACCOUNT_REQUIREMENTS_EVENT =
  "account_requirements_reminder" as const;

/** ISO weekday for weekly account-requirements reminders: Monday (1). */
export const ACCOUNT_REQUIREMENTS_WEEKDAY = 1;
/** Local wall-clock hour for weekly account-requirements reminders: 12:00 PM (noon). */
export const ACCOUNT_REQUIREMENTS_HOUR = 12;
export const ACCOUNT_REQUIREMENTS_LOCAL_TIME = "12:00" as const;

/**
 * Bounded 60-minute delivery window starting Monday 12:00 in the program time zone.
 * Survives brief restarts/deployments around noon without sending catch-up reminders
 * later in the day or later in the week.
 */
export const ACCOUNT_REQUIREMENTS_WINDOW_MS = 60 * 60_000;

export type AccountRequirementsWindow = {
  weekDate: string;
  scheduledAt: Date;
  windowEnd: Date;
  timeZone: string;
};

export const accountRequirementsContextSchema = z
  .object({
    kind: z.literal("account_requirements"),
    weekDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
    scheduledAt: z.iso.datetime(),
    timeZone: z.string().min(1),
    missingFields: z.array(z.enum(REQUIRED_PROFILE_FIELDS)),
    missingPolicies: z.array(z.enum(["tutee-policy", "tutor-policy"])),
    fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .refine(
    (value) =>
      value.missingFields.length > 0 || value.missingPolicies.length > 0,
    { message: "At least one missing requirement must be present." },
  );

export type AccountRequirementsContext = z.infer<
  typeof accountRequirementsContextSchema
>;

export function parseAccountRequirementsContext(
  context: unknown,
): AccountRequirementsContext | null {
  const result = accountRequirementsContextSchema.safeParse(context);
  return result.success ? result.data : null;
}

/** ISO weekday (1 = Monday .. 7 = Sunday) for a calendar date label `YYYY-MM-DD`. */
export function isoWeekdayOfDateKey(dateKey: string): number {
  const day = new Date(`${dateKey}T12:00:00Z`).getUTCDay();
  return day === 0 ? 7 : day;
}

/**
 * Return the active Monday 12:00–13:00 local window containing `now`, or `null`
 * outside that weekly window.
 */
export function currentAccountRequirementsWindow(
  now: Date,
  timeZone: string,
): AccountRequirementsWindow | null {
  if (!isProgramTimeZone(timeZone)) return null;
  const weekDate = programDateKey(now, timeZone);
  if (isoWeekdayOfDateKey(weekDate) !== ACCOUNT_REQUIREMENTS_WEEKDAY) {
    return null;
  }
  let scheduledAt: Date;
  try {
    scheduledAt = parseProgramDateTime(
      `${weekDate}T${ACCOUNT_REQUIREMENTS_LOCAL_TIME}`,
      timeZone,
    );
  } catch {
    return null;
  }
  const windowEnd = new Date(
    scheduledAt.getTime() + ACCOUNT_REQUIREMENTS_WINDOW_MS,
  );
  if (now.getTime() < scheduledAt.getTime() || now.getTime() >= windowEnd.getTime()) {
    return null;
  }
  return { weekDate, scheduledAt, windowEnd, timeZone };
}

/** Whether `now` is still inside the bounded weekly window starting at `scheduledAt`. */
export function isAccountRequirementsReminderDue(
  scheduledAt: Date,
  now: Date,
): boolean {
  const dueMs = scheduledAt.getTime();
  const nowMs = now.getTime();
  return (
    Number.isFinite(dueMs) &&
    Number.isFinite(nowMs) &&
    nowMs >= dueMs &&
    nowMs < dueMs + ACCOUNT_REQUIREMENTS_WINDOW_MS
  );
}

/**
 * Compute the next wake timestamp (ms) for weekly Monday 12:00 account-requirements
 * reminders in `timeZone`. Returns `nowMs` when already inside the Monday 12:00–13:00
 * window, or the exact upcoming Monday 12:00 instant otherwise.
 */
export function computeNextAccountRequirementsWakeMs(
  nowMs: number,
  timeZone: string,
): number | null {
  if (!isProgramTimeZone(timeZone) || !Number.isFinite(nowMs)) return null;
  let dateKey = programDateKey(new Date(nowMs), timeZone);
  for (let offset = 0; offset < 15; offset++) {
    if (isoWeekdayOfDateKey(dateKey) === ACCOUNT_REQUIREMENTS_WEEKDAY) {
      try {
        const scheduledMs = parseProgramDateTime(
          `${dateKey}T${ACCOUNT_REQUIREMENTS_LOCAL_TIME}`,
          timeZone,
        ).getTime();
        const windowEndMs = scheduledMs + ACCOUNT_REQUIREMENTS_WINDOW_MS;
        if (nowMs < windowEndMs) {
          return Math.max(nowMs, scheduledMs);
        }
      } catch {
        // Ignore unparseable DST edge dates and scan to the next Monday.
      }
    }
    dateKey = nextCalendarDate(dateKey);
  }
  return null;
}

/**
 * Destination portal route for an active member receiving an account-requirements
 * reminder. Routes to a page where both `StudentPolicyGate` and `ProfileCompletionGate`
 * prompt for every missing policy and profile field without hitting a dead end:
 * - If `tutee-policy` is missing on an owned active tutee without `studentId`/`tuteeMember`,
 *   `/student` activates `tuteeEntry: true` so `StudentPolicyGate` prompts for `tutee-policy`.
 * - If an active tutee (not an active tutor) needs `tutor-policy` without needing
 *   `tutee-policy`, `/my-account` uses `tuteeEntry: false` so `StudentPolicyGate` prompts
 *   for `tutor-policy` instead of limiting the check to `tutee-policy`.
 */
export function accountRequirementsDestination(membership: {
  isActiveTutor: boolean;
  isActiveTutee: boolean;
  isActiveCrew: boolean;
  studentId?: string | null;
  tuteeMember?: boolean;
  missingPolicies?: readonly PolicySlug[];
}): "/dashboard" | "/student" | "/patrol" | "/my-account" {
  const missingPolicies = membership.missingPolicies ?? [];
  const needsTuteePolicy = missingPolicies.includes("tutee-policy");
  const needsTutorPolicy = missingPolicies.includes("tutor-policy");

  if (needsTuteePolicy && !membership.studentId && !membership.tuteeMember) {
    return "/student";
  }
  if (membership.isActiveTutor) return "/dashboard";
  if (membership.isActiveTutee) {
    if (needsTutorPolicy && !needsTuteePolicy) {
      return "/my-account";
    }
    return "/student";
  }
  return "/patrol";
}

/**
 * Applicable policy slugs for an active member, matching `StudentPolicyGate` and
 * `student.acceptPolicy`: excludes `tutor-policy` when tutor access is revoked, and
 * includes `tutee-policy` whenever the account has active tutee ownership even before
 * `tuteeMember` is stamped by acceptance.
 */
export function applicableAccountReminderPolicies(user: {
  studentId: string | null;
  tutorId: string | null;
  tuteeMember?: boolean;
  tutorAccessRevoked?: boolean;
  isActiveTutee?: boolean;
}): PolicySlug[] {
  const base = new Set<PolicySlug>(applicablePolicySlugs(user));
  if (user.isActiveTutee) base.add("tutee-policy");
  if (user.tutorAccessRevoked) base.delete("tutor-policy");
  const ordered: PolicySlug[] = [];
  if (base.has("tutee-policy")) ordered.push("tutee-policy");
  if (base.has("tutor-policy")) ordered.push("tutor-policy");
  return ordered;
}

/** Canonical ordered deduplication for missing profile fields. */
export function normalizeMissingProfileFields(
  fields: readonly RequiredProfileField[],
): RequiredProfileField[] {
  const present = new Set(fields);
  return REQUIRED_PROFILE_FIELDS.filter((field) => present.has(field));
}

/** Canonical ordered deduplication for missing policy slugs. */
export function normalizeMissingPolicies(
  slugs: readonly PolicySlug[],
): PolicySlug[] {
  const present = new Set(slugs);
  const ordered: PolicySlug[] = [];
  if (present.has("tutee-policy")) ordered.push("tutee-policy");
  if (present.has("tutor-policy")) ordered.push("tutor-policy");
  return ordered;
}
