/**
 * Service-hour computation. Pure, dependency-free, and unit-tested — the single source of
 * truth for how attendance turns into service hours. Always computed server-side at submit
 * time and stored on the Session row.
 */

/** The tutor's own status for a session. Anything but TUTOR_ABSENT counts as held. */
export type SessionTutorStatus = "PRESENT" | "RESCHEDULED" | "EXTRA" | "TUTOR_ABSENT";
/** A single tutee's attendance at a held session. */
export type TuteeAttendanceStatus = "PRESENT" | "EXCUSED_ABSENT" | "UNEXCUSED_ABSENT";

/**
 * Multiplier applied to program-rounded hours, from the split tutor/tutee statuses.
 * - Tutor absent: 0 — the session didn't happen.
 * - Held (present / rescheduled / extra) but every tutee excused-absent: 0.
 * - Otherwise: 1 (prep + the tutor's own time) + the number of PRESENT tutees. Unexcused
 *   absences don't add to the count but still leave the tutor the baseline credit.
 */
export function sessionFactor(
  tutorStatus: SessionTutorStatus,
  tuteeStatuses: readonly TuteeAttendanceStatus[],
): number {
  if (tutorStatus === "TUTOR_ABSENT") return 0;
  const present = tuteeStatuses.filter((s) => s === "PRESENT").length;
  const unexcused = tuteeStatuses.filter((s) => s === "UNEXCUSED_ABSENT").length;
  if (present === 0 && unexcused === 0) return 0; // everyone excused -> no credit
  return 1 + present;
}

/**
 * Preserved program rounding: a <=10 min remainder within the hour rounds the total
 * down to a half-hour step; otherwise up. This is NOT nearest-half-hour rounding.
 * For example, 35 -> 1, 70 -> 1, 71 -> 1.5 hours, before the attendance multiplier.
 */
export function roundToHalfHour(durationMin: number): number {
  if (!Number.isFinite(durationMin) || durationMin <= 0) return 0;
  const hours = durationMin / 60;
  const leftover = durationMin % 60;
  return leftover <= 10 ? Math.floor(hours * 2) / 2 : Math.ceil(hours * 2) / 2;
}

/**
 * Applies program rounding to duration first, then multiplies by the attendance factor.
 */
export function shCount(durationMin: number, factor: number): number {
  return roundToHalfHour(durationMin) * factor;
}

/**
 * Legacy rounded interview helper, retained for compatibility. Completed interviews
 * use actual duration / 60 in server/api/routers/interview-management.ts, not this helper.
 */
export function interviewServiceHours(durationMin: number): number {
  return roundToHalfHour(durationMin);
}

/**
 * Adjustment calculation constants. Only the meeting deduction is applied automatically by
 * server/meeting-hours.ts; attendance submission does not apply the session-absence amounts.
 */
export const DEDUCTION = {
  /** Per tutor absence beyond the per-semester limit. */
  OVER_LIMIT_ABSENCE: 0.25,
  /** Per unexcused tutor absence from a session. */
  UNEXCUSED_TUTOR_ABSENCE: 1,
  /** Per unexcused meeting absence after the first three in a semester. */
  MISSED_MEETING_UNEXCUSED: 0.25,
} as const;

/** Threshold used by the calculation helper below, not an attendance-enforced limit. */
export const ABSENCE_LIMIT_PER_SEMESTER = 3;

/** Deduction for total absences beyond the per-semester limit. */
export function overLimitAbsenceDeduction(totalAbsences: number): number {
  const over = Math.max(0, totalAbsences - ABSENCE_LIMIT_PER_SEMESTER);
  return over * DEDUCTION.OVER_LIMIT_ABSENCE;
}

/** "YYYY-MM" bucket for a date, used to group monthly totals. */
export function monthKey(date: Date): string {
  const y = date.getUTCFullYear();
  const m = String(date.getUTCMonth() + 1).padStart(2, "0");
  return `${y}-${m}`;
}

export interface ComputedHours {
  durationMin: number;
  shFactor: number;
  shCount: number;
  month: string;
}

/**
 * Removes IEEE-754 binary64 summation drift (for example
 * `50 / 60 + 45 / 60 + 70 / 60 = 2.7500000000000004` or `0.1 + 0.2`)
 * without rounding genuine repeating fractions (`1 / 60`, `76.58333333333334`)
 * or tiny nonzero values.
 */
export function cleanServiceHoursSum(value: number): number {
  if (!Number.isFinite(value)) return value;
  if (Object.is(value, -0) || value === 0) return 0;
  const snapped = Math.round(value * 1e6) / 1e6;
  const tolerance = Math.min(1e-8, 1e-12 * Math.max(1, Math.abs(value)));
  if (Math.abs(value - snapped) <= tolerance) {
    return Object.is(snapped, -0) ? 0 : snapped;
  }
  return value;
}

/**
 * Exact, permutation-invariant IEEE-754 binary64 summation (Shewchuk adaptive
 * floating-point expansion, equivalent to Python's `math.fsum` for finite sums)
 * followed by `cleanServiceHoursSum`. Prevents order-dependent cancellation
 * drift such as `(1 + 1 / 60) - 1 !== 1 / 60` when rows are reordered or sorted.
 */
export function sumServiceHours(values: readonly number[]): number {
  const partials: number[] = [];
  for (const raw of values) {
    let x = raw;
    if (!Number.isFinite(x)) {
      return values.reduce((a, b) => a + b, 0);
    }
    if (x === 0) continue;
    let i = 0;
    for (const partial of partials) {
      let y = partial;
      if (Math.abs(x) < Math.abs(y)) {
        const tmp = x;
        x = y;
        y = tmp;
      }
      const hi = x + y;
      if (!Number.isFinite(hi)) {
        return values.reduce((a, b) => a + b, 0);
      }
      const lo = y - (hi - x);
      if (lo !== 0) {
        partials[i++] = lo;
      }
      x = hi;
    }
    partials.length = i;
    if (x !== 0) {
      partials.push(x);
    }
  }
  let n = partials.length;
  let hi = 0;
  if (n > 0) {
    hi = partials[--n]!;
    while (n > 0) {
      const x = hi;
      const y = partials[--n]!;
      hi = x + y;
      const lo = y - (hi - x);
      if (lo !== 0) {
        if (n > 0) {
          const next = partials[n - 1]!;
          if ((lo < 0 && next < 0) || (lo > 0 && next > 0)) {
            const y2 = lo * 2;
            const x2 = hi + y2;
            if (y2 === x2 - hi) {
              hi = x2;
            }
          }
        }
        break;
      }
    }
  }
  return cleanServiceHoursSum(hi);
}

/**
 * Convenience helper used by the attendance mutation: derives every stored field from the
 * raw submission inputs (the tutor's status + each tutee's attendance).
 *
 * When no actual session took place (stored as `00:00–00:00`, i.e. `startMin === 0` and
 * `endMin === 0` so non-held records never collide with other sessions on the same day)
 * yet the tutor still earns baseline credit (`factor > 0`, e.g. unexcused tutee no-show),
 * `plannedDurationMin` supplies the scheduled duration for the 1× service-hour formula.
 */
export function computeSessionHours(args: {
  tutorStatus: SessionTutorStatus;
  tuteeStatuses: readonly TuteeAttendanceStatus[];
  startMin: number;
  endMin: number;
  date: Date;
  plannedDurationMin?: number | null;
}): ComputedHours {
  const durationMin = args.endMin - args.startMin;
  const factor = sessionFactor(args.tutorStatus, args.tuteeStatuses);
  const creditDurationMin =
    args.startMin === 0 &&
    args.endMin === 0 &&
    factor === 1 &&
    typeof args.plannedDurationMin === "number" &&
    Number.isFinite(args.plannedDurationMin) &&
    args.plannedDurationMin > 0
      ? args.plannedDurationMin
      : durationMin;
  return {
    durationMin,
    shFactor: factor,
    shCount: shCount(creditDurationMin, factor),
    month: monthKey(args.date),
  };
}
