import { createHash, randomUUID } from "node:crypto";
import { TRPCError } from "@trpc/server";
import { confirmationDelayMs } from "~/lib/confirmation-timing";
import { ownedStudentIds } from "../student-ownership";
import type { DomainDb, TransactionDb } from "../transactions";
import { inTransaction, lockEntity } from "../transactions";

export function fail(message: string): never {
  throw new TRPCError({ code: "PRECONDITION_FAILED", message });
}

export const actionNames = [
  "RECALL",
  "ABORT",
  "SURVEY_ABORT",
  "SUBJECT_DROP",
  "SUBJECT_REOPEN",
  "SCHEDULE",
  "APPROVE",
  "DENY",
  "POLICY",
  "ASSIGN",
  "SIGNUP_EDIT",
  "SIGNUP_UNASSIGN",
  "SIGNUP_APPEAL",
] as const;
export type StudentAction = (typeof actionNames)[number];

// Old servers cannot consume this internal action as ordinary ABORT proof.
// The versioned ID preserves its exact-receipt contract after proof collection.
const surveyAbortProofAction = "SURVEY_ABORT_V1";

export function isReceiptBoundAbortTicket(ticket: string) {
  return /^survey-abort-v1:[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(
    ticket,
  );
}

export async function prepareStudentAction(
  db: DomainDb,
  userId: string,
  action: StudentAction,
  target: string,
) {
  const now = Date.now();
  // Bound ticket storage and make every popup opening start a fresh deliberate delay.
  await db.studentActionConfirmation.deleteMany({
    where: { userId, expiresAt: { lt: new Date(now) } },
  });
  const ticket = await db.studentActionConfirmation.create({
    data: {
      ...(action === "SURVEY_ABORT"
        ? { id: `survey-abort-v1:${randomUUID()}` }
        : {}),
      userId,
      action: action === "SURVEY_ABORT" ? surveyAbortProofAction : action,
      target,
      readyAt: new Date(now + confirmationDelayMs[action]),
      expiresAt: new Date(now + 30 * 60_000),
    },
    select: { id: true, readyAt: true, expiresAt: true },
  });
  return { ...ticket, serverNow: new Date() };
}

/** Cancelling a local review can remove only the caller's unused proof. A submitted
 * proof survives dialog handoff and is consumed atomically by the actual operation. */
export function cancelStudentAction(db: DomainDb, userId: string, id: string) {
  return db.studentActionConfirmation.deleteMany({
    where: { id, userId, usedAt: null },
  });
}

export async function consumeStudentAction(
  tx: TransactionDb,
  id: string,
  userId: string,
  action: StudentAction,
  target: string,
) {
  if (action === "SURVEY_ABORT" && !isReceiptBoundAbortTicket(id))
    fail(
      "Read the confirmation and wait for its timer before confirming. Reopen it if it expired.",
    );
  const now = new Date();
  const claimed = await tx.studentActionConfirmation.updateMany({
    where: {
      id,
      userId,
      action: action === "SURVEY_ABORT" ? surveyAbortProofAction : action,
      target,
      readyAt: { lte: now },
      expiresAt: { gt: now },
      usedAt: null,
    },
    data: { usedAt: now },
  });
  if (!claimed.count)
    fail(
      "Read the confirmation and wait for its timer before confirming. Reopen it if it expired.",
    );
}

export function studentAbortReasonHash(reason: string) {
  return createHash("sha256").update(reason.trim()).digest("hex");
}

/** Domain-separated identity binds the receipt to this actor, source, ticket and
 * exact normalized intent. Old cuid reviews never masquerade as new receipts. */
export function studentAbortReviewId(
  userId: string,
  id: string,
  reasonHash: string,
  ticket: string,
) {
  return `student-abort:${createHash("sha256")
    .update(JSON.stringify([userId, id, ticket, reasonHash]))
    .digest("hex")}`;
}

export async function readStudentAbortReceipt(
  tx: TransactionDb,
  userId: string,
  id: string,
  reasonHash: string,
  ticket: string,
) {
  const user = await tx.user.findUnique({ where: { id: userId } });
  const row = await tx.studentSurvey.findUnique({ where: { id } });
  if (
    !user ||
    user.suspendedAt ||
    user.mergedIntoId ||
    user.recoveryVoidedAt ||
    user.role === "VIEWER" ||
    !row?.tuteeId ||
    !row.confirmedAt ||
    !(await ownedStudentIds(tx, userId)).includes(row.tuteeId)
  )
    throw new TRPCError({ code: "FORBIDDEN" });
  const review = await tx.studentRequestReview.findUnique({
    where: { id: studentAbortReviewId(userId, id, reasonHash, ticket) },
  });
  if (
    review?.surveyId === id &&
    review.kind === "STUDENT_ABORT" &&
    review.requestedByUserId === userId &&
    studentAbortReasonHash(review.reason) === reasonHash
  )
    return { status: "ACCEPTED" as const, reviewId: review.id };
  const proof = await tx.studentActionConfirmation.findUnique({
    where: { id: ticket },
  });
  const versioned = isReceiptBoundAbortTicket(ticket);
  const boundUnused =
    proof?.userId === userId &&
    proof.target === id &&
    proof.action === (versioned ? surveyAbortProofAction : "ABORT") &&
    !proof.usedAt;
  // Every accepted versioned proof commits its exact receipt. Missing or expired
  // unused proof cannot be consumed later, including after a lost retirement reply.
  if (versioned && (!proof || (boundUnused && proof.expiresAt <= new Date())))
    return { status: "NOT_ACCEPTED" as const };
  // Old consumed/deleted tickets have no durable exact-receipt contract.
  return { status: "UNCONFIRMED" as const, canRetire: boundUnused };
}

/** Read-only reconciliation never expires requests, consumes tickets or submits
 * another review. The lock waits for an already admitted same-ticket write. */
export function studentAbortReceipt(
  db: DomainDb,
  userId: string,
  id: string,
  reasonHash: string,
  ticket: string,
) {
  return inTransaction(db, async (tx) => {
    await lockEntity(tx, `student-abort:${ticket}`);
    return readStudentAbortReceipt(tx, userId, id, reasonHash, ticket);
  });
}
