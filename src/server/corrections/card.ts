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
import { lockCorrectionAssignments } from "./lock-state";
import {
  planParticipantUserLocks,
  resolveAndLockTuteeProfiles,
  resolveTuteeLockPlan,
  type ParticipantUserLockPlan,
  type PlannedUserRowLock,
} from "./tutee-lock-plan";
export {
  planParticipantUserLocks,
  resolveAndLockTuteeProfiles,
  resolveTuteeLockPlan,
  type ParticipantUserLockPlan,
  type PlannedUserRowLock,
};
import { withAutomaticRecoveryCheckpoint } from "~/server/recovery/checkpoint-context";
import {
  lockTuteeReviewsInOrder,
  resolveActivePairingCoTuteeIds,
} from "~/server/request-review";
import { recordAudit } from "~/server/audit/record";
import { auditActorScope } from "~/server/db-scope";

async function lockTuteeRequestAndEntity(
  tx: TransactionDb,
  tuteeIds: readonly string[],
): Promise<string[]> {
  const baseIds = new Set<string>(tuteeIds.filter((id) => id.length > 0));
  if (
    baseIds.size > 0 &&
    typeof tx.participantConsolidation?.findUnique === "function"
  ) {
    for (const tuteeId of [...baseIds]) {
      baseIds.add(await executionParticipantId(tx, "TUTEE", tuteeId));
    }
  }
  const coTuteeIds = await resolveActivePairingCoTuteeIds(tx, [...baseIds]);
  return lockTuteeReviewsInOrder(tx, [...baseIds, ...coTuteeIds]);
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
    // Acquire correction-assignment and canonical two-phase student-survey/tutee:*
    // locks (covering raw, consolidated execution, and active-pairing co-tutees) before
    // the outer CARD checkpoint so adapter.lock and the callback only re-enter held locks.
    let prelockedScopeTutees: string[] = [];
    if (prelocked.tuteeIds.length > 0) {
      await lockCorrectionAssignments(tx);
      prelockedScopeTutees = await lockTuteeRequestAndEntity(
        tx,
        prelocked.tuteeIds,
      );
    }
    return withAutomaticRecoveryCheckpoint(
      tx,
      { adapter: "CARD", sourceId: input.id },
      actor,
      async () => {
        await assertFeatureEnabled(tx, "DISCIPLINE");
        const foundPrev =
          typeof tx.disciplinaryCard.findUnique === "function"
            ? await tx.disciplinaryCard.findUnique({
                where: { id: input.id },
                select: {
                  reviewStatus: true,
                  reviewNote: true,
                  reviewedAt: true,
                  reviewedById: true,
                  tuteeId: true,
                  tutee: { select: { englishName: true } },
                },
              })
            : await tx.disciplinaryCard.findUniqueOrThrow({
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
        if (!foundPrev) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Card not found.",
          });
        }
        const prev =
          typeof (foundPrev as Partial<typeof foundPrev>).reviewStatus ===
          "string"
            ? foundPrev
            : await tx.disciplinaryCard.findUniqueOrThrow({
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
        if (!prelockedScopeTutees.includes(prev.tuteeId)) {
          await lockTuteeRequestAndEntity(tx, [
            prev.tuteeId,
            ...prelocked.tuteeIds,
          ]);
        } else {
          await lockTuteeReviewsInOrder(tx, prelockedScopeTutees);
        }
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
        const foundAfter =
          typeof tx.disciplinaryCard.findUnique === "function"
            ? await tx.disciplinaryCard.findUnique({
                where: { id: input.id },
                select: { updatedAt: true },
              })
            : await tx.disciplinaryCard.findUniqueOrThrow({
                where: { id: input.id },
                select: { updatedAt: true },
              });
        if (!foundAfter) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Card not found.",
          });
        }
        const after =
          (foundAfter as Partial<typeof foundAfter>).updatedAt instanceof Date
            ? foundAfter
            : await tx.disciplinaryCard.findUniqueOrThrow({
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
