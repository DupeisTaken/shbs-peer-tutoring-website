import { z } from "zod";
import { PLANNED_SESSION_MINUTES } from "./session-planning";
import type {
  SessionTutorStatus,
  TuteeAttendanceStatus,
} from "./service-hours";

/** A negative headcount identifies a submission warning. Only dismissal
 * approves it for credit, even if another decision closed the review. */
export function holdsSubmissionCredit(flag: {
  expected: number;
  observed: number;
  state: string;
}): boolean {
  return flag.state !== "DISMISSED" && (flag.expected < 0 || flag.observed < 0);
}

/**
 * Normalize unchecked radio groups (`null`) and blank string inputs (`""`) to
 * `undefined` before numeric coercion. Without this, Zod's `z.coerce.number()`
 * converts `null` / `""` to `0`, failing `.min(1)` and silently blocking
 * optional or hidden rating fields in `react-hook-form`.
 */
export const attendanceRatingField = z.preprocess(
  (value) =>
    value === null || (typeof value === "string" && value.trim() === "")
      ? undefined
      : value,
  z.coerce.number().int().min(1).max(5).optional(),
);

/**
 * Whether no actual tutoring session occurred on this attendance entry:
 * - the tutor was absent (`TUTOR_ABSENT`), OR
 * - all recorded tutees were absent (none marked `PRESENT`).
 *
 * When true, attendance forms auto-hide the time fields and record `00:00–00:00`
 * (`startMin = 0, endMin = 0`) so non-held records never collide with other
 * sessions on the same day. An empty tutee list with a non-absent tutor returns
 * `false` so synthetic empty-roster fixtures are not treated as all-absent.
 */
export function isNoActualSession(args: {
  tutorStatus: SessionTutorStatus;
  tuteeStatuses: readonly TuteeAttendanceStatus[];
}): boolean {
  if (args.tutorStatus === "TUTOR_ABSENT") return true;
  return (
    args.tuteeStatuses.length > 0 &&
    args.tuteeStatuses.every((status) => status !== "PRESENT")
  );
}

/**
 * Resolve the planned/scheduled session duration in minutes from linked cohort,
 * catalog time slot, or pairing windows. Used to preserve the 1× baseline
 * service-hour credit on an unexcused tutee no-show stored as `00:00–00:00`.
 */
export function resolvePlannedSessionDurationMin(sources: {
  planningCohort?: { startMin: number; endMin: number } | null;
  timeSlot?: { startMin: number; endMin: number } | null;
  pairing?: { startMin: number; endMin: number } | null;
  fallbackMin?: number | null;
}): number {
  for (const window of [
    sources.planningCohort,
    sources.timeSlot,
    sources.pairing,
  ]) {
    if (window && window.endMin > window.startMin) {
      return window.endMin - window.startMin;
    }
  }
  if (
    typeof sources.fallbackMin === "number" &&
    Number.isFinite(sources.fallbackMin) &&
    sources.fallbackMin > 0
  ) {
    return sources.fallbackMin;
  }
  return PLANNED_SESSION_MINUTES;
}

/**
 * Distinct tutee IDs that should receive an auto-issued RED disciplinary card
 * for an unexcused absence on an attendance submission.
 * - Never auto-card when the tutor was absent (the session was not held).
 * - Never auto-card when an overlapping submission is held for admin review so
 *   a duplicate/overlapping entry cannot double-card a tutee.
 */
export function autoAbsenceCardTuteeIds(args: {
  tutorStatus: SessionTutorStatus;
  tutees: readonly { tuteeId: string; status: TuteeAttendanceStatus }[];
  overlappingReviewHold: boolean;
}): string[] {
  if (args.tutorStatus === "TUTOR_ABSENT" || args.overlappingReviewHold) {
    return [];
  }
  return [
    ...new Set(
      args.tutees
        .filter((row) => row.status === "UNEXCUSED_ABSENT")
        .map((row) => row.tuteeId),
    ),
  ];
}
