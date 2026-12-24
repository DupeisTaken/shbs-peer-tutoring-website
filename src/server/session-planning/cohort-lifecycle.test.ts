import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { plannedWindow } from "~/lib/session-planning";
import { db } from "~/server/db";
import { currentPolicy } from "~/server/policy-acceptance";
import { inTransaction, lockEntity } from "~/server/transactions";
import { assertIsolatedTestDatabase } from "~/test/database-guard";
import { resetTestDatabase } from "~/test/db-reset";
import {
  applyNewSessionSchedule,
  ensureSessionPlanningWindow,
  invalidateSessionPlansForPairings,
  materializePreCutoverPlansForPairings,
} from ".";
import * as publicationValidation from "./publication-validation";
import { datedUnavailableRooms } from "./room-occupancy";

assertIsolatedTestDatabase(process.env.DATABASE_URL);

const TZ = "Asia/Shanghai";
const tutor = { id: "lc-tutor-user", tutorId: "lc-tutor" };
const tutor2 = { id: "lc-tutor2-user", tutorId: "lc-tutor2" };
const baseNow = new Date("2026-10-26T00:00:00Z"); // Mon 08:00 Asia/Shanghai

beforeEach(async () => {
  await resetTestDatabase(db);
  await db.programSettings.create({ data: { timeZone: TZ } });
  await db.term.create({
    data: {
      id: "lc-term",
      name: "Lifecycle Term",
      schoolYear: "26-27",
      quarter: "Q1",
      active: true,
      startDate: new Date("2026-10-01T00:00:00Z"),
      endDate: new Date("2026-12-01T00:00:00Z"),
    },
  });
  await db.room.createMany({
    data: [
      { id: "lc-room-a", name: "LC 101" },
      { id: "lc-room-b", name: "LC 102" },
    ],
  });
  await db.tutor.createMany({
    data: [
      { id: tutor.tutorId, englishName: "Lifecycle Tutor", status: "ACTIVE" },
      { id: tutor2.tutorId, englishName: "Lifecycle Tutor Two", status: "ACTIVE" },
    ],
  });
  await db.tutee.createMany({
    data: [
      { id: "lc-one", englishName: "Learner One", status: "ACTIVE" },
      { id: "lc-two", englishName: "Learner Two", status: "ACTIVE" },
      { id: "lc-three", englishName: "Learner Three", status: "ACTIVE" },
    ],
  });
  await db.user.createMany({
    data: [
      {
        id: tutor.id,
        email: "lc-tutor@example.test",
        tutorId: tutor.tutorId,
        role: "TUTOR",
        emailVerifiedAt: baseNow,
      },
      {
        id: tutor2.id,
        email: "lc-tutor2@example.test",
        tutorId: tutor2.tutorId,
        role: "TUTOR",
        emailVerifiedAt: baseNow,
      },
      {
        id: "lc-one-user",
        email: "lc-one@example.test",
        studentId: "lc-one",
        tuteeMember: true,
        emailVerifiedAt: baseNow,
      },
      {
        id: "lc-two-user",
        email: "lc-two@example.test",
        studentId: "lc-two",
        tuteeMember: true,
        emailVerifiedAt: baseNow,
      },
      {
        id: "lc-three-user",
        email: "lc-three@example.test",
        studentId: "lc-three",
        tuteeMember: true,
        emailVerifiedAt: baseNow,
      },
    ],
  });
  await db.policyDocument.createMany({
    data: [
      {
        slug: "tutor-policy",
        locale: "en",
        title: "Tutor policy",
        body: "Tutor rules",
        version: "1",
      },
      {
        slug: "tutee-policy",
        locale: "en",
        title: "Tutee policy",
        body: "Tutee rules",
        version: "1",
      },
    ],
  });
  const [tutorPolicy, tuteePolicy] = await Promise.all([
    currentPolicy(db, "tutor-policy"),
    currentPolicy(db, "tutee-policy"),
  ]);
  await db.policyAcceptance.createMany({
    data: [
      {
        userId: tutor.id,
        slug: "tutor-policy",
        revision: tutorPolicy.revision,
        snapshot: tutorPolicy.documents,
        signature: "Lifecycle Tutor",
      },
      {
        userId: tutor2.id,
        slug: "tutor-policy",
        revision: tutorPolicy.revision,
        snapshot: tutorPolicy.documents,
        signature: "Lifecycle Tutor Two",
      },
      {
        userId: "lc-one-user",
        slug: "tutee-policy",
        revision: tuteePolicy.revision,
        snapshot: tuteePolicy.documents,
        signature: "Learner One",
      },
      {
        userId: "lc-two-user",
        slug: "tutee-policy",
        revision: tuteePolicy.revision,
        snapshot: tuteePolicy.documents,
        signature: "Learner Two",
      },
      {
        userId: "lc-three-user",
        slug: "tutee-policy",
        revision: tuteePolicy.revision,
        snapshot: tuteePolicy.documents,
        signature: "Learner Three",
      },
    ],
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

afterAll(async () => {
  await db.$disconnect();
});

describe("#1453: invalidateSessionPlansForPairings preserves early-recorded future cohorts", () => {
  it.each(["calendarSuppressed", "tutoringPauseSuppressed"] as const)(
    "keeps an early-recorded future cohort RECORDED with saved Session, excuses, and zero cancellation notices when a %s participant exists",
    async (suppressionFlag) => {
      const pairing = await db.pairing.create({
        data: {
          id: "lc-pairing-1453",
          tutorId: tutor.tutorId,
          termId: "lc-term",
          subject: "Math",
          dayOfWeek: 1,
          startMin: 900,
          endMin: 945,
          scheduleConfirmed: true,
          roomId: "lc-room-a",
          roomMode: "FIXED",
          tutees: { create: [{ tuteeId: "lc-one" }, { tuteeId: "lc-two" }] },
        },
      });
      const window = plannedWindow(
        { date: "2026-10-26", startMin: 900, roomId: "lc-room-a", online: false },
        TZ,
      );
      const plan = await db.sessionPlan.create({
        data: {
          generationKey: `regular:lc-term:${pairing.id}:2026-10-26:fp`,
          tutorId: tutor.tutorId,
          termId: "lc-term",
          originalDate: "2026-10-26",
          timeZone: TZ,
          sourceFingerprint: "fp-1453",
          sourceScheduleFingerprint: "sched-1453",
          assignments: {
            create: {
              pairingId: pairing.id,
              subject: "Math",
              tuteeIds: ["lc-one", "lc-two"],
              primary: true,
            },
          },
        },
      });
      const cohort = await db.sessionPlanCohort.create({
        data: {
          planId: plan.id,
          ...window,
          status: "RECORDED",
          version: 1,
        },
      });
      const scheduledParticipant = await db.sessionPlanParticipant.create({
        data: {
          planId: plan.id,
          cohortId: cohort.id,
          tuteeId: "lc-one",
          status: "SCHEDULED",
          version: 1,
        },
      });
      const suppressedParticipant = await db.sessionPlanParticipant.create({
        data: {
          planId: plan.id,
          cohortId: cohort.id,
          tuteeId: "lc-two",
          status: "CANCELLED",
          [suppressionFlag]: true,
          version: 1,
        },
      });
      const savedSession = await db.session.create({
        data: {
          planningCohortId: cohort.id,
          pairingId: pairing.id,
          tutorId: tutor.tutorId,
          date: window.startsAt,
          startMin: window.startMin,
          endMin: window.endMin,
          durationMin: 45,
          shFactor: 1,
          shCount: 0.75,
          month: "2026-10",
          schoolYear: "26-27",
          quarter: "Q1",
        },
      });
      const excuse = await db.sessionTuteeExcuse.create({
        data: {
          cohortId: cohort.id,
          tuteeId: "lc-one",
          submittedById: "lc-one-user",
          status: "EXCUSED",
          reason: "Doctor appointment",
          submittedAt: baseNow,
        },
      });

      // Change pairing membership so sourceIsCurrent returns false.
      await db.pairingTutee.delete({
        where: { pairingId_tuteeId: { pairingId: pairing.id, tuteeId: "lc-one" } },
      });

      // Run invalidation before startsAt (08:00 < 15:00 Shanghai).
      await inTransaction(db, async (tx) => {
        await lockEntity(tx, "program:period");
        await invalidateSessionPlansForPairings(tx, [pairing.id], baseNow);
      });

      const cohortAfter = await db.sessionPlanCohort.findUniqueOrThrow({
        where: { id: cohort.id },
      });
      expect(cohortAfter.status).toBe("RECORDED");
      expect(cohortAfter.version).toBe(1);

      const scheduledAfter = await db.sessionPlanParticipant.findUniqueOrThrow({
        where: { id: scheduledParticipant.id },
      });
      expect(scheduledAfter.status).toBe("SCHEDULED");
      expect(scheduledAfter.version).toBe(1);

      const suppressedAfter = await db.sessionPlanParticipant.findUniqueOrThrow({
        where: { id: suppressedParticipant.id },
      });
      expect(suppressedAfter[suppressionFlag]).toBe(true);
      expect(suppressedAfter.version).toBe(1);

      const sessionAfter = await db.session.findUniqueOrThrow({
        where: { id: savedSession.id },
      });
      expect(sessionAfter.planningCohortId).toBe(cohort.id);

      const excuseAfter = await db.sessionTuteeExcuse.findUniqueOrThrow({
        where: { id: excuse.id },
      });
      expect(excuseAfter.status).toBe("EXCUSED");

      const planAfter = await db.sessionPlan.findUniqueOrThrow({
        where: { id: plan.id },
      });
      expect(planAfter.sourceScheduleFingerprint).toBe("sched-1453");

      const notices = await db.sessionNotice.count({
        where: { event: "cancelled" },
      });
      expect(notices).toBe(0);
    },
  );

  it("cancels only the unrecorded future cohort on a mixed SessionPlan while keeping the early-recorded cohort and plan fingerprint intact", async () => {
    const pairing = await db.pairing.create({
      data: {
        id: "lc-pairing-1453-mixed",
        tutorId: tutor.tutorId,
        termId: "lc-term",
        subject: "Physics",
        dayOfWeek: 1,
        startMin: 900,
        endMin: 945,
        scheduleConfirmed: true,
        roomId: "lc-room-a",
        roomMode: "FIXED",
        tutees: {
          create: [
            { tuteeId: "lc-one" },
            { tuteeId: "lc-two" },
            { tuteeId: "lc-three" },
          ],
        },
      },
    });
    const recordedWindow = plannedWindow(
      { date: "2026-10-26", startMin: 900, roomId: "lc-room-a", online: false },
      TZ,
    );
    const futureWindow = plannedWindow(
      { date: "2026-10-27", startMin: 960, roomId: "lc-room-b", online: false },
      TZ,
    );
    const plan = await db.sessionPlan.create({
      data: {
        generationKey: `regular:lc-term:${pairing.id}:2026-10-26:mixed`,
        tutorId: tutor.tutorId,
        termId: "lc-term",
        originalDate: "2026-10-26",
        timeZone: TZ,
        sourceFingerprint: "fp-mixed",
        sourceScheduleFingerprint: "sched-mixed",
        assignments: {
          create: {
            pairingId: pairing.id,
            subject: "Physics",
            tuteeIds: ["lc-one", "lc-two", "lc-three"],
            primary: true,
          },
        },
      },
    });
    const recordedCohort = await db.sessionPlanCohort.create({
      data: {
        planId: plan.id,
        ...recordedWindow,
        status: "RECORDED",
        version: 1,
      },
    });
    const unrecordedCohort = await db.sessionPlanCohort.create({
      data: {
        planId: plan.id,
        ...futureWindow,
        rescheduled: true,
        status: "SCHEDULED",
        version: 1,
      },
    });
    await db.sessionPlanParticipant.createMany({
      data: [
        {
          planId: plan.id,
          cohortId: recordedCohort.id,
          tuteeId: "lc-one",
          status: "SCHEDULED",
        },
        {
          planId: plan.id,
          cohortId: recordedCohort.id,
          tuteeId: "lc-two",
          status: "CANCELLED",
          calendarSuppressed: true,
        },
        {
          planId: plan.id,
          cohortId: unrecordedCohort.id,
          tuteeId: "lc-three",
          status: "SCHEDULED",
          scheduleOverride: true,
        },
      ],
    });
    const savedSession = await db.session.create({
      data: {
        planningCohortId: recordedCohort.id,
        pairingId: pairing.id,
        tutorId: tutor.tutorId,
        date: recordedWindow.startsAt,
        startMin: recordedWindow.startMin,
        endMin: recordedWindow.endMin,
        durationMin: 45,
        shFactor: 1,
        shCount: 0.75,
        month: "2026-10",
        schoolYear: "26-27",
        quarter: "Q1",
      },
    });
    const recordedExcuse = await db.sessionTuteeExcuse.create({
      data: {
        cohortId: recordedCohort.id,
        tuteeId: "lc-one",
        submittedById: "lc-one-user",
        status: "APPROVED",
        reason: "Approved before attendance",
        submittedAt: baseNow,
      },
    });
    const unrecordedExcuse = await db.sessionTuteeExcuse.create({
      data: {
        cohortId: unrecordedCohort.id,
        tuteeId: "lc-three",
        submittedById: "lc-three-user",
        status: "EXCUSED",
        reason: "Upcoming excused absence",
        submittedAt: baseNow,
      },
    });

    // Mutate pairing membership so sourceIsCurrent is false.
    await db.pairingTutee.delete({
      where: { pairingId_tuteeId: { pairingId: pairing.id, tuteeId: "lc-three" } },
    });

    await inTransaction(db, async (tx) => {
      await lockEntity(tx, "program:period");
      await invalidateSessionPlansForPairings(tx, [pairing.id], baseNow);
    });

    // Recorded cohort, its saved Session, and its excuse stay completely intact.
    expect(
      await db.sessionPlanCohort.findUniqueOrThrow({
        where: { id: recordedCohort.id },
      }),
    ).toMatchObject({ status: "RECORDED", version: 1 });
    expect(
      await db.session.findUniqueOrThrow({ where: { id: savedSession.id } }),
    ).toMatchObject({ planningCohortId: recordedCohort.id });
    expect(
      await db.sessionTuteeExcuse.findUniqueOrThrow({
        where: { id: recordedExcuse.id },
      }),
    ).toMatchObject({ status: "APPROVED" });

    // Unrecorded sibling cohort and its excuse are cancelled.
    expect(
      await db.sessionPlanCohort.findUniqueOrThrow({
        where: { id: unrecordedCohort.id },
      }),
    ).toMatchObject({ status: "CANCELLED", version: 2 });
    expect(
      await db.sessionTuteeExcuse.findUniqueOrThrow({
        where: { id: unrecordedExcuse.id },
      }),
    ).toMatchObject({ status: "CANCELLED" });

    // Plan fingerprint must NOT be flipped to "invalidated" while a recorded cohort remains.
    expect(
      await db.sessionPlan.findUniqueOrThrow({ where: { id: plan.id } }),
    ).toMatchObject({ sourceScheduleFingerprint: "sched-mixed" });

    // Cancellation notices exist only for the unrecorded cohort, never for the recorded one.
    const cancelledNotices = await db.sessionNotice.findMany({
      where: { event: "cancelled" },
    });
    expect(cancelledNotices.length).toBeGreaterThan(0);
    expect(
      cancelledNotices.every((notice) =>
        notice.dedupeKey.startsWith(`cohort:${unrecordedCohort.id}:`),
      ),
    ).toBe(true);
  });

  it("defensively skips a future SCHEDULED cohort that already has a linked Session row", async () => {
    const pairing = await db.pairing.create({
      data: {
        id: "lc-pairing-1453-session-guard",
        tutorId: tutor.tutorId,
        termId: "lc-term",
        subject: "Biology",
        dayOfWeek: 1,
        startMin: 900,
        endMin: 945,
        scheduleConfirmed: true,
        roomMode: "NONE",
        tutees: { create: [{ tuteeId: "lc-one" }] },
      },
    });
    const window = plannedWindow(
      { date: "2026-10-26", startMin: 900, roomId: null, online: false },
      TZ,
    );
    const plan = await db.sessionPlan.create({
      data: {
        generationKey: `regular:lc-term:${pairing.id}:2026-10-26:guard`,
        tutorId: tutor.tutorId,
        termId: "lc-term",
        originalDate: "2026-10-26",
        timeZone: TZ,
        sourceFingerprint: "fp-guard",
        sourceScheduleFingerprint: "sched-guard",
        assignments: {
          create: {
            pairingId: pairing.id,
            subject: "Biology",
            tuteeIds: ["lc-one"],
            primary: true,
          },
        },
      },
    });
    const cohort = await db.sessionPlanCohort.create({
      data: {
        planId: plan.id,
        ...window,
        status: "SCHEDULED",
        version: 1,
      },
    });
    await db.sessionPlanParticipant.create({
      data: {
        planId: plan.id,
        cohortId: cohort.id,
        tuteeId: "lc-one",
        status: "SCHEDULED",
      },
    });
    await db.session.create({
      data: {
        planningCohortId: cohort.id,
        pairingId: pairing.id,
        tutorId: tutor.tutorId,
        date: window.startsAt,
        startMin: window.startMin,
        endMin: window.endMin,
        durationMin: 45,
        shFactor: 1,
        shCount: 0.75,
        month: "2026-10",
        schoolYear: "26-27",
        quarter: "Q1",
      },
    });
    await db.pairingTutee.delete({
      where: { pairingId_tuteeId: { pairingId: pairing.id, tuteeId: "lc-one" } },
    });

    await inTransaction(db, async (tx) => {
      await lockEntity(tx, "program:period");
      await invalidateSessionPlansForPairings(tx, [pairing.id], baseNow);
    });

    expect(
      await db.sessionPlanCohort.findUniqueOrThrow({ where: { id: cohort.id } }),
    ).toMatchObject({ status: "SCHEDULED", version: 1 });
    expect(
      await db.sessionNotice.count({ where: { event: "cancelled" } }),
    ).toBe(0);
  });

  it.each(["maintenance", "pre-cutover", "split"] as const)(
    "%s preserves an early-recorded future cohort without republishing it after a roster change",
    async (path) => {
    const split = path === "split";
    const pairing = await db.pairing.create({
      data: {
        id: "lc-pairing-1453-window",
        tutorId: tutor.tutorId,
        termId: "lc-term",
        subject: "Geography",
        dayOfWeek: 1,
        startMin: 900,
        endMin: 945,
        scheduleConfirmed: true,
        roomId: "lc-room-a",
        roomMode: "FIXED",
        tutees: { create: [{ tuteeId: "lc-one" }, { tuteeId: "lc-two" }, ...(split ? [{ tuteeId: "lc-three" }] : [])] },
      },
    });
    const window = plannedWindow(
      { date: "2026-10-26", startMin: split ? 780 : 900, roomId: "lc-room-a", online: false },
      TZ,
    );
    const plan = await db.sessionPlan.create({
      data: {
        generationKey: `regular:lc-term:${pairing.id}:2026-10-26:win`,
        tutorId: tutor.tutorId,
        termId: "lc-term",
        originalDate: "2026-10-26",
        timeZone: TZ,
        sourceFingerprint: "fp-win",
        sourceScheduleFingerprint: "sched-win",
        assignments: {
          create: {
            pairingId: pairing.id,
            subject: "Geography",
            tuteeIds: split ? ["lc-one", "lc-two", "lc-three"] : ["lc-one", "lc-two"],
            primary: true,
          },
        },
      },
    });
    const cohort = await db.sessionPlanCohort.create({
      data: {
        planId: plan.id,
        ...window,
        rescheduled: split,
        status: "RECORDED",
        version: 1,
      },
    });
    await db.sessionPlanParticipant.createMany({
      data: [
        {
          planId: plan.id,
          cohortId: cohort.id,
          tuteeId: "lc-one",
          status: "SCHEDULED",
        },
        {
          planId: plan.id,
          cohortId: cohort.id,
          tuteeId: "lc-two",
          status: "CANCELLED",
          calendarSuppressed: path !== "pre-cutover",
          tutoringPauseSuppressed: path === "pre-cutover",
        },
      ],
    });
    if (split) {
      await db.sessionPlanCohort.create({
        data: {
          planId: plan.id,
          ...plannedWindow({ date: plan.originalDate, startMin: 900, roomId: "lc-room-a", online: false }, TZ),
          participants: { create: { planId: plan.id, tuteeId: "lc-three" } },
        },
      });
    }
    const savedSession = await db.session.create({
      data: {
        planningCohortId: cohort.id,
        pairingId: pairing.id,
        tutorId: tutor.tutorId,
        date: window.startsAt,
        startMin: window.startMin,
        endMin: window.endMin,
        durationMin: 45,
        shFactor: 1,
        shCount: 0.75,
        month: "2026-10",
        schoolYear: "26-27",
        quarter: "Q1",
      },
    });
    const excuse = await db.sessionTuteeExcuse.create({
      data: {
        cohortId: cohort.id,
        tuteeId: "lc-one",
        submittedById: "lc-one-user",
        status: "EXCUSED",
        reason: "Early recorded excuse",
        submittedAt: baseNow,
      },
    });

    // Mutate pairing membership and run full maintenance pass before startsAt.
    await db.pairingTutee.delete({
      where: { pairingId_tuteeId: { pairingId: pairing.id, tuteeId: "lc-two" } },
    });
    if (path !== "pre-cutover") {
      await ensureSessionPlanningWindow(db, baseNow, { force: true });
    } else {
      await inTransaction(db, async (tx) => {
        await lockEntity(tx, "program:period");
        await lockEntity(tx, "planned-room-schedule");
        await materializePreCutoverPlansForPairings(
          tx, [pairing.id], "2026-11-09", baseNow,
        );
      });
    }

    expect(await db.sessionPlanCohort.count({
      where: { plan: { tutorId: tutor.tutorId }, startsAt: window.startsAt, status: "SCHEDULED" },
    })).toBe(0);
    expect(await db.sessionNotice.count({
      where: { event: "schedule_updated", context: { path: ["startsAt"], equals: window.startsAt.toISOString() } },
    })).toBe(0);
    expect(await db.sessionPlanParticipant.findMany({
      where: { cohort: { date: plan.originalDate, status: "SCHEDULED" } },
      select: { tuteeId: true },
    })).toEqual(split ? [{ tuteeId: "lc-three" }] : []);
    expect(await db.sessionPlanCohort.findMany({
      where: { plan: { tutorId: tutor.tutorId }, date: "2026-11-02", status: "SCHEDULED" },
      select: { participants: { select: { tuteeId: true }, orderBy: { tuteeId: "asc" } } },
    })).toEqual([{ participants: [{ tuteeId: "lc-one" }, ...(split ? [{ tuteeId: "lc-three" }] : [])] }]);

    expect(
      await db.sessionPlanCohort.findUniqueOrThrow({ where: { id: cohort.id } }),
    ).toMatchObject({ status: "RECORDED", version: 1 });
    expect(
      await db.session.findUniqueOrThrow({ where: { id: savedSession.id } }),
    ).toMatchObject({ planningCohortId: cohort.id });
    expect(
      await db.sessionTuteeExcuse.findUniqueOrThrow({ where: { id: excuse.id } }),
    ).toMatchObject({ status: "EXCUSED" });
    expect(
      await db.sessionNotice.count({
        where: {
          event: "cancelled",
          dedupeKey: { startsWith: `cohort:${cohort.id}:` },
        },
      }),
    ).toBe(0);
  });
});

describe("#1454: applyNewSessionSchedule cancels emptied source cohort when suppressed/paused participants exist", () => {
  it.each(["calendarSuppressed", "tutoringPauseSuppressed"] as const)(
    "cancels the emptied source cohort, bumps version, preserves %s participant metadata, and reconciles pending EXTRA requests",
    async (suppressionFlag) => {
      const pairing = await db.pairing.create({
        data: {
          id: `lc-pairing-1454-${suppressionFlag}`,
          tutorId: tutor.tutorId,
          termId: "lc-term",
          subject: "Chemistry",
          // New recurring slot: Tuesday 15:00 effective next Monday (2026-11-02).
          dayOfWeek: 2,
          startMin: 900,
          endMin: 945,
          scheduleConfirmed: true,
          scheduleEffectiveFrom: "2026-11-02",
          roomId: "lc-room-a",
          roomMode: "FIXED",
          tutees: { create: [{ tuteeId: "lc-one" }, { tuteeId: "lc-two" }] },
        },
      });
      // Kept pre-cutover cohort on Thursday 2026-10-29 15:00.
      const sourceWindow = plannedWindow(
        { date: "2026-10-29", startMin: 900, roomId: "lc-room-a", online: false },
        TZ,
      );
      const extraWindow = plannedWindow(
        { date: "2026-10-30", startMin: 960, roomId: "lc-room-b", online: false },
        TZ,
      );
      const plan = await db.sessionPlan.create({
        data: {
          generationKey: `regular:lc-term:${pairing.id}:2026-10-29:fp`,
          tutorId: tutor.tutorId,
          termId: "lc-term",
          originalDate: "2026-10-29",
          timeZone: TZ,
          sourceFingerprint: "fp-1454",
          sourceScheduleFingerprint: "sched-1454",
          assignments: {
            create: {
              pairingId: pairing.id,
              subject: "Chemistry",
              tuteeIds: ["lc-one", "lc-two"],
              primary: true,
            },
          },
        },
      });
      const sourceCohort = await db.sessionPlanCohort.create({
        data: {
          planId: plan.id,
          ...sourceWindow,
          status: "SCHEDULED",
          rescheduled: false,
          version: 1,
        },
      });
      const activeParticipant = await db.sessionPlanParticipant.create({
        data: {
          planId: plan.id,
          cohortId: sourceCohort.id,
          tuteeId: "lc-one",
          status: "SCHEDULED",
          version: 1,
        },
      });
      const suppressedParticipant = await db.sessionPlanParticipant.create({
        data: {
          planId: plan.id,
          cohortId: sourceCohort.id,
          tuteeId: "lc-two",
          status: "CANCELLED",
          [suppressionFlag]: true,
          version: 1,
        },
      });
      // Open pending EXTRA request anchored on sourceCohort.
      const extraReq = await db.sessionPlanningRequest.create({
        data: {
          planId: plan.id,
          cohortId: sourceCohort.id,
          kind: "EXTRA",
          scope: "ONE",
          participantIds: ["lc-one"],
          status: "PENDING",
          stage: 1,
          version: 1,
        },
      });
      const extraOffer = await db.sessionPlanningOffer.create({
        data: {
          requestId: extraReq.id,
          sequence: 1,
          authorKey: `tutor:${tutor.tutorId}`,
          ...extraWindow,
          cutoffAt: sourceWindow.startsAt,
          responses: {
            create: [
              {
                actorKey: `tutor:${tutor.tutorId}`,
                actorUserId: tutor.id,
                state: "ACCEPTED",
                acceptedBy: "AUTHOR",
                respondedAt: baseNow,
              },
              {
                actorKey: "tutee:lc-one",
                actorUserId: "lc-one-user",
                state: "PENDING",
                deliveredAt: baseNow,
                deadline: new Date(baseNow.getTime() + 24 * 60 * 60_000),
              },
            ],
          },
        },
      });
      await db.sessionPlanningRequest.update({
        where: { id: extraReq.id },
        data: { currentOfferId: extraOffer.id },
      });

      const applied = await applyNewSessionSchedule(
        db,
        tutor,
        {
          cohortId: sourceCohort.id,
          expectedVersion: sourceCohort.version,
          clientKey: randomUUID(),
        },
        baseNow,
      );

      // Suppressed participant kept the source row intact as a split rather than mutating its date in-place.
      expect(applied.cohortId).not.toBe(sourceCohort.id);
      expect(applied).toMatchObject({
        date: "2026-10-27",
        startMin: 900,
        endMin: 945,
      });

      // Emptied source cohort MUST be CANCELLED with bumped version.
      const sourceAfter = await db.sessionPlanCohort.findUniqueOrThrow({
        where: { id: sourceCohort.id },
      });
      expect(sourceAfter.status).toBe("CANCELLED");
      expect(sourceAfter.version).toBe(sourceCohort.version + 1);
      expect(sourceAfter.date).toBe("2026-10-29");

      // Active participant moved onto the new cohort with incremented version.
      const activeAfter = await db.sessionPlanParticipant.findUniqueOrThrow({
        where: { id: activeParticipant.id },
      });
      expect(activeAfter.cohortId).toBe(applied.cohortId);
      expect(activeAfter.status).toBe("SCHEDULED");
      expect(activeAfter.version).toBe(2);

      // Suppressed participant stayed on the original source cohort with suppression flag intact.
      const suppressedAfter = await db.sessionPlanParticipant.findUniqueOrThrow({
        where: { id: suppressedParticipant.id },
      });
      expect(suppressedAfter.cohortId).toBe(sourceCohort.id);
      expect(suppressedAfter.status).toBe("CANCELLED");
      expect(suppressedAfter[suppressionFlag]).toBe(true);
      expect(suppressedAfter.version).toBe(1);

      // Pending EXTRA request on the now-cancelled source cohort was reconciled to STALE.
      const extraReqAfter = await db.sessionPlanningRequest.findUniqueOrThrow({
        where: { id: extraReq.id },
      });
      expect(extraReqAfter.status).toBe("STALE");
    },
  );

  it.each(["holiday", "pause"] as const)(
    "survives ensureSessionPlanningWindow while a real %s is active and after it lifts, stales moved learner's EXTRA request while keeping suppressed peer's makeup request, reconciles excuses, and releases room",
    async (mode) => {
      if (mode === "holiday") {
        await db.schoolCalendarDay.create({
          data: {
            date: "2026-10-29",
            isSchoolDay: false,
            note: "Autumn break",
            active: true,
          },
        });
      } else {
        await db.programCalendarDay.create({
          data: {
            date: "2026-10-29",
            endDate: "2026-10-29",
            reason: "Exam week pause",
            schedulingEffect: "PAUSE_REGULAR",
            active: true,
          },
        });
      }
      const suppressionFlag =
        mode === "holiday" ? "calendarSuppressed" : "tutoringPauseSuppressed";

      const pairing = await db.pairing.create({
        data: {
          id: `lc-pairing-1454-real-${mode}`,
          tutorId: tutor.tutorId,
          termId: "lc-term",
          subject: "Chemistry",
          dayOfWeek: 2,
          startMin: 900,
          endMin: 945,
          scheduleConfirmed: true,
          scheduleEffectiveFrom: "2026-11-02",
          roomId: "lc-room-a",
          roomMode: "FIXED",
          tutees: { create: [{ tuteeId: "lc-one" }, { tuteeId: "lc-two" }] },
        },
      });
      const sourceWindow = plannedWindow(
        { date: "2026-10-29", startMin: 900, roomId: "lc-room-a", online: false },
        TZ,
      );
      const extraWindow = plannedWindow(
        { date: "2026-10-30", startMin: 960, roomId: "lc-room-b", online: false },
        TZ,
      );
      const makeupWindow = plannedWindow(
        { date: "2026-10-30", startMin: 1020, roomId: "lc-room-b", online: false },
        TZ,
      );
      const plan = await db.sessionPlan.create({
        data: {
          generationKey: `regular:lc-term:${pairing.id}:2026-10-29:real-${mode}`,
          tutorId: tutor.tutorId,
          termId: "lc-term",
          originalDate: "2026-10-29",
          timeZone: TZ,
          sourceFingerprint: `fp-1454-${mode}`,
          sourceScheduleFingerprint: `sched-1454-${mode}`,
          assignments: {
            create: {
              pairingId: pairing.id,
              subject: "Chemistry",
              tuteeIds: ["lc-one", "lc-two"],
              primary: true,
            },
          },
        },
      });
      const sourceCohort = await db.sessionPlanCohort.create({
        data: {
          planId: plan.id,
          ...sourceWindow,
          status: "SCHEDULED",
          rescheduled: false,
          version: 1,
        },
      });
      await db.sessionPlanParticipant.createMany({
        data: [
          {
            planId: plan.id,
            cohortId: sourceCohort.id,
            tuteeId: "lc-one",
            status: "SCHEDULED",
            version: 1,
          },
          {
            planId: plan.id,
            cohortId: sourceCohort.id,
            tuteeId: "lc-two",
            status: "CANCELLED",
            [suppressionFlag]: true,
            version: 1,
          },
        ],
      });
      const movedExcuse = await db.sessionTuteeExcuse.create({
        data: {
          cohortId: sourceCohort.id,
          tuteeId: "lc-one",
          submittedById: "lc-one-user",
          status: "EXCUSED",
          reason: "Thursday conflict",
          submittedAt: baseNow,
        },
      });

      // Pending EXTRA request for moved learner lc-one (must become STALE even with real holiday/pause row).
      const movedExtraReq = await db.sessionPlanningRequest.create({
        data: {
          planId: plan.id,
          cohortId: sourceCohort.id,
          kind: "EXTRA",
          scope: "ONE",
          participantIds: ["lc-one"],
          status: "PENDING",
          stage: 1,
          version: 1,
        },
      });
      const movedExtraOffer = await db.sessionPlanningOffer.create({
        data: {
          requestId: movedExtraReq.id,
          sequence: 1,
          authorKey: `tutor:${tutor.tutorId}`,
          ...extraWindow,
          cutoffAt: sourceWindow.startsAt,
          responses: {
            create: [
              {
                actorKey: `tutor:${tutor.tutorId}`,
                actorUserId: tutor.id,
                state: "ACCEPTED",
                acceptedBy: "AUTHOR",
                respondedAt: baseNow,
              },
              {
                actorKey: "tutee:lc-one",
                actorUserId: "lc-one-user",
                state: "PENDING",
                deliveredAt: baseNow,
                deadline: new Date(baseNow.getTime() + 24 * 60 * 60_000),
              },
            ],
          },
        },
      });
      await db.sessionPlanningRequest.update({
        where: { id: movedExtraReq.id },
        data: { currentOfferId: movedExtraOffer.id },
      });

      // Pending makeup RESCHEDULE request for suppressed peer lc-two (must remain PENDING while holiday/pause holds).
      const peerMakeupReq = await db.sessionPlanningRequest.create({
        data: {
          planId: plan.id,
          cohortId: sourceCohort.id,
          kind: "RESCHEDULE",
          scope: "ONE",
          participantIds: ["lc-two"],
          status: "PENDING",
          stage: 1,
          version: 1,
        },
      });
      const peerMakeupOffer = await db.sessionPlanningOffer.create({
        data: {
          requestId: peerMakeupReq.id,
          sequence: 1,
          authorKey: `tutor:${tutor.tutorId}`,
          ...makeupWindow,
          cutoffAt: sourceWindow.startsAt,
          responses: {
            create: [
              {
                actorKey: `tutor:${tutor.tutorId}`,
                actorUserId: tutor.id,
                state: "ACCEPTED",
                acceptedBy: "AUTHOR",
                respondedAt: baseNow,
              },
              {
                actorKey: "tutee:lc-two",
                actorUserId: "lc-two-user",
                state: "PENDING",
                deliveredAt: baseNow,
                deadline: new Date(baseNow.getTime() + 24 * 60 * 60_000),
              },
            ],
          },
        },
      });
      await db.sessionPlanningRequest.update({
        where: { id: peerMakeupReq.id },
        data: { currentOfferId: peerMakeupOffer.id },
      });

      const applied = await applyNewSessionSchedule(
        db,
        tutor,
        {
          cohortId: sourceCohort.id,
          expectedVersion: sourceCohort.version,
          clientKey: randomUUID(),
        },
        baseNow,
      );

      expect(applied.cohortId).not.toBe(sourceCohort.id);
      expect(
        await db.sessionPlanCohort.findUniqueOrThrow({
          where: { id: sourceCohort.id },
        }),
      ).toMatchObject({ status: "CANCELLED", version: 2 });

      // Moved learner's excuse on sourceCohort was cancelled and EXTRA request staled,
      // while suppressed peer's makeup request remains PENDING.
      expect(
        await db.sessionTuteeExcuse.findUniqueOrThrow({
          where: { id: movedExcuse.id },
        }),
      ).toMatchObject({ status: "CANCELLED" });
      expect(
        await db.sessionPlanningRequest.findUniqueOrThrow({
          where: { id: movedExtraReq.id },
        }),
      ).toMatchObject({ status: "STALE" });
      expect(
        await db.sessionPlanningRequest.findUniqueOrThrow({
          where: { id: peerMakeupReq.id },
        }),
      ).toMatchObject({ status: "PENDING" });

      // Cancelled source cohort no longer occupies lc-room-a on Thursday 15:00.
      const blockedRooms = await inTransaction(db, async (tx) => {
        await lockEntity(tx, "program:period");
        await lockEntity(tx, "planned-room-schedule");
        return datedUnavailableRooms(
          tx,
          {
            termId: "lc-term",
            dayOfWeek: 4,
            startMin: 900,
            endMin: 945,
          },
          ["lc-room-a"],
          baseNow,
        );
      });
      expect(blockedRooms.has("lc-room-a")).toBe(false);

      // Running ensureSessionPlanningWindow while holiday/pause is STILL ACTIVE must NOT cancel the moved cohort!
      await ensureSessionPlanningWindow(db, baseNow, { force: true });
      expect(
        await db.sessionPlanCohort.findUniqueOrThrow({
          where: { id: applied.cohortId },
        }),
      ).toMatchObject({ status: "SCHEDULED", sourceInvalidated: false, date: "2026-10-27" });
      expect(
        await db.sessionPlanParticipant.findUniqueOrThrow({
          where: { planId_tuteeId: { planId: plan.id, tuteeId: "lc-one" } },
        }),
      ).toMatchObject({ cohortId: applied.cohortId, status: "SCHEDULED", calendarSuppressed: false });
      expect(
        await db.sessionNotice.count({
          where: {
            recipientUserId: "lc-one-user",
            event: "cancelled",
          },
        }),
      ).toBe(0);

      // Lift the holiday/pause and run ensureSessionPlanningWindow again:
      // moved lc-one stays SCHEDULED on Tuesday while lc-two restores cleanly on Thursday!
      if (mode === "holiday") {
        await db.schoolCalendarDay.update({
          where: { date: "2026-10-29" },
          data: { isSchoolDay: true, active: false, scheduleRevision: 2 },
        });
      } else {
        await db.programCalendarDay.update({
          where: { date: "2026-10-29" },
          data: { active: false, version: 2 },
        });
      }
      await ensureSessionPlanningWindow(db, baseNow, { force: true });

      expect(
        await db.sessionPlanCohort.findUniqueOrThrow({
          where: { id: applied.cohortId },
        }),
      ).toMatchObject({ status: "SCHEDULED", sourceInvalidated: false, date: "2026-10-27" });
      expect(
        await db.sessionPlanParticipant.findUniqueOrThrow({
          where: { planId_tuteeId: { planId: plan.id, tuteeId: "lc-one" } },
        }),
      ).toMatchObject({ cohortId: applied.cohortId, status: "SCHEDULED", calendarSuppressed: false });
      expect(
        await db.sessionPlanCohort.findUniqueOrThrow({
          where: { id: sourceCohort.id },
        }),
      ).toMatchObject({ status: "SCHEDULED", date: "2026-10-29" });
      expect(
        await db.sessionPlanParticipant.findUniqueOrThrow({
          where: { planId_tuteeId: { planId: plan.id, tuteeId: "lc-two" } },
        }),
      ).toMatchObject({
        cohortId: sourceCohort.id,
        status: "SCHEDULED",
        calendarSuppressed: false,
        tutoringPauseSuppressed: false,
      });
    },
  );

  it("in-place applyNewSessionSchedule survives a subsequent scheduleHash change and ensureSessionPlanningWindow", async () => {
    const pairing = await db.pairing.create({
      data: {
        id: "lc-pairing-1454-inplace",
        tutorId: tutor.tutorId,
        termId: "lc-term",
        subject: "Literature",
        dayOfWeek: 2,
        startMin: 900,
        endMin: 945,
        scheduleConfirmed: true,
        scheduleEffectiveFrom: "2026-11-02",
        roomId: "lc-room-a",
        roomMode: "FIXED",
        tutees: { create: [{ tuteeId: "lc-one" }] },
      },
    });
    const sourceWindow = plannedWindow(
      { date: "2026-10-29", startMin: 900, roomId: "lc-room-a", online: false },
      TZ,
    );
    const plan = await db.sessionPlan.create({
      data: {
        generationKey: `regular:lc-term:${pairing.id}:2026-10-29:inplace`,
        tutorId: tutor.tutorId,
        termId: "lc-term",
        originalDate: "2026-10-29",
        timeZone: TZ,
        sourceFingerprint: "fp-1454-inplace",
        sourceScheduleFingerprint: "old-hash-forcing-reconcile",
        assignments: {
          create: {
            pairingId: pairing.id,
            subject: "Literature",
            tuteeIds: ["lc-one"],
            primary: true,
          },
        },
      },
    });
    const cohort = await db.sessionPlanCohort.create({
      data: {
        planId: plan.id,
        ...sourceWindow,
        status: "SCHEDULED",
        rescheduled: false,
        version: 1,
      },
    });
    await db.sessionPlanParticipant.create({
      data: {
        planId: plan.id,
        cohortId: cohort.id,
        tuteeId: "lc-one",
        status: "SCHEDULED",
        version: 1,
      },
    });

    const applied = await applyNewSessionSchedule(
      db,
      tutor,
      { cohortId: cohort.id, expectedVersion: 1, clientKey: randomUUID() },
      baseNow,
    );
    expect(applied.cohortId).toBe(cohort.id);
    expect(applied.date).toBe("2026-10-27");

    // Force reconcileOrdinaryPlans via stale sourceScheduleFingerprint.
    await ensureSessionPlanningWindow(db, baseNow, { force: true });

    expect(
      await db.sessionPlanCohort.findUniqueOrThrow({ where: { id: cohort.id } }),
    ).toMatchObject({
      status: "SCHEDULED",
      sourceInvalidated: false,
      date: "2026-10-27",
    });
    expect(
      await db.sessionPlanParticipant.findUniqueOrThrow({
        where: { planId_tuteeId: { planId: plan.id, tuteeId: "lc-one" } },
      }),
    ).toMatchObject({ status: "SCHEDULED", calendarSuppressed: false });
    expect(
      await db.sessionNotice.count({
        where: { recipientUserId: "lc-one-user", event: "cancelled" },
      }),
    ).toBe(0);
  });
});

describe("#1455: automatic publication skips in-progress windows without tombstoning", () => {
  it("ensureSessionPlanningWindow skips unmaterialized in-progress slots (startsAt <= now < endsAt) with zero tombstones or cancel notices while keeping already-published cohorts SCHEDULED", async () => {
    const monWindow = plannedWindow(
      { date: "2026-10-26", startMin: 900, roomId: "lc-room-a", online: false },
      TZ,
    );
    const beforeStart = new Date(monWindow.startsAt.getTime() - 60 * 60_000); // Mon 14:00 Shanghai
    const exactStart = new Date(monWindow.startsAt.getTime()); // Mon 15:00 Shanghai
    const midSlot = new Date(monWindow.startsAt.getTime() + 15 * 60_000); // Mon 15:15 Shanghai

    // Pairing 1 is already confirmed before 15:00 and gets published normally.
    const alreadyPublishedPairing = await db.pairing.create({
      data: {
        id: "lc-pairing-1455-existing",
        tutorId: tutor.tutorId,
        termId: "lc-term",
        subject: "Math",
        dayOfWeek: 1,
        startMin: 900,
        endMin: 945,
        scheduleConfirmed: true,
        roomId: "lc-room-a",
        roomMode: "FIXED",
        tutees: { create: [{ tuteeId: "lc-one" }] },
      },
    });
    await ensureSessionPlanningWindow(db, beforeStart, { force: true });

    const existingMonCohort = await db.sessionPlanCohort.findFirstOrThrow({
      where: {
        date: "2026-10-26",
        plan: { assignments: { some: { pairingId: alreadyPublishedPairing.id } } },
      },
    });
    expect(existingMonCohort.status).toBe("SCHEDULED");

    // Pairing 2 is newly confirmed right at startsAt / mid-slot for Mon 15:00-15:45.
    const midSlotPairing = await db.pairing.create({
      data: {
        id: "lc-pairing-1455-midslot",
        tutorId: tutor2.tutorId,
        termId: "lc-term",
        subject: "English",
        dayOfWeek: 1,
        startMin: 900,
        endMin: 945,
        scheduleConfirmed: true,
        roomId: "lc-room-b",
        roomMode: "FIXED",
        tutees: { create: [{ tuteeId: "lc-two" }] },
      },
    });

    await ensureSessionPlanningWindow(db, exactStart, { force: true });
    await ensureSessionPlanningWindow(db, midSlot, { force: true });

    // Mid-slot pairing must NOT have a CANCELLED/sourceInvalidated tombstone on 2026-10-26.
    const todayPlans = await db.sessionPlan.findMany({
      where: {
        originalDate: "2026-10-26",
        assignments: { some: { pairingId: midSlotPairing.id } },
      },
      include: { cohorts: true },
    });
    expect(todayPlans).toHaveLength(0);

    // Next week's future Monday (2026-11-02) IS published normally as SCHEDULED.
    const nextWeekCohorts = await db.sessionPlanCohort.findMany({
      where: {
        date: "2026-11-02",
        plan: { assignments: { some: { pairingId: midSlotPairing.id } } },
      },
    });
    expect(nextWeekCohorts).toHaveLength(1);
    expect(nextWeekCohorts[0]?.status).toBe("SCHEDULED");

    // Zero false cancellation notices emitted for the mid-slot pairing.
    const cancelNotices = await db.sessionNotice.count({
      where: {
        recipientUserId: { in: [tutor2.id, "lc-two-user"] },
        event: "cancelled",
      },
    });
    expect(cancelNotices).toBe(0);

    // Already-published in-progress cohort stays SCHEDULED and untouched.
    const existingAfter = await db.sessionPlanCohort.findUniqueOrThrow({
      where: { id: existingMonCohort.id },
    });
    expect(existingAfter.status).toBe("SCHEDULED");
    expect(existingAfter.sourceInvalidated).toBe(false);
  });

  it("materializePreCutoverPlansForPairings skips in-progress windows (exactStart and midSlot) without tombstoning, preserves already-published in-progress cohorts, and materializes strictly future pre-cutover dates", async () => {
    const monWindow = plannedWindow(
      { date: "2026-10-26", startMin: 900, roomId: "lc-room-a", online: false },
      TZ,
    );
    const beforeStart = new Date(monWindow.startsAt.getTime() - 60 * 60_000); // Mon 14:00 Shanghai
    const exactStart = new Date(monWindow.startsAt.getTime()); // Mon 15:00 Shanghai
    const midSlot = new Date(monWindow.startsAt.getTime() + 15 * 60_000); // Mon 15:15 Shanghai

    // Already-published in-progress pairing (materialized before startsAt).
    const existingPairing = await db.pairing.create({
      data: {
        id: "lc-pairing-1455-precut-existing",
        tutorId: tutor.tutorId,
        termId: "lc-term",
        subject: "Art",
        dayOfWeek: 1,
        startMin: 900,
        endMin: 945,
        scheduleConfirmed: true,
        roomId: "lc-room-a",
        roomMode: "FIXED",
        tutees: { create: [{ tuteeId: "lc-three" }] },
      },
    });
    await ensureSessionPlanningWindow(db, beforeStart, { force: true });
    const existingMonCohort = await db.sessionPlanCohort.findFirstOrThrow({
      where: {
        date: "2026-10-26",
        plan: { assignments: { some: { pairingId: existingPairing.id } } },
      },
    });
    expect(existingMonCohort.status).toBe("SCHEDULED");

    const inProgressPairing = await db.pairing.create({
      data: {
        id: "lc-pairing-1455-precut-mon",
        tutorId: tutor2.tutorId,
        termId: "lc-term",
        subject: "History",
        dayOfWeek: 1,
        startMin: 900,
        endMin: 945,
        scheduleConfirmed: true,
        roomId: "lc-room-b",
        roomMode: "FIXED",
        tutees: { create: [{ tuteeId: "lc-one" }] },
      },
    });
    const futureKeptPairing = await db.pairing.create({
      data: {
        id: "lc-pairing-1455-precut-wed",
        tutorId: tutor2.tutorId,
        termId: "lc-term",
        subject: "Economics",
        dayOfWeek: 3,
        startMin: 900,
        endMin: 945,
        scheduleConfirmed: true,
        roomId: "lc-room-b",
        roomMode: "FIXED",
        tutees: { create: [{ tuteeId: "lc-two" }] },
      },
    });

    // Run at exactStart (startsAt === now) and midSlot (startsAt < now < endsAt).
    for (const checkNow of [exactStart, midSlot]) {
      await inTransaction(db, async (tx) => {
        await lockEntity(tx, "program:period");
        await lockEntity(tx, "planned-room-schedule");
        await materializePreCutoverPlansForPairings(
          tx,
          [existingPairing.id, inProgressPairing.id, futureKeptPairing.id],
          "2026-11-02",
          checkNow,
        );
      });
    }

    // In-progress Monday slot is skipped cleanly with zero CANCELLED tombstones.
    const monPlans = await db.sessionPlan.findMany({
      where: {
        originalDate: "2026-10-26",
        assignments: { some: { pairingId: inProgressPairing.id } },
      },
    });
    expect(monPlans).toHaveLength(0);

    // Already-published in-progress cohort remains SCHEDULED and untouched.
    expect(
      await db.sessionPlanCohort.findUniqueOrThrow({
        where: { id: existingMonCohort.id },
      }),
    ).toMatchObject({ status: "SCHEDULED", sourceInvalidated: false });

    // Strictly-future Wednesday pre-cutover slot (2026-10-28) IS materialized as SCHEDULED.
    const wedCohorts = await db.sessionPlanCohort.findMany({
      where: {
        date: "2026-10-28",
        plan: { assignments: { some: { pairingId: futureKeptPairing.id } } },
      },
    });
    expect(wedCohorts).toHaveLength(1);
    expect(wedCohorts[0]?.status).toBe("SCHEDULED");
    expect(wedCohorts[0]?.sourceInvalidated).toBe(false);
  });

  it("propagates unexpected non-TRPCError failures instead of turning them into permanent CANCELLED tombstones", async () => {
    const pairing = await db.pairing.create({
      data: {
        id: "lc-pairing-1455-non-trpc",
        tutorId: tutor.tutorId,
        termId: "lc-term",
        subject: "Music",
        dayOfWeek: 3,
        startMin: 900,
        endMin: 945,
        scheduleConfirmed: true,
        roomId: "lc-room-a",
        roomMode: "FIXED",
        tutees: { create: [{ tuteeId: "lc-one" }] },
      },
    });

    const spy = vi
      .spyOn(publicationValidation, "readPublicationValidationSnapshot")
      .mockRejectedValueOnce(new Error("simulated deadlock 40P01"));
    await expect(
      ensureSessionPlanningWindow(db, baseNow, { force: true }),
    ).rejects.toThrow("simulated deadlock 40P01");
    expect(
      await db.sessionPlan.count({
        where: { assignments: { some: { pairingId: pairing.id } } },
      }),
    ).toBe(0);

    spy.mockRejectedValueOnce(new Error("simulated serialization 40001"));
    await expect(
      inTransaction(db, async (tx) => {
        await lockEntity(tx, "program:period");
        await lockEntity(tx, "planned-room-schedule");
        await materializePreCutoverPlansForPairings(
          tx,
          [pairing.id],
          "2026-11-02",
          baseNow,
        );
      }),
    ).rejects.toThrow("simulated serialization 40001");
    expect(
      await db.sessionPlan.count({
        where: { assignments: { some: { pairingId: pairing.id } } },
      }),
    ).toBe(0);
  });
});
