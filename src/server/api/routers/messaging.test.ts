import { afterAll, beforeEach, expect, it, vi } from "vitest";
import type { Session } from "next-auth";
vi.mock("~/server/auth", () => ({ auth: async () => null }));
import { createCaller } from "~/server/api/root";
import { db } from "~/server/db";
import * as notifications from "~/server/notifications/create";
import { lockEntity } from "~/server/transactions";
import { assertIsolatedShippingTestDatabase } from "~/test/database-guard";
import { resetTestDatabase } from "~/test/db-reset";

function caller(id = "head", role: Session["role"] = "HEAD") {
  return createCaller({
    db,
    headers: new Headers(),
    session: {
      user: { id, name: id, email: `${id}@example.test` },
      role,
      tutorId: null,
      expires: "2099-01-01",
    },
  });
}
const send = (
  recipientIds: string[],
  body = "Synthetic private message",
  clientKey = crypto.randomUUID(),
) => ({ recipientIds, body, clientKey, disclosureVersion: 1 as const });
const setGroups = (
  groups: (
    "MANAGEMENT" | "CURRENT_TUTORS" | "PAST_TUTORS" | "SAME_GROUP" | "ALL_USERS"
  )[],
) =>
  caller().messaging.setPermission({
    target: { type: "ROLE", role: "STUDENT" },
    groups,
    reason: "Test role policy",
  });
const contacts = async (id = "alice") =>
  (await caller(id, "STUDENT").messaging.recipients({})).people
    .map((p) => p.id)
    .sort();

beforeEach(async () => {
  assertIsolatedShippingTestDatabase(process.env.DATABASE_URL, ["/shbs_messaging_test"]);
  await resetTestDatabase(db);
  (
    globalThis as { rateLimitStore?: Map<string, unknown> }
  ).rateLimitStore?.clear();
  await db.term.createMany({
    data: [
      {
        id: "current",
        schoolYear: "26-27",
        quarter: "Q1",
        name: "Current",
        active: true,
      },
      { id: "past", schoolYear: "25-26", quarter: "Q4", name: "Past" },
    ],
  });
  for (const id of ["current-tutor", "past-tutor", "unrelated-tutor"])
    await db.tutor.create({
      data: { id, englishName: id, username: id, email: `${id}@example.test` },
    });
  await db.tutee.createMany({
    data: ["alice-profile", "alice-old", "bob-profile", "other-profile"].map(
      (id) => ({ id, englishName: id }),
    ),
  });
  await db.user.createMany({
    data: [
      ...(["head", "admin", "coordinator", "viewer", "crew"] as const).map(
        (id) => ({
          id,
          name: id,
          username: id,
          email: `${id}@example.test`,
          emailVerifiedAt: new Date(),
          role: id.toUpperCase() as Session["role"],
        }),
      ),
      ...["current-tutor", "past-tutor", "unrelated-tutor"].map((id) => ({
        id,
        name: id,
        username: id,
        email: `${id}-account@example.test`,
        emailVerifiedAt: new Date(),
        role: "TUTOR" as const,
        tutorId: id,
      })),
      ...["alice", "bob", "other"].map((id) => ({
        id,
        name: "Same Name",
        username: id,
        email: `${id}@example.test`,
        emailVerifiedAt: new Date(),
        role: "STUDENT" as const,
        tuteeMember: true,
        studentId: `${id}-profile`,
      })),
    ],
  });
  await db.studentProfileOwnership.create({
    data: { userId: "alice", tuteeId: "alice-old" },
  });
  for (const [id, tutorId, termId, tutees, dayOfWeek] of [
    ["group", "current-tutor", "current", ["alice-profile", "bob-profile"], 1],
    ["old-group", "past-tutor", "past", ["alice-old"], 2],
    ["other-group", "unrelated-tutor", "current", ["other-profile"], 3],
  ] as const)
    await db.pairing.create({
      data: {
      scheduleConfirmed: true,
        id,
        tutorId,
        termId,
        subject: "Math",
        dayOfWeek,
        startMin: 900,
        endMin: 960,
        tutees: { create: tutees.map((tuteeId) => ({ tuteeId })) },
      },
    });
});
afterAll(async () => db.$disconnect());

it("preserves defaults, applies unions and makes a user override replace its role", async () => {
  expect(await contacts()).toEqual(["admin", "coordinator", "head"]);
  await setGroups(["CURRENT_TUTORS", "SAME_GROUP", "MANAGEMENT"]);
  expect(await contacts()).toEqual([
    "admin",
    "bob",
    "coordinator",
    "current-tutor",
    "head",
  ]);
  await caller().messaging.setPermission({
    target: { type: "USER", userId: "alice" },
    groups: [],
    reason: "Explicit empty override",
  });
  expect(await contacts()).toEqual([]);
  expect(
    await caller().messaging.userPermission({ userId: "alice" }),
  ).toMatchObject({ source: "USER", groups: [] });
  await caller().messaging.setPermission({
    target: { type: "USER", userId: "alice" },
    groups: null,
    reason: "Restore role inheritance",
  });
  expect(await contacts()).toContain("bob");
  expect(
    await caller().messaging.userPermission({ userId: "alice" }),
  ).toMatchObject({ source: "ROLE" });
});
it.each([
  ["MANAGEMENT", ["admin", "coordinator", "head"]],
  ["CURRENT_TUTORS", ["current-tutor"]],
  ["PAST_TUTORS", ["past-tutor"]],
  ["SAME_GROUP", ["bob"]],
] as const)(
  "scopes %s to actual account relationships",
  async (group, expected) => {
    await setGroups([group]);
    expect(await contacts()).toEqual(expected);
  },
);
it("retains past assignment evidence through roster deletion and tutor replacement", async () => {
  await db.pairingTutee.delete({
    where: {
      pairingId_tuteeId: { pairingId: "group", tuteeId: "alice-profile" },
    },
  });
  await db.pairing.delete({ where: { id: "old-group" } });
  await setGroups(["PAST_TUTORS"]);
  expect(await contacts()).toEqual(["current-tutor", "past-tutor"]);
  await db.pairingTutee.create({
    data: { pairingId: "group", tuteeId: "alice-profile" },
  });
  await db.pairing.update({
    where: { id: "group" },
    data: { tutorId: "unrelated-tutor" },
  });
  await setGroups(["CURRENT_TUTORS"]);
  expect(await contacts()).toEqual(["unrelated-tutor"]);
  await setGroups(["PAST_TUTORS"]);
  expect(await contacts()).toEqual(["current-tutor", "past-tutor"]);
});
it("does not confuse a shared timetable or term with the same scheduled group", async () => {
  await db.pairing.update({
    where: { id: "other-group" },
    data: { dayOfWeek: 1 },
  });
  await setGroups(["SAME_GROUP"]);
  expect(await contacts()).toEqual(["bob"]);
  await expect(
    caller("alice").messaging.send(send(["other"])),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
});
it("rechecks role, suspension and assignment revocations after search; history remains readable", async () => {
  await setGroups(["SAME_GROUP"]);
  const alice = caller("alice", "STUDENT");
  await alice.messaging.send(send(["bob"]));
  await db.pairingTutee.delete({
    where: {
      pairingId_tuteeId: { pairingId: "group", tuteeId: "bob-profile" },
    },
  });
  await expect(alice.messaging.send(send(["bob"]))).rejects.toMatchObject({
    code: "FORBIDDEN",
  });
  expect(await caller("bob", "STUDENT").messaging.inbox({})).toMatchObject([
    { canReply: false },
  ]);
  await db.user.update({
    where: { id: "alice" },
    data: { role: "VIEWER", tuteeMember: false },
  });
  expect(await contacts()).toEqual(["admin", "coordinator", "head"]);
  await db.user.update({
    where: { id: "head" },
    data: { suspendedAt: new Date() },
  });
  expect(await contacts()).not.toContain("head");
  await expect(alice.messaging.send(send(["head"]))).rejects.toMatchObject({
    code: "FORBIDDEN",
  });
  await db.user.update({
    where: { id: "alice" },
    data: { suspendedAt: new Date() },
  });
  await expect(alice.messaging.inbox({})).rejects.toMatchObject({
    code: "FORBIDDEN",
  });
});
it("paginates beyond fifty and exposes only allowed public identities, including duplicate names", async () => {
  await db.user.createMany({
    data: Array.from({ length: 55 }, (_, i) => ({
      id: `extra-${i}`,
      name: "Duplicate",
      username: `extra-${String(i).padStart(2, "0")}`,
      email: `extra-${i}@example.test`,
      role: "STUDENT",
    })),
  });
  const first = await caller().messaging.recipients({ search: "Duplicate" });
  const second = await caller().messaging.recipients({
    search: "Duplicate",
    page: 1,
  });
  expect(first.people).toHaveLength(50);
  expect(first.more).toBe(true);
  expect(second.people).toHaveLength(5);
  expect(second.more).toBe(false);
  expect(
    new Set([...first.people, ...second.people].map((p) => p.id)).size,
  ).toBe(55);
  expect(first.people[0]).not.toHaveProperty("email");
  expect(
    (await caller("alice").messaging.recipients({ search: "extra" })).people,
  ).toEqual([]);
  expect(
    (await caller().messaging.recipients({ search: "extra-01" })).people,
  ).toHaveLength(1);
});
it("validates the whole batch before sending and deduplicates private deliveries and retries", async () => {
  await setGroups(["MANAGEMENT"]);
  const alice = caller("alice", "STUDENT");
  await expect(
    alice.messaging.send(send(["head", "other"])),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  expect(await db.directMessage.count()).toBe(0);
  expect(await db.messageBatch.count()).toBe(0);
  const input = send(["admin", "head", "admin"]);
  await Promise.all([
    alice.messaging.send(input),
    alice.messaging.send({ ...input, recipientIds: ["head", "admin"] }),
  ]);
  expect(await db.directMessage.count()).toBe(2);
  expect(await db.notification.count()).toBe(2);
  const headInbox = await caller().messaging.inbox({});
  expect(headInbox).toHaveLength(1);
  expect(JSON.stringify(headInbox)).not.toContain('"recipientId":"admin"');
  expect(headInbox[0]).not.toHaveProperty("clientKey");
  await caller("admin", "ADMIN").messaging.send(
    send(["alice"], "Administrator reply only"),
  );
  expect(await caller().messaging.inbox({})).toHaveLength(1);
  expect(await caller("other").messaging.inbox({})).toEqual([]);
  await setGroups([]);
  expect(await alice.messaging.send(input)).toMatchObject({ count: 2 }); // receipt replay sends nothing
  await expect(
    alice.messaging.send({ ...input, body: "Changed body" }),
  ).rejects.toMatchObject({ code: "CONFLICT" });
  expect(await db.directMessage.count()).toBe(3);
  expect(
    (
      await db.notification.findMany({
        where: { userId: { in: ["head", "admin"] } },
      })
    ).every((n) => n.body === null && n.link === "/messages"),
  ).toBe(true);
});
it("rolls back the batch and its receipt on notification failure so the same retry can deliver once", async () => {
  const input = send(["alice", "bob"]);
  const notify = vi
    .spyOn(notifications, "notifyUsers")
    .mockRejectedValueOnce(new Error("Synthetic notification failure"));
  try {
    await expect(caller().messaging.send(input)).rejects.toThrow(
      "Synthetic notification failure",
    );
    expect(await db.directMessage.count()).toBe(0);
    expect(await db.messageBatch.count()).toBe(0);
    expect(await db.notification.count()).toBe(0);
  } finally {
    notify.mockRestore();
  }
  await caller().messaging.send(input);
  await caller().messaging.send(input);
  expect(await db.directMessage.count()).toBe(2);
  expect(await db.notification.count()).toBe(2);
});
it("bounds batch size and counts deliveries across batches", async () => {
  await expect(
    caller().messaging.send(send(Array.from({ length: 21 }, () => "alice"))),
  ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  await db.directMessage.createMany({
    data: Array.from({ length: 100 }, (_, i) => ({
      senderId: "head",
      recipientId: "alice",
      clientKey: `quota-${i}`,
      body: "Synthetic",
    })),
  });
  await expect(caller().messaging.send(send(["bob"]))).rejects.toMatchObject({
    code: "TOO_MANY_REQUESTS",
  });
});
it("keeps old-writer inserts private and permits old delivery retries without retroactive supervision", async () => {
  const key = crypto.randomUUID();
  const legacy = await db.directMessage.create({
    data: {
      senderId: "head",
      recipientId: "alice",
      clientKey: key,
      body: "legacy-private-marker",
    },
  });
  expect(legacy.supervisable).toBe(false);
  await caller().messaging.send({
    recipientId: "alice",
    body: legacy.body,
    clientKey: key,
  });
  expect(await db.directMessage.count()).toBe(1);
  await expect(
    caller().messaging.send({
      recipientId: "alice",
      body: "Fresh legacy UI",
      clientKey: crypto.randomUUID(),
    }),
  ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  expect(
    (await caller().messaging.supervision({ search: "legacy-private-marker" }))
      .rows,
  ).toEqual([]);
  expect(
    (await caller().messaging.supervision({ participantId: "alice" })).rows,
  ).toEqual([]);
  await expect(
    caller().messaging.review({ id: legacy.id, reason: "Attempt old review" }),
  ).rejects.toMatchObject({ code: "NOT_FOUND" });
  await expect(
    caller().messaging.moderate({
      id: legacy.id,
      hide: true,
      reason: "Attempt old moderation",
    }),
  ).rejects.toMatchObject({ code: "NOT_FOUND" });
  expect(await caller("alice").messaging.inbox({})).toMatchObject([
    { body: legacy.body, supervisable: false },
  ]);
});
it.each(["coordinator", "alice", "current-tutor", "viewer", "crew"])(
  "rejects supervision and permission changes from %s even with a stale HEAD session",
  async (id) => {
    const c = caller(id);
    await expect(c.messaging.supervision({})).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    await expect(
      c.messaging.review({ id: "unknown", reason: "Unauthorized review" }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      c.messaging.moderate({
        id: "unknown",
        hide: true,
        reason: "Unauthorized moderation",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      c.messaging.restrict({
        userId: "alice",
        restricted: true,
        reason: "Unauthorized restriction",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      c.messaging.setPermission({
        target: { type: "ROLE", role: "STUDENT" },
        groups: ["ALL_USERS"],
        reason: "Unauthorized settings",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  },
);
it("audits inspection and reversible moderation without touching participant read state", async () => {
  await caller("coordinator", "COORDINATOR").messaging.send(send(["alice"]));
  const message = await db.directMessage.findFirstOrThrow();
  const supervisor = caller("admin", "ADMIN");
  // Unaudited supervision search matches participant identity only, never message body.
  expect(
    (await supervisor.messaging.supervision({ search: "Synthetic" })).rows,
  ).toHaveLength(0);
  expect(
    (await supervisor.messaging.supervision({ search: "coordinator" })).rows,
  ).toHaveLength(1);
  expect(
    (await supervisor.messaging.supervision({ search: "alice" })).rows,
  ).toHaveLength(1);
  expect(
    (await supervisor.messaging.supervision({})).rows[0],
  ).not.toHaveProperty("body");
  expect(
    await supervisor.messaging.review({
      id: message.id,
      reason: "Review reported concern",
    }),
  ).toMatchObject({ body: message.body });
  await supervisor.messaging.markRead({ id: message.id });
  expect(
    (await db.directMessage.findUniqueOrThrow({ where: { id: message.id } }))
      .readAt,
  ).toBeNull();
  const hide = {
    id: message.id,
    hide: true,
    reason: "Inappropriate content confirmed",
  };
  await supervisor.messaging.moderate(hide);
  await supervisor.messaging.moderate(hide);
  expect(await db.messageModeration.count({ where: { action: "HIDE" } })).toBe(
    1,
  );
  expect(await caller("alice").messaging.inbox({})).toMatchObject([
    { body: null },
  ]);
  expect(
    (
      await supervisor.messaging.review({
        id: message.id,
        reason: "Verify retained evidence",
      })
    ).body,
  ).toBe(message.body);
  await supervisor.messaging.moderate({
    ...hide,
    hide: false,
    reason: "Restore after reconsideration",
  });
  expect(await db.approvalRequest.count()).toBe(0);
  expect(await db.messageModeration.count({ where: { action: "RESTORE" } })).toBe(1);
  expect(await caller("alice").messaging.inbox({})).toMatchObject([
    { body: message.body },
  ]);
  await caller("alice").messaging.markRead({ id: message.id });
  expect(
    (await db.directMessage.findUniqueOrThrow({ where: { id: message.id } }))
      .readAt,
  ).not.toBeNull();
  expect(
    await db.auditLog.count({
      where: { operation: "messaging.moderate", entity: "DirectMessage" },
    }),
  ).toBe(2);
  expect(JSON.stringify(await db.auditLog.findMany())).not.toContain(
    message.body,
  );
});
it("restricts messaging separately from historical reading and restores permissions with evidence", async () => {
  await caller().messaging.send(send(["alice"]));
  const input = {
    userId: "alice",
    restricted: true,
    reason: "Repeated misuse confirmed",
  };
  await caller().messaging.restrict(input);
  await caller().messaging.restrict(input);
  expect(
    await db.messageModeration.count({ where: { action: "RESTRICT" } }),
  ).toBe(1);
  expect(await contacts()).toEqual([]);
  expect(
    (await caller().messaging.recipients({ search: "alice" })).people,
  ).toEqual([]);
  expect(await caller("alice").messaging.inbox({})).toHaveLength(1);
  await expect(
    caller("alice").messaging.send(send(["head"])),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
  await caller().messaging.restrict({
    ...input,
    restricted: false,
    reason: "Restriction reviewed and lifted",
  });
  expect(await contacts()).toContain("head");
});
it("filters both directions of one conversation without sibling deliveries or legacy messages", async () => {
  await caller().messaging.send(send(["alice", "bob"]));
  await caller("alice").messaging.send(send(["head"]));
  await caller("admin").messaging.send(send(["alice"]));
  await db.directMessage.create({
    data: {
      senderId: "head",
      recipientId: "alice",
      body: "Historical context remains private",
      clientKey: crypto.randomUUID(),
    },
  });
  const result = await caller("admin").messaging.supervision({
    conversation: { first: "head", second: "alice" },
  });
  expect(result.rows).toHaveLength(2);
  expect(
    result.rows.map((r) => `${r.senderId}:${r.recipientId}`).sort(),
  ).toEqual(["alice:head", "head:alice"]);
});
it("uses retained explicit student ownership across intake pointers, never matching emails", async () => {
  await db.studentProfileOwnership.create({
    data: { userId: "alice", tuteeId: "alice-profile" },
  });
  await db.user.update({ where: { id: "alice" }, data: { studentId: null } });
  await setGroups(["CURRENT_TUTORS", "PAST_TUTORS"]);
  expect(await contacts()).toEqual(["current-tutor", "past-tutor"]);
  await db.tutee.update({
    where: { id: "alice-profile" },
    data: { email: "other@example.test" },
  });
  expect(await contacts("other")).toEqual(["unrelated-tutor"]);
});

it("#1175: eliminates unaudited message body search oracle in supervision and requires audited review", async () => {
  await caller("coordinator", "COORDINATOR").messaging.send(
    send(["alice"], "Confidential token XYZZY-9911"),
  );
  const message = await db.directMessage.findFirstOrThrow();
  const supervisor = caller("admin", "ADMIN");

  expect(
    (await supervisor.messaging.supervision({ search: "XYZZY-9911" })).rows,
  ).toEqual([]);
  expect(
    (await supervisor.messaging.supervision({ search: "XYZZY" })).rows,
  ).toEqual([]);
  expect(
    (await supervisor.messaging.supervision({ search: "Confidential" })).rows,
  ).toEqual([]);
  // Undisclosed email addresses are not searchable in supervision either.
  expect(
    (await supervisor.messaging.supervision({ search: "alice@example.test" }))
      .rows,
  ).toEqual([]);

  const byName = await supervisor.messaging.supervision({ search: "Same Name" });
  expect(byName.rows).toHaveLength(1);
  expect(byName.rows[0]).not.toHaveProperty("body");
  const byUsername = await supervisor.messaging.supervision({ search: "alice" });
  expect(byUsername.rows).toHaveLength(1);
  expect(byUsername.rows[0]).not.toHaveProperty("body");

  expect(
    await db.messageModeration.count({ where: { action: "REVIEW" } }),
  ).toBe(0);
  expect(
    await db.auditLog.count({
      where: { operation: "messaging.review", entity: "Message" },
    }),
  ).toBe(0);

  const reviewed = await supervisor.messaging.review({
    id: message.id,
    reason: "Audited review of reported message",
  });
  expect(reviewed.body).toBe("Confidential token XYZZY-9911");
  expect(
    await db.messageModeration.count({ where: { action: "REVIEW" } }),
  ).toBe(1);
  expect(
    await db.auditLog.count({
      where: { operation: "messaging.review", entity: "Message" },
    }),
  ).toBe(1);
});

it.each([
  ["retired (mergedIntoId)", { mergedIntoId: "bob" }],
  ["recovery-voided", { recoveryVoidedAt: new Date("2026-02-01T00:00:00Z") }],
] as const)(
  "#1177: rejects %s target accounts in userPermission, setPermission and restrict",
  async (_label, update) => {
    await db.user.update({ where: { id: "alice" }, data: update });
    await expect(
      caller().messaging.userPermission({ userId: "alice" }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      message: "Retired or voided accounts cannot be modified.",
    });
    await expect(
      caller().messaging.setPermission({
        target: { type: "USER", userId: "alice" },
        groups: ["MANAGEMENT"],
        reason: "Attempt override on retired account",
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      message: "Retired or voided accounts cannot be modified.",
    });
    await expect(
      caller().messaging.restrict({
        userId: "alice",
        restricted: true,
        reason: "Attempt restrict on retired account",
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      message: "Retired or voided accounts cannot be modified.",
    });
    expect(
      await db.messagePermission.count({ where: { scope: "USER:alice" } }),
    ).toBe(0);
    expect(
      await db.messageRestriction.count({ where: { userId: "alice" } }),
    ).toBe(0);
    expect(await db.messageModeration.count()).toBe(0);
    expect(
      await db.auditLog.count({
        where: {
          entity: { in: ["MessagePermission", "MessageRestriction"] },
        },
      }),
    ).toBe(0);
    expect(
      await db.auditLog.count({ where: { kind: { not: "ATTEMPT" } } }),
    ).toBe(0);
  },
);

it("#1177: enforces optimistic concurrency on messaging.restrict with independent restrictionUpdatedAt", async () => {
  const initial = await caller().messaging.userPermission({ userId: "alice" });
  expect(initial).toMatchObject({
    restricted: false,
    restrictionUpdatedAt: null,
    updatedAt: null,
  });

  // Changing MessagePermission updates updatedAt without touching restrictionUpdatedAt.
  await caller().messaging.setPermission({
    target: { type: "USER", userId: "alice" },
    groups: ["MANAGEMENT"],
    reason: "Set user override",
    expectedUpdatedAt: null,
  });
  const afterPerm = await caller().messaging.userPermission({
    userId: "alice",
  });
  expect(afterPerm.updatedAt).toBeInstanceOf(Date);
  expect(afterPerm.restrictionUpdatedAt).toBeNull();

  // First-time restrict succeeds with expectedUpdatedAt: null and expectedRestricted: false.
  await caller().messaging.restrict({
    userId: "alice",
    restricted: true,
    reason: "Initial restriction",
    expectedUpdatedAt: null,
    expectedRestricted: false,
  });
  const afterRestrict = await caller().messaging.userPermission({
    userId: "alice",
  });
  expect(afterRestrict.restricted).toBe(true);
  expect(afterRestrict.restrictionUpdatedAt).toBeInstanceOf(Date);
  expect(afterRestrict.updatedAt?.getTime()).toBe(
    afterPerm.updatedAt?.getTime(),
  );

  // Stale concurrent supervisor trying the same target state still gets CONFLICT (never silent no-op).
  await expect(
    caller("admin", "ADMIN").messaging.restrict({
      userId: "alice",
      restricted: true,
      reason: "Stale concurrent restrict",
      expectedUpdatedAt: null,
    }),
  ).rejects.toMatchObject({ code: "CONFLICT" });
  await expect(
    caller("admin", "ADMIN").messaging.restrict({
      userId: "alice",
      restricted: false,
      reason: "Stale expectedRestricted mismatch",
      expectedRestricted: false,
    }),
  ).rejects.toMatchObject({ code: "CONFLICT" });

  // Unrestrict -> re-restrict advances restrictionUpdatedAt strictly so A->B->A stale callers fail.
  await caller().messaging.restrict({
    userId: "alice",
    restricted: false,
    reason: "Lift restriction",
    expectedUpdatedAt: afterRestrict.restrictionUpdatedAt,
    expectedRestricted: true,
  });
  const afterUnrestrict = await caller().messaging.userPermission({
    userId: "alice",
  });
  expect(afterUnrestrict.restricted).toBe(false);
  expect(afterUnrestrict.restrictionUpdatedAt!.getTime()).toBeGreaterThan(
    afterRestrict.restrictionUpdatedAt!.getTime(),
  );

  await caller().messaging.restrict({
    userId: "alice",
    restricted: true,
    reason: "Re-apply restriction",
    expectedUpdatedAt: afterUnrestrict.restrictionUpdatedAt,
  });
  const afterReRestrict = await caller().messaging.userPermission({
    userId: "alice",
  });
  expect(afterReRestrict.restrictionUpdatedAt!.getTime()).toBeGreaterThan(
    afterUnrestrict.restrictionUpdatedAt!.getTime(),
  );

  // Stale token from the earlier restricted state rejects even though restricted is true again.
  await expect(
    caller("admin", "ADMIN").messaging.restrict({
      userId: "alice",
      restricted: false,
      reason: "Stale A-B-A unrestrict",
      expectedUpdatedAt: afterRestrict.restrictionUpdatedAt,
    }),
  ).rejects.toMatchObject({ code: "CONFLICT" });
  await expect(
    caller("admin", "ADMIN").messaging.restrict({
      userId: "alice",
      restricted: true,
      reason: "Stale A-B-A same-state restrict",
      expectedUpdatedAt: afterRestrict.restrictionUpdatedAt,
    }),
  ).rejects.toMatchObject({ code: "CONFLICT" });
});

it("#1177: acquires sorted actor+target User locks in setPermission/restrict and lockUsernameNamespace in non-cohort send", async () => {
  await db.user.create({
    data: {
      id: "admin-peer",
      name: "Admin Peer",
      email: "admin-peer@example.test",
      emailVerifiedAt: new Date(),
      role: "ADMIN",
    },
  });
  // Opposing actor/target order concurrently must not deadlock (between peer ADMINs,
  // preserving HEAD target protection).
  await expect(
    Promise.all([
      caller("admin", "ADMIN").messaging.restrict({
        userId: "admin-peer",
        restricted: true,
        reason: "Concurrent opposing restrict",
      }),
      caller("admin-peer", "ADMIN").messaging.setPermission({
        target: { type: "USER", userId: "admin" },
        groups: ["ALL_USERS"],
        reason: "Concurrent opposing permission",
      }),
    ]),
  ).resolves.toEqual([{ ok: true }, { ok: true }]);

  // Hold a FOR UPDATE lock on alice while retiring her; concurrent restrict and
  // setPermission must wait on the User row lock and then reject the retired state.
  let releaseRowLock!: () => void;
  let rowLockAcquired!: () => void;
  const rowLockReady = new Promise<void>((resolve) => {
    rowLockAcquired = resolve;
  });
  const holdRetirement = db.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM "User" WHERE id = 'alice' FOR UPDATE`;
    rowLockAcquired();
    await new Promise<void>((resolve) => {
      releaseRowLock = resolve;
    });
    await tx.user.update({
      where: { id: "alice" },
      data: { mergedIntoId: "bob" },
    });
  });
  await rowLockReady;

  let restrictSettled = false;
  let permSettled = false;
  const racingRestrict = caller()
    .messaging.restrict({
      userId: "alice",
      restricted: true,
      reason: "Racing with retirement",
    })
    .then(
      () => {
        restrictSettled = true;
        return null;
      },
      (err: unknown) => {
        restrictSettled = true;
        return err;
      },
    );
  const racingPerm = caller()
    .messaging.setPermission({
      target: { type: "USER", userId: "alice" },
      groups: ["MANAGEMENT"],
      reason: "Racing with retirement",
    })
    .then(
      () => {
        permSettled = true;
        return null;
      },
      (err: unknown) => {
        permSettled = true;
        return err;
      },
    );

  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(restrictSettled).toBe(false);
  expect(permSettled).toBe(false);

  releaseRowLock();
  await holdRetirement;
  expect(await racingRestrict).toMatchObject({
    code: "CONFLICT",
    message: "Retired or voided accounts cannot be modified.",
  });
  expect(await racingPerm).toMatchObject({
    code: "CONFLICT",
    message: "Retired or voided accounts cannot be modified.",
  });
  expect(
    await db.messageRestriction.count({ where: { userId: "alice" } }),
  ).toBe(0);
  expect(
    await db.messagePermission.count({ where: { scope: "USER:alice" } }),
  ).toBe(0);

  // Non-cohort messaging.send must acquire lockUsernameNamespace(tx) before proceeding.
  let releaseNamespace!: () => void;
  let namespaceAcquired!: () => void;
  const namespaceReady = new Promise<void>((resolve) => {
    namespaceAcquired = resolve;
  });
  const holdNamespace = db.$transaction(async (tx) => {
    await lockEntity(tx, "identity:username-namespace");
    namespaceAcquired();
    await new Promise<void>((resolve) => {
      releaseNamespace = resolve;
    });
  });
  await namespaceReady;

  let sendSettled = false;
  const racingSend = caller("head", "HEAD")
    .messaging.send(send(["bob"]))
    .finally(() => {
      sendSettled = true;
    });
  await new Promise((resolve) => setTimeout(resolve, 100));
  expect(sendSettled).toBe(false);
  releaseNamespace();
  await holdNamespace;
  await expect(racingSend).resolves.toMatchObject({ ok: true, count: 1 });
});
