import { createHash } from "node:crypto";
import { TRPCError } from "@trpc/server";
import type { Prisma } from "../../../generated/prisma";
import { notificationInAppEvent } from "~/lib/notification-details";
import { accountHistoryIds } from "~/server/account-history";
import { lockUsernameNamespace } from "~/server/auth/username-namespace";
import { isLivePrismaClient } from "~/server/db-scope";
import { withHistoryReadMutation } from "~/server/history-access-generation";
import {
  eligibleMessageRecipients,
  eligibleSessionMessageRecipients,
  historicalSessionMessagePeerIds,
} from "~/server/messaging-permissions";
import { peopleSelect, personSearch } from "~/server/messaging/permissions";
import { notifyUsers } from "~/server/notifications/create";
import { rateLimit } from "~/server/rate-limit";
import { lockSessionPlanning } from "~/server/session-planning";
import { lockActivePlanningUsers } from "~/server/session-planning/source-locks";
import {
  inTransaction,
  lockEntity,
  lockEntityShared,
  type DomainDb,
  type TransactionDb,
} from "~/server/transactions";

async function checkMessageSendIdempotency(
  tx: TransactionDb,
  senderId: string,
  clientKey: string,
  recipients: string[],
  body: string,
  hash: string,
  supervisable: boolean,
) {
  await lockEntity(tx, `dm:${senderId}`);
  const old = await tx.messageBatch.findUnique({
    where: {
      senderId_clientKey: {
        senderId,
        clientKey,
      },
    },
  });
  if (old) {
    if (old.payloadHash !== hash)
      throw new TRPCError({
        code: "CONFLICT",
        message: "This send was already used for a different message.",
      });
    return { ok: true as const, count: old.count };
  }
  const legacy = await tx.directMessage.findUnique({
    where: {
      senderId_clientKey: {
        senderId,
        clientKey,
      },
    },
  });
  if (legacy) {
    if (
      recipients.length !== 1 ||
      legacy.recipientId !== recipients[0] ||
      legacy.body !== body
    )
      throw new TRPCError({
        code: "CONFLICT",
        message: "This send was already used for a different message.",
      });
    return { ok: true as const, count: 1 };
  }
  if (!supervisable)
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message:
        "Refresh Messages and review the supervision notice before sending a new message.",
    });
  return null;
}

async function lockMessageSendParticipants(
  tx: TransactionDb,
  senderId: string,
  recipients: string[],
) {
  // Row-level FOR SHARE locks in deterministic sorted order serialize against
  // concurrent role/permission/restriction edits without global table locks.
  const involvedUserIds = [...new Set([senderId, ...recipients])].sort();
  const lockedUsers = await tx.$queryRaw<{ id: string; role: string }[]>`
    SELECT id, role FROM "User"
    WHERE id = ANY(${involvedUserIds}::text[])
    ORDER BY id FOR SHARE
  `;
  const senderRow = lockedUsers.find((u) => u.id === senderId);
  const permissionScopes = [
    `USER:${senderId}`,
    ...(senderRow ? [`ROLE:${senderRow.role}`] : []),
  ].sort();
  // Shared advisory locks fence phantom-row inserts on MessagePermission
  // and MessageRestriction in deterministic sorted order matching writers.
  const advisoryLockKeys = [
    ...permissionScopes.map((scope) => `message-permission:${scope}`),
    ...involvedUserIds.map((uid) => `message-restriction:${uid}`),
  ].sort();
  for (const key of advisoryLockKeys) {
    await lockEntityShared(tx, key);
  }
  await tx.$queryRaw`
    SELECT scope FROM "MessagePermission"
    WHERE scope = ANY(${permissionScopes}::text[])
    ORDER BY scope FOR SHARE
  `;
  await tx.$queryRaw`
    SELECT "userId" FROM "MessageRestriction"
    WHERE "userId" = ANY(${involvedUserIds}::text[])
    ORDER BY "userId" FOR SHARE
  `;
}

export async function listEligibleRecipients(
  db: DomainDb,
  userId: string,
  input: { search: string; page: number; sessionCohortId?: string },
) {
  return inTransaction(
    db,
    async (tx) => {
      const allowed = input.sessionCohortId
        ? await eligibleSessionMessageRecipients(
            tx,
            userId,
            input.sessionCohortId,
            { readOnly: true },
          )
        : await eligibleMessageRecipients(tx, userId);
      const rows = await tx.user.findMany({
        where: { AND: [allowed, personSearch(input.search)] },
        select: peopleSelect,
        orderBy: [{ name: "asc" }, { id: "asc" }],
        take: 51,
        skip: input.page * 50,
      });
      return { people: rows.slice(0, 50), more: rows.length > 50 };
    },
    { isolationLevel: "RepeatableRead" },
  );
}

export async function fetchInboxPage(
  db: DomainDb,
  userId: string,
  input: { page: number; sessionCohortId?: string; unreadOnly?: boolean },
) {
  return inTransaction(
    db,
    async (tx) => {
      const ownIds = await accountHistoryIds(tx, userId);
      if (!ownIds.length) {
        return { rows: [], more: false };
      }
      const offset = input.page * 30;
      let rawRows: Array<{
        id: string;
        senderId: string;
        recipientId: string;
        body: string;
        createdAt: Date;
        readAt: Date | null;
        supervisable: boolean;
        hiddenAt: Date | null;
      }>;
      if (
        !input.unreadOnly &&
        !input.sessionCohortId &&
        ownIds.length === 1 &&
        isLivePrismaClient(tx)
      ) {
        // Two bounded DESC index scans over senderId and recipientId (disjoint
        // via senderId <> onlyId) avoid BitmapOr + full-history sort.
        const onlyId = ownIds[0]!;
        const branchLimit = offset + 31;
        rawRows = await tx.$queryRaw<typeof rawRows>`
          SELECT
            u.id,
            u."senderId",
            u."recipientId",
            u.body,
            u."createdAt",
            u."readAt",
            u.supervisable,
            u."hiddenAt"
          FROM (
            (
              SELECT
                m.id,
                m."senderId",
                m."recipientId",
                m.body,
                m."createdAt",
                m."readAt",
                m.supervisable,
                m."hiddenAt"
              FROM "DirectMessage" m
              WHERE m."senderId" = ${onlyId}
              ORDER BY m."createdAt" DESC, m.id DESC
              LIMIT ${branchLimit}
            )
            UNION ALL
            (
              SELECT
                m.id,
                m."senderId",
                m."recipientId",
                m.body,
                m."createdAt",
                m."readAt",
                m.supervisable,
                m."hiddenAt"
              FROM "DirectMessage" m
              WHERE m."recipientId" = ${onlyId}
                AND m."senderId" <> ${onlyId}
              ORDER BY m."createdAt" DESC, m.id DESC
              LIMIT ${branchLimit}
            )
          ) u
          ORDER BY u."createdAt" DESC, u.id DESC
          LIMIT 31 OFFSET ${offset}
        `;
      } else {
        let messageWhere: Prisma.DirectMessageWhereInput = input.unreadOnly
          ? { recipientId: { in: ownIds }, readAt: null }
          : {
              OR: [
                { senderId: { in: ownIds } },
                { recipientId: { in: ownIds } },
              ],
            };
        if (input.sessionCohortId) {
          const peerIds = await historicalSessionMessagePeerIds(
            tx,
            userId,
            input.sessionCohortId,
            ownIds,
          );
          if (!peerIds.length) {
            return { rows: [], more: false };
          }
          messageWhere = input.unreadOnly
            ? {
                senderId: { in: peerIds },
                recipientId: { in: ownIds },
                readAt: null,
              }
            : {
                OR: [
                  { senderId: { in: ownIds }, recipientId: { in: peerIds } },
                  { senderId: { in: peerIds }, recipientId: { in: ownIds } },
                ],
              };
        }
        rawRows = await tx.directMessage.findMany({
          where: messageWhere,
          orderBy: [{ createdAt: "desc" }, { id: "desc" }],
          take: 31,
          skip: offset,
          select: {
            id: true,
            senderId: true,
            recipientId: true,
            body: true,
            createdAt: true,
            readAt: true,
            supervisable: true,
            hiddenAt: true,
          },
        });
      }
      const more = rawRows.length > 30;
      const rows = rawRows.slice(0, 30);
      if (rows.length === 0) {
        return { rows: [], more };
      }
      const ids = [...new Set(rows.flatMap((r) => [r.senderId, r.recipientId]))];
      const senderIds = [...new Set(rows.map((r) => r.senderId))];
      const people = ids.length
        ? await tx.user.findMany({
            where: { id: { in: ids } },
            select: { ...peopleSelect, recoveryVoidedAt: true },
          })
        : [];
      const names = new Map(people.map((p) => [p.id, p]));
      // Derive reply destinations directly from loaded `people`, querying
      // `RetiredHistoryOwnership` + reader accounts only for merged senders.
      const replyDestinations = new Map<string, string | null>();
      const mergedSenderIds: string[] = [];
      for (const sid of senderIds) {
        const sender = names.get(sid);
        if (!sender || sender.recoveryVoidedAt) {
          replyDestinations.set(sid, null);
        } else if (!sender.mergedIntoId) {
          replyDestinations.set(sid, sid);
        } else {
          replyDestinations.set(sid, null);
          mergedSenderIds.push(sid);
        }
      }
      if (mergedSenderIds.length > 0) {
        const ownerships = await tx.retiredHistoryOwnership.findMany({
          where: {
            sourceUserId: { in: mergedSenderIds },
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
        if (candidateReaderIds.length > 0) {
          const validReaders = new Set(
            (
              await tx.user.findMany({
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
              replyDestinations.set(row.sourceUserId, row.readerUserId);
            }
          }
        }
      }
      // Derive candidate reply recipients strictly from resolved sender identities
      // excluding the caller's own accounts, avoiding eligibleMessageRecipients when
      // no external sender exists on this page.
      const ownSet = new Set(ownIds);
      const replyIds = [
        ...new Set(
          [...replyDestinations.values()].filter(
            (id): id is string => id !== null && !ownSet.has(id),
          ),
        ),
      ];
      const replyable = replyIds.length
        ? await tx.user.findMany({
            where: {
              AND: [
                input.sessionCohortId
                  ? await eligibleSessionMessageRecipients(
                      tx,
                      userId,
                      input.sessionCohortId,
                      { readOnly: true, candidateIds: replyIds, ownIds },
                    )
                  : await eligibleMessageRecipients(tx, userId, {
                      candidateIds: replyIds,
                      ownIds,
                    }),
                { id: { in: replyIds } },
              ],
            },
            select: { id: true, name: true, username: true, role: true },
          })
        : [];
      const canReply = new Set(replyable.map((p) => p.id));
      const replyPeople = new Map(
        replyable.map((person) => [person.id, person]),
      );
      const accountIdentity = (id: string) => {
        if (!names.has(id)) {
          return { label: null, status: "deleted" as const };
        }
        const person = names.get(id)!;
        const displayName = person.name?.trim();
        if (displayName) {
          return { label: displayName, status: "active" as const };
        }
        const username = person.username?.trim();
        if (username) {
          return { label: username, status: "active" as const };
        }
        return { label: null, status: "unnamed" as const };
      };
      // Never serialize the batch key or original hidden content into a participant response.
      return {
        more,
        rows: rows.map((r) => {
          const sender = accountIdentity(r.senderId);
          const recipient = accountIdentity(r.recipientId);
          return {
            id: r.id,
            senderId: r.senderId,
            replyRecipientId: replyDestinations.get(r.senderId) ?? null,
            replyRecipient:
              replyPeople.get(replyDestinations.get(r.senderId) ?? "") ?? null,
            recipientId: r.recipientId,
            body: r.hiddenAt ? null : r.body,
            hiddenAt: r.hiddenAt,
            supervisable: r.supervisable,
            createdAt: r.createdAt,
            readAt: r.readAt,
            incoming: ownIds.includes(r.recipientId),
            sender: sender.label,
            senderStatus: sender.status,
            senderUsername: names.get(r.senderId)?.username ?? null,
            senderRole: names.get(r.senderId)?.role ?? null,
            recipient: recipient.label,
            recipientStatus: recipient.status,
            canReply: canReply.has(replyDestinations.get(r.senderId) ?? ""),
          };
        }),
      };
    },
    { isolationLevel: "RepeatableRead" },
  );
}

export async function sendDirectMessage(
  db: DomainDb,
  senderId: string,
  input: {
    recipientId?: string;
    recipientIds?: string[];
    disclosureVersion?: 1;
    sessionCohortId?: string;
    body: string;
    clientKey: string;
  },
) {
  const recipients = [
    ...new Set(input.recipientIds ?? [input.recipientId!]),
  ].sort();
  const supervisable = input.disclosureVersion === 1;
  const hash = createHash("sha256")
    .update(
      JSON.stringify({
        recipients,
        body: input.body,
        supervisable,
        ...(input.sessionCohortId
          ? { sessionCohortId: input.sessionCohortId }
          : {}),
      }),
    )
    .digest("hex");
  // Check committed idempotency receipts before deducting from the rate limit
  // so lost-response retries never consume send quota.
  const existingBatch = await db.messageBatch.findUnique({
    where: {
      senderId_clientKey: {
        senderId,
        clientKey: input.clientKey,
      },
    },
  });
  if (existingBatch) {
    if (existingBatch.payloadHash !== hash)
      throw new TRPCError({
        code: "CONFLICT",
        message: "This send was already used for a different message.",
      });
    return { ok: true, count: existingBatch.count };
  }
  const existingLegacy = await db.directMessage.findUnique({
    where: {
      senderId_clientKey: {
        senderId,
        clientKey: input.clientKey,
      },
    },
  });
  if (existingLegacy) {
    if (
      recipients.length !== 1 ||
      existingLegacy.recipientId !== recipients[0] ||
      existingLegacy.body !== input.body
    )
      throw new TRPCError({
        code: "CONFLICT",
        message: "This send was already used for a different message.",
      });
    return { ok: true, count: 1 };
  }
  if (!rateLimit(`dm:${senderId}`, { max: 30, windowMs: 60000 }).ok)
    throw new TRPCError({
      code: "TOO_MANY_REQUESTS",
      message: "Please wait before sending more messages.",
    });
  return inTransaction(db, async (tx) => {
    let allowed: Prisma.UserWhereInput;
    if (input.sessionCohortId) {
      // Match canonical scheduling lock order (program:period -> username-namespace
      // -> User rows -> planned-room-schedule -> session-planning) when cohort-scoped.
      await lockEntity(tx, "program:period");
      await lockUsernameNamespace(tx);
      const replay = await checkMessageSendIdempotency(
        tx,
        senderId,
        input.clientKey,
        recipients,
        input.body,
        hash,
        supervisable,
      );
      if (replay) return replay;
      await lockActivePlanningUsers(tx, [senderId, ...recipients]);
      await lockMessageSendParticipants(tx, senderId, recipients);
      await lockSessionPlanning(tx);
      allowed = await eligibleSessionMessageRecipients(
        tx,
        senderId,
        input.sessionCohortId,
        { prelockedUsers: true, candidateIds: recipients },
      );
    } else {
      // Match canonical lock order (username-namespace -> dm:<senderId> -> sorted
      // User rows -> message-permission / message-restriction) with cohort sends
      // and supervision writers.
      await lockUsernameNamespace(tx);
      const replay = await checkMessageSendIdempotency(
        tx,
        senderId,
        input.clientKey,
        recipients,
        input.body,
        hash,
        supervisable,
      );
      if (replay) return replay;
      await lockMessageSendParticipants(tx, senderId, recipients);
      allowed = await eligibleMessageRecipients(tx, senderId, {
        candidateIds: recipients,
      });
    }
    const people = await tx.user.findMany({
      where: { AND: [allowed, { id: { in: recipients } }] },
      select: peopleSelect,
    });
    if (people.length !== recipients.length)
      throw new TRPCError({
        code: "FORBIDDEN",
        message:
          "One or more contacts are no longer available. Refresh contacts and review your selection. Nothing was sent.",
      });
    const recent = await tx.directMessage.count({
      where: {
        senderId,
        createdAt: { gte: new Date(Date.now() - 60000) },
      },
    });
    if (recent + recipients.length > 100)
      throw new TRPCError({
        code: "TOO_MANY_REQUESTS",
        message: "Please wait before sending more messages.",
      });
    await tx.messageBatch.create({
      data: {
        senderId,
        clientKey: input.clientKey,
        payloadHash: hash,
        count: recipients.length,
      },
    });
    await tx.directMessage.createMany({
      data: recipients.map((recipientId) => ({
        senderId,
        recipientId,
        body: input.body,
        clientKey: `${input.clientKey}:${recipientId}`,
        supervisable,
      })),
    });
    const sender = await tx.user.findUniqueOrThrow({
      where: { id: senderId },
      select: { name: true },
    });
    // The helper writes independent rows. Canonical links resolve the role when opened,
    // even after a later role change; previews contain no content or other recipients.
    await notifyUsers(
      people.map((p) => p.id),
      {
        ...notificationInAppEvent(
          "message_received",
          { actorName: sender.name },
          {
            en: `${sender.name ?? "A program participant"} sent you a private message.`,
            zh: `${sender.name ?? "一位项目参与者"}给你发了一条私信。`,
          },
        ),
        title: "New private message",
        link: "/messages",
      },
      tx,
    );
    return { ok: true, count: recipients.length };
  });
}

export async function markDirectMessageRead(
  db: DomainDb,
  actor: { userId: string; historyAccessRevision: number },
  messageId: string,
) {
  return withHistoryReadMutation(db, actor, async (tx) => {
    const currentUser = await tx.user.findUnique({
      where: { id: actor.userId },
      select: { suspendedAt: true },
    });
    if (!currentUser || currentUser.suspendedAt) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "Your account is suspended.",
      });
    }
    await tx.directMessage.updateMany({
      where: {
        id: messageId,
        recipientId: {
          in: await accountHistoryIds(tx, actor.userId),
        },
        readAt: null,
      },
      data: { readAt: new Date() },
    });
    return { ok: true };
  });
}
