import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "~/server/db";
import { currentPolicy } from "~/server/policy-acceptance";
import { inTransaction } from "~/server/transactions";
import { assertIsolatedTestDatabase } from "~/test/database-guard";
import { resetTestDatabase } from "~/test/db-reset";
import {
  applyNewSessionSchedule,
  ensureSessionPlanningWindow,
  invalidateSessionPlansForPairings,
  proposeSession,
  proposeSessionCancellation,
  respondSession,
  syncContinuationPlanMembership,
} from ".";
import {
  cancelTuteeSessionExcuse as cancelTuteeSessionExcuseRaw,
  countTuteeEffectiveExcusedAbsences,
  excuseTuteeSession as excuseTuteeSessionRaw,
  reviewTuteeSessionExcuse as reviewTuteeSessionExcuseRaw,
} from "./tutee-excuse";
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

async function cancelTuteeSessionExcuse(
  client: DomainDb,
  actor: { id: string; tutorId?: string | null },
  input: {
    cohortId: string;
    expectedCohortVersion?: number;
    expectedExcuseVersion?: number;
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
        select: { version: true },
      })
    : null;
  return cancelTuteeSessionExcuseRaw(
    client,
    actor,
    {
      cohortId: input.cohortId,
      expectedCohortVersion: input.expectedCohortVersion ?? cohort?.version ?? 1,
      expectedExcuseVersion: input.expectedExcuseVersion ?? existing?.version ?? 1,
    },
    at,
  );
}

async function reviewTuteeSessionExcuse(
  client: DomainDb,
  actor: { id: string; tutorId?: string | null },
  input: {
    excuseId: string;
    decision: "APPROVE" | "REJECT";
    note?: string;
    expectedVersion?: number;
    expectedCohortVersion?: number;
  },
  at?: Date,
) {
  const excuse = await db.sessionTuteeExcuse.findUnique({
    where: { id: input.excuseId },
    select: { version: true, cohort: { select: { version: true } } },
  });
  return reviewTuteeSessionExcuseRaw(
    client,
    actor,
    {
      excuseId: input.excuseId,
      decision: input.decision,
      note: input.note,
      expectedVersion: input.expectedVersion ?? excuse?.version ?? 1,
      expectedCohortVersion:
        input.expectedCohortVersion ?? excuse?.cohort.version ?? 1,
    },
    at,
  );
}

assertIsolatedTestDatabase(process.env.DATABASE_URL);

const tutor = { id: "excuse-lc-tutor-user", tutorId: "excuse-lc-tutor" };
const one = { id: "excuse-lc-one-user" };
const two = { id: "excuse-lc-two-user" };
// Monday 2026-10-26 08:00 Asia/Shanghai (00:00Z).
const now = new Date("2026-10-26T00:00:00Z");

async function readRequest(id: string) {
  const request = await db.sessionPlanningRequest.findUniqueOrThrow({
    where: { id },
    include: { offers: { include: { responses: true } } },
  });
  return {
    request,
    offer: request.offers.find((offer) => offer.id === request.currentOfferId)!,
  };
}

async function acceptOffer(requestId: string, actor: { id: string }) {
  const { request, offer } = await readRequest(requestId);
  return respondSession(db, actor, {
    requestId,
    offerId: offer.id,
    expectedVersion: request.version,
    clientKey: randomUUID(),
    decision: "ACCEPT",
  });
}

async function seedPastExcusedSessions(tuteeId: string, count: number) {
  for (let i = 0; i < count; i++) {
    const day = 5 + i; // 2026-10-05, 2026-10-06...
    const date = new Date(`2026-10-${String(day).padStart(2, "0")}T00:00:00Z`);
    await db.session.create({
      data: {
        date,
        tutorStatus: "PRESENT",
        startMin: 900,
        endMin: 945,
        month: "2026-10",
        schoolYear: "26-27",
        quarter: "Q1",
        durationMin: 0,
        shFactor: 0,
        shCount: 0,
        pairingId: "excuse-lc-pairing",
        tutorId: tutor.tutorId,
        tutees: {
          create: [{ tuteeId, status: "EXCUSED_ABSENT", absenceReason: "Prior excused absence" }],
        },
      },
    });
  }
}

async function getMondayCohort(date = "2026-11-02") {
  return db.sessionPlanCohort.findFirstOrThrow({
    where: { date, plan: { tutorId: tutor.tutorId, kind: "REGULAR" } },
  });
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(now);
  await resetTestDatabase(db);
  await db.programSettings.create({
    data: {
      timeZone: "Asia/Shanghai",
      tuteeExcusedAbsencesPerRedCard: 3,
      tuteeSessionExcuseCutoffDays: 1,
      tuteeSessionExcuseCutoffTimeEnabled: true,
      tuteeSessionExcuseCutoffMinutes: 22 * 60,
    },
  });
  await db.programFeature.upsert({
    where: { key: "DISCIPLINE" },
    create: { key: "DISCIPLINE", enabled: true },
    update: { enabled: true },
  });
  await db.term.create({
    data: {
      id: "excuse-lc-term",
      name: "Synthetic Excuse Lifecycle Term",
      schoolYear: "26-27",
      quarter: "Q1",
      active: true,
      startDate: new Date("2026-10-01T00:00:00Z"),
      endDate: new Date("2026-12-01T00:00:00Z"),
    },
  });
  await db.room.createMany({
    data: [
      { id: "excuse-lc-room-a", name: "Room A" },
      { id: "excuse-lc-room-b", name: "Room B" },
    ],
  });
  await db.tutor.create({
    data: {
      id: tutor.tutorId,
      englishName: "Synthetic Tutor",
      status: "ACTIVE",
    },
  });
  await db.tutee.createMany({
    data: [
      { id: "excuse-lc-one", englishName: "Synthetic One", status: "ACTIVE" },
      { id: "excuse-lc-two", englishName: "Synthetic Two", status: "ACTIVE" },
    ],
  });
  await db.user.createMany({
    data: [
      {
        id: tutor.id,
        email: "excuse-lc-tutor@example.test",
        tutorId: tutor.tutorId,
        role: "TUTOR",
        emailVerifiedAt: now,
      },
      {
        id: one.id,
        email: "excuse-lc-one@example.test",
        studentId: "excuse-lc-one",
        tuteeMember: true,
        emailVerifiedAt: now,
      },
      {
        id: two.id,
        email: "excuse-lc-two@example.test",
        studentId: "excuse-lc-two",
        tuteeMember: true,
        emailVerifiedAt: now,
      },
    ],
  });
  await db.policyDocument.createMany({
    data: [
      {
        slug: "tutor-policy",
        locale: "en",
        title: "Tutor Policy",
        body: "Tutor rules",
        version: "1",
      },
      {
        slug: "tutee-policy",
        locale: "en",
        title: "Tutee Policy",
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
        signature: "Synthetic Tutor",
      },
      {
        userId: one.id,
        slug: "tutee-policy",
        revision: tuteePolicy.revision,
        snapshot: tuteePolicy.documents,
        signature: "Synthetic One",
      },
      {
        userId: two.id,
        slug: "tutee-policy",
        revision: tuteePolicy.revision,
        snapshot: tuteePolicy.documents,
        signature: "Synthetic Two",
      },
    ],
  });
  await db.pairing.create({
    data: {
      id: "excuse-lc-pairing",
      tutorId: tutor.tutorId,
      termId: "excuse-lc-term",
      subject: "Math",
      dayOfWeek: 1,
      startMin: 900,
      endMin: 945,
      scheduleConfirmed: true,
      roomMode: "FIXED",
      roomId: "excuse-lc-room-a",
      tutees: {
        create: [{ tuteeId: "excuse-lc-one" }, { tuteeId: "excuse-lc-two" }],
      },
    },
  });
  await ensureSessionPlanningWindow(db, now, { force: true });
});

afterEach(() => {
  vi.useRealTimers();
});

afterAll(async () => {
  await db.$disconnect();
});

describe("#1360 & #1384: session-planning lifecycle reconciliation of tutee excuses and auto red cards", () => {
  it("whole-cohort in-place reschedule cancels open excuses, reconciles auto red cards, and allows re-excusing on the new date", async () => {
    await seedPastExcusedSessions("excuse-lc-one", 2);
    const cohort = await getMondayCohort("2026-11-02");

    // 3rd excuse triggers automatic VALID RED card linked to excuse.id.
    const excused = await excuseTuteeSession(
      db,
      one,
      { cohortId: cohort.id, reason: "Family trip" },
      now,
    );
    expect(excused.status).toBe("EXCUSED");
    expect(excused.redCardAwarded).toBe(true);

    const cardBefore = await db.disciplinaryCard.findFirstOrThrow({
      where: { tuteeId: "excuse-lc-one", excuseId: excused.id },
    });
    expect(cardBefore.reviewStatus).toBe("VALID");

    // Whole-cohort in-place reschedule (ALL) moves cohort.id to 2026-11-03.
    const latestCohort = await db.sessionPlanCohort.findUniqueOrThrow({
      where: { id: cohort.id },
    });
    const proposed = await proposeSession(db, tutor, {
      cohortId: latestCohort.id,
      expectedVersion: latestCohort.version,
      clientKey: randomUUID(),
      scope: "ALL",
      kind: "RESCHEDULE",
      date: "2026-11-03",
      startMin: 960,
      roomId: "excuse-lc-room-a",
      online: false,
    });
    await acceptOffer(proposed.id, one);
    await acceptOffer(proposed.id, two);

    // Same cohort ID updated in place; excuse is CANCELLED (not deleted) and auto RED card is system-invalidated.
    const movedCohort = await db.sessionPlanCohort.findUniqueOrThrow({
      where: { id: cohort.id },
    });
    expect(movedCohort.date).toBe("2026-11-03");

    const excuseAfter = await db.sessionTuteeExcuse.findUniqueOrThrow({
      where: { id: excused.id },
    });
    expect(excuseAfter.status).toBe("CANCELLED");

    const cardAfter = await db.disciplinaryCard.findUniqueOrThrow({
      where: { id: cardBefore.id },
    });
    expect(cardAfter.reviewStatus).toBe("INVALID");
    expect(cardAfter.reviewedById).toBeNull();
    expect(cardAfter.excuseId).toBe(excused.id);

    // Re-excusing on the rescheduled date works cleanly and re-awards 1 fresh VALID RED card.
    const reExcused = await excuseTuteeSession(
      db,
      one,
      { cohortId: cohort.id, reason: "Sick on rescheduled date" },
      now,
    );
    expect(reExcused.status).toBe("EXCUSED");
    expect(reExcused.redCardAwarded).toBe(true);

    const validAutoCards = await db.disciplinaryCard.findMany({
      where: {
        tuteeId: "excuse-lc-one",
        source: "AUTO",
        color: "RED",
        reviewStatus: "VALID",
      },
    });
    expect(validAutoCards).toHaveLength(1);
  });

  it("whole-cohort in-place reschedule resets REJECTED excuses so the tutee can excuse the new date", async () => {
    const cohort = await getMondayCohort("2026-11-02");
    // Late submission after cutoff (2026-11-01 22:00 Asia/Shanghai) -> PENDING_TUTOR.
    const lateNow = new Date("2026-11-02T01:00:00Z"); // 09:00 Asia/Shanghai on session day
    const pending = await excuseTuteeSession(
      db,
      one,
      { cohortId: cohort.id, reason: "Late conflict" },
      lateNow,
    );
    expect(pending.status).toBe("PENDING_TUTOR");

    await reviewTuteeSessionExcuse(
      db,
      tutor,
      { excuseId: pending.id, decision: "REJECT", note: "Too late" },
      lateNow,
    );

    // Confirm REJECTED blocks re-excusing before reschedule.
    await expect(
      excuseTuteeSession(
        db,
        one,
        { cohortId: cohort.id, reason: "Retry before reschedule" },
        now,
      ),
    ).rejects.toThrow("already reviewed");

    // In-place whole-cohort reschedule moves cohort.id to 2026-11-04.
    const latestCohort = await db.sessionPlanCohort.findUniqueOrThrow({
      where: { id: cohort.id },
    });
    const proposed = await proposeSession(db, tutor, {
      cohortId: latestCohort.id,
      expectedVersion: latestCohort.version,
      clientKey: randomUUID(),
      scope: "ALL",
      kind: "RESCHEDULE",
      date: "2026-11-04",
      startMin: 900,
      roomId: "excuse-lc-room-a",
      online: false,
    });
    await acceptOffer(proposed.id, one);
    await acceptOffer(proposed.id, two);

    const resetRow = await db.sessionTuteeExcuse.findUniqueOrThrow({
      where: { id: pending.id },
    });
    expect(resetRow.status).toBe("CANCELLED");
    expect(resetRow.reviewedAt).toBeNull();
    expect(resetRow.reviewedById).toBeNull();
    expect(resetRow.reviewNote).toBeNull();

    // Tutee can now submit a new excuse on the rescheduled date.
    const nextExcuse = await excuseTuteeSession(
      db,
      one,
      { cohortId: cohort.id, reason: "New conflict on Wednesday" },
      now,
    );
    expect(nextExcuse.status).toBe("EXCUSED");
  });

  it("preserves anti-bypass FK integrity when rescheduling an excuse while >=3 excuses remain, then revokes cleanly when dropping below 3", async () => {
    await seedPastExcusedSessions("excuse-lc-one", 2);
    const cohort1 = await getMondayCohort("2026-11-02");
    const cohort2 = await getMondayCohort("2026-10-26");

    // 3rd excuse (cohort1) awards card K3; 4th excuse (cohort2, submitted before its cutoff) brings total to 4.
    const ex3 = await excuseTuteeSession(
      db,
      one,
      { cohortId: cohort1.id, reason: "Excuse 3" },
      now,
    );
    expect(ex3.redCardAwarded).toBe(true);
    const ex4 = await excuseTuteeSession(
      db,
      one,
      { cohortId: cohort2.id, reason: "Excuse 4" },
      new Date("2026-10-24T00:00:00Z"),
    );
    expect(ex4.status).toBe("EXCUSED");
    expect(ex4.redCardAwarded).toBe(false);

    // In-place reschedule of cohort1 cancels ex3 (total drops 4 -> 3): K3 stays VALID AND keeps excuseId FK!
    const latest1 = await db.sessionPlanCohort.findUniqueOrThrow({
      where: { id: cohort1.id },
    });
    const proposed = await proposeSession(db, tutor, {
      cohortId: latest1.id,
      expectedVersion: latest1.version,
      clientKey: randomUUID(),
      scope: "ALL",
      kind: "RESCHEDULE",
      date: "2026-11-03",
      startMin: 900,
      roomId: "excuse-lc-room-a",
      online: false,
    });
    await acceptOffer(proposed.id, one);
    await acceptOffer(proposed.id, two);

    const cardMid = await db.disciplinaryCard.findFirstOrThrow({
      where: { tuteeId: "excuse-lc-one", source: "AUTO", color: "RED" },
    });
    expect(cardMid.reviewStatus).toBe("VALID");
    expect(cardMid.excuseId).toBe(ex3.id);

    // Now cancelling ex4 drops total 3 -> 2: K3 MUST still be found and system-invalidated!
    await cancelTuteeSessionExcuse(db, one, { cohortId: cohort2.id }, now);
    const cardEnd = await db.disciplinaryCard.findUniqueOrThrow({
      where: { id: cardMid.id },
    });
    expect(cardEnd.reviewStatus).toBe("INVALID");
    expect(cardEnd.reviewedById).toBeNull();
  });

  it("split reschedule cancels and reconciles ONLY the moved tutee's excuse, leaving remaining peer's excuse and card intact", async () => {
    await seedPastExcusedSessions("excuse-lc-one", 2);
    await seedPastExcusedSessions("excuse-lc-two", 2);
    const cohort = await getMondayCohort("2026-11-02");

    const exOne = await excuseTuteeSession(
      db,
      one,
      { cohortId: cohort.id, reason: "One absent" },
      now,
    );
    const exTwo = await excuseTuteeSession(
      db,
      two,
      { cohortId: cohort.id, reason: "Two absent" },
      now,
    );
    expect(exOne.redCardAwarded).toBe(true);
    expect(exTwo.redCardAwarded).toBe(true);

    // Reschedule ONLY tutee one (scope: ONE) onto 2026-11-04.
    const latestCohort = await db.sessionPlanCohort.findUniqueOrThrow({
      where: { id: cohort.id },
    });
    const proposed = await proposeSession(db, tutor, {
      cohortId: latestCohort.id,
      expectedVersion: latestCohort.version,
      clientKey: randomUUID(),
      scope: "ONE",
      kind: "RESCHEDULE",
      tuteeId: "excuse-lc-one",
      date: "2026-11-04",
      startMin: 900,
      roomId: "excuse-lc-room-a",
      online: false,
    });
    await acceptOffer(proposed.id, one);

    // Tutee one's excuse on original cohort is CANCELLED and card is INVALID.
    expect(
      (await db.sessionTuteeExcuse.findUniqueOrThrow({ where: { id: exOne.id } }))
        .status,
    ).toBe("CANCELLED");
    expect(
      (
        await db.disciplinaryCard.findFirstOrThrow({
          where: { tuteeId: "excuse-lc-one", excuseId: exOne.id },
        })
      ).reviewStatus,
    ).toBe("INVALID");

    // Tutee two stayed on original cohort: excuse remains EXCUSED and card remains VALID.
    expect(
      (await db.sessionTuteeExcuse.findUniqueOrThrow({ where: { id: exTwo.id } }))
        .status,
    ).toBe("EXCUSED");
    expect(
      (
        await db.disciplinaryCard.findFirstOrThrow({
          where: { tuteeId: "excuse-lc-two", excuseId: exTwo.id },
        })
      ).reviewStatus,
    ).toBe("VALID");
  });

  it("applyNewSessionSchedule cancels excuses, resets REJECTED, and reconciles auto red cards on time change", async () => {
    await seedPastExcusedSessions("excuse-lc-one", 2);
    const cohort = await getMondayCohort("2026-11-02");

    // Tutee one has EXCUSED + auto RED card; tutee two has REJECTED late excuse.
    const exOne = await excuseTuteeSession(
      db,
      one,
      { cohortId: cohort.id, reason: "Monday trip" },
      now,
    );
    expect(exOne.redCardAwarded).toBe(true);

    const lateNow = new Date("2026-11-02T01:00:00Z");
    const exTwoPending = await excuseTuteeSession(
      db,
      two,
      { cohortId: cohort.id, reason: "Late excuse" },
      lateNow,
    );
    await reviewTuteeSessionExcuse(
      db,
      tutor,
      { excuseId: exTwoPending.id, decision: "REJECT" },
      lateNow,
    );

    // Pairing moves to Tuesday 15:30 effective 2026-11-09 (so 2026-11-02 is pre-cutover).
    await db.pairing.update({
      where: { id: "excuse-lc-pairing" },
      data: {
        dayOfWeek: 2,
        startMin: 930,
        endMin: 975,
        scheduleEffectiveFrom: "2026-11-09",
      },
    });

    const latestCohort = await db.sessionPlanCohort.findUniqueOrThrow({
      where: { id: cohort.id },
    });
    const moved = await applyNewSessionSchedule(
      db,
      tutor,
      {
        cohortId: latestCohort.id,
        expectedVersion: latestCohort.version,
        clientKey: randomUUID(),
      },
      now,
    );
    expect(moved.cohortId).toBe(cohort.id);
    expect(moved.date).toBe("2026-11-03");

    expect(
      (await db.sessionTuteeExcuse.findUniqueOrThrow({ where: { id: exOne.id } }))
        .status,
    ).toBe("CANCELLED");
    expect(
      (
        await db.disciplinaryCard.findFirstOrThrow({
          where: { tuteeId: "excuse-lc-one", excuseId: exOne.id },
        })
      ).reviewStatus,
    ).toBe("INVALID");
    expect(
      (
        await db.sessionTuteeExcuse.findUniqueOrThrow({
          where: { id: exTwoPending.id },
        })
      ).status,
    ).toBe("CANCELLED");

    // Tutee two can now excuse the moved Tuesday session.
    const twoNew = await excuseTuteeSession(
      db,
      two,
      { cohortId: cohort.id, reason: "Tuesday appointment" },
      now,
    );
    expect(twoNew.status).toBe("EXCUSED");
  });

  it("reconcileOrdinaryPlans preserves excuses on room-only change at same date/time, and cancels them on school closure", async () => {
    await seedPastExcusedSessions("excuse-lc-one", 2);
    const cohort = await getMondayCohort("2026-11-02");

    const excused = await excuseTuteeSession(
      db,
      one,
      { cohortId: cohort.id, reason: "Doctor visit" },
      now,
    );
    expect(excused.redCardAwarded).toBe(true);

    // 1) Room-only change (same day/time, Room A -> Room B): excuse and auto RED card MUST stay intact.
    await db.pairing.update({
      where: { id: "excuse-lc-pairing" },
      data: { roomId: "excuse-lc-room-b" },
    });
    await ensureSessionPlanningWindow(db, now, { force: true });

    const afterRoomChange = await db.sessionPlanCohort.findUniqueOrThrow({
      where: { id: cohort.id },
    });
    expect(afterRoomChange.roomId).toBe("excuse-lc-room-b");
    expect(
      (
        await db.sessionTuteeExcuse.findUniqueOrThrow({
          where: { id: excused.id },
        })
      ).status,
    ).toBe("EXCUSED");
    expect(
      (
        await db.disciplinaryCard.findFirstOrThrow({
          where: { tuteeId: "excuse-lc-one", excuseId: excused.id },
        })
      ).reviewStatus,
    ).toBe("VALID");

    // 2) School closure on 2026-11-02: cohort cancelled -> excuse CANCELLED and auto RED card INVALID.
    await db.schoolCalendarDay.create({
      data: {
        date: "2026-11-02",
        isSchoolDay: false,
        note: "School holiday",
      },
    });
    await ensureSessionPlanningWindow(db, now, { force: true });

    expect(
      (
        await db.sessionTuteeExcuse.findUniqueOrThrow({
          where: { id: excused.id },
        })
      ).status,
    ).toBe("CANCELLED");
    expect(
      (
        await db.disciplinaryCard.findFirstOrThrow({
          where: { tuteeId: "excuse-lc-one", excuseId: excused.id },
        })
      ).reviewStatus,
    ).toBe("INVALID");
  });

  it("extra-session cancellation by agreement cancels open excuses and invalidates auto red cards", async () => {
    await seedPastExcusedSessions("excuse-lc-one", 2);
    const regular = await getMondayCohort("2026-11-02");

    // Schedule an EXTRA session on 2026-11-05 for tutee one.
    const extraReq = await proposeSession(db, tutor, {
      cohortId: regular.id,
      expectedVersion: regular.version,
      clientKey: randomUUID(),
      scope: "ONE",
      kind: "EXTRA",
      tuteeId: "excuse-lc-one",
      date: "2026-11-05",
      startMin: 900,
      roomId: "excuse-lc-room-a",
      online: false,
    });
    await acceptOffer(extraReq.id, one);

    const extraCohort = await db.sessionPlanCohort.findFirstOrThrow({
      where: { date: "2026-11-05", plan: { kind: "EXTRA" } },
    });
    const excused = await excuseTuteeSession(
      db,
      one,
      { cohortId: extraCohort.id, reason: "Can no longer attend extra" },
      now,
    );
    expect(excused.redCardAwarded).toBe(true);

    const refreshedExtra = await db.sessionPlanCohort.findUniqueOrThrow({
      where: { id: extraCohort.id },
    });
    const cancelReq = await proposeSessionCancellation(db, tutor, {
      cohortId: refreshedExtra.id,
      expectedVersion: refreshedExtra.version,
      clientKey: randomUUID(),
      scope: "ALL",
    });
    await acceptOffer(cancelReq.id, one);

    expect(
      (
        await db.sessionTuteeExcuse.findUniqueOrThrow({
          where: { id: excused.id },
        })
      ).status,
    ).toBe("CANCELLED");
    expect(
      (
        await db.disciplinaryCard.findFirstOrThrow({
          where: { tuteeId: "excuse-lc-one", excuseId: excused.id },
        })
      ).reviewStatus,
    ).toBe("INVALID");
  });

  it("tutoring pause suppresses cohort, cancels open excuses, and invalidates auto red cards", async () => {
    await seedPastExcusedSessions("excuse-lc-one", 2);
    const cohort = await getMondayCohort("2026-11-02");

    const excused = await excuseTuteeSession(
      db,
      one,
      { cohortId: cohort.id, reason: "Paused week excuse" },
      now,
    );
    expect(excused.redCardAwarded).toBe(true);

    await db.programCalendarDay.create({
      data: {
        date: "2026-11-02",
        endDate: "2026-11-06",
        reason: "Midterm exams",
        schedulingEffect: "PAUSE_REGULAR",
        active: true,
      },
    });
    await ensureSessionPlanningWindow(db, now, { force: true });

    expect(
      (
        await db.sessionTuteeExcuse.findUniqueOrThrow({
          where: { id: excused.id },
        })
      ).status,
    ).toBe("CANCELLED");
    expect(
      (
        await db.disciplinaryCard.findFirstOrThrow({
          where: { tuteeId: "excuse-lc-one", excuseId: excused.id },
        })
      ).reviewStatus,
    ).toBe("INVALID");
  });

  it("refresh suppression cancels open excuses and invalidates auto red cards", async () => {
    await seedPastExcusedSessions("excuse-lc-one", 2);
    const cohort = await getMondayCohort("2026-11-02");

    const excused = await excuseTuteeSession(
      db,
      one,
      { cohortId: cohort.id, reason: "Post-refresh session excuse" },
      now,
    );
    expect(excused.redCardAwarded).toBe(true);

    await db.scheduledProgramRefresh.create({
      data: {
        sourceTermId: "excuse-lc-term",
        sourceSchoolYear: "26-27",
        sourceQuarter: "Q1",
        destinationSchoolYear: "26-27",
        destinationQuarter: "Q2",
        semesterMode: false,
        executeAt: new Date("2026-11-01T00:00:00Z"),
        timeZone: "Asia/Shanghai",
        state: "SCHEDULED",
        expectedPreparation: {},
        authorizedById: tutor.id,
        authorityRevision: 0,
      },
    });
    await ensureSessionPlanningWindow(db, now, { force: true });

    const suppressedCohort = await db.sessionPlanCohort.findUniqueOrThrow({
      where: { id: cohort.id },
    });
    expect(suppressedCohort.refreshSuppressed).toBe(true);
    expect(
      (
        await db.sessionTuteeExcuse.findUniqueOrThrow({
          where: { id: excused.id },
        })
      ).status,
    ).toBe("CANCELLED");
    expect(
      (
        await db.disciplinaryCard.findFirstOrThrow({
          where: { tuteeId: "excuse-lc-one", excuseId: excused.id },
        })
      ).reviewStatus,
    ).toBe("INVALID");
  });

  it("participant release via syncContinuationPlanMembership cancels released tutee's excuse and revokes auto red card without affecting peer", async () => {
    await seedPastExcusedSessions("excuse-lc-one", 2);
    await seedPastExcusedSessions("excuse-lc-two", 2);
    const cohort = await getMondayCohort("2026-11-02");

    const exOne = await excuseTuteeSession(
      db,
      one,
      { cohortId: cohort.id, reason: "One releasing" },
      now,
    );
    const exTwo = await excuseTuteeSession(
      db,
      two,
      { cohortId: cohort.id, reason: "Two staying" },
      now,
    );
    expect(exOne.redCardAwarded).toBe(true);
    expect(exTwo.redCardAwarded).toBe(true);

    await db.pairingTutee.delete({
      where: {
        pairingId_tuteeId: {
          pairingId: "excuse-lc-pairing",
          tuteeId: "excuse-lc-one",
        },
      },
    });
    await inTransaction(db, async (tx) => {
      await syncContinuationPlanMembership(
        tx,
        {
          legacySourceTuteeId: "excuse-lc-one",
          pairingId: "excuse-lc-pairing",
          tuteeId: "excuse-lc-one",
          joinedAt: new Date("2026-10-01T00:00:00Z"),
          releasedAt: now,
        },
        now,
      );
    });

    expect(
      (await db.sessionTuteeExcuse.findUniqueOrThrow({ where: { id: exOne.id } }))
        .status,
    ).toBe("CANCELLED");
    expect(
      (
        await db.disciplinaryCard.findFirstOrThrow({
          where: { tuteeId: "excuse-lc-one", excuseId: exOne.id },
        })
      ).reviewStatus,
    ).toBe("INVALID");

    // Peer tutee two stays SCHEDULED with EXCUSED and VALID red card intact.
    expect(
      (await db.sessionTuteeExcuse.findUniqueOrThrow({ where: { id: exTwo.id } }))
        .status,
    ).toBe("EXCUSED");
    expect(
      (
        await db.disciplinaryCard.findFirstOrThrow({
          where: { tuteeId: "excuse-lc-two", excuseId: exTwo.id },
        })
      ).reviewStatus,
    ).toBe("VALID");
  });

  it("invalidateSessionPlansForPairings preserves punishment-removed tutee's red card while revoking co-tutee's, and source currency guards stale cohorts", async () => {
    await seedPastExcusedSessions("excuse-lc-one", 2);
    await seedPastExcusedSessions("excuse-lc-two", 2);
    const cohort = await getMondayCohort("2026-11-02");
    const thisWeekCohort = await getMondayCohort("2026-10-26");

    const exOne = await excuseTuteeSession(
      db,
      one,
      { cohortId: cohort.id, reason: "One excuse" },
      now,
    );
    const exTwo = await excuseTuteeSession(
      db,
      two,
      { cohortId: cohort.id, reason: "Two excuse" },
      now,
    );
    const latePending = await excuseTuteeSession(
      db,
      two,
      { cohortId: thisWeekCohort.id, reason: "Late excuse before detach" },
      now,
    );
    expect(exOne.redCardAwarded).toBe(true);
    expect(exTwo.redCardAwarded).toBe(true);
    expect(latePending.status).toBe("PENDING_TUTOR");

    // Detach pairing membership without invalidating yet -> source currency immediately excludes cohort.
    await db.pairingTutee.delete({
      where: {
        pairingId_tuteeId: {
          pairingId: "excuse-lc-pairing",
          tuteeId: "excuse-lc-one",
        },
      },
    });

    const countWhileStale = await inTransaction(db, (tx) =>
      countTuteeEffectiveExcusedAbsences(tx, ["excuse-lc-one"]),
    );
    // Only the 2 past recorded sessions count; unrecorded cohort on detached pairing is excluded.
    expect(countWhileStale).toBe(2);

    await expect(
      excuseTuteeSession(
        db,
        one,
        { cohortId: thisWeekCohort.id, reason: "Stale cohort excuse" },
        now,
      ),
    ).rejects.toThrow("no longer scheduled");
    await expect(
      cancelTuteeSessionExcuse(db, two, { cohortId: cohort.id }, now),
    ).rejects.toThrow("no longer scheduled");
    await expect(
      reviewTuteeSessionExcuse(
        db,
        tutor,
        { excuseId: latePending.id, decision: "APPROVE" },
        now,
      ),
    ).rejects.toThrow("no longer scheduled");

    // Now run invalidateSessionPlansForPairings preserving tutee-one's punishment-triggering card.
    await inTransaction(db, async (tx) => {
      await invalidateSessionPlansForPairings(tx, ["excuse-lc-pairing"], now, {
        preserveExcuseCardsForTuteeIds: ["excuse-lc-one"],
      });
    });

    // Cohort and both excuses are CANCELLED; tutee-one's card stays VALID while innocent co-tutee-two's card is INVALID.
    expect(
      (
        await db.sessionPlanCohort.findUniqueOrThrow({
          where: { id: cohort.id },
        })
      ).status,
    ).toBe("CANCELLED");
    expect(
      (await db.sessionTuteeExcuse.findUniqueOrThrow({ where: { id: exOne.id } }))
        .status,
    ).toBe("CANCELLED");
    expect(
      (await db.sessionTuteeExcuse.findUniqueOrThrow({ where: { id: exTwo.id } }))
        .status,
    ).toBe("CANCELLED");
    expect(
      (
        await db.disciplinaryCard.findFirstOrThrow({
          where: { tuteeId: "excuse-lc-one", excuseId: exOne.id },
        })
      ).reviewStatus,
    ).toBe("VALID");
    expect(
      (
        await db.disciplinaryCard.findFirstOrThrow({
          where: { tuteeId: "excuse-lc-two", excuseId: exTwo.id },
        })
      ).reviewStatus,
    ).toBe("INVALID");
  });

  it("scope=ONE negotiation exhaustion (action=CANCEL) cancels participant excuse and reconciles auto red card without affecting peer", async () => {
    await seedPastExcusedSessions("excuse-lc-one", 2);
    await seedPastExcusedSessions("excuse-lc-two", 2);
    const cohort = await getMondayCohort("2026-11-02");

    const exOne = await excuseTuteeSession(
      db,
      one,
      { cohortId: cohort.id, reason: "One absent" },
      now,
    );
    const exTwo = await excuseTuteeSession(
      db,
      two,
      { cohortId: cohort.id, reason: "Two absent" },
      now,
    );
    expect(exOne.redCardAwarded).toBe(true);
    expect(exTwo.redCardAwarded).toBe(true);

    // Stage 1: tutor proposes ONE reschedule for tutee one.
    const latestCohort = await db.sessionPlanCohort.findUniqueOrThrow({
      where: { id: cohort.id },
    });
    const proposed = await proposeSession(db, tutor, {
      cohortId: latestCohort.id,
      expectedVersion: latestCohort.version,
      clientKey: randomUUID(),
      scope: "ONE",
      kind: "RESCHEDULE",
      tuteeId: "excuse-lc-one",
      date: "2026-11-03",
      startMin: 900,
      roomId: "excuse-lc-room-a",
      online: false,
    });

    // Stage 1 -> 2: tutee one rejects with alternative.
    const step1 = await readRequest(proposed.id);
    await respondSession(db, one, {
      requestId: proposed.id,
      offerId: step1.offer.id,
      expectedVersion: step1.request.version,
      clientKey: randomUUID(),
      decision: "REJECT",
      alternative: {
        date: "2026-11-04",
        startMin: 900,
        roomId: "excuse-lc-room-a",
        online: false,
      },
    });

    // Stage 2 -> 3: tutor rejects with alternative.
    const step2 = await readRequest(proposed.id);
    await respondSession(db, tutor, {
      requestId: proposed.id,
      offerId: step2.offer.id,
      expectedVersion: step2.request.version,
      clientKey: randomUUID(),
      decision: "REJECT",
      alternative: {
        date: "2026-11-05",
        startMin: 900,
        roomId: "excuse-lc-room-a",
        online: false,
      },
    });

    // Stage 3 rejection -> action === "CANCEL": cancels tutee one on source cohort.
    const step3 = await readRequest(proposed.id);
    await respondSession(db, one, {
      requestId: proposed.id,
      offerId: step3.offer.id,
      expectedVersion: step3.request.version,
      clientKey: randomUUID(),
      decision: "REJECT",
    });

    expect(
      (await db.sessionTuteeExcuse.findUniqueOrThrow({ where: { id: exOne.id } }))
        .status,
    ).toBe("CANCELLED");
    const cardOne = await db.disciplinaryCard.findFirstOrThrow({
      where: { tuteeId: "excuse-lc-one", excuseId: exOne.id },
    });
    expect(cardOne.reviewStatus).toBe("INVALID");
    expect(cardOne.reviewedById).toBeNull();

    // Peer tutee two stayed on the cohort: excuse and auto RED card remain untouched.
    expect(
      (await db.sessionTuteeExcuse.findUniqueOrThrow({ where: { id: exTwo.id } }))
        .status,
    ).toBe("EXCUSED");
    expect(
      (
        await db.disciplinaryCard.findFirstOrThrow({
          where: { tuteeId: "excuse-lc-two", excuseId: exTwo.id },
        })
      ).reviewStatus,
    ).toBe("VALID");
  });

  it("countTuteeEffectiveExcusedAbsences excludes an unpersisted ScheduledProgramRefresh-suppressed cohort immediately", async () => {
    await seedPastExcusedSessions("excuse-lc-one", 2);
    const cohort = await getMondayCohort("2026-11-02");

    const excused = await excuseTuteeSession(
      db,
      one,
      { cohortId: cohort.id, reason: "Before refresh scheduled" },
      now,
    );
    expect(excused.status).toBe("EXCUSED");

    // Schedule refresh BEFORE 2026-11-02 WITHOUT running ensureSessionPlanningWindow (cohort.refreshSuppressed stays false).
    await db.scheduledProgramRefresh.create({
      data: {
        sourceTermId: "excuse-lc-term",
        sourceSchoolYear: "26-27",
        sourceQuarter: "Q1",
        destinationSchoolYear: "26-27",
        destinationQuarter: "Q2",
        semesterMode: false,
        executeAt: new Date("2026-11-01T00:00:00Z"),
        timeZone: "Asia/Shanghai",
        state: "SCHEDULED",
        expectedPreparation: {},
        authorizedById: tutor.id,
        authorityRevision: 0,
      },
    });

    const cohortStillUnpersisted = await db.sessionPlanCohort.findUniqueOrThrow({
      where: { id: cohort.id },
    });
    expect(cohortStillUnpersisted.refreshSuppressed).toBe(false);

    const effectiveCount = await inTransaction(db, (tx) =>
      countTuteeEffectiveExcusedAbsences(tx, ["excuse-lc-one"], { now }),
    );
    // Only the 2 recorded sessions count; the unpersisted refresh-suppressed future cohort is excluded.
    expect(effectiveCount).toBe(2);
  });
});
