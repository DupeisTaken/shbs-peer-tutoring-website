import { DEFAULT_TIME_ZONE } from "~/i18n/config";
import { programDateKey, programWallClock } from "./program-time";
import { DEFAULT_PROGRAM_TIMING_SETTINGS } from "./program-timing";

export type TuteeExcuseStatus =
  | "EXCUSED"
  | "PENDING_TUTOR"
  | "APPROVED"
  | "REJECTED"
  | "CANCELLED";

export type TuteeAttendanceChoice =
  | "PRESENT"
  | "EXCUSED_ABSENT"
  | "UNEXCUSED_ABSENT";

export type TuteeExcuseCutoffConfig = {
  /** Calendar days before the session date for advance self-excuses (0 = anytime strictly before start). */
  cutoffDays: number;
  /** When true (and cutoffDays > 0), cutoff applies at `cutoffMinutes` on the cutoff day instead of 23:59:59.999. */
  cutoffTimeEnabled: boolean;
  /** Wall-clock minute of day (0..1439, e.g. 1320 = 22:00) in the session/program time zone. */
  cutoffMinutes: number;
};

export type TuteeExcuseCutoffPolicy = Partial<TuteeExcuseCutoffConfig> & {
  /** IANA time zone for interpreting calendar dates and wall-clock cutoff times. */
  timeZone?: string;
  /** Explicit YYYY-MM-DD calendar date of the session (derived from `startsAt` in `timeZone` when omitted). */
  sessionDate?: string;
};

export const DEFAULT_TUTEE_EXCUSE_CUTOFF_CONFIG: TuteeExcuseCutoffConfig = {
  cutoffDays: DEFAULT_PROGRAM_TIMING_SETTINGS.tuteeSessionExcuseCutoffDays,
  cutoffTimeEnabled:
    DEFAULT_PROGRAM_TIMING_SETTINGS.tuteeSessionExcuseCutoffTimeEnabled,
  cutoffMinutes:
    DEFAULT_PROGRAM_TIMING_SETTINGS.tuteeSessionExcuseCutoffMinutes,
};

/** True when a tutee's self-excuse is currently accepted (either advance or tutor-approved). */
export function isEffectiveTuteeExcuse(
  status: TuteeExcuseStatus | null | undefined,
): boolean {
  return status === "EXCUSED" || status === "APPROVED";
}

/** True while a tutee's self-excuse is still active on the cohort (accepted or awaiting tutor decision). */
export function isActiveTuteeExcuse(
  status: TuteeExcuseStatus | null | undefined,
): boolean {
  return (
    status === "EXCUSED" ||
    status === "APPROVED" ||
    status === "PENDING_TUTOR"
  );
}

/** Shift a YYYY-MM-DD calendar date key by `deltaDays` without timezone drift. */
export function shiftCalendarDateKey(dateKey: string, deltaDays: number): string {
  const base = new Date(`${dateKey}T00:00:00Z`);
  base.setUTCDate(base.getUTCDate() + deltaDays);
  return base.toISOString().slice(0, 10);
}

/**
 * Compute the YYYY-MM-DD calendar cutoff date for a session on `sessionDate`
 * given `cutoffDays` calendar days before the session.
 */
export function tuteeExcuseCutoffDateKey(
  sessionDate: string,
  cutoffDays: number = DEFAULT_PROGRAM_TIMING_SETTINGS.tuteeSessionExcuseCutoffDays,
): string {
  return shiftCalendarDateKey(sessionDate, -cutoffDays);
}

/**
 * True when `now` is within the advance self-excuse window (auto-excused without
 * requiring tutor approval):
 * - When `cutoffDays <= 0`: strictly before `startsAt`.
 * - When `cutoffDays > 0` and `!cutoffTimeEnabled`: on or before the cutoff calendar day
 *   (`sessionDate - cutoffDays`, up to 23:59:59.999 in `timeZone`).
 * - When `cutoffDays > 0` and `cutoffTimeEnabled`: on or before `cutoffMinutes` (inclusive
 *   at exact HH:MM:00.000) on the cutoff calendar day in `timeZone`.
 */
export function canSelfExcuseBeforeCutoff(
  startsAt: Date,
  now: Date,
  policy: TuteeExcuseCutoffPolicy = {},
): boolean {
  const cutoffDays =
    policy.cutoffDays ??
    DEFAULT_PROGRAM_TIMING_SETTINGS.tuteeSessionExcuseCutoffDays;
  if (cutoffDays <= 0) {
    return now.getTime() < startsAt.getTime();
  }
  const timeZone = policy.timeZone ?? DEFAULT_TIME_ZONE;
  const sessionDate =
    policy.sessionDate ?? programDateKey(startsAt, timeZone);
  const cutoffDate = tuteeExcuseCutoffDateKey(sessionDate, cutoffDays);
  const current = programWallClock(now, timeZone);
  if (current.dateKey < cutoffDate) return true;
  if (current.dateKey > cutoffDate) return false;
  const cutoffTimeEnabled =
    policy.cutoffTimeEnabled ??
    DEFAULT_PROGRAM_TIMING_SETTINGS.tuteeSessionExcuseCutoffTimeEnabled;
  if (!cutoffTimeEnabled) return true;
  const cutoffMinutes =
    policy.cutoffMinutes ??
    DEFAULT_PROGRAM_TIMING_SETTINGS.tuteeSessionExcuseCutoffMinutes;
  if (current.minuteOfDay < cutoffMinutes) return true;
  if (current.minuteOfDay > cutoffMinutes) return false;
  return current.second === 0 && current.millisecond === 0;
}

/**
 * Classify a tutee self-excuse submitted at `now` for a session starting at `startsAt`:
 * - On or before the advance cutoff -> immediately `EXCUSED` (`isLate: false`)
 * - After the advance cutoff -> `PENDING_TUTOR` (`isLate: true`, requires tutor approval)
 */
export function classifyTuteeExcuseSubmission(
  startsAt: Date,
  now: Date,
  policy: TuteeExcuseCutoffPolicy = {},
): { status: "EXCUSED" | "PENDING_TUTOR"; isLate: boolean } {
  if (canSelfExcuseBeforeCutoff(startsAt, now, policy)) {
    return { status: "EXCUSED", isLate: false };
  }
  return { status: "PENDING_TUTOR", isLate: true };
}

/**
 * True when a cohort has at least one scheduled tutee and every scheduled tutee
 * has an effective (advance or tutor-approved) self-excuse.
 */
export function areAllCohortTuteesExcused(
  scheduledTuteeIds: readonly string[],
  excusesByTuteeId: ReadonlyMap<string, TuteeExcuseStatus>,
): boolean {
  if (scheduledTuteeIds.length === 0) return false;
  return scheduledTuteeIds.every((id) =>
    isEffectiveTuteeExcuse(excusesByTuteeId.get(id)),
  );
}

/**
 * Determine which attendance choices a tutor may submit for a tutee in AttendanceForm:
 * - No excuse (or REJECTED / CANCELLED): manual EXCUSED_ABSENT is removed; only PRESENT or UNEXCUSED_ABSENT.
 * - Effective excuse (EXCUSED or APPROVED): defaults to EXCUSED_ABSENT (tutee's reason);
 *   tutor may only keep EXCUSED_ABSENT or override to PRESENT if the tutee showed up.
 * - Late excuse awaiting review (PENDING_TUTOR): tutor decides inline — approve (EXCUSED_ABSENT),
 *   reject & mark UNEXCUSED_ABSENT, or mark PRESENT if they attended.
 */
export function allowedTutorAttendanceStatuses(
  excuseStatus: TuteeExcuseStatus | null | undefined,
): readonly TuteeAttendanceChoice[] {
  if (isEffectiveTuteeExcuse(excuseStatus)) {
    return ["EXCUSED_ABSENT", "PRESENT"] as const;
  }
  if (excuseStatus === "PENDING_TUTOR") {
    return ["EXCUSED_ABSENT", "UNEXCUSED_ABSENT", "PRESENT"] as const;
  }
  return ["PRESENT", "UNEXCUSED_ABSENT"] as const;
}

export function defaultTutorAttendanceStatus(
  excuseStatus: TuteeExcuseStatus | null | undefined,
): TuteeAttendanceChoice {
  if (isEffectiveTuteeExcuse(excuseStatus)) return "EXCUSED_ABSENT";
  return "PRESENT";
}

export type TuteeAttendanceTimelineEvent = {
  /** Stable occurrence key (cohortId or session block key) for deduplication. */
  key: string;
  /** Chronological timestamp (session/cohort start time). */
  at: Date;
  /** Optional single pairing/subject group key for per-subject streak detection. */
  pairingKey?: string | null;
  /** Optional list of pairing keys (for multi-pairing / merged sessions). */
  pairingKeys?: readonly string[];
  /** EXCUSED_NO_RECORD = effective self-excuse without a recorded session;
   *  SESSION_RECORD = any recorded session row (PRESENT / UNEXCUSED_ABSENT / etc.). */
  kind: "EXCUSED_NO_RECORD" | "SESSION_RECORD";
};

/**
 * Count trailing consecutive self-excused absences without a recorded session.
 * Evaluates both the tutee's overall active-term timeline and (when `targetPairingKey`
 * or `targetPairingKeys` is provided) the streak within each target pairing/subject,
 * returning the maximum so missing 4 sessions in a row in one subject OR across all
 * subjects triggers the alert.
 */
export function countConsecutiveExcusesWithoutSession(
  events: readonly TuteeAttendanceTimelineEvent[],
  targetPairingKeys?: string | readonly string[] | null,
): number {
  const deduped = new Map<
    string,
    {
      key: string;
      at: Date;
      pairingKeys: Set<string>;
      kind: "EXCUSED_NO_RECORD" | "SESSION_RECORD";
    }
  >();
  for (const event of events) {
    const keys = new Set<string>();
    if (event.pairingKey) keys.add(event.pairingKey);
    if (event.pairingKeys) {
      for (const k of event.pairingKeys) if (k) keys.add(k);
    }
    const existing = deduped.get(event.key);
    if (!existing) {
      deduped.set(event.key, {
        key: event.key,
        at: event.at,
        pairingKeys: keys,
        kind: event.kind,
      });
    } else {
      for (const k of keys) existing.pairingKeys.add(k);
      // A recorded session always wins over an unrecorded excuse for the same cohort.
      if (event.kind === "SESSION_RECORD") {
        existing.kind = "SESSION_RECORD";
        existing.at = event.at;
      }
    }
  }
  const ordered = [...deduped.values()].sort(
    (a, b) => a.at.getTime() - b.at.getTime() || a.key.localeCompare(b.key),
  );
  const trailingStreak = (
    list: readonly { kind: "EXCUSED_NO_RECORD" | "SESSION_RECORD" }[],
  ) => {
    let count = 0;
    for (let i = list.length - 1; i >= 0; i--) {
      if (list[i]!.kind === "EXCUSED_NO_RECORD") count += 1;
      else break;
    }
    return count;
  };
  let best = trailingStreak(ordered);
  const targets =
    typeof targetPairingKeys === "string"
      ? [targetPairingKeys]
      : (targetPairingKeys ?? []);
  for (const target of targets) {
    if (!target) continue;
    const scoped = trailingStreak(
      ordered.filter((item) => item.pairingKeys.has(target)),
    );
    if (scoped > best) best = scoped;
  }
  return best;
}
