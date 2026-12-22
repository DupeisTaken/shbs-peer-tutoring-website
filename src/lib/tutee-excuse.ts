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
 * Resolve a local wall-clock `(dateKey, minuteOfDay)` in `timeZone` to a single
 * deterministic UTC instant matching PostgreSQL's `timestamp AT TIME ZONE tz`
 * (`DetermineTimeZoneOffsetInternal`):
 * - Normal (unambiguous) wall clock -> its unique UTC instant.
 * - Fall-back repeated (ambiguous) wall clock -> the post-transition / standard
 *   occurrence (the later UTC instant).
 * - Spring-forward skipped (nonexistent) wall clock -> applies the pre-transition
 *   UTC offset, shifting forward past the gap by the transition delta.
 *
 * Returning a single UTC instant guarantees `canSelfExcuseBeforeCutoff` is strictly
 * monotonic in UTC time across DST transitions and matches PostgreSQL's
 * `((...) AT TIME ZONE sp."timeZone")` in `poll-fingerprint.ts`.
 */
function wallClockEpochMs(instantMs: number, timeZone: string): number {
  const wall = programWallClock(new Date(instantMs), timeZone);
  return (
    Date.parse(`${wall.dateKey}T00:00:00Z`) +
    wall.minuteOfDay * 60_000 +
    wall.second * 1_000 +
    wall.millisecond
  );
}

function tzOffsetMs(instantMs: number, timeZone: string): number {
  return wallClockEpochMs(instantMs, timeZone) - instantMs;
}

export function resolveLocalWallClockToUtc(
  dateKey: string,
  minuteOfDay: number,
  timeZone: string = DEFAULT_TIME_ZONE,
): Date {
  const wallMs =
    Date.parse(`${dateKey}T00:00:00Z`) + Math.floor(minuteOfDay) * 60_000;
  const t0 = wallMs - tzOffsetMs(wallMs, timeZone);
  const probeWindowMs = 6 * 3_600_000;
  const offLow = tzOffsetMs(t0 - probeWindowMs, timeZone);
  const offMid = tzOffsetMs(t0, timeZone);
  const offHigh = tzOffsetMs(t0 + probeWindowMs, timeZone);
  const uniqueOffsets = [...new Set([offLow, offMid, offHigh])];

  if (uniqueOffsets.length === 1) {
    return new Date(wallMs - offMid);
  }

  const exactMatches: number[] = [];
  for (const offset of uniqueOffsets) {
    const candidate = wallMs - offset;
    if (wallClockEpochMs(candidate, timeZone) === wallMs) {
      exactMatches.push(candidate);
    }
  }

  if (exactMatches.length === 1) {
    return new Date(exactMatches[0]!);
  }
  if (exactMatches.length > 1) {
    // Fall-back repeated hour: match PostgreSQL (`after` / post-transition, later UTC instant).
    return new Date(Math.max(...exactMatches));
  }
  // Spring-forward nonexistent gap: match PostgreSQL (`before` / pre-transition offset).
  return new Date(wallMs - offLow);
}

/**
 * Resolve the single deterministic UTC cutoff boundary for advance self-excuses:
 * - `cutoffDays <= 0`: strictly before `startsAt` (`inclusive: false`).
 * - `cutoffDays > 0 && !cutoffTimeEnabled`: strictly before `00:00` of the day
 *   after `cutoffDate` in `timeZone` (`inclusive: false`).
 * - `cutoffDays > 0 && cutoffTimeEnabled`: on or before `cutoffMinutes`
 *   (HH:MM:00.000) on `cutoffDate` in `timeZone` (`inclusive: true`).
 */
export function resolveTuteeExcuseCutoff(
  startsAt: Date,
  policy: TuteeExcuseCutoffPolicy = {},
): { cutoffAt: Date; inclusive: boolean } {
  const cutoffDays =
    policy.cutoffDays ??
    DEFAULT_PROGRAM_TIMING_SETTINGS.tuteeSessionExcuseCutoffDays;
  if (cutoffDays <= 0) {
    return { cutoffAt: startsAt, inclusive: false };
  }
  const timeZone = policy.timeZone ?? DEFAULT_TIME_ZONE;
  const sessionDate =
    policy.sessionDate ?? programDateKey(startsAt, timeZone);
  const cutoffDate = tuteeExcuseCutoffDateKey(sessionDate, cutoffDays);
  const cutoffTimeEnabled =
    policy.cutoffTimeEnabled ??
    DEFAULT_PROGRAM_TIMING_SETTINGS.tuteeSessionExcuseCutoffTimeEnabled;
  if (!cutoffTimeEnabled) {
    return {
      cutoffAt: resolveLocalWallClockToUtc(
        shiftCalendarDateKey(cutoffDate, 1),
        0,
        timeZone,
      ),
      inclusive: false,
    };
  }
  const cutoffMinutes =
    policy.cutoffMinutes ??
    DEFAULT_PROGRAM_TIMING_SETTINGS.tuteeSessionExcuseCutoffMinutes;
  return {
    cutoffAt: resolveLocalWallClockToUtc(cutoffDate, cutoffMinutes, timeZone),
    inclusive: true,
  };
}

/**
 * True when `now` is within the advance self-excuse window (auto-excused without
 * requiring tutor approval):
 * - When `cutoffDays <= 0`: strictly before `startsAt`.
 * - When `cutoffDays > 0` and `!cutoffTimeEnabled`: strictly before 00:00 of the day
 *   after the cutoff calendar day (`sessionDate - cutoffDays + 1`) in `timeZone`.
 * - When `cutoffDays > 0` and `cutoffTimeEnabled`: on or before `cutoffMinutes` (inclusive
 *   at exact HH:MM:00.000) on the cutoff calendar day in `timeZone`.
 *
 * Evaluates against a single resolved UTC instant (`resolveTuteeExcuseCutoff`), so the
 * decision is strictly monotonic in UTC time across DST spring-forward and fall-back transitions.
 */
export function canSelfExcuseBeforeCutoff(
  startsAt: Date,
  now: Date,
  policy: TuteeExcuseCutoffPolicy = {},
): boolean {
  const { cutoffAt, inclusive } = resolveTuteeExcuseCutoff(startsAt, policy);
  return inclusive
    ? now.getTime() <= cutoffAt.getTime()
    : now.getTime() < cutoffAt.getTime();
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

export type AutoExcuseCardReviewStatus = "PENDING" | "VALID" | "INVALID";

export type AutoExcuseCardSnapshot = {
  id: string;
  excuseId: string;
  reviewStatus?: AutoExcuseCardReviewStatus;
  reviewedById?: string | null;
  /**
   * True when a staff-rejected `StudentAppeal` exists for this card (#1426).
   * Protects historical pre-fix `VALID` auto-excuse cards whose appeal was rejected
   * while `reviewedById` remained `null`, treating them as staff-reviewed during
   * automatic revocation and milestone slot accounting.
   */
  hasRejectedAppeal?: boolean;
  reason?: string | null;
  createdAt: Date;
};

/**
 * True when an auto-issued excuse red card has been explicitly reviewed by staff,
 * either via `DisciplinaryCard.reviewedById != null` or via a staff-rejected
 * `StudentAppeal` (protecting pre-#1426 historical rows).
 */
export function isStaffReviewedAutoExcuseCard(
  card: Pick<AutoExcuseCardSnapshot, "reviewedById" | "hasRejectedAppeal">,
): boolean {
  return (card.reviewedById ?? null) !== null || card.hasRejectedAppeal === true;
}

const EXCUSE_AUTO_RED_CARD_REASON_RE =
  /^Reached (\d+) excused absences \(auto-issued red card per (\d+) excused absences\)\.$/;

/**
 * Format the canonical auto-issued excuse red-card reason encoding the exact
 * excused-absence milestone count and configured threshold.
 */
export function formatExcuseAutoRedCardReason(
  excusedCount: number,
  threshold: number,
): string {
  return `Reached ${Math.max(1, Math.floor(excusedCount))} excused absences (auto-issued red card per ${Math.max(1, Math.floor(threshold))} excused absences).`;
}

/**
 * Parse the milestone count and threshold from a canonical auto-issued excuse
 * red-card `reason`. Returns `null` for legacy or non-canonical reason strings.
 */
export function parseExcuseAutoRedCardReason(
  reason: string | null | undefined,
): { excusedCount: number; threshold: number } | null {
  if (!reason) return null;
  const match = EXCUSE_AUTO_RED_CARD_REASON_RE.exec(reason.trim());
  if (!match) return null;
  const excusedCount = Number(match[1]);
  const threshold = Number(match[2]);
  if (
    !Number.isSafeInteger(excusedCount) ||
    excusedCount <= 0 ||
    !Number.isSafeInteger(threshold) ||
    threshold <= 0
  ) {
    return null;
  }
  return { excusedCount, threshold };
}

/**
 * True when an auto-excuse card with parsed milestone `parsedCount` consumes one of the
 * `floor(count / threshold)` milestone slots at excused-absence count `count`.
 *
 * Cards whose recorded milestone is a strictly future multiple of `threshold`
 * (`parsedCount > count && parsedCount % threshold === 0`) already reserve that exact
 * future milestone, so they do not consume lower milestone slots. Off-grid cards
 * (after a threshold change) and legacy unparseable cards (`parsedCount === null`)
 * cannot match a future multiple and therefore consume a slot at `count`.
 */
function consumesExcuseCardSlot(
  parsedCount: number | null,
  count: number,
  threshold: number,
): boolean {
  return (
    parsedCount === null ||
    parsedCount <= count ||
    parsedCount % threshold !== 0
  );
}

export interface ExcuseAutoRedCardPlan {
  /** Total effective excused absences once this excuse takes effect. */
  nextExcusedCount: number;
  /** True iff this newly effective excuse crosses an uncovered multiple of `threshold` and should award 1 RED card. */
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
 * Milestone-aware invariants:
 * - Only crossing a multiple of `threshold` (`floor(next / threshold) > floor(prev / threshold)`)
 *   can award a card, so legacy pre-feature excused absences never trigger surprise retroactive
 *   multi-card bursts, and editing an already-effective excuse never double-awards.
 * - Re-submitting a previously cancelled excuse whose `excuseId` holds a card from an earlier
 *   milestone (e.g. count 3) STILL awards when crossing a new milestone (e.g. count 6) (#1373).
 * - Active (VALID/PENDING) and staff-overturned (`INVALID` with `reviewedById != null`) cards
 *   block re-awarding their own milestone, and total active auto-excuse cards never exceed
 *   `floor(next / threshold)` (#1388, #1392). System-invalidated cards (`INVALID` with
 *   `reviewedById == null`) are ignored so re-crossing a revoked milestone awards cleanly.
 */
export function planExcuseAutoRedCard(params: {
  previousExcusedCount: number;
  threshold: number;
  disciplineEnabled: boolean;
  alreadyEffective?: boolean;
  /**
   * Existing AUTO RED excuse cards for this tutee (across consolidated source IDs).
   * System-invalidated cards (`reviewStatus === "INVALID"` with `reviewedById == null`)
   * are ignored defensively even if included.
   */
  existingAutoExcuseCards?: readonly AutoExcuseCardSnapshot[];
  /**
   * @deprecated Legacy single-excuse idempotency flag honored only when
   * `existingAutoExcuseCards` is omitted.
   */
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

  const hasCardHistory = params.existingAutoExcuseCards !== undefined;
  const relevantCards = (params.existingAutoExcuseCards ?? []).filter(
    (card) =>
      (card.reviewStatus ?? "VALID") !== "INVALID" ||
      (card.reviewedById ?? null) !== null,
  );
  const parsedRelevant = relevantCards.map((card) => ({
    isActive: (card.reviewStatus ?? "VALID") !== "INVALID",
    parsedCount: parseExcuseAutoRedCardReason(card.reason)?.excusedCount ?? null,
  }));
  const coveredMilestones = new Set<number>();
  let hasUnparseableCard = false;
  for (const entry of parsedRelevant) {
    if (entry.parsedCount !== null) {
      coveredMilestones.add(entry.parsedCount);
    } else {
      hasUnparseableCard = true;
    }
  }

  const isMilestoneBlocked = (milestoneCount: number): boolean => {
    const maxCardsAtMilestone = Math.floor(milestoneCount / threshold);
    let activeSlotsAtMilestone = 0;
    let relevantSlotsAtMilestone = 0;
    for (const entry of parsedRelevant) {
      if (consumesExcuseCardSlot(entry.parsedCount, milestoneCount, threshold)) {
        relevantSlotsAtMilestone += 1;
        if (entry.isActive) {
          activeSlotsAtMilestone += 1;
        }
      }
    }
    if (activeSlotsAtMilestone >= maxCardsAtMilestone) {
      return true;
    }
    if (coveredMilestones.has(milestoneCount)) {
      return true;
    }
    if (hasUnparseableCard && relevantSlotsAtMilestone >= maxCardsAtMilestone) {
      return true;
    }
    if (
      !hasCardHistory &&
      params.alreadyAwardedForExcuse &&
      milestoneCount === next
    ) {
      return true;
    }
    return false;
  };

  let nextAwardMilestone = (Math.floor(prev / threshold) + 1) * threshold;
  while (isMilestoneBlocked(nextAwardMilestone)) {
    nextAwardMilestone += threshold;
  }
  const excusesUntilNextRedCard = nextAwardMilestone - prev;

  const crossedMilestone =
    !params.alreadyEffective &&
    Math.floor(next / threshold) > Math.floor(prev / threshold);

  return {
    nextExcusedCount: next,
    shouldAwardRedCard: crossedMilestone && !isMilestoneBlocked(next),
    excusesUntilNextRedCard,
  };
}

/**
 * Pure planner for system-invalidating auto-issued excuse red cards when an effective
 * excuse is cancelled before the session or overridden by `PRESENT` / `TUTOR_ABSENT`.
 *
 * Invariants:
 * - #1392 / #1426: Staff-reviewed cards (`reviewedById != null` or `hasRejectedAppeal === true`)
 *   and non-`VALID` cards are NEVER returned for system invalidation.
 * - #1388: Any revocable card whose recorded milestone count exceeds `remainingExcusedCount`
 *   (`awardedAtCount > remaining`) is invalidated even on out-of-order cancellations with
 *   legacy absences or earlier staff-overturned milestones.
 * - Cards for lower milestones (`awardedAtCount <= remaining`) are preserved when a higher
 *   milestone was staff-overturned or staff-upheld, preventing both wrongful revocation of
 *   earned cards and cancel/resubmit bypass exploits.
 * - Prevents bypass exploits where a tutee submits excuse #3 (card) + excuse #4, then cancels
 *   excuse #3 while keeping 3 remaining excuses (`3 <= 3` and cap satisfied -> card stays valid).
 * - Prevents stuck cards when an admin later disables auto-cards (`threshold <= 0`).
 */
export function selectAutoExcuseCardsToInvalidateOnRevocation(params: {
  remainingExcusedCount: number;
  threshold: number;
  validAutoExcuseCards: readonly AutoExcuseCardSnapshot[];
  /**
   * Staff-reviewed `VALID` auto-excuse cards (excluded from revocation by #1392/#1426,
   * including historical `reviewedById == null` cards with a `REJECTED` `StudentAppeal`)
   * whose slots at or below `remainingExcusedCount` (or with unparseable reasons) still
   * count against the `floor(remaining / threshold)` cap.
   */
  staffReviewedValidCards?: readonly Pick<AutoExcuseCardSnapshot, "reason">[];
  /**
   * Optional count fallback when callers only have the number of staff-reviewed `VALID`
   * auto-excuse cards (used only when `staffReviewedValidCards` is omitted).
   */
  staffReviewedValidCount?: number;
  revokedExcuseId?: string | null;
}): string[] {
  if (params.validAutoExcuseCards.length === 0) return [];

  const revocableCards = params.validAutoExcuseCards.filter(
    (card) =>
      (card.reviewStatus ?? "VALID") === "VALID" &&
      !isStaffReviewedAutoExcuseCard(card),
  );
  if (revocableCards.length === 0) return [];

  const threshold = Math.floor(params.threshold);
  const remaining = Math.max(0, Math.floor(params.remainingExcusedCount));

  // If auto red cards were disabled later (threshold <= 0), still revoke any unreviewed
  // VALID card directly linked to this cancelled/attended excuse so it isn't permanently stuck.
  if (threshold <= 0) {
    if (!params.revokedExcuseId) return [];
    return revocableCards
      .filter((card) => card.excuseId === params.revokedExcuseId)
      .map((card) => card.id);
  }

  const parsedCountById = new Map<string, number | null>();
  for (const card of revocableCards) {
    parsedCountById.set(
      card.id,
      parseExcuseAutoRedCardReason(card.reason)?.excusedCount ?? null,
    );
  }

  const toInvalidate = new Set<string>();

  // 1. Invalidate any unreviewed VALID card whose milestone count is no longer met.
  //    Fixes #1388 (out-of-order cancel with legacy/overturned baseline) without touching
  //    lower-milestone cards when a higher milestone was staff-overturned or upheld.
  for (const card of revocableCards) {
    const awardedAtCount = parsedCountById.get(card.id) ?? null;
    if (awardedAtCount !== null && awardedAtCount > remaining) {
      toInvalidate.add(card.id);
    }
  }

  // Count staff-reviewed VALID cards that consume a slot at `remaining` (matching
  // `planExcuseAutoRedCard`'s `consumesExcuseCardSlot` rule): cards at/below `remaining`,
  // off-grid cards after a threshold change (`excusedCount % threshold !== 0`), and legacy
  // unparseable cards. Future-milestone on-grid upheld cards (`> remaining && % threshold === 0`)
  // do not consume lower slots, preventing a cancel/resubmit bypass from stripping a lower card.
  const embeddedStaffReviewed = params.validAutoExcuseCards.filter(
    (card) =>
      (card.reviewStatus ?? "VALID") === "VALID" &&
      isStaffReviewedAutoExcuseCard(card),
  );
  let staffSlotsAtRemaining = 0;
  if (params.staffReviewedValidCards !== undefined) {
    for (const card of params.staffReviewedValidCards) {
      const parsedCount =
        parseExcuseAutoRedCardReason(card.reason)?.excusedCount ?? null;
      if (consumesExcuseCardSlot(parsedCount, remaining, threshold)) {
        staffSlotsAtRemaining += 1;
      }
    }
  } else if (embeddedStaffReviewed.length > 0) {
    for (const card of embeddedStaffReviewed) {
      const parsedCount =
        parseExcuseAutoRedCardReason(card.reason)?.excusedCount ?? null;
      if (consumesExcuseCardSlot(parsedCount, remaining, threshold)) {
        staffSlotsAtRemaining += 1;
      }
    }
  } else if (params.staffReviewedValidCount && params.staffReviewedValidCount > 0) {
    staffSlotsAtRemaining = Math.floor(params.staffReviewedValidCount);
  }

  const remainingRevocable = revocableCards.filter(
    (card) => !toInvalidate.has(card.id),
  );
  const maxAllowedRevocable = Math.max(
    0,
    Math.floor(remaining / threshold) - staffSlotsAtRemaining,
  );
  const excessOverCap = Math.max(
    0,
    remainingRevocable.length - maxAllowedRevocable,
  );

  // 2. Cap remaining unreviewed VALID cards at `maxAllowedRevocable` (e.g. after threshold
  //    increases or for legacy cards without a parseable milestone reason).
  if (excessOverCap > 0) {
    const prioritized = [...remainingRevocable].sort((a, b) => {
      const aDirect =
        params.revokedExcuseId && a.excuseId === params.revokedExcuseId ? 1 : 0;
      const bDirect =
        params.revokedExcuseId && b.excuseId === params.revokedExcuseId ? 1 : 0;
      if (bDirect !== aDirect) return bDirect - aDirect;
      const aCount = parsedCountById.get(a.id) ?? -1;
      const bCount = parsedCountById.get(b.id) ?? -1;
      if (bCount !== aCount) return bCount - aCount;
      return (
        b.createdAt.getTime() - a.createdAt.getTime() ||
        b.id.localeCompare(a.id)
      );
    });
    for (let i = 0; i < excessOverCap && i < prioritized.length; i++) {
      toInvalidate.add(prioritized[i]!.id);
    }
  } else if (toInvalidate.size === 0 && params.revokedExcuseId) {
    // 3. Legacy fallback for cards with no parseable milestone reason: when stepping
    //    backwards across a milestone, revoke a directly linked unparseable card.
    const uncrossedMilestone =
      Math.floor(remaining / threshold) <
      Math.floor((remaining + 1) / threshold);
    if (uncrossedMilestone) {
      for (const card of remainingRevocable) {
        if (
          parsedCountById.get(card.id) === null &&
          card.excuseId === params.revokedExcuseId
        ) {
          toInvalidate.add(card.id);
        }
      }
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
 * `continuationMembers`, while excluding any member explicitly released on that
 * pairing (`releasedAt != null`, or `releasedAt < asOf` when `asOf` is supplied
 * to match `assignmentRoster`'s cohort-start boundary). Returns deduplicated
 * subject names in assignment order and never falls back to sibling students'
 * subjects in a shared group cohort.
 */
export function filterPlanSubjectsForTutees(
  assignments: readonly PlanAssignmentSubjectSource[],
  tuteeIds: ReadonlySet<string> | readonly string[],
  continuationMembers: readonly PlanContinuationMemberSource[] = [],
  asOf?: Date,
): string[] {
  const targetIds = tuteeIds instanceof Set ? tuteeIds : new Set(tuteeIds);
  if (targetIds.size === 0 || assignments.length === 0) return [];

  const isReleased = (member: PlanContinuationMemberSource) =>
    member.releasedAt != null &&
    (asOf === undefined || member.releasedAt.getTime() < asOf.getTime());

  const subjects: string[] = [];
  const seenSubjects = new Set<string>();

  for (const assignment of assignments) {
    const releasedForPairing = new Set<string>();
    const activeContinuedForPairing: string[] = [];
    for (const member of continuationMembers) {
      if (member.pairingId !== assignment.pairingId) continue;
      if (isReleased(member)) {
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
