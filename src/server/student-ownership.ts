import { TRPCError } from "@trpc/server";
import { accountHistoryIds } from "./account-history";
import { isLivePrismaClient } from "./db-scope";
import type { DomainDb, TransactionDb } from "./transactions";
import { syncParticipantPerson } from "./person-identity";
import { lockUsernameNamespace } from "./auth/username-namespace";

/** Account IDs are stable; emails and the current-intake pointer are not ownership evidence. */
export async function ownedStudentIds(db: DomainDb, userId: string) {
  if (isLivePrismaClient(db)) {
    const rows = await db.$queryRaw<{ tuteeId: string }[]>`
      WITH live_reader AS (
        SELECT u.id, u."studentId"
        FROM "User" u
        WHERE u.id = ${userId}
          AND u."mergedIntoId" IS NULL
          AND u."recoveryVoidedAt" IS NULL
      ),
      family AS (
        SELECT lr.id AS "userId"
        FROM live_reader lr
        UNION
        SELECT o.id AS "userId"
        FROM live_reader lr
        JOIN "RetiredHistoryOwnership" r
          ON r."readerUserId" = lr.id
         AND r.state = 'ASSIGNED'
        JOIN "User" o
          ON o.id = r."sourceUserId"
         AND o."mergedIntoId" IS NOT NULL
         AND o."recoveryVoidedAt" IS NULL
      )
      SELECT DISTINCT tutee_id AS "tuteeId"
      FROM (
        SELECT spo."tuteeId" AS tutee_id
        FROM "StudentProfileOwnership" spo
        JOIN family f ON f."userId" = spo."userId"
        UNION ALL
        SELECT lr."studentId" AS tutee_id
        FROM live_reader lr
        WHERE lr."studentId" IS NOT NULL
      ) owned
    `;
    return rows.map((row) => row.tuteeId);
  }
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
