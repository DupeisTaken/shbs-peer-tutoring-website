import { TRPCError } from "@trpc/server";
import type { Prisma } from "../../generated/prisma";
import { accountHistoryIds } from "./account-history";
import type { DomainDb } from "./transactions";

/** Original recipients are evidence. An exact reviewed override controls access
 * without rewriting that evidence or revealing other rows of the former reader. */
export async function notificationOwnershipWhere(db: DomainDb, userId: string): Promise<Prisma.NotificationWhereInput> {
  const [family, overrides] = await Promise.all([
    accountHistoryIds(db, userId),
    db.historyRowOwnership.findMany({
      where: { entity: "Notification" },
      select: { recordId: true, readerUserId: true },
    }),
  ]);
  if (!overrides.length) {
    return { userId: { in: family } };
  }
  const overriddenIds = overrides.map((row) => row.recordId);
  const grantedIds = overrides
    .filter((row) => row.readerUserId === userId)
    .map((row) => row.recordId);
  if (!grantedIds.length) {
    return { userId: { in: family }, id: { notIn: overriddenIds } };
  }
  return {
    OR: [
      { userId: { in: family }, id: { notIn: overriddenIds } },
      { id: { in: grantedIds } },
    ],
  };
}

/** Quarantined restrictions retain their original account/email enforcement.
 * Assignment changes only the account projection; the original email remains blocked. */
export async function quarterBlockAccountWhere(db: DomainDb, userId: string): Promise<Prisma.StudentQuarterBlockWhereInput> {
  const [family, overrides] = await Promise.all([
    accountHistoryIds(db, userId),
    db.historyRowOwnership.findMany({
      where: { entity: "StudentQuarterBlock" },
      select: { recordId: true, readerUserId: true, quarantineUserIds: true },
    }),
  ]);
  if (!overrides.length) {
    return { userId: { in: family } };
  }
  const reassignedIds = overrides
    .filter((row) => row.readerUserId !== null)
    .map((row) => row.recordId);
  const directGranted = [
    ...new Set([
      ...overrides
        .filter((row) => row.readerUserId === userId)
        .map((row) => row.recordId),
      ...overrides
        .filter((row) => row.quarantineUserIds.includes(userId))
        .map((row) => row.recordId),
    ]),
  ];
  const baseWhere: Prisma.StudentQuarterBlockWhereInput = reassignedIds.length
    ? { userId: { in: family }, id: { notIn: reassignedIds } }
    : { userId: { in: family } };
  if (!directGranted.length) return baseWhere;
  return {
    OR: [baseWhere, { id: { in: directGranted } }],
  };
}

/** Ordinary provisioning cannot undo a reviewed quarantine or ownership decision.
 * The correction service is the explicit, revision-bound path to change it. */
export async function assertHistoryProfileOwner(db: DomainDb, kind: "TUTOR" | "TUTEE", id: string, userId: string) {
  const row = await db.historyRowOwnership.findUnique({
    where: { entity_recordId: { entity: kind === "TUTOR" ? "Tutor" : "Tutee", recordId: id } },
  });
  if (row && row.readerUserId !== userId)
    throw new TRPCError({ code: "CONFLICT", message: "This original record has a reviewed history-access decision. Review its exact history correction before changing ownership." });
}
