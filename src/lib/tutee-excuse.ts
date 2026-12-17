import {
  DEFAULT_PROGRAM_TIMING_SETTINGS,
  tuteeSessionExcuseCutoffMs,
} from "./program-timing";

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

/**
 * Compute the exact instant after which a tutee self-excuse becomes a late excuse
 * requiring tutor approval. When `cutoffHours === 0`, any submission before
 * `startsAt` counts as on time.
 */
export function tuteeExcuseCutoffAt(
  startsAt: Date,
  cutoffHours: number = DEFAULT_PROGRAM_TIMING_SETTINGS.tuteeSessionExcuseCutoffHours,
): Date {
  return new Date(startsAt.getTime() - tuteeSessionExcuseCutoffMs(cutoffHours));
}

/**
 * True when `now` is within the advance self-excuse window (auto-excused without
 * requiring tutor approval). Inclusive at the exact boundary when cutoffHours > 0;
 * strictly before `startsAt` when cutoffHours === 0.
 */
export function canSelfExcuseBeforeCutoff(
  startsAt: Date,
  now: Date,
  cutoffHours: number = DEFAULT_PROGRAM_TIMING_SETTINGS.tuteeSessionExcuseCutoffHours,
): boolean {
  if (cutoffHours <= 0) return now.getTime() < startsAt.getTime();
  return now.getTime() <= tuteeExcuseCutoffAt(startsAt, cutoffHours).getTime();
}

/**
 * Classify a tutee self-excuse submitted at `now` for a session starting at `startsAt`:
 * - `"ADVANCE"`: submitted on or before the advance cutoff -> immediately `EXCUSED`
 * - `"LATE"`: submitted after the advance cutoff -> `PENDING_TUTOR` (requires tutor approval)
 */
export function classifyTuteeExcuseSubmission(
  startsAt: Date,
  now: Date,
  cutoffHours: number = DEFAULT_PROGRAM_TIMING_SETTINGS.tuteeSessionExcuseCutoffHours,
): { status: "EXCUSED" | "PENDING_TUTOR"; isLate: boolean } {
  if (canSelfExcuseBeforeCutoff(startsAt, now, cutoffHours)) {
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
