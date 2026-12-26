import { TRPCError } from "@trpc/server";
import {
  defaultMessageGroups,
  MESSAGE_ROLES,
  type MESSAGE_GROUPS,
} from "~/lib/messaging";
import { lockUsernameNamespace } from "~/server/auth/username-namespace";
import { staleConflict } from "~/server/concurrency";
import { effectiveMessagePermission } from "~/server/messaging-permissions";
import {
  assertCanMutateMessagePermissionRole,
  assertCanMutateTargetUser,
} from "~/server/target-protection";
import {
  inTransaction,
  lockEntity,
  type DomainDb,
  type TransactionDb,
} from "~/server/transactions";

export const RETIRED_OR_VOIDED_ACCOUNT_MESSAGE =
  "Retired or voided accounts cannot be modified.";

export const peopleSelect = {
  id: true,
  name: true,
  username: true,
  role: true,
  mergedIntoId: true,
} as const;

export const personSearch = (search: string) =>
  search
    ? {
        OR: [
          { name: { contains: search, mode: "insensitive" as const } },
          { username: { contains: search, mode: "insensitive" as const } },
        ],
      }
    : {};

export async function lockUsersForShare(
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

export async function assertLiveTargetUser(tx: TransactionDb, userId: string) {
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

export async function assertLiveSupervisor(tx: TransactionDb, actorId: string) {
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

export async function getOwnMessagePermission(db: DomainDb, userId: string) {
  return inTransaction(
    db,
    async (tx) => {
      const { groups, source, restricted } = await effectiveMessagePermission(
        tx,
        userId,
      );
      return { groups, source, restricted };
    },
    { isolationLevel: "RepeatableRead" },
  );
}

export async function listMessageRoleSettings(db: DomainDb) {
  const rows = await db.messagePermission.findMany({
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
}

export async function listPermissionUsers(
  db: DomainDb,
  input: { search: string; page: number },
) {
  const rows = await db.user.findMany({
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
}

export async function getUserMessagePermission(db: DomainDb, userId: string) {
  return inTransaction(
    db,
    async (tx) => {
      const [p, override, restriction] = await Promise.all([
        effectiveMessagePermission(tx, userId),
        tx.messagePermission.findUnique({
          where: { scope: `USER:${userId}` },
          select: { updatedAt: true },
        }),
        tx.messageRestriction.findUnique({
          where: { userId },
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
  );
}

export async function setMessagePermission(
  db: DomainDb,
  actor: { id: string; name?: string | null },
  input: {
    target:
      | { type: "ROLE"; role: (typeof MESSAGE_ROLES)[number] }
      | { type: "USER"; userId: string };
    groups: (typeof MESSAGE_GROUPS)[number][] | null;
    reason: string;
    expectedUpdatedAt?: Date | null;
  },
) {
  return inTransaction(db, async (tx) => {
    const scope =
      input.target.type === "ROLE"
        ? `ROLE:${input.target.role}`
        : `USER:${input.target.userId}`;
    await lockUsernameNamespace(tx);
    await lockUsersForShare(
      tx,
      input.target.type === "USER"
        ? [actor.id, input.target.userId]
        : [actor.id],
    );
    await lockEntity(tx, `message-permission:${scope}`);
    const supervisor = await assertLiveSupervisor(tx, actor.id);
    const actorName =
      supervisor.name !== undefined || supervisor.username !== undefined
        ? (supervisor.name ?? supervisor.username ?? null)
        : (actor.name ?? null);
    if (input.target.type === "ROLE") {
      assertCanMutateMessagePermissionRole(supervisor.role, input.target.role);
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
    const groups = input.groups === null ? null : [...new Set(input.groups)];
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
        userId: actor.id,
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
  });
}
