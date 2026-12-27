import { z } from "zod";
import { PLANNED_SESSION_MINUTES } from "./session-planning";
import {
  roundToHalfHour,
  shCount,
  type SessionTutorStatus,
  type TuteeAttendanceStatus,
} from "./service-hours";

export type SubmissionCreditFlag = {
  state: string;
  expected: number;
  observed: number;
};

/** A negative headcount identifies a submission warning. Only dismissal
 * approves it for credit, even if another decision closed the review. */
export function holdsSubmissionCredit(flag: SubmissionCreditFlag): boolean {
  return flag.state !== "DISMISSED" && (flag.expected < 0 || flag.observed < 0);
}

export type ZeroWindowCreditBlockMember = {
  id: string;
  startMin: number;
  endMin: number;
  shFactor: number;
  shCount: number;
  flags: readonly SubmissionCreditFlag[];
};

/** Whether a 00:00–00:00 attendance block needs a slot-propagation write:
 * - Held blocks (any member carrying a non-DISMISSED submission warning) only
 *   change when a member has a PENDING warning (flag ID renewal) or leaked
 *   non-zero credit on any row. Already-resolved zero-credit holds stay no-ops.
 * - Unheld blocks change when the primary row's positive credit changes under
 *   the new slot duration. */
export function zeroWindowBlockNeedsSlotUpdate(args: {
  primary: Pick<ZeroWindowCreditBlockMember, "shFactor" | "shCount">;
  members: readonly ZeroWindowCreditBlockMember[];
  durationMin: number;
}): boolean {
  if (
    args.members.length === 0 ||
    !args.members.every((row) => row.startMin === 0 && row.endMin === 0)
  ) {
    return false;
  }
  const hasHold = args.members.some((row) =>
    row.flags.some(holdsSubmissionCredit),
  );
  if (hasHold) {
    return (
      args.members.some((row) =>
        row.flags.some(
          (flag) => flag.state === "PENDING" && holdsSubmissionCredit(flag),
        ),
      ) || args.members.some((row) => row.shFactor !== 0 || row.shCount !== 0)
    );
  }
  return (
    args.durationMin > 0 &&
    args.primary.shFactor > 0 &&
    shCount(args.durationMin, args.primary.shFactor) !== args.primary.shCount
  );
}

/** Return IDs of confirmed pairings whose fallback planned duration changes in
 * rounded half-hour steps when moved to `nextDurationMin`. */
export function pairingIdsChangingFallbackCredit(
  pairings: readonly { id: string; startMin: number; endMin: number }[],
  nextDurationMin: number,
): string[] {
  const nextRounded = roundToHalfHour(nextDurationMin);
  return pairings
    .filter(
      (pairing) =>
        roundToHalfHour(resolvePlannedSessionDurationMin({ pairing })) !==
        nextRounded,
    )
    .map((pairing) => pairing.id);
}

/** Whether editing a slot's clock window mutates at least one linked block of
 * recorded attendance (used by approval classification so held zero-window
 * blocks needing renewal or credit repair classify as REVERSAL). */
export function slotEditChangesRecordedAttendance(args: {
  sessions: readonly (ZeroWindowCreditBlockMember & {
    mergeGroupId: string | null;
  })[];
  startMin: number | null;
  endMin: number | null;
}): boolean {
  const durationMin =
    args.startMin !== null && args.endMin !== null
      ? args.endMin - args.startMin
      : 0;
  const blocks = new Map<string, ZeroWindowCreditBlockMember[]>();
  for (const session of args.sessions) {
    const blockId = session.mergeGroupId ?? session.id;
    const list = blocks.get(blockId) ?? [];
    list.push(session);
    blocks.set(blockId, list);
  }
  for (const [blockId, members] of blocks) {
    if (members.every((row) => row.startMin === 0 && row.endMin === 0)) {
      const primary =
        members.find((row) => row.id === blockId) ??
        members.reduce((best, row) => (row.id < best.id ? row : best));
      if (
        durationMin > 0 &&
        zeroWindowBlockNeedsSlotUpdate({ primary, members, durationMin })
      ) {
        return true;
      }
    } else if (
      members.some(
        (row) => row.startMin !== args.startMin || row.endMin !== args.endMin,
      )
    ) {
      return true;
    }
  }
  return false;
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
