import { afterAll, beforeEach, expect, it, vi } from "vitest";

vi.mock("~/server/auth", () => ({ auth: async () => null }));

import { createCaller } from "~/server/api/root";
import { db } from "~/server/db";
import { assertIsolatedTestDatabase } from "~/test/database-guard";

assertIsolatedTestDatabase(process.env.DATABASE_URL);

const SLOT = "future-slot";
const ACTIVE = "future-current-term";
const PRIOR = "future-prior-term";
const TUTOR = "future-tutor";
const PAIRING = "future-current-pairing";
const ARCHIVED = "future-archived-pairing";
const actor = () =>
  createCaller({
    db,
    headers: new Headers(),
    session: {
      user: { id: "future-head", name: "Synthetic Head" },
      role: "HEAD",
      tutorId: null,
      expires: "2099-01-01T00:00:00Z",
    },
  });

const change = (preserveHistory = true) =>
  actor().admin.updateTimeSlot({
    id: SLOT,
    label: "Thursday B",
    dayOfWeek: 4,
    startMin: 1040,
    endMin: 1085,
    active: true,
    preserveHistory,
  });

beforeEach(async () => {
  // Serial integration fixtures may clear only this explicitly isolated database.
  assertIsolatedTestDatabase(process.env.DATABASE_URL);
  const tables = await db.$queryRaw<
    { tablename: string }[]
  >`SELECT tablename FROM pg_tables WHERE schemaname='public' AND tablename <> '_prisma_migrations'`;
  await db.$executeRawUnsafe(
    "TRUNCATE " +
      tables
        .map(({ tablename }) => '"' + tablename.replaceAll('"', '""') + '"')
        .join(",") +
      " CASCADE",
  );
  await db.user.create({
    data: { id: "future-head", email: "future-head@example.test", role: "HEAD", emailVerifiedAt: new Date() },
  });
  await db.term.createMany({
    data: [
      { id: ACTIVE, name: "Current", schoolYear: "26-27", quarter: "Q2", active: true },
      { id: PRIOR, name: "Prior", schoolYear: "26-27", quarter: "Q1", active: false },
    ],
  });
  await db.tutor.create({
    data: { id: TUTOR, englishName: "Synthetic Tutor", status: "ACTIVE" },
  });
  await db.room.createMany({
    data: [
      { id: "future-current-room", name: "Current room" },
      { id: "future-prior-room", name: "Prior room" },
    ],
  });
  await db.timeSlot.create({
    data: { id: SLOT, label: "Thursday B", dayOfWeek: 4, startMin: 1030, endMin: 1075 },
  });
  await db.pairing.createMany({
    data: [
      {
        id: PAIRING,
        tutorId: TUTOR,
        termId: ACTIVE,
        subject: "Synthetic Mathematics",
        dayOfWeek: 4,
        startMin: 1030,
        endMin: 1075,
        timeSlotId: SLOT,
        scheduleConfirmed: true,
        roomMode: "FIXED",
        roomId: "future-current-room",
      },
      {
        id: ARCHIVED,
        tutorId: TUTOR,
        termId: PRIOR,
        subject: "Synthetic Mathematics",
        dayOfWeek: 4,
        startMin: 1030,
        endMin: 1075,
        timeSlotId: SLOT,
        scheduleConfirmed: true,
        roomMode: "FIXED",
        roomId: "future-prior-room",
      },
    ],
  });
}, 20_000);

afterAll(() => db.$disconnect());

it("moves active schedules without consulting retired room constraints or rewriting recorded evidence", async () => {
  await db.roomUnavailability.create({
    data: { roomId: "future-prior-room", dayOfWeek: 4, startMin: 1040, endMin: 1440 },
  });
  const shared = {
    tutorId: TUTOR,
    pairingId: PAIRING,
    date: new Date("2026-01-01T00:00:00Z"),
    month: "2026-01",
    schoolYear: "25-26",
    quarter: "Q2" as const,
    tutorStatus: "PRESENT" as const,
    shFactor: 2,
    shCount: 1.5,
    durationMin: 45,
  };
  await db.session.createMany({
    data: [
      { ...shared, id: "future-attendance", timeSlotId: SLOT, startMin: 1030, endMin: 1075 },
      // A historical custom lesson would overlap if slot propagation rewrote it.
      { ...shared, id: "future-other-attendance", startMin: 1080, endMin: 1125 },
    ],
  });
  await db.sessionFlag.create({
    data: {
      id: "future-flag", sessionId: "future-attendance", tutorId: TUTOR,
      expected: 2, observed: 1, state: "PENALIZED", decisionNote: "Original decision",
    },
  });
  await db.serviceHourAdjustment.create({
    data: {
      id: "flag:future-flag", tutorId: TUTOR, month: "2026-01", schoolYear: "25-26",
      quarter: "Q2", type: "PUNISHMENT", amount: 0.5, reason: "Original deduction",
    },
  });
  const before = {
    archived: await db.pairing.findUniqueOrThrow({ where: { id: ARCHIVED } }),
    attendance: await db.session.findMany({ orderBy: { id: "asc" } }),
    flags: await db.sessionFlag.findMany(),
    adjustments: await db.serviceHourAdjustment.findMany(),
  };

  // The existing correction path deliberately keeps its stronger historical scope.
  await expect(change(false)).rejects.toMatchObject({ code: "CONFLICT" });
  expect(await change()).toMatchObject({ updatedPairings: 1, updatedSessions: 0 });
  expect(await db.pairing.findUniqueOrThrow({ where: { id: PAIRING } })).toMatchObject({
    startMin: 1040, endMin: 1085, timeSlotId: SLOT, scheduleConfirmed: true,
  });
  expect(await db.pairing.findUniqueOrThrow({ where: { id: ARCHIVED } })).toEqual(before.archived);
  expect(await db.session.findMany({ orderBy: { id: "asc" } })).toEqual(before.attendance);
  expect(await db.sessionFlag.findMany()).toEqual(before.flags);
  expect(await db.serviceHourAdjustment.findMany()).toEqual(before.adjustments);
});

it("still rejects current tutor conflicts and rolls back the catalog and assignments", async () => {
  await db.pairing.create({
    data: {
      id: "future-conflicting-pairing", tutorId: TUTOR, termId: ACTIVE,
      subject: "Synthetic Science", dayOfWeek: 4, startMin: 1080, endMin: 1125,
      scheduleConfirmed: true, roomMode: "NONE",
    },
  });
  const before = await db.pairing.findMany({ orderBy: { id: "asc" } });
  await expect(change()).rejects.toMatchObject({ code: "CONFLICT" });
  expect(await db.timeSlot.findUniqueOrThrow({ where: { id: SLOT } })).toMatchObject({
    startMin: 1030, endMin: 1075,
  });
  expect(await db.pairing.findMany({ orderBy: { id: "asc" } })).toEqual(before);
});

it("still rejects a current fixed room blackout", async () => {
  await db.roomUnavailability.create({
    data: { roomId: "future-current-room", dayOfWeek: 4, startMin: 1080, endMin: 1440 },
  });
  await expect(change()).rejects.toMatchObject({ code: "CONFLICT" });
  expect(await db.timeSlot.findUniqueOrThrow({ where: { id: SLOT } })).toMatchObject({ startMin: 1030 });
  expect(await db.pairing.findUniqueOrThrow({ where: { id: PAIRING } })).toMatchObject({ startMin: 1030 });
});

it("does not promote an unconfirmed current catalog placeholder into a scheduled assignment", async () => {
  await db.pairing.update({
    where: { id: PAIRING },
    data: { scheduleConfirmed: false, roomId: null },
  });
  const before = await db.pairing.findUniqueOrThrow({ where: { id: PAIRING } });
  expect(await change()).toMatchObject({ updatedPairings: 0, updatedSessions: 0 });
  expect(await db.pairing.findUniqueOrThrow({ where: { id: PAIRING } })).toEqual(before);
});

it("still rejects an explicitly agreed future extra session for the same tutor", async () => {
  const nextThursday = new Date(Date.now() + 14 * 86_400_000);
  while (nextThursday.getUTCDay() !== 4)
    nextThursday.setUTCDate(nextThursday.getUTCDate() + 1);
  const date = nextThursday.toISOString().slice(0, 10);
  await db.tutee.create({
    data: { id: "future-extra-learner", englishName: "Extra Learner", status: "ACTIVE" },
  });
  await db.sessionPlan.create({
    data: {
      id: "future-extra-plan", generationKey: "synthetic-future-extra", tutorId: TUTOR,
      termId: ACTIVE, originalDate: date, timeZone: "Asia/Shanghai", kind: "EXTRA",
      sourceFingerprint: "synthetic",
    },
  });
  await db.sessionPlanCohort.create({
    data: {
      id: "future-extra-cohort", planId: "future-extra-plan", date,
      startMin: 1040, endMin: 1085, startsAt: new Date(`${date}T09:20:00Z`),
      endsAt: new Date(`${date}T10:05:00Z`), status: "SCHEDULED", online: true,
    },
  });
  await db.sessionPlanParticipant.create({
    data: {
      planId: "future-extra-plan", cohortId: "future-extra-cohort",
      tuteeId: "future-extra-learner", status: "SCHEDULED", scheduleOverride: true,
    },
  });
  const before = await db.sessionPlanCohort.findUniqueOrThrow({ where: { id: "future-extra-cohort" } });
  await expect(change()).rejects.toMatchObject({ code: "CONFLICT" });
  expect(await db.sessionPlanCohort.findUniqueOrThrow({ where: { id: "future-extra-cohort" } })).toEqual(before);
  expect(await db.timeSlot.findUniqueOrThrow({ where: { id: SLOT } })).toMatchObject({ startMin: 1030 });
});

it.each(["edited", "covering"] as const)("ends continuation ownership with %s-slot availability without requeueing its learner", async (availability) => {
  await db.tutee.create({
    data: { id: "future-learner", englishName: "Synthetic Learner", intakeTermId: ACTIVE, status: "ACTIVE" },
  });
  await db.pairingTutee.create({ data: { pairingId: PAIRING, tuteeId: "future-learner" } });
  if (availability === "covering")
    await db.timeSlot.create({
      data: {
        id: "future-covering-slot", label: "Thursday availability",
        dayOfWeek: 4, startMin: 1020, endMin: 1100,
      },
    });
  await db.tutorAvailability.create({
    data: { tutorId: TUTOR, slotId: availability === "covering" ? "future-covering-slot" : SLOT },
  });
  const submittedAt = new Date("2026-10-30T00:00:00Z");
  await db.studentSurvey.create({
    data: {
      id: "future-request", email: "learner@example.test", intakeTermId: ACTIVE,
      tuteeId: "future-learner", payload: { slotIds: [SLOT] }, policyRevision: "synthetic",
      policySnapshot: {}, tokenHash: "future-request-token", expiresAt: submittedAt,
      submittedAt, confirmedAt: submittedAt,
    },
  });
  const snapshot = {
    tutorId: TUTOR, subject: "Synthetic Mathematics", sourceGroupId: null,
    dayOfWeek: 4, startMin: 1030, endMin: 1075, timeSlotId: SLOT,
  };
  await db.studentContinuationAssignment.create({
    data: {
      id: "future-continuation", surveyId: "future-request", sourcePairingId: ARCHIVED,
      sourceTuteeId: "synthetic-prior-learner", targetTermId: ACTIVE, targetPairingId: PAIRING,
      tuteeId: "future-learner", tutorId: TUTOR, status: "ASSIGNED", assignedAt: submittedAt,
      snapshot,
    },
  });
  const beforeSurvey = await db.studentSurvey.findUniqueOrThrow({ where: { id: "future-request" } });

  await change();

  expect(await db.pairing.findUniqueOrThrow({ where: { id: PAIRING } })).toMatchObject({
    startMin: 1040, endMin: 1085, scheduleConfirmed: true, timeSlotId: SLOT,
  });
  expect(await db.pairingTutee.count({ where: { pairingId: PAIRING, tuteeId: "future-learner" } })).toBe(1);
  expect(await db.tutee.findUniqueOrThrow({ where: { id: "future-learner" } })).toMatchObject({ status: "ACTIVE" });
  expect(await db.studentSurvey.findUniqueOrThrow({ where: { id: "future-request" } })).toEqual(beforeSurvey);
  expect(await db.studentContinuationAssignment.findUniqueOrThrow({ where: { id: "future-continuation" } })).toMatchObject({
    status: "RELEASED", reason: "SOURCE_CHANGED", snapshot,
  });
  const notes = await db.notification.findMany({ where: { event: "student_continuation_released" } });
  expect(notes.length).toBeGreaterThan(0);
  expect(notes.every((note) => (note.body ?? "").includes("updated separately"))).toBe(true);
});

async function detachedContinuation(tutorId: string, startMin: number) {
  const pairingId = "future-detached-pairing";
  const learnerId = "future-detached-learner";
  if (tutorId !== TUTOR)
    await db.tutor.create({
      data: { id: tutorId, englishName: "Detached Tutor", status: "ACTIVE" },
    });
  await db.user.create({
    data: {
      id: "future-detached-tutor-user", email: "detached-tutor@example.test",
      role: "TUTOR", tutorId,
    },
  });
  await db.tutorAvailability.create({ data: { tutorId, slotId: SLOT } });
  await db.tutee.create({
    data: { id: learnerId, englishName: "Detached Learner", intakeTermId: ACTIVE, status: "ACTIVE" },
  });
  const tuple = {
    tutorId, subject: "Detached Mathematics", dayOfWeek: 4,
    startMin, endMin: startMin + 45, scheduleConfirmed: true, roomMode: "NONE" as const,
  };
  await db.pairing.create({
    data: { ...tuple, id: "future-detached-source", termId: PRIOR, timeSlotId: SLOT },
  });
  await db.pairing.create({
    data: {
      ...tuple, id: pairingId, termId: ACTIVE, timeSlotId: null,
      tutees: { create: { tuteeId: learnerId } },
    },
  });
  const submittedAt = new Date("2026-10-30T00:00:00Z");
  await db.studentSurvey.create({
    data: {
      id: "future-detached-request", email: "detached-learner@example.test",
      intakeTermId: ACTIVE, tuteeId: learnerId, payload: { slotIds: [SLOT] },
      policyRevision: "synthetic", policySnapshot: {}, tokenHash: "future-detached-token",
      expiresAt: submittedAt, submittedAt, confirmedAt: submittedAt,
    },
  });
  await db.studentContinuationAssignment.create({
    data: {
      id: "future-detached-continuation", surveyId: "future-detached-request",
      sourcePairingId: "future-detached-source", sourceTuteeId: "synthetic-prior-learner",
      targetTermId: ACTIVE, targetPairingId: pairingId, tuteeId: learnerId, tutorId,
      status: "ASSIGNED", assignedAt: submittedAt,
      snapshot: {
        tutorId, subject: tuple.subject, sourceGroupId: null, dayOfWeek: 4,
        startMin, endMin: startMin + 45, timeSlotId: SLOT,
      },
    },
  });
  return async () => ({
    pairing: await db.pairing.findUniqueOrThrow({ where: { id: pairingId } }),
    roster: await db.pairingTutee.findMany({ where: { pairingId } }),
    learner: await db.tutee.findUniqueOrThrow({ where: { id: learnerId } }),
    continuation: await db.studentContinuationAssignment.findUniqueOrThrow({ where: { id: "future-detached-continuation" } }),
    survey: await db.studentSurvey.findUniqueOrThrow({ where: { id: "future-detached-request" } }),
  });
}

it("preserves a detached agreement when its tutor only selected the edited availability slot", async () => {
  const snapshot = await detachedContinuation("future-availability-only-tutor", 1030);
  const before = await snapshot();

  await change();

  expect(await snapshot()).toEqual(before);
  expect(await db.pairing.findUniqueOrThrow({ where: { id: PAIRING } })).toMatchObject({ startMin: 1040 });
  expect(await db.notification.count({ where: { event: "student_continuation_released" } })).toBe(0);
});

it("preserves the moved tutor's unrelated detached agreement covered by the former wider slot", async () => {
  // The old broad availability covers two independent commitments. Moving one
  // linked assignment does not authorize releasing the earlier explicit lesson.
  await db.timeSlot.update({ where: { id: SLOT }, data: { startMin: 900 } });
  const snapshot = await detachedContinuation(TUTOR, 900);
  const before = await snapshot();

  await change();

  expect(await snapshot()).toEqual(before);
  expect(await db.pairing.findUniqueOrThrow({ where: { id: PAIRING } })).toMatchObject({ startMin: 1040 });
  expect(await db.notification.count({ where: { event: "student_continuation_released" } })).toBe(0);
});

it("still reconciles active tutor continuations when deactivating a slot with preserveHistory enabled", async () => {
  const snapshot = await detachedContinuation("future-disable-tutor", 1030);

  await actor().admin.updateTimeSlot({
    id: SLOT,
    label: "Thursday Block B",
    dayOfWeek: 4,
    startMin: 1030,
    endMin: 1075,
    active: false,
    preserveHistory: true,
  });

  const after = await snapshot();
  expect(after.continuation).toMatchObject({
    status: "RELEASED",
    reason: "SLOT_UNAVAILABLE",
  });
  expect(after.roster).toHaveLength(0);
});
