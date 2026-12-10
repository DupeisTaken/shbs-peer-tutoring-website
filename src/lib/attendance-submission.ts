import { z } from "zod";
import type {
  SessionTutorStatus,
  TuteeAttendanceStatus,
} from "./service-hours";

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
