/**
 * Tutee disciplinary standing (pure, unit-tested).
 *
 * Implemented discipline rules (also described in the sample policies):
 *   - Yellow and red cards are issued for violations; some are auto-issued from attendance.
 *   - 3 yellow cards = 1 red card.
 *   - 2 effective red cards trigger automatic removal of an active tutee from current pairings
 *     through server/discipline/removal.ts, without separate removal approval.
 *
 * Only cards the team has marked VALID count toward standing; PENDING cards (tutor requests
 * awaiting recheck) and INVALID cards do not. The "3 yellow -> 1 red" escalation is computed
 * here rather than materialized as rows, so a tutee's standing is always a pure function of
 * their card list and can't drift.
 */

export type CardColor = "YELLOW" | "RED";
export type CardReviewStatus = "PENDING" | "VALID" | "INVALID";

export interface CardLike {
  color: CardColor;
  reviewStatus: CardReviewStatus;
}

/** Yellow cards that escalate into one red. */
export const YELLOW_PER_RED = 3;
/** Effective red cards that meet the automatic removal threshold. */
export const REDS_FOR_REMOVAL = 2;

export interface DisciplineStanding {
  /** VALID cards only. */
  validYellow: number;
  validRed: number;
  /** Tutor-requested cards still awaiting team recheck. */
  pendingYellow: number;
  pendingRed: number;
  /** Reds counting escalation: validRed + floor(validYellow / 3). */
  effectiveReds: number;
  /** Leftover valid yellows that haven't yet formed a red. */
  yellowsTowardNextRed: number;
  /** True once effectiveReds reaches the removal threshold. */
  removalPending: boolean;
}

/** Pre-tallied valid/pending yellow and red counts (e.g. from a DB `GROUP BY`). */
export interface CardCounts {
  validYellow: number;
  validRed: number;
  pendingYellow: number;
  pendingRed: number;
}

/**
 * Compute standing from already-tallied counts. The escalation rules (3 yellow -> 1 red,
 * 2 reds -> removal) live here so both the card-list and grouped-count paths agree.
 */
export function standingFromCounts(counts: CardCounts): DisciplineStanding {
  const { validYellow, validRed, pendingYellow, pendingRed } = counts;
  const effectiveReds = validRed + Math.floor(validYellow / YELLOW_PER_RED);
  const yellowsTowardNextRed = validYellow % YELLOW_PER_RED;

  return {
    validYellow,
    validRed,
    pendingYellow,
    pendingRed,
    effectiveReds,
    yellowsTowardNextRed,
    removalPending: effectiveReds >= REDS_FOR_REMOVAL,
  };
}

/** Compute a tutee's disciplinary standing from their card list. */
export function disciplineStanding(cards: readonly CardLike[]): DisciplineStanding {
  const counts: CardCounts = { validYellow: 0, validRed: 0, pendingYellow: 0, pendingRed: 0 };

  for (const card of cards) {
    if (card.reviewStatus === "VALID") {
      if (card.color === "YELLOW") counts.validYellow++;
      else counts.validRed++;
    } else if (card.reviewStatus === "PENDING") {
      if (card.color === "YELLOW") counts.pendingYellow++;
      else counts.pendingRed++;
    }
    // INVALID cards are ignored.
  }

  return standingFromCounts(counts);
}

export type CardAppealDecisionPlan =
  | {
      allowed: false;
      code: "CONFLICT";
      message: string;
    }
  | {
      allowed: true;
      nextAppealState: "UPHELD" | "REJECTED";
      shouldInvalidateCard: boolean;
      /**
       * True when rejecting an appeal on a `VALID` card with `reviewedById == null`
       * (e.g. an auto-issued excuse red card), so the card receives staff-review
       * provenance without clobbering prior review metadata (#1426).
       */
      shouldRecordStaffReview: boolean;
      cardAlreadyInvalid: boolean;
      auditAction: string;
      noticeKind: "upheld_invalidated" | "already_invalid" | "rejected_active";
    };

/**
 * Pure decision planner for `student.decideAppeal`.
 * - #1107: Guards against already-`INVALID` disciplinary cards so prior invalidation
 *   evidence is never overwritten and students never receive a false "card stays active" notice.
 * - #1426: When rejecting an appeal on a `VALID` card that has not yet been staff-reviewed
 *   (`reviewedById == null`), flags `shouldRecordStaffReview: true` so the Admin/Head decision
 *   is stamped onto the card without clobbering any existing reviewer metadata.
 */
export function planCardAppealDecision(
  cardReviewStatus: CardReviewStatus,
  overturn: boolean,
  cardReviewedById?: string | null,
): CardAppealDecisionPlan {
  if (cardReviewStatus === "INVALID") {
    if (!overturn) {
      return {
        allowed: false,
        code: "CONFLICT",
        message:
          "This disciplinary card has already been invalidated. Reload and uphold the pending appeal to close it without changing the card.",
      };
    }
    return {
      allowed: true,
      nextAppealState: "UPHELD",
      shouldInvalidateCard: false,
      shouldRecordStaffReview: false,
      cardAlreadyInvalid: true,
      auditAction: "Appeal upheld (card already invalidated)",
      noticeKind: "already_invalid",
    };
  }
  if (overturn) {
    return {
      allowed: true,
      nextAppealState: "UPHELD",
      shouldInvalidateCard: true,
      shouldRecordStaffReview: false,
      cardAlreadyInvalid: false,
      auditAction: "Appeal upheld",
      noticeKind: "upheld_invalidated",
    };
  }
  return {
    allowed: true,
    nextAppealState: "REJECTED",
    shouldInvalidateCard: false,
    shouldRecordStaffReview:
      cardReviewStatus === "VALID" && (cardReviewedById ?? null) === null,
    cardAlreadyInvalid: false,
    auditAction: "Appeal rejected",
    noticeKind: "rejected_active",
  };
}
