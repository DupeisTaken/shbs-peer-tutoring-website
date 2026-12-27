import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { plannedWindow } from "~/lib/session-planning";
import { db } from "~/server/db";
import { unwrapDatabaseClient } from "~/server/db-scope";
import { currentPolicy } from "~/server/policy-acceptance";
import { saveProgramCalendar } from "~/server/program/calendar";
import { writeProgramTimeZone } from "~/server/program/settings-writers";
import {
  getPgListenerStatus,
  resetNotifyBusForTest,
  subscribeNotifyChannel,
} from "~/server/realtime/notify-bus";
import { allocateSlotCohort } from "~/server/room-allocation";
import { inTransaction } from "~/server/transactions";
import { assertIsolatedTestDatabase } from "~/test/database-guard";
import { resetTestDatabase } from "~/test/db-reset";
import {
  assertSessionPlanningWeeklyAvailable,
  ensureSessionPlanningWindow,
  proposeSession,
  respondSession,
} from ".";
import { datedUnavailableRooms } from "./room-occupancy";

assertIsolatedTestDatabase(process.env.DATABASE_URL);

afterEach(() => {
  resetNotifyBusForTest();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

afterAll(async () => {
  try {
    await resetTestDatabase(db);
  } finally {
    await db.$disconnect();
  }
});

async function seedWorld(opts: {
  timeZone: string;
  startDate: string;
  endDate: string;
}) {
  await resetTestDatabase(db);
  await db.programSettings.create({
    data: { id: "program", timeZone: opts.timeZone },
  });
  await db.programFeature.createMany({
    data: [
      { key: "AUTO_ASSIGN_ROOMS", enabled: true },
      { key: "QUARTER_SYSTEM", enabled: true },
    ],
  });
  const head = await db.user.create({
    data: {
      id: "d1-head",
      email: "d1-head@example.test",
      username: "d1head",
      name: "D1 Head",
      role: "HEAD",
      emailVerifiedAt: new Date("2026-01-01T00:00:00Z"),
    },
  });
  const term = await db.term.create({
    data: {
      id: "d1-term",
      name: "26-27 Q1",
      schoolYear: "26-27",
      quarter: "Q1",
      active: true,
      startDate: new Date(`${opts.startDate}T00:00:00Z`),
      endDate: new Date(`${opts.endDate}T00:00:00Z`),
    },
  });
  const [roomA, roomB, roomC, roomD] = await Promise.all([
    db.room.create({ data: { id: "d1-room-a", name: "Room 101", programOrder: 0 } }),
    db.room.create({ data: { id: "d1-room-b", name: "Room 102", programOrder: 1 } }),
    db.room.create({ data: { id: "d1-room-c", name: "Room 103", programOrder: 2 } }),
    db.room.create({ data: { id: "d1-room-d", name: "Room 104", programOrder: 3 } }),
  ]);
  await db.tutor.createMany({
    data: [
      { id: "d1-tutor-1", englishName: "Tutor One", status: "ACTIVE" },
      { id: "d1-tutor-2", englishName: "Tutor Two", status: "ACTIVE" },
      { id: "d1-tutor-3", englishName: "Tutor Three", status: "ACTIVE" },
    ],
  });
  await db.tutee.createMany({
    data: [
      { id: "d1-tutee-1", englishName: "Tutee One", status: "ACTIVE" },
      { id: "d1-tutee-2", englishName: "Tutee Two", status: "ACTIVE" },
      { id: "d1-tutee-3", englishName: "Tutee Three", status: "ACTIVE" },
    ],
  });
  const verifiedAt = new Date("2026-01-01T00:00:00Z");
  await db.user.createMany({
    data: [
      {
        id: "d1-tutor-1-user",
        email: "d1-tutor-1@example.test",
        tutorId: "d1-tutor-1",
        role: "TUTOR",
        emailVerifiedAt: verifiedAt,
      },
      {
        id: "d1-tutor-2-user",
        email: "d1-tutor-2@example.test",
        tutorId: "d1-tutor-2",
        role: "TUTOR",
        emailVerifiedAt: verifiedAt,
      },
      {
        id: "d1-tutor-3-user",
        email: "d1-tutor-3@example.test",
        tutorId: "d1-tutor-3",
        role: "TUTOR",
        emailVerifiedAt: verifiedAt,
      },
      {
        id: "d1-tutee-1-user",
        email: "d1-tutee-1@example.test",
        studentId: "d1-tutee-1",
        tuteeMember: true,
        role: "STUDENT",
        emailVerifiedAt: verifiedAt,
      },
      {
        id: "d1-tutee-2-user",
        email: "d1-tutee-2@example.test",
        studentId: "d1-tutee-2",
        tuteeMember: true,
        role: "STUDENT",
        emailVerifiedAt: verifiedAt,
      },
      {
        id: "d1-tutee-3-user",
        email: "d1-tutee-3@example.test",
        studentId: "d1-tutee-3",
        tuteeMember: true,
        role: "STUDENT",
        emailVerifiedAt: verifiedAt,
      },
    ],
  });
  await db.policyDocument.createMany({
    data: [
      {
        slug: "tutor-policy",
        locale: "en",
        title: "Tutor Policy",
        body: "Rules",
        version: "1",
      },
      {
        slug: "tutee-policy",
        locale: "en",
        title: "Tutee Policy",
        body: "Rules",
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
      ...["d1-tutor-1-user", "d1-tutor-2-user", "d1-tutor-3-user"].map(
        (userId) => ({
          userId,
          slug: "tutor-policy",
          revision: tutorPolicy.revision,
          snapshot: tutorPolicy.documents,
          signature: userId,
        }),
      ),
      ...["d1-tutee-1-user", "d1-tutee-2-user", "d1-tutee-3-user"].map(
        (userId) => ({
          userId,
          slug: "tutee-policy",
          revision: tuteePolicy.revision,
          snapshot: tuteePolicy.documents,
          signature: userId,
        }),
      ),
    ],
  });

  return {
    head,
    term,
    rooms: { roomA, roomB, roomC, roomD },
    tutor1: { id: "d1-tutor-1-user", tutorId: "d1-tutor-1" },
    tutor2: { id: "d1-tutor-2-user", tutorId: "d1-tutor-2" },
    tutor3: { id: "d1-tutor-3-user", tutorId: "d1-tutor-3" },
    tutee1: { id: "d1-tutee-1-user", tuteeId: "d1-tutee-1" },
    tutee2: { id: "d1-tutee-2-user", tuteeId: "d1-tutee-2" },
    tutee3: { id: "d1-tutee-3-user", tuteeId: "d1-tutee-3" },
  };
}

describe("Domain 1 real-DB regression suite", () => {
  describe("D1-Bug 1: DST spring-forward and fall-back safety with SCHEDULED refresh", () => {
    it(
      "handles both spring-forward nonexistent and fall-back ambiguous DST slots without throwing in assertSessionPlanningWeeklyAvailable and datedUnavailableRooms",
      async () => {
      const w = await seedWorld({
        timeZone: "America/New_York",
        startDate: "2027-03-01",
        endDate: "2027-12-31",
      });

      // Make both spring-forward Sun 2027-03-14 and fall-back Sun 2027-11-07 school days (weekday 7).
      await db.schoolCalendarDay.createMany({
        data: [
          {
            date: "2027-03-14",
            isSchoolDay: true,
            timetableWeekday: 7,
            note: "Spring-forward Sunday",
          },
          {
            date: "2027-11-07",
            isSchoolDay: true,
            timetableWeekday: 7,
            note: "Fall-back Sunday",
          },
          {
            date: "2027-11-14",
            isSchoolDay: true,
            timetableWeekday: 7,
            note: "Normal Sunday",
          },
        ],
      });

      const basePairing = await db.pairing.create({
        data: {
          id: "d1-dst-base-pairing",
          tutorId: w.tutor1.tutorId,
          termId: w.term.id,
          subject: "Math",
          dayOfWeek: 1,
          startMin: 900,
          endMin: 945,
          scheduleConfirmed: true,
          roomId: w.rooms.roomA.id,
          roomMode: "FIXED",
          tutees: { create: [{ tuteeId: w.tutee1.tuteeId }] },
        },
      });

      const now = new Date("2027-03-01T12:00:00Z");

      // Schedule agreed dated EXTRA sessions on:
      // 1) Fall-back Sun 2027-11-07 at 15:00-15:45 (non-overlapping afternoon cohort)
      // 2) Fall-back Sun 2027-11-07 at 02:00-02:45 EST (overlaps 01:30-02:15 ambiguous slot)
      // 3) Spring-forward Sun 2027-03-14 at 03:00-03:45 EDT (adjacent/non-overlapping) and 01:30-02:15? No, 01:30-02:15 crosses spring-forward gap; place 01:15-02:00 EST (overlaps 01:45-02:30 nonexistent slot!)
      // 4) Normal Sun 2027-11-14 at 01:30-02:15 EST in roomC (must STILL block roomC!)
      const createAgreedExtra = async (
        date: string,
        startMin: number,
        roomId: string,
      ) => {
        const req = await proposeSession(db, w.tutor1, {
          clientKey: randomUUID(),
          pairingId: basePairing.id,
          scope: "ALL",
          kind: "EXTRA",
          date,
          startMin,
          roomId,
          online: false,
        });
        const row = await db.sessionPlanningRequest.findUniqueOrThrow({
          where: { id: req.id },
        });
        await respondSession(db, w.tutee1, {
          clientKey: randomUUID(),
          requestId: row.id,
          expectedVersion: row.version,
          offerId: row.currentOfferId!,
          decision: "ACCEPT",
        });
      };

      await createAgreedExtra("2027-11-07", 900, w.rooms.roomA.id);
      await createAgreedExtra("2027-11-07", 120, w.rooms.roomB.id);
      await createAgreedExtra("2027-03-14", 60, w.rooms.roomB.id); // 01:00-01:45 EST, overlaps 01:30-02:15
      await createAgreedExtra("2027-11-14", 90, w.rooms.roomC.id); // normal Sun 01:30-02:15

      // Active SCHEDULED program refresh triggers plannedWindow inside applies(...)!
      await db.scheduledProgramRefresh.create({
        data: {
          sourceTermId: w.term.id,
          sourceSchoolYear: "26-27",
          sourceQuarter: "Q1",
          destinationSchoolYear: "26-27",
          destinationQuarter: "Q2",
          semesterMode: false,
          executeAt: new Date("2027-12-01T00:00:00Z"),
          timeZone: "America/New_York",
          state: "SCHEDULED",
          expectedPreparation: {},
          authorizedById: w.head.id,
          authorityRevision: 0,
        },
      });

      // Fall-back ambiguous 01:30-02:15: assertSessionPlanningWeeklyAvailable must not throw 500!
      await expect(
        inTransaction(db, (tx) =>
          assertSessionPlanningWeeklyAvailable(
            tx,
            {
              tutorId: w.tutor2.tutorId,
              termId: w.term.id,
              dayOfWeek: 7,
              startMin: 90, // 01:30-02:15 (ambiguous on 2027-11-07, nonexistent end on 2027-03-14)
              roomId: w.rooms.roomD.id,
              tuteeIds: [w.tutee2.tuteeId],
            },
            now,
          ),
        ),
      ).resolves.toBeUndefined();

      // datedUnavailableRooms must not throw on DST dates, and must still block roomC from normal Sun 2027-11-14!
      const blocked = await inTransaction(db, (tx) =>
        datedUnavailableRooms(
          tx,
          { termId: w.term.id, dayOfWeek: 7, startMin: 90, endMin: 135 },
          [w.rooms.roomA.id, w.rooms.roomB.id, w.rooms.roomC.id, w.rooms.roomD.id],
          now,
        ),
      );
      expect(blocked).toEqual(new Set([w.rooms.roomC.id]));
    },
      15_000,
    );
  });

  describe("D1-Bug 2: saveProgramCalendar nested savepoint pg_notify has zero P2028 errors and zero rollback leaks", () => {
    it(
      "commits nested savepoint notifications via the root client without P2028 and suppresses notifications on outer rollback",
      async () => {
      const w = await seedWorld({
        timeZone: "America/New_York",
        startDate: "2027-06-01",
        endDate: "2027-07-31",
      });

      await db.pairing.create({
        data: {
          id: "d1-notify-pairing",
          tutorId: w.tutor1.tutorId,
          termId: w.term.id,
          subject: "Math",
          dayOfWeek: 1,
          startMin: 900,
          endMin: 945,
          scheduleConfirmed: true,
          roomId: w.rooms.roomA.id,
          roomMode: "AUTO",
          tutees: { create: [{ tuteeId: w.tutee1.tuteeId }] },
        },
      });

      const simNow = new Date("2027-06-07T13:00:00Z");
      await ensureSessionPlanningWindow(db, simNow, { force: true });

      const scheduleEvents: string[] = [];
      const unsub = subscribeNotifyChannel("shbs_schedule", (payload) => {
        scheduleEvents.push(payload);
      });

      const rawRoot = unwrapDatabaseClient(db) as {
        $executeRawUnsafe: (
          query: string,
          ...values: unknown[]
        ) => Promise<unknown>;
      };
      const originalExecuteRawUnsafe = rawRoot.$executeRawUnsafe;
      const pendingPublishes: Promise<unknown>[] = [];
      const executeSpy = vi
        .spyOn(rawRoot, "$executeRawUnsafe")
        .mockImplementation((query: string, ...values: unknown[]) => {
          const promise = originalExecuteRawUnsafe.call(
            rawRoot,
            query,
            ...values,
          );
          if (query.includes("pg_notify")) {
            pendingPublishes.push(promise);
          }
          return promise;
        });

      try {
        vi.stubEnv("VITEST", "");
        vi.stubEnv("NODE_ENV", "production");

        const beforeErrors = getPgListenerStatus().publishErrors;
        await saveProgramCalendar(
          db,
          {
            date: "2027-06-07",
            endDate: "2027-06-11",
            reason: "Exam Week",
            schedulingEffect: "PAUSE_REGULAR",
            expectedVersion: 0,
          },
          w.head.id,
        );
        await vi.waitFor(
          () => {
            expect(scheduleEvents.length).toBeGreaterThan(0);
            expect(pendingPublishes.length).toBeGreaterThan(0);
          },
          { timeout: 5_000, interval: 15 },
        );
        await Promise.allSettled(pendingPublishes);
        await Promise.resolve();

        expect(getPgListenerStatus().publishErrors).toBe(beforeErrors);
        expect(scheduleEvents.length).toBeGreaterThan(0);

        // Outer rollback after nested ensureSessionPlanningWindow savepoint must emit ZERO notifications.
        scheduleEvents.length = 0;
        pendingPublishes.length = 0;
        await expect(
          inTransaction(db, async (tx) => {
            await ensureSessionPlanningWindow(tx, simNow, {
              force: true,
              prelockedUsers: true,
            });
            throw new Error("FORCE_OUTER_ROLLBACK");
          }),
        ).rejects.toThrow("FORCE_OUTER_ROLLBACK");
        await new Promise<void>((resolve) => setImmediate(resolve));

        expect(pendingPublishes).toEqual([]);
        expect(scheduleEvents).toEqual([]);
        expect(getPgListenerStatus().publishErrors).toBe(beforeErrors);
      } finally {
        executeSpy.mockRestore();
        unsub();
      }
    },
      15_000,
    );
  });

  describe("D1-Bug 3: reconcileOrdinaryPlans updates SessionPlan.timeZone and instants on timezone switch", () => {
    it(
      "migrates future unstarted ordinary regular plans to the new ProgramSettings.timeZone while preserving protected/override/started/recorded plans",
      async () => {
      const w = await seedWorld({
        timeZone: "Asia/Shanghai",
        startDate: "2027-06-07",
        endDate: "2027-07-31",
      });

      const ordinaryPairing = await db.pairing.create({
        data: {
          id: "d1-tz-ordinary",
          tutorId: w.tutor1.tutorId,
          termId: w.term.id,
          subject: "Math",
          dayOfWeek: 1, // Monday
          startMin: 900, // 15:00
          endMin: 945,
          scheduleConfirmed: true,
          roomId: w.rooms.roomA.id,
          roomMode: "FIXED",
          tutees: { create: [{ tuteeId: w.tutee1.tuteeId }] },
        },
      });
      const overridePairing = await db.pairing.create({
        data: {
          id: "d1-tz-override",
          tutorId: w.tutor2.tutorId,
          termId: w.term.id,
          subject: "Physics",
          dayOfWeek: 1,
          startMin: 900,
          endMin: 945,
          scheduleConfirmed: true,
          roomId: w.rooms.roomB.id,
          roomMode: "FIXED",
          tutees: { create: [{ tuteeId: w.tutee2.tuteeId }] },
        },
      });

      // Publish at Mon 2027-06-07 01:00Z (09:00 Asia/Shanghai) -> publishes 2027-06-07 & 2027-06-14 at 07:00Z.
      const publishNow = new Date("2027-06-07T01:00:00Z");
      await ensureSessionPlanningWindow(db, publishNow, { force: true });

      const ordinaryWk1 = await db.sessionPlanCohort.findFirstOrThrow({
        where: {
          date: "2027-06-07",
          plan: { assignments: { some: { pairingId: ordinaryPairing.id } } },
        },
        include: { plan: true },
      });
      const ordinaryWk2 = await db.sessionPlanCohort.findFirstOrThrow({
        where: {
          date: "2027-06-14",
          plan: { assignments: { some: { pairingId: ordinaryPairing.id } } },
        },
        include: { plan: true },
      });
      const overrideWk2 = await db.sessionPlanCohort.findFirstOrThrow({
        where: {
          date: "2027-06-14",
          plan: { assignments: { some: { pairingId: overridePairing.id } } },
        },
        include: { plan: true },
      });

      expect(ordinaryWk2.plan.timeZone).toBe("Asia/Shanghai");
      expect(ordinaryWk2.startsAt.toISOString()).toBe("2027-06-14T07:00:00.000Z");

      // Mark overrideWk2 participant as explicitly agreed (scheduleOverride: true).
      await db.sessionPlanParticipant.updateMany({
        where: { cohortId: overrideWk2.id },
        data: { scheduleOverride: true },
      });

      // Advance `switchNow` to 2027-06-07T08:00:00Z so ordinaryWk1 (07:00Z) has ALREADY STARTED,
      // while ordinaryWk2 (2027-06-14) is still in the future!
      const switchNow = new Date("2027-06-07T08:00:00Z");

      await writeProgramTimeZone(
        db,
        { id: w.head.id, name: w.head.name },
        { timeZone: "America/New_York", expectedTimeZone: "Asia/Shanghai" },
      );

      await ensureSessionPlanningWindow(db, switchNow, {
        skipLocksWhenClean: true,
      });

      const [wk1After, wk2After, overrideAfter] = await Promise.all([
        db.sessionPlanCohort.findUniqueOrThrow({
          where: { id: ordinaryWk1.id },
          include: { plan: true },
        }),
        db.sessionPlanCohort.findUniqueOrThrow({
          where: { id: ordinaryWk2.id },
          include: { plan: true },
        }),
        db.sessionPlanCohort.findUniqueOrThrow({
          where: { id: overrideWk2.id },
          include: { plan: true },
        }),
      ]);

      // Future unstarted ordinary plan migrated cleanly to America/New_York!
      expect(wk2After.plan.timeZone).toBe("America/New_York");
      expect(wk2After.startsAt.toISOString()).toBe("2027-06-14T19:00:00.000Z");
      expect(wk2After.endsAt.toISOString()).toBe("2027-06-14T19:45:00.000Z");
      expect(wk2After.status).toBe("SCHEDULED");

      // Already-started plan kept its original Asia/Shanghai timeZone and timestamps!
      expect(wk1After.plan.timeZone).toBe("Asia/Shanghai");
      expect(wk1After.startsAt.toISOString()).toBe("2027-06-07T07:00:00.000Z");

      // Protected scheduleOverride plan kept its agreed Asia/Shanghai timeZone and timestamps!
      expect(overrideAfter.plan.timeZone).toBe("Asia/Shanghai");
      expect(overrideAfter.startsAt.toISOString()).toBe("2027-06-14T07:00:00.000Z");

      // Subsequent weekly time edit (15:00 -> 16:00) reconciles wk2 in America/New_York (20:00Z, NOT 08:00Z!).
      await db.pairing.update({
        where: { id: ordinaryPairing.id },
        data: { startMin: 960, endMin: 1005 },
      });
      await ensureSessionPlanningWindow(db, switchNow, { force: true });
      const wk2AfterEdit = await db.sessionPlanCohort.findUniqueOrThrow({
        where: { id: ordinaryWk2.id },
        include: { plan: true },
      });
      expect(wk2AfterEdit.plan.timeZone).toBe("America/New_York");
      expect(wk2AfterEdit.startsAt.toISOString()).toBe("2027-06-14T20:00:00.000Z");

      // Same-offset timezone switch (America/New_York -> America/Toronto, both EDT on 2027-06-14)
      // still updates SessionPlan.timeZone even though startsAt is identical.
      await writeProgramTimeZone(
        db,
        { id: w.head.id, name: w.head.name },
        { timeZone: "America/Toronto", expectedTimeZone: "America/New_York" },
      );
      await ensureSessionPlanningWindow(db, switchNow, {
        skipLocksWhenClean: true,
      });
      const wk2SameOffset = await db.sessionPlanCohort.findUniqueOrThrow({
        where: { id: ordinaryWk2.id },
        include: { plan: true },
      });
      expect(wk2SameOffset.plan.timeZone).toBe("America/Toronto");
      expect(wk2SameOffset.startsAt.toISOString()).toBe("2027-06-14T20:00:00.000Z");
    },
      15_000,
    );

    it(
      "handles DST nonexistent time cleanly when migrating timezone instead of crashing",
      async () => {
      const w = await seedWorld({
        timeZone: "Asia/Shanghai",
        startDate: "2027-03-01",
        endDate: "2027-04-30",
      });
      await db.schoolCalendarDay.create({
        data: {
          date: "2027-03-14",
          isSchoolDay: true,
          timetableWeekday: 7,
          note: "DST Sunday",
        },
      });
      const dstPairing = await db.pairing.create({
        data: {
          id: "d1-tz-dst-pairing",
          tutorId: w.tutor1.tutorId,
          termId: w.term.id,
          subject: "Math",
          dayOfWeek: 7,
          startMin: 120, // 02:00-02:45 valid in Asia/Shanghai, NONEXISTENT on 2027-03-14 in America/New_York!
          endMin: 165,
          scheduleConfirmed: true,
          roomId: w.rooms.roomA.id,
          roomMode: "FIXED",
          tutees: { create: [{ tuteeId: w.tutee1.tuteeId }] },
        },
      });

      const simNow = new Date("2027-03-08T00:00:00Z");
      await ensureSessionPlanningWindow(db, simNow, { force: true });
      const sunCohort = await db.sessionPlanCohort.findFirstOrThrow({
        where: {
          date: "2027-03-14",
          plan: { assignments: { some: { pairingId: dstPairing.id } } },
        },
        include: { plan: true },
      });
      expect(sunCohort.status).toBe("SCHEDULED");

      await writeProgramTimeZone(
        db,
        { id: w.head.id, name: w.head.name },
        { timeZone: "America/New_York", expectedTimeZone: "Asia/Shanghai" },
      );

      // Must NOT throw on nonexistent 2027-03-14 02:00 America/New_York; marks cohort unavailable cleanly.
      await expect(
        ensureSessionPlanningWindow(db, simNow, { skipLocksWhenClean: true }),
      ).resolves.toBeDefined();

      const afterDst = await db.sessionPlanCohort.findUniqueOrThrow({
        where: { id: sunCohort.id },
        include: { plan: true },
      });
      expect(afterDst.status).toBe("CANCELLED");
      expect(afterDst.sourceInvalidated).toBe(true);
    },
      15_000,
    );
  });

  describe("D1-Bug 4: allocateSlotCohort retention pass avoids datedUnavailableRooms for AUTO while keeping FIXED unaffected", () => {
    beforeEach(() => {
      vi.useRealTimers();
    });

    it(
      "displaces an AUTO pairing whose retained room has an agreed dated EXTRA session at the target slot, preserves FIXED rooms, and retains own regular cohorts",
      async () => {
      const w = await seedWorld({
        timeZone: "America/New_York",
        startDate: "2027-05-03",
        endDate: "2027-06-30",
      });

      const slot = await db.timeSlot.create({
        data: {
          id: "d1-slot-move",
          label: "Tue 15:00-15:45",
          dayOfWeek: 2,
          startMin: 900,
          endMin: 945,
          active: true,
        },
      });
      const friSlot = await db.timeSlot.create({
        data: {
          id: "d1-slot-fri",
          label: "Fri 15:00-15:45",
          dayOfWeek: 5,
          startMin: 900,
          endMin: 945,
          active: true,
        },
      });

      // On `slot` (moving Tue 15:00 -> Thu 15:00):
      // - pAuto (tutor1, tutee1): AUTO currently in roomA -> roomA will have an agreed dated EXTRA on Thu 2027-05-06 15:00!
      // - pFixed (tutor2, tutee2): FIXED in roomB -> roomB ALSO has an agreed dated EXTRA on Thu 2027-05-06 15:00, must STAY in roomB!
      // - roomC and roomD are free at Thu 15:00 -> pAuto must move to roomC or roomD (NOT retain roomA!).
      const pAuto = await db.pairing.create({
        data: {
          id: "d1-cohort-auto",
          tutorId: w.tutor1.tutorId,
          termId: w.term.id,
          timeSlotId: slot.id,
          subject: "Math",
          dayOfWeek: 2,
          startMin: 900,
          endMin: 945,
          scheduleConfirmed: true,
          roomId: w.rooms.roomA.id,
          roomMode: "AUTO",
          tutees: { create: [{ tuteeId: w.tutee1.tuteeId }] },
        },
      });
      const pFixed = await db.pairing.create({
        data: {
          id: "d1-cohort-fixed",
          tutorId: w.tutor2.tutorId,
          termId: w.term.id,
          timeSlotId: slot.id,
          subject: "Physics",
          dayOfWeek: 2,
          startMin: 900,
          endMin: 945,
          scheduleConfirmed: true,
          roomId: w.rooms.roomB.id,
          roomMode: "FIXED",
          tutees: { create: [{ tuteeId: w.tutee2.tuteeId }] },
        },
      });
      // Independent tutor3+tutee3 pairing on Fri 15:00 creates dated EXTRA sessions on Thu 2027-05-06 15:00 in roomA and roomB.
      const pOther = await db.pairing.create({
        data: {
          id: "d1-cohort-other",
          tutorId: w.tutor3.tutorId,
          termId: w.term.id,
          timeSlotId: friSlot.id,
          subject: "Chemistry",
          dayOfWeek: 5,
          startMin: 900,
          endMin: 945,
          scheduleConfirmed: true,
          roomId: null,
          roomMode: "NONE",
          tutees: { create: [{ tuteeId: w.tutee3.tuteeId }] },
        },
      });

      // Use real-future dates relative to current wall clock so allocateSlotCohort's default `now = new Date()` sees them as future!
      const extraDate = "2027-05-06"; // Thursday
      const createExtraPlan = async (planId: string, roomId: string) => {
        const win = plannedWindow(
          { date: extraDate, startMin: 900, roomId, online: false },
          "America/New_York",
        );
        await db.sessionPlan.create({
          data: {
            id: planId,
            kind: "EXTRA",
            generationKey: `extra:${planId}`,
            tutorId: w.tutor3.tutorId,
            termId: w.term.id,
            originalDate: extraDate,
            timeZone: "America/New_York",
            sourceFingerprint: "fp",
            sourceScheduleFingerprint: "sfp",
            assignments: {
              create: [
                {
                  pairingId: pOther.id,
                  subject: "Chemistry",
                  tuteeIds: [w.tutee3.tuteeId],
                  primary: true,
                },
              ],
            },
            cohorts: {
              create: {
                id: `${planId}-cohort`,
                date: win.date,
                startMin: win.startMin,
                endMin: win.endMin,
                startsAt: win.startsAt,
                endsAt: win.endsAt,
                roomId: win.roomId,
                online: false,
                status: "SCHEDULED",
                participants: {
                  create: {
                    planId,
                    tuteeId: w.tutee3.tuteeId,
                    status: "SCHEDULED",
                  },
                },
              },
            },
          },
        });
      };

      await createExtraPlan("d1-extra-room-a", w.rooms.roomA.id);
      await createExtraPlan("d1-extra-room-b", w.rooms.roomB.id);

      // Move slot from Tue 15:00 -> Thu 15:00 via allocateSlotCohort!
      await inTransaction(db, async (tx) => {
        await tx.timeSlot.update({
          where: { id: slot.id },
          data: { dayOfWeek: 4, startMin: 900, endMin: 945 },
        });
        await allocateSlotCohort(tx, {
          id: slot.id,
          dayOfWeek: 4,
          startMin: 900,
          endMin: 945,
        });
      });

      const [autoAfter, fixedAfter] = await Promise.all([
        db.pairing.findUniqueOrThrow({ where: { id: pAuto.id } }),
        db.pairing.findUniqueOrThrow({ where: { id: pFixed.id } }),
      ]);

      // AUTO avoided roomA's dated EXTRA conflict and moved to an open room (roomC or roomD)!
      expect(autoAfter.roomId).not.toBe(w.rooms.roomA.id);
      expect(autoAfter.roomId).not.toBe(w.rooms.roomB.id);
      expect([w.rooms.roomC.id, w.rooms.roomD.id]).toContain(autoAfter.roomId);
      expect(autoAfter.roomNeedsAssignment).toBe(false);

      // FIXED stayed in roomB (dated EXTRA sessions are non-binding for FIXED rooms).
      expect(fixedAfter.roomId).toBe(w.rooms.roomB.id);

      // Now verify own-unit exclusion: publish pAuto's own regular cohort in its current room
      // and run allocateSlotCohort again on the same Thu 15:00 slot -> pAuto MUST retain its room!
      const retainedRoomId = autoAfter.roomId!;
      const ownWin = plannedWindow(
        { date: "2027-05-13", startMin: 900, roomId: retainedRoomId, online: false },
        "America/New_York",
      );
      await db.sessionPlan.create({
        data: {
          id: "d1-own-regular-plan",
          kind: "REGULAR",
          generationKey: "regular:d1-own-regular-plan",
          tutorId: w.tutor1.tutorId,
          termId: w.term.id,
          originalDate: "2027-05-13",
          timeZone: "America/New_York",
          sourceFingerprint: "fp",
          sourceScheduleFingerprint: "sfp",
          assignments: {
            create: [
              {
                pairingId: pAuto.id,
                subject: "Math",
                tuteeIds: [w.tutee1.tuteeId],
                primary: true,
              },
            ],
          },
          cohorts: {
            create: {
              id: "d1-own-regular-cohort",
              date: ownWin.date,
              startMin: ownWin.startMin,
              endMin: ownWin.endMin,
              startsAt: ownWin.startsAt,
              endsAt: ownWin.endsAt,
              roomId: ownWin.roomId,
              online: false,
              status: "SCHEDULED",
              participants: {
                create: {
                  planId: "d1-own-regular-plan",
                  tuteeId: w.tutee1.tuteeId,
                  status: "SCHEDULED",
                },
              },
            },
          },
        },
      });

      await inTransaction(db, (tx) =>
        allocateSlotCohort(tx, {
          id: slot.id,
          dayOfWeek: 4,
          startMin: 900,
          endMin: 945,
        }),
      );
      const autoRetained = await db.pairing.findUniqueOrThrow({
        where: { id: pAuto.id },
      });
      expect(autoRetained.roomId).toBe(retainedRoomId);
    },
      15_000,
    );
  });
});
