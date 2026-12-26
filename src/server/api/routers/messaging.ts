import { notificationInAppEvent } from "~/lib/notification-details";
import { createHash } from "node:crypto";
import { Prisma } from "../../../../generated/prisma";
import {
  accountHistoryIds,
  accountHistoryReaderId,
  accountHistoryReaderIdsBatch,
} from "~/server/account-history";
import { withHistoryReadMutation } from "~/server/history-access-generation";
import { z } from "zod";
import { TRPCError } from "@trpc/server";
import {
  createTRPCRouter,
  protectedProcedure,
  adminOnlyProcedure,
} from "~/server/api/trpc";
import {
  inTransaction,
  lockEntity,
  type DomainDb,
  type TransactionDb,
} from "~/server/transactions";
import { lockUsernameNamespace } from "~/server/auth/username-namespace";
import { notifyUsers } from "~/server/notifications/create";
import { rateLimit } from "~/server/rate-limit";
import {
  defaultMessageGroups,
  MESSAGE_GROUPS,
  MESSAGE_ROLES,
  MAX_MESSAGE_RECIPIENTS,
} from "~/lib/messaging";
import {
  effectiveMessagePermission,
  eligibleMessageRecipients,
  eligibleSessionMessageRecipients,
  historicalSessionMessagePeerIds,
} from "~/server/messaging-permissions";
import { staleConflict } from "~/server/concurrency";
import { lockSessionPlanning } from "~/server/session-planning";
import { lockActivePlanningUsers } from "~/server/session-planning/source-locks";

import { MESSAGING_ADMIN_OPERATIONS } from "~/lib/approval-policy";
import {
  assertCanMutateMessagePermissionRole,
  assertCanMutateTargetUser,
} from "~/server/target-protection";

/** Explicitly classified supervisor writes execute immediately; future unknown writes fail closed. */
const supervisorProcedure = adminOnlyProcedure.use(({ path, type, next }) => {
  if (type === "mutation" && !MESSAGING_ADMIN_OPERATIONS.has(path))
    throw new TRPCError({ code: "FORBIDDEN" });
  return next();
});

const RETIRED_OR_VOIDED_ACCOUNT_MESSAGE =
  "Retired or voided accounts cannot be modified.";

async function lockUsersForShare(
  tx: TransactionDb,
  userIds: readonly string[],
) {
  const sortedIds = [...new Set(userIds)].sort();
  if (!sortedIds.length) return;
  await tx.$queryRaw`
    SELECT id FROM "User"
    WHERE id = ANY(${sortedIds}::text[])
    ORDER BY id FOR SHARE
  `;
}

async function assertLiveTargetUser(tx: TransactionDb, userId: string) {
  const target = await tx.user.findUnique({
    where: { id: userId },
    select: { id: true, role: true, mergedIntoId: true, recoveryVoidedAt: true },
  });
  if (!target) throw new TRPCError({ code: "NOT_FOUND" });
  if (target.mergedIntoId || target.recoveryVoidedAt) {
    throw new TRPCError({
      code: "CONFLICT",
      message: RETIRED_OR_VOIDED_ACCOUNT_MESSAGE,
    });
  }
  return target;
}

/** Expand a supervision filter participant ID to its assigned live reader's full
 * history family, falling back to the exact ID when retired/quarantined/voided/deleted. */
async function supervisionParticipantIds(
  tx: TransactionDb,
  userId: string,
): Promise<string[]> {
  const readerId = await accountHistoryReaderId(tx, userId);
  if (!readerId) return [userId];
  const history = await accountHistoryIds(tx, readerId);
  return history.length ? history : [userId];
}

async function assertLiveSupervisor(tx: TransactionDb, actorId: string) {
  const actor = await tx.user.findUnique({
    where: { id: actorId },
    select: {
      name: true,
      username: true,
      role: true,
      suspendedAt: true,
      mergedIntoId: true,
      recoveryVoidedAt: true,
    },
  });
  if (
    !actor ||
    !["HEAD", "ADMIN"].includes(actor.role) ||
    actor.suspendedAt ||
    actor.mergedIntoId ||
    actor.recoveryVoidedAt
  ) {
    throw new TRPCError({ code: "FORBIDDEN" });
  }
  return actor;
}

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
    await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtextextended(${key}, 0))`;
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
const pageInput = z
  .object({
    page: z.number().int().min(0).max(10000).default(0),
    sessionCohortId: z.string().min(1).max(200).optional(),
    unreadOnly: z.boolean().default(false),
  })
  .default({ page: 0, unreadOnly: false });
const searchInput = z
  .object({
    search: z.string().trim().max(100).default(""),
    page: z.number().int().min(0).max(10000).default(0),
    sessionCohortId: z.string().min(1).max(200).optional(),
  })
  .default({ search: "", page: 0 });
const peopleSelect = {
  id: true,
  name: true,
  username: true,
  role: true,
  mergedIntoId: true,
} as const;
const personSearch = (search: string) =>
  search
    ? {
        OR: [
          { name: { contains: search, mode: "insensitive" as const } },
          { username: { contains: search, mode: "insensitive" as const } },
        ],
      }
    : {};
const reasonInput = z.string().trim().min(5).max(1000);

async function fetchInboxPage(
  db: DomainDb,
  userId: string,
  input: z.infer<typeof pageInput>,
) {
  return inTransaction(
    db,
    async (tx) => {
      const [ownIds, eligible] = await Promise.all([
        accountHistoryIds(tx, userId),
        input.sessionCohortId
          ? eligibleSessionMessageRecipients(tx, userId, input.sessionCohortId, {
              readOnly: true,
            })
          : eligibleMessageRecipients(tx, userId),
      ]);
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
      const rawRows = await tx.directMessage.findMany({
        where: messageWhere,
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: 31,
        skip: input.page * 30,
      });
      const more = rawRows.length > 30;
      const rows = rawRows.slice(0, 30);
      const ids = [...new Set(rows.flatMap((r) => [r.senderId, r.recipientId]))];
      const people = ids.length
        ? await tx.user.findMany({
            where: { id: { in: ids } },
            select: peopleSelect,
          })
        : [];
      const replyDestinations = await accountHistoryReaderIdsBatch(
        tx,
        people.map((person) => person.id),
      );
      const replyIds = [
        ...new Set(
          [...replyDestinations.values()].filter(
            (id): id is string => id !== null,
          ),
        ),
      ];
      const replyable = replyIds.length
        ? await tx.user.findMany({
            where: { AND: [eligible, { id: { in: replyIds } }] },
            select: { id: true, name: true, username: true, role: true },
          })
        : [];
      const canReply = new Set(replyable.map((p) => p.id));
      const replyPeople = new Map(replyable.map((person) => [person.id, person]));
      const names = new Map(people.map((p) => [p.id, p]));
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

export const messagingRouter = createTRPCRouter({
  permission: protectedProcedure.query(async ({ ctx }) =>
    inTransaction(
      ctx.db,
      async (tx) => {
        const { groups, source, restricted } = await effectiveMessagePermission(
          tx,
          ctx.session.user.id,
        );
        return { groups, source, restricted };
      },
      { isolationLevel: "RepeatableRead" },
    ),
  ),
  recipients: protectedProcedure
    .input(searchInput)
    .query(async ({ ctx, input }) =>
      inTransaction(
        ctx.db,
        async (tx) => {
          const allowed = input.sessionCohortId
            ? await eligibleSessionMessageRecipients(
                tx,
                ctx.session.user.id,
                input.sessionCohortId,
                { readOnly: true },
              )
            : await eligibleMessageRecipients(tx, ctx.session.user.id);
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
      ),
    ),
  inbox: protectedProcedure
    .input(pageInput)
    .query(async ({ ctx, input }) => (await fetchInboxPage(ctx.db, ctx.session.user.id, input)).rows),
  inboxPage: protectedProcedure
    .input(pageInput)
    .query(({ ctx, input }) => fetchInboxPage(ctx.db, ctx.session.user.id, input)),
  send: protectedProcedure
    .input(
      z
        .object({
          // The original shape is accepted for retries; fresh sends require the disclosed UI.
          recipientId: z.string().min(1).max(200).optional(),
          recipientIds: z
            .array(z.string().min(1).max(200))
            .min(1)
            .max(MAX_MESSAGE_RECIPIENTS)
            .optional(),
          disclosureVersion: z.literal(1).optional(),
          sessionCohortId: z.string().min(1).max(200).optional(),
          body: z.string().trim().min(1).max(4000),
          clientKey: z.string().uuid(),
        })
        .refine(
          (v) => Boolean(v.recipientId) !== Boolean(v.recipientIds),
          "Choose recipients.",
        )
        .refine(
          (v) => !v.recipientIds || v.disclosureVersion === 1,
          "Review the supervision notice before sending.",
        ),
    )
    .mutation(async ({ ctx, input }) => {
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
      const existingBatch = await ctx.db.messageBatch.findUnique({
        where: {
          senderId_clientKey: {
            senderId: ctx.session.user.id,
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
      const existingLegacy = await ctx.db.directMessage.findUnique({
        where: {
          senderId_clientKey: {
            senderId: ctx.session.user.id,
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
      if (
        !rateLimit(`dm:${ctx.session.user.id}`, { max: 30, windowMs: 60000 }).ok
      )
        throw new TRPCError({
          code: "TOO_MANY_REQUESTS",
          message: "Please wait before sending more messages.",
        });
      return inTransaction(ctx.db, async (tx) => {
        let allowed: Prisma.UserWhereInput;
        if (input.sessionCohortId) {
          // Match canonical scheduling lock order (program:period -> username-namespace
          // -> User rows -> planned-room-schedule -> session-planning) when cohort-scoped.
          await lockEntity(tx, "program:period");
          await lockUsernameNamespace(tx);
          const replay = await checkMessageSendIdempotency(
            tx,
            ctx.session.user.id,
            input.clientKey,
            recipients,
            input.body,
            hash,
            supervisable,
          );
          if (replay) return replay;
          await lockActivePlanningUsers(tx, [
            ctx.session.user.id,
            ...recipients,
          ]);
          await lockMessageSendParticipants(tx, ctx.session.user.id, recipients);
          await lockSessionPlanning(tx);
          allowed = await eligibleSessionMessageRecipients(
            tx,
            ctx.session.user.id,
            input.sessionCohortId,
            { prelockedUsers: true },
          );
        } else {
          // Match canonical lock order (username-namespace -> dm:<senderId> -> sorted
          // User rows -> message-permission / message-restriction) with cohort sends
          // and supervision writers.
          await lockUsernameNamespace(tx);
          const replay = await checkMessageSendIdempotency(
            tx,
            ctx.session.user.id,
            input.clientKey,
            recipients,
            input.body,
            hash,
            supervisable,
          );
          if (replay) return replay;
          await lockMessageSendParticipants(tx, ctx.session.user.id, recipients);
          allowed = await eligibleMessageRecipients(tx, ctx.session.user.id);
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
            senderId: ctx.session.user.id,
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
            senderId: ctx.session.user.id,
            clientKey: input.clientKey,
            payloadHash: hash,
            count: recipients.length,
          },
        });
        await tx.directMessage.createMany({
          data: recipients.map((recipientId) => ({
            senderId: ctx.session.user.id,
            recipientId,
            body: input.body,
            clientKey: `${input.clientKey}:${recipientId}`,
            supervisable,
          })),
        });
        const sender = await tx.user.findUniqueOrThrow({ where: { id: ctx.session.user.id }, select: { name: true } });
        // The helper writes independent rows. Canonical links resolve the role when opened,
        // even after a later role change; previews contain no content or other recipients.
        await notifyUsers(
          people.map((p) => p.id),
          {
            ...notificationInAppEvent("message_received", { actorName: sender.name }, {
              en: `${sender.name ?? "A program participant"} sent you a private message.`,
              zh: `${sender.name ?? "一位项目参与者"}给你发了一条私信。`,
            }),
            title: "New private message",
            link: "/messages",
          },
          tx,
        );
        return { ok: true, count: recipients.length };
      });
    }),
  markRead: protectedProcedure
    .input(z.object({ id: z.string() }))
    .mutation(async ({ ctx, input }) => withHistoryReadMutation(ctx.db, { userId: ctx.session.user.id, historyAccessRevision: ctx.session.historyAccessRevision ?? 0 }, async (tx) => {
      await tx.directMessage.updateMany({
        where: {
          id: input.id,
          recipientId: {
            in: await accountHistoryIds(tx, ctx.session.user.id),
          },
          readAt: null,
        },
        data: { readAt: new Date() },
      });
      return { ok: true };
    })),
  settings: supervisorProcedure.query(async ({ ctx }) => {
    const rows = await ctx.db.messagePermission.findMany({
      where: { scope: { startsWith: "ROLE:" } },
    });
    return MESSAGE_ROLES.map((role) => {
      const row = rows.find((r) => r.scope === `ROLE:${role}`);
      return {
        role,
        groups: row?.groups ?? defaultMessageGroups(role),
        updatedAt: row?.updatedAt ?? null,
      };
    });
  }),
  permissionUsers: supervisorProcedure
    .input(searchInput)
    .query(async ({ ctx, input }) => {
      const rows = await ctx.db.user.findMany({
        where: {
          AND: [
            { mergedIntoId: null, recoveryVoidedAt: null },
            personSearch(input.search),
          ],
        },
        select: peopleSelect,
        orderBy: [{ name: "asc" }, { id: "asc" }],
        take: 51,
        skip: input.page * 50,
      });
      return { people: rows.slice(0, 50), more: rows.length > 50 };
    }),
  userPermission: supervisorProcedure
    .input(z.object({ userId: z.string() }))
    .query(async ({ ctx, input }) =>
      inTransaction(
        ctx.db,
        async (tx) => {
          const [p, override, restriction] = await Promise.all([
            effectiveMessagePermission(tx, input.userId),
            tx.messagePermission.findUnique({
              where: { scope: `USER:${input.userId}` },
              select: { updatedAt: true },
            }),
            tx.messageRestriction.findUnique({
              where: { userId: input.userId },
              select: { updatedAt: true },
            }),
          ]);
          if (p.user.mergedIntoId || p.user.recoveryVoidedAt) {
            throw new TRPCError({
              code: "CONFLICT",
              message: RETIRED_OR_VOIDED_ACCOUNT_MESSAGE,
            });
          }
          return {
            groups: p.groups,
            source: p.source,
            restricted: p.restricted,
            restrictionUpdatedAt: restriction?.updatedAt ?? null,
            suspended: Boolean(p.user.suspendedAt),
            role: p.user.role,
            updatedAt: override?.updatedAt ?? null,
          };
        },
        { isolationLevel: "RepeatableRead" },
      ),
    ),
  setPermission: supervisorProcedure
    .input(
      z.object({
        target: z.discriminatedUnion("type", [
          z.object({ type: z.literal("ROLE"), role: z.enum(MESSAGE_ROLES) }),
          z.object({ type: z.literal("USER"), userId: z.string().min(1) }),
        ]),
        groups: z
          .array(z.enum(MESSAGE_GROUPS))
          .max(MESSAGE_GROUPS.length)
          .nullable(),
        reason: reasonInput,
        expectedUpdatedAt: z.coerce.date().nullable().optional(),
      }),
    )
    .mutation(async ({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        const scope =
          input.target.type === "ROLE"
            ? `ROLE:${input.target.role}`
            : `USER:${input.target.userId}`;
        await lockUsernameNamespace(tx);
        await lockUsersForShare(
          tx,
          input.target.type === "USER"
            ? [ctx.session.user.id, input.target.userId]
            : [ctx.session.user.id],
        );
        await lockEntity(tx, `message-permission:${scope}`);
        const supervisor = await assertLiveSupervisor(tx, ctx.session.user.id);
        const actorName =
          supervisor.name !== undefined || supervisor.username !== undefined
            ? (supervisor.name ?? supervisor.username ?? null)
            : (ctx.session.user.name ?? null);
        if (input.target.type === "ROLE") {
          assertCanMutateMessagePermissionRole(
            supervisor.role,
            input.target.role,
          );
        } else {
          const target = await assertLiveTargetUser(tx, input.target.userId);
          assertCanMutateTargetUser({
            actorRole: supervisor.role,
            targetRole: target.role,
            action: "change messaging permissions for",
          });
        }
        const before = await tx.messagePermission.findUnique({
          where: { scope },
        });
        if (input.expectedUpdatedAt !== undefined) {
          const actualMs = before?.updatedAt?.getTime() ?? null;
          const expectedMs = input.expectedUpdatedAt?.getTime() ?? null;
          if (actualMs !== expectedMs) staleConflict();
        }
        const groups =
          input.groups === null ? null : [...new Set(input.groups)];
        if (groups === null)
          await tx.messagePermission.deleteMany({ where: { scope } });
        else {
          const nextUpdatedAt = before
            ? new Date(Math.max(Date.now(), before.updatedAt.getTime() + 1))
            : new Date();
          await tx.messagePermission.upsert({
            where: { scope },
            create: { scope, groups, updatedAt: nextUpdatedAt },
            update: { groups, updatedAt: nextUpdatedAt },
          });
        }
        await tx.auditLog.create({
          data: {
            userId: ctx.session.user.id,
            userName: actorName,
            action: "Changed messaging permissions",
            entity: "MessagePermission",
            entityId: scope,
            operation: "messaging.setPermission",
            details: {
              before: before?.groups ?? null,
              after: groups,
              reason: input.reason,
            },
          },
        });
        return { ok: true };
      }),
    ),
  supervision: supervisorProcedure
    .input(
      z.object({
        search: z.string().trim().max(100).default(""),
        page: z.number().int().min(0).max(10000).default(0),
        visibility: z.enum(["ALL", "VISIBLE", "HIDDEN"]).default("ALL"),
        participantId: z.string().optional(),
        conversation: z
          .object({ first: z.string().max(200), second: z.string().max(200) })
          .optional(),
      }),
    )
    .query(async ({ ctx, input }) =>
      inTransaction(
        ctx.db,
        async (tx) => {
          const conditions: Prisma.Sql[] = [Prisma.sql`m.supervisable = true`];
          if (input.visibility === "HIDDEN") {
            conditions.push(Prisma.sql`m."hiddenAt" IS NOT NULL`);
          } else if (input.visibility === "VISIBLE") {
            conditions.push(Prisma.sql`m."hiddenAt" IS NULL`);
          }
          if (input.search) {
            const pattern = `%${input.search.replace(/[!%_]/g, "!$&")}%`;
            // Unaudited supervision never queries m.body; message content requires audited review.
            conditions.push(
              Prisma.sql`(
                EXISTS (
                  SELECT 1 FROM "User" u
                  WHERE (u.id = m."senderId" OR u.id = m."recipientId")
                    AND (u.name ILIKE ${pattern} ESCAPE '!' OR u.username ILIKE ${pattern} ESCAPE '!')
                )
                OR EXISTS (
                  SELECT 1
                  FROM "RetiredHistoryOwnership" rho
                  JOIN "User" src ON src.id = rho."sourceUserId"
                  JOIN "User" rdr ON rdr.id = rho."readerUserId"
                  WHERE rho.state = 'ASSIGNED'
                    AND src."mergedIntoId" IS NOT NULL
                    AND src."recoveryVoidedAt" IS NULL
                    AND rdr."mergedIntoId" IS NULL
                    AND rdr."recoveryVoidedAt" IS NULL
                    AND (rho."sourceUserId" = m."senderId" OR rho."sourceUserId" = m."recipientId")
                    AND (rdr.name ILIKE ${pattern} ESCAPE '!' OR rdr.username ILIKE ${pattern} ESCAPE '!')
                )
              )`,
            );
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
          const rows = await tx.$queryRaw<
            {
              id: string;
              senderId: string;
              recipientId: string;
              createdAt: Date;
              hiddenAt: Date | null;
            }[]
          >(
            Prisma.sql`
              SELECT m.id, m."senderId", m."recipientId", m."createdAt", m."hiddenAt"
              FROM "DirectMessage" m
              WHERE ${Prisma.join(conditions, " AND ")}
              ORDER BY m."createdAt" DESC, m.id DESC
              LIMIT 31 OFFSET ${input.page * 30}
            `,
          );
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
      ),
    ),
  // Opening content is an explicit audited review. It never updates participant readAt.
  review: supervisorProcedure
    .input(z.object({ id: z.string(), reason: reasonInput }))
    .mutation(async ({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        await lockUsernameNamespace(tx);
        await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${ctx.session.user.id} FOR SHARE`;
        const supervisor = await assertLiveSupervisor(tx, ctx.session.user.id);
        const actorName =
          supervisor.name !== undefined || supervisor.username !== undefined
            ? (supervisor.name ?? supervisor.username ?? null)
            : (ctx.session.user.name ?? null);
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
            actorId: ctx.session.user.id,
            messageId: message.id,
            action: "REVIEW",
            reason: input.reason,
          },
        });
        await tx.auditLog.create({
          data: {
            userId: ctx.session.user.id,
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
              actors.find((actor) => actor.id === event.actorId)?.name ??
              actors.find((actor) => actor.id === event.actorId)?.username ??
              event.actorId,
          })),
        };
      }),
    ),
  moderate: supervisorProcedure
    .input(z.object({ id: z.string(), hide: z.boolean(), reason: reasonInput }))
    .mutation(async ({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        await lockUsernameNamespace(tx);
        await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${ctx.session.user.id} FOR SHARE`;
        await lockEntity(tx, `message-moderation:${input.id}`);
        const supervisor = await assertLiveSupervisor(tx, ctx.session.user.id);
        const actorName =
          supervisor.name !== undefined || supervisor.username !== undefined
            ? (supervisor.name ?? supervisor.username ?? null)
            : (ctx.session.user.name ?? null);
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
            actorId: ctx.session.user.id,
            messageId: message.id,
            action,
            reason: input.reason,
          },
        });
        await tx.auditLog.create({
          data: {
            userId: ctx.session.user.id,
            userName: actorName,
            action,
            entity: "DirectMessage",
            entityId: message.id,
            operation: "messaging.moderate",
            details: { reason: input.reason, hidden: input.hide },
          },
        });
        return { ok: true };
      }),
    ),
  restrict: supervisorProcedure
    .input(
      z.object({
        userId: z.string().min(1),
        restricted: z.boolean(),
        reason: reasonInput,
        expectedUpdatedAt: z.coerce.date().nullable().optional(),
        expectedRestricted: z.boolean().optional(),
      }),
    )
    .mutation(async ({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        await lockUsernameNamespace(tx);
        await lockUsersForShare(tx, [ctx.session.user.id, input.userId]);
        await lockEntity(tx, `message-restriction:${input.userId}`);
        const supervisor = await assertLiveSupervisor(tx, ctx.session.user.id);
        const actorName =
          supervisor.name !== undefined || supervisor.username !== undefined
            ? (supervisor.name ?? supervisor.username ?? null)
            : (ctx.session.user.name ?? null);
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
        if ((old?.restricted ?? false) === input.restricted)
          return { ok: true };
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
            actorId: ctx.session.user.id,
            targetUserId: input.userId,
            action,
            reason: input.reason,
          },
        });
        await tx.auditLog.create({
          data: {
            userId: ctx.session.user.id,
            userName: actorName,
            action,
            entity: "MessageRestriction",
            entityId: input.userId,
            operation: "messaging.restrict",
            details: { reason: input.reason, restricted: input.restricted },
          },
        });
        return { ok: true };
      }),
    ),
});
