import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Session } from "next-auth";

vi.mock("~/server/auth", () => ({ auth: async () => null }));

import { db } from "~/server/db";
import { createCaller } from "~/server/api/root";
import { currentPolicy } from "~/server/policy-acceptance";
import { setFeaturesCacheEnabledForTest } from "~/server/program/features";
import {
  excuseTuteeSession as excuseTuteeSessionRaw,
  maybeAwardExcuseRedCard,
} from "~/server/session-planning/tutee-excuse";
import type { DomainDb } from "~/server/transactions";

async function excuseTuteeSession(
  client: DomainDb,
  actor: { id: string; tutorId?: string | null },
  input: {
    cohortId: string;
    reason: string;
    expectedCohortVersion?: number;
    expectedExcuseVersion?: number | null;
  },
  at?: Date,
) {
  const cohort = await db.sessionPlanCohort.findUnique({
    where: { id: input.cohortId },
    select: { version: true },
  });
  const user = await db.user.findUnique({
    where: { id: actor.id },
    select: { studentId: true },
  });
  const existing = user?.studentId
    ? await db.sessionTuteeExcuse.findUnique({
        where: {
          cohortId_tuteeId: {
            cohortId: input.cohortId,
            tuteeId: user.studentId,
          },
        },
        select: { status: true, version: true },
      })
    : null;
  return excuseTuteeSessionRaw(
    client,
    actor,
    {
      cohortId: input.cohortId,
      reason: input.reason,
      expectedCohortVersion: input.expectedCohortVersion ?? cohort?.version ?? 1,
      expectedExcuseVersion:
        input.expectedExcuseVersion !== undefined
          ? input.expectedExcuseVersion
          : existing && existing.status !== "CANCELLED"
            ? existing.version
            : null,
    },
    at,
  );
}
import { applyUndo } from "~/server/audit/log";
import { reconcileApplication } from "~/server/tutors/application-status";
import { assertIsolatedTestDatabase } from "~/test/database-guard";
import { resetTestDatabase } from "~/test/db-reset";

assertIsolatedTestDatabase(process.env.DATABASE_URL);

const PAST_DATE_KEY = "2025-10-13";
const PAST_DATE = new Date(`${PAST_DATE_KEY}T00:00:00.000Z`);
const PAST_STARTS_AT = new Date(`${PAST_DATE_KEY}T01:00:00.000Z`); // 09:00 Asia/Shanghai
const PAST_ENDS_AT = new Date(`${PAST_DATE_KEY}T01:45:00.000Z`);

const FUTURE_DATES = [
  "2099-06-15",
  "2099-06-22",
  "2099-06-29",
  "2099-07-06",
] as const;

function makeSession(opts: {
  id: string;
  name: string;
  role: Session["role"];
  tutorId?: string | null;
}): Session {
  return {
    user: {
      id: opts.id,
      name: opts.name,
      email: `${opts.id}@example.test`,
    },
    role: opts.role,
    tutorId: opts.tutorId ?? null,
    expires: "2099-01-01T00:00:00.000Z",
  };
}

function callerFor(session: Session) {
  return createCaller({
    db,
    headers: new Headers(),
    session,
  });
}

async function publishAndAcceptPolicy(
  userId: string,
  slug: "tutor-policy" | "tutee-policy",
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

async function seedProgramAndActors() {
  await db.programSettings.create({
    data: { id: "program", timeZone: "Asia/Shanghai" },
  });
  await db.programFeature.createMany({
    data: [
      { key: "DISCIPLINE", enabled: true },
      { key: "SERVICE_HOURS", enabled: true },
    ],
  });
  const term = await db.term.create({
    data: {
      id: "term-r5",
      name: "2026-27 Q1",
      schoolYear: "26-27",
      quarter: "Q1",
      active: true,
    },
  });
  const room = await db.room.create({
    data: { id: "room-r5", name: "Room 501" },
  });
  const slot = await db.timeSlot.create({
    data: {
      id: "slot-r5",
      label: "Mon P5",
      dayOfWeek: 1,
      startMin: 540,
      endMin: 585,
      active: true,
    },
  });
  await db.tutor.createMany({
    data: [
      { id: "tutor-a", englishName: "Tutor Alpha", status: "ACTIVE" },
      { id: "tutor-b", englishName: "Tutor Beta", status: "ACTIVE" },
    ],
  });
  await db.tutee.createMany({
    data: [
      {
        id: "tutee-1",
        englishName: "Learner One",
        status: "ACTIVE",
        intakeTermId: term.id,
      },
      {
        id: "tutee-2",
        englishName: "Learner Two",
        status: "ACTIVE",
        intakeTermId: term.id,
      },
    ],
  });
  await db.user.createMany({
    data: [
      {
        id: "user-admin",
        email: "admin-r5@example.test",
        name: "Admin User",
        role: "ADMIN",
        emailVerifiedAt: PAST_STARTS_AT,
      },
      {
        id: "user-tutor-a",
        email: "tutor-a-r5@example.test",
        name: "Tutor Alpha",
        role: "TUTOR",
        tutorId: "tutor-a",
        emailVerifiedAt: PAST_STARTS_AT,
      },
      {
        id: "user-tutor-b",
        email: "tutor-b-r5@example.test",
        name: "Tutor Beta",
        role: "TUTOR",
        tutorId: "tutor-b",
        emailVerifiedAt: PAST_STARTS_AT,
      },
      {
        id: "user-student-1",
        email: "student-1-r5@example.test",
        name: "Learner One",
        role: "STUDENT",
        studentId: "tutee-1",
        tuteeMember: true,
        emailVerifiedAt: PAST_STARTS_AT,
      },
      {
        id: "user-student-2",
        email: "student-2-r5@example.test",
        name: "Learner Two",
        role: "STUDENT",
        studentId: "tutee-2",
        tuteeMember: true,
        emailVerifiedAt: PAST_STARTS_AT,
      },
    ],
  });
  await db.studentProfileOwnership.createMany({
    data: [
      { tuteeId: "tutee-1", userId: "user-student-1" },
      { tuteeId: "tutee-2", userId: "user-student-2" },
    ],
  });
  await publishAndAcceptPolicy("user-tutor-a", "tutor-policy");
  await publishAndAcceptPolicy("user-tutor-b", "tutor-policy");
  await publishAndAcceptPolicy("user-student-1", "tutee-policy");
  await publishAndAcceptPolicy("user-student-2", "tutee-policy");
  return { term, room, slot };
}

async function createPlannedCohort(params: {
  key: string;
  termId: string;
  tutorId: string;
  pairingId: string;
  subject: string;
  tuteeIds: string[];
  dateKey: string;
  startMin?: number;
  endMin?: number;
  startsAt?: Date;
  endsAt?: Date;
  roomId?: string;
}) {
  const startMin = params.startMin ?? 540;
  const endMin = params.endMin ?? 585;
  const startsAt = params.startsAt ?? new Date(`${params.dateKey}T01:00:00.000Z`);
  const endsAt = params.endsAt ?? new Date(`${params.dateKey}T01:45:00.000Z`);
  const plan = await db.sessionPlan.create({
    data: {
      generationKey: `gen-${params.key}`,
      tutorId: params.tutorId,
      termId: params.termId,
      originalDate: params.dateKey,
      timeZone: "Asia/Shanghai",
      kind: "REGULAR",
      sourceFingerprint: `fp-${params.key}`,
      sourceScheduleFingerprint: `sfp-${params.key}`,
      assignments: {
        create: [
          {
            pairingId: params.pairingId,
            subject: params.subject,
            tuteeIds: [...params.tuteeIds].sort(),
            primary: true,
          },
        ],
      },
    },
  });
  const cohort = await db.sessionPlanCohort.create({
    data: {
      planId: plan.id,
      date: params.dateKey,
      startMin,
      endMin,
      startsAt,
      endsAt,
      roomId: params.roomId ?? null,
      status: "SCHEDULED",
    },
  });
  for (const tuteeId of params.tuteeIds) {
    await db.sessionPlanParticipant.create({
      data: {
        planId: plan.id,
        cohortId: cohort.id,
        tuteeId,
        status: "SCHEDULED",
      },
    });
  }
  return { plan, cohort };
}

async function seedPastExcusedSession(params: {
  id: string;
  pairingId: string;
  tutorId: string;
  tuteeIds: string[];
  dateKey: string;
}) {
  return db.session.create({
    data: {
      id: params.id,
      pairingId: params.pairingId,
      tutorId: params.tutorId,
      date: new Date(`${params.dateKey}T00:00:00.000Z`),
      tutorStatus: "PRESENT",
      startMin: 0,
      endMin: 0,
      month: params.dateKey.slice(0, 7),
      schoolYear: "26-27",
      quarter: "Q1",
      durationMin: 0,
      shFactor: 0,
      shCount: 0,
      online: false,
      tutees: {
        create: params.tuteeIds.map((tuteeId) => ({
          tuteeId,
          status: "EXCUSED_ABSENT",
          absenceReason: "Prior excused absence",
        })),
      },
    },
  });
}

describe("R5 regression tests: #1384 detachment invalidation, #1386 overlap symmetry, #1387 post-removal excuse revocation", () => {
  beforeEach(async () => {
    setFeaturesCacheEnabledForTest(false);
    await resetTestDatabase(db);
  });

  afterEach(() => {
    setFeaturesCacheEnabledForTest(true);
  });

  afterAll(async () => {
    await db.$disconnect();
  });

  describe("#1384 active-term pairing detachment invalidates future plans, reconciles excuse red cards, and filters student.me", () => {
    it("tutor requeue cancels future cohorts/excuses, revokes auto excuse RED card, and tutee reassignment starts clean", async () => {
      const { term, room, slot } = await seedProgramAndActors();
      const pairingA = await db.pairing.create({
        data: {
          id: "pairing-a",
          tutorId: "tutor-a",
          termId: term.id,
          subject: "Calculus",
          dayOfWeek: 1,
          startMin: 540,
          endMin: 585,
          timeSlotId: slot.id,
          roomId: room.id,
          scheduleConfirmed: true,
          tutees: { create: [{ tuteeId: "tutee-1" }] },
        },
      });

      const cohortIds: string[] = [];
      for (let i = 0; i < 3; i++) {
        const { cohort } = await createPlannedCohort({
          key: `requeue-${i}`,
          termId: term.id,
          tutorId: "tutor-a",
          pairingId: pairingA.id,
          subject: "Calculus",
          tuteeIds: ["tutee-1"],
          dateKey: FUTURE_DATES[i]!,
          roomId: room.id,
        });
        cohortIds.push(cohort.id);
        await excuseTuteeSession(db, { id: "user-student-1" }, {
          cohortId: cohort.id,
          reason: `Family conflict #${i + 1}`,
        });
      }

      // 3rd advance excuse auto-issued 1 VALID RED card.
      const cardsBefore = await db.disciplinaryCard.findMany({
        where: { tuteeId: "tutee-1", source: "AUTO", color: "RED" },
      });
      expect(cardsBefore).toHaveLength(1);
      expect(cardsBefore[0]!.reviewStatus).toBe("VALID");

      // Opt out tutor A and requeue their active-term tutees.
      await db.tutor.update({
        where: { id: "tutor-a" },
        data: { status: "OPTED_OUT" },
      });
      const adminCaller = callerFor(
        makeSession({ id: "user-admin", name: "Admin User", role: "ADMIN" }),
      );
      const requeued = await adminCaller.admin.requeueTutorTutees({
        tutorId: "tutor-a",
      });
      expect(requeued).toEqual({ ok: true, requeued: 1 });

      // All 3 future cohorts, participants, and excuses are CANCELLED; auto RED card is INVALID.
      const cohortsAfter = await db.sessionPlanCohort.findMany({
        where: { id: { in: cohortIds } },
        select: { status: true },
      });
      expect(cohortsAfter.every((c) => c.status === "CANCELLED")).toBe(true);

      const excusesAfter = await db.sessionTuteeExcuse.findMany({
        where: { cohortId: { in: cohortIds } },
        select: { status: true },
      });
      expect(excusesAfter.every((e) => e.status === "CANCELLED")).toBe(true);

      const cardsAfter = await db.disciplinaryCard.findMany({
        where: { tuteeId: "tutee-1", source: "AUTO", color: "RED" },
      });
      expect(cardsAfter).toHaveLength(1);
      expect(cardsAfter[0]!.reviewStatus).toBe("INVALID");
      expect(cardsAfter[0]!.reviewedById).toBeNull();

      // student.me selfExcuses excludes cancelled/detached cohorts.
      const studentCaller = callerFor(
        makeSession({ id: "user-student-1", name: "Learner One", role: "STUDENT" }),
      );
      const meAfterRequeue = await studentCaller.student.me();
      expect(meAfterRequeue.selfExcuses).toEqual([]);

      // Reassign tutee to Tutor B on a new pairing and submit 1 new excuse -> no spurious RED card.
      await db.tutee.update({
        where: { id: "tutee-1" },
        data: { status: "ACTIVE" },
      });
      const pairingB = await db.pairing.create({
        data: {
          id: "pairing-b",
          tutorId: "tutor-b",
          termId: term.id,
          subject: "Calculus",
          dayOfWeek: 1,
          startMin: 540,
          endMin: 585,
          timeSlotId: slot.id,
          roomId: room.id,
          scheduleConfirmed: true,
          tutees: { create: [{ tuteeId: "tutee-1" }] },
        },
      });
      const { cohort: newCohort } = await createPlannedCohort({
        key: "reassigned-new",
        termId: term.id,
        tutorId: "tutor-b",
        pairingId: pairingB.id,
        subject: "Calculus",
        tuteeIds: ["tutee-1"],
        dateKey: FUTURE_DATES[3],
        roomId: room.id,
      });
      await excuseTuteeSession(db, { id: "user-student-1" }, {
        cohortId: newCohort.id,
        reason: "Doctor appointment",
      });

      const validRedsAfterReassign = await db.disciplinaryCard.count({
        where: { tuteeId: "tutee-1", color: "RED", reviewStatus: "VALID" },
      });
      expect(validRedsAfterReassign).toBe(0);

      const meAfterReassign = await studentCaller.student.me();
      expect(meAfterReassign.selfExcuses.map((e) => e.cohortId)).toEqual([
        newCohort.id,
      ]);
    });

    it("student.me selfExcuses excludes non-current source pairings even if a legacy cohort remained SCHEDULED", async () => {
      const { term, room, slot } = await seedProgramAndActors();
      const stalePairing = await db.pairing.create({
        data: {
          id: "pairing-stale",
          tutorId: "tutor-a",
          termId: term.id,
          subject: "Physics",
          dayOfWeek: 1,
          startMin: 540,
          endMin: 585,
          timeSlotId: slot.id,
          roomId: room.id,
          scheduleConfirmed: true,
          tutees: { create: [{ tuteeId: "tutee-1" }] },
        },
      });
      const livePairing = await db.pairing.create({
        data: {
          id: "pairing-live",
          tutorId: "tutor-b",
          termId: term.id,
          subject: "Chemistry",
          dayOfWeek: 1,
          startMin: 600,
          endMin: 645,
          scheduleConfirmed: true,
          tutees: { create: [{ tuteeId: "tutee-1" }] },
        },
      });
      const { cohort: staleCohort } = await createPlannedCohort({
        key: "stale-legacy",
        termId: term.id,
        tutorId: "tutor-a",
        pairingId: stalePairing.id,
        subject: "Physics",
        tuteeIds: ["tutee-1"],
        dateKey: FUTURE_DATES[0],
        roomId: room.id,
      });
      const { cohort: liveCohort } = await createPlannedCohort({
        key: "live-current",
        termId: term.id,
        tutorId: "tutor-b",
        pairingId: livePairing.id,
        subject: "Chemistry",
        tuteeIds: ["tutee-1"],
        dateKey: FUTURE_DATES[1],
        startMin: 600,
        endMin: 645,
      });
      await db.sessionTuteeExcuse.createMany({
        data: [
          {
            cohortId: staleCohort.id,
            tuteeId: "tutee-1",
            submittedById: "user-student-1",
            status: "EXCUSED",
            reason: "Stale pairing excuse",
          },
          {
            cohortId: liveCohort.id,
            tuteeId: "tutee-1",
            submittedById: "user-student-1",
            status: "EXCUSED",
            reason: "Live pairing excuse",
          },
        ],
      });
      // Detach stalePairing without cancelling staleCohort (simulating pre-fix row).
      await db.pairingTutee.deleteMany({
        where: { pairingId: stalePairing.id, tuteeId: "tutee-1" },
      });

      const studentCaller = callerFor(
        makeSession({ id: "user-student-1", name: "Learner One", role: "STUDENT" }),
      );
      const me = await studentCaller.student.me();
      expect(me.selfExcuses.map((e) => e.cohortId)).toEqual([liveCohort.id]);
    });

    it("student.me selfExcuses excludes cohorts suppressed by an unpersisted ScheduledProgramRefresh", async () => {
      const { term, room, slot } = await seedProgramAndActors();
      const pairing = await db.pairing.create({
        data: {
          id: "pairing-refresh",
          tutorId: "tutor-a",
          termId: term.id,
          subject: "Calculus",
          dayOfWeek: 1,
          startMin: 540,
          endMin: 585,
          timeSlotId: slot.id,
          roomId: room.id,
          scheduleConfirmed: true,
          tutees: { create: [{ tuteeId: "tutee-1" }] },
        },
      });
      const { cohort: beforeRefresh } = await createPlannedCohort({
        key: "before-refresh",
        termId: term.id,
        tutorId: "tutor-a",
        pairingId: pairing.id,
        subject: "Calculus",
        tuteeIds: ["tutee-1"],
        dateKey: FUTURE_DATES[0],
        roomId: room.id,
      });
      const { cohort: afterRefresh } = await createPlannedCohort({
        key: "after-refresh",
        termId: term.id,
        tutorId: "tutor-a",
        pairingId: pairing.id,
        subject: "Calculus",
        tuteeIds: ["tutee-1"],
        dateKey: FUTURE_DATES[1],
        roomId: room.id,
      });
      await db.sessionTuteeExcuse.createMany({
        data: [
          {
            cohortId: beforeRefresh.id,
            tuteeId: "tutee-1",
            submittedById: "user-student-1",
            status: "EXCUSED",
            reason: "Before scheduled refresh",
          },
          {
            cohortId: afterRefresh.id,
            tuteeId: "tutee-1",
            submittedById: "user-student-1",
            status: "EXCUSED",
            reason: "Suppressed by scheduled refresh",
          },
        ],
      });
      // Schedule a refresh between FUTURE_DATES[0] and FUTURE_DATES[1] without setting cohort.refreshSuppressed = true.
      await db.scheduledProgramRefresh.create({
        data: {
          sourceTermId: term.id,
          sourceSchoolYear: "26-27",
          sourceQuarter: "Q1",
          destinationSchoolYear: "26-27",
          destinationQuarter: "Q2",
          semesterMode: false,
          executeAt: new Date("2099-06-18T00:00:00.000Z"),
          timeZone: "Asia/Shanghai",
          state: "SCHEDULED",
          expectedPreparation: {},
          authorizedById: "user-admin",
          authorityRevision: 1,
        },
      });

      const studentCaller = callerFor(
        makeSession({ id: "user-student-1", name: "Learner One", role: "STUDENT" }),
      );
      const me = await studentCaller.student.me();
      expect(me.selfExcuses.map((e) => e.cohortId)).toEqual([beforeRefresh.id]);
    });

    it("setTuteeStatus, updateTutee, tutee.status undo, and reconcileApplication each invalidate future cohorts and excuse red cards", async () => {
      const { term, room, slot } = await seedProgramAndActors();
      const adminCaller = callerFor(
        makeSession({ id: "user-admin", name: "Admin User", role: "ADMIN" }),
      );

      async function seedSingleDetachmentCase(prefix: string) {
        const pairing = await db.pairing.create({
          data: {
            id: `pairing-${prefix}`,
            tutorId: "tutor-a",
            termId: term.id,
            subject: "Math",
            dayOfWeek: 1,
            startMin: 540,
            endMin: 585,
            timeSlotId: slot.id,
            roomId: room.id,
            scheduleConfirmed: true,
            tutees: { create: [{ tuteeId: "tutee-1" }] },
          },
        });
        await seedPastExcusedSession({
          id: `past-${prefix}-1`,
          pairingId: pairing.id,
          tutorId: "tutor-a",
          tuteeIds: ["tutee-1"],
          dateKey: "2025-10-06",
        });
        await seedPastExcusedSession({
          id: `past-${prefix}-2`,
          pairingId: pairing.id,
          tutorId: "tutor-a",
          tuteeIds: ["tutee-1"],
          dateKey: "2025-10-13",
        });
        const { cohort } = await createPlannedCohort({
          key: `detach-${prefix}`,
          termId: term.id,
          tutorId: "tutor-a",
          pairingId: pairing.id,
          subject: "Math",
          tuteeIds: ["tutee-1"],
          dateKey: FUTURE_DATES[0],
          roomId: room.id,
        });
        await excuseTuteeSession(db, { id: "user-student-1" }, {
          cohortId: cohort.id,
          reason: `Excuse for ${prefix}`,
        });
        const validCards = await db.disciplinaryCard.findMany({
          where: { tuteeId: "tutee-1", source: "AUTO", color: "RED", reviewStatus: "VALID" },
        });
        expect(validCards).toHaveLength(1);
        return { pairing, cohort, cardId: validCards[0]!.id };
      }

      // 1) admin.setTuteeStatus(..., INACTIVE)
      {
        const { cohort, cardId } = await seedSingleDetachmentCase("set-status");
        const tutee = await db.tutee.findUniqueOrThrow({ where: { id: "tutee-1" } });
        await adminCaller.admin.setTuteeStatus({
          id: "tutee-1",
          status: "INACTIVE",
          expectedUpdatedAt: tutee.updatedAt,
        });
        expect(
          (await db.sessionPlanCohort.findUniqueOrThrow({ where: { id: cohort.id } })).status,
        ).toBe("CANCELLED");
        expect(
          (await db.disciplinaryCard.findUniqueOrThrow({ where: { id: cardId } })).reviewStatus,
        ).toBe("INVALID");
      }

      // Reset tutee-1 & sessions for next subcase
      await db.sessionTutee.deleteMany({});
      await db.session.deleteMany({});
      await db.disciplinaryCard.deleteMany({});
      await db.tutee.update({ where: { id: "tutee-1" }, data: { status: "ACTIVE" } });

      // 2) admin.updateTutee(..., status: INACTIVE)
      {
        const { cohort, cardId } = await seedSingleDetachmentCase("update-tutee");
        const tutee = await db.tutee.findUniqueOrThrow({ where: { id: "tutee-1" } });
        await adminCaller.admin.updateTutee({
          id: "tutee-1",
          englishName: "Learner One",
          status: "INACTIVE",
          expectedUpdatedAt: tutee.updatedAt,
        });
        expect(
          (await db.sessionPlanCohort.findUniqueOrThrow({ where: { id: cohort.id } })).status,
        ).toBe("CANCELLED");
        expect(
          (await db.disciplinaryCard.findUniqueOrThrow({ where: { id: cardId } })).reviewStatus,
        ).toBe("INVALID");
      }

      // Reset for next subcase
      await db.sessionTutee.deleteMany({});
      await db.session.deleteMany({});
      await db.disciplinaryCard.deleteMany({});
      await db.tutee.update({ where: { id: "tutee-1" }, data: { status: "ACTIVE" } });

      // 3) audit/log.ts tutee.status undo -> INACTIVE
      {
        const { cohort, cardId } = await seedSingleDetachmentCase("audit-undo");
        const tutee = await db.tutee.findUniqueOrThrow({ where: { id: "tutee-1" } });
        await applyUndo(
          {
            kind: "tutee.status",
            payload: {
              id: "tutee-1",
              status: "INACTIVE",
              expectedUpdatedAt: tutee.updatedAt.toISOString(),
            },
          },
          db,
        );
        expect(
          (await db.sessionPlanCohort.findUniqueOrThrow({ where: { id: cohort.id } })).status,
        ).toBe("CANCELLED");
        expect(
          (await db.disciplinaryCard.findUniqueOrThrow({ where: { id: cardId } })).reviewStatus,
        ).toBe("INVALID");
      }

      // Reset for next subcase
      await db.sessionTutee.deleteMany({});
      await db.session.deleteMany({});
      await db.disciplinaryCard.deleteMany({});
      await db.tutee.update({ where: { id: "tutee-1" }, data: { status: "ACTIVE" } });

      // 4) reconcileApplication reverting INITIAL application -> archives tutor & invalidates plans
      {
        const { cohort, cardId } = await seedSingleDetachmentCase("app-revert");
        const app = await db.tutorApplication.create({
          data: {
            name: "Tutor Alpha",
            email: "tutor-a-r5@example.test",
            type: "INITIAL",
            status: "REJECTED",
            promotedTutorId: "tutor-a",
          },
        });
        await reconcileApplication(db, app.id);
        expect(
          (await db.tutor.findUniqueOrThrow({ where: { id: "tutor-a" } })).status,
        ).toBe("ARCHIVED");
        expect(
          (await db.sessionPlanCohort.findUniqueOrThrow({ where: { id: cohort.id } })).status,
        ).toBe("CANCELLED");
        expect(
          (await db.disciplinaryCard.findUniqueOrThrow({ where: { id: cardId } })).reviewStatus,
        ).toBe("INVALID");
      }
    });

    it("finalizeRemoval (PUNISHMENT) cancels future cohorts without self-invalidating the removal-triggering excuse RED card, while reconciling an innocent co-tutee", async () => {
      const { term, room, slot } = await seedProgramAndActors();
      const sharedPairing = await db.pairing.create({
        data: {
          id: "pairing-shared",
          tutorId: "tutor-a",
          termId: term.id,
          subject: "Physics",
          dayOfWeek: 1,
          startMin: 540,
          endMin: 585,
          timeSlotId: slot.id,
          roomId: room.id,
          scheduleConfirmed: true,
          tutees: {
            create: [{ tuteeId: "tutee-1" }, { tuteeId: "tutee-2" }],
          },
        },
      });

      // Tutee 1 already has 1 VALID RED card; both tutees have 2 past recorded excused absences.
      await db.disciplinaryCard.create({
        data: {
          tuteeId: "tutee-1",
          color: "RED",
          source: "TUTOR",
          reviewStatus: "VALID",
          reason: "Existing red card #1",
        },
      });
      await seedPastExcusedSession({
        id: "shared-past-1",
        pairingId: sharedPairing.id,
        tutorId: "tutor-a",
        tuteeIds: ["tutee-1", "tutee-2"],
        dateKey: "2025-10-06",
      });
      await seedPastExcusedSession({
        id: "shared-past-2",
        pairingId: sharedPairing.id,
        tutorId: "tutor-a",
        tuteeIds: ["tutee-1", "tutee-2"],
        dateKey: "2025-10-13",
      });

      const { cohort } = await createPlannedCohort({
        key: "shared-future",
        termId: term.id,
        tutorId: "tutor-a",
        pairingId: sharedPairing.id,
        subject: "Physics",
        tuteeIds: ["tutee-1", "tutee-2"],
        dateKey: FUTURE_DATES[0],
        roomId: room.id,
      });

      // Co-tutee 2 excuses first -> receives 1 VALID auto RED card (not removed).
      await excuseTuteeSession(db, { id: "user-student-2" }, {
        cohortId: cohort.id,
        reason: "Co-tutee conflict",
      });
      const coTuteeCardBefore = await db.disciplinaryCard.findFirstOrThrow({
        where: { tuteeId: "tutee-2", source: "AUTO", color: "RED" },
      });
      expect(coTuteeCardBefore.reviewStatus).toBe("VALID");

      // Tutee 1 now submits their 3rd excuse -> auto RED card #2 -> triggers PUNISHMENT removal!
      await excuseTuteeSession(db, { id: "user-student-1" }, {
        cohortId: cohort.id,
        reason: "3rd excuse triggering removal",
      });

      // Future cohort is cancelled, Tutee 1 is INACTIVE, AND Tutee 1's removal-triggering RED card stays VALID!
      expect(
        (await db.sessionPlanCohort.findUniqueOrThrow({ where: { id: cohort.id } })).status,
      ).toBe("CANCELLED");
      expect(
        (await db.tutee.findUniqueOrThrow({ where: { id: "tutee-1" } })).status,
      ).toBe("INACTIVE");
      const tutee1ValidReds = await db.disciplinaryCard.findMany({
        where: { tuteeId: "tutee-1", color: "RED", reviewStatus: "VALID" },
      });
      expect(tutee1ValidReds).toHaveLength(2);
      expect(tutee1ValidReds.some((card) => card.excuseId !== null)).toBe(true);

      // Innocent co-tutee 2's excuse on the cancelled cohort WAS cancelled and their auto RED card invalidated.
      const coTuteeCardAfter = await db.disciplinaryCard.findUniqueOrThrow({
        where: { id: coTuteeCardBefore.id },
      });
      expect(coTuteeCardAfter.reviewStatus).toBe("INVALID");
    });
  });

  describe("#1386 bidirectional 00:00-00:00 overlap symmetry in tutor.checkAttendanceWarnings and tutor.submitAttendance", () => {
    it("flags overlapping_attendance when a held session is submitted after a same-day 00:00-00:00 record on the same pairing, without colliding across distinct pairings or distinct dated cohorts", async () => {
      const { term, room, slot } = await seedProgramAndActors();
      const pairing1 = await db.pairing.create({
        data: {
          id: "pairing-ov-1",
          tutorId: "tutor-a",
          termId: term.id,
          subject: "Calculus",
          dayOfWeek: 1,
          startMin: 540,
          endMin: 585,
          timeSlotId: slot.id,
          roomId: room.id,
          scheduleConfirmed: true,
          tutees: { create: [{ tuteeId: "tutee-1" }] },
        },
      });
      const pairing2 = await db.pairing.create({
        data: {
          id: "pairing-ov-2",
          tutorId: "tutor-a",
          termId: term.id,
          subject: "Chemistry",
          dayOfWeek: 1,
          startMin: 600,
          endMin: 645,
          roomId: room.id,
          scheduleConfirmed: true,
          tutees: { create: [{ tuteeId: "tutee-2" }] },
        },
      });

      const tutorCaller = callerFor(
        makeSession({
          id: "user-tutor-a",
          name: "Tutor Alpha",
          role: "TUTOR",
          tutorId: "tutor-a",
        }),
      );

      // 1) Submit 00:00-00:00 UNEXCUSED_ABSENT first on pairing1 for PAST_DATE.
      await tutorCaller.tutor.submitAttendance({
        pairingId: pairing1.id,
        date: PAST_DATE,
        tutorStatus: "PRESENT",
        tutees: [{ tuteeId: "tutee-1", status: "UNEXCUSED_ABSENT" }],
        comments: "No-show",
      });

      // 2) Held session on SAME pairing1/day must trigger overlapping_attendance in both checkAttendanceWarnings and submitAttendance.
      const samePairingWarnings =
        await tutorCaller.tutor.checkAttendanceWarnings({
          pairingId: pairing1.id,
          date: PAST_DATE,
          tutorStatus: "PRESENT",
          tuteeStatuses: ["PRESENT"],
          startMin: 900,
          endMin: 960,
          tuteeIds: ["tutee-1"],
          online: true,
        });
      expect(samePairingWarnings.warnings.map((w) => w.code)).toContain(
        "overlapping_attendance",
      );

      const heldSamePairing = await tutorCaller.tutor.submitAttendance({
        pairingId: pairing1.id,
        date: PAST_DATE,
        tutorStatus: "PRESENT",
        startMin: 900,
        endMin: 960,
        online: true,
        ratingPreparedness: 4,
        ratingParticipation: 4,
        ratingUnderstanding: 4,
        ratingBehavior: 4,
        ratingProgress: 4,
        tutees: [{ tuteeId: "tutee-1", status: "PRESENT" }],
        comments: "Duplicate held attempt",
      });
      expect(heldSamePairing.shCount).toBe(0);
      const overlapFlag = await db.sessionFlag.findFirst({
        where: { sessionId: heldSamePairing.id },
      });
      expect(overlapFlag).not.toBeNull();
      expect(overlapFlag!.decisionNote).toContain("overlaps");

      // 3) Held session on DISTINCT pairing2 on the SAME day must NOT collide with pairing1's 00:00-00:00 record
      //    (pick a non-overlapping time window 600-645 vs pairing1's 900-960).
      const distinctPairingWarnings =
        await tutorCaller.tutor.checkAttendanceWarnings({
          pairingId: pairing2.id,
          date: PAST_DATE,
          tutorStatus: "PRESENT",
          tuteeStatuses: ["PRESENT"],
          startMin: 600,
          endMin: 645,
          tuteeIds: ["tutee-2"],
          online: true,
        });
      expect(distinctPairingWarnings.warnings.map((w) => w.code)).not.toContain(
        "overlapping_attendance",
      );

      // 4) Distinct dated cohorts on the SAME pairing/day do not collide with 00:00-00:00,
      //    whereas the same cohort or an unlinked submission DOES collide.
      const cohortDateKey = "2025-10-20";
      const cohortDate = new Date(`${cohortDateKey}T00:00:00.000Z`);
      const { cohort: cohort1 } = await createPlannedCohort({
        key: "ov-cohort-1",
        termId: term.id,
        tutorId: "tutor-a",
        pairingId: pairing2.id,
        subject: "Chemistry",
        tuteeIds: ["tutee-2"],
        dateKey: cohortDateKey,
        startMin: 600,
        endMin: 645,
        startsAt: new Date(`${cohortDateKey}T02:00:00.000Z`),
        endsAt: new Date(`${cohortDateKey}T02:45:00.000Z`),
        roomId: room.id,
      });
      const { cohort: cohort2 } = await createPlannedCohort({
        key: "ov-cohort-2",
        termId: term.id,
        tutorId: "tutor-a",
        pairingId: pairing2.id,
        subject: "Chemistry",
        tuteeIds: ["tutee-2"],
        dateKey: cohortDateKey,
        startMin: 900,
        endMin: 945,
        startsAt: new Date(`${cohortDateKey}T07:00:00.000Z`),
        endsAt: new Date(`${cohortDateKey}T07:45:00.000Z`),
        roomId: room.id,
      });
      await tutorCaller.tutor.submitAttendance({
        cohortId: cohort1.id,
        expectedCohortVersion: cohort1.version,
        pairingId: pairing2.id,
        date: cohortDate,
        tutorStatus: "PRESENT",
        tutees: [{ tuteeId: "tutee-2", status: "UNEXCUSED_ABSENT" }],
        comments: "Cohort 1 no-show",
      });

      const distinctCohortWarnings =
        await tutorCaller.tutor.checkAttendanceWarnings({
          cohortId: cohort2.id,
          pairingId: pairing2.id,
          date: cohortDate,
          tutorStatus: "PRESENT",
          tuteeStatuses: ["PRESENT"],
          startMin: 900,
          endMin: 945,
          tuteeIds: ["tutee-2"],
          online: true,
        });
      expect(distinctCohortWarnings.warnings.map((w) => w.code)).not.toContain(
        "overlapping_attendance",
      );

      const unlinkedSameDayWarnings =
        await tutorCaller.tutor.checkAttendanceWarnings({
          pairingId: pairing2.id,
          date: cohortDate,
          tutorStatus: "PRESENT",
          tuteeStatuses: ["PRESENT"],
          startMin: 900,
          endMin: 945,
          tuteeIds: ["tutee-2"],
          online: true,
        });
      expect(unlinkedSameDayWarnings.warnings.map((w) => w.code)).toContain(
        "overlapping_attendance",
      );
    });
  });

  describe("#1387 tutor TUTOR_ABSENT and PRESENT overrides after excuse-triggered punishment removal notify staff and tutee without bypassing Admin/Head reinstatement", () => {
    async function seedExcusedPunishmentRemovalOnStartedCohort(tag: string) {
      const { term, room, slot } = await seedProgramAndActors();
      const pairing = await db.pairing.create({
        data: {
          id: `pairing-${tag}`,
          tutorId: "tutor-a",
          termId: term.id,
          subject: "Biology",
          dayOfWeek: 1,
          startMin: 540,
          endMin: 585,
          timeSlotId: slot.id,
          roomId: room.id,
          scheduleConfirmed: true,
          tutees: { create: [{ tuteeId: "tutee-1" }] },
        },
      });
      // 1 prior VALID RED card + 2 prior recorded excused absences.
      await db.disciplinaryCard.create({
        data: {
          tuteeId: "tutee-1",
          color: "RED",
          source: "TUTOR",
          reviewStatus: "VALID",
          reason: "Prior disciplinary card",
        },
      });
      await seedPastExcusedSession({
        id: `past-${tag}-1`,
        pairingId: pairing.id,
        tutorId: "tutor-a",
        tuteeIds: ["tutee-1"],
        dateKey: "2025-10-06",
      });
      await seedPastExcusedSession({
        id: `past-${tag}-2`,
        pairingId: pairing.id,
        tutorId: "tutor-a",
        tuteeIds: ["tutee-1"],
        dateKey: "2025-10-12",
      });
      // Cohort already started (startsAt <= now) so finalizeRemoval leaves it open for attendance submission.
      const { cohort } = await createPlannedCohort({
        key: `started-${tag}`,
        termId: term.id,
        tutorId: "tutor-a",
        pairingId: pairing.id,
        subject: "Biology",
        tuteeIds: ["tutee-1"],
        dateKey: PAST_DATE_KEY,
        startMin: 540,
        endMin: 585,
        startsAt: PAST_STARTS_AT,
        endsAt: PAST_ENDS_AT,
        roomId: room.id,
      });
      const excuse = await db.sessionTuteeExcuse.create({
        data: {
          cohortId: cohort.id,
          tuteeId: "tutee-1",
          submittedById: "user-student-1",
          status: "APPROVED",
          isLate: true,
          reason: "Approved late excuse #3",
          reviewedAt: PAST_STARTS_AT,
          reviewedById: "user-tutor-a",
        },
      });

      const outcome = await db.$transaction((tx) =>
        maybeAwardExcuseRedCard(tx, {
          excuseId: excuse.id,
          cohortId: cohort.id,
          tuteeId: "tutee-1",
          subjectLabel: "Biology",
          now: new Date(),
        }),
      );
      expect(outcome.redCardAwarded).toBe(true);
      expect(outcome.removedByDiscipline).toBe(true);
      expect(
        (await db.tutee.findUniqueOrThrow({ where: { id: "tutee-1" } })).status,
      ).toBe("INACTIVE");

      // Clear prior removal/card notifications so we assert the exact post-override notices.
      await db.notification.deleteMany({});
      return { pairing, cohort, excuse };
    }

    it("notifies management (/admin/tutee-requests) and tutee (/student?view=support) when tutor submits TUTOR_ABSENT after excuse-triggered removal", async () => {
      const { pairing, cohort, excuse } =
        await seedExcusedPunishmentRemovalOnStartedCohort("tutor-absent");

      const tutorCaller = callerFor(
        makeSession({
          id: "user-tutor-a",
          name: "Tutor Alpha",
          role: "TUTOR",
          tutorId: "tutor-a",
        }),
      );
      await tutorCaller.tutor.submitAttendance({
        cohortId: cohort.id,
        expectedCohortVersion: cohort.version,
        pairingId: pairing.id,
        date: PAST_DATE,
        tutorStatus: "TUTOR_ABSENT",
        tutorAbsentReason: "Tutor ill",
        tutees: [{ tuteeId: "tutee-1", status: "EXCUSED_ABSENT" }],
        comments: "Tutor absent",
      });

      // Auto excuse RED card #2 is invalidated, while tutee remains INACTIVE pending Admin/Head review.
      const excuseCard = await db.disciplinaryCard.findFirstOrThrow({
        where: { excuseId: excuse.id },
      });
      expect(excuseCard.reviewStatus).toBe("INVALID");
      expect(excuseCard.reviewedById).toBeNull();
      expect(
        (await db.tutee.findUniqueOrThrow({ where: { id: "tutee-1" } })).status,
      ).toBe("INACTIVE");

      const adminNotice = await db.notification.findFirst({
        where: {
          userId: "user-admin",
          event: "tutee_removed",
          link: "/admin/tutee-requests",
        },
      });
      expect(adminNotice).not.toBeNull();
      expect(adminNotice!.body).toContain("1/2");

      const studentNotice = await db.notification.findFirst({
        where: {
          userId: "user-student-1",
          event: "tutee_excuse_red_card",
          link: "/student?view=support",
        },
      });
      expect(studentNotice).not.toBeNull();

      const reviewAudit = await db.auditLog.findFirst({
        where: {
          operation: "system.flagRemovalReinstatementReview",
          entity: "TuteeRemovalRequest",
        },
      });
      expect(reviewAudit).not.toBeNull();
    });

    it("notifies management (/admin/tutee-requests) and tutee (/student?view=support) when tutor overrides tutee to PRESENT after excuse-triggered removal", async () => {
      const { pairing, cohort, excuse } =
        await seedExcusedPunishmentRemovalOnStartedCohort("present-override");

      const tutorCaller = callerFor(
        makeSession({
          id: "user-tutor-a",
          name: "Tutor Alpha",
          role: "TUTOR",
          tutorId: "tutor-a",
        }),
      );
      await tutorCaller.tutor.submitAttendance({
        cohortId: cohort.id,
        expectedCohortVersion: cohort.version,
        pairingId: pairing.id,
        date: PAST_DATE,
        tutorStatus: "PRESENT",
        startMin: 540,
        endMin: 585,
        online: true,
        ratingPreparedness: 4,
        ratingParticipation: 4,
        ratingUnderstanding: 4,
        ratingBehavior: 4,
        ratingProgress: 4,
        tutees: [{ tuteeId: "tutee-1", status: "PRESENT" }],
        comments: "Tutee ended up attending",
      });

      const excuseCard = await db.disciplinaryCard.findFirstOrThrow({
        where: { excuseId: excuse.id },
      });
      expect(excuseCard.reviewStatus).toBe("INVALID");
      expect(excuseCard.reviewedById).toBeNull();
      expect(
        (await db.tutee.findUniqueOrThrow({ where: { id: "tutee-1" } })).status,
      ).toBe("INACTIVE");

      const adminNotice = await db.notification.findFirst({
        where: {
          userId: "user-admin",
          event: "tutee_removed",
          link: "/admin/tutee-requests",
        },
      });
      expect(adminNotice).not.toBeNull();
      expect(adminNotice!.body).toContain("1/2");

      const studentNotice = await db.notification.findFirst({
        where: {
          userId: "user-student-1",
          event: "tutee_excuse_red_card",
          link: "/student?view=support",
        },
      });
      expect(studentNotice).not.toBeNull();

      const reviewAudit = await db.auditLog.findFirst({
        where: {
          operation: "system.flagRemovalReinstatementReview",
          entity: "TuteeRemovalRequest",
        },
      });
      expect(reviewAudit).not.toBeNull();
    });

    it("deduplicates reinstatement review notices when consolidated source tutees both have excuses on the same TUTOR_ABSENT cohort", async () => {
      const { term, room, slot } = await seedProgramAndActors();
      const pairing = await db.pairing.create({
        data: {
          id: "pairing-tutor-absent-dedupe",
          tutorId: "tutor-a",
          termId: term.id,
          subject: "Biology",
          dayOfWeek: 1,
          startMin: 540,
          endMin: 585,
          timeSlotId: slot.id,
          roomId: room.id,
          scheduleConfirmed: true,
          tutees: { create: [{ tuteeId: "tutee-1" }] },
        },
      });

      // Consolidate tutee-2 into canonical tutee-1 BEFORE punishment removal so
      // hasUnchangedRemovalOrigin remains intact for reinstatement-review gating.
      await db.participantConsolidation.create({
        data: {
          kind: "TUTEE",
          sourceId: "tutee-2",
          targetId: "tutee-1",
          active: true,
          receiptId: "rcpt-dedupe-1387",
          effectiveAt: PAST_STARTS_AT,
        },
      });

      // Seed 5 past excused sessions (threshold=3 => maxAllowed=1, uncrossedMilestone true for 5<6).
      for (const [i, dateKey] of [
        "2025-09-08",
        "2025-09-15",
        "2025-09-22",
        "2025-09-29",
        "2025-10-06",
      ].entries()) {
        await seedPastExcusedSession({
          id: `past-dedupe-${i + 1}`,
          pairingId: pairing.id,
          tutorId: "tutor-a",
          tuteeIds: ["tutee-1"],
          dateKey,
        });
      }

      const { cohort } = await createPlannedCohort({
        key: "started-tutor-absent-dedupe",
        termId: term.id,
        tutorId: "tutor-a",
        pairingId: pairing.id,
        subject: "Biology",
        tuteeIds: ["tutee-1"],
        dateKey: PAST_DATE_KEY,
        startMin: 540,
        endMin: 585,
        startsAt: PAST_STARTS_AT,
        endsAt: PAST_ENDS_AT,
        roomId: room.id,
      });

      // Two effective excuses on the same cohort for consolidated aliases tutee-2 and tutee-1.
      const secondExcuse = await db.sessionTuteeExcuse.create({
        data: {
          cohortId: cohort.id,
          tuteeId: "tutee-2",
          submittedById: "user-student-2",
          status: "APPROVED",
          isLate: true,
          reason: "Consolidated alias excuse",
          reviewedAt: PAST_STARTS_AT,
          reviewedById: "user-tutor-a",
        },
      });
      await db.disciplinaryCard.create({
        data: {
          tuteeId: "tutee-2",
          color: "RED",
          source: "AUTO",
          reviewStatus: "VALID",
          reason:
            "Reached 3 excused absences (auto-issued red card per 3 excused absences).",
          excuseId: secondExcuse.id,
        },
      });
      const firstExcuse = await db.sessionTuteeExcuse.create({
        data: {
          cohortId: cohort.id,
          tuteeId: "tutee-1",
          submittedById: "user-student-1",
          status: "APPROVED",
          isLate: true,
          reason: "Primary excuse #6 triggering removal",
          reviewedAt: PAST_STARTS_AT,
          reviewedById: "user-tutor-a",
        },
      });

      // Crossing 5 -> 6 awards 2nd VALID auto RED card and triggers PUNISHMENT removal at 2/2.
      const outcome = await db.$transaction((tx) =>
        maybeAwardExcuseRedCard(tx, {
          excuseId: firstExcuse.id,
          cohortId: cohort.id,
          tuteeId: "tutee-1",
          subjectLabel: "Biology",
          now: new Date(),
        }),
      );
      expect(outcome.redCardAwarded).toBe(true);
      expect(outcome.removedByDiscipline).toBe(true);
      await db.notification.deleteMany({});

      const tutorCaller = callerFor(
        makeSession({
          id: "user-tutor-a",
          name: "Tutor Alpha",
          role: "TUTOR",
          tutorId: "tutor-a",
        }),
      );
      await tutorCaller.tutor.submitAttendance({
        cohortId: cohort.id,
        expectedCohortVersion: cohort.version,
        pairingId: pairing.id,
        date: PAST_DATE,
        tutorStatus: "TUTOR_ABSENT",
        tutorAbsentReason: "Tutor ill",
        tutees: [{ tuteeId: "tutee-1", status: "EXCUSED_ABSENT" }],
        comments: "Tutor absent",
      });

      // Under milestone-exact accounting (#1388), milestone 6 is invalidated while milestone 3
      // (earned by the 5 remaining excused absences) stays VALID; valid reds drop 2 -> 1.
      const cardsAfter = await db.disciplinaryCard.findMany({
        where: { excuseId: { in: [firstExcuse.id, secondExcuse.id] } },
        select: { excuseId: true, reviewStatus: true },
      });
      expect(cardsAfter).toHaveLength(2);
      expect(
        cardsAfter.find((c) => c.excuseId === firstExcuse.id)?.reviewStatus,
      ).toBe("INVALID");
      expect(
        cardsAfter.find((c) => c.excuseId === secondExcuse.id)?.reviewStatus,
      ).toBe("VALID");

      // Reinstatement review notice & audit were emitted once across both consolidated aliases.
      const adminNotices = await db.notification.findMany({
        where: {
          userId: "user-admin",
          event: "tutee_removed",
          link: "/admin/tutee-requests",
        },
      });
      expect(adminNotices).toHaveLength(1);

      const reviewAudits = await db.auditLog.findMany({
        where: {
          operation: "system.flagRemovalReinstatementReview",
          entity: "TuteeRemovalRequest",
        },
      });
      expect(reviewAudits).toHaveLength(1);
    });
  });
});
