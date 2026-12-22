/** Database-injected review state and fences; no notice dispatch or web startup. */
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { staleConflict } from "~/server/concurrency";
import { isSerializationFailure } from "~/server/auth/username-snapshot";
import { executionParticipantId } from "~/server/participant-execution";
import { lockEntity, type TransactionDb } from "~/server/transactions";

/** Reasons are required even when clearing a flag, so both directions remain explainable. */
export const requestInvalidityInput = z.object({
  id: z.string().min(1).max(128),
  invalid: z.boolean(),
  reason: z.string().trim().min(1).max(1000),
  expectedInvalidityVersion: z.number().int().nonnegative(),
});
export const emptyRequestInvalidity = {
  isInvalid: false,
  invalidReason: null,
  invalidatedAt: null,
  invalidatedById: null,
  invalidatedByName: null,
  invalidityVersion: 0,
};
export type Invalidity = {
  invalidReason: string | null;
  invalidatedAt: Date | null;
  invalidatedById: string | null;
  invalidatedByName: string | null;
  invalidityVersion: number;
};

/** Return review text only to authorized staff; a badge alone is safe for read-only lists. */
export function requestInvalidity(row: Invalidity, privateDetails = true) {
  return {
    isInvalid: !!row.invalidatedAt,
    invalidReason: privateDetails ? row.invalidReason : null,
    invalidatedAt: privateDetails ? row.invalidatedAt : null,
    invalidatedById: privateDetails ? row.invalidatedById : null,
    invalidatedByName: privateDetails ? row.invalidatedByName : null,
    invalidityVersion: privateDetails ? row.invalidityVersion : 0,
  };
}

export function assertRequestProcessable(row: { invalidatedAt: Date | null }) {
  if (row.invalidatedAt)
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message:
        "This request is flagged as invalid. Clear its flag before processing it.",
    });
}

/** Advisory locks order requests, but cannot refresh an existing Serializable snapshot.
 * Locking the source row afterwards makes PostgreSQL reject stale approval/processing
 * snapshots when a flag committed while the caller waited. Keep the lock through writes. */
async function lockCurrentReviewRow(work: () => Promise<unknown>) {
  try {
    await work();
  } catch (error) {
    if (isSerializationFailure(error)) staleConflict();
    throw error;
  }
}

export async function lockApplicationReview(tx: TransactionDb, id: string) {
  await lockEntity(tx, `interview:${id}`);
  await lockCurrentReviewRow(
    () =>
      tx.$queryRaw`SELECT id FROM "TutorApplication" WHERE id = ${id} FOR UPDATE`,
  );
}

export async function lockStudentRequestReview(
  tx: TransactionDb,
  row: { id: string; email: string },
) {
  await lockEntity(tx, `student-survey:${row.email}`);
  await lockCurrentReviewRow(
    () =>
      tx.$queryRaw`SELECT id FROM "StudentSurvey" WHERE id = ${row.id} FOR UPDATE`,
  );
}

export async function lockLegacySignupReview(tx: TransactionDb, id: string) {
  await lockEntity(tx, `tutee:${id}`);
  await lockCurrentReviewRow(
    () => tx.$queryRaw`SELECT id FROM "Tutee" WHERE id = ${id} FOR UPDATE`,
  );
}

/**
 * Resolve 1-hop active-term pairing co-tutees (plus consolidated execution targets
 * for both input tutees and discovered co-tutees) so callers can pre-lock every
 * `student-survey:*` and `tutee:*` lock before `syncPunishmentRemoval` or
 * `lockParticipantDomain` inspects shared active pairings.
 */
export async function resolveActivePairingCoTuteeIds(
  tx: TransactionDb,
  tuteeIds: readonly string[],
): Promise<string[]> {
  if (
    tuteeIds.length === 0 ||
    typeof tx.pairingTutee?.findMany !== "function"
  ) {
    return [];
  }
  const lookupIds = new Set<string>(tuteeIds.filter((id) => id.length > 0));
  if (lookupIds.size === 0) return [];
  if (typeof tx.participantConsolidation?.findUnique === "function") {
    for (const id of [...lookupIds]) {
      lookupIds.add(await executionParticipantId(tx, "TUTEE", id));
    }
  }
  const ownMemberships = await tx.pairingTutee.findMany({
    where: {
      tuteeId: { in: [...lookupIds] },
      pairing: { term: { active: true } },
    },
    select: { pairingId: true },
  });
  const pairingIds = [...new Set(ownMemberships.map((m) => m.pairingId))];
  if (pairingIds.length === 0) return [];
  const coMembers = await tx.pairingTutee.findMany({
    where: { pairingId: { in: pairingIds } },
    select: { tuteeId: true },
  });
  const ids = new Set(coMembers.map((m) => m.tuteeId));
  if (typeof tx.participantConsolidation?.findUnique === "function") {
    for (const member of coMembers) {
      ids.add(await executionParticipantId(tx, "TUTEE", member.tuteeId));
    }
  }
  return [...ids].sort();
}

export type StudentRequestLockSurvey = {
  tuteeId: string;
  id: string;
  email: string;
};

export type TwoPhaseTuteeLockPlan = {
  surveys: StudentRequestLockSurvey[];
  tuteeIds: string[];
};

/**
 * Pure canonical two-phase lock planner for multi-tutee assignment, status,
 * and discipline mutations:
 * - Phase 1: all survey-backed requests sorted strictly by `(email, id, tuteeId)`
 *   in UTF-16 code-unit order (matching `Array.prototype.sort`), deduplicated by survey `id`.
 * - Phase 2: all deduplicated non-empty `tuteeIds` sorted strictly in ascending code-unit order.
 */
export function planTwoPhaseTuteeLocks(
  tuteeIds: readonly string[],
  surveys: readonly StudentRequestLockSurvey[],
): TwoPhaseTuteeLockPlan {
  const sortedTuteeIds = [
    ...new Set(tuteeIds.filter((id) => id.length > 0)),
  ].sort();
  const tuteeSet = new Set(sortedTuteeIds);
  const sortedSurveys = surveys
    .filter((survey) => tuteeSet.has(survey.tuteeId))
    .sort((left, right) => {
      if (left.email !== right.email) return left.email < right.email ? -1 : 1;
      if (left.id !== right.id) return left.id < right.id ? -1 : 1;
      return left.tuteeId < right.tuteeId
        ? -1
        : left.tuteeId > right.tuteeId
          ? 1
          : 0;
    });
  const seenSurveyIds = new Set<string>();
  const uniqueSurveys: StudentRequestLockSurvey[] = [];
  for (const survey of sortedSurveys) {
    if (seenSurveyIds.has(survey.id)) continue;
    seenSurveyIds.add(survey.id);
    uniqueSurveys.push(survey);
  }
  return { surveys: uniqueSurveys, tuteeIds: sortedTuteeIds };
}

/**
 * Canonical two-phase tutee review and entity locking across a set of tutee IDs,
 * returning the full `TwoPhaseTuteeLockPlan`:
 * 1. Phase 1: lock all `student-survey:<email>` advisory locks + `StudentSurvey FOR UPDATE`
 *    in strictly ascending `(email, surveyId, tuteeId)` order.
 * 2. Phase 2a: lock all `tutee:<id>` advisory locks in strictly ascending `tuteeId` order.
 * 3. Phase 2b: lock all `Tutee FOR UPDATE` rows uniformly (mapping PG `40001` to
 *    `TRPCError CONFLICT`) in strictly ascending `tuteeId` order, so no `tutee:*`
 *    advisory lock is ever acquired after holding a `Tutee FOR UPDATE` row lock.
 */
export async function lockTuteeReviewsWithPlan(
  tx: TransactionDb,
  tuteeIds: readonly string[],
): Promise<TwoPhaseTuteeLockPlan> {
  const sortedTuteeIds = [
    ...new Set(tuteeIds.filter((id) => id.length > 0)),
  ].sort();
  if (sortedTuteeIds.length === 0) {
    return { surveys: [], tuteeIds: [] };
  }
  const rawSurveys: StudentRequestLockSurvey[] = [];
  if (typeof tx.studentSurvey?.findUnique === "function") {
    for (const tuteeId of sortedTuteeIds) {
      const survey = await tx.studentSurvey.findUnique({
        where: { tuteeId },
        select: { id: true, email: true },
      });
      if (survey) {
        rawSurveys.push({ tuteeId, id: survey.id, email: survey.email });
      }
    }
  } else if (typeof tx.studentSurvey?.findMany === "function") {
    const rows = await tx.studentSurvey.findMany({
      where: { tuteeId: { in: sortedTuteeIds } },
      select: { id: true, email: true, tuteeId: true },
    });
    for (const row of rows) {
      if (row.tuteeId) {
        rawSurveys.push({ id: row.id, email: row.email, tuteeId: row.tuteeId });
      }
    }
  }
  const plan = planTwoPhaseTuteeLocks(sortedTuteeIds, rawSurveys);
  for (const survey of plan.surveys) {
    await lockStudentRequestReview(tx, survey);
  }
  for (const tuteeId of plan.tuteeIds) {
    await lockEntity(tx, `tutee:${tuteeId}`);
  }
  for (const tuteeId of plan.tuteeIds) {
    await lockCurrentReviewRow(
      () => tx.$queryRaw`SELECT id FROM "Tutee" WHERE id = ${tuteeId} FOR UPDATE`,
    );
  }
  return plan;
}

/**
 * Canonical two-phase tutee review and entity locking across a set of tutee IDs.
 * Returns the deduplicated, ascending-sorted non-empty tutee IDs that were locked.
 */
export async function lockTuteeReviewsInOrder(
  tx: TransactionDb,
  tuteeIds: readonly string[],
): Promise<string[]> {
  return (await lockTuteeReviewsWithPlan(tx, tuteeIds)).tuteeIds;
}

/** Deletion is not a way around a flagged public request's retained review evidence. */
export async function assertTuteeInvalidityCleared(
  tx: TransactionDb,
  tuteeId: string,
) {
  const survey = await tx.studentSurvey.findUnique({
    where: { tuteeId },
    select: { id: true, email: true },
  });
  if (survey) {
    await lockStudentRequestReview(tx, survey);
    assertRequestProcessable(
      await tx.studentSurvey.findUniqueOrThrow({ where: { id: survey.id } }),
    );
  } else {
    await lockLegacySignupReview(tx, tuteeId);
    const review = await tx.tuteeRequestInvalidity.findUnique({
      where: { tuteeId },
    });
    if (review) assertRequestProcessable(review);
  }
}
