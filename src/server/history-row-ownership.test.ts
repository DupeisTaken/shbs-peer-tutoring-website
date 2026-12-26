import { afterAll, beforeEach, expect, it } from "vitest";
import { assertIsolatedTestDatabase } from "~/test/database-guard";
import { db } from "./db";
import {
  countOwnedUnreadNotifications,
  listOwnedNotifications,
  notificationOwnershipWhere,
  quarterBlockAccountWhere,
  assertHistoryProfileOwner,
} from "./history-row-ownership";
import { accountPolicyIds } from "./policy-acceptance";
import {
  isNotificationCategory,
  notificationLockFor,
} from "~/lib/notification-categories";
import {
  findStudentQuarterBlock,
  readStudentSignupRestriction,
} from "./student-intake-restriction";
import { resetTestDatabase } from "~/test/db-reset";

assertIsolatedTestDatabase(process.env.DATABASE_URL);

async function clearFixture() {
  await resetTestDatabase(db);
}
beforeEach(async () => {
  await clearFixture();
  await db.user.createMany({ data: ["B", "D", "C", "other"].map((id) => ({ id, email: `${id.toLowerCase()}@example.test`, role: "VIEWER" as const, emailVerifiedAt: new Date("2026-01-01T00:00:00Z") })) });
  await db.user.update({ where: { id: "B" }, data: { mergedIntoId: "D" } });
  await db.notification.createMany({ data: [
    { id: "original-b", userId: "B", title: "Original B notice", body: "Synthetic immutable original recipient" },
    { id: "legacy", userId: "D", title: "Legacy notice", body: "Synthetic recipient rewritten before provenance" },
    { id: "independent-d", userId: "D", title: "Independent D notice" },
    { id: "independent-c", userId: "C", title: "Independent C notice" },
  ] });
  await db.studentQuarterBlock.createMany({ data: [
    { id: "original-block", userId: "B", email: "b@example.test", intakeTermId: "term", legacyTuteeId: "tutee" },
    { id: "legacy-block", userId: "D", email: "legacy@example.test", intakeTermId: "term", legacyTuteeId: "tutee" },
  ] });
  await db.tutor.create({ data: { id: "tutor", englishName: "Original synthetic archive", status: "ARCHIVED" } });
  await db.tutee.create({ data: { id: "tutee", englishName: "Original synthetic learner", status: "INACTIVE" } });
});
afterAll(async () => { await clearFixture(); await db.$disconnect(); });

const notifications = async (userId: string) => (await db.notification.findMany({ where: await notificationOwnershipWhere(db, userId), orderBy: { id: "asc" } })).map((row) => row.id);
const restrictions = async (userId: string) => (await db.studentQuarterBlock.findMany({ where: await quarterBlockAccountWhere(db, userId), orderBy: { id: "asc" } })).map((row) => row.id);

it("resolves unoverridden original notifications through exact history mappings", async () => {
  expect(await notifications("D")).toEqual(["independent-d", "legacy", "original-b"]);
  await db.retiredHistoryOwnership.update({ where: { sourceUserId: "B" }, data: { readerUserId: "C" } });
  expect(await notifications("D")).toEqual(["independent-d", "legacy"]);
  expect(await notifications("C")).toEqual(["independent-c", "original-b"]);
  expect(await notifications("other")).toEqual([]);
});

it("assigns only one explicit legacy notification without rewriting its original evidence", async () => {
  const before = await db.notification.findMany({ orderBy: { id: "asc" } });
  await db.historyRowOwnership.create({ data: { entity: "Notification", recordId: "legacy", readerUserId: "C", receiptId: "synthetic-exact-decision" } });
  expect(await notifications("C")).toEqual(["independent-c", "legacy"]);
  expect(await notifications("D")).toEqual(["independent-d", "original-b"]);
  expect(await db.notification.findMany({ orderBy: { id: "asc" } })).toEqual(before);
});

it("quarantines an exact legacy notification from every private reader with no original-recipient fallback", async () => {
  await db.historyRowOwnership.create({ data: { entity: "Notification", recordId: "legacy", readerUserId: null, receiptId: "synthetic-quarantine" } });
  for (const reader of ["B", "D", "C", "other"]) expect(await notifications(reader)).not.toContain("legacy");
  expect(await db.notification.findUniqueOrThrow({ where: { id: "legacy" } })).toMatchObject({ userId: "D", body: "Synthetic recipient rewritten before provenance", readAt: null });
  expect(await notifications("D")).toContain("independent-d");
});

it("keeps exact row quarantine authoritative after the original actor's reader changes", async () => {
  await db.historyRowOwnership.create({ data: { entity: "Notification", recordId: "original-b", readerUserId: null, receiptId: "synthetic-quarantine" } });
  await db.retiredHistoryOwnership.update({ where: { sourceUserId: "B" }, data: { readerUserId: "C" } });
  expect(await notifications("C")).not.toContain("original-b");
  expect(await notifications("D")).not.toContain("original-b");
  await db.historyRowOwnership.update({ where: { entity_recordId: { entity: "Notification", recordId: "original-b" } }, data: { readerUserId: "D", revision: { increment: 1 } } });
  expect(await notifications("D")).toContain("original-b");
  expect(await notifications("C")).not.toContain("original-b");
});

it("prevents moving an original account's authority primary key to another retired source", async () => {
  await db.user.create({ data: { id: "X", email: "x@example.test", role: "VIEWER", mergedIntoId: "D" } });
  const before = await db.retiredHistoryOwnership.findMany({ orderBy: { sourceUserId: "asc" } });
  await expect(db.retiredHistoryOwnership.update({ where: { sourceUserId: "B" }, data: { sourceUserId: "X" } })).rejects.toThrow("Original history source is immutable");
  expect(await db.retiredHistoryOwnership.findMany({ orderBy: { sourceUserId: "asc" } })).toEqual(before);
});

it.each(["entity", "recordId"] as const)("prevents changing exact row authority %s to bypass quarantine", async (field) => {
  await db.historyRowOwnership.create({ data: { entity: "Notification", recordId: "legacy", readerUserId: null, receiptId: "synthetic-quarantine" } });
  const before = await db.historyRowOwnership.findMany();
  await expect(db.historyRowOwnership.update({ where: { entity_recordId: { entity: "Notification", recordId: "legacy" } }, data: field === "entity" ? { entity: "Tutor" } : { recordId: "independent-d" } })).rejects.toThrow("Original history row identity is immutable");
  await expect(db.historyRowOwnership.delete({ where: { entity_recordId: { entity: "Notification", recordId: "legacy" } } })).rejects.toThrow();
  expect(await db.historyRowOwnership.findMany()).toEqual(before);
  expect(await notifications("D")).not.toContain("legacy");
});

it("assigns the restriction's account projection while retaining the original email prohibition", async () => {
  const before = await db.studentQuarterBlock.findUniqueOrThrow({ where: { id: "legacy-block" } });
  await db.historyRowOwnership.create({ data: { entity: "StudentQuarterBlock", recordId: "legacy-block", readerUserId: "C", receiptId: "synthetic-restriction-assignment" } });
  expect(await restrictions("C")).toEqual(["legacy-block"]);
  expect(await restrictions("D")).toEqual(["original-block"]);
  expect(await db.studentQuarterBlock.findUniqueOrThrow({ where: { email_intakeTermId: { email: "legacy@example.test", intakeTermId: "term" } } })).toEqual(before);
});

it("quarantines restrictions without restoring access to either unresolved recipient", async () => {
  await db.historyRowOwnership.create({ data: { entity: "StudentQuarterBlock", recordId: "legacy-block", readerUserId: null, quarantineUserIds: ["D", "C"], receiptId: "synthetic-restriction-quarantine" } });
  expect(await restrictions("D")).toEqual(["legacy-block", "original-block"]);
  expect(await restrictions("C")).toEqual(["legacy-block"]);
  expect(await restrictions("other")).toEqual([]);
  expect((await db.studentQuarterBlock.findUniqueOrThrow({ where: { id: "legacy-block" } })).email).toBe("legacy@example.test");
});

it("reads the same period restriction through retained account ownership after a primary address changes", async () => {
  await db.user.update({
    where: { id: "D" },
    data: { email: "changed-primary@example.test", role: "STUDENT" },
  });
  expect(await readStudentSignupRestriction(db, "term", "D")).toEqual({
    blocked: true,
    canOpenWorkspace: true,
  });
  expect(await readStudentSignupRestriction(db, "next-term", "D")).toEqual({
    blocked: false,
    canOpenWorkspace: true,
  });
  expect(await readStudentSignupRestriction(db, null, "D")).toEqual({
    blocked: false,
    canOpenWorkspace: true,
  });
  // A primary-address prohibition also remains effective without an account source.
  await db.studentQuarterBlock.create({
    data: { email: "other@example.test", intakeTermId: "term", legacyTuteeId: "tutee" },
  });
  expect(await readStudentSignupRestriction(db, "term", "other")).toEqual({
    blocked: true,
    canOpenWorkspace: false,
  });
});

it("keeps optional alias prohibitions email-specific until a durable account restriction applies", async () => {
  await db.accountEmail.create({
    data: { userId: "C", email: "legacy@example.test", verifiedAt: new Date() },
  });
  expect(await readStudentSignupRestriction(db, "term", "C")).toEqual({
    blocked: false,
    canOpenWorkspace: false,
  });
  const account = await db.user.findUniqueOrThrow({ where: { id: "C" } });
  expect(
    await findStudentQuarterBlock(db, "term", account, "legacy@example.test"),
  ).toEqual({ id: "legacy-block" });
  await db.historyRowOwnership.create({
    data: {
      entity: "StudentQuarterBlock",
      recordId: "legacy-block",
      readerUserId: "C",
      receiptId: "synthetic-entry-restriction",
    },
  });
  expect(await readStudentSignupRestriction(db, "term", "C")).toEqual({
    blocked: true,
    canOpenWorkspace: false,
  });
  expect(await readStudentSignupRestriction(db, "term", "other")).toEqual({
    blocked: false,
    canOpenWorkspace: false,
  });
});

it.each(["TUTOR", "TUTEE"] as const)("blocks ordinary %s provisioning after exact quarantine, including direct ownership inserts", async (kind) => {
  const recordId = kind === "TUTOR" ? "tutor" : "tutee";
  const entity = kind === "TUTOR" ? "Tutor" : "Tutee";
  await db.historyRowOwnership.create({ data: { entity, recordId, readerUserId: null, receiptId: "synthetic-profile-quarantine" } });
  await expect(assertHistoryProfileOwner(db, kind, recordId, "D")).rejects.toMatchObject({ code: "CONFLICT" });
  if (kind === "TUTOR") await expect(db.tutorProfileOwnership.create({ data: { tutorId: recordId, userId: "D" } })).rejects.toThrow();
  else await expect(db.studentProfileOwnership.create({ data: { tuteeId: recordId, userId: "D" } })).rejects.toThrow();
  await expect(db.user.update({ where: { id: "D" }, data: kind === "TUTOR" ? { tutorId: recordId } : { studentId: recordId } })).rejects.toThrow();
  expect(await db.user.findUniqueOrThrow({ where: { id: "D" } })).toMatchObject({ tutorId: null, studentId: null });
  expect(await db.tutorProfileOwnership.count()).toBe(0);
  expect(await db.studentProfileOwnership.count()).toBe(0);
});

it.each(["TUTOR", "TUTEE"] as const)("permits only the exact reviewed %s owner and refuses another live account", async (kind) => {
  const recordId = kind === "TUTOR" ? "tutor" : "tutee";
  const entity = kind === "TUTOR" ? "Tutor" : "Tutee";
  await db.historyRowOwnership.create({ data: { entity, recordId, readerUserId: "C", receiptId: "synthetic-profile-assignment" } });
  await expect(assertHistoryProfileOwner(db, kind, recordId, "C")).resolves.toBeUndefined();
  await expect(assertHistoryProfileOwner(db, kind, recordId, "D")).rejects.toMatchObject({ code: "CONFLICT" });
  if (kind === "TUTOR") {
    await db.tutorProfileOwnership.create({ data: { tutorId: recordId, userId: "C" } });
    await expect(db.tutorProfileOwnership.update({ where: { tutorId: recordId }, data: { userId: "D" } })).rejects.toThrow();
    expect((await db.tutorProfileOwnership.findUniqueOrThrow({ where: { tutorId: recordId } })).userId).toBe("C");
  } else {
    await db.studentProfileOwnership.create({ data: { tuteeId: recordId, userId: "C" } });
    await expect(db.studentProfileOwnership.update({ where: { tuteeId: recordId }, data: { userId: "D" } })).rejects.toThrow();
    expect((await db.studentProfileOwnership.findUniqueOrThrow({ where: { tuteeId: recordId } })).userId).toBe("C");
  }
});

async function legacyUnreadCount(
  userId: string,
  includeMuted = false,
): Promise<number> {
  const settings = includeMuted
    ? null
    : await db.programSettings.findUnique({
        where: { id: "program" },
        select: { notificationLocks: true },
      });
  const muted = includeMuted
    ? []
    : await db.notificationPreference.findMany({
        where: { userId, badgeEnabled: false },
        select: { category: true },
      });
  const mutedCategories = muted
    .filter(
      (row) =>
        !isNotificationCategory(row.category) ||
        !notificationLockFor(settings?.notificationLocks, row.category)
          .badgeLocked,
    )
    .map((row) => row.category);
  return db.notification.count({
    where: {
      AND: [await notificationOwnershipWhere(db, userId)],
      readAt: null,
      recoveryWithdrawnAt: null,
      ...(mutedCategories.length
        ? { category: { notIn: mutedCategories } }
        : {}),
    },
  });
}

async function legacyListIds(userId: string, limit = 30): Promise<string[]> {
  const rows = await db.notification.findMany({
    where: {
      AND: [await notificationOwnershipWhere(db, userId)],
      recoveryWithdrawnAt: null,
    },
    orderBy: { createdAt: "desc" },
    take: limit,
    select: { id: true },
  });
  return rows.map((row) => row.id);
}

it("matches legacy notificationOwnershipWhere parity across unreadCount, list, badge locks, overrides, retired sources, live-reader grants, and >30-row ties", async () => {
  // Seed real category-producing events so the BEFORE INSERT Notification trigger
  // persists the exact categories (`messages`, `reminders`, `tutoring`), then
  // explicitly update `custom-d` to an unrecognized category to exercise the
  // non-recognized-category lock boundary.
  await db.notification.createMany({
    data: [
      {
        id: "msg-d",
        userId: "D",
        title: "Message",
        event: "message_received",
        createdAt: new Date("2026-02-01T00:00:00Z"),
      },
      {
        id: "rem-d",
        userId: "D",
        title: "Reminder",
        event: "tutoring_upcoming",
        createdAt: new Date("2026-02-02T00:00:00Z"),
      },
      {
        id: "custom-d",
        userId: "D",
        title: "Custom",
        createdAt: new Date("2026-02-03T00:00:00Z"),
      },
      {
        id: "read-d",
        userId: "D",
        title: "Already read",
        readAt: new Date("2026-02-04T00:00:00Z"),
        createdAt: new Date("2026-02-04T00:00:00Z"),
      },
      {
        id: "withdrawn-d",
        userId: "D",
        title: "Withdrawn",
        recoveryWithdrawnAt: new Date("2026-02-05T00:00:00Z"),
        createdAt: new Date("2026-02-05T00:00:00Z"),
      },
      {
        id: "tut-b",
        userId: "B",
        title: "Retired tutoring",
        event: "student_assignment_updated",
        createdAt: new Date("2026-02-06T00:00:00Z"),
      },
    ],
  });
  await db.$executeRaw`UPDATE "Notification" SET category = 'legacy_custom' WHERE id = 'custom-d'`;

  const persisted = new Map(
    (
      await db.notification.findMany({
        where: { id: { in: ["msg-d", "rem-d", "custom-d", "tut-b"] } },
        select: { id: true, category: true },
      })
    ).map((row) => [row.id, row.category]),
  );
  expect(persisted.get("msg-d")).toBe("messages");
  expect(persisted.get("rem-d")).toBe("reminders");
  expect(persisted.get("tut-b")).toBe("tutoring");
  expect(persisted.get("custom-d")).toBe("legacy_custom");

  // Explicit override: assign `legacy` to C, quarantine `independent-d`.
  await db.historyRowOwnership.createMany({
    data: [
      {
        entity: "Notification",
        recordId: "legacy",
        readerUserId: "C",
        receiptId: "r1",
      },
      {
        entity: "Notification",
        recordId: "independent-d",
        readerUserId: null,
        receiptId: "r2",
      },
    ],
  });
  // Mute messages, reminders, program, and tutoring for D.
  await db.notificationPreference.createMany({
    data: ["messages", "reminders", "program", "tutoring"].map((category) => ({
      userId: "D",
      category,
      badgeEnabled: false,
    })),
  });

  // Test multiple ProgramSettings.notificationLocks shapes:
  // 1) missing ProgramSettings row
  // 2) valid boolean true on messages (MUST unlock!), string "true" on tutoring (must NOT lock!),
  //    boolean true on reminders (must NOT lock!), boolean true on unknown category (must NOT lock!)
  // 3) malformed non-object JSONB (array)
  const lockScenarios: Array<null | Record<string, unknown> | unknown[]> = [
    null,
    {
      messages: { badgeLocked: true },
      tutoring: { badgeLocked: "true" },
      reminders: { badgeLocked: true },
      legacy_custom: { badgeLocked: true },
    },
    ["not-an-object"],
  ];

  for (const locks of lockScenarios) {
    if (locks === null) {
      await db.programSettings.deleteMany({ where: { id: "program" } });
    } else {
      await db.programSettings.upsert({
        where: { id: "program" },
        create: { id: "program", notificationLocks: locks as never },
        update: { notificationLocks: locks as never },
      });
    }
    // Verify messages is unlocked ONLY in scenario 2 (boolean true), while tutoring ("true") & reminders stay muted.
    if (locks && !Array.isArray(locks) && locks.messages) {
      // D owns unread: original-b (program muted), msg-d (messages locked=counted), rem-d (reminders muted),
      // custom-d (legacy_custom unmuted=counted), tut-b (tutoring muted because string "true" !== true).
      expect(await countOwnedUnreadNotifications(db, "D", { includeMuted: false })).toBe(2);
      expect(await countOwnedUnreadNotifications(db, "D", { includeMuted: true })).toBe(5);
    }
    for (const userId of ["B", "D", "C", "other"]) {
      for (const includeMuted of [false, true]) {
        const fast = await countOwnedUnreadNotifications(db, userId, {
          includeMuted,
        });
        const expected = await legacyUnreadCount(userId, includeMuted);
        expect(typeof fast).toBe("number");
        expect(fast).toBe(expected);
      }
      const fastList = await listOwnedNotifications(db, userId, 30);
      const expectedList = await legacyListIds(userId, 30);
      expect([...fastList.map((row) => row.id)].sort()).toEqual(
        [...expectedList].sort(),
      );
      for (let i = 1; i < fastList.length; i++) {
        const prev = fastList[i - 1]!;
        const curr = fastList[i]!;
        expect(prev.createdAt.getTime()).toBeGreaterThanOrEqual(
          curr.createdAt.getTime(),
        );
        if (prev.createdAt.getTime() === curr.createdAt.getTime()) {
          expect(prev.id > curr.id).toBe(true);
        }
      }
    }
  }

  // Fail closed: explicit HistoryRowOwnership grants created while readers were
  // live must NEVER return rows after the reader is recovery-voided or merged.
  await db.user.createMany({
    data: [
      {
        id: "R_void",
        email: "r-void@example.test",
        role: "VIEWER",
        emailVerifiedAt: new Date("2026-01-01T00:00:00Z"),
      },
      {
        id: "R_merged",
        email: "r-merged@example.test",
        role: "VIEWER",
        emailVerifiedAt: new Date("2026-01-01T00:00:00Z"),
      },
    ],
  });
  await db.notification.create({
    data: {
      id: "grant-target-merged",
      userId: "other",
      title: "Grant target for merged reader",
    },
  });
  await db.historyRowOwnership.createMany({
    data: [
      {
        entity: "Notification",
        recordId: "independent-c",
        readerUserId: "R_void",
        receiptId: "r-stale-void-grant",
      },
      {
        entity: "Notification",
        recordId: "grant-target-merged",
        readerUserId: "R_merged",
        receiptId: "r-stale-merged-grant",
      },
    ],
  });
  expect(await countOwnedUnreadNotifications(db, "R_void", { includeMuted: true })).toBe(1);
  expect(await countOwnedUnreadNotifications(db, "R_merged", { includeMuted: true })).toBe(1);

  await db.user.update({
    where: { id: "R_void" },
    data: { recoveryVoidedAt: new Date("2026-03-01T00:00:00Z") },
  });
  expect(await countOwnedUnreadNotifications(db, "R_void", { includeMuted: true })).toBe(0);
  expect(await listOwnedNotifications(db, "R_void", 30)).toEqual([]);

  await db.user.update({
    where: { id: "R_merged" },
    data: { mergedIntoId: "D" },
  });
  expect(await countOwnedUnreadNotifications(db, "R_merged", { includeMuted: true })).toBe(0);
  expect(await listOwnedNotifications(db, "R_merged", 30)).toEqual([]);

  // Over-30-row cap with equal timestamps across live, retired, and granted branches:
  const tiedAt = new Date(Date.now() + 60_000);
  await db.notification.createMany({
    data: Array.from({ length: 35 }, (_, idx) => ({
      id: `bulk-${String(idx).padStart(2, "0")}`,
      userId: idx % 2 === 0 ? "D" : "B",
      title: `Bulk ${idx}`,
      createdAt: idx < 10 ? tiedAt : new Date(tiedAt.getTime() - idx * 1000),
    })),
  });
  const top30 = await listOwnedNotifications(db, "D", 30);
  expect(top30).toHaveLength(30);
  // All 10 tied rows at `tiedAt` come first in deterministic `id DESC` order.
  expect(top30.slice(0, 10).map((row) => row.id)).toEqual(
    Array.from({ length: 10 }, (_, idx) => `bulk-${String(9 - idx).padStart(2, "0")}`),
  );
});

it("resolves accountPolicyIds via PostgreSQL recursive CTE across multi-hop retirements and corrected ownership", async () => {
  await db.user.createMany({
    data: [
      { id: "hopA", email: "hopa@example.test", role: "VIEWER", emailVerifiedAt: new Date("2026-01-01T00:00:00Z") },
      { id: "hopB", email: "hopb@example.test", role: "VIEWER", emailVerifiedAt: new Date("2026-01-01T00:00:00Z") },
    ],
  });
  // Build genuine 2-hop chain while obeying the live-recipient trigger:
  // first retire hopA -> hopB (while hopB is live), then retire hopB -> D.
  await db.user.update({ where: { id: "hopA" }, data: { mergedIntoId: "hopB" } });
  await db.user.update({ where: { id: "hopB" }, data: { mergedIntoId: "D" } });
  // Ensure RetiredHistoryOwnership rows point at D (upserting over any trigger-created rows).
  await db.retiredHistoryOwnership.upsert({
    where: { sourceUserId: "hopA" },
    create: { sourceUserId: "hopA", readerUserId: "D", state: "ASSIGNED" },
    update: { readerUserId: "D", state: "ASSIGNED" },
  });
  await db.retiredHistoryOwnership.upsert({
    where: { sourceUserId: "hopB" },
    create: { sourceUserId: "hopB", readerUserId: "D", state: "ASSIGNED" },
    update: { readerUserId: "D", state: "ASSIGNED" },
  });
  // hopA (2-hop), hopB (1-hop), and B (1-hop) all terminate at D and are assigned to D -> eligible.
  expect(await accountPolicyIds(db, "D")).toEqual(["D", "B", "hopA", "hopB"]);

  // Reassign hopB's history ownership to C: C sees hopB in history, but hopB's retirement chain
  // still terminates at D (!== C), so C's consent eligibility excludes hopB!
  await db.retiredHistoryOwnership.update({
    where: { sourceUserId: "hopB" },
    data: { readerUserId: "C" },
  });
  expect(await accountPolicyIds(db, "C")).toEqual(["C"]);
  expect(await accountPolicyIds(db, "D")).toEqual(["D", "B", "hopA"]);

  // Retired account itself is never eligible.
  expect(await accountPolicyIds(db, "hopB")).toEqual([]);
});
