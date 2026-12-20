import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Session } from "next-auth";
vi.mock("~/server/auth", () => ({ auth: async () => null }));
import { db } from "~/server/db";
import { createCaller } from "~/server/api/root";
import { currentPolicy } from "~/server/policy-acceptance";
import { assertIsolatedTestDatabase } from "~/test/database-guard";
import {
  ensureSessionPlanningWindow,
  proposeSession,
  readSessionAgenda,
  readSessionAgendaHistory,
  respondSession,
  suggestSessionTime,
} from ".";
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
  await db.policyDocument.createMany({
    data: [
      {
        slug: "tutor-policy",
        locale: "en",
        title: "Synthetic",
        body: "Synthetic policy",
        version: "1",
      },
      {
        slug: "tutee-policy",
        locale: "en",
        title: "Synthetic Tutee",
        body: "Synthetic tutee policy",
        version: "1",
      },
    ],
  });
  const [policy, tuteePolicy] = await Promise.all([
    currentPolicy(db, "tutor-policy"),
    currentPolicy(db, "tutee-policy"),
  ]);
  await db.policyAcceptance.createMany({
    data: [
      {
        userId: "bridge-tutor",
        slug: "tutor-policy",
        revision: policy.revision,
        snapshot: policy.documents,
        signature: "Synthetic Tutor",
      },
      {
        userId: "bridge-one-user",
        slug: "tutee-policy",
        revision: tuteePolicy.revision,
        snapshot: tuteePolicy.documents,
        signature: "Bridge One",
      },
      {
        userId: "bridge-two-user",
        slug: "tutee-policy",
        revision: tuteePolicy.revision,
        snapshot: tuteePolicy.documents,
        signature: "Bridge Two",
      },
    ],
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

it("records early same-day attendance for an arranged pause exception, surfaces it in History before endsAt, settles open negotiations, and tolerates deleted non-binding rooms", async () => {
  const tutorActor = { id: "bridge-tutor", tutorId: "bridge-tutor-profile" };
  const tuteeActor = { id: "bridge-one-user" };

  // Pause regular tutoring on 2026-10-26 and re-sync the planned window before session start.
  vi.setSystemTime(new Date("2026-10-26T00:05:00Z")); // 08:05 Asia/Shanghai (session is 15:00–15:45)
  const room = await db.room.create({
    data: { name: "Temporary Exception Room" },
  });
  const pauseOne = await db.programCalendarDay.create({
    data: {
      date: "2026-10-26",
      endDate: "2026-10-26",
      reason: "Synthetic holiday pause",
      schedulingEffect: "PAUSE_REGULAR",
    },
  });
  await db.programCalendarPolicyRevision.create({
    data: {
      date: pauseOne.date,
      endDate: pauseOne.endDate,
      schedulingEffect: pauseOne.schedulingEffect,
      active: true,
      version: pauseOne.version,
      effectiveAt: new Date(),
    },
  });
  await ensureSessionPlanningWindow(db, new Date("2026-10-26T00:05:00Z"));
  const pausedSource = await cohort();
  expect(pausedSource.status).toBe("CANCELLED");

  // 1. Arrange a RESCHEDULE exception on the paused date using a room that is deleted before acceptance.
  const rescheduledProposal = await proposeSession(db, tutorActor, {
    cohortId: pausedSource.id,
    expectedVersion: pausedSource.version,
    clientKey: randomUUID(),
    kind: "RESCHEDULE",
    scope: "ALL",
    pausedOnly: true,
    date: "2026-10-26",
    startMin: 900, // 15:00 Asia/Shanghai
    roomId: room.id,
    online: false,
  });
  const reqBeforeAccept = await db.sessionPlanningRequest.findUniqueOrThrow({
    where: { id: rescheduledProposal.id },
  });
  // Delete the non-binding room before acceptance so finishAgreement falls back to roomId = null.
  await db.room.delete({ where: { id: room.id } });
  await respondSession(db, tuteeActor, {
    requestId: reqBeforeAccept.id,
    offerId: reqBeforeAccept.currentOfferId!,
    expectedVersion: reqBeforeAccept.version,
    decision: "ACCEPT",
    clientKey: randomUUID(),
  });
  const agreedReschedule = await db.sessionPlanCohort.findUniqueOrThrow({
    where: { id: pausedSource.id },
  });
  expect(agreedReschedule.status).toBe("SCHEDULED");
  expect(agreedReschedule.roomId).toBeNull();

  // Open a competing reschedule request and suggestion before recording attendance early.
  await suggestSessionTime(db, tuteeActor, {
    cohortId: agreedReschedule.id,
    expectedVersion: agreedReschedule.version,
    clientKey: randomUUID(),
    date: "2026-10-26",
    startMin: 960,
    roomId: null,
    online: true,
  });
  const pendingFollowup = await proposeSession(db, tutorActor, {
    cohortId: agreedReschedule.id,
    expectedVersion: agreedReschedule.version,
    clientKey: randomUUID(),
    kind: "RESCHEDULE",
    scope: "ALL",
    date: "2026-10-26",
    startMin: 960,
    roomId: null,
    online: true,
  });

  // Submit attendance BEFORE the session time (08:10 Asia/Shanghai vs 15:00–15:45 planned).
  vi.setSystemTime(new Date("2026-10-26T00:10:00Z"));
  const beforeSessionTime = new Date("2026-10-26T00:10:00Z");
  await caller().tutor.submitAttendance({
    cohortId: agreedReschedule.id,
    expectedCohortVersion: agreedReschedule.version,
    pairingId: "bridge-pairing",
    date: new Date("2026-10-26T00:00:00Z"),
    tutorStatus: "PRESENT",
    startMin: 900,
    endMin: 945,
    online: true,
    comments: "Early exception attendance",
    ratingPreparedness: 5,
    ratingParticipation: 5,
    ratingUnderstanding: 5,
    ratingBehavior: 5,
    ratingProgress: 5,
    tutees: [{ tuteeId: "bridge-one", status: "PRESENT" }],
  });

  // Live agenda marks the cohort RECORDED and clears pending requests/suggestions.
  const tutorAgenda = await readSessionAgenda(
    db,
    tutorActor,
    "tutor",
    beforeSessionTime,
  );
  const recordedEntry = tutorAgenda.cohorts.find(
    (row) => row.id === agreedReschedule.id,
  );
  expect(recordedEntry).toMatchObject({
    status: "RECORDED",
    needsAttendance: false,
    canRecordAttendance: false,
  });
  expect(
    tutorAgenda.requests.some((row) => row.id === pendingFollowup.id),
  ).toBe(false);
  expect(
    tutorAgenda.suggestions.some((row) => row.cohortId === agreedReschedule.id),
  ).toBe(false);
  expect(
    (
      await db.sessionPlanningRequest.findUniqueOrThrow({
        where: { id: pendingFollowup.id },
      })
    ).status,
  ).toBe("STALE");

  // History view MUST immediately include the early-recorded exception before endsAt,
  // for both tutor and tutee, and preserve cursor pagination without leaking future
  // unrecorded cohorts.
  const tutorHistory = await readSessionAgendaHistory(
    db,
    tutorActor,
    { role: "tutor", view: "history", limit: 10 },
    beforeSessionTime,
  );
  expect(tutorHistory.cohorts.map((row) => row.id)).toEqual([
    agreedReschedule.id,
  ]);
  expect(tutorHistory.cohorts[0]).toMatchObject({
    status: "RECORDED",
    needsAttendance: false,
  });

  // Cursor pagination must compose with the history filter via AND so future
  // unrecorded cohorts (e.g. next week's 2026-11-02 session) never leak into History.
  const pagedTutorHistory = await readSessionAgendaHistory(
    db,
    tutorActor,
    {
      role: "tutor",
      view: "history",
      cursor: { startsAt: new Date("2026-12-01T00:00:00Z"), id: "zzz" },
      limit: 10,
    },
    beforeSessionTime,
  );
  expect(pagedTutorHistory.cohorts.map((row) => row.id)).toEqual([
    agreedReschedule.id,
  ]);

  const tuteeHistory = await readSessionAgendaHistory(
    db,
    tuteeActor,
    { role: "tutee", view: "history", limit: 10 },
    beforeSessionTime,
  );
  expect(tuteeHistory.cohorts.map((row) => row.id)).toEqual([
    agreedReschedule.id,
  ]);

  // Suggestions are rejected once attendance is recorded, even before startsAt.
  const recordedRow = await db.sessionPlanCohort.findUniqueOrThrow({
    where: { id: agreedReschedule.id },
  });
  await expect(
    suggestSessionTime(db, tuteeActor, {
      cohortId: recordedRow.id,
      expectedVersion: recordedRow.version,
      clientKey: randomUUID(),
      date: "2026-10-26",
      startMin: 1020,
      roomId: null,
      online: true,
    }),
  ).rejects.toMatchObject({ code: "CONFLICT" });

  // 2. Also verify the EXTRA pause-exception path (separate EXTRA SessionPlan)
  // recorded before session time, plus cancelled-peer isolation in tutee history.
  vi.setSystemTime(new Date("2026-11-02T00:05:00Z"));
  const nextWeekPaused = await db.sessionPlanCohort.findFirstOrThrow({
    where: { date: "2026-11-02" },
  });
  const pauseTwo = await db.programCalendarDay.create({
    data: {
      date: "2026-11-02",
      endDate: "2026-11-02",
      reason: "Synthetic second holiday pause",
      schedulingEffect: "PAUSE_REGULAR",
    },
  });
  await db.programCalendarPolicyRevision.create({
    data: {
      date: pauseTwo.date,
      endDate: pauseTwo.endDate,
      schedulingEffect: pauseTwo.schedulingEffect,
      active: true,
      version: pauseTwo.version,
      effectiveAt: new Date(),
    },
  });
  await ensureSessionPlanningWindow(db, new Date("2026-11-02T00:05:00Z"));
  const pausedNextWeek = await db.sessionPlanCohort.findUniqueOrThrow({
    where: { id: nextWeekPaused.id },
  });
  expect(pausedNextWeek.status).toBe("CANCELLED");

  const extraProposal = await proposeSession(db, tutorActor, {
    cohortId: pausedNextWeek.id,
    expectedVersion: pausedNextWeek.version,
    clientKey: randomUUID(),
    kind: "EXTRA",
    scope: "ONE",
    tuteeId: "bridge-one",
    pausedOnly: true,
    date: "2026-11-02",
    startMin: 960, // 16:00 Asia/Shanghai
    roomId: null,
    online: true,
  });
  const extraReq = await db.sessionPlanningRequest.findUniqueOrThrow({
    where: { id: extraProposal.id },
  });
  await respondSession(db, tuteeActor, {
    requestId: extraReq.id,
    offerId: extraReq.currentOfferId!,
    expectedVersion: extraReq.version,
    decision: "ACCEPT",
    clientKey: randomUUID(),
  });
  const extraCohort = await db.sessionPlanCohort.findFirstOrThrow({
    where: { plan: { kind: "EXTRA" }, date: "2026-11-02" },
  });
  // Attach a cancelled peer participant to ensure future cancelled participation
  // does not leak into that peer's History before endsAt.
  await db.sessionPlanParticipant.create({
    data: {
      planId: extraCohort.planId,
      cohortId: extraCohort.id,
      tuteeId: "bridge-two",
      status: "CANCELLED",
    },
  });

  vi.setSystemTime(new Date("2026-11-02T00:10:00Z"));
  const beforeExtraTime = new Date("2026-11-02T00:10:00Z");
  await caller().tutor.submitAttendance({
    cohortId: extraCohort.id,
    expectedCohortVersion: extraCohort.version,
    pairingId: "bridge-pairing",
    date: new Date("2026-11-02T00:00:00Z"),
    tutorStatus: "PRESENT",
    startMin: 960,
    endMin: 1005,
    online: true,
    comments: "Early extra exception attendance",
    ratingPreparedness: 5,
    ratingParticipation: 5,
    ratingUnderstanding: 5,
    ratingBehavior: 5,
    ratingProgress: 5,
    tutees: [{ tuteeId: "bridge-one", status: "PRESENT" }],
  });

  const tutorExtraHistory = await readSessionAgendaHistory(
    db,
    tutorActor,
    { role: "tutor", view: "history", limit: 10 },
    beforeExtraTime,
  );
  expect(tutorExtraHistory.cohorts.map((row) => row.id)).toContain(
    extraCohort.id,
  );
  expect(
    tutorExtraHistory.cohorts.find((row) => row.id === extraCohort.id),
  ).toMatchObject({ status: "RECORDED", kind: "EXTRA" });

  // Verify real multi-page cursor pagination across the early-recorded -> past boundary.
  const page1 = await readSessionAgendaHistory(
    db,
    tutorActor,
    { role: "tutor", view: "history", limit: 1 },
    beforeExtraTime,
  );
  expect(page1.cohorts.map((row) => row.id)).toEqual([extraCohort.id]);
  expect(page1.nextCursor).not.toBeNull();
  const page2 = await readSessionAgendaHistory(
    db,
    tutorActor,
    {
      role: "tutor",
      view: "history",
      cursor: page1.nextCursor ?? undefined,
      limit: 1,
    },
    beforeExtraTime,
  );
  expect(page2.cohorts.map((row) => row.id)).toEqual([agreedReschedule.id]);

  const attendedTuteeHistory = await readSessionAgendaHistory(
    db,
    tuteeActor,
    { role: "tutee", view: "history", limit: 10 },
    beforeExtraTime,
  );
  expect(attendedTuteeHistory.cohorts.map((row) => row.id)).toContain(
    extraCohort.id,
  );

  // Cancelled peer must NOT see the future cancelled extra cohort in History before endsAt.
  const cancelledPeerHistory = await readSessionAgendaHistory(
    db,
    { id: "bridge-two-user" },
    { role: "tutee", view: "history", limit: 10 },
    beforeExtraTime,
  );
  expect(cancelledPeerHistory.cohorts.map((row) => row.id)).not.toContain(
    extraCohort.id,
  );
});
