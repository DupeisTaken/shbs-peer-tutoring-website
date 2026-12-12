import { randomUUID } from "node:crypto";
import { afterAll, beforeEach, expect, it, vi } from "vitest";
import type { Session } from "next-auth";
import { assertIsolatedTestDatabase } from "~/test/database-guard";
vi.mock("~/server/auth", () => ({ auth: async () => null }));
import { createCaller } from "~/server/api/root";
import { db } from "~/server/db";
import { currentPolicy } from "~/server/policy-acceptance";
import { ensureSessionPlanningWindow } from "~/server/session-planning";
import { resetTestDatabase } from "~/test/db-reset";

assertIsolatedTestDatabase(process.env.DATABASE_URL);

async function caller(id: string, role: Session["role"] = "ADMIN") {
  const account = await db.user.findUniqueOrThrow({ where: { id }, select: { historyAccessRevision: true } });
  return createCaller({ db, headers: new Headers(), session: {
    user: { id, name: `Synthetic ${id}`, email: `${id}@example.test` },
    role, tutorId: null, expires: "2099-01-01", historyAccessRevision: account.historyAccessRevision,
  } });
}

async function clearFixture() {
  await resetTestDatabase(db);
}

async function assign(sourceUserId: string, readerUserId: string | null) {
  const state = readerUserId ? "ASSIGNED" : "QUARANTINED";
  await db.retiredHistoryOwnership.upsert({
    where: { sourceUserId }, create: { sourceUserId, readerUserId, state },
    update: { readerUserId, state, revision: { increment: 1 } },
  });
}

beforeEach(async () => {
  await clearFixture();
  (globalThis as { rateLimitStore?: Map<string, unknown> }).rateLimitStore?.clear();
  await db.term.create({ data: { id: "term", name: "Synthetic current term", schoolYear: "26-27", quarter: "Q1", active: true } });
  for (const id of ["head", "D", "C", "unrelated"])
    await db.user.create({ data: { id, email: `${id}@example.test`, username: `synthetic-${id.toLowerCase()}`, name: `Synthetic ${id}`, role: id === "head" ? "HEAD" : "ADMIN", emailVerifiedAt: new Date() } });
  await db.user.create({ data: { id: "A", email: "a@example.test", name: "Original A", username: "original-a", role: "STUDENT", emailVerifiedAt: new Date() } });
  await db.user.create({ data: { id: "B", email: "b@example.test", name: "Original B", username: "original-b", role: "STUDENT", mergedIntoId: "A", emailVerifiedAt: new Date() } });
  await db.user.update({ where: { id: "A" }, data: { mergedIntoId: "D" } });
  await assign("A", "D");
  await assign("B", "D");
  await db.directMessage.createMany({ data: [
    { id: "from-b", senderId: "B", recipientId: "head", body: "Synthetic original B conversation", clientKey: randomUUID(), supervisable: true },
    { id: "to-b", senderId: "head", recipientId: "B", body: "Synthetic private reply to original B", clientKey: randomUUID(), supervisable: true },
    { id: "from-a", senderId: "A", recipientId: "head", body: "Synthetic independent A conversation", clientKey: randomUUID(), supervisable: true },
  ] });
});
afterAll(async () => { await clearFixture(); await db.$disconnect(); });

it("moves only reviewed private messages while retaining the exact original authors and recipients", async () => {
  const originals = await db.directMessage.findMany({ orderBy: { id: "asc" } });
  expect((await (await caller("D")).messaging.inbox({})).map((row) => row.id).sort()).toEqual(["from-a", "from-b", "to-b"]);
  expect(await (await caller("C")).messaging.inbox({})).toEqual([]);
  await assign("B", "C");
  expect((await (await caller("D")).messaging.inbox({})).map((row) => row.id)).toEqual(["from-a"]);
  expect((await (await caller("C")).messaging.inbox({})).map((row) => row.id).sort()).toEqual(["from-b", "to-b"]);
  expect(await (await caller("unrelated")).messaging.inbox({})).toEqual([]);
  expect(await db.directMessage.findMany({ orderBy: { id: "asc" } })).toEqual(originals);
  await expect((await caller("B", "STUDENT")).messaging.inbox({})).rejects.toMatchObject({ code: "UNAUTHORIZED" });
});

it("routes replies to the corrected live reader while displaying the immutable sender identity", async () => {
  await assign("B", "C");
  const inbox = await (await caller("head", "HEAD")).messaging.inbox({});
  expect(inbox.find((row) => row.id === "from-b")).toMatchObject({ senderId: "B", sender: "Original B", senderUsername: "original-b", recipientId: "head", replyRecipientId: "C", canReply: true });
  expect(inbox.find((row) => row.id === "from-a")).toMatchObject({ senderId: "A", replyRecipientId: "D", canReply: true });
  const original = await db.directMessage.findUniqueOrThrow({ where: { id: "from-b" } });
  await (await caller("head", "HEAD")).messaging.send({ recipientIds: ["C"], body: "Synthetic new reply", clientKey: randomUUID(), disclosureVersion: 1 });
  expect(await db.directMessage.count({ where: { senderId: "head", recipientId: "C", body: "Synthetic new reply" } })).toBe(1);
  expect(await db.directMessage.findUniqueOrThrow({ where: { id: "from-b" } })).toEqual(original);
});

it("quarantines private access and reply destinations without hiding a correspondent's own message", async () => {
  await assign("B", null);
  expect((await (await caller("D")).messaging.inbox({})).map((row) => row.id)).toEqual(["from-a"]);
  expect(await (await caller("C")).messaging.inbox({})).toEqual([]);
  const original = (await (await caller("head", "HEAD")).messaging.inbox({})).find((row) => row.id === "from-b");
  expect(original).toMatchObject({ senderId: "B", sender: "Original B", replyRecipientId: null, canReply: false, body: "Synthetic original B conversation" });
});

it("only lets the corrected recipient mark original inbound messages read", async () => {
  await assign("B", "C");
  await (await caller("D")).messaging.markRead({ id: "to-b" });
  expect((await db.directMessage.findUniqueOrThrow({ where: { id: "to-b" } })).readAt).toBeNull();
  await (await caller("C")).messaging.markRead({ id: "to-b" });
  const read = await db.directMessage.findUniqueOrThrow({ where: { id: "to-b" } });
  expect(read.readAt).not.toBeNull();
  expect(read).toMatchObject({ senderId: "head", recipientId: "B", body: "Synthetic private reply to original B" });
  await (await caller("C")).messaging.markRead({ id: "from-b" });
  expect((await db.directMessage.findUniqueOrThrow({ where: { id: "from-b" } })).readAt).toBeNull();
});

it("rechecks current messaging restrictions independently from corrected history access", async () => {
  await assign("B", "C");
  await db.messageRestriction.create({ data: { userId: "C", restricted: true } });
  const original = (await (await caller("head", "HEAD")).messaging.inbox({})).find((row) => row.id === "from-b");
  expect(original).toMatchObject({ senderId: "B", replyRecipientId: "C", canReply: false });
  expect(await (await caller("C")).messaging.inbox({})).toHaveLength(2);
  await expect((await caller("head", "HEAD")).messaging.send({ recipientIds: ["C"], body: "Synthetic blocked reply", clientKey: randomUUID(), disclosureVersion: 1 })).rejects.toMatchObject({ code: "FORBIDDEN" });
  expect(await db.directMessage.count()).toBe(3);
});

it("rejects a frozen pre-correction session for private reads and writes until reauthentication", async () => {
  const oldReader = await caller("D");
  const oldRecipient = await caller("C");
  await assign("B", "C");
  await expect(oldReader.messaging.inbox({})).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  await expect(oldReader.messaging.markRead({ id: "to-b" })).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  await expect(oldRecipient.messaging.inbox({})).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  expect((await db.directMessage.findUniqueOrThrow({ where: { id: "to-b" } })).readAt).toBeNull();
  const freshReader = await caller("D");
  const freshRecipient = await caller("C");
  expect((await freshReader.messaging.inbox({})).map((row) => row.id)).toEqual(["from-a"]);
  expect((await freshRecipient.messaging.inbox({})).map((row) => row.id).sort()).toEqual(["from-b", "to-b"]);
});

it("#1175: expands merged account history in supervision filters and blocks body search", async () => {
  await db.directMessage.createMany({
    data: [
      {
        id: "from-d",
        senderId: "D",
        recipientId: "head",
        body: "Post-merge unique secret QQQ-7744",
        clientKey: randomUUID(),
        supervisable: true,
      },
      {
        id: "from-unrelated",
        senderId: "unrelated",
        recipientId: "head",
        body: "Unrelated message",
        clientKey: randomUUID(),
        supervisable: true,
      },
    ],
  });
  const head = await caller("head", "HEAD");

  // Unaudited body search never matches message content.
  expect(
    (await head.messaging.supervision({ search: "QQQ-7744" })).rows,
  ).toEqual([]);
  expect(
    (await head.messaging.supervision({ search: "original B conversation" }))
      .rows,
  ).toEqual([]);

  // Filtering by surviving account D includes its assigned merged predecessors A and B.
  expect(
    (await head.messaging.supervision({ participantId: "D" })).rows
      .map((row) => row.id)
      .sort(),
  ).toEqual(["from-a", "from-b", "from-d", "to-b"]);
  expect(
    (
      await head.messaging.supervision({
        conversation: { first: "D", second: "head" },
      })
    ).rows
      .map((row) => row.id)
      .sort(),
  ).toEqual(["from-a", "from-b", "from-d", "to-b"]);

  // Clicking View conversation from a retired predecessor row (B) expands to D's assigned family.
  expect(
    (
      await head.messaging.supervision({
        conversation: { first: "B", second: "head" },
      })
    ).rows
      .map((row) => row.id)
      .sort(),
  ).toEqual(["from-a", "from-b", "from-d", "to-b"]);

  // Searching by surviving live reader name/username finds assigned predecessor messages too.
  expect(
    (await head.messaging.supervision({ search: "Synthetic D" })).rows
      .map((row) => row.id)
      .sort(),
  ).toEqual(["from-a", "from-b", "from-d", "to-b"]);

  // Reassigning B to C updates both participantId/conversation filters and reader search cleanly.
  await assign("B", "C");
  expect(
    (await head.messaging.supervision({ participantId: "D" })).rows
      .map((row) => row.id)
      .sort(),
  ).toEqual(["from-a", "from-d"]);
  expect(
    (await head.messaging.supervision({ participantId: "C" })).rows
      .map((row) => row.id)
      .sort(),
  ).toEqual(["from-b", "to-b"]);
  expect(
    (
      await head.messaging.supervision({
        conversation: { first: "B", second: "head" },
      })
    ).rows
      .map((row) => row.id)
      .sort(),
  ).toEqual(["from-b", "to-b"]);
  expect(
    (await head.messaging.supervision({ search: "Synthetic C" })).rows
      .map((row) => row.id)
      .sort(),
  ).toEqual(["from-b", "to-b"]);

  // Quarantining B excludes B from D's history while exact retired ID filters still fall back to [B].
  await assign("B", null);
  expect(
    (await head.messaging.supervision({ participantId: "D" })).rows
      .map((row) => row.id)
      .sort(),
  ).toEqual(["from-a", "from-d"]);
  expect(
    (await head.messaging.supervision({ participantId: "B" })).rows
      .map((row) => row.id)
      .sort(),
  ).toEqual(["from-b", "to-b"]);
  expect(
    (
      await head.messaging.supervision({
        conversation: { first: "B", second: "head" },
      })
    ).rows
      .map((row) => row.id)
      .sort(),
  ).toEqual(["from-b", "to-b"]);
  expect(
    (await head.messaging.supervision({ search: "Synthetic D" })).rows
      .map((row) => row.id)
      .sort(),
  ).toEqual(["from-a", "from-d"]);
});

async function seedCohortFixture() {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-10-26T00:00:00Z"));
  await db.programSettings.create({ data: { timeZone: "Asia/Shanghai" } });
  await db.tutor.create({
    data: {
      id: "cohort-tutor-profile",
      englishName: "Synthetic Cohort Tutor",
      status: "ACTIVE",
    },
  });
  await db.tutee.createMany({
    data: ["cohort-one", "cohort-two"].map((id) => ({
      id,
      englishName: id,
      status: "ACTIVE" as const,
    })),
  });
  await db.user.createMany({
    data: [
      {
        emailVerifiedAt: new Date(),
        id: "cohort-tutor",
        tutorId: "cohort-tutor-profile",
        role: "TUTOR",
        email: "cohort-tutor@example.test",
      },
      {
        emailVerifiedAt: new Date(),
        id: "cohort-one-user",
        studentId: "cohort-one",
        role: "STUDENT",
        tuteeMember: true,
        email: "cohort-one@example.test",
      },
      {
        emailVerifiedAt: new Date(),
        id: "cohort-two-user",
        studentId: "cohort-two",
        role: "STUDENT",
        tuteeMember: true,
        email: "cohort-two@example.test",
      },
      {
        emailVerifiedAt: new Date(),
        id: "cohort-outsider",
        role: "STUDENT",
        email: "cohort-outsider@example.test",
      },
    ],
  });
  await db.pairing.create({
    data: {
      id: "cohort-pairing",
      termId: "term",
      tutorId: "cohort-tutor-profile",
      subject: "Math",
      dayOfWeek: 1,
      startMin: 900,
      endMin: 960,
      scheduleConfirmed: true,
      tutees: {
        create: [{ tuteeId: "cohort-one" }, { tuteeId: "cohort-two" }],
      },
    },
  });
  await db.policyDocument.create({
    data: {
      slug: "tutor-policy",
      locale: "en",
      title: "Synthetic",
      body: "Synthetic policy",
      version: "1",
    },
  });
  const policy = await currentPolicy(db, "tutor-policy");
  await db.policyAcceptance.create({
    data: {
      userId: "cohort-tutor",
      slug: "tutor-policy",
      revision: policy.revision,
      snapshot: policy.documents,
      signature: "Synthetic Cohort Tutor",
    },
  });
  await ensureSessionPlanningWindow(db);
  const cohortRow = await db.sessionPlanCohort.findFirstOrThrow({
    where: { date: "2026-10-26" },
  });
  // Simulate one separately moved commitment: the recurring roster still contains both.
  await db.sessionPlanParticipant.updateMany({
    where: { cohortId: cohortRow.id, tuteeId: "cohort-two" },
    data: { cohortId: null, status: "CANCELLED" },
  });
  vi.setSystemTime(new Date("2026-10-26T09:00:00Z"));
  const cohortCaller = async (
    id: string,
    role: Session["role"],
    tutorId: string | null = null,
  ) => {
    const account = await db.user.findUniqueOrThrow({
      where: { id },
      select: { historyAccessRevision: true },
    });
    return createCaller({
      db,
      headers: new Headers(),
      session: {
        user: { id, name: id, email: `${id}@example.test` },
        role,
        tutorId,
        historyAccessRevision: account.historyAccessRevision,
        expires: "2099-01-01",
      },
    });
  };
  return { sessionCohortId: cohortRow.id, cohortCaller };
}

it("#1176: preserves historical cohort inbox threads after departure, restriction or cohort conclusion while blocking non-cohort callers", async () => {
  try {
    const { sessionCohortId, cohortCaller } = await seedCohortFixture();
    const tutor = await cohortCaller(
      "cohort-tutor",
      "TUTOR",
      "cohort-tutor-profile",
    );
    const studentOne = await cohortCaller("cohort-one-user", "STUDENT");
    const studentTwo = await cohortCaller("cohort-two-user", "STUDENT");
    const outsider = await cohortCaller("cohort-outsider", "STUDENT");

    await tutor.messaging.send({
      sessionCohortId,
      recipientIds: ["cohort-one-user"],
      body: "Tutor cohort note",
      disclosureVersion: 1 as const,
      clientKey: randomUUID(),
    });
    await studentOne.messaging.send({
      sessionCohortId,
      recipientIds: ["cohort-tutor"],
      body: "Student cohort reply",
      disclosureVersion: 1 as const,
      clientKey: randomUUID(),
    });
    await db.directMessage.create({
      data: {
        senderId: "cohort-tutor",
        recipientId: "cohort-two-user",
        body: "Non-cohort message",
        clientKey: randomUUID(),
        supervisable: true,
      },
    });

    const activeTutorInbox = await tutor.messaging.inboxPage({
      sessionCohortId,
    });
    expect(activeTutorInbox.rows.map((r) => r.body).sort()).toEqual([
      "Student cohort reply",
      "Tutor cohort note",
    ]);
    expect(
      activeTutorInbox.rows.find((r) => r.body === "Student cohort reply")
        ?.canReply,
    ).toBe(true);
    const activeStudentInbox = await studentOne.messaging.inboxPage({
      sessionCohortId,
    });
    expect(activeStudentInbox.rows.map((r) => r.body).sort()).toEqual([
      "Student cohort reply",
      "Tutor cohort note",
    ]);
    expect(
      activeStudentInbox.rows.find((r) => r.body === "Tutor cohort note")
        ?.canReply,
    ).toBe(true);

    // Non-cohort users (including cohort-two-user who moved out and has an ordinary DM) fail closed.
    expect(
      await studentTwo.messaging.inboxPage({ sessionCohortId }),
    ).toEqual({ rows: [], more: false });
    expect(await outsider.messaging.inboxPage({ sessionCohortId })).toEqual({
      rows: [],
      more: false,
    });

    // After peer departure: live recipients become empty, historical cohort thread stays readable with canReply: false.
    await db.schoolDeparture.create({
      data: { userId: "cohort-one-user", reason: "GRADUATED", source: "STAFF" },
    });
    expect(
      (await tutor.messaging.recipients({ sessionCohortId })).people,
    ).toEqual([]);
    const tutorAfterDeparture = await tutor.messaging.inboxPage({
      sessionCohortId,
    });
    expect(tutorAfterDeparture.rows.map((r) => r.body).sort()).toEqual([
      "Student cohort reply",
      "Tutor cohort note",
    ]);
    expect(tutorAfterDeparture.rows.every((r) => !r.canReply)).toBe(true);
    const departedStudentInbox = await studentOne.messaging.inboxPage({
      sessionCohortId,
    });
    expect(departedStudentInbox.rows.map((r) => r.body).sort()).toEqual([
      "Student cohort reply",
      "Tutor cohort note",
    ]);
    expect(departedStudentInbox.rows.every((r) => !r.canReply)).toBe(true);

    // After messaging restriction: historical cohort thread still stays readable with canReply: false.
    await db.schoolDeparture.delete({ where: { userId: "cohort-one-user" } });
    await db.messageRestriction.create({
      data: { userId: "cohort-one-user", restricted: true },
    });
    expect(
      (await tutor.messaging.inboxPage({ sessionCohortId })).rows
        .map((r) => r.body)
        .sort(),
    ).toEqual(["Student cohort reply", "Tutor cohort note"]);
    expect(
      (await studentOne.messaging.inboxPage({ sessionCohortId })).rows
        .map((r) => r.body)
        .sort(),
    ).toEqual(["Student cohort reply", "Tutor cohort note"]);
    expect(
      (await tutor.messaging.inboxPage({ sessionCohortId })).rows.every(
        (r) => !r.canReply,
      ),
    ).toBe(true);

    // After cohort concludes / invalidates and term ends: historical thread stays readable with canReply: false.
    await db.messageRestriction.delete({
      where: { userId: "cohort-one-user" },
    });
    await db.sessionPlanCohort.update({
      where: { id: sessionCohortId },
      data: { status: "RECORDED", sourceInvalidated: true },
    });
    await db.term.update({
      where: { id: "term" },
      data: { active: false },
    });
    expect(
      (await tutor.messaging.recipients({ sessionCohortId })).people,
    ).toEqual([]);
    const concludedTutor = await tutor.messaging.inboxPage({ sessionCohortId });
    expect(concludedTutor.rows.map((r) => r.body).sort()).toEqual([
      "Student cohort reply",
      "Tutor cohort note",
    ]);
    expect(concludedTutor.rows.every((r) => !r.canReply)).toBe(true);
    const concludedStudent = await studentOne.messaging.inboxPage({
      sessionCohortId,
    });
    expect(concludedStudent.rows.map((r) => r.body).sort()).toEqual([
      "Student cohort reply",
      "Tutor cohort note",
    ]);
    expect(concludedStudent.rows.every((r) => !r.canReply)).toBe(true);
  } finally {
    vi.useRealTimers();
  }
});

it("#1176: retains historical cohort inbox threads across merged participant accounts", async () => {
  try {
    const { sessionCohortId, cohortCaller } = await seedCohortFixture();
    const tutor = await cohortCaller(
      "cohort-tutor",
      "TUTOR",
      "cohort-tutor-profile",
    );
    await tutor.messaging.send({
      sessionCohortId,
      recipientIds: ["cohort-one-user"],
      body: "Pre-merge cohort message",
      disclosureVersion: 1 as const,
      clientKey: randomUUID(),
    });
    await db.user.create({
      data: {
        id: "cohort-one-survivor",
        role: "STUDENT",
        tuteeMember: true,
        email: "cohort-one-survivor@example.test",
        emailVerifiedAt: new Date(),
      },
    });
    await db.user.update({
      where: { id: "cohort-one-user" },
      data: { studentId: null, mergedIntoId: "cohort-one-survivor" },
    });
    await db.user.update({
      where: { id: "cohort-one-survivor" },
      data: { studentId: "cohort-one" },
    });
    await db.retiredHistoryOwnership.upsert({
      where: { sourceUserId: "cohort-one-user" },
      create: {
        sourceUserId: "cohort-one-user",
        readerUserId: "cohort-one-survivor",
        state: "ASSIGNED",
      },
      update: {
        readerUserId: "cohort-one-survivor",
        state: "ASSIGNED",
        revision: { increment: 1 },
      },
    });
    const survivor = await cohortCaller("cohort-one-survivor", "STUDENT");

    expect(
      (await survivor.messaging.inboxPage({ sessionCohortId })).rows.map(
        (r) => r.body,
      ),
    ).toEqual(["Pre-merge cohort message"]);
    expect(
      (await tutor.messaging.inboxPage({ sessionCohortId })).rows.map(
        (r) => r.body,
      ),
    ).toEqual(["Pre-merge cohort message"]);
  } finally {
    vi.useRealTimers();
  }
});
