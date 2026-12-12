/** Audit persistence accepts the caller's transaction and never loads undo/web execution. */
import { z } from "zod";
import type { Prisma } from "../../../generated/prisma";
import {
  isSerializationOrSnapshotConflict,
  type TransactionDb,
} from "~/server/transactions";
import { approvalScope, auditActorScope } from "~/server/db-scope";
import { safeAuditSnapshot } from "./evidence";

/** Discriminated union of revert operations. Each is validated again at undo time. */
export const undoSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("subject.restore"),
    payload: z.object({
      id: z.string(),
      name: z.string(),
      baseName: z.string().optional(),
      groupId: z.string().nullable().optional(),
      levelId: z.string().nullable(),
      active: z.boolean(),
    }),
  }),
  z.object({
    kind: z.literal("announcement.restore"),
    payload: z.object({
      id: z.string(),
      title: z.string(),
      body: z.string(),
      pinned: z.boolean(),
      active: z.boolean(),
      createdById: z.string().nullable(),
      createdAt: z.string().optional(),
      audienceRestricted: z.boolean().default(false),
      recipientTutorIds: z.array(z.string()).default([]),
      acks: z
        .array(z.object({ userId: z.string(), ackedAt: z.string() }))
        .optional(),
    }),
  }),
  z.object({
    kind: z.literal("card.review"),
    payload: z.object({
      id: z.string(),
      reviewStatus: z.enum(["PENDING", "VALID", "INVALID"]),
      reviewNote: z.string().nullable(),
      expectedUpdatedAt: z.string().optional(),
      reviewedAt: z.string().nullable().optional(),
      reviewedById: z.string().nullable().optional(),
    }),
  }),
  z.object({
    kind: z.literal("application.status"),
    payload: z.object({
      id: z.string(),
      status: z.enum(["PENDING", "INTERVIEW", "ACCEPTED", "REJECTED"]),
      expectedUpdatedAt: z.string().optional(),
    }),
  }),
  z.object({
    kind: z.literal("tutee.status"),
    payload: z.object({
      id: z.string(),
      status: z.enum(["PENDING", "ACTIVE", "INACTIVE"]),
      expectedUpdatedAt: z.string().optional(),
    }),
  }),
]);

/** Detect PostgreSQL serialization (P2034 / 40001), deadlock (40P01), or username
 * snapshot conflicts so undo error handling never masks them as BAD_REQUEST. */
export function isUndoSerializationOrDeadlockError(
  error: unknown,
  depth = 0,
): boolean {
  if (depth > 10 || !error || typeof error !== "object") return false;
  if (depth === 0 && isSerializationOrSnapshotConflict(error)) return true;
  const value = error as {
    code?: unknown;
    originalCode?: unknown;
    cause?: unknown;
    meta?: unknown;
    driverAdapterError?: unknown;
  };
  if (
    value.code === "P2034" ||
    value.code === "40001" ||
    value.code === "40P01" ||
    value.originalCode === "40001" ||
    value.originalCode === "40P01"
  ) {
    return true;
  }
  return (
    isUndoSerializationOrDeadlockError(value.cause, depth + 1) ||
    isUndoSerializationOrDeadlockError(value.meta, depth + 1) ||
    isUndoSerializationOrDeadlockError(value.driverAdapterError, depth + 1)
  );
}

export type UndoData = z.infer<typeof undoSchema>;

/** Summary columns exposed by `admin.auditLog`. Executable `undoData` and bulk
 * `details` payloads are intentionally omitted from the list read contract. */
export const AUDIT_LOG_SUMMARY_SELECT = {
  id: true,
  createdAt: true,
  userId: true,
  userName: true,
  kind: true,
  operation: true,
  entity: true,
  entityId: true,
  action: true,
  approvalId: true,
  undone: true,
  undoneAt: true,
} as const;

export const SUPERVISION_AUDIT_OPERATIONS = [
  "messaging.review",
  "messaging.moderate",
  "messaging.restrict",
] as const;

export const SUPERVISION_AUDIT_ENTITIES = [
  "MessageModeration",
  "DirectMessage",
  "Message",
  "MessageRestriction",
] as const;

const supervisionOperationSet = new Set<string>(SUPERVISION_AUDIT_OPERATIONS);
const supervisionEntitySet = new Set<string>(SUPERVISION_AUDIT_ENTITIES);

/** NULL-safe Prisma AND filters excluding Admin/Head-only messaging supervision
 * entries without dropping legacy rows whose `operation` column is NULL. */
export const NON_SUPERVISION_AUDIT_FILTERS: Prisma.AuditLogWhereInput[] = [
  {
    OR: [
      { operation: null },
      { operation: { notIn: [...SUPERVISION_AUDIT_OPERATIONS] } },
    ],
  },
  {
    entity: { notIn: [...SUPERVISION_AUDIT_ENTITIES] },
  },
];

function containsSupervisionDetails(details: unknown, depth = 0): boolean {
  if (depth > 8 || !details || typeof details !== "object") return false;
  if (Array.isArray(details)) {
    return details.some((item) => containsSupervisionDetails(item, depth + 1));
  }
  const obj = details as Record<string, unknown>;
  if (typeof obj.entity === "string" && supervisionEntitySet.has(obj.entity)) {
    return true;
  }
  if (
    typeof obj.operation === "string" &&
    supervisionOperationSet.has(obj.operation)
  ) {
    return true;
  }
  if (Array.isArray(obj.changes)) {
    for (const change of obj.changes) {
      if (containsSupervisionDetails(change, depth + 1)) return true;
    }
  }
  if (obj.change && containsSupervisionDetails(obj.change, depth + 1)) {
    return true;
  }
  return false;
}

/** True when an AuditLog row (or its recorded evidence envelope) belongs to
 * Admin/Head-only private message supervision / MessageModeration. */
export function isSupervisionAuditEntry(entry: {
  operation?: string | null;
  entity?: string | null;
  details?: unknown;
}): boolean {
  if (entry.operation && supervisionOperationSet.has(entry.operation)) {
    return true;
  }
  if (entry.entity && supervisionEntitySet.has(entry.entity)) {
    return true;
  }
  return containsSupervisionDetails(entry.details);
}

/** Only active Admin and Head supervisors may read messaging supervision audit entries. */
export function canViewSupervisionAudit(
  role: string | null | undefined,
): boolean {
  return role === "HEAD" || role === "ADMIN";
}

/** Scope an AuditLog `where` filter to exclude messaging supervision entries
 * for non-supervisors while preserving top-level search clauses and NULL operations. */
export function scopeAuditLogWhere(
  baseWhere: Prisma.AuditLogWhereInput,
  allowSupervision: boolean,
): Prisma.AuditLogWhereInput {
  if (allowSupervision) return baseWhere;
  return {
    ...baseWhere,
    AND: [
      ...(baseWhere.AND
        ? Array.isArray(baseWhere.AND)
          ? baseWhere.AND
          : [baseWhere.AND]
        : []),
      ...NON_SUPERVISION_AUDIT_FILTERS,
    ],
  };
}

export interface RecordAuditArgs {
  userId?: string | null;
  userName?: string | null;
  action: string;
  entity: string;
  entityId?: string | null;
  undo?: UndoData;
  operation?: string;
  role?: string;
  before?: unknown;
  after?: unknown;
  originalActionId?: string;
  reason?: string;
  effects?: Prisma.InputJsonValue;
}

export async function recordAudit(
  args: RecordAuditArgs,
  client: TransactionDb,
): Promise<void> {
  const actor = auditActorScope.getStore();
  await client.auditLog.create({
    data: {
      userId: args.userId ?? null,
      userName:
        args.userName ??
        (args.userId && actor?.id === args.userId ? (actor.name ?? null) : null),
      action: args.action,
      entity: args.entity,
      entityId: args.entityId ?? null,
      undoData: args.undo ?? undefined,
      approvalId: approvalScope.getStore(),
      operation: args.operation,
      details: {
        evidenceVersion: 1,
        actorRole: args.userId
          ? (args.role ?? actor?.role ?? "UNKNOWN_LEGACY")
          : "SYSTEM",
        outcome: "APPLIED",
        before: safeAuditSnapshot(args.before, args.entity),
        after: safeAuditSnapshot(args.after, args.entity),
        ...(args.before === undefined && args.after === undefined
          ? {
              detailAvailability:
                "Before/after details were not captured by this writer",
            }
          : {}),
        ...(args.originalActionId
          ? { originalActionId: args.originalActionId }
          : {}),
        ...(args.reason ? { reason: args.reason } : {}),
        ...(args.effects ? { effects: args.effects } : {}),
      },
    },
  });
}
