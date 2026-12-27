import { TRPCError } from "@trpc/server";
import type { Notification, Prisma } from "../../generated/prisma";
import { notificationCategories } from "~/lib/notification-categories";
import { accountHistoryIds } from "./account-history";
import { isLivePrismaClient } from "./db-scope";
import type { DomainDb } from "./transactions";

/** Recognized notification categories that support admin badge locks (`reminders`
 * never has a badge, matching `notificationLockCategories`). */
const BADGE_LOCKABLE_CATEGORIES = notificationCategories.filter(
  (category) => category !== "reminders",
);

/** Single-query indexed unread notification count matching `accountHistoryIds`,
 * `notificationOwnershipWhere`, and `notificationLockFor` badge-lock precedence.
 * Avoids scanning `HistoryRowOwnership` or issuing multi-query transaction chatter
 * on every header badge poll. */
export async function countOwnedUnreadNotifications(
  db: DomainDb,
  userId: string,
  options?: { includeMuted?: boolean },
): Promise<number> {
  const includeMuted = Boolean(options?.includeMuted);
  const rows = await db.$queryRaw<[{ count: bigint | number | string }]>`
    WITH live_reader AS (
      SELECT u.id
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
    ),
    muted_categories AS (
      SELECT p.category
      FROM "NotificationPreference" p
      WHERE ${includeMuted} = FALSE
        AND p."userId" = ${userId}
        AND p."badgeEnabled" = FALSE
        AND NOT (
          p.category = ANY(${BADGE_LOCKABLE_CATEGORIES}::text[])
          AND EXISTS (
            SELECT 1
            FROM "ProgramSettings" ps
            WHERE ps.id = 'program'
              AND jsonb_typeof(ps."notificationLocks") = 'object'
              AND jsonb_typeof(ps."notificationLocks" -> p.category) = 'object'
              AND (ps."notificationLocks" -> p.category -> 'badgeLocked') = 'true'::jsonb
          )
        )
    ),
    owned_unread AS (
      SELECT n.id
      FROM "Notification" n
      JOIN family f
        ON f."userId" = n."userId"
      WHERE n."readAt" IS NULL
        AND n."recoveryWithdrawnAt" IS NULL
        AND NOT EXISTS (
          SELECT 1
          FROM "HistoryRowOwnership" h
          WHERE h.entity = 'Notification'
            AND h."recordId" = n.id
        )
        AND NOT EXISTS (
          SELECT 1
          FROM muted_categories m
          WHERE m.category = n.category
        )
      UNION ALL
      SELECT n.id
      FROM live_reader lr
      JOIN "HistoryRowOwnership" h
        ON h.entity = 'Notification'
       AND h."readerUserId" = lr.id
      JOIN "Notification" n
        ON n.id = h."recordId"
      WHERE n."readAt" IS NULL
        AND n."recoveryWithdrawnAt" IS NULL
        AND NOT EXISTS (
          SELECT 1
          FROM muted_categories m
          WHERE m.category = n.category
        )
    )
    SELECT COUNT(*) AS count
    FROM owned_unread
  `;
  return Number(rows[0]?.count ?? 0);
}

/** Single-query indexed notification list matching `accountHistoryIds` and
 * `notificationOwnershipWhere` using disjoint index-backed branches instead of
 * scanning all `HistoryRowOwnership` overrides. */
export async function listOwnedNotifications(
  db: DomainDb,
  userId: string,
  limit = 30,
): Promise<Notification[]> {
  return db.$queryRaw<Notification[]>`
    WITH live_reader AS (
      SELECT u.id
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
    ),
    owned_notifications AS (
      SELECT
        ln.id,
        ln."userId",
        ln.title,
        ln.category,
        ln.body,
        ln.event,
        ln.context,
        ln.link,
        ln."inAppOnly",
        ln."readAt",
        ln."createdAt",
        ln."recoveryWithdrawnAt"
      FROM family f
      CROSS JOIN LATERAL (
        SELECT
          n.id,
          n."userId",
          n.title,
          n.category,
          n.body,
          n.event,
          n.context,
          n.link,
          n."inAppOnly",
          n."readAt",
          n."createdAt",
          n."recoveryWithdrawnAt"
        FROM "Notification" n
        WHERE n."userId" = f."userId"
          AND n."recoveryWithdrawnAt" IS NULL
          AND NOT EXISTS (
            SELECT 1
            FROM "HistoryRowOwnership" h
            WHERE h.entity = 'Notification'
              AND h."recordId" = n.id
          )
        ORDER BY n."createdAt" DESC, n.id DESC
        LIMIT ${limit}
      ) ln
      UNION ALL
      (
        SELECT
          n.id,
          n."userId",
          n.title,
          n.category,
          n.body,
          n.event,
          n.context,
          n.link,
          n."inAppOnly",
          n."readAt",
          n."createdAt",
          n."recoveryWithdrawnAt"
        FROM live_reader lr
        JOIN "HistoryRowOwnership" h
          ON h.entity = 'Notification'
         AND h."readerUserId" = lr.id
        JOIN "Notification" n
          ON n.id = h."recordId"
        WHERE n."recoveryWithdrawnAt" IS NULL
        ORDER BY n."createdAt" DESC, n.id DESC
        LIMIT ${limit}
      )
    )
    SELECT
      owned.id,
      owned."userId",
      owned.title,
      owned.category,
      owned.body,
      owned.event,
      owned.context,
      owned.link,
      owned."inAppOnly",
      owned."readAt",
      owned."createdAt",
      owned."recoveryWithdrawnAt"
    FROM owned_notifications owned
    ORDER BY owned."createdAt" DESC, owned.id DESC
    LIMIT ${limit}
  `;
}

/** Original recipients are evidence. An exact reviewed override controls access
 * without rewriting that evidence or revealing other rows of the former reader. */
export async function notificationOwnershipWhere(
  db: DomainDb,
  userId: string,
  options?: { recordId?: string },
): Promise<Prisma.NotificationWhereInput> {
  if (options?.recordId) {
    const recordId = options.recordId;
    const [family, override] = await Promise.all([
      accountHistoryIds(db, userId),
      typeof db.historyRowOwnership.findUnique === "function"
        ? db.historyRowOwnership.findUnique({
            where: {
              entity_recordId: { entity: "Notification", recordId },
            },
            select: { recordId: true, readerUserId: true },
          })
        : db.historyRowOwnership
            .findMany({
              where: { entity: "Notification", recordId },
              select: { recordId: true, readerUserId: true },
            })
            .then((rows) => rows[0] ?? null),
    ]);
    if (!family.length) {
      return { id: { in: [] } };
    }
    if (!override) {
      return { id: recordId, userId: { in: family } };
    }
    return override.readerUserId === userId
      ? { id: recordId }
      : { id: { in: [] } };
  }
  if (isLivePrismaClient(db)) {
    const family = await accountHistoryIds(db, userId);
    if (!family.length) {
      return { id: { in: [] } };
    }
    // Scope override reads to rows granted to `userId` or overriding `family`'s
    // notifications so unrelated HistoryRowOwnership rows are never shipped.
    const overrides = await db.$queryRaw<
      Array<{ recordId: string; granted: boolean }>
    >`
      SELECT
        h."recordId",
        TRUE AS granted
      FROM "HistoryRowOwnership" h
      WHERE h.entity = 'Notification'
        AND h."readerUserId" = ${userId}
      UNION
      SELECT
        h."recordId",
        COALESCE(h."readerUserId" = ${userId}, FALSE) AS granted
      FROM "Notification" n
      JOIN "HistoryRowOwnership" h
        ON h.entity = 'Notification'
       AND h."recordId" = n.id
      WHERE n."userId" = ANY(${family}::text[])
    `;
    if (!overrides.length) {
      return { userId: { in: family } };
    }
    const overriddenIds = overrides.map((row) => row.recordId);
    const grantedIds = overrides
      .filter((row) => row.granted)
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
  const [family, overrides] = await Promise.all([
    accountHistoryIds(db, userId),
    db.historyRowOwnership.findMany({
      where: { entity: "Notification" },
      select: { recordId: true, readerUserId: true },
    }),
  ]);
  if (!family.length) {
    return { id: { in: [] } };
  }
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
