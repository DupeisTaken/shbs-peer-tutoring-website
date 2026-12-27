import { TRPCError } from "@trpc/server";
import { Prisma } from "../../../generated/prisma";
import {
  accountHistoryIds,
  accountHistoryReaderId,
} from "~/server/account-history";
import { lockUsernameNamespace } from "~/server/auth/username-namespace";
import { staleConflict } from "~/server/concurrency";
import {
  assertLiveSupervisor,
  assertLiveTargetUser,
  lockUsersForShare,
  peopleSelect,
} from "~/server/messaging/permissions";
import { assertCanMutateTargetUser } from "~/server/target-protection";
import { isLivePrismaClient } from "~/server/db-scope";
import {
  inTransaction,
  lockEntity,
  type DomainDb,
  type TransactionDb,
} from "~/server/transactions";

/** Expand a supervision filter participant ID to its assigned live reader's full
 * history family, falling back to the exact ID when retired/quarantined/voided/deleted. */
async function supervisionParticipantIds(
  tx: TransactionDb,
  userId: string,
): Promise<string[]> {
  if (isLivePrismaClient(tx)) {
    const rows = await tx.$queryRaw<Array<{ id: string }>>`
      WITH resolved_reader AS (
        SELECT u.id AS "readerId"
        FROM "User" u
        WHERE u.id = ${userId}
          AND u."mergedIntoId" IS NULL
          AND u."recoveryVoidedAt" IS NULL
        UNION ALL
        SELECT rdr.id AS "readerId"
        FROM "User" src
        JOIN "RetiredHistoryOwnership" rho
          ON rho."sourceUserId" = src.id
         AND rho.state = 'ASSIGNED'
        JOIN "User" rdr
          ON rdr.id = rho."readerUserId"
         AND rdr."mergedIntoId" IS NULL
         AND rdr."recoveryVoidedAt" IS NULL
        WHERE src.id = ${userId}
          AND src."mergedIntoId" IS NOT NULL
          AND src."recoveryVoidedAt" IS NULL
      ),
      family AS (
        SELECT rr."readerId" AS id, 0 AS ord
        FROM resolved_reader rr
        UNION ALL
        SELECT orig.id, 1 AS ord
        FROM resolved_reader rr
        JOIN "RetiredHistoryOwnership" rho
          ON rho."readerUserId" = rr."readerId"
         AND rho.state = 'ASSIGNED'
        JOIN "User" orig
          ON orig.id = rho."sourceUserId"
         AND orig."mergedIntoId" IS NOT NULL
         AND orig."recoveryVoidedAt" IS NULL
      )
      SELECT id
      FROM family
      ORDER BY ord ASC, id ASC
    `;
    return rows.length ? rows.map((row) => row.id) : [userId];
  }
  const readerId = await accountHistoryReaderId(tx, userId);
  if (!readerId) return [userId];
  const history = await accountHistoryIds(tx, readerId);
  return history.length ? history : [userId];
}

const SUPERVISION_SEARCH_ARRAY_LIMIT = 200;

export async function listSupervisedMessages(
  db: DomainDb,
  input: {
    search: string;
    page: number;
    visibility: "ALL" | "VISIBLE" | "HIDDEN";
    participantId?: string;
    conversation?: { first: string; second: string };
  },
) {
  return inTransaction(
    db,
    async (tx) => {
      const conditions: Prisma.Sql[] = [Prisma.sql`m.supervisable = true`];
      if (input.visibility === "HIDDEN") {
        conditions.push(Prisma.sql`m."hiddenAt" IS NOT NULL`);
      } else if (input.visibility === "VISIBLE") {
        conditions.push(Prisma.sql`m."hiddenAt" IS NULL`);
      }
      let broadSearchPattern: string | null = null;
      if (input.search) {
        const pattern = `%${input.search.replace(/[!%_]/g, "!$&")}%`;
        // Unaudited supervision never queries m.body; message content requires audited review.
        // Single-pass `User LEFT JOIN assigned_retired` resolves both direct matches and
        // retired sources assigned to matching live readers within this RepeatableRead snapshot.
        const matched = await tx.$queryRaw<Array<{ id: string }>>`
          WITH assigned_retired AS (
            SELECT rho."readerUserId", rho."sourceUserId"
            FROM "RetiredHistoryOwnership" rho
            JOIN "User" src
              ON src.id = rho."sourceUserId"
             AND src."mergedIntoId" IS NOT NULL
             AND src."recoveryVoidedAt" IS NULL
            WHERE rho.state = 'ASSIGNED'
              AND rho."readerUserId" IS NOT NULL
          ),
          matched_pairs AS (
            SELECT u.id AS direct_id, ar."sourceUserId" AS retired_id
            FROM "User" u
            LEFT JOIN assigned_retired ar
              ON ar."readerUserId" = u.id
             AND u."mergedIntoId" IS NULL
             AND u."recoveryVoidedAt" IS NULL
            WHERE u.name ILIKE ${pattern} ESCAPE '!'
               OR u.username ILIKE ${pattern} ESCAPE '!'
          ),
          matched_ids AS (
            SELECT DISTINCT id
            FROM matched_pairs mp
            CROSS JOIN LATERAL (
              VALUES (mp.direct_id), (mp.retired_id)
            ) AS v(id)
            WHERE v.id IS NOT NULL
          )
          SELECT id
          FROM matched_ids
          LIMIT ${SUPERVISION_SEARCH_ARRAY_LIMIT + 1}
        `;
        if (matched.length === 0) {
          return { more: false, rows: [] };
        }
        if (matched.length <= SUPERVISION_SEARCH_ARRAY_LIMIT) {
          const matchedIds = matched.map((row) => row.id);
          conditions.push(
            Prisma.sql`(
              m."senderId" = ANY(${matchedIds}::text[])
              OR m."recipientId" = ANY(${matchedIds}::text[])
            )`,
          );
        } else {
          broadSearchPattern = pattern;
          conditions.push(
            Prisma.sql`(
              m."senderId" IN (SELECT id FROM matched_ids)
              OR m."recipientId" IN (SELECT id FROM matched_ids)
            )`,
          );
        }
      }
      if (input.participantId) {
        const participantHistory = await supervisionParticipantIds(
          tx,
          input.participantId,
        );
        conditions.push(
          Prisma.sql`(
            m."senderId" = ANY(${participantHistory}::text[])
            OR m."recipientId" = ANY(${participantHistory}::text[])
          )`,
        );
      }
      if (input.conversation) {
        const { first, second } = input.conversation;
        const [firstIds, secondIds] = await Promise.all([
          supervisionParticipantIds(tx, first),
          supervisionParticipantIds(tx, second),
        ]);
        conditions.push(
          Prisma.sql`(
            (
              m."senderId" = ANY(${firstIds}::text[])
              AND m."recipientId" = ANY(${secondIds}::text[])
            )
            OR (
              m."senderId" = ANY(${secondIds}::text[])
              AND m."recipientId" = ANY(${firstIds}::text[])
            )
          )`,
        );
      }
      const query =
        broadSearchPattern !== null
          ? Prisma.sql`
              WITH assigned_retired AS (
                SELECT rho."readerUserId", rho."sourceUserId"
                FROM "RetiredHistoryOwnership" rho
                JOIN "User" src
                  ON src.id = rho."sourceUserId"
                 AND src."mergedIntoId" IS NOT NULL
                 AND src."recoveryVoidedAt" IS NULL
                WHERE rho.state = 'ASSIGNED'
                  AND rho."readerUserId" IS NOT NULL
              ),
              matched_pairs AS (
                SELECT u.id AS direct_id, ar."sourceUserId" AS retired_id
                FROM "User" u
                LEFT JOIN assigned_retired ar
                  ON ar."readerUserId" = u.id
                 AND u."mergedIntoId" IS NULL
                 AND u."recoveryVoidedAt" IS NULL
                WHERE u.name ILIKE ${broadSearchPattern} ESCAPE '!'
                   OR u.username ILIKE ${broadSearchPattern} ESCAPE '!'
              ),
              matched_ids AS (
                SELECT DISTINCT id
                FROM matched_pairs mp
                CROSS JOIN LATERAL (
                  VALUES (mp.direct_id), (mp.retired_id)
                ) AS v(id)
                WHERE v.id IS NOT NULL
              )
              SELECT m.id, m."senderId", m."recipientId", m."createdAt", m."hiddenAt"
              FROM "DirectMessage" m
              WHERE ${Prisma.join(conditions, " AND ")}
              ORDER BY m."createdAt" DESC, m.id DESC
              LIMIT 31 OFFSET ${input.page * 30}
            `
          : Prisma.sql`
              SELECT m.id, m."senderId", m."recipientId", m."createdAt", m."hiddenAt"
              FROM "DirectMessage" m
              WHERE ${Prisma.join(conditions, " AND ")}
              ORDER BY m."createdAt" DESC, m.id DESC
              LIMIT 31 OFFSET ${input.page * 30}
            `;
      const rows = await tx.$queryRaw<
        {
          id: string;
          senderId: string;
          recipientId: string;
          createdAt: Date;
          hiddenAt: Date | null;
        }[]
      >(query);
      const pageRows = rows.slice(0, 30);
      const participantIds = [
        ...new Set(pageRows.flatMap((r) => [r.senderId, r.recipientId])),
      ];
      const names = participantIds.length
        ? await tx.user.findMany({
            where: { id: { in: participantIds } },
            select: peopleSelect,
          })
        : [];
      return {
        more: rows.length > 30,
        rows: pageRows.map((r) => ({
          ...r,
          sender: names.find((n) => n.id === r.senderId),
          recipient: names.find((n) => n.id === r.recipientId),
        })),
      };
    },
    { isolationLevel: "RepeatableRead" },
  );
}

// Opening content is an explicit audited review. It never updates participant readAt.
export async function reviewSupervisedMessage(
  db: DomainDb,
  actor: { id: string; name?: string | null },
  input: { id: string; reason: string },
) {
  return inTransaction(db, async (tx) => {
    await lockUsernameNamespace(tx);
    await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${actor.id} FOR SHARE`;
    const supervisor = await assertLiveSupervisor(tx, actor.id);
    const actorName =
      supervisor.name !== undefined || supervisor.username !== undefined
        ? (supervisor.name ?? supervisor.username ?? null)
        : (actor.name ?? null);
    const message = await tx.directMessage.findFirst({
      where: { id: input.id, supervisable: true },
      select: {
        id: true,
        body: true,
        hiddenAt: true,
        senderId: true,
        recipientId: true,
      },
    });
    if (!message) throw new TRPCError({ code: "NOT_FOUND" });
    await tx.messageModeration.create({
      data: {
        actorId: actor.id,
        messageId: message.id,
        action: "REVIEW",
        reason: input.reason,
      },
    });
    await tx.auditLog.create({
      data: {
        userId: actor.id,
        userName: actorName,
        operation: "messaging.review",
        entity: "Message",
        entityId: message.id,
        action: "Audited private message review",
        details: { reason: input.reason },
      },
    });
    const history = await tx.messageModeration.findMany({
      where: { messageId: message.id },
      orderBy: { createdAt: "desc" },
      take: 100,
    });
    const actors = await tx.user.findMany({
      where: {
        id: { in: [...new Set(history.map((event) => event.actorId))] },
      },
      select: peopleSelect,
    });
    return {
      ...message,
      history: history.map((event) => ({
        ...event,
        actorName:
          actors.find((member) => member.id === event.actorId)?.name ??
          actors.find((member) => member.id === event.actorId)?.username ??
          event.actorId,
      })),
    };
  });
}

export async function moderateSupervisedMessage(
  db: DomainDb,
  actor: { id: string; name?: string | null },
  input: { id: string; hide: boolean; reason: string },
) {
  return inTransaction(db, async (tx) => {
    await lockUsernameNamespace(tx);
    await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${actor.id} FOR SHARE`;
    await lockEntity(tx, `message-moderation:${input.id}`);
    const supervisor = await assertLiveSupervisor(tx, actor.id);
    const actorName =
      supervisor.name !== undefined || supervisor.username !== undefined
        ? (supervisor.name ?? supervisor.username ?? null)
        : (actor.name ?? null);
    const message = await tx.directMessage.findFirst({
      where: { id: input.id, supervisable: true },
    });
    if (!message) throw new TRPCError({ code: "NOT_FOUND" });
    if (Boolean(message.hiddenAt) === input.hide) return { ok: true };
    await tx.directMessage.update({
      where: { id: message.id },
      data: { hiddenAt: input.hide ? new Date() : null },
    });
    const action = input.hide ? "HIDE" : "RESTORE";
    await tx.messageModeration.create({
      data: {
        actorId: actor.id,
        messageId: message.id,
        action,
        reason: input.reason,
      },
    });
    await tx.auditLog.create({
      data: {
        userId: actor.id,
        userName: actorName,
        action,
        entity: "DirectMessage",
        entityId: message.id,
        operation: "messaging.moderate",
        details: { reason: input.reason, hidden: input.hide },
      },
    });
    return { ok: true };
  });
}

export async function restrictUserMessaging(
  db: DomainDb,
  actor: { id: string; name?: string | null },
  input: {
    userId: string;
    restricted: boolean;
    reason: string;
    expectedUpdatedAt?: Date | null;
    expectedRestricted?: boolean;
  },
) {
  return inTransaction(db, async (tx) => {
    await lockUsernameNamespace(tx);
    await lockUsersForShare(tx, [actor.id, input.userId]);
    await lockEntity(tx, `message-restriction:${input.userId}`);
    const supervisor = await assertLiveSupervisor(tx, actor.id);
    const actorName =
      supervisor.name !== undefined || supervisor.username !== undefined
        ? (supervisor.name ?? supervisor.username ?? null)
        : (actor.name ?? null);
    const target = await assertLiveTargetUser(tx, input.userId);
    assertCanMutateTargetUser({
      actorRole: supervisor.role,
      targetRole: target.role,
      action: "restrict messaging for",
    });
    const old = await tx.messageRestriction.findUnique({
      where: { userId: input.userId },
    });
    if (input.expectedUpdatedAt !== undefined) {
      const actualMs = old?.updatedAt?.getTime() ?? null;
      const expectedMs = input.expectedUpdatedAt?.getTime() ?? null;
      if (actualMs !== expectedMs) staleConflict();
    }
    if (
      input.expectedRestricted !== undefined &&
      (old?.restricted ?? false) !== input.expectedRestricted
    ) {
      staleConflict();
    }
    if ((old?.restricted ?? false) === input.restricted) return { ok: true };
    const nextUpdatedAt = old
      ? new Date(Math.max(Date.now(), old.updatedAt.getTime() + 1))
      : new Date();
    await tx.messageRestriction.upsert({
      where: { userId: input.userId },
      create: {
        userId: input.userId,
        restricted: input.restricted,
        updatedAt: nextUpdatedAt,
      },
      update: {
        restricted: input.restricted,
        updatedAt: nextUpdatedAt,
      },
    });
    const action = input.restricted ? "RESTRICT" : "UNRESTRICT";
    await tx.messageModeration.create({
      data: {
        actorId: actor.id,
        targetUserId: input.userId,
        action,
        reason: input.reason,
      },
    });
    await tx.auditLog.create({
      data: {
        userId: actor.id,
        userName: actorName,
        action,
        entity: "MessageRestriction",
        entityId: input.userId,
        operation: "messaging.restrict",
        details: { reason: input.reason, restricted: input.restricted },
      },
    });
    return { ok: true };
  });
}
