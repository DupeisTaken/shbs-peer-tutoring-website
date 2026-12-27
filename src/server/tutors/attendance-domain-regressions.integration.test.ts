import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import type { Session } from "next-auth";

vi.mock("~/server/auth", () => ({ auth: async () => null }));

import { parseProgramDateTime } from "~/lib/program-time";
import { EXTRA_SOURCE_GENERATION_PREFIX } from "~/lib/session-planning";
import { formatExcuseAutoRedCardReason } from "~/lib/tutee-excuse";
import { createCaller } from "~/server/api/root";
import { db } from "~/server/db";
import { currentPolicy } from "~/server/policy-acceptance";
import { setFeaturesCacheEnabledForTest } from "~/server/program/features";
import {
  cancelTuteeSessionExcuse,
  excuseTuteeSession,
  readTuteeExcuseSummary,
} from "~/server/session-planning/tutee-excuse";
import { assertIsolatedTestDatabase } from "~/test/database-guard";
import { resetTestDatabase } from "~/test/db-reset";

assertIsolatedTestDatabase(process.env.DATABASE_URL);

const TIME_ZONE = "Asia/Shanghai";
const NOW = new Date("2026-12-20T06:00:00.000Z");

function makeCaller(opts: {
  userId: string;
  role: Session["role"];
  tutorId?: string | null;
}) {
  return createCaller({
    db,
    headers: new Headers(),
    session: {
      user: {
        id: opts.userId,
        name: `User ${opts.userId}`,
        email: `${opts.userId}@example.test`,
      },
      role: opts.role,
      tutorId: opts.tutorId ?? null,
      expires: "2099-01-01T00:00:00.000Z",
    },
  });
}

async function publishAndAcceptPolicy(
  slug: "tutor-policy" | "tutee-policy",
  userIds: readonly string[],
) {
  await db.policyDocument.upsert({
    where: { slug_locale: { slug, locale: "en" } },
    create: {
      slug,
      locale: "en",
      title: `${slug} v1`,
      body: `${slug} body v1`,
      version: "1",
    },
    update: {
      title: `${slug} v1`,
      body: `${slug} body v1`,
      version: "1",
    },
  });
  const policy = await currentPolicy(db, slug);
  for (const userId of userIds) {
    await db.policyAcceptance.upsert({
      where: {
        userId_slug_revision: {
          userId,
          slug,
          revision: policy.revision,
        },
      },
      create: {
        userId,
        slug,
        revision: policy.revision,
        snapshot: policy.documents,
        signature: `Signed ${userId}`,
      },
      update: {},
    });
  }
}

async function seedWorld() {
  await db.programSettings.create({
    data: { id: "program", timeZone: TIME_ZONE },
  });
  await db.programFeature.createMany({
    data: [
      { key: "DISCIPLINE", enabled: true },
      { key: "SERVICE_HOURS", enabled: true },
      { key: "CREW", enabled: true },
    ],
  });
  const term = await db.term.create({
    data: {
      id: "term-d2",
      name: "2026-27 Q2",
      schoolYear: "26-27",
      quarter: "Q2",
      active: true,
    },
  });
  const [room1, room2] = await Promise.all([
    db.room.create({ data: { id: "room-d2-1", name: "Room D2-101" } }),
    db.room.create({ data: { id: "room-d2-2", name: "Room D2-102" } }),
  ]);
  const slot45 = await db.timeSlot.create({
    data: {
      id: "slot-d2-45",
      label: "Tue 15:30-16:15",
      dayOfWeek: 2,
      startMin: 930,
      endMin: 975,
      active: true,
    },
  });

  await db.tutor.create({
    data: { id: "tutor-d2-1", englishName: "Tutor D2", status: "ACTIVE" },
  });
  await db.tutee.createMany({
    data: [
      {
        id: "tutee-d2-a",
        englishName: "Tutee Alpha",
        status: "ACTIVE",
        intakeTermId: term.id,
      },
      {
        id: "tutee-d2-d",
        englishName: "Tutee Delta",
        status: "ACTIVE",
        intakeTermId: term.id,
      },
      {
        id: "tutee-d2-e",
        englishName: "Tutee Echo",
        status: "ACTIVE",
        intakeTermId: term.id,
      },
    ],
  });
  await db.user.createMany({
    data: [
      {
        id: "user-d2-admin",
        email: "admin-d2@example.test",
        name: "Admin D2",
        role: "ADMIN",
        emailVerifiedAt: NOW,
      },
      {
        id: "user-d2-tutor",
        email: "tutor-d2@example.test",
        name: "Tutor D2",
        role: "TUTOR",
        tutorId: "tutor-d2-1",
        emailVerifiedAt: NOW,
      },
      {
        id: "user-d2-a",
        email: "tuteea-d2@example.test",
        name: "Tutee Alpha",
        role: "STUDENT",
        studentId: "tutee-d2-a",
        tuteeMember: true,
        emailVerifiedAt: NOW,
      },
      {
        id: "user-d2-d",
        email: "tuteed-d2@example.test",
        name: "Tutee Delta",
        role: "STUDENT",
        studentId: "tutee-d2-d",
        tuteeMember: true,
        emailVerifiedAt: NOW,
      },
      {
        id: "user-d2-e",
        email: "tuteee-d2@example.test",
        name: "Tutee Echo",
        role: "STUDENT",
        studentId: "tutee-d2-e",
        tuteeMember: true,
        emailVerifiedAt: NOW,
      },
    ],
  });
  await db.tutorProfileOwnership.create({
    data: { tutorId: "tutor-d2-1", userId: "user-d2-tutor" },
  });
  await db.studentProfileOwnership.createMany({
    data: [
      { tuteeId: "tutee-d2-a", userId: "user-d2-a" },
      { tuteeId: "tutee-d2-d", userId: "user-d2-d" },
      { tuteeId: "tutee-d2-e", userId: "user-d2-e" },
    ],
  });
  await publishAndAcceptPolicy("tutor-policy", ["user-d2-tutor"]);
  await publishAndAcceptPolicy("tutee-policy", [
    "user-d2-a",
    "user-d2-d",
    "user-d2-e",
  ]);

  const pMath = await db.pairing.create({
    data: {
      id: "pairing-d2-math",
      tutorId: "tutor-d2-1",
      termId: term.id,
      subject: "Mathematics",
      dayOfWeek: 1,
      startMin: 930,
      endMin: 975,
      timeSlotId: slot45.id,
      roomId: room1.id,
      scheduleConfirmed: true,
      tutees: { create: [{ tuteeId: "tutee-d2-a" }] },
    },
  });
  const pChem = await db.pairing.create({
    data: {
      id: "pairing-d2-chem",
      tutorId: "tutor-d2-1",
      termId: term.id,
      subject: "Chemistry",
      dayOfWeek: 2,
      startMin: 930,
      endMin: 975,
      timeSlotId: slot45.id,
      roomId: room2.id,
      scheduleConfirmed: true,
      tutees: {
        create: [{ tuteeId: "tutee-d2-d" }, { tuteeId: "tutee-d2-e" }],
      },
    },
  });

  return {
    term,
    rooms: { room1, room2 },
    slot45,
    pairings: { pMath, pChem },
    admin: makeCaller({ userId: "user-d2-admin", role: "ADMIN" }),
    tutor: makeCaller({
      userId: "user-d2-tutor",
      role: "TUTOR",
      tutorId: "tutor-d2-1",
    }),
  };
}

async function createCohort(opts: {
  key: string;
  termId: string;
  tutorId: string;
  pairingId: string;
  subject: string;
  tuteeIds: string[];
  date: string;
  originalDate?: string;
  startMin?: number;
  endMin?: number;
  roomId: string;
  status?: "SCHEDULED" | "CANCELLED" | "RECORDED";
  rescheduled?: boolean;
  refreshSuppressed?: boolean;
  sourceInvalidated?: boolean;
  generationKey?: string;
}) {
  const startMin = opts.startMin ?? 930;
  const endMin = opts.endMin ?? 975;
  const hhmm = (m: number) =>
    `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;
  const startsAt = parseProgramDateTime(
    `${opts.date}T${hhmm(startMin)}`,
    TIME_ZONE,
  );
  const endsAt = parseProgramDateTime(
    `${opts.date}T${hhmm(endMin)}`,
    TIME_ZONE,
  );
  const plan = await db.sessionPlan.create({
    data: {
      generationKey: opts.generationKey ?? `reg:${opts.key}:${opts.date}`,
      tutorId: opts.tutorId,
      termId: opts.termId,
      originalDate: opts.originalDate ?? opts.date,
      timeZone: TIME_ZONE,
      kind: "REGULAR",
      sourceFingerprint: `fp-${opts.key}`,
      assignments: {
        create: [
          {
            pairingId: opts.pairingId,
            subject: opts.subject,
            tuteeIds: opts.tuteeIds,
            primary: true,
          },
        ],
      },
    },
  });
  const cohort = await db.sessionPlanCohort.create({
    data: {
      planId: plan.id,
      date: opts.date,
      startMin,
      endMin,
      startsAt,
      endsAt,
      roomId: opts.roomId,
      online: false,
      rescheduled: opts.rescheduled ?? false,
      refreshSuppressed: opts.refreshSuppressed ?? false,
      sourceInvalidated: opts.sourceInvalidated ?? false,
      status: opts.status ?? "SCHEDULED",
    },
  });
  await db.sessionPlanParticipant.createMany({
    data: opts.tuteeIds.map((tuteeId) => ({
      planId: plan.id,
      tuteeId,
      cohortId: cohort.id,
      status: opts.status === "CANCELLED" ? "CANCELLED" : "SCHEDULED",
    })),
  });
  return { plan, cohort };
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  setFeaturesCacheEnabledForTest(false);
  await resetTestDatabase(db);
});

afterEach(() => {
  setFeaturesCacheEnabledForTest(false);
  vi.useRealTimers();
});

afterAll(async () => {
  setFeaturesCacheEnabledForTest(false);
  try {
    await resetTestDatabase(db);
  } finally {
    await db.$disconnect();
  }
});

describe("Domain 2 real-DB PostgreSQL regression suite", () => {
  describe("D2-Bug 1: overlapping attendance hold defers inline cohort excuse mutations, auto-excuse red cards, and removal", () => {
    async function seedOverlappingLateExcuseScenario() {
      const w = await seedWorld();
      // Give Tutee D 1 prior VALID RED card so a 2nd RED card triggers automatic punishment removal.
      await db.disciplinaryCard.create({
        data: {
          tuteeId: "tutee-d2-d",
          color: "RED",
          source: "TUTOR",
          reviewStatus: "VALID",
          reason: "Prior disciplinary red card",
        },
      });
      // Give Tutee D 2 prior effective excused absences on dated cohorts.
      const c1 = await createCohort({
        key: "d-ex-1",
        termId: w.term.id,
        tutorId: "tutor-d2-1",
        pairingId: w.pairings.pChem.id,
        subject: "Chemistry",
        tuteeIds: ["tutee-d2-d", "tutee-d2-e"],
        date: "2026-11-10",
        roomId: w.rooms.room2.id,
      });
      await excuseTuteeSession(
        db,
        { id: "user-d2-d" },
        {
          cohortId: c1.cohort.id,
          reason: "Excuse 1",
          expectedCohortVersion: 1,
          expectedExcuseVersion: null,
        },
        parseProgramDateTime("2026-11-09T18:00", TIME_ZONE),
      );
      const c2 = await createCohort({
        key: "d-ex-2",
        termId: w.term.id,
        tutorId: "tutor-d2-1",
        pairingId: w.pairings.pChem.id,
        subject: "Chemistry",
        tuteeIds: ["tutee-d2-d", "tutee-d2-e"],
        date: "2026-11-17",
        roomId: w.rooms.room2.id,
      });
      await excuseTuteeSession(
        db,
        { id: "user-d2-d" },
        {
          cohortId: c2.cohort.id,
          reason: "Excuse 2",
          expectedCohortVersion: 1,
          expectedExcuseVersion: null,
        },
        parseProgramDateTime("2026-11-16T18:00", TIME_ZONE),
      );
      // Cohort #3 on 2026-11-24: Tutee D submits a LATE excuse (PENDING_TUTOR).
      const c3 = await createCohort({
        key: "d-ex-3",
        termId: w.term.id,
        tutorId: "tutor-d2-1",
        pairingId: w.pairings.pChem.id,
        subject: "Chemistry",
        tuteeIds: ["tutee-d2-d", "tutee-d2-e"],
        date: "2026-11-24",
        roomId: w.rooms.room2.id,
      });
      const lateExcuse = await excuseTuteeSession(
        db,
        { id: "user-d2-d" },
        {
          cohortId: c3.cohort.id,
          reason: "Late excuse #3",
          expectedCohortVersion: 1,
          expectedExcuseVersion: null,
        },
        parseProgramDateTime("2026-11-23T22:01", TIME_ZONE),
      );
      expect(lateExcuse.status).toBe("PENDING_TUTOR");

      // Tutor submits another session (pMath) at the same clock window 15:30–16:15 on 2026-11-24.
      await w.tutor.tutor.submitAttendance({
        pairingId: w.pairings.pMath.id,
        date: new Date("2026-11-24T00:00:00.000Z"),
        tutorStatus: "PRESENT",
        startMin: 930,
        endMin: 975,
        actualRoomId: w.rooms.room1.id,
        online: false,
        ratingPreparedness: 5,
        ratingParticipation: 5,
        ratingUnderstanding: 5,
        ratingBehavior: 5,
        ratingProgress: 5,
        comments: "Concurrent math session",
        tutees: [{ tuteeId: "tutee-d2-a", status: "PRESENT" }],
      });

      // Tutor submits cohort c3 at overlapping 15:30–16:15 marking E=PRESENT, D=EXCUSED_ABSENT.
      const c3Fresh = await db.sessionPlanCohort.findUniqueOrThrow({
        where: { id: c3.cohort.id },
      });
      const submitted = await w.tutor.tutor.submitAttendance({
        cohortId: c3.cohort.id,
        expectedCohortVersion: c3Fresh.version,
        pairingId: w.pairings.pChem.id,
        date: new Date("2026-11-24T00:00:00.000Z"),
        tutorStatus: "PRESENT",
        startMin: 930,
        endMin: 975,
        actualRoomId: w.rooms.room2.id,
        online: false,
        ratingPreparedness: 5,
        ratingParticipation: 5,
        ratingUnderstanding: 5,
        ratingBehavior: 5,
        ratingProgress: 5,
        comments: "Overlapping chemistry session with D excused",
        tutees: [
          { tuteeId: "tutee-d2-d", status: "EXCUSED_ABSENT" },
          { tuteeId: "tutee-d2-e", status: "PRESENT" },
        ],
      });
      const flag = await db.sessionFlag.findUniqueOrThrow({
        where: { sessionId: submitted.id },
      });
      return { w, c3, lateExcuse, submitted, flag };
    }

    it("holds late-excuse approval, auto-excuse red card, and removal during overlap, then reconciles cleanly on decideSessionFlag(DISMISS)", async () => {
      const { w, lateExcuse, submitted, flag } =
        await seedOverlappingLateExcuseScenario();

      // While held: 0 hours, PENDING sentinel flag, excuse STILL PENDING_TUTOR, 0 auto-excuse cards, D STILL ACTIVE.
      expect(submitted.shCount).toBe(0);
      expect(flag.state).toBe("PENDING");
      expect(flag.expected).toBe(-1);
      expect(flag.observed).toBe(-2);
      expect(flag.decisionNote).toContain("overlaps");

      const excuseWhileHeld = await db.sessionTuteeExcuse.findUniqueOrThrow({
        where: { id: lateExcuse.id },
      });
      expect(excuseWhileHeld.status).toBe("PENDING_TUTOR");

      const dWhileHeld = await db.tutee.findUniqueOrThrow({
        where: { id: "tutee-d2-d" },
      });
      expect(dWhileHeld.status).toBe("ACTIVE");

      const dCardsWhileHeld = await db.disciplinaryCard.findMany({
        where: { tuteeId: "tutee-d2-d", reviewStatus: "VALID" },
      });
      expect(dCardsWhileHeld).toHaveLength(1);

      const dSummaryWhileHeld = await readTuteeExcuseSummary(db, {
        id: "user-d2-d",
      });
      expect(dSummaryWhileHeld.pastExcusedCount).toBe(2);

      // Admin dismisses the overlap hold -> restores hours, approves deferred late excuse,
      // awards the 3-excuse auto RED card, and expels D (2nd RED) under canonical Lock-DAG.
      await w.admin.admin.decideSessionFlag({
        flagId: flag.id,
        action: "DISMISS",
        note: "Confirmed separate valid session",
      });

      const sessAfter = await db.session.findUniqueOrThrow({
        where: { id: submitted.id },
      });
      expect(sessAfter.shCount).toBe(2); // 45m -> 1.0h * (1 + 1 present)

      const excuseAfter = await db.sessionTuteeExcuse.findUniqueOrThrow({
        where: { id: lateExcuse.id },
      });
      expect(excuseAfter.status).toBe("APPROVED");

      const dCardsAfter = await db.disciplinaryCard.findMany({
        where: { tuteeId: "tutee-d2-d", reviewStatus: "VALID", color: "RED" },
      });
      expect(dCardsAfter).toHaveLength(2);
      expect(
        dCardsAfter.some(
          (c) =>
            c.source === "AUTO" &&
            c.excuseId === lateExcuse.id &&
            c.reason === formatExcuseAutoRedCardReason(3, 3),
        ),
      ).toBe(true);

      const dAfter = await db.tutee.findUniqueOrThrow({
        where: { id: "tutee-d2-d" },
      });
      expect(dAfter.status).toBe("INACTIVE");
    });

    it("reconciles deferred PENDING_TUTOR excuse and auto-excuse red card when overlap hold is released via correctAttendance", async () => {
      const { w, lateExcuse, submitted } =
        await seedOverlappingLateExcuseScenario();
      const row = await db.session.findUniqueOrThrow({
        where: { id: submitted.id },
      });

      // Move session to non-overlapping window 16:30–17:15 while keeping D=EXCUSED_ABSENT.
      await w.admin.corrections.correctAttendance({
        id: submitted.id,
        expectedUpdatedAt: row.updatedAt,
        reason: "Actual time was 16:30-17:15",
        date: row.date,
        startMin: 990,
        endMin: 1035,
        tutorStatus: "PRESENT",
        tutorAbsentReason: null,
        comments: "Moved to actual non-overlapping window",
        online: false,
        actualRoomId: w.rooms.room2.id,
        ratingPreparedness: 5,
        ratingParticipation: 5,
        ratingUnderstanding: 5,
        ratingBehavior: 5,
        ratingProgress: 5,
        tutees: [
          {
            tuteeId: "tutee-d2-d",
            status: "EXCUSED_ABSENT",
            absenceReason: "Late excuse #3",
          },
          { tuteeId: "tutee-d2-e", status: "PRESENT", absenceReason: null },
        ],
      });

      const excuseAfter = await db.sessionTuteeExcuse.findUniqueOrThrow({
        where: { id: lateExcuse.id },
      });
      expect(excuseAfter.status).toBe("APPROVED");

      const dCardsAfter = await db.disciplinaryCard.findMany({
        where: { tuteeId: "tutee-d2-d", reviewStatus: "VALID", color: "RED" },
      });
      expect(dCardsAfter).toHaveLength(2);

      const dAfter = await db.tutee.findUniqueOrThrow({
        where: { id: "tutee-d2-d" },
      });
      expect(dAfter.status).toBe("INACTIVE");
    });

    it("keeps deferred excuse PENDING_TUTOR and tutee ACTIVE when admin PENALIZES the overlapping duplicate", async () => {
      const { w, lateExcuse, flag } = await seedOverlappingLateExcuseScenario();

      await w.admin.admin.decideSessionFlag({
        flagId: flag.id,
        action: "PENALIZE",
        penaltyHours: 0.5,
        note: "Duplicate overlapping submission",
      });

      expect(
        (
          await db.sessionTuteeExcuse.findUniqueOrThrow({
            where: { id: lateExcuse.id },
          })
        ).status,
      ).toBe("PENDING_TUTOR");
      expect(
        (await db.tutee.findUniqueOrThrow({ where: { id: "tutee-d2-d" } }))
          .status,
      ).toBe("ACTIVE");
      expect(
        (await readTuteeExcuseSummary(db, { id: "user-d2-d" })).pastExcusedCount,
      ).toBe(2);
    });

    it("preserves advance EXCUSED excuse when an overlapping PRESENT duplicate is PENALIZEd with a custom note", async () => {
      const w = await seedWorld();

      // Advance self-excuse on a dated cohort (effective count = 1)
      const cExc = await createCohort({
        key: "ov-penalize-custom",
        termId: w.term.id,
        tutorId: "tutor-d2-1",
        pairingId: w.pairings.pMath.id,
        subject: "Mathematics",
        tuteeIds: ["tutee-d2-a"],
        date: "2026-11-24",
        startMin: 930,
        endMin: 975,
        roomId: w.rooms.room1.id,
      });
      await excuseTuteeSession(
        db,
        { id: "user-d2-a" },
        {
          cohortId: cExc.cohort.id,
          reason: "Advance excuse before duplicate",
          expectedCohortVersion: 1,
          expectedExcuseVersion: null,
        },
        parseProgramDateTime("2026-11-23T18:00", TIME_ZONE),
      );
      expect(
        (await readTuteeExcuseSummary(db, { id: "user-d2-a" })).pastExcusedCount,
      ).toBe(1);

      const ratings = {
        ratingPreparedness: 5,
        ratingParticipation: 5,
        ratingUnderstanding: 5,
        ratingBehavior: 5,
        ratingProgress: 5,
      };

      // Existing non-cohort session at 15:30-16:15 forces overlappingReviewHold
      await w.tutor.tutor.submitAttendance({
        pairingId: w.pairings.pChem.id,
        date: new Date("2026-11-24T00:00:00.000Z"),
        startMin: 930,
        endMin: 975,
        actualRoomId: w.rooms.room2.id,
        online: false,
        tutorStatus: "PRESENT",
        tutees: [{ tuteeId: "tutee-d2-e", status: "PRESENT" }],
        comments: "Existing session causing overlap",
        ...ratings,
      });

      // Tutor submits overlapping duplicate marking tutee-d2-a PRESENT
      const cExcFresh = await db.sessionPlanCohort.findUniqueOrThrow({
        where: { id: cExc.cohort.id },
      });
      await w.tutor.tutor.submitAttendance({
        cohortId: cExc.cohort.id,
        expectedCohortVersion: cExcFresh.version,
        pairingId: w.pairings.pMath.id,
        date: new Date("2026-11-24T00:00:00.000Z"),
        startMin: 930,
        endMin: 975,
        actualRoomId: w.rooms.room1.id,
        online: false,
        tutorStatus: "PRESENT",
        tutees: [{ tuteeId: "tutee-d2-a", status: "PRESENT" }],
        comments: "Overlapping duplicate marking PRESENT",
        ...ratings,
      });

      const overlapFlag = await db.sessionFlag.findFirstOrThrow({
        where: { session: { planningCohortId: cExc.cohort.id } },
      });
      expect(overlapFlag.expected).toBe(-1);
      expect(overlapFlag.observed).toBe(-2);

      // Admin PENALIZEs with a custom note that does NOT contain "overlaps"
      await w.admin.admin.decideSessionFlag({
        flagId: overlapFlag.id,
        action: "PENALIZE",
        penaltyHours: 0.5,
        note: "Duplicate entry",
      });

      // The penalized overlapping duplicate must NOT override the advance EXCUSED excuse.
      expect(
        (await readTuteeExcuseSummary(db, { id: "user-d2-a" })).pastExcusedCount,
      ).toBe(1);
    });
  });

  describe("D2-Bug 2: pairing-fallback attendance (cohortId omitted) rejects bypass of published dated cohorts", () => {
    it("blocks fallback attendance on SCHEDULED (excused), CANCELLED, RESCHEDULED originalDate, and RECORDED cohorts, while allowing unscheduled/suppressed/extra-source dates", async () => {
      const w = await seedWorld();

      // 1. SCHEDULED cohort with advance tutee self-excuse
      const cExcused = await createCohort({
        key: "fb-excused",
        termId: w.term.id,
        tutorId: "tutor-d2-1",
        pairingId: w.pairings.pMath.id,
        subject: "Mathematics",
        tuteeIds: ["tutee-d2-a"],
        date: "2026-11-16",
        roomId: w.rooms.room1.id,
      });
      await excuseTuteeSession(
        db,
        { id: "user-d2-a" },
        {
          cohortId: cExcused.cohort.id,
          reason: "Advance excuse",
          expectedCohortVersion: 1,
          expectedExcuseVersion: null,
        },
        parseProgramDateTime("2026-11-15T18:00", TIME_ZONE),
      );
      await expect(
        w.tutor.tutor.submitAttendance({
          pairingId: w.pairings.pMath.id,
          date: new Date("2026-11-16T00:00:00.000Z"),
          tutorStatus: "PRESENT",
          tutees: [{ tuteeId: "tutee-d2-a", status: "UNEXCUSED_ABSENT" }],
          comments: "Attempting to bypass self-excuse via fallback",
        }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      expect(
        await db.disciplinaryCard.count({ where: { tuteeId: "tutee-d2-a" } }),
      ).toBe(0);

      // 2. CANCELLED cohort
      await createCohort({
        key: "fb-cancelled",
        termId: w.term.id,
        tutorId: "tutor-d2-1",
        pairingId: w.pairings.pMath.id,
        subject: "Mathematics",
        tuteeIds: ["tutee-d2-a"],
        date: "2026-11-23",
        roomId: w.rooms.room1.id,
        status: "CANCELLED",
      });
      await expect(
        w.tutor.tutor.submitAttendance({
          pairingId: w.pairings.pMath.id,
          date: new Date("2026-11-23T00:00:00.000Z"),
          tutorStatus: "PRESENT",
          tutees: [{ tuteeId: "tutee-d2-a", status: "UNEXCUSED_ABSENT" }],
          comments: "Attempting fallback on cancelled cohort",
        }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      expect(
        await db.disciplinaryCard.count({ where: { tuteeId: "tutee-d2-a" } }),
      ).toBe(0);

      // 3. RESCHEDULED cohort (originalDate 2026-11-30 -> moved to 2026-12-01)
      const cResched = await createCohort({
        key: "fb-resched",
        termId: w.term.id,
        tutorId: "tutor-d2-1",
        pairingId: w.pairings.pMath.id,
        subject: "Mathematics",
        tuteeIds: ["tutee-d2-a"],
        originalDate: "2026-11-30",
        date: "2026-12-01",
        roomId: w.rooms.room1.id,
        rescheduled: true,
      });
      // Record the rescheduled cohort legitimately via cohortId on 2026-12-01
      await w.tutor.tutor.submitAttendance({
        cohortId: cResched.cohort.id,
        expectedCohortVersion: 1,
        pairingId: w.pairings.pMath.id,
        date: new Date("2026-12-01T00:00:00.000Z"),
        tutorStatus: "PRESENT",
        startMin: 930,
        endMin: 975,
        actualRoomId: w.rooms.room1.id,
        online: false,
        ratingPreparedness: 5,
        ratingParticipation: 5,
        ratingUnderstanding: 5,
        ratingBehavior: 5,
        ratingProgress: 5,
        comments: "Recorded rescheduled session",
        tutees: [{ tuteeId: "tutee-d2-a", status: "PRESENT" }],
      });
      // Fallback on originalDate 2026-11-30 MUST be rejected (prevents double credit)
      await expect(
        w.tutor.tutor.submitAttendance({
          pairingId: w.pairings.pMath.id,
          date: new Date("2026-11-30T00:00:00.000Z"),
          tutorStatus: "PRESENT",
          startMin: 930,
          endMin: 975,
          actualRoomId: w.rooms.room1.id,
          online: false,
          ratingPreparedness: 5,
          ratingParticipation: 5,
          ratingUnderstanding: 5,
          ratingBehavior: 5,
          ratingProgress: 5,
          comments: "Attempting fallback on rescheduled originalDate",
          tutees: [{ tuteeId: "tutee-d2-a", status: "PRESENT" }],
        }),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      // Fallback on already-RECORDED cohort date 2026-12-01 MUST also be rejected
      await expect(
        w.tutor.tutor.submitAttendance({
          pairingId: w.pairings.pMath.id,
          date: new Date("2026-12-01T00:00:00.000Z"),
          tutorStatus: "PRESENT",
          tutees: [{ tuteeId: "tutee-d2-a", status: "UNEXCUSED_ABSENT" }],
          comments: "Attempting fallback on recorded cohort date",
        }),
      ).rejects.toMatchObject({ code: "CONFLICT" });

      // 4. Control: dates with NO live covering cohort (only extra-source anchor or
      //    refreshSuppressed / sourceInvalidated rows) still permit legacy fallback.
      await createCohort({
        key: "fb-extra-anchor",
        generationKey: `${EXTRA_SOURCE_GENERATION_PREFIX}req-1`,
        termId: w.term.id,
        tutorId: "tutor-d2-1",
        pairingId: w.pairings.pMath.id,
        subject: "Mathematics",
        tuteeIds: ["tutee-d2-a"],
        date: "2026-12-07",
        roomId: w.rooms.room1.id,
        status: "CANCELLED",
      });
      await createCohort({
        key: "fb-suppressed",
        termId: w.term.id,
        tutorId: "tutor-d2-1",
        pairingId: w.pairings.pMath.id,
        subject: "Mathematics",
        tuteeIds: ["tutee-d2-a"],
        date: "2026-12-07",
        roomId: w.rooms.room1.id,
        refreshSuppressed: true,
      });
      const fallbackOk = await w.tutor.tutor.submitAttendance({
        pairingId: w.pairings.pMath.id,
        date: new Date("2026-12-07T00:00:00.000Z"),
        tutorStatus: "PRESENT",
        startMin: 930,
        endMin: 975,
        actualRoomId: w.rooms.room1.id,
        online: false,
        ratingPreparedness: 5,
        ratingParticipation: 5,
        ratingUnderstanding: 5,
        ratingBehavior: 5,
        ratingProgress: 5,
        comments: "Valid legacy fallback with no live covering cohort",
        tutees: [{ tuteeId: "tutee-d2-a", status: "PRESENT" }],
      });
      expect(fallbackOk.shCount).toBe(2);
    });
  });

  describe("D2-Bug 3: retroactive EXCUSED_ABSENT correction without SessionTuteeExcuse enforces 3-excuse auto-red milestone", () => {
    it("awards 1 VALID RED card on 2->3 transition via correctAttendance without excuse row, respects anti-bypass, and revokes cleanly on 3->2", async () => {
      const w = await seedWorld();

      // Record a legacy non-cohort session where Tutee A was PRESENT
      const legacy = await w.tutor.tutor.submitAttendance({
        pairingId: w.pairings.pMath.id,
        date: new Date("2026-11-02T00:00:00.000Z"),
        tutorStatus: "PRESENT",
        startMin: 930,
        endMin: 975,
        actualRoomId: w.rooms.room1.id,
        online: false,
        ratingPreparedness: 5,
        ratingParticipation: 5,
        ratingUnderstanding: 5,
        ratingBehavior: 5,
        ratingProgress: 5,
        comments: "Legacy session",
        tutees: [{ tuteeId: "tutee-d2-a", status: "PRESENT" }],
      });

      // Give Tutee A 2 future excused absences via dated cohorts
      const cA1 = await createCohort({
        key: "a-ret-1",
        termId: w.term.id,
        tutorId: "tutor-d2-1",
        pairingId: w.pairings.pMath.id,
        subject: "Mathematics",
        tuteeIds: ["tutee-d2-a"],
        date: "2027-01-04",
        roomId: w.rooms.room1.id,
      });
      await excuseTuteeSession(
        db,
        { id: "user-d2-a" },
        {
          cohortId: cA1.cohort.id,
          reason: "Excuse 1",
          expectedCohortVersion: 1,
          expectedExcuseVersion: null,
        },
        parseProgramDateTime("2027-01-03T18:00", TIME_ZONE),
      );
      const cA2 = await createCohort({
        key: "a-ret-2",
        termId: w.term.id,
        tutorId: "tutor-d2-1",
        pairingId: w.pairings.pMath.id,
        subject: "Mathematics",
        tuteeIds: ["tutee-d2-a"],
        date: "2027-01-11",
        roomId: w.rooms.room1.id,
      });
      await excuseTuteeSession(
        db,
        { id: "user-d2-a" },
        {
          cohortId: cA2.cohort.id,
          reason: "Excuse 2",
          expectedCohortVersion: 1,
          expectedExcuseVersion: null,
        },
        parseProgramDateTime("2027-01-10T18:00", TIME_ZONE),
      );

      // Admin retroactively changes legacy session PRESENT -> EXCUSED_ABSENT (count 2 -> 3)
      const legacyRow = await db.session.findUniqueOrThrow({
        where: { id: legacy.id },
      });
      await w.admin.corrections.correctAttendance({
        id: legacy.id,
        expectedUpdatedAt: legacyRow.updatedAt,
        reason: "Retroactive excused absence",
        date: legacyRow.date,
        startMin: 0,
        endMin: 0,
        tutorStatus: "PRESENT",
        tutorAbsentReason: null,
        comments: "Retroactive excused absence",
        online: false,
        actualRoomId: null,
        ratingPreparedness: null,
        ratingParticipation: null,
        ratingUnderstanding: null,
        ratingBehavior: null,
        ratingProgress: null,
        tutees: [
          {
            tuteeId: "tutee-d2-a",
            status: "EXCUSED_ABSENT",
            absenceReason: "Doctor note",
          },
        ],
      });

      const summaryAfter3 = await readTuteeExcuseSummary(db, {
        id: "user-d2-a",
      });
      expect(summaryAfter3.pastExcusedCount).toBe(3);
      expect(summaryAfter3.excusesUntilNextRedCard).toBe(3);

      const cardsAfter3 = await db.disciplinaryCard.findMany({
        where: { tuteeId: "tutee-d2-a" },
      });
      expect(cardsAfter3).toHaveLength(1);
      expect(cardsAfter3[0]).toMatchObject({
        color: "RED",
        source: "AUTO",
        reviewStatus: "VALID",
        excuseId: null,
        sessionId: legacy.id,
        reason: formatExcuseAutoRedCardReason(3, 3),
      });

      // 4th self-excuse does NOT double-award (still 1 VALID RED, 2 excuses until milestone 6)
      const cA3 = await createCohort({
        key: "a-ret-3",
        termId: w.term.id,
        tutorId: "tutor-d2-1",
        pairingId: w.pairings.pMath.id,
        subject: "Mathematics",
        tuteeIds: ["tutee-d2-a"],
        date: "2027-01-18",
        roomId: w.rooms.room1.id,
      });
      const ex4 = await excuseTuteeSession(
        db,
        { id: "user-d2-a" },
        {
          cohortId: cA3.cohort.id,
          reason: "Excuse 4",
          expectedCohortVersion: 1,
          expectedExcuseVersion: null,
        },
        parseProgramDateTime("2027-01-17T18:00", TIME_ZONE),
      );
      expect(ex4.redCardAwarded).toBe(false);

      // Anti-bypass: correcting legacy session back EXCUSED_ABSENT -> PRESENT leaves 3 remaining
      // excuses, so the milestone-3 RED card MUST remain VALID.
      const legacyAfterExcused = await db.session.findUniqueOrThrow({
        where: { id: legacy.id },
      });
      await w.admin.corrections.correctAttendance({
        id: legacy.id,
        expectedUpdatedAt: legacyAfterExcused.updatedAt,
        reason: "Tutee actually attended legacy session",
        date: legacyAfterExcused.date,
        startMin: 930,
        endMin: 975,
        tutorStatus: "PRESENT",
        tutorAbsentReason: null,
        comments: "Attended",
        online: false,
        actualRoomId: w.rooms.room1.id,
        ratingPreparedness: 5,
        ratingParticipation: 5,
        ratingUnderstanding: 5,
        ratingBehavior: 5,
        ratingProgress: 5,
        tutees: [
          { tuteeId: "tutee-d2-a", status: "PRESENT", absenceReason: null },
        ],
      });
      const cardAfterAntiBypass = await db.disciplinaryCard.findUniqueOrThrow({
        where: { id: cardsAfter3[0]!.id },
      });
      expect(cardAfterAntiBypass.reviewStatus).toBe("VALID");

      // Now cancelling cA3 drops remaining count 3 -> 2 -> system-invalidates the card cleanly!
      const cA3Fresh = await db.sessionPlanCohort.findUniqueOrThrow({
        where: { id: cA3.cohort.id },
      });
      await cancelTuteeSessionExcuse(
        db,
        { id: "user-d2-a" },
        {
          cohortId: cA3.cohort.id,
          expectedCohortVersion: cA3Fresh.version,
          expectedExcuseVersion: ex4.version,
        },
        parseProgramDateTime("2027-01-17T19:00", TIME_ZONE),
      );
      const cardAfterDrop = await db.disciplinaryCard.findUniqueOrThrow({
        where: { id: cardsAfter3[0]!.id },
      });
      expect(cardAfterDrop.reviewStatus).toBe("INVALID");
      expect(cardAfterDrop.reviewedById).toBeNull();
    });
  });

  describe("D2-Bug 4: comment-only edit preserves shCount on 00:00–00:00 no-show session after slot duration change", () => {
    it("keeps shCount=1 on a 00:00–00:00 no-show session after pairing moves to a 75m slot and old slot is deleted", async () => {
      const w = await seedWorld();

      const noShow = await w.tutor.tutor.submitAttendance({
        pairingId: w.pairings.pMath.id, // 45m -> 1.0h
        date: new Date("2026-11-03T00:00:00.000Z"),
        tutorStatus: "PRESENT",
        tutees: [{ tuteeId: "tutee-d2-a", status: "UNEXCUSED_ABSENT" }],
        comments: "Initial no-show on 45m slot.",
      });
      expect(noShow.shCount).toBe(1);

      // Admin extends pairing to a 75m slot (1.5h) and deletes the retired 45m slot
      // so Session.timeSlotId becomes null (onDelete: SetNull).
      const slot75 = await w.admin.admin.createTimeSlot({
        label: "Mon 15:30-16:45",
        dayOfWeek: 1,
        startMin: 930,
        endMin: 1005,
      });
      const slotTue75 = await w.admin.admin.createTimeSlot({
        label: "Tue 15:30-16:45",
        dayOfWeek: 2,
        startMin: 930,
        endMin: 1005,
      });
      await w.admin.admin.updatePairing({
        id: w.pairings.pMath.id,
        tutorId: "tutor-d2-1",
        subject: "Mathematics",
        tuteeIds: ["tutee-d2-a"],
        timeSlotId: slot75.id,
        roomId: w.rooms.room1.id,
      });
      await w.admin.admin.updatePairing({
        id: w.pairings.pChem.id,
        tutorId: "tutor-d2-1",
        subject: "Chemistry",
        tuteeIds: ["tutee-d2-d", "tutee-d2-e"],
        timeSlotId: slotTue75.id,
        roomId: w.rooms.room2.id,
      });
      await w.admin.admin.deleteTimeSlot({
        id: w.slot45.id,
      });

      const beforeEdit = await db.session.findUniqueOrThrow({
        where: { id: noShow.id },
      });
      expect(beforeEdit.timeSlotId).toBeNull();
      expect(beforeEdit.shCount).toBe(1);

      // Admin makes a comment-only edit via corrections.correctAttendance.
      await w.admin.corrections.correctAttendance({
        id: noShow.id,
        expectedUpdatedAt: beforeEdit.updatedAt,
        reason: "Fix typo in comment only",
        date: beforeEdit.date,
        startMin: beforeEdit.startMin,
        endMin: beforeEdit.endMin,
        tutorStatus: beforeEdit.tutorStatus,
        tutorAbsentReason: beforeEdit.tutorAbsentReason,
        comments: "Initial no-show on 45m slot (typo fixed).",
        online: beforeEdit.online,
        actualRoomId: beforeEdit.actualRoomId,
        ratingPreparedness: beforeEdit.ratingPreparedness,
        ratingParticipation: beforeEdit.ratingParticipation,
        ratingUnderstanding: beforeEdit.ratingUnderstanding,
        ratingBehavior: beforeEdit.ratingBehavior,
        ratingProgress: beforeEdit.ratingProgress,
        tutees: [
          {
            tuteeId: "tutee-d2-a",
            status: "UNEXCUSED_ABSENT",
            absenceReason: null,
          },
        ],
      });

      const afterEdit = await db.session.findUniqueOrThrow({
        where: { id: noShow.id },
      });
      expect(afterEdit.shCount).toBe(1);
      expect(afterEdit.shFactor).toBe(1);
      expect(afterEdit.durationMin).toBe(0);
      expect(afterEdit.comments).toBe(
        "Initial no-show on 45m slot (typo fixed).",
      );
    });
  });
});
