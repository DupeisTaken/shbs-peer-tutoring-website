import { createHash } from "node:crypto";
import { TRPCError } from "@trpc/server";
import type { TuteeHistoryInvitationAttemptStatus } from "../../generated/prisma";
import type { DomainDb, TransactionDb } from "./transactions";

export const historyTokenDigest = (value: string) =>
  createHash("sha256").update(value).digest("hex");

export async function requireHistoryManager(tx: DomainDb, actorId: string) {
  const actor = await tx.user.findUniqueOrThrow({ where: { id: actorId } });
  if (
    actor.mergedIntoId ||
    actor.suspendedAt ||
    actor.recoveryVoidedAt ||
    !["HEAD", "ADMIN"].includes(actor.role)
  )
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "HISTORY_MANAGER_REQUIRED",
    });
  return actor;
}

export type HistoryInvitationReceipt = {
  attemptId: string;
  status: "PUBLISHED" | "DELIVERY_FAILED" | "SUPERSEDED" | "UNCERTAIN";
  /** An admitted candidate's expiry must never imply that it is already usable. */
  expiresAt: Date | null;
};

export function historyInvitationReceipt(attempt: {
  id: string;
  status: TuteeHistoryInvitationAttemptStatus;
  expiresAt: Date;
}): HistoryInvitationReceipt {
  return {
    attemptId: attempt.id,
    status: attempt.status === "ADMITTED" ? "UNCERTAIN" : attempt.status,
    expiresAt: attempt.status === "PUBLISHED" ? attempt.expiresAt : null,
  };
}

/** Latest explicit staff intent wins, including when that newer delivery fails.
 * Cancelling/linking also fences a first invitation which has no predecessor yet. */
export async function supersedeHistoryInvitationAttempts(
  tx: TransactionDb,
  tuteeId: string,
) {
  return tx.tuteeHistoryInvitationAttempt.updateMany({
    where: { tuteeId, status: "ADMITTED" },
    data: { status: "SUPERSEDED", settledAt: new Date() },
  });
}
