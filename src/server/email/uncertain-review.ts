import type { Prisma } from "../../../generated/prisma";
import type { db } from "~/server/db";
import { inTransaction, lockEntity, type DomainDb } from "~/server/transactions";

/** Categories whose own admission/retry protocol handles transport retries. */
export const OWNING_DELIVERY_CATEGORIES = [
  "security",
  "request_service",
  "monthly_hours",
  "school_hours",
] as const;

export const UNCERTAIN_REVIEW_BATCH_LIMIT = 100;

/** Canonical Prisma filter for unreviewed email deliveries whose transport outcome is uncertain. */
export function unreviewedUncertainEmailWhere(): Prisma.EmailDeliveryWhereInput {
  return {
    outcomeReviewedAt: null,
    OR: [
      { status: { in: ["UNCERTAIN", "UNCERTAIN_RECOVERY"] } },
      {
        status: { in: ["PENDING", "FAILED"] },
        category: { notIn: [...OWNING_DELIVERY_CATEGORIES] },
        attemptStartedAt: { not: null },
      },
    ],
  };
}

/** Pure mirror of `unreviewedUncertainEmailWhere` for property-based invariant checks. */
export function isUnreviewedUncertainDelivery(row: {
  status: string;
  category: string;
  attemptStartedAt: Date | null;
  outcomeReviewedAt: Date | null;
}): boolean {
  if (row.outcomeReviewedAt !== null) return false;
  if (row.status === "UNCERTAIN" || row.status === "UNCERTAIN_RECOVERY") {
    return true;
  }
  return (
    (row.status === "PENDING" || row.status === "FAILED") &&
    !(OWNING_DELIVERY_CATEGORIES as readonly string[]).includes(row.category) &&
    row.attemptStartedAt !== null
  );
}

/** Deduplicate and bound delivery IDs submitted for review acknowledgement. */
export function normalizeAcknowledgeDeliveryIds(
  ids: readonly string[],
): string[] {
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const raw of ids) {
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    normalized.push(trimmed);
    if (normalized.length >= UNCERTAIN_REVIEW_BATCH_LIMIT) break;
  }
  return normalized;
}

export interface UncertainEmailDeliveryItem {
  id: string;
  category: string;
  preferenceTopic: string | null;
  event: string;
  recipient: string;
  status: string;
  createdAt: Date;
  attemptStartedAt: Date | null;
}

/** Read bounded unreviewed uncertain delivery records for Admin/Head cross-checking
 * against mail-provider logs. Never replays SMTP or mutates queue state. */
export async function listUncertainEmailDeliveries(
  database: Pick<typeof db, "emailDelivery">,
): Promise<{ total: number; items: UncertainEmailDeliveryItem[] }> {
  const where = unreviewedUncertainEmailWhere();
  const [total, items] = await Promise.all([
    database.emailDelivery.count({ where }),
    database.emailDelivery.findMany({
      where,
      orderBy: [
        { attemptStartedAt: { sort: "desc", nulls: "last" } },
        { createdAt: "desc" },
        { id: "desc" },
      ],
      take: UNCERTAIN_REVIEW_BATCH_LIMIT,
      select: {
        id: true,
        category: true,
        preferenceTopic: true,
        event: true,
        recipient: true,
        status: true,
        createdAt: true,
        attemptStartedAt: true,
      },
    }),
  ]);
  return { total, items };
}

/** Mark explicitly inspected uncertain delivery rows as reviewed so the unreviewed
 * warning clears without changing status, enabling SMTP replay, or pruning evidence. */
export async function acknowledgeUncertainEmails(
  database: DomainDb,
  actor: { id: string; name?: string | null },
  rawIds: readonly string[],
): Promise<{ reviewed: number }> {
  const ids = normalizeAcknowledgeDeliveryIds(rawIds);
  if (ids.length === 0) return { reviewed: 0 };

  return inTransaction(database, async (tx) => {
    await lockEntity(tx, "email-notifications-setting");
    const now = new Date();
    const { count: reviewed } = await tx.emailDelivery.updateMany({
      where: {
        id: { in: ids },
        ...unreviewedUncertainEmailWhere(),
      },
      data: {
        outcomeReviewedAt: now,
        outcomeReviewedById: actor.id,
      },
    });
    // Aggregate-only audit evidence commits atomically with the review change;
    // never copy recipient addresses or provider errors into staff-visible logs.
    await tx.auditLog.create({
      data: {
        userId: actor.id,
        userName: actor.name,
        operation: "program.acknowledgeUncertainEmails",
        action: "Acknowledged uncertain email delivery outcomes",
        entity: "EmailDelivery",
        details: { reviewed, requestedCount: ids.length },
      },
    });
    return { reviewed };
  });
}
