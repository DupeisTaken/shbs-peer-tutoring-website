import { randomUUID } from "node:crypto";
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

import { db } from "~/server/db";
import { createCaller } from "~/server/api/root";
import { currentWeeklyScheduleWindow } from "~/server/email/weekly-schedule-reminder";
import { queueEventReminders } from "~/server/email/event-reminders";
import { evaluateWeeklyScheduleForUser } from "~/server/email/weekly-schedule-reminders";
import {
  previewPersonParticipationTransfer,
  transferPersonParticipation,
} from "~/server/person-participation";
import { currentPolicy } from "~/server/policy-acceptance";
import { setFeaturesCacheEnabledForTest } from "~/server/program/features";
import {
  assignmentRoster,
  proposeSession,
  readSessionAgenda,
  respondSession,
  sessionAttendanceContext,
  syncContinuationPlanMembership,
} from "~/server/session-planning";
import { assertIsolatedTestDatabase } from "~/test/database-guard";
import { resetTestDatabase } from "~/test/db-reset";
import { hashPasswordForTest } from "~/test/password-fixture";

assertIsolatedTestDatabase(process.env.DATABASE_URL);

// Monday 2026-10-12 14:00 Asia/Shanghai (same school day as the 15:00 cohort,
// and still before cohort.startsAt so EXTRA proposals and pre-start releases work).
const NOW = new Date("2026-10-12T06:00:00Z");
const COHORT_DATE = "2026-10-12";
const COHORT_STARTS_AT = new Date("2026-10-12T07:00:00Z"); // 15:00 Asia/Shanghai
const COHORT_ENDS_AT = new Date("2026-10-12T07:45:00Z"); // 15:45 Asia/Shanghai
const SESSION_DATE = new Date("2026-10-12T00:00:00Z");

function makeTutorCaller(
  userId: string,
  tutorId: string,
  role: Session["role"] = "TUTOR",
) {
  return createCaller({
    db,
    headers: new Headers(),
    session: {
      user: {
        id: userId,
        name: `Synthetic ${userId}`,
        email: `${userId}@example.test`,
      },
      role,
      tutorId,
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

async function seedCombinedPlan(options?: { includePeerB?: boolean }) {
  const includePeerB = options?.includePeerB ?? false;
  await db.programSettings.create({
    data: {
      id: "program",
      timeZone: "Asia/Shanghai",
      emailNotificationsEnabled: true,
    },
  });
  await db.programFeature.createMany({
    data: [
      { key: "DISCIPLINE", enabled: true },
      { key: "SERVICE_HOURS", enabled: true },
    ],
  });
  const term = await db.term.create({
    data: {
      id: "term-1427",
      name: "2026-27 Q1",
      schoolYear: "26-27",
      quarter: "Q1",
      active: true,
    },
  });
  const room = await db.room.create({
    data: { id: "room-1427", name: "Room 427" },
  });
  const slot = await db.timeSlot.create({
    data: {
      id: "slot-1427",
      label: "Mon 15:00",
      dayOfWeek: 1,
      startMin: 900,
      endMin: 945,
      active: true,
    },
  });
  await db.tutor.create({
    data: { id: "tutor-1", englishName: "Tutor One", status: "ACTIVE" },
  });
  await db.tutee.createMany({
    data: [
      {
        id: "tutee-a",
        englishName: "Learner Alpha",
        status: "ACTIVE",
        intakeTermId: term.id,
      },
      ...(includePeerB
        ? [
            {
              id: "tutee-b",
              englishName: "Learner Beta",
              status: "ACTIVE" as const,
              intakeTermId: term.id,
            },
          ]
        : []),
    ],
  });
  await db.user.createMany({
    data: [
      {
        id: "user-tutor-1",
        email: "tutor1-1427@example.test",
        name: "Tutor One",
        role: "TUTOR",
        tutorId: "tutor-1",
        emailVerifiedAt: NOW,
        emailEventReminders: true,
      },
      {
        id: "user-tutee-a",
        email: "tuteea-1427@example.test",
        name: "Learner Alpha",
        role: "STUDENT",
        studentId: "tutee-a",
        tuteeMember: true,
        emailVerifiedAt: NOW,
        emailEventReminders: true,
      },
      ...(includePeerB
        ? [
            {
              id: "user-tutee-b",
              email: "tuteeb-1427@example.test",
              name: "Learner Beta",
              role: "STUDENT" as const,
              studentId: "tutee-b",
              tuteeMember: true,
              emailVerifiedAt: NOW,
            },
          ]
        : []),
    ],
  });
  await db.tutorProfileOwnership.create({
    data: { tutorId: "tutor-1", userId: "user-tutor-1" },
  });
  await db.studentProfileOwnership.createMany({
    data: [
      { tuteeId: "tutee-a", userId: "user-tutee-a" },
      ...(includePeerB ? [{ tuteeId: "tutee-b", userId: "user-tutee-b" }] : []),
    ],
  });
  await publishAndAcceptPolicy("tutor-policy", ["user-tutor-1"]);
  await publishAndAcceptPolicy(
    "tutee-policy",
    includePeerB ? ["user-tutee-a", "user-tutee-b"] : ["user-tutee-a"],
  );

  const group = await db.pairingGroup.create({
    data: {
      id: "group-1427",
      tutorId: "tutor-1",
      termId: term.id,
      primaryPairingId: "pairing-math",
    },
  });
  const roster = includePeerB ? ["tutee-a", "tutee-b"] : ["tutee-a"];

  await db.pairing.create({
    data: {
      id: "pairing-math",
      tutorId: "tutor-1",
      termId: term.id,
      groupId: group.id,
      subject: "Mathematics",
      dayOfWeek: 1,
      startMin: 900,
      endMin: 945,
      timeSlotId: slot.id,
      roomId: room.id,
      scheduleConfirmed: true,
      tutees: {
        create: roster.map((tuteeId) => ({ tuteeId })),
      },
    },
  });
  await db.pairing.create({
    data: {
      id: "pairing-phys",
      tutorId: "tutor-1",
      termId: term.id,
      groupId: group.id,
      subject: "Physics",
      dayOfWeek: 1,
      startMin: 900,
      endMin: 945,
      timeSlotId: slot.id,
      roomId: room.id,
      scheduleConfirmed: true,
      tutees: {
        create: roster.map((tuteeId) => ({ tuteeId })),
      },
    },
  });

  const plan = await db.sessionPlan.create({
    data: {
      id: "plan-1427",
      generationKey: `regular:group-1427:${COHORT_DATE}`,
      tutorId: "tutor-1",
      termId: term.id,
      originalDate: COHORT_DATE,
      timeZone: "Asia/Shanghai",
      kind: "REGULAR",
      sourceFingerprint: "fp-1427",
      assignments: {
        create: [
          {
            pairingId: "pairing-math",
            subject: "Mathematics",
            tuteeIds: roster,
            primary: true,
          },
          {
            pairingId: "pairing-phys",
            subject: "Physics",
            tuteeIds: roster,
            primary: false,
          },
        ],
      },
    },
  });
  await db.sessionPlanCohort.create({
    data: {
      id: "cohort-1427",
      planId: plan.id,
      date: COHORT_DATE,
      startMin: 900,
      endMin: 945,
      startsAt: COHORT_STARTS_AT,
      endsAt: COHORT_ENDS_AT,
      roomId: room.id,
      online: false,
      status: "SCHEDULED",
    },
  });
  await db.sessionPlanParticipant.createMany({
    data: roster.map((tuteeId) => ({
      planId: plan.id,
      tuteeId,
      cohortId: "cohort-1427",
      status: "SCHEDULED",
    })),
  });

  return { term, room, slot, group, plan };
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
  await db.$disconnect();
});

describe("#1427 assignmentRoster unit invariants", () => {
  it("excludes released tutees from both original tuteeIds and continuationMembers while preserving active peers and other pairings", () => {
    const releasedAt = new Date("2026-10-12T05:00:00Z");
    const plan = {
      continuationMembers: [
        { pairingId: "pairing-phys", tuteeId: "tutee-a", releasedAt },
        { pairingId: "pairing-phys", tuteeId: "tutee-c", releasedAt },
        { pairingId: "pairing-phys", tuteeId: "tutee-d", releasedAt: null },
        { pairingId: "pairing-math", tuteeId: "tutee-a", releasedAt: null },
      ],
    };

    expect(
      assignmentRoster(plan, {
        pairingId: "pairing-phys",
        tuteeIds: ["tutee-a", "tutee-b"],
      }),
    ).toEqual(["tutee-b", "tutee-d"]);

    expect(
      assignmentRoster(plan, {
        pairingId: "pairing-math",
        tuteeIds: ["tutee-a", "tutee-b"],
      }),
    ).toEqual(["tutee-a", "tutee-b"]);

    // When every member on a pairing is released, roster is empty.
    expect(
      assignmentRoster(plan, {
        pairingId: "pairing-phys",
        tuteeIds: ["tutee-a"],
      }),
    ).toEqual(["tutee-d"]);
    expect(
      assignmentRoster(
        {
          continuationMembers: [
            { pairingId: "pairing-phys", tuteeId: "tutee-a", releasedAt },
          ],
        },
        { pairingId: "pairing-phys", tuteeIds: ["tutee-a"] },
      ),
    ).toEqual([]);
  });

  it("respects asOf so releases after cohort.startsAt preserve already-started lessons", () => {
    const releasedBefore = new Date("2026-10-12T05:00:00Z");
    const releasedAfter = new Date("2026-10-12T08:00:00Z");

    expect(
      assignmentRoster(
        {
          continuationMembers: [
            {
              pairingId: "pairing-phys",
              tuteeId: "tutee-a",
              releasedAt: releasedBefore,
            },
          ],
        },
        { pairingId: "pairing-phys", tuteeIds: ["tutee-a"] },
        COHORT_STARTS_AT,
      ),
    ).toEqual([]);

    expect(
      assignmentRoster(
        {
          continuationMembers: [
            {
              pairingId: "pairing-phys",
              tuteeId: "tutee-a",
              releasedAt: releasedAfter,
            },
          ],
        },
        { pairingId: "pairing-phys", tuteeIds: ["tutee-a"] },
        COHORT_STARTS_AT,
      ),
    ).toEqual(["tutee-a"]);
  });
});

describe("#1427 multi-subject continuation release propagation", () => {
  it("omits a dropped pairing from agenda cards, EXTRA plans, sessionAttendanceContext, and tutor.submitAttendance", async () => {
    await seedCombinedPlan({ includePeerB: false });

    // Release tutee-a from pairing-phys before cohort.startsAt while keeping pairing-math active.
    const releasedAt = new Date("2026-10-12T05:00:00Z");
    await db.pairingTutee.delete({
      where: {
        pairingId_tuteeId: { pairingId: "pairing-phys", tuteeId: "tutee-a" },
      },
    });
    await db.$transaction((tx) =>
      syncContinuationPlanMembership(
        tx,
        {
          legacySourceTuteeId: "tutee-a",
          pairingId: "pairing-phys",
          tuteeId: "tutee-a",
          joinedAt: new Date("2026-10-01T00:00:00Z"),
          releasedAt,
        },
        releasedAt,
      ),
    );

    // 1. Partial-subject release bumps cohort.version and agenda projection omits Physics / pairing-phys.
    expect(
      await db.sessionPlanCohort.findUniqueOrThrow({
        where: { id: "cohort-1427" },
        select: { version: true },
      }),
    ).toEqual({ version: 2 });

    const tutorAgenda = await readSessionAgenda(
      db,
      { id: "user-tutor-1", tutorId: "tutor-1" },
      "tutor",
      NOW,
    );
    const tutorCard = tutorAgenda.cohorts.find((c) => c.id === "cohort-1427");
    expect(tutorCard).toBeDefined();
    expect(tutorCard).toMatchObject({
      subjects: ["Mathematics"],
      pairingIds: ["pairing-math"],
      primaryPairingId: "pairing-math",
    });

    const tuteeAgenda = await readSessionAgenda(
      db,
      { id: "user-tutee-a" },
      "tutee",
      NOW,
    );
    const tuteeCard = tuteeAgenda.cohorts.find((c) => c.id === "cohort-1427");
    expect(tuteeCard).toBeDefined();
    expect(tuteeCard).toMatchObject({
      subjects: ["Mathematics"],
      pairingIds: ["pairing-math"],
      primaryPairingId: "pairing-math",
    });

    // 2. EXTRA plan creation excludes tutee-a from pairing-phys in assignments, agenda, and attendance context.
    const extraReq = await proposeSession(
      db,
      { id: "user-tutor-1", tutorId: "tutor-1" },
      {
        cohortId: "cohort-1427",
        expectedVersion: tutorCard!.version,
        clientKey: randomUUID(),
        scope: "ALL",
        kind: "EXTRA",
        date: "2026-10-14",
        startMin: 900,
        online: true,
      },
    );
    const pendingExtra = await db.sessionPlanningRequest.findUniqueOrThrow({
      where: { id: extraReq.id },
    });
    await respondSession(
      db,
      { id: "user-tutee-a" },
      {
        requestId: pendingExtra.id,
        offerId: pendingExtra.currentOfferId!,
        expectedVersion: pendingExtra.version,
        clientKey: randomUUID(),
        decision: "ACCEPT",
      },
    );

    const extraPlan = await db.sessionPlan.findFirstOrThrow({
      where: { kind: "EXTRA" },
      include: { assignments: true, cohorts: true },
    });
    expect(extraPlan.assignments).toHaveLength(1);
    const extraMath = extraPlan.assignments.find(
      (a) => a.pairingId === "pairing-math",
    );
    const extraPhys = extraPlan.assignments.find(
      (a) => a.pairingId === "pairing-phys",
    );
    expect(extraMath?.tuteeIds).toEqual(["tutee-a"]);
    expect(extraPhys).toBeUndefined();

    // Session notices emitted for the EXTRA negotiation omit the dropped subject.
    const notices = await db.sessionNotice.findMany({
      where: { requestId: pendingExtra.id },
      select: { context: true },
    });
    expect(notices.length).toBeGreaterThan(0);
    for (const notice of notices) {
      expect(notice.context).toMatchObject({ subjectLabel: "Mathematics" });
    }

    const extraCohort = extraPlan.cohorts[0]!;
    const agendaAfterExtra = await readSessionAgenda(
      db,
      { id: "user-tutor-1", tutorId: "tutor-1" },
      "tutor",
      NOW,
    );
    expect(
      agendaAfterExtra.cohorts.find((c) => c.id === extraCohort.id),
    ).toMatchObject({
      subjects: ["Mathematics"],
      pairingIds: ["pairing-math"],
      primaryPairingId: "pairing-math",
    });

    const extraCtx = await db.$transaction((tx) =>
      sessionAttendanceContext(
        tx,
        { id: "user-tutor-1", tutorId: "tutor-1" },
        extraCohort.id,
        extraCohort.version,
        new Date("2026-10-14T08:00:00Z"),
      ),
    );
    expect(extraCtx).toMatchObject({
      primaryPairingId: "pairing-math",
      pairingIds: ["pairing-math"],
      tuteeIds: ["tutee-a"],
      assignments: [
        {
          pairingId: "pairing-math",
          subject: "Mathematics",
          primary: true,
          tuteeIds: ["tutee-a"],
        },
      ],
    });

    // 3. sessionAttendanceContext on the regular cohort omits pairing-phys with zero warnings.
    const regularCtx = await db.$transaction((tx) =>
      sessionAttendanceContext(
        tx,
        { id: "user-tutor-1", tutorId: "tutor-1" },
        "cohort-1427",
        tutorCard!.version,
        NOW,
      ),
    );
    expect(regularCtx).toMatchObject({
      primaryPairingId: "pairing-math",
      pairingIds: ["pairing-math"],
      tuteeIds: ["tutee-a"],
      warnings: [],
      assignments: [
        {
          pairingId: "pairing-math",
          subject: "Mathematics",
          primary: true,
          tuteeIds: ["tutee-a"],
        },
      ],
    });

    // 4. tutor.submitAttendance records a Session row ONLY against pairing-math (none for pairing-phys).
    const caller = makeTutorCaller("user-tutor-1", "tutor-1");
    const submitted = await caller.tutor.submitAttendance({
      cohortId: "cohort-1427",
      expectedCohortVersion: tutorCard!.version,
      pairingId: "pairing-math",
      date: SESSION_DATE,
      startMin: 900,
      endMin: 945,
      tutorStatus: "PRESENT",
      tutees: [{ tuteeId: "tutee-a", status: "PRESENT" }],
      online: false,
      comments: "Math only after Physics release",
      ratingPreparedness: 5,
      ratingParticipation: 5,
      ratingUnderstanding: 5,
      ratingBehavior: 5,
      ratingProgress: 5,
    });
    expect(submitted.id).toBeTruthy();

    const savedSessions = await db.session.findMany({
      where: { planningCohortId: "cohort-1427" },
      include: { tutees: true },
      orderBy: { pairingId: "asc" },
    });
    expect(savedSessions).toHaveLength(1);
    expect(savedSessions[0]).toMatchObject({
      pairingId: "pairing-math",
      mergeGroupId: null,
    });
    expect(savedSessions[0]!.tutees).toEqual([
      expect.objectContaining({ tuteeId: "tutee-a", status: "PRESENT" }),
    ]);
    expect(await db.sessionFlag.count()).toBe(0);
  });

  it("handles partial release across multiple pairings (peer remains on dropped pairing)", async () => {
    await seedCombinedPlan({ includePeerB: true });

    // Release ONLY tutee-a from pairing-phys; tutee-b remains on both Mathematics and Physics.
    const releasedAt = new Date("2026-10-12T05:00:00Z");
    await db.pairingTutee.delete({
      where: {
        pairingId_tuteeId: { pairingId: "pairing-phys", tuteeId: "tutee-a" },
      },
    });
    await db.$transaction((tx) =>
      syncContinuationPlanMembership(
        tx,
        {
          legacySourceTuteeId: "tutee-a",
          pairingId: "pairing-phys",
          tuteeId: "tutee-a",
          joinedAt: new Date("2026-10-01T00:00:00Z"),
          releasedAt,
        },
        releasedAt,
      ),
    );

    // Tutee A's agenda card shows only Mathematics; Tutee B's shows both subjects.
    const agendaA = await readSessionAgenda(
      db,
      { id: "user-tutee-a" },
      "tutee",
      NOW,
    );
    expect(
      agendaA.cohorts.find((c) => c.id === "cohort-1427"),
    ).toMatchObject({
      subjects: ["Mathematics"],
      pairingIds: ["pairing-math"],
    });
    const agendaB = await readSessionAgenda(
      db,
      { id: "user-tutee-b" },
      "tutee",
      NOW,
    );
    expect(
      agendaB.cohorts.find((c) => c.id === "cohort-1427"),
    ).toMatchObject({
      subjects: ["Mathematics", "Physics"],
      pairingIds: ["pairing-math", "pairing-phys"],
    });

    // Releasing tutee-a from pairing-phys bumps cohort.version so open forms detect drift.
    expect(
      await db.sessionPlanCohort.findUniqueOrThrow({
        where: { id: "cohort-1427" },
        select: { version: true },
      }),
    ).toEqual({ version: 2 });

    // sessionAttendanceContext scopes pairing-phys strictly to tutee-b.
    const ctx = await db.$transaction((tx) =>
      sessionAttendanceContext(
        tx,
        { id: "user-tutor-1", tutorId: "tutor-1" },
        "cohort-1427",
        2,
        NOW,
      ),
    );
    expect(ctx.assignments).toEqual([
      {
        pairingId: "pairing-math",
        subject: "Mathematics",
        primary: true,
        tuteeIds: ["tutee-a", "tutee-b"],
      },
      {
        pairingId: "pairing-phys",
        subject: "Physics",
        primary: false,
        tuteeIds: ["tutee-b"],
      },
    ]);

    // submitAttendance records tutee-a + tutee-b on pairing-math, and ONLY tutee-b on pairing-phys.
    const caller = makeTutorCaller("user-tutor-1", "tutor-1");
    await caller.tutor.submitAttendance({
      cohortId: "cohort-1427",
      expectedCohortVersion: 2,
      pairingId: "pairing-math",
      date: SESSION_DATE,
      startMin: 900,
      endMin: 945,
      tutorStatus: "PRESENT",
      tutees: [
        { tuteeId: "tutee-a", status: "PRESENT" },
        { tuteeId: "tutee-b", status: "PRESENT" },
      ],
      online: false,
      comments: "Partial release combined block",
      ratingPreparedness: 5,
      ratingParticipation: 5,
      ratingUnderstanding: 5,
      ratingBehavior: 5,
      ratingProgress: 5,
    });

    const saved = await db.session.findMany({
      where: { planningCohortId: "cohort-1427" },
      include: { tutees: { orderBy: { tuteeId: "asc" } } },
      orderBy: { pairingId: "asc" },
    });
    expect(saved).toHaveLength(2);
    expect(saved.find((s) => s.pairingId === "pairing-math")!.tutees.map((t) => t.tuteeId)).toEqual([
      "tutee-a",
      "tutee-b",
    ]);
    expect(saved.find((s) => s.pairingId === "pairing-phys")!.tutees.map((t) => t.tuteeId)).toEqual([
      "tutee-b",
    ]);
  });

  it("promotes the remaining secondary pairing when the primary pairing is emptied, and rejects cleanly with CONFLICT if all pairings are emptied", async () => {
    await seedCombinedPlan({ includePeerB: false });

    const releasedAt = new Date("2026-10-12T05:00:00Z");
    await db.pairingTutee.delete({
      where: {
        pairingId_tuteeId: { pairingId: "pairing-math", tuteeId: "tutee-a" },
      },
    });
    await db.$transaction((tx) =>
      syncContinuationPlanMembership(
        tx,
        {
          legacySourceTuteeId: "tutee-a",
          pairingId: "pairing-math",
          tuteeId: "tutee-a",
          joinedAt: new Date("2026-10-01T00:00:00Z"),
          releasedAt,
        },
        releasedAt,
      ),
    );

    // Releasing the primary pairing bumps cohort.version.
    expect(
      await db.sessionPlanCohort.findUniqueOrThrow({
        where: { id: "cohort-1427" },
        select: { version: true },
      }),
    ).toEqual({ version: 2 });

    // A stale attendance form still targeting the dropped primary pairing must be
    // rejected with CONFLICT and must never write a phantom Session row on pairing-math.
    const caller = makeTutorCaller("user-tutor-1", "tutor-1");
    await expect(
      caller.tutor.submitAttendance({
        cohortId: "cohort-1427",
        expectedCohortVersion: 1,
        pairingId: "pairing-math",
        date: SESSION_DATE,
        startMin: 900,
        endMin: 945,
        tutorStatus: "PRESENT",
        tutees: [{ tuteeId: "tutee-a", status: "PRESENT" }],
        online: false,
        comments: "Stale primary pairing submission",
        ratingPreparedness: 5,
        ratingParticipation: 5,
        ratingUnderstanding: 5,
        ratingBehavior: 5,
        ratingProgress: 5,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(await db.session.count()).toBe(0);

    const ctx = await db.$transaction((tx) =>
      sessionAttendanceContext(
        tx,
        { id: "user-tutor-1", tutorId: "tutor-1" },
        "cohort-1427",
        2,
        NOW,
      ),
    );
    expect(ctx).toMatchObject({
      primaryPairingId: "pairing-phys",
      pairingIds: ["pairing-phys"],
      tuteeIds: ["tutee-a"],
      warnings: [],
    });

    // If the remaining pairing is also released before startsAt while participant is
    // still SCHEDULED (e.g. direct membership release), sessionAttendanceContext fails
    // cleanly with CONFLICT instead of crashing on assignments[0]!.
    await db.sessionPlanContinuationMember.create({
      data: {
        planId: "plan-1427",
        pairingId: "pairing-phys",
        tuteeId: "tutee-a",
        sourceTuteeId: "tutee-a",
        joinedAt: new Date("2026-10-01T00:00:00Z"),
        releasedAt,
      },
    });
    await expect(
      db.$transaction((tx) =>
        sessionAttendanceContext(
          tx,
          { id: "user-tutor-1", tutorId: "tutor-1" },
          "cohort-1427",
          2,
          NOW,
        ),
      ),
    ).rejects.toMatchObject({ code: "CONFLICT" });
  });

  it("omits dropped subjects from event reminders and weekly schedule reminders", async () => {
    await seedCombinedPlan({ includePeerB: false });

    const releasedAt = new Date("2026-10-11T04:00:00Z");
    await db.pairingTutee.delete({
      where: {
        pairingId_tuteeId: { pairingId: "pairing-phys", tuteeId: "tutee-a" },
      },
    });
    await db.$transaction((tx) =>
      syncContinuationPlanMembership(
        tx,
        {
          legacySourceTuteeId: "tutee-a",
          pairingId: "pairing-phys",
          tuteeId: "tutee-a",
          joinedAt: new Date("2026-10-01T00:00:00Z"),
          releasedAt,
        },
        releasedAt,
      ),
    );

    // 1. Event reminders (60m before COHORT_STARTS_AT = NOW) omit Physics for tutor and tutee.
    await queueEventReminders(db, NOW);
    const deliveries = await db.emailDelivery.findMany({
      where: {
        userId: { in: ["user-tutor-1", "user-tutee-a"] },
        category: "reminder",
      },
      orderBy: { userId: "asc" },
    });
    expect(deliveries).toHaveLength(2);
    for (const delivery of deliveries) {
      const serialized = JSON.stringify(delivery.context);
      expect(serialized).toContain("Mathematics");
      expect(serialized).not.toContain("Physics");
    }

    // 2. Weekly schedule reminders (evaluated Sunday 16:00 Asia/Shanghai before Mon 2026-10-12) omit Physics.
    const sundayEval = new Date("2026-10-11T08:00:00Z");
    const window = currentWeeklyScheduleWindow(sundayEval, "Asia/Shanghai");
    expect(window).not.toBeNull();
    const tutorDigest = await evaluateWeeklyScheduleForUser(
      db,
      "user-tutor-1",
      window!,
      null,
      { readOnly: true },
      sundayEval,
    );
    const tuteeDigest = await evaluateWeeklyScheduleForUser(
      db,
      "user-tutee-a",
      window!,
      null,
      { readOnly: true },
      sundayEval,
    );
    expect(tutorDigest?.items.length).toBeGreaterThan(0);
    expect(tuteeDigest?.items.length).toBeGreaterThan(0);
    for (const item of [...(tutorDigest?.items ?? []), ...(tuteeDigest?.items ?? [])]) {
      expect(item.title).toContain("Mathematics");
      expect(item.title).not.toContain("Physics");
    }
  });

  it("excludes released pairings when computing SessionParticipantExecution.sourceSurveyIds during participation transfer", async () => {
    const { term } = await seedCombinedPlan({ includePeerB: false });

    const password = "Synthetic-transfer-1427!";
    const passwordHash = hashPasswordForTest(password);
    await db.person.create({ data: { id: "person-a" } });
    await db.tutee.update({
      where: { id: "tutee-a" },
      data: { personId: "person-a" },
    });
    await db.tutee.createMany({
      data: [
        {
          id: "tutee-exec",
          personId: "person-a",
          englishName: "Learner Alpha Canonical",
          status: "ACTIVE",
          intakeTermId: term.id,
        },
        {
          id: "tutee-phys-src",
          englishName: "Learner Physics Source",
          status: "ACTIVE",
          intakeTermId: term.id,
        },
      ],
    });
    await db.user.update({
      where: { id: "user-tutee-a" },
      data: { personId: "person-a", passwordHash },
    });
    await db.user.createMany({
      data: [
        {
          id: "user-tutee-exec",
          personId: "person-a",
          email: "tutee-exec-1427@example.test",
          name: "Learner Alpha Canonical",
          role: "STUDENT",
          studentId: "tutee-exec",
          tuteeMember: true,
          emailVerifiedAt: NOW,
          passwordHash,
        },
        {
          id: "user-reviewer-1427",
          email: "reviewer-1427@example.test",
          name: "Reviewer",
          role: "ADMIN",
          emailVerifiedAt: NOW,
          passwordHash,
        },
      ],
    });
    await db.studentSurvey.createMany({
      data: [
        {
          id: "survey-math",
          email: "tuteea-1427@example.test",
          intakeTermId: term.id,
          payload: {},
          policyRevision: "rev-1",
          policySnapshot: [],
          tokenHash: "tok-survey-math-1427",
          expiresAt: new Date("2026-12-31T00:00:00Z"),
          confirmedAt: NOW,
          tuteeId: "tutee-a",
          state: "OPEN",
        },
        {
          id: "survey-phys",
          email: "tutee-phys-src-1427@example.test",
          intakeTermId: term.id,
          payload: {},
          policyRevision: "rev-1",
          policySnapshot: [],
          tokenHash: "tok-survey-phys-1427",
          expiresAt: new Date("2026-12-31T00:00:00Z"),
          confirmedAt: NOW,
          tuteeId: "tutee-phys-src",
          state: "OPEN",
        },
      ],
    });
    await db.studentRequestExecutionAssignment.createMany({
      data: [
        {
          surveyId: "survey-math",
          pairingId: "pairing-math",
          tuteeId: "tutee-a",
          sourceTuteeId: "tutee-a",
        },
        {
          surveyId: "survey-phys",
          pairingId: "pairing-phys",
          tuteeId: "tutee-a",
          sourceTuteeId: "tutee-phys-src",
        },
      ],
    });

    // Release tutee-a from pairing-phys on the published plan.
    const releasedAt = new Date("2026-10-12T05:00:00Z");
    await db.pairingTutee.delete({
      where: {
        pairingId_tuteeId: { pairingId: "pairing-phys", tuteeId: "tutee-a" },
      },
    });
    await db.$transaction((tx) =>
      syncContinuationPlanMembership(
        tx,
        {
          legacySourceTuteeId: "tutee-a",
          pairingId: "pairing-phys",
          tuteeId: "tutee-a",
          joinedAt: new Date("2026-10-01T00:00:00Z"),
          releasedAt,
        },
        releasedAt,
      ),
    );

    const selection = {
      personId: "person-a",
      retainedUserId: "user-tutee-exec",
      activeTutorId: null,
      activeTuteeId: "tutee-exec",
      tutorIds: [],
      tuteeIds: ["tutee-a", "tutee-exec"],
      acknowledgeHistoryAccessCorrection: true,
    };
    const preview = await previewPersonParticipationTransfer(db, selection);
    await transferPersonParticipation(db, "user-reviewer-1427", {
      ...selection,
      fingerprint: preview.fingerprint,
      operationId: randomUUID(),
      reason: "Consolidate learner profile after partial subject release",
      acknowledged: true,
      confirmPassword: password,
    });

    const participant = await db.sessionPlanParticipant.findFirstOrThrow({
      where: { planId: "plan-1427", tuteeId: "tutee-a" },
    });
    const participantExec =
      await db.sessionParticipantExecution.findUniqueOrThrow({
        where: { participantId: participant.id },
      });
    expect(participantExec.tuteeId).toBe("tutee-exec");
    expect(participantExec.sourceSurveyIds).toEqual(["survey-math"]);
  });

  it("preserves already-started lessons when a pairing release occurs after cohort.startsAt", async () => {
    await seedCombinedPlan({ includePeerB: false });

    // Release happens AFTER cohort.startsAt (15:00 Asia/Shanghai -> 07:00Z).
    const afterStart = new Date("2026-10-12T08:00:00Z");
    vi.setSystemTime(afterStart);
    await db.pairingTutee.delete({
      where: {
        pairingId_tuteeId: { pairingId: "pairing-phys", tuteeId: "tutee-a" },
      },
    });
    await db.$transaction((tx) =>
      syncContinuationPlanMembership(
        tx,
        {
          legacySourceTuteeId: "tutee-a",
          pairingId: "pairing-phys",
          tuteeId: "tutee-a",
          joinedAt: new Date("2026-10-01T00:00:00Z"),
          releasedAt: afterStart,
        },
        afterStart,
      ),
    );

    // Because the lesson had already started before the release, both pairings remain
    // on sessionAttendanceContext for that started lesson.
    const ctx = await db.$transaction((tx) =>
      sessionAttendanceContext(
        tx,
        { id: "user-tutor-1", tutorId: "tutor-1" },
        "cohort-1427",
        1,
        afterStart,
      ),
    );
    expect(ctx.pairingIds).toEqual(["pairing-math", "pairing-phys"]);
  });

  it("emits the actually dropped subject on release-cancellation and stale-request notices for combined-group and solo sequential drops", async () => {
    // 1. Combined group: P1 Mathematics [tutee-a] + P2 Physics [tutee-b].
    // Dropping tutee-a from Mathematics while tutee-b remains in Physics must label
    // tutee-a's cancellation notice and stale-request notice "Mathematics", NOT "Physics".
    const { term, room, slot } = await seedCombinedPlan({ includePeerB: true });
    // Narrow each pairing to a distinct learner: pairing-math -> [tutee-a], pairing-phys -> [tutee-b].
    await db.pairingTutee.delete({
      where: {
        pairingId_tuteeId: { pairingId: "pairing-math", tuteeId: "tutee-b" },
      },
    });
    await db.pairingTutee.delete({
      where: {
        pairingId_tuteeId: { pairingId: "pairing-phys", tuteeId: "tutee-a" },
      },
    });
    await db.sessionPlanAssignment.update({
      where: {
        planId_pairingId: { planId: "plan-1427", pairingId: "pairing-math" },
      },
      data: { tuteeIds: ["tutee-a"] },
    });
    await db.sessionPlanAssignment.update({
      where: {
        planId_pairingId: { planId: "plan-1427", pairingId: "pairing-phys" },
      },
      data: { tuteeIds: ["tutee-b"] },
    });

    // Open a pending scope:ONE reschedule request for tutee-a before release.
    const reqA = await proposeSession(
      db,
      { id: "user-tutor-1", tutorId: "tutor-1" },
      {
        cohortId: "cohort-1427",
        expectedVersion: 1,
        clientKey: randomUUID(),
        scope: "ONE",
        tuteeId: "tutee-a",
        kind: "RESCHEDULE",
        date: "2026-10-14",
        startMin: 900,
        online: true,
      },
    );

    const releasedAt = new Date("2026-10-12T05:00:00Z");
    await db.pairingTutee.delete({
      where: {
        pairingId_tuteeId: { pairingId: "pairing-math", tuteeId: "tutee-a" },
      },
    });
    await db.$transaction((tx) =>
      syncContinuationPlanMembership(
        tx,
        {
          legacySourceTuteeId: "tutee-a",
          pairingId: "pairing-math",
          tuteeId: "tutee-a",
          joinedAt: new Date("2026-10-01T00:00:00Z"),
          releasedAt,
        },
        releasedAt,
      ),
    );

    const cancelNotices = await db.sessionNotice.findMany({
      where: { event: "cancelled" },
      select: { recipientUserId: true, context: true },
    });
    expect(cancelNotices.length).toBeGreaterThan(0);
    for (const row of cancelNotices) {
      expect(row.context).toMatchObject({ subjectLabel: "Mathematics" });
    }

    const staleNotices = await db.sessionNotice.findMany({
      where: { requestId: reqA.id, event: "stale" },
      select: { recipientUserId: true, context: true },
    });
    expect(staleNotices.length).toBeGreaterThan(0);
    for (const row of staleNotices) {
      expect(row.context).toMatchObject({ subjectLabel: "Mathematics" });
    }

    // 2. Solo sequential drop on a fresh plan: tutee-a drops Mathematics first, then drops Physics.
    // The final cancellation notice must say "Physics", NOT "Mathematics / Physics".
    const soloGroup = await db.pairingGroup.create({
      data: {
        id: "group-solo-seq",
        tutorId: "tutor-1",
        termId: term.id,
        primaryPairingId: "pairing-solo-math",
      },
    });
    await db.pairing.createMany({
      data: [
        {
          id: "pairing-solo-math",
          tutorId: "tutor-1",
          termId: term.id,
          groupId: soloGroup.id,
          subject: "Mathematics",
          dayOfWeek: 2,
          startMin: 900,
          endMin: 945,
          timeSlotId: slot.id,
          roomId: room.id,
          scheduleConfirmed: true,
        },
        {
          id: "pairing-solo-phys",
          tutorId: "tutor-1",
          termId: term.id,
          groupId: soloGroup.id,
          subject: "Physics",
          dayOfWeek: 2,
          startMin: 900,
          endMin: 945,
          timeSlotId: slot.id,
          roomId: room.id,
          scheduleConfirmed: true,
        },
      ],
    });
    await db.pairingTutee.createMany({
      data: [
        { pairingId: "pairing-solo-math", tuteeId: "tutee-a" },
        { pairingId: "pairing-solo-phys", tuteeId: "tutee-a" },
      ],
    });
    const soloPlan = await db.sessionPlan.create({
      data: {
        id: "plan-solo-seq",
        generationKey: "regular:group-solo-seq:2026-10-13",
        tutorId: "tutor-1",
        termId: term.id,
        originalDate: "2026-10-13",
        timeZone: "Asia/Shanghai",
        kind: "REGULAR",
        sourceFingerprint: "fp-solo-seq",
        assignments: {
          create: [
            {
              pairingId: "pairing-solo-math",
              subject: "Mathematics",
              tuteeIds: ["tutee-a"],
              primary: true,
            },
            {
              pairingId: "pairing-solo-phys",
              subject: "Physics",
              tuteeIds: ["tutee-a"],
              primary: false,
            },
          ],
        },
      },
    });
    await db.sessionPlanCohort.create({
      data: {
        id: "cohort-solo-seq",
        planId: soloPlan.id,
        date: "2026-10-13",
        startMin: 900,
        endMin: 945,
        startsAt: new Date("2026-10-13T07:00:00Z"),
        endsAt: new Date("2026-10-13T07:45:00Z"),
        roomId: room.id,
        online: false,
        status: "SCHEDULED",
      },
    });
    await db.sessionPlanParticipant.create({
      data: {
        planId: soloPlan.id,
        tuteeId: "tutee-a",
        cohortId: "cohort-solo-seq",
        status: "SCHEDULED",
      },
    });
    await db.sessionNotice.deleteMany();

    // Drop Mathematics first (tutee-a stays scheduled for Physics).
    await db.pairingTutee.delete({
      where: {
        pairingId_tuteeId: {
          pairingId: "pairing-solo-math",
          tuteeId: "tutee-a",
        },
      },
    });
    await db.$transaction((tx) =>
      syncContinuationPlanMembership(
        tx,
        {
          legacySourceTuteeId: "tutee-a",
          pairingId: "pairing-solo-math",
          tuteeId: "tutee-a",
          joinedAt: new Date("2026-10-01T00:00:00Z"),
          releasedAt: new Date("2026-10-12T05:00:00Z"),
        },
        new Date("2026-10-12T05:00:00Z"),
      ),
    );
    // Drop Physics second -> final cancellation notice must say "Physics" only.
    await db.pairingTutee.delete({
      where: {
        pairingId_tuteeId: {
          pairingId: "pairing-solo-phys",
          tuteeId: "tutee-a",
        },
      },
    });
    await db.$transaction((tx) =>
      syncContinuationPlanMembership(
        tx,
        {
          legacySourceTuteeId: "tutee-a",
          pairingId: "pairing-solo-phys",
          tuteeId: "tutee-a",
          joinedAt: new Date("2026-10-01T00:00:00Z"),
          releasedAt: new Date("2026-10-12T05:30:00Z"),
        },
        new Date("2026-10-12T05:30:00Z"),
      ),
    );

    const soloCancelNotices = await db.sessionNotice.findMany({
      where: { event: "cancelled" },
      select: { context: true },
    });
    expect(soloCancelNotices.length).toBeGreaterThan(0);
    for (const row of soloCancelNotices) {
      expect(row.context).toMatchObject({ subjectLabel: "Physics" });
    }
  });

  it("promotes the surviving EXTRA assignment to primary and filters SessionPlanExecution.assignments when the original primary pairing was released", async () => {
    await seedCombinedPlan({ includePeerB: false });

    // Attach a SessionPlanExecution covering both source pairings before releasing primary pairing-math.
    await db.sessionPlanExecution.create({
      data: {
        planId: "plan-1427",
        tutorId: "tutor-1",
        receiptId: "rcpt-extra-exec-1427",
        assignments: [
          { sourcePairingId: "pairing-math", targetPairingId: "pairing-math" },
          { sourcePairingId: "pairing-phys", targetPairingId: "pairing-phys" },
        ],
      },
    });

    const releasedAt = new Date("2026-10-12T05:00:00Z");
    await db.pairingTutee.delete({
      where: {
        pairingId_tuteeId: { pairingId: "pairing-math", tuteeId: "tutee-a" },
      },
    });
    await db.$transaction((tx) =>
      syncContinuationPlanMembership(
        tx,
        {
          legacySourceTuteeId: "tutee-a",
          pairingId: "pairing-math",
          tuteeId: "tutee-a",
          joinedAt: new Date("2026-10-01T00:00:00Z"),
          releasedAt,
        },
        releasedAt,
      ),
    );

    const req = await proposeSession(
      db,
      { id: "user-tutor-1", tutorId: "tutor-1" },
      {
        cohortId: "cohort-1427",
        expectedVersion: 2,
        clientKey: randomUUID(),
        scope: "ALL",
        kind: "EXTRA",
        date: "2026-10-14",
        startMin: 900,
        online: true,
      },
    );
    const pending = await db.sessionPlanningRequest.findUniqueOrThrow({
      where: { id: req.id },
    });
    await respondSession(
      db,
      { id: "user-tutee-a" },
      {
        requestId: pending.id,
        offerId: pending.currentOfferId!,
        expectedVersion: pending.version,
        clientKey: randomUUID(),
        decision: "ACCEPT",
      },
    );

    const extraPlan = await db.sessionPlan.findFirstOrThrow({
      where: { kind: "EXTRA" },
      include: { assignments: true },
    });
    expect(extraPlan.assignments).toHaveLength(1);
    expect(extraPlan.assignments[0]).toMatchObject({
      pairingId: "pairing-phys",
      subject: "Physics",
      primary: true,
      tuteeIds: ["tutee-a"],
    });

    const extraExec = await db.sessionPlanExecution.findUniqueOrThrow({
      where: { planId: extraPlan.id },
    });
    expect(extraExec.assignments).toEqual([
      { sourcePairingId: "pairing-phys", targetPairingId: "pairing-phys" },
    ]);
  });

  it("preserves early-recorded subjects in agenda history when a pairing is released after early recording but before cohort.startsAt", async () => {
    await seedCombinedPlan({ includePeerB: false });

    // Record attendance early at 14:00 (06:00Z) before cohort.startsAt at 15:00 (07:00Z).
    const caller = makeTutorCaller("user-tutor-1", "tutor-1");
    await caller.tutor.submitAttendance({
      cohortId: "cohort-1427",
      expectedCohortVersion: 1,
      pairingId: "pairing-math",
      date: SESSION_DATE,
      startMin: 900,
      endMin: 945,
      tutorStatus: "PRESENT",
      tutees: [{ tuteeId: "tutee-a", status: "PRESENT" }],
      online: false,
      comments: "Early recorded combined lesson",
      ratingPreparedness: 5,
      ratingParticipation: 5,
      ratingUnderstanding: 5,
      ratingBehavior: 5,
      ratingProgress: 5,
    });

    // Align DB-generated createdAt with fake clock NOW (06:00Z, before 07:00Z startsAt)
    // since Postgres @default(now()) uses wall-clock time instead of Vitest fake timers.
    await db.session.updateMany({
      where: { planningCohortId: "cohort-1427" },
      data: { createdAt: NOW },
    });

    // Release pairing-phys at 14:30 (06:30Z) — after recording (06:00Z) but still before startsAt (07:00Z).
    const releasedAfterRecording = new Date("2026-10-12T06:30:00Z");
    vi.setSystemTime(releasedAfterRecording);
    await db.pairingTutee.delete({
      where: {
        pairingId_tuteeId: { pairingId: "pairing-phys", tuteeId: "tutee-a" },
      },
    });
    await db.$transaction((tx) =>
      syncContinuationPlanMembership(
        tx,
        {
          legacySourceTuteeId: "tutee-a",
          pairingId: "pairing-phys",
          tuteeId: "tutee-a",
          joinedAt: new Date("2026-10-01T00:00:00Z"),
          releasedAt: releasedAfterRecording,
        },
        releasedAfterRecording,
      ),
    );

    const agenda = await readSessionAgenda(
      db,
      { id: "user-tutor-1", tutorId: "tutor-1" },
      "tutor",
      releasedAfterRecording,
    );
    const recordedCard = agenda.cohorts.find((c) => c.id === "cohort-1427");
    expect(recordedCard).toMatchObject({
      status: "RECORDED",
      subjects: ["Mathematics", "Physics"],
      pairingIds: ["pairing-math", "pairing-phys"],
    });
  });
});
