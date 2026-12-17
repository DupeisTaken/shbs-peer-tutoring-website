/**
 * Pure domain rules for single-subject drops, cooldown reopening, and priority reset.
 * Shared across server workflows, queue grouping, UI eligibility, and property tests.
 */

export const SUBJECT_DROP_COOLDOWN_DAYS = 14;
export const SUBJECT_DROP_COOLDOWN_MS =
  SUBJECT_DROP_COOLDOWN_DAYS * 24 * 60 * 60 * 1000;

export type SubjectDropReviewLike = {
  kind: string;
  state: string;
  subjectId?: string | null;
  reopenEligibleAt?: Date | string | null;
  reopenedAt?: Date | string | null;
};

/** Compute the earliest timestamp a dropped subject may be reopened by the tutee. */
export function computeSubjectDropReopenEligibleAt(
  approvedAt: Date,
  cooldownDays: number = SUBJECT_DROP_COOLDOWN_DAYS,
): Date {
  return new Date(approvedAt.getTime() + cooldownDays * 24 * 60 * 60 * 1000);
}

/** True while an approved single-subject drop is actively locking that subject choice. */
export function isActiveSubjectDrop(review: SubjectDropReviewLike): boolean {
  return (
    review.kind === "SUBJECT_DROP" &&
    review.state === "APPROVED" &&
    Boolean(review.subjectId) &&
    !review.reopenedAt
  );
}

/** True once an active single-subject drop has passed its cooldown and can be reopened. */
export function canReopenSubjectDrop(
  review: SubjectDropReviewLike,
  now: Date = new Date(),
): boolean {
  if (!isActiveSubjectDrop(review) || !review.reopenEligibleAt) return false;
  const eligible = new Date(review.reopenEligibleAt);
  return Number.isFinite(eligible.getTime()) && eligible.getTime() <= now.getTime();
}

/** True while an active single-subject drop is still inside its cooldown lock window
 * (tutee cannot reopen or edit/replace that subject slot yet). */
export function isSubjectDropLockedByCooldown(
  review: SubjectDropReviewLike,
  now: Date = new Date(),
): boolean {
  if (!isActiveSubjectDrop(review)) return false;
  return !canReopenSubjectDrop(review, now);
}

/** Distinct subject IDs currently locked by approved, unreopened single-subject drops. */
export function activeDroppedSubjectIds(
  reviews: readonly SubjectDropReviewLike[],
): string[] {
  return [
    ...new Set(
      reviews
        .filter(isActiveSubjectDrop)
        .map((review) => review.subjectId!)
        .filter(Boolean),
    ),
  ];
}

/** Distinct subject IDs still inside the cooldown lock window against self-service signup edits. */
export function cooldownLockedDroppedSubjectIds(
  reviews: readonly SubjectDropReviewLike[],
  now: Date = new Date(),
): string[] {
  return [
    ...new Set(
      reviews
        .filter((review) => isSubjectDropLockedByCooldown(review, now))
        .map((review) => review.subjectId!)
        .filter(Boolean),
    ),
  ];
}

/** Effective queue priority timestamp: reopening a dropped subject resets priority to `priorityAt`
 * while preserving the original immutable `submittedAt` intake timestamp. */
export function effectiveSignupPriorityAt(row: {
  submittedAt: Date | string;
  priorityAt?: Date | string | null;
}): Date {
  return new Date(row.priorityAt ?? row.submittedAt);
}

/** Count how many distinct requested choices are not currently locked as dropped. */
export function remainingActiveSubjectCount(
  choiceIds: readonly (string | null | undefined)[],
  droppedSubjectIds: readonly string[],
): number {
  const dropped = new Set(droppedSubjectIds);
  const distinct = new Set(
    choiceIds.filter((id): id is string => typeof id === "string" && id.length > 0),
  );
  let remaining = 0;
  for (const id of distinct) {
    if (!dropped.has(id)) remaining += 1;
  }
  return remaining;
}

/**
 * Single-subject drop is only permitted when dropping `targetSubjectId` leaves at least one
 * other non-dropped subject on the request. Otherwise the student must use whole-period withdrawal.
 */
export function canRequestSubjectDrop(
  choiceIds: readonly (string | null | undefined)[],
  targetSubjectId: string,
  droppedSubjectIds: readonly string[],
): boolean {
  if (!targetSubjectId) return false;
  const distinct = new Set(
    choiceIds.filter((id): id is string => typeof id === "string" && id.length > 0),
  );
  if (!distinct.has(targetSubjectId)) return false;
  const dropped = new Set(droppedSubjectIds);
  if (dropped.has(targetSubjectId)) return false;
  dropped.add(targetSubjectId);
  return remainingActiveSubjectCount([...distinct], [...dropped]) >= 1;
}

/**
 * True when a student signup request can no longer be freely recalled and must go
 * through whole-period withdrawal (creating a quarter block on approval) instead:
 * any current assignment, any prior assignment (`firstAssignedAt`), or any approved
 * single-subject drop prevents bypassing the 14-day cooldown via Recall.
 */
export function requiresQuarterWithdrawal(row: {
  pairings?: readonly unknown[];
  hasActiveAssignments?: boolean;
  firstAssignedAt?: Date | string | null;
  droppedSubjects?: readonly unknown[];
  reviews?: readonly { kind: string; state: string }[];
}): boolean {
  if (row.hasActiveAssignments || (row.pairings && row.pairings.length > 0))
    return true;
  if (row.firstAssignedAt != null) return true;
  if (row.droppedSubjects && row.droppedSubjects.length > 0) return true;
  if (
    row.reviews?.some(
      (review) => review.kind === "SUBJECT_DROP" && review.state === "APPROVED",
    )
  )
    return true;
  return false;
}
