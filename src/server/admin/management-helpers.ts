import { TRPCError } from "@trpc/server";
import { z } from "zod";
import type { Prisma } from "../../../generated/prisma";
import { verifyPasswordConfirmationAsync } from "~/server/auth/password-confirmation";
import {
  releaseDisbandedPairingReservations,
  requeueStrandedActiveTermTutees,
  supersededPairingIds,
} from "~/server/participant-execution";
import { invalidateSessionPlansForPairings, lockSessionPlanning } from "~/server/session-planning";
import {
  inTransaction,
  lockEntity,
  type DomainDb,
  type TransactionDb,
} from "~/server/transactions";

/** Lock actor and target accounts in canonical two-phase sorted order:
 * sorted account-profile:* advisory locks for write targets only, then sorted
 * User row locks (FOR UPDATE for write targets, FOR SHARE for read-only actors).
 * Matches lockCheckpointActorAndProfiles / approval.decide / setUserRole so
 * checkpoint/replay callers holding User(actor) FOR SHARE never invert into
 * account-profile:actor, and self-edits never upgrade FOR SHARE -> FOR UPDATE. */
export async function lockManagementAccounts(
  tx: TransactionDb,
  actorId: string,
  targetUserIds: readonly string[],
) {
  const targetSet = new Set(targetUserIds);
  for (const id of [...targetSet].sort()) {
    await lockEntity(tx, `account-profile:${id}`);
  }
  const sortedIds = [...new Set([actorId, ...targetUserIds])].sort();
  for (const id of sortedIds) {
    if (targetSet.has(id)) {
      await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${id} FOR UPDATE`;
    } else {
      await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${id} FOR SHARE`;
    }
  }
}

type ManagementActorWithPasswordHash = Prisma.UserGetPayload<
  Record<string, never>
>;
type ManagementActor = Omit<ManagementActorWithPasswordHash, "passwordHash">;

/** Role writers acquire the namespace/leadership barriers first. Freeze the actor
 * afterwards so suspension, retirement or demotion cannot pass a waiting write.
 * Pass `{ prelocked: true }` when the caller already locked `User(userId)` via
 * `lockAccountProfilesWithActors` or `lockAccountAppealDecisionReview`. */
export async function activeManagementActor(
  tx: TransactionDb,
  userId: string,
  headOnly: boolean,
  options: { prelocked?: boolean; includePasswordHash: true },
): Promise<ManagementActorWithPasswordHash>;
export async function activeManagementActor(
  tx: TransactionDb,
  userId: string,
  headOnly?: boolean,
  options?: { prelocked?: boolean; includePasswordHash?: false },
): Promise<ManagementActor>;
export async function activeManagementActor(
  tx: TransactionDb,
  userId: string,
  headOnly = false,
  options?: { prelocked?: boolean; includePasswordHash?: boolean },
): Promise<ManagementActor | ManagementActorWithPasswordHash> {
  if (!options?.prelocked) {
    await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${userId} FOR SHARE`;
  }
  const actor = options?.includePasswordHash
    ? await tx.user.findUnique({
        where: { id: userId },
        omit: { passwordHash: false },
      })
    : await tx.user.findUnique({ where: { id: userId } });
  if (
    !actor ||
    actor.suspendedAt ||
    actor.mergedIntoId ||
    actor.recoveryVoidedAt ||
    !(headOnly ? ["HEAD"] : ["ADMIN", "HEAD"]).includes(actor.role)
  )
    throw new TRPCError({
      code: "FORBIDDEN",
      message: headOnly
        ? "Head access required."
        : "Administrator access required.",
    });
  return actor;
}

/** Recheck the password against the locked current account, after any barrier wait. */
export async function requireManagementPassword(
  actor: { id: string; passwordHash: string | null },
  password: string,
) {
  if (!actor.passwordHash)
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Set a password on your account before performing this action.",
    });
  if (
    !(await verifyPasswordConfirmationAsync(
      actor.id,
      password,
      actor.passwordHash,
    ))
  )
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "Password is incorrect.",
    });
}

export interface TutorActiveTermRequeueScope {
  pairingIds: string[];
  tuteeIds: string[];
}

/**
 * Acquire scheduling and participant locks for detaching an inactive tutor's
 * active-term tutees in canonical DAG order:
 * `planned-room-schedule` -> `session-planning` -> `tutor:<id>` -> sorted `tutee:*`.
 * Callers that also update `Tutor` (e.g. `setUserCanTutor`) must invoke this helper
 * before taking a `"Tutor"` row write lock so they never invert into `session-planning`.
 * Excludes superseded transferred pairings so historical transfer evidence is untouched.
 */
export async function lockTutorActiveTermRequeue(
  tx: TransactionDb,
  tutorId: string,
  options?: { prelockedTutor?: boolean },
): Promise<TutorActiveTermRequeueScope> {
  if (!options?.prelockedTutor) {
    // lockSessionPlanning acquires planned-room-schedule -> session-planning in canonical order.
    await lockSessionPlanning(tx);
    await lockEntity(tx, `tutor:${tutorId}`);
  }
  const term = await tx.term.findFirst({
    where: { active: true },
    select: { id: true },
  });
  if (!term) return { pairingIds: [], tuteeIds: [] };
  const superseded = await supersededPairingIds(tx);
  const pairings = await tx.pairing.findMany({
    where: {
      tutorId,
      termId: term.id,
      ...(superseded.length ? { id: { notIn: superseded } } : {}),
    },
    select: { id: true, tutees: { select: { tuteeId: true } } },
  });
  const tuteeIds = [
    ...new Set(pairings.flatMap((p) => p.tutees.map((t) => t.tuteeId))),
  ].sort();
  for (const tuteeId of tuteeIds) {
    await lockEntity(tx, `tutee:${tuteeId}`);
  }
  return {
    pairingIds: pairings.map((p) => p.id),
    tuteeIds,
  };
}

/** Execute active-term pairing detachment and stranded-tutee re-queueing for a pre-locked scope. */
export async function executeTutorActiveTermRequeue(
  tx: TransactionDb,
  scope: TutorActiveTermRequeueScope,
): Promise<number> {
  if (scope.pairingIds.length === 0) return 0;
  if (scope.tuteeIds.length > 0) {
    await tx.pairingTutee.deleteMany({
      where: {
        pairingId: { in: scope.pairingIds },
        tuteeId: { in: scope.tuteeIds },
      },
    });
  }
  await releaseDisbandedPairingReservations(tx, scope.pairingIds);
  await invalidateSessionPlansForPairings(tx, scope.pairingIds, new Date(), {
    prelockedUsers: true,
  });
  if (scope.tuteeIds.length === 0) return 0;
  // Only demote ACTIVE tutees with no remaining non-superseded active-term pairing
  // served by an eligible active tutor, and return the exact demoted count.
  return requeueStrandedActiveTermTutees(tx, scope.tuteeIds);
}

/**
 * Detach an inactive tutor's active-term tutees from their pairings and re-queue them (set PENDING)
 * for reassignment on /admin/requests. This is the single inverse used whenever a tutor stops
 * serving — opt-out approval, can-tutor off, or a direct status change — so tutees are never
 * stranded on a tutor who can no longer act. Returns how many were re-queued. No-op without an
 * active term.
 */
export async function requeueTutorActiveTermTutees(
  db: DomainDb,
  tutorId: string,
  options?: { prelockedTutor?: boolean },
): Promise<number> {
  return inTransaction(db, async (tx) => {
    const scope = await lockTutorActiveTermRequeue(tx, tutorId, options);
    return executeTutorActiveTermRequeue(tx, scope);
  });
}

export const monthInput = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/);
export const cuid = z.string().min(1);
export const boundedTrimmed = (max: number) =>
  z
    .string()
    .max(max + 64)
    .trim()
    .max(max);
export const optionalReason = z.string().trim().min(1).max(1000).optional();

export function prismaErrorCode(error: unknown): string | null {
  if (!error || typeof error !== "object") return null;
  const record = error as { code?: unknown; cause?: unknown };
  if (typeof record.code === "string") return record.code;
  return prismaErrorCode(record.cause);
}

/** Default policy language — always present, shown as the fallback when a translation is missing. */
export const DEFAULT_POLICY_LOCALE = "en";

/** Trim a string and collapse empty/whitespace-only values to null. */
export function blankToNull(value?: string | null): string | null {
  const trimmed = value?.trim();
  if (!trimmed) return null;
  return trimmed;
}

/**
 * Look up a time slot and return its day/start/end. Pairings are scheduled by slot, so the
 * slot is the source of truth for the schedule — fail loudly if it's missing or retired
 * (unless an edit is explicitly preserving the pairing's already-assigned retired slot).
 */
export async function resolveSlot(
  db: {
    timeSlot: {
      findUnique: (args: { where: { id: string } }) => Promise<{
        active: boolean;
        dayOfWeek: number;
        startMin: number;
        endMin: number;
      } | null>;
    };
  },
  timeSlotId: string,
  options?: { allowRetiredSlotId?: string | null },
) {
  const slot = await db.timeSlot.findUnique({ where: { id: timeSlotId } });
  if (!slot) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Pick a valid time slot.",
    });
  }
  if (!slot.active && options?.allowRetiredSlotId !== timeSlotId) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "That time slot is no longer active.",
    });
  }
  return slot;
}

export const MEETING_STATUS = [
  "PRESENT",
  "EXCUSED_ABSENT",
  "UNEXCUSED_ABSENT",
  "EXEMPT",
] as const;
export const ADJUSTMENT_TYPE = ["PUNISHMENT", "EXTRA"] as const;

export const TUTEE_STATUS = ["PENDING", "ACTIVE", "INACTIVE"] as const;
export const TUTOR_STATUS = [
  "ACTIVE",
  "PENDING",
  "GRADUATED",
  "TRANSFERRED",
  "OPTED_OUT",
  "ARCHIVED",
] as const;
export const TUTOR_APP_STATUS = [
  "PENDING",
  "INTERVIEW",
  "ACCEPTED",
  "REJECTED",
] as const;
