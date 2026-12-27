import { isLivePrismaClient } from "./db-scope";
import type { DomainDb } from "./transactions";

/** Permanent credential family, used for anti-replay budgets rather than private
 * read authority. Correcting history must never refund a consumed patrol window. */
export async function accountRetirementFamilyIds(db: DomainDb, userId: string) {
  const ids = new Set([userId]);
  let frontier = [userId];
  while (frontier.length) {
    const retired = await db.user.findMany({
      where: { mergedIntoId: { in: frontier } },
      select: { id: true },
      orderBy: { id: "asc" },
    });
    frontier = retired.map((row) => row.id).filter((id) => !ids.has(id));
    for (const id of frontier) ids.add(id);
  }
  return [...ids];
}

/** Resolve exact original-source ownership without changing attribution. Retirement
 * writes atomically retarget incoming mappings to the surviving live reader.
 * Never traverse another source's correction: correcting A must not also move B. */
export async function accountHistoryReaderId(db: DomainDb, sourceUserId: string): Promise<string | null> {
  const user = await db.user.findUnique({
    where: { id: sourceUserId }, select: { mergedIntoId: true, recoveryVoidedAt: true },
  });
  if (!user || user.recoveryVoidedAt) return null;
  if (!user.mergedIntoId) return sourceUserId;
  const ownership = await db.retiredHistoryOwnership.findUnique({ where: { sourceUserId } });
  if (ownership?.state !== "ASSIGNED" || !ownership.readerUserId) return null;
  const reader = await db.user.findUnique({
    where: { id: ownership.readerUserId }, select: { mergedIntoId: true, recoveryVoidedAt: true },
  });
  return reader && !reader.mergedIntoId && !reader.recoveryVoidedAt ? ownership.readerUserId : null;
}

/** Missing and quarantined mappings fail closed after the authoritative backfill.
 * A Person group or immutable retirement edge is never a private-read grant. */
export async function accountHistoryIds(db: DomainDb, userId: string) {
  if (isLivePrismaClient(db)) {
    const rows = await db.$queryRaw<Array<{ id: string }>>`
      WITH live_reader AS (
        SELECT u.id
        FROM "User" u
        WHERE u.id = ${userId}
          AND u."mergedIntoId" IS NULL
          AND u."recoveryVoidedAt" IS NULL
      )
      SELECT id
      FROM (
        SELECT lr.id, 0 AS ord
        FROM live_reader lr
        UNION ALL
        SELECT orig.id, 1 AS ord
        FROM live_reader lr
        JOIN "RetiredHistoryOwnership" rho
          ON rho."readerUserId" = lr.id
         AND rho.state = 'ASSIGNED'
        JOIN "User" orig
          ON orig.id = rho."sourceUserId"
         AND orig."mergedIntoId" IS NOT NULL
         AND orig."recoveryVoidedAt" IS NULL
      ) family
      ORDER BY ord ASC, id ASC
    `;
    return rows.map((row) => row.id);
  }
  const user = await db.user.findUnique({ where: { id: userId }, select: { mergedIntoId: true, recoveryVoidedAt: true } });
  if (!user || user.mergedIntoId || user.recoveryVoidedAt) return [];
  const ownerships = await db.retiredHistoryOwnership.findMany({
    where: { readerUserId: userId, state: "ASSIGNED" }, select: { sourceUserId: true },
  });
  if (!ownerships.length) return [userId];
  // Validate originals as well as readers; malformed rows cannot grant live data.
  const originals = await db.user.findMany({
    where: { id: { in: ownerships.map((row) => row.sourceUserId) }, mergedIntoId: { not: null }, recoveryVoidedAt: null },
    select: { id: true }, orderBy: { id: "asc" },
  });
  return [userId, ...originals.map((row) => row.id)];
}

/** Batched equivalent of accountHistoryIds for multiple reader IDs without N+1 queries. */
export async function accountHistoryIdsBatch(
  db: DomainDb,
  userIds: readonly string[],
): Promise<Map<string, string[]>> {
  const uniqueIds = [...new Set(userIds)];
  const result = new Map<string, string[]>();
  if (!uniqueIds.length) return result;
  const liveUsers = await db.user.findMany({
    where: { id: { in: uniqueIds }, mergedIntoId: null, recoveryVoidedAt: null },
    select: { id: true },
  });
  const liveIds = liveUsers.map((row) => row.id);
  for (const id of uniqueIds) result.set(id, []);
  if (!liveIds.length) return result;
  for (const id of liveIds) result.set(id, [id]);
  const ownerships = await db.retiredHistoryOwnership.findMany({
    where: { readerUserId: { in: liveIds }, state: "ASSIGNED" },
    select: { readerUserId: true, sourceUserId: true },
  });
  if (!ownerships.length) return result;
  const sourceIds = [...new Set(ownerships.map((row) => row.sourceUserId))];
  const validOriginals = new Set(
    (
      await db.user.findMany({
        where: {
          id: { in: sourceIds },
          mergedIntoId: { not: null },
          recoveryVoidedAt: null,
        },
        select: { id: true },
      })
    ).map((row) => row.id),
  );
  for (const row of ownerships) {
    if (!row.readerUserId || !validOriginals.has(row.sourceUserId)) continue;
    const bucket = result.get(row.readerUserId);
    if (bucket && !bucket.includes(row.sourceUserId)) {
      bucket.push(row.sourceUserId);
    }
  }
  for (const [id, ids] of result) {
    if (ids.length > 2) {
      const [selfId, ...originals] = ids;
      originals.sort();
      result.set(id, [selfId!, ...originals]);
    }
  }
  return result;
}

/** Batched equivalent of accountHistoryReaderId for multiple source IDs without N+1 queries. */
export async function accountHistoryReaderIdsBatch(
  db: DomainDb,
  sourceUserIds: readonly string[],
): Promise<Map<string, string | null>> {
  const uniqueIds = [...new Set(sourceUserIds)];
  const result = new Map<string, string | null>();
  if (!uniqueIds.length) return result;
  const users = await db.user.findMany({
    where: { id: { in: uniqueIds } },
    select: { id: true, mergedIntoId: true, recoveryVoidedAt: true },
  });
  const mergedIds: string[] = [];
  for (const id of uniqueIds) result.set(id, null);
  for (const user of users) {
    if (user.recoveryVoidedAt) continue;
    if (!user.mergedIntoId) {
      result.set(user.id, user.id);
    } else {
      mergedIds.push(user.id);
    }
  }
  if (!mergedIds.length) return result;
  const ownerships = await db.retiredHistoryOwnership.findMany({
    where: {
      sourceUserId: { in: mergedIds },
      state: "ASSIGNED",
      readerUserId: { not: null },
    },
    select: { sourceUserId: true, readerUserId: true },
  });
  const candidateReaderIds = [
    ...new Set(
      ownerships
        .map((row) => row.readerUserId)
        .filter((id): id is string => id !== null),
    ),
  ];
  if (!candidateReaderIds.length) return result;
  const validReaders = new Set(
    (
      await db.user.findMany({
        where: {
          id: { in: candidateReaderIds },
          mergedIntoId: null,
          recoveryVoidedAt: null,
        },
        select: { id: true },
      })
    ).map((row) => row.id),
  );
  for (const row of ownerships) {
    if (row.readerUserId && validReaders.has(row.readerUserId)) {
      result.set(row.sourceUserId, row.readerUserId);
    }
  }
  return result;
}

/** Resolve only the permanent credential-retirement chain, never display grouping. */
export async function accountRetirementChain(db: DomainDb, userId: string) {
  const chain: string[] = [];
  let next: string | null = userId;
  while (next) {
    if (chain.includes(next))
      throw new Error("Invalid account retirement cycle.");
    chain.push(next);
    const user: { mergedIntoId: string | null } =
      await db.user.findUniqueOrThrow({
        where: { id: next },
        select: { mergedIntoId: true },
      });
    next = user.mergedIntoId;
  }
  return chain;
}
