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

export type TuteeExcuseCountRecord = {
  /** Stable occurrence key (`cohort:<cohortId>` or `block:<mergeGroupId ?? sessionId>`). */
  key: string;
  /**
   * - `EXCUSED`: effective self-excuse (`EXCUSED`/`APPROVED`) or recorded `EXCUSED_ABSENT`
   *   when the tutor was not absent.
   * - `OVERRIDDEN`: recorded `PRESENT`, `UNEXCUSED_ABSENT`, or `TUTOR_ABSENT` on the same
   *   cohort/block — overrides any self-excuse so the occurrence is not counted as excused.
   */
  kind: "EXCUSED" | "OVERRIDDEN";
};

/**
 * Deduplicate effective excused-absence occurrences across self-excuses and recorded
 * attendance blocks. Merged multi-subject blocks collapse to one occurrence, and any
 * recorded `PRESENT`, `UNEXCUSED_ABSENT`, or `TUTOR_ABSENT` session on the same key
 * wins over an earlier self-excuse.
 */
export function countEffectiveExcusedAbsenceKeys(
  records: readonly TuteeExcuseCountRecord[],
): Set<string> {
  const overridden = new Set<string>();
  const excused = new Set<string>();
  for (const record of records) {
    if (record.kind === "OVERRIDDEN") {
      overridden.add(record.key);
      excused.delete(record.key);
    } else if (!overridden.has(record.key)) {
      excused.add(record.key);
    }
  }
  return excused;
}

export interface ExcuseAutoRedCardPlan {
  /** Total effective excused absences once this excuse takes effect. */
  nextExcusedCount: number;
  /** True iff this newly effective excuse crosses a multiple of `threshold` and should award 1 RED card. */
  shouldAwardRedCard: boolean;
  /**
   * Remaining excused absences (starting from `previousExcusedCount`, inclusive of this one)
   * until the next automatic red card — e.g. `1` means THIS excuse awards a red card.
   * Null when discipline or auto red-card issuance is disabled (`threshold <= 0`).
   */
  excusesUntilNextRedCard: number | null;
}

/**
 * Pure policy planner for auto-awarding 1 RED card per `threshold` excused absences (default 3).
 *
 * Only crossing a multiple of `threshold` (`floor(next / threshold) > floor(prev / threshold)`)
 * awards a card, so legacy pre-feature excused absences never trigger surprise retroactive
 * multi-card bursts, and editing an already-effective excuse never double-awards.
 */
export function planExcuseAutoRedCard(params: {
  previousExcusedCount: number;
  threshold: number;
  disciplineEnabled: boolean;
  alreadyEffective?: boolean;
  alreadyAwardedForExcuse?: boolean;
}): ExcuseAutoRedCardPlan {
  const prev = Math.max(0, Math.floor(params.previousExcusedCount));
  const next = params.alreadyEffective ? prev : prev + 1;
  const threshold = Math.floor(params.threshold);

  if (!params.disciplineEnabled || threshold <= 0) {
    return {
      nextExcusedCount: next,
      shouldAwardRedCard: false,
      excusesUntilNextRedCard: null,
    };
  }

  const remainder = prev % threshold;
  const excusesUntilNextRedCard = threshold - remainder;
  const crossedMilestone =
    !params.alreadyEffective &&
    Math.floor(next / threshold) > Math.floor(prev / threshold);

  return {
    nextExcusedCount: next,
    shouldAwardRedCard: crossedMilestone && !params.alreadyAwardedForExcuse,
    excusesUntilNextRedCard,
  };
}

/**
 * Pure planner for system-invalidating auto-issued excuse red cards when an effective
 * excuse is cancelled before the session or overridden by `PRESENT` / `TUTOR_ABSENT`.
 *
 * Prevents both:
 * - Stuck cards when an admin later disables auto-cards (`threshold <= 0`) or when a
 *   tutee with legacy absences cancels the exact excuse that crossed a milestone.
 * - Bypass exploits where a tutee submits excuse #3 (card) + excuse #4, then cancels
 *   excuse #3 while keeping 3 remaining excuses: since remaining count still meets the
 *   milestone (`floor(3/3) === floor(4/3)` and `valid <= maxAllowed`), the card stays valid.
 */
export function selectAutoExcuseCardsToInvalidateOnRevocation(params: {
  remainingExcusedCount: number;
  threshold: number;
  validAutoExcuseCards: readonly {
    id: string;
    excuseId: string;
    createdAt: Date;
  }[];
  revokedExcuseId?: string | null;
}): string[] {
  if (params.validAutoExcuseCards.length === 0) return [];

  const threshold = Math.floor(params.threshold);
  const remaining = Math.max(0, Math.floor(params.remainingExcusedCount));

  // If auto red cards were disabled later (threshold <= 0), still revoke any card
  // directly linked to this cancelled/attended excuse so it isn't permanently stuck.
  if (threshold <= 0) {
    if (!params.revokedExcuseId) return [];
    return params.validAutoExcuseCards
      .filter((card) => card.excuseId === params.revokedExcuseId)
      .map((card) => card.id);
  }

  const maxAllowed = Math.floor(remaining / threshold);
  const uncrossedMilestone =
    Math.floor(remaining / threshold) < Math.floor((remaining + 1) / threshold);
  const directMatches = params.revokedExcuseId
    ? params.validAutoExcuseCards.filter(
        (card) => card.excuseId === params.revokedExcuseId,
      )
    : [];

  const excessOverCap = Math.max(
    0,
    params.validAutoExcuseCards.length - maxAllowed,
  );
  // How many cards to revoke:
  // - At least `excessOverCap` so remaining valid cards never exceed `floor(remaining / threshold)`.
  // - If we stepped backwards across a milestone (e.g., 6 -> 5 with legacy absences) and a card
  //   is directly linked to the revoked excuse, revoke that linked card even if excessOverCap === 0.
  const targetRevokeCount =
    excessOverCap > 0
      ? excessOverCap
      : uncrossedMilestone && directMatches.length > 0
        ? directMatches.length
        : 0;

  if (targetRevokeCount === 0) return [];

  const toInvalidate = new Set<string>();
  for (const card of directMatches) {
    if (toInvalidate.size >= targetRevokeCount) break;
    toInvalidate.add(card.id);
  }

  if (toInvalidate.size < targetRevokeCount) {
    const remainingCards = params.validAutoExcuseCards
      .filter((card) => !toInvalidate.has(card.id))
      .sort(
        (a, b) =>
          b.createdAt.getTime() - a.createdAt.getTime() ||
          b.id.localeCompare(a.id),
      );
    for (const card of remainingCards) {
      if (toInvalidate.size >= targetRevokeCount) break;
      toInvalidate.add(card.id);
    }
  }

  return [...toInvalidate];
}

export type PlanAssignmentSubjectSource = {
  pairingId: string;
  subject: string;
  tuteeIds: unknown;
};

export type PlanContinuationMemberSource = {
  pairingId: string;
  tuteeId: string;
  releasedAt?: Date | null;
};

/**
 * Filter a session plan's assignments to only those covering at least one tutee
 * in `tuteeIds` — checking both immutable `assignment.tuteeIds` and active
 * `continuationMembers` (`releasedAt == null`), while excluding any member
 * explicitly released on that pairing (`releasedAt != null`). Returns
 * deduplicated subject names in assignment order and never falls back to sibling
 * students' subjects in a shared group cohort.
 */
export function filterPlanSubjectsForTutees(
  assignments: readonly PlanAssignmentSubjectSource[],
  tuteeIds: ReadonlySet<string> | readonly string[],
  continuationMembers: readonly PlanContinuationMemberSource[] = [],
): string[] {
  const targetIds = tuteeIds instanceof Set ? tuteeIds : new Set(tuteeIds);
  if (targetIds.size === 0 || assignments.length === 0) return [];

  const subjects: string[] = [];
  const seenSubjects = new Set<string>();

  for (const assignment of assignments) {
    const releasedForPairing = new Set<string>();
    const activeContinuedForPairing: string[] = [];
    for (const member of continuationMembers) {
      if (member.pairingId !== assignment.pairingId) continue;
      if (member.releasedAt != null) {
        releasedForPairing.add(member.tuteeId);
      } else {
        activeContinuedForPairing.push(member.tuteeId);
      }
    }

    const originalIds = Array.isArray(assignment.tuteeIds)
      ? assignment.tuteeIds.filter(
          (id): id is string =>
            typeof id === "string" && !releasedForPairing.has(id),
        )
      : [];

    const coversTarget =
      originalIds.some((id) => targetIds.has(id)) ||
      activeContinuedForPairing.some(
        (id) => !releasedForPairing.has(id) && targetIds.has(id),
      );

    if (coversTarget && !seenSubjects.has(assignment.subject)) {
      seenSubjects.add(assignment.subject);
      subjects.push(assignment.subject);
    }
  }

  return subjects;
}
