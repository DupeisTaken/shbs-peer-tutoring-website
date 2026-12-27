import { TRPCError } from "@trpc/server";
import { accountHistoryIds } from "./account-history";
import type { DomainDb, TransactionDb } from "./transactions";
import { syncParticipantPerson } from "./person-identity";
import { lockUsernameNamespace } from "./auth/username-namespace";

/** Account IDs are stable; emails and the current-intake pointer are not ownership evidence. */
export async function ownedStudentIds(db: DomainDb, userId: string) {
  const user = await db.user.findUnique({
    where: { id: userId },
    select: { studentId: true, mergedIntoId: true, recoveryVoidedAt: true },
  });
  if (!user || user.mergedIntoId || user.recoveryVoidedAt) return [];
  const ownerIds = await accountHistoryIds(db, userId);
  if (!ownerIds.length) return [];
  const records = await db.studentProfileOwnership.findMany({
    where: { userId: { in: ownerIds } },
    select: { tuteeId: true },
  });
  return [
    ...new Set([
      ...records.map((r) => r.tuteeId),
      ...(user.studentId ? [user.studentId] : []),
    ]),
  ];
}

/** Called only when the email challenge is consumed, in the same transaction as account linking. */
export async function retainStudentOwnership(
  tx: TransactionDb,
  userId: string,
  tuteeId: string,
) {
  await lockUsernameNamespace(tx);
  const owner = await tx.studentProfileOwnership.upsert({
    where: { tuteeId },
    update: {},
    create: { tuteeId, userId },
  });
  if (owner.userId !== userId)
    throw new TRPCError({
      code: "CONFLICT",
      message: "This tutee profile is already linked to another account.",
    });
  await syncParticipantPerson(tx, "TUTEE", tuteeId, userId);
}
