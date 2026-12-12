import { DEFAULT_TIME_ZONE } from "~/i18n/config";
import { QUARTERS, schoolYearEndYear, type Quarter } from "./period";
import { programDateKey } from "./program-time";

export interface MeetingTermWindow {
  id: string;
  schoolYear: string;
  quarter: Quarter;
  name: string;
  active: boolean;
  startDate: Date | string | null;
  endDate: Date | string | null;
  createdAt: Date | string;
}

export interface MeetingTutorAccountInfo {
  status: string;
  user?: { createdAt?: Date | string | null } | null;
}

export type MeetingAutoExemptionReason =
  | "inactive"
  | "no_account_at_meeting"
  | null;

function toTime(value: Date | string | null | undefined): number | null {
  if (value == null) return null;
  const ms = new Date(value).getTime();
  return Number.isFinite(ms) ? ms : null;
}

/** Term `startDate`/`endDate` are stored as calendar dates (UTC midnight). */
function utcDateKey(value: Date | string | null | undefined): string | null {
  const ms = toTime(value);
  return ms === null ? null : new Date(ms).toISOString().slice(0, 10);
}

/** Use the stored UTC calendar date for explicit `startDate`, or the program-local
 * calendar day for `createdAt` timestamps when `startDate` is unset. */
function effectiveStartDay(
  term: MeetingTermWindow,
  timeZone: string,
): string | null {
  const startDay = utcDateKey(term.startDate);
  if (startDay !== null) return startDay;
  const createdMs = toTime(term.createdAt);
  return createdMs === null
    ? null
    : programDateKey(new Date(createdMs), timeZone);
}

function compareTermOrder(a: MeetingTermWindow, b: MeetingTermWindow): number {
  const yearA = schoolYearEndYear(a.schoolYear);
  const yearB = schoolYearEndYear(b.schoolYear);
  if (Number.isFinite(yearA) && Number.isFinite(yearB) && yearA !== yearB) {
    return yearA - yearB;
  }
  const yearCmp = a.schoolYear.localeCompare(b.schoolYear);
  if (yearCmp !== 0) return yearCmp;
  const quarterCmp = QUARTERS.indexOf(a.quarter) - QUARTERS.indexOf(b.quarter);
  if (quarterCmp !== 0) return quarterCmp;
  return a.id.localeCompare(b.id);
}

/**
 * Resolve which existing program Term (quarter) a meeting date belongs to.
 *
 * Resolution rules:
 * 1. Explicit `startDate`/`endDate` windows take priority when configured on a Term
 *    (comparing the meeting's program-local calendar day against the term's UTC
 *    calendar-date bounds so negative/positive UTC offsets never shift bounds).
 * 2. Otherwise, terms ordered chronologically partition calendar days by
 *    `[effectiveStartDay, nextEffectiveStartDay)` where `effectiveStartDay` is the
 *    term's UTC `startDate` calendar day or its program-local `createdAt` day.
 * 3. Dates strictly after a term's explicit `endDate` (whether in an inter-term gap
 *    or beyond the latest term) are never routed back into that ended term when an
 *    unended active or later term exists; dates beyond all terms fall back to active.
 * 4. Dates before the earliest term fall back to the earliest term unless multiple
 *    terms share that exact start day (e.g. seeded/initial setup), in which
 *    case the active term wins if it shares that start day.
 */
export function resolveTermForMeetingDate<T extends MeetingTermWindow>(
  date: Date | string,
  terms: readonly T[],
  options?: { timeZone?: string },
): T | null {
  if (terms.length === 0) return null;
  const meetingDate = new Date(date);
  const meetingMs = meetingDate.getTime();
  if (!Number.isFinite(meetingMs)) return null;

  const timeZone = options?.timeZone ?? DEFAULT_TIME_ZONE;
  const ordered = [...terms].sort(compareTermOrder);
  const active =
    ordered.find((term) => term.active) ?? ordered[ordered.length - 1] ?? null;

  // Pass 1: explicit bounded date windows (`startDate` + `endDate`) comparing the
  // meeting's program-local calendar day against stored UTC calendar-date bounds.
  const meetingDay = programDateKey(meetingDate, timeZone);
  const explicitMatches = ordered.filter((term) => {
    const startDay = utcDateKey(term.startDate);
    const endDay = utcDateKey(term.endDate);
    if (startDay === null || endDay === null) return false;
    return meetingDay >= startDay && meetingDay <= endDay;
  });
  if (explicitMatches.length > 0) {
    return (
      explicitMatches.find((term) => term.active) ??
      explicitMatches[explicitMatches.length - 1]!
    );
  }

  // Pass 2: chronological calendar-day windows `[effectiveStartDay, nextEffectiveStartDay)`.
  // Explicit `endDate` caps any term once the meeting day is strictly past it so
  // inter-term gaps and post-term meetings are never routed back into an ended term.
  const withStarts = ordered
    .map((term) => ({
      term,
      startDay: effectiveStartDay(term, timeZone),
      endDay: utcDateKey(term.endDate),
    }))
    .filter(
      (entry): entry is { term: T; startDay: string; endDay: string | null } =>
        entry.startDay !== null,
    )
    .sort(
      (a, b) =>
        (a.startDay < b.startDay ? -1 : a.startDay > b.startDay ? 1 : 0) ||
        compareTermOrder(a.term, b.term),
    );

  if (withStarts.length === 0) return active;

  // Check if the date falls strictly before the earliest term's effective start day.
  const earliestStart = withStarts[0]!.startDay;
  if (meetingDay < earliestStart) {
    const earliestGroup = withStarts.filter(
      (entry) => entry.startDay === earliestStart,
    );
    return (
      earliestGroup.find((entry) => entry.term.active)?.term ??
      earliestGroup[0]!.term
    );
  }

  // Find the latest term whose effective start day is <= meetingDay.
  let matchedIndex = -1;
  for (let i = 0; i < withStarts.length; i++) {
    if (withStarts[i]!.startDay <= meetingDay) {
      matchedIndex = i;
    } else {
      break;
    }
  }

  if (matchedIndex >= 0) {
    const matched = withStarts[matchedIndex]!;
    // If multiple terms share the exact same effective start day (e.g., created in one batch),
    // prefer an unended term and the active term when it belongs to that tied group.
    const tiedGroup = withStarts.filter(
      (entry) => entry.startDay === matched.startDay,
    );
    const unendedTied = tiedGroup.filter(
      (entry) => entry.endDay === null || meetingDay <= entry.endDay,
    );
    const chosen =
      unendedTied.find((entry) => entry.term.active) ??
      unendedTied[unendedTied.length - 1] ??
      tiedGroup.find((entry) => entry.term.active) ??
      matched;

    // Never route a meeting occurring strictly after a term's explicit `endDate`
    // back into that ended term, regardless of whether later terms exist.
    if (chosen.endDay !== null && meetingDay > chosen.endDay) {
      const activeEndDay = active ? utcDateKey(active.endDate) : null;
      if (active && (activeEndDay === null || meetingDay <= activeEndDay)) {
        return active;
      }
      const nextUnended = withStarts
        .slice(matchedIndex + 1)
        .find((entry) => entry.endDay === null || meetingDay <= entry.endDay);
      if (nextUnended) {
        return nextUnended.term;
      }
      return active ?? chosen.term;
    }
    return chosen.term;
  }

  return active;
}

/**
 * Determine whether a tutor should be automatically marked Exempt (X) for a meeting
 * when no explicit attendance row exists yet.
 *
 * - Inactive tutors (`status !== "ACTIVE"`) are always exempt.
 * - Active tutors who did not have a user account when the meeting occurred are
 *   auto-exempt (`"no_account_at_meeting"`):
 *   1. Tutor currently has no linked account (`user === null`) and the meeting has
 *      already happened (`meetingDate <= now`).
 *   2. Tutor's linked account was created after the meeting started
 *      (`user.createdAt > meetingDate`).
 *
 * Note: `user === undefined` (field omitted in minimal fixtures) is treated as
 * unknown rather than accountless so existing tests without account metadata
 * remain unaffected.
 */
export function getMeetingAutoExemption(
  tutor: MeetingTutorAccountInfo,
  meetingDate: Date | string,
  now: Date = new Date(),
): MeetingAutoExemptionReason {
  if (tutor.status !== "ACTIVE") return "inactive";
  const meetingMs = toTime(meetingDate);
  if (meetingMs === null) return null;
  if (tutor.user === null) {
    return meetingMs <= now.getTime() ? "no_account_at_meeting" : null;
  }
  const accountMs = toTime(tutor.user?.createdAt);
  if (accountMs !== null && meetingMs < accountMs) {
    return "no_account_at_meeting";
  }
  return null;
}

/**
 * Combine recorded attendance evidence with automatic account-based exemptions.
 * Recorded attendance always takes precedence; missing rows for inactive tutors
 * stay unrecorded in historical tables (no invented historical evidence), while
 * active tutors who had no account at the meeting date resolve to `EXEMPT`.
 */
export function resolveEffectiveMeetingStatus(
  recordedStatus: string | undefined,
  tutor: MeetingTutorAccountInfo,
  meetingDate: Date | string,
  now: Date = new Date(),
): {
  status: string | undefined;
  autoExemptReason: MeetingAutoExemptionReason;
  isRecorded: boolean;
} {
  if (recordedStatus) {
    return {
      status: recordedStatus,
      autoExemptReason: null,
      isRecorded: true,
    };
  }
  const reason = getMeetingAutoExemption(tutor, meetingDate, now);
  if (reason === "no_account_at_meeting") {
    return {
      status: "EXEMPT",
      autoExemptReason: reason,
      isRecorded: false,
    };
  }
  return {
    status: undefined,
    autoExemptReason: reason,
    isRecorded: false,
  };
}
