import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Session } from "next-auth";
vi.mock("~/server/auth", () => ({ auth: async () => null }));
import { db } from "~/server/db";
import { createCaller } from "~/server/api/root";
import { currentPolicy } from "~/server/policy-acceptance";
import { assertIsolatedTestDatabase } from "~/test/database-guard";
import { ensureSessionPlanningWindow } from ".";
import { resetTestDatabase } from "~/test/db-reset";

assertIsolatedTestDatabase(process.env.DATABASE_URL);
function caller(id = "bridge-tutor", role: Session["role"] = "TUTOR") {
  return createCaller({
    db,
    headers: new Headers(),
    session: {
      user: { id, name: id },
      role,
      tutorId: role === "TUTOR" ? "bridge-tutor-profile" : null,
      expires: "2099-01-01",
    },
  });
}
const cohort = () =>
  db.sessionPlanCohort.findFirstOrThrow({ where: { date: "2026-10-26" } });
async function attendance() {
  const row = await cohort();
  return {
    cohortId: row.id,
    expectedCohortVersion: row.version,
    pairingId: "bridge-pairing",
    date: new Date("2026-10-26T00:00:00Z"),
    tutorStatus: "PRESENT" as const,
    startMin: 900,
    endMin: 950,
    online: true,
    comments: "Synthetic actual attendance",
    ratingPreparedness: 4,
    ratingParticipation: 4,
    ratingUnderstanding: 4,
    ratingBehavior: 4,
    ratingProgress: 4,
    tutees: [{ tuteeId: "bridge-one", status: "PRESENT" as const }],
  };
}
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-10-26T00:00:00Z"));
  await resetTestDatabase(db);
  await db.programSettings.create({ data: { timeZone: "Asia/Shanghai" } });
  await db.term.create({
    data: {
      id: "bridge-term",
      schoolYear: "26-27",
      quarter: "Q1",
      name: "Synthetic",
      active: true,
    },
  });
  await db.tutor.create({
    data: {
      id: "bridge-tutor-profile",
      englishName: "Synthetic Tutor",
      status: "ACTIVE",
    },
  });
  await db.tutee.createMany({
    data: ["bridge-one", "bridge-two"].map((id) => ({
      id,
      englishName: id,
      status: "ACTIVE" as const,
    })),
  });
  await db.user.createMany({
    data: [
      { emailVerifiedAt: new Date(),
        id: "bridge-tutor",
        tutorId: "bridge-tutor-profile",
        role: "TUTOR",
        email: "bridge-tutor@example.test",
      },
      { emailVerifiedAt: new Date(),
        id: "bridge-one-user",
        studentId: "bridge-one",
        role: "STUDENT",
        tuteeMember: true,
        email: "bridge-one@example.test",
      },
      { emailVerifiedAt: new Date(),
        id: "bridge-two-user",
        studentId: "bridge-two",
        role: "STUDENT",
        tuteeMember: true,
        email: "bridge-two@example.test",
      },
    ],
  });
  await db.pairing.create({
    data: {
      id: "bridge-pairing",
      termId: "bridge-term",
      tutorId: "bridge-tutor-profile",
      subject: "Math",
      dayOfWeek: 1,
      startMin: 900,
      endMin: 960,
      scheduleConfirmed: true,
      tutees: {
        create: [{ tuteeId: "bridge-one" }, { tuteeId: "bridge-two" }],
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
      userId: "bridge-tutor",
      slug: "tutor-policy",
      revision: policy.revision,
      snapshot: policy.documents,
      signature: "Synthetic Tutor",
    },
  });
  await ensureSessionPlanningWindow(db);
  // Simulate one separately moved commitment: the recurring roster still contains both.
  await db.sessionPlanParticipant.updateMany({
    where: { cohortId: (await cohort()).id, tuteeId: "bridge-two" },
    data: { cohortId: null, status: "CANCELLED" },
  });
  vi.setSystemTime(new Date("2026-10-26T09:00:00Z"));
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});
afterAll(async () => db.$disconnect());

it("records only the dated cohort, keeps actual duration and replays one immutable receipt", async () => {
  const payload = await attendance();
  const first = await caller().tutor.submitAttendance(payload);
  expect(await caller().tutor.submitAttendance(payload)).toEqual(first);
  const stored = await db.session.findUniqueOrThrow({
    where: { id: first.id },
    include: { tutees: true },
  });
  expect(stored.durationMin).toBe(50);
  expect(stored.timeSlotId).toBeNull();
  expect(stored.planningCohortId).toBe(payload.cohortId);
  expect(stored.tutees.map((t) => t.tuteeId)).toEqual(["bridge-one"]);
  expect((await cohort()).status).toBe("RECORDED");
  await expect(
    caller().tutor.submitAttendance({ ...payload, endMin: 955 }),
  ).rejects.toMatchObject({ code: "CONFLICT" });
  expect(await db.session.count()).toBe(1);
});
it("blocks future dates and unscheduled cohorts, allows same-day before planned end without warning, holds flagged >=5 min sessions for review, and skips admin warnings for <5 min", async () => {
  await db.user.create({
    data: {
      id: "bridge-admin",
      role: "ADMIN",
      email: "bridge-admin@example.test",
      emailVerifiedAt: new Date(),
    },
  });
  const payload = await attendance();
  await expect(
    caller().tutor.submitAttendance({ ...payload, tutorStatus: "EXTRA" }),
  ).rejects.toMatchObject({ code: "BAD_REQUEST" });

  // Before the planned school date (2026-10-25 in Asia/Shanghai) is blocked.
  vi.setSystemTime(new Date("2026-10-25T15:59:00Z"));
  await expect(
    caller().tutor.submitAttendance(payload),
  ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  expect(await db.session.count()).toBe(0);

  // Once the planned date begins (00:05 Asia/Shanghai), submitting before planned end succeeds without warning.
  vi.setSystemTime(new Date("2026-10-25T16:05:00Z"));
  const sameDayEarly = await caller().tutor.submitAttendance(payload);
  expect(sameDayEarly.shCount).toBeGreaterThan(0);
  expect(
    await db.notification.count({ where: { event: "attendance_review_warning" } }),
  ).toBe(0);
  expect(await db.sessionFlag.count()).toBe(0);

  // Reset recorded session to test warning hold (>=5 min) + admin DISMISS restoration.
  await db.session.delete({ where: { id: sameDayEarly.id } });
  await db.sessionPlanCohort.update({
    where: { id: payload.cohortId },
    data: { status: "SCHEDULED" },
  });
  const precheck = await caller().tutor.checkAttendanceWarnings({
    cohortId: payload.cohortId,
    expectedCohortVersion: 99,
    pairingId: payload.pairingId,
    date: payload.date,
    startMin: payload.startMin,
    endMin: payload.endMin,
    tuteeIds: payload.tutees.map((t) => t.tuteeId),
    online: true,
  });
  expect(precheck.warnings.map((w) => w.code)).toContain("stale_cohort_version");

  const flagged = await caller().tutor.submitAttendance({
    ...payload,
    expectedCohortVersion: 99,
  });
  expect(flagged.shCount).toBe(0);
  const flaggedSession = await db.session.findUniqueOrThrow({
    where: { id: flagged.id },
  });
  expect(flaggedSession.shFactor).toBe(0);
  expect(flaggedSession.shCount).toBe(0);
  const flagRow = await db.sessionFlag.findUniqueOrThrow({
    where: { sessionId: flagged.id },
  });
  expect(flagRow.state).toBe("PENDING");
  expect(flagRow.expected).toBe(-1);
  // Both admin and submitting tutor receive warnings.
  expect(
    await db.notification.count({
      where: { userId: "bridge-admin", event: "attendance_review_warning" },
    }),
  ).toBe(1);
  expect(
    await db.notification.count({
      where: { userId: "bridge-tutor", event: "attendance_review_warning" },
    }),
  ).toBe(1);

  // Dismissing the submission-warning flag restores computed service hours.
  await caller("bridge-admin", "ADMIN").admin.decideSessionFlag({
    flagId: flagRow.id,
    action: "DISMISS",
  });
  const restored = await db.session.findUniqueOrThrow({
    where: { id: flagged.id },
  });
  expect(restored.shCount).toBeGreaterThan(0);

  // Sessions <5 minutes do not warn admins or create a SessionFlag even with warnings.
  await db.session.delete({ where: { id: flagged.id } });
  await db.notification.deleteMany({
    where: { event: "attendance_review_warning" },
  });
  await db.sessionPlanCohort.update({
    where: { id: payload.cohortId },
    data: { status: "SCHEDULED" },
  });
  const shortSession = await caller().tutor.submitAttendance({
    ...payload,
    expectedCohortVersion: 99,
    startMin: 900,
    endMin: 904,
  });
  expect(shortSession.shCount).toBe(0);
  expect(await db.sessionFlag.count()).toBe(0);
  expect(
    await db.notification.count({ where: { event: "attendance_review_warning" } }),
  ).toBe(0);
});
it("derives extra and rescheduled provenance from the plan", async () => {
  const row = await cohort();
  await db.sessionPlan.update({
    where: { id: row.planId },
    data: { kind: "EXTRA" },
  });
  await db.sessionPlanCohort.update({
    where: { id: row.id },
    data: { rescheduled: true },
  });
  const result = await caller().tutor.submitAttendance(await attendance());
  const saved = await db.session.findUniqueOrThrow({
    where: { id: result.id },
    include: { planningCohort: { include: { plan: true } } },
  });
  expect(saved.tutorStatus).toBe("EXTRA");
  expect(saved.planningCohort?.rescheduled).toBe(true);
});
it("limits coordination contacts to current assigned counterparts and preserves explicit restrictions", async () => {
  const sessionCohortId = (await cohort()).id;
  const contacts = await caller().messaging.recipients({ sessionCohortId });
  expect(contacts.people.map((p) => p.id)).toEqual(["bridge-one-user"]);
  expect(await db.directMessage.count()).toBe(0);
  const send = {
    sessionCohortId,
    recipientIds: ["bridge-one-user"],
    body: "Could we agree on a time?",
    disclosureVersion: 1 as const,
    clientKey: randomUUID(),
  };
  await caller().messaging.send(send);
  await caller().messaging.send(send);
  expect(await db.directMessage.count()).toBe(1);
  expect(
    (
      await caller("bridge-one-user", "STUDENT").messaging.recipients({
        sessionCohortId,
      })
    ).people.map((p) => p.id),
  ).toEqual(["bridge-tutor"]);
  expect(
    (
      await caller("bridge-two-user", "STUDENT").messaging.recipients({
        sessionCohortId,
      })
    ).people,
  ).toEqual([]);
  await db.messagePermission.create({
    data: { scope: "USER:bridge-tutor", groups: [] },
  });
  expect(
    (await caller().messaging.recipients({ sessionCohortId })).people,
  ).toEqual([]);
  await expect(
    caller().messaging.send({ ...send, clientKey: randomUUID() }),
  ).rejects.toMatchObject({ code: "FORBIDDEN" });
});

it("#1176: preserves historical cohort inbox threads after departure, restriction or cohort conclusion while blocking non-cohort callers", async () => {
  const sessionCohortId = (await cohort()).id;
  await db.user.create({
    data: {
      id: "bridge-outsider",
      role: "STUDENT",
      email: "bridge-outsider@example.test",
      emailVerifiedAt: new Date(),
    },
  });

  // Exchange cohort messages between bridge-tutor and bridge-one-user.
  await caller().messaging.send({
    sessionCohortId,
    recipientIds: ["bridge-one-user"],
    body: "Tutor cohort note",
    disclosureVersion: 1 as const,
    clientKey: randomUUID(),
  });
  await caller("bridge-one-user", "STUDENT").messaging.send({
    sessionCohortId,
    recipientIds: ["bridge-tutor"],
    body: "Student cohort reply",
    disclosureVersion: 1 as const,
    clientKey: randomUUID(),
  });
  // Seed an ordinary DM between bridge-tutor and bridge-two-user (not in this cohort).
  await db.directMessage.create({
    data: {
      senderId: "bridge-tutor",
      recipientId: "bridge-two-user",
      body: "Non-cohort message",
      clientKey: randomUUID(),
      supervisable: true,
    },
  });

  // Active cohort: tutor and assigned cohort student see the 2 messages with canReply: true on incoming.
  const activeTutorInbox = await caller().messaging.inboxPage({ sessionCohortId });
  expect(activeTutorInbox.rows.map((r) => r.body).sort()).toEqual([
    "Student cohort reply",
    "Tutor cohort note",
  ]);
  expect(
    activeTutorInbox.rows.find((r) => r.body === "Student cohort reply")
      ?.canReply,
  ).toBe(true);
  const activeStudentInbox = await caller(
    "bridge-one-user",
    "STUDENT",
  ).messaging.inboxPage({ sessionCohortId });
  expect(activeStudentInbox.rows.map((r) => r.body).sort()).toEqual([
    "Student cohort reply",
    "Tutor cohort note",
  ]);
  expect(
    activeStudentInbox.rows.find((r) => r.body === "Tutor cohort note")
      ?.canReply,
  ).toBe(true);

  // Non-cohort users (including bridge-two-user who moved out and has an ordinary DM) fail closed.
  expect(
    await caller("bridge-two-user", "STUDENT").messaging.inboxPage({
      sessionCohortId,
    }),
  ).toEqual({ rows: [], more: false });
  expect(
    await caller("bridge-outsider", "STUDENT").messaging.inboxPage({
      sessionCohortId,
    }),
  ).toEqual({ rows: [], more: false });

  // After peer departure: live recipients become empty, historical cohort thread stays readable with canReply: false.
  await db.schoolDeparture.create({
    data: { userId: "bridge-one-user", reason: "GRADUATED", source: "STAFF" },
  });
  expect(
    (await caller().messaging.recipients({ sessionCohortId })).people,
  ).toEqual([]);
  const tutorAfterDeparture = await caller().messaging.inboxPage({
    sessionCohortId,
  });
  expect(tutorAfterDeparture.rows.map((r) => r.body).sort()).toEqual([
    "Student cohort reply",
    "Tutor cohort note",
  ]);
  expect(tutorAfterDeparture.rows.every((r) => !r.canReply)).toBe(true);
  const departedStudentInbox = await caller(
    "bridge-one-user",
    "STUDENT",
  ).messaging.inboxPage({ sessionCohortId });
  expect(departedStudentInbox.rows.map((r) => r.body).sort()).toEqual([
    "Student cohort reply",
    "Tutor cohort note",
  ]);
  expect(departedStudentInbox.rows.every((r) => !r.canReply)).toBe(true);

  // After messaging restriction: historical cohort thread still stays readable with canReply: false.
  await db.schoolDeparture.delete({ where: { userId: "bridge-one-user" } });
  await db.messageRestriction.create({
    data: { userId: "bridge-one-user", restricted: true },
  });
  expect(
    (await caller().messaging.inboxPage({ sessionCohortId })).rows
      .map((r) => r.body)
      .sort(),
  ).toEqual(["Student cohort reply", "Tutor cohort note"]);
  expect(
    (
      await caller("bridge-one-user", "STUDENT").messaging.inboxPage({
        sessionCohortId,
      })
    ).rows
      .map((r) => r.body)
      .sort(),
  ).toEqual(["Student cohort reply", "Tutor cohort note"]);
  expect(
    (await caller().messaging.inboxPage({ sessionCohortId })).rows.every(
      (r) => !r.canReply,
    ),
  ).toBe(true);

  // After cohort concludes / invalidates and term ends: historical thread stays readable with canReply: false.
  await db.messageRestriction.delete({ where: { userId: "bridge-one-user" } });
  await db.sessionPlanCohort.update({
    where: { id: sessionCohortId },
    data: { status: "RECORDED", sourceInvalidated: true },
  });
  await db.term.update({
    where: { id: "bridge-term" },
    data: { active: false },
  });
  expect(
    (await caller().messaging.recipients({ sessionCohortId })).people,
  ).toEqual([]);
  const concludedTutor = await caller().messaging.inboxPage({ sessionCohortId });
  expect(concludedTutor.rows.map((r) => r.body).sort()).toEqual([
    "Student cohort reply",
    "Tutor cohort note",
  ]);
  expect(concludedTutor.rows.every((r) => !r.canReply)).toBe(true);
  const concludedStudent = await caller(
    "bridge-one-user",
    "STUDENT",
  ).messaging.inboxPage({ sessionCohortId });
  expect(concludedStudent.rows.map((r) => r.body).sort()).toEqual([
    "Student cohort reply",
    "Tutor cohort note",
  ]);
  expect(concludedStudent.rows.every((r) => !r.canReply)).toBe(true);
});

it("#1176: retains historical cohort inbox threads across merged participant accounts", async () => {
  const sessionCohortId = (await cohort()).id;
  await caller().messaging.send({
    sessionCohortId,
    recipientIds: ["bridge-one-user"],
    body: "Pre-merge cohort message",
    disclosureVersion: 1 as const,
    clientKey: randomUUID(),
  });
  await db.user.create({
    data: {
      id: "bridge-one-survivor",
      role: "STUDENT",
      tuteeMember: true,
      email: "bridge-one-survivor@example.test",
      emailVerifiedAt: new Date(),
    },
  });
  await db.user.update({
    where: { id: "bridge-one-user" },
    data: { studentId: null, mergedIntoId: "bridge-one-survivor" },
  });
  await db.user.update({
    where: { id: "bridge-one-survivor" },
    data: { studentId: "bridge-one" },
  });
  await db.retiredHistoryOwnership.upsert({
    where: { sourceUserId: "bridge-one-user" },
    create: {
      sourceUserId: "bridge-one-user",
      readerUserId: "bridge-one-survivor",
      state: "ASSIGNED",
    },
    update: {
      readerUserId: "bridge-one-survivor",
      state: "ASSIGNED",
      revision: { increment: 1 },
    },
  });
  const survivorAccount = await db.user.findUniqueOrThrow({
    where: { id: "bridge-one-survivor" },
    select: { historyAccessRevision: true },
  });
  const survivorCaller = createCaller({
    db,
    headers: new Headers(),
    session: {
      user: { id: "bridge-one-survivor", name: "bridge-one-survivor" },
      role: "STUDENT",
      tutorId: null,
      historyAccessRevision: survivorAccount.historyAccessRevision,
      expires: "2099-01-01",
    },
  });

  expect(
    (await survivorCaller.messaging.inboxPage({ sessionCohortId })).rows.map(
      (r) => r.body,
    ),
  ).toEqual(["Pre-merge cohort message"]);
  expect(
    (await caller().messaging.inboxPage({ sessionCohortId })).rows.map(
      (r) => r.body,
    ),
  ).toEqual(["Pre-merge cohort message"]);
});
