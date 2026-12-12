import { TRPCError } from "@trpc/server";
import { z } from "zod";
import {
  inTransaction,
  lockEntity,
  type DomainDb,
  type TransactionDb,
} from "~/server/transactions";
import { lockUsernameNamespace } from "~/server/auth/username-namespace";
import { lockSessionPlanning } from "~/server/session-planning";
import { assertFeatureEnabled } from "~/server/program/features";
import { expectedUpdatedAt, staleConflict } from "~/server/concurrency";
import { syncPunishmentRemoval } from "~/server/discipline/removal";
import { executionParticipantId } from "~/server/participant-execution";
import { lockCorrectionAssignments } from "~/server/recovery/adapters/correction-state";
import { participantOwnerIds } from "~/server/recovery/adapters/participant";
import {
  lockLegacySignupReview,
  lockStudentRequestReview,
} from "~/server/request-review";
import { recordAudit } from "~/server/audit/record";
import { auditActorScope } from "~/server/db-scope";

export type PlannedUserRowLock = {
  userId: string;
  mode: "UPDATE" | "SHARE";
};

export type ParticipantUserLockPlan = {
  tuteeIds: string[];
  profileLockUserIds: string[];
  userRowLocks: PlannedUserRowLock[];
};

/**
 * Pure canonical lock planner for participant corrections that may invoke
 * `syncPunishmentRemoval(..., { prelockedProfiles: true })`.
 * Deduplicates and sorts tutee IDs, profile advisory-lock user IDs, and User
 * row locks (`FOR UPDATE` dominates `FOR SHARE` when the actor also owns a target).
 */
export function planParticipantUserLocks(params: {
  actorId: string;
  rawTuteeIds: readonly string[];
  executionTuteeIds?: readonly string[];
  ownerIds: readonly string[];
}): ParticipantUserLockPlan {
  const tuteeIds = [
    ...new Set([
      ...params.rawTuteeIds,
      ...(params.executionTuteeIds ?? []),
    ]),
  ].sort();
  const profileLockUserIds = [...new Set(params.ownerIds)].sort();
  const ownerSet = new Set(profileLockUserIds);
  const userRowLocks: PlannedUserRowLock[] = [
    ...new Set([params.actorId, ...profileLockUserIds]),
  ]
    .sort()
    .map((userId) => ({
      userId,
      mode: ownerSet.has(userId) ? "UPDATE" : "SHARE",
    }));
  return { tuteeIds, profileLockUserIds, userRowLocks };
}

/**
 * Resolve the canonical lock plan (raw + consolidated execution tutees, their owner
 * accounts, and sorted User row modes) without acquiring any locks. Shared with
 * recovery checkpoint pre-locking so CARD/ATTENDANCE restores lock the same set
 * before catalogue/planning locks.
 */
export async function resolveTuteeLockPlan(
  tx: TransactionDb,
  actorId: string,
  rawTuteeIds: readonly string[],
): Promise<ParticipantUserLockPlan> {
  const uniqueRaw = [...new Set(rawTuteeIds)].sort();
  const executionTuteeIds: string[] = [];
  if (
    uniqueRaw.length > 0 &&
    typeof tx.participantConsolidation?.findUnique === "function"
  ) {
    for (const rawId of uniqueRaw) {
      executionTuteeIds.push(
        await executionParticipantId(tx, "TUTEE", rawId),
      );
    }
  }
  const allTuteeIds = [...new Set([...uniqueRaw, ...executionTuteeIds])].sort();
  const ownerIds: string[] = [];
  if (
    allTuteeIds.length > 0 &&
    typeof tx.term?.findFirst === "function" &&
    typeof tx.studentProfileOwnership?.findUnique === "function"
  ) {
    for (const tuteeId of allTuteeIds) {
      ownerIds.push(...(await participantOwnerIds(tx, "TUTEE", tuteeId)));
    }
  }
  return planParticipantUserLocks({
    actorId,
    rawTuteeIds: uniqueRaw,
    executionTuteeIds,
    ownerIds,
  });
}

/**
 * Resolve consolidated execution tutees and their owner accounts, then acquire
 * canonical `account-profile:*` advisory locks and sorted `User` row locks
 * (`FOR UPDATE` for target owners, `FOR SHARE` for a distinct actor).
 */
export async function resolveAndLockTuteeProfiles(
  tx: TransactionDb,
  actorId: string,
  rawTuteeIds: readonly string[],
): Promise<ParticipantUserLockPlan> {
  const plan = await resolveTuteeLockPlan(tx, actorId, rawTuteeIds);
  for (const ownerId of plan.profileLockUserIds) {
    await lockEntity(tx, `account-profile:${ownerId}`);
  }
  for (const row of plan.userRowLocks) {
    if (row.mode === "UPDATE") {
      await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${row.userId} FOR UPDATE`;
    } else {
      await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${row.userId} FOR SHARE`;
    }
  }
  return plan;
}

async function lockTuteeRequestAndEntity(
  tx: TransactionDb,
  tuteeIds: readonly string[],
) {
  for (const tuteeId of [...new Set(tuteeIds)].sort()) {
    if (typeof tx.studentSurvey?.findUnique === "function") {
      const survey = await tx.studentSurvey.findUnique({
        where: { tuteeId },
        select: { id: true, email: true },
      });
      if (survey) await lockStudentRequestReview(tx, survey);
      else await lockLegacySignupReview(tx, tuteeId);
    }
    await lockEntity(tx, `tutee:${tuteeId}`);
  }
}

export const cardReviewInput = z.object({
  id: z.string().min(1),
  reviewStatus: z.enum(["VALID", "INVALID"]),
  reviewNote: z.string().trim().max(500).optional(),
  expectedUpdatedAt,
});
const cardCorrectionInput = cardReviewInput.extend({
  reviewStatus: z.enum(["PENDING", "VALID", "INVALID"]),
});

/** A recovery is a fresh review by the current actor. Original issuance and
 * earlier review evidence remain immutable; standing uses all current cards. */
export async function reviewCard(
  db: DomainDb,
  raw: z.input<typeof cardReviewInput>,
  actor: { id: string; name?: string | null },
) {
  return correctCardReview(db, cardReviewInput.parse(raw), actor);
}

/** Restoring a pending checkpoint reopens review through a new attributed action,
 * without copying the original reviewer or review timestamp. */
export async function correctCardReview(
  db: DomainDb,
  raw: z.input<typeof cardCorrectionInput>,
  actor: { id: string; name?: string | null },
) {
  const input = cardCorrectionInput.parse(raw);
  return inTransaction(db, async (tx) => {
    await lockEntity(tx, "program:period");
    await lockUsernameNamespace(tx);
    // Preflight-read the card's tutee without exposing NOT_FOUND before actor auth.
    const preflightCard =
      typeof tx.disciplinaryCard?.findUnique === "function"
        ? await tx.disciplinaryCard.findUnique({
            where: { id: input.id },
            select: { tuteeId: true },
          })
        : null;
    const prelocked = await resolveAndLockTuteeProfiles(
      tx,
      actor.id,
      preflightCard ? [preflightCard.tuteeId] : [],
    );
    const liveActor = await tx.user.findUnique({
      where: { id: actor.id },
      select: {
        id: true,
        name: true,
        username: true,
        role: true,
        suspendedAt: true,
        mergedIntoId: true,
        recoveryVoidedAt: true,
      },
    });
    if (
      !liveActor ||
      !["ADMIN", "HEAD"].includes(liveActor.role) ||
      liveActor.suspendedAt ||
      liveActor.mergedIntoId ||
      liveActor.recoveryVoidedAt
    ) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "Administrator access required.",
      });
    }
    // Acquire correction-assignment and sorted student-survey/tutee:* locks before the
    // outer CARD checkpoint (single and consolidated tutees alike) so adapter.lock and
    // the callback only re-enter locks already held in canonical order.
    if (prelocked.tuteeIds.length > 0) {
      await lockCorrectionAssignments(tx);
      await lockTuteeRequestAndEntity(tx, prelocked.tuteeIds);
    }
    const { withAutomaticRecoveryCheckpoint } =
      await import("~/server/recovery/checkpoint");
    return withAutomaticRecoveryCheckpoint(
      tx,
      { adapter: "CARD", sourceId: input.id },
      actor,
      async () => {
        await assertFeatureEnabled(tx, "DISCIPLINE");
        const prev = await tx.disciplinaryCard.findUniqueOrThrow({
          where: { id: input.id },
          select: {
            reviewStatus: true,
            reviewNote: true,
            reviewedAt: true,
            reviewedById: true,
            tuteeId: true,
            tutee: { select: { englishName: true } },
          },
        });
        // Standing and card review share the same participant fence as recovery.
        // Acquire planned-room-schedule -> session-planning (via lockSessionPlanning)
        // before tutee:* so syncPunishmentRemoval -> restorationPairings never inverts tutee -> planning.
        await lockSessionPlanning(tx);
        const lockTutees = new Set([prev.tuteeId, ...prelocked.tuteeIds]);
        if (
          !prelocked.tuteeIds.includes(prev.tuteeId) &&
          typeof tx.participantConsolidation?.findUnique === "function"
        ) {
          lockTutees.add(
            await executionParticipantId(tx, "TUTEE", prev.tuteeId),
          );
        }
        await lockTuteeRequestAndEntity(tx, [...lockTutees]);
        const res = await tx.disciplinaryCard.updateMany({
          where: { id: input.id, updatedAt: input.expectedUpdatedAt },
          data: {
            reviewStatus: input.reviewStatus,
            reviewNote:
              input.reviewNote === undefined
                ? prev.reviewNote
                : input.reviewNote.trim()
                  ? input.reviewNote.trim()
                  : null,
            reviewedById: actor.id,
            reviewedAt: new Date(),
          },
        });
        if (res.count === 0) staleConflict();
        // Validating a card can push the tutee over the removal threshold — auto-remove if so
        // (the helper sets them INACTIVE, detaches pairings, and notifies the tutor + admins).
        await syncPunishmentRemoval(tx, prev.tuteeId, {
          prelockedProfiles: true,
        });
        const after = await tx.disciplinaryCard.findUniqueOrThrow({
          where: { id: input.id },
          select: { updatedAt: true },
        });
        const scopedActor = auditActorScope.getStore();
        const actorName =
          liveActor.name !== undefined || liveActor.username !== undefined
            ? (liveActor.name ?? liveActor.username ?? null)
            : scopedActor?.id === actor.id
              ? (scopedActor.name ?? null)
              : (actor.name ?? null);
        await recordAudit(
          {
            userId: actor.id,
            userName: actorName,
            action: `Flagged ${prev.tutee.englishName}'s card ${input.reviewStatus.toLowerCase()}`,
            entity: "DisciplinaryCard",
            entityId: input.id,
            undo: {
              kind: "card.review",
              payload: {
                id: input.id,
                reviewStatus: prev.reviewStatus,
                reviewNote: prev.reviewNote,
                reviewedAt: prev.reviewedAt?.toISOString() ?? null,
                reviewedById: prev.reviewedById,
                expectedUpdatedAt: after.updatedAt.toISOString(),
              },
            },
          },
          tx,
        );
        return { ok: true };
      },
      { allowedRoles: ["ADMIN", "HEAD"], prelockedProfiles: true },
    );
  });
}
