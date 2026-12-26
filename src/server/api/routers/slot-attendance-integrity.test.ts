import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Session } from "next-auth";

vi.mock("~/server/auth", () => ({ auth: async () => null }));

import { db } from "~/server/db";
import { createCaller } from "~/server/api/root";
import { currentPolicy } from "~/server/policy-acceptance";
import { assertIsolatedTestDatabase } from "~/test/database-guard";
import { lockAttendanceSchedule } from "~/server/attendance-schedule";
import { lockPlannedRoomSchedule } from "~/server/room-bookings";
import * as flags from "~/server/crew/flags";
import { importedRecordKey } from "~/server/imported-records";
import { resetTestDatabase } from "~/test/db-reset";

assertIsolatedTestDatabase(process.env.DATABASE_URL);
const date = new Date("2026-01-05T00:00:00Z");
const slotId = "integrity-slot";
const otherSlotId = "integrity-other-slot";
const tutorId = "integrity-tutor";
const pairingId = "integrity-pairing";
const tuteeId = "integrity-student";

function caller(role: Session["role"] = "HEAD") {
  return createCaller({
    db,
    headers: new Headers(),
    session: {
      user: {
        id: role === "HEAD" ? "integrity-head" : "integrity-user",
        name: "Integrity actor",
      },
      role,
      tutorId: role === "TUTOR" ? tutorId : null,
      expires: new Date(Date.now() + 60_000).toISOString(),
    },
  });
}
const editSlot = (startMin = 900, endMin = 990) =>
  caller().admin.updateTimeSlot({
    id: slotId,
    label: "Updated slot",
    dayOfWeek: 1,
    startMin,
    endMin,
    active: true,
  });
const sessionData = (
  id: string,
  startMin = 900,
  endMin = 960,
  stampedSlot: string | null = slotId,
) => ({
  id,
  tutorId,
  pairingId,
  timeSlotId: stampedSlot,
  date,
  month: "2026-01",
  schoolYear: "26-27",
  quarter: "Q1" as const,
  startMin,
  endMin,
  durationMin: endMin - startMin,
  shFactor: 2,
  shCount: (endMin - startMin) / 30,
  tutorStatus: "PRESENT" as const,
  comments: "Original evidence",
  online: true,
  tutees: { create: { tuteeId, status: "PRESENT" as const } },
});
async function session(
  id = "primary",
  startMin = 900,
  endMin = 960,
  stampedSlot: string | null = slotId,
) {
  return db.session.create({
    data: sessionData(id, startMin, endMin, stampedSlot),
  });
}
async function snapshot() {
  return {
    slot: await db.timeSlot.findUnique({ where: { id: slotId } }),
    pairing: await db.pairing.findUnique({ where: { id: pairingId } }),
    sessions: await db.session.findMany({ orderBy: { id: "asc" } }),
    flags: await db.sessionFlag.findMany(),
    adjustments: await db.serviceHourAdjustment.findMany(),
    // Failed attempts persist independently; no applied evidence may survive rollback.
    audits: await db.auditLog.count({ where: { kind: { not: "ATTEMPT" } } }),
    notifications: await db.notification.count(),
  };
}

beforeEach(async () => {
  await resetTestDatabase(db);
  await db.term.create({
    data: {
      id: "integrity-term",
      schoolYear: "26-27",
      quarter: "Q1",
      name: "Integrity term",
      active: true,
    },
  });
  await db.tutor.create({
    data: { id: tutorId, englishName: "Integrity tutor", status: "ACTIVE" },
  });
  await db.user.createMany({
    data: [
      { emailVerifiedAt: new Date(),
        id: "integrity-head",
        email: "integrity-head@example.test",
        role: "HEAD",
      },
      { emailVerifiedAt: new Date(),
        id: "integrity-user",
        email: "integrity-user@example.test",
        role: "TUTOR",
        tutorId,
      },
    ],
  });
  await db.tutee.create({
    data: { id: tuteeId, englishName: "Integrity student", status: "ACTIVE" },
  });
  await db.timeSlot.createMany({
    data: [
      {
        id: slotId,
        label: "Original slot",
        dayOfWeek: 1,
        startMin: 900,
        endMin: 960,
      },
      {
        id: otherSlotId,
        label: "Other slot",
        dayOfWeek: 1,
        startMin: 960,
        endMin: 1020,
      },
    ],
  });
  await db.pairing.create({
    data: {
      scheduleConfirmed: true,
      id: pairingId,
      tutorId,
      termId: "integrity-term",
      subject: "Integrity subject",
      timeSlotId: slotId,
      dayOfWeek: 1,
      startMin: 900,
      endMin: 960,
      tutees: { create: { tuteeId } },
    },
  });
  await db.policyDocument.create({
    data: {
      slug: "tutor-policy",
      locale: "en",
      title: "Test",
      body: "Test policy",
      version: "1",
    },
  });
  const policy = await currentPolicy(db, "tutor-policy");
  await db.policyAcceptance.create({
    data: {
      userId: "integrity-user",
      slug: "tutor-policy",
      revision: policy.revision,
      snapshot: policy.documents,
      signature: "Integrity tutor",
    },
  });
});
afterEach(() => vi.restoreAllMocks());
afterAll(async () => {
  await db.$disconnect();
});

it("slot propagation rejects overlap with another block and rolls back every changed record", async () => {
  await session();
  await session("other", 960, 1020, null);
  const before = await snapshot();
  await expect(editSlot(900, 990)).rejects.toMatchObject({ code: "CONFLICT" });
  expect(await snapshot()).toEqual(before);
});

it("catalogue clock edits preserve an imported attendance block and its stored credit", async () => {
  await session();
  await db.importedRecordProvenance.create({
    data: { entity: "Session", recordId: "primary" },
  });
  const before = await db.session.findUniqueOrThrow({
    where: { id: "primary" },
  });
  expect(await editSlot()).toMatchObject({
    updatedSessions: 0,
    updatedPairings: 1,
  });
  expect(
    await db.session.findUniqueOrThrow({ where: { id: "primary" } }),
  ).toEqual(before);
  expect(
    await db.notification.count({
      where: { title: "Catalogue change updated historical attendance" },
    }),
  ).toBe(0);
});

it.each(["Session", "SessionTutee"])(
  "an imported merged sibling %s freezes its whole block while native history still propagates",
  async (entity) => {
    await db.session.create({
      data: { ...sessionData("primary"), mergeGroupId: "primary" },
    });
    await db.session.create({
      data: {
        ...sessionData("sibling", 900, 960, otherSlotId),
        mergeGroupId: "primary",
        shFactor: 0,
        shCount: 0,
      },
    });
    await db.importedRecordProvenance.create({
      data: {
        entity,
        recordId:
          entity === "Session"
            ? "sibling"
            : importedRecordKey({ sessionId: "sibling", tuteeId }, [
                "sessionId",
                "tuteeId",
              ]),
      },
    });
    await db.session.create({
      data: {
        ...sessionData("native"),
        date: new Date("2026-01-06T00:00:00Z"),
      },
    });
    const before = await db.session.findMany({
      where: { mergeGroupId: "primary" },
      orderBy: { id: "asc" },
    });
    expect(await editSlot()).toMatchObject({ updatedSessions: 1 });
    expect(
      await db.session.findMany({
        where: { mergeGroupId: "primary" },
        orderBy: { id: "asc" },
      }),
    ).toEqual(before);
    expect(
      await db.session.findUniqueOrThrow({ where: { id: "native" } }),
    ).toMatchObject({ endMin: 990, durationMin: 90, shCount: 3 });
  },
);

it("slot propagation checks collisions between two separately submitted blocks linked to the same slot", async () => {
  await session();
  await session("extra", 1020, 1080);
  const before = await snapshot();
  await expect(editSlot(900, 990)).rejects.toMatchObject({ code: "CONFLICT" });
  expect(await snapshot()).toEqual(before);
});

it.each(["primary", "sibling"])(
  "editing the slot linked only by a merged %s updates the entire block and credits once",
  async (linkedRow) => {
    await db.session.create({
      data: {
        ...sessionData(
          "primary",
          900,
          960,
          linkedRow === "primary" ? slotId : otherSlotId,
        ),
        mergeGroupId: "primary",
      },
    });
    await db.session.create({
      data: {
        ...sessionData(
          "sibling",
          900,
          960,
          linkedRow === "sibling" ? slotId : otherSlotId,
        ),
        mergeGroupId: "primary",
        shFactor: 0,
        shCount: 0,
      },
    });
    await session("adjacent", 990, 1050, null);
    expect(await editSlot()).toMatchObject({
      updatedSessions: 2,
      updatedPairings: 1,
    });
    const rows = await db.session.findMany({
      where: { mergeGroupId: "primary" },
      orderBy: { id: "asc" },
    });
    expect(
      rows.every(
        (row) =>
          row.startMin === 900 && row.endMin === 990 && row.durationMin === 90,
      ),
    ).toBe(true);
    expect(rows.map((row) => row.shCount)).toEqual([3, 0]);
    expect(rows.map((row) => row.timeSlotId)).toEqual(
      linkedRow === "primary" ? [slotId, otherSlotId] : [otherSlotId, slotId],
    );
    expect(
      await db.session.findUniqueOrThrow({ where: { id: "adjacent" } }),
    ).toMatchObject({ startMin: 990, endMin: 1050 });
  },
);

it("historical propagation retains dates and permits the same interval on different days or tutors", async () => {
  await session();
  await db.term.update({
    where: { id: "integrity-term" },
    data: { active: false },
  });
  await db.session.create({
    data: {
      ...sessionData("another-day", 930, 990, null),
      date: new Date("2026-01-06T00:00:00Z"),
    },
  });
  await db.tutor.create({ data: { id: "other-tutor", englishName: "Other" } });
  await db.session.create({
    data: {
      ...sessionData("another-tutor", 930, 990, null),
      tutorId: "other-tutor",
    },
  });
  await editSlot(930, 990);
  expect(
    await db.session.findUniqueOrThrow({ where: { id: "primary" } }),
  ).toMatchObject({ date, startMin: 930, endMin: 990 });
});

async function reviewedFlag(state: "PENALIZED" | "DISMISSED" = "PENALIZED") {
  const room = await db.room.create({ data: { name: "Observed room" } });
  await db.session.create({
    data: { ...sessionData("primary"), online: false, actualRoomId: room.id },
  });
  await db.patrol.create({
    data: {
      crewUserId: "integrity-head",
      hours: 0.5,
      observations: {
        create: {
          roomId: room.id,
          headcount: "ZERO",
          observedAt: new Date("2026-01-05T15:30:00+08:00"),
        },
      },
    },
  });
  const flag = await db.sessionFlag.create({
    data: {
      sessionId: "primary",
      tutorId,
      expected: 1,
      observed: 0,
      state,
      resolvedAt: new Date(),
      resolvedById: "integrity-head",
      decisionNote: "Reviewed old window",
    },
  });
  if (state === "PENALIZED")
    await db.serviceHourAdjustment.create({
      data: {
        id: `flag:${flag.id}`,
        tutorId,
        type: "PUNISHMENT",
        amount: 0.5,
        month: "2026-01",
        schoolYear: "26-27",
        quarter: "Q1",
        reason: "Old flag deduction",
      },
    });
  return flag;
}

it("changed attendance windows withdraw obsolete flags and deductions while preserving review evidence", async () => {
  const flag = await reviewedFlag();
  await db.serviceHourAdjustment.create({
    data: {
      id: "unrelated-adjustment",
      tutorId,
      type: "PUNISHMENT",
      amount: 1,
      month: "2026-01",
      schoolYear: "26-27",
      quarter: "Q1",
      reason: "Separate reviewed incident",
    },
  });
  await editSlot(1020, 1080);
  expect(await db.sessionFlag.count()).toBe(0);
  expect(
    await db.serviceHourAdjustment.findMany({
      select: { id: true, amount: true },
    }),
  ).toEqual([{ id: "unrelated-adjustment", amount: 1 }]);
  const audit = await db.auditLog.findFirstOrThrow({
    where: { entity: "TimeSlot", entityId: slotId },
  });
  expect(audit.details).toMatchObject({
    previousFlags: [
      expect.objectContaining({
        id: flag.id,
        state: "PENALIZED",
        decisionNote: "Reviewed old window",
      }),
    ],
    removedFlagAdjustments: [
      expect.objectContaining({ id: `flag:${flag.id}`, amount: 0.5 }),
    ],
  });
  expect(
    await db.notification.count({
      where: { userId: "integrity-head", link: "/admin/audit" },
    }),
  ).toBe(1);
});

it("a changed window with continuing crew discrepancy reopens an earlier dismissal", async () => {
  const flag = await reviewedFlag("DISMISSED");
  await editSlot(900, 990);
  expect(
    await db.sessionFlag.findUniqueOrThrow({ where: { id: flag.id } }),
  ).toMatchObject({ state: "PENDING", resolvedAt: null, decisionNote: null });
});

it("weekday-only and label edits preserve actual attendance and reviewed penalties", async () => {
  await reviewedFlag();
  const before = await snapshot();
  const result = await caller().admin.updateTimeSlot({
    id: slotId,
    label: "Thursday slot",
    dayOfWeek: 4,
    startMin: 900,
    endMin: 960,
    active: true,
  });
  expect(result.updatedSessions).toBe(0);
  const after = await snapshot();
  expect(after.sessions).toEqual(before.sessions);
  expect(after.flags).toEqual(before.flags);
  expect(after.adjustments).toEqual(before.adjustments);
});

it("planned room conflicts still roll back catalogue, pairing and historical updates", async () => {
  await session();
  const room = await db.room.create({ data: { name: "Shared room" } });
  await db.pairing.update({
    where: { id: pairingId },
    data: { roomId: room.id },
  });
  await db.roomUnavailability.create({
    data: { roomId: room.id, dayOfWeek: 1, startMin: 960, endMin: 1020 },
  });
  const before = await snapshot();
  await expect(editSlot()).rejects.toMatchObject({ code: "CONFLICT" });
  expect(await snapshot()).toEqual(before);
});

it("flag reconciliation failure rolls back propagated hours, slot, review and audit", async () => {
  await reviewedFlag();
  const before = await snapshot();
  vi.spyOn(flags, "reconsiderSessionFlag").mockRejectedValueOnce(
    new Error("Synthetic reconciliation failure"),
  );
  await expect(editSlot()).rejects.toThrow("Synthetic reconciliation failure");
  expect(await snapshot()).toEqual(before);
});

function signal() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
async function waitForLock(mode: "ShareLock" | "ExclusiveLock") {
  await vi.waitFor(
    async () => {
      const blocked = await db.$queryRaw<{ count: bigint }[]>`
        SELECT count(*) FROM pg_locks l
        JOIN pg_stat_activity a ON a.pid = l.pid
        WHERE l.locktype='advisory' AND l.granted=false AND l.mode=${mode}
          AND a.datname = current_database()`;
      expect(Number(blocked[0]?.count)).toBeGreaterThan(0);
    },
    { timeout: 3000, interval: 20 },
  );
}

it("slot propagation waits for an in-flight attendance writer and validates its committed session", async () => {
  await session();
  const entered = signal();
  const release = signal();
  const writer = db.$transaction(async (tx) => {
    await lockAttendanceSchedule(tx);
    entered.resolve();
    await release.promise;
    await tx.session.create({
      data: sessionData("new-overlap", 960, 1020, null),
    });
  });
  await entered.promise;
  const editing = editSlot().then(
    () => null,
    (error: unknown) => error,
  );
  try {
    await waitForLock("ExclusiveLock");
  } finally {
    release.resolve();
  }
  await writer;
  expect(await editing).toMatchObject({ code: "CONFLICT" });
  expect(
    await db.timeSlot.findUniqueOrThrow({ where: { id: slotId } }),
  ).toMatchObject({ endMin: 960 });
  expect(await db.session.count()).toBe(2);
});

async function correctionInput() {
  const saved = await db.session.findUniqueOrThrow({
    where: { id: "primary" },
  });
  return {
    id: saved.id,
    expectedUpdatedAt: saved.updatedAt,
    reason: "Correct recorded time",
    date,
    startMin: 900,
    endMin: 960,
    tutorStatus: "PRESENT" as const,
    tutorAbsentReason: null,
    comments: "Correction",
    online: true,
    actualRoomId: null,
    ratingPreparedness: 4,
    ratingParticipation: 4,
    ratingUnderstanding: 4,
    ratingBehavior: 4,
    ratingProgress: 4,
    tutees: [{ tuteeId, status: "PRESENT" as const, absenceReason: null }],
  };
}

it.each(["submit", "correct"] as const)(
  "a concurrent %s waits for catalogue propagation and rechecks saved attendance",
  async (kind) => {
    await session();
    const correction = await correctionInput();
    const entered = signal();
    const release = signal();
    const roomWriter = db.$transaction(async (tx) => {
      await lockPlannedRoomSchedule(tx);
      entered.resolve();
      await release.promise;
    });
    await entered.promise;
    const editing = editSlot(900, 1020);
    let attempted: Promise<unknown> | undefined;
    try {
      await waitForLock("ExclusiveLock");
      const input = {
        pairingId,
        date,
        tutorStatus: "EXTRA" as const,
        startMin: 960,
        endMin: 1020,
        tutees: [{ tuteeId, status: "PRESENT" as const }],
        comments: "Concurrent actual attendance",
        ratingPreparedness: 4,
        ratingParticipation: 4,
        ratingUnderstanding: 4,
        ratingBehavior: 4,
        ratingProgress: 4,
      };
      attempted = (
        kind === "submit"
          ? caller("TUTOR").tutor.submitAttendance(input)
          : caller().corrections.correctAttendance(correction)
      ).then(
        () => null,
        (error: unknown) => error,
      );
      await waitForLock("ShareLock");
    } finally {
      release.resolve();
    }
    await roomWriter;
    await editing;
    if (kind === "correct") {
      expect(await attempted).toMatchObject({ code: "CONFLICT" });
      expect(await db.session.count()).toBe(1);
    } else {
      // Submitting attendance after waiting for catalogue propagation detects the
      // new overlap and holds the submitted session at 0 hours pending admin review.
      expect(await attempted).toBeNull();
      expect(await db.session.count()).toBe(2);
      const flagged = await db.sessionFlag.findFirstOrThrow({
        where: { state: "PENDING" },
        include: { session: true },
      });
      expect(flagged.expected).toBe(-1);
      expect(flagged.session.shFactor).toBe(0);
      expect(flagged.session.shCount).toBe(0);
    }
    expect(
      await db.session.findUniqueOrThrow({ where: { id: "primary" } }),
    ).toMatchObject({ endMin: 1020, shCount: 4 });
  },
);

it("attendance flags stale catalogue defaults read before a waiting slot edit and holds hours at 0", async () => {
  const entered = signal();
  const release = signal();
  const roomWriter = db.$transaction(async (tx) => {
    await lockPlannedRoomSchedule(tx);
    entered.resolve();
    await release.promise;
  });
  await entered.promise;
  const editing = editSlot(900, 1020);
  let attempted: Promise<unknown> | undefined;
  try {
    await waitForLock("ExclusiveLock");
    attempted = caller("TUTOR")
      .tutor.submitAttendance({
        pairingId,
        date,
        tutorStatus: "PRESENT",
        tutees: [{ tuteeId, status: "PRESENT" }],
        comments: "Uses scheduled defaults",
        ratingPreparedness: 4,
        ratingParticipation: 4,
        ratingUnderstanding: 4,
        ratingBehavior: 4,
        ratingProgress: 4,
      })
      .then(
        () => null,
        (error: unknown) => error,
      );
    await waitForLock("ShareLock");
  } finally {
    release.resolve();
  }
  await roomWriter;
  await editing;
  expect(await attempted).toBeNull();
  const saved = await db.session.findFirstOrThrow();
  expect(saved.shFactor).toBe(0);
  expect(saved.shCount).toBe(0);
  const flag = await db.sessionFlag.findUniqueOrThrow({
    where: { sessionId: saved.id },
  });
  expect(flag.state).toBe("PENDING");
  expect(flag.expected).toBe(-1);
});

async function coordinatorCaller() {
  await db.user.create({
    data: { emailVerifiedAt: new Date(),
      id: "integrity-coordinator",
      email: "integrity-coordinator@example.test",
      role: "COORDINATOR",
    },
  });
  return createCaller({
    db,
    headers: new Headers(),
    session: {
      user: { id: "integrity-coordinator" },
      role: "COORDINATOR",
      tutorId: null,
      expires: new Date(Date.now() + 60_000).toISOString(),
    },
  });
}

it("coordinator slot approval rechecks attendance committed while it waited for propagation access", async () => {
  await session();
  const coordinator = await coordinatorCaller();
  await expect(
    coordinator.admin.updateTimeSlot({
      id: slotId,
      label: "Requested slot",
      dayOfWeek: 1,
      startMin: 900,
      endMin: 990,
      active: true,
    }),
  ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  const proposal = await db.approvalRequest.findFirstOrThrow({
    where: { operation: "admin.updateTimeSlot" },
  });
  const entered = signal();
  const release = signal();
  const writer = db.$transaction(async (tx) => {
    await lockAttendanceSchedule(tx);
    entered.resolve();
    await release.promise;
    await tx.session.create({
      data: sessionData("new-overlap", 960, 1020, null),
    });
  });
  await entered.promise;
  const approving = caller()
    .approval.decide({
      id: proposal.id,
      approve: true,
      note: "Review current attendance",
    })
    .then(
      () => null,
      (error: unknown) => error,
    );
  try {
    await waitForLock("ExclusiveLock");
  } finally {
    release.resolve();
  }
  await writer;
  expect(await approving).toMatchObject({ code: "CONFLICT" });
  expect(
    await db.approvalRequest.findUniqueOrThrow({ where: { id: proposal.id } }),
  ).toMatchObject({ state: "PENDING" });
  expect(
    await db.timeSlot.findUniqueOrThrow({ where: { id: slotId } }),
  ).toMatchObject({ endMin: 960 });
});

it.each(["slot", "attendance", "patrol"] as const)(
  "a current coordinator %s proposal applies successfully under its attendance locks",
  async (kind) => {
    const coordinator = await coordinatorCaller();
    let requested: Promise<unknown>;
    if (kind === "slot") {
      await session();
      requested = coordinator.admin.updateTimeSlot({
        id: slotId,
        label: "Reviewed clock",
        dayOfWeek: 1,
        startMin: 900,
        endMin: 990,
        active: true,
      });
    } else if (kind === "attendance") {
      await session();
      requested = coordinator.corrections.correctAttendance({
        ...(await correctionInput()),
        endMin: 990,
      });
    } else {
      await reviewedFlag();
      const patrol = await db.patrol.findFirstOrThrow({
        include: { observations: true },
      });
      requested = coordinator.corrections.correctPatrol({
        id: patrol.id,
        expectedUpdatedAt: patrol.updatedAt,
        reason: "Correct observed count",
        note: "One student was present",
        observations: patrol.observations.map((row) => ({
          id: row.id,
          roomId: row.roomId,
          observedAt: row.observedAt,
          headcount: "ONE",
        })),
      });
    }
    await expect(requested).rejects.toMatchObject({
      code: "PRECONDITION_FAILED",
    });
    const proposal = await db.approvalRequest.findFirstOrThrow();
    await caller().approval.decide({
      id: proposal.id,
      approve: true,
      note: "Verified current evidence",
    });
    expect(
      await db.approvalRequest.findUniqueOrThrow({
        where: { id: proposal.id },
      }),
    ).toMatchObject({ state: "APPROVED" });
    if (kind === "patrol") {
      expect(await db.sessionFlag.count()).toBe(0);
      expect(await db.serviceHourAdjustment.count()).toBe(0);
    } else {
      expect(
        await db.session.findUniqueOrThrow({ where: { id: "primary" } }),
      ).toMatchObject({ endMin: 990 });
    }
  },
);

it("stores 00:00–00:00 for tutor-absent and all-tutees-absent sessions without colliding with held sessions, and preserves 1x planned credit for unexcused no-shows", async () => {
  await db.term.createMany({
    data: [
      {
        id: "integrity-term-2",
        schoolYear: "26-27",
        quarter: "Q2",
        name: "Integrity term 2",
        active: false,
      },
      {
        id: "integrity-term-3",
        schoolYear: "26-27",
        quarter: "Q3",
        name: "Integrity term 3",
        active: false,
      },
      {
        id: "integrity-term-4",
        schoolYear: "26-27",
        quarter: "Q4",
        name: "Integrity term 4",
        active: false,
      },
    ],
  });
  await db.pairing.createMany({
    data: [
      {
        scheduleConfirmed: true,
        id: "pairing-excused",
        tutorId,
        termId: "integrity-term-2",
        subject: "Chemistry",
        timeSlotId: slotId,
        dayOfWeek: 1,
        startMin: 900,
        endMin: 960,
      },
      {
        scheduleConfirmed: true,
        id: "pairing-unexcused",
        tutorId,
        termId: "integrity-term-3",
        subject: "Physics",
        timeSlotId: slotId,
        dayOfWeek: 1,
        startMin: 900,
        endMin: 960,
      },
      {
        scheduleConfirmed: true,
        id: "pairing-held",
        tutorId,
        termId: "integrity-term-4",
        subject: "Biology",
        timeSlotId: slotId,
        dayOfWeek: 1,
        startMin: 900,
        endMin: 960,
      },
    ],
  });
  await db.pairingTutee.createMany({
    data: [
      { pairingId: "pairing-excused", tuteeId },
      { pairingId: "pairing-unexcused", tuteeId },
      { pairingId: "pairing-held", tuteeId },
    ],
  });

  const tutorCaller = caller("TUTOR");
  // 1. Tutor absent -> 00:00–00:00, 0 hours, no warning flag.
  const tutorAbsent = await tutorCaller.tutor.submitAttendance({
    pairingId,
    date,
    tutorStatus: "TUTOR_ABSENT",
    tutorAbsentReason: "Medical appointment",
    tutees: [{ tuteeId, status: "PRESENT" }],
    comments: "Tutor absent",
  });
  expect(tutorAbsent.shCount).toBe(0);
  expect(
    await db.session.findUniqueOrThrow({ where: { id: tutorAbsent.id } }),
  ).toMatchObject({
    startMin: 0,
    endMin: 0,
    durationMin: 0,
    shFactor: 0,
    shCount: 0,
  });

  // 2. All tutees excused absent (via tutee self-excuse) on the same day/slot -> 00:00–00:00, 0 hours, no overlap warning.
  // Manual EXCUSED_ABSENT without a tutee self-excuse is rejected.
  await expect(
    tutorCaller.tutor.submitAttendance({
      pairingId: "pairing-excused",
      date,
      tutorStatus: "PRESENT",
      tutees: [
        { tuteeId, status: "EXCUSED_ABSENT", absenceReason: "Illness" },
      ],
      comments: "Manual excused rejected",
    }),
  ).rejects.toMatchObject({ code: "BAD_REQUEST" });

  await db.sessionPlan.create({
    data: {
      id: "plan-excused",
      generationKey: "integrity-plan-excused",
      tutorId,
      termId: "integrity-term-2",
      originalDate: "2026-01-05",
      timeZone: "Asia/Shanghai",
      sourceFingerprint: "fp-excused",
      assignments: {
        create: {
          pairingId: "pairing-excused",
          subject: "Chemistry",
          tuteeIds: [tuteeId],
          primary: true,
        },
      },
      cohorts: {
        create: {
          id: "cohort-excused",
          date: "2026-01-05",
          startMin: 900,
          endMin: 945,
          startsAt: new Date("2026-01-05T07:00:00Z"),
          endsAt: new Date("2026-01-05T07:45:00Z"),
          online: true,
        },
      },
    },
  });
  await db.sessionPlanParticipant.create({
    data: {
      planId: "plan-excused",
      cohortId: "cohort-excused",
      tuteeId,
    },
  });
  await db.sessionTuteeExcuse.create({
    data: {
      cohortId: "cohort-excused",
      tuteeId,
      submittedById: "integrity-user",
      status: "EXCUSED",
      isLate: false,
      reason: "Illness",
    },
  });

  const excusedWarnings = await tutorCaller.tutor.checkAttendanceWarnings({
    pairingId: "pairing-excused",
    date,
    tutorStatus: "PRESENT",
    tuteeStatuses: ["EXCUSED_ABSENT"],
    startMin: 0,
    endMin: 0,
    tuteeIds: [tuteeId],
  });
  expect(excusedWarnings.warnings).toEqual([]);
  const excused = await tutorCaller.tutor.submitAttendance({
    pairingId: "pairing-excused",
    cohortId: "cohort-excused",
    expectedCohortVersion: 1,
    date,
    tutorStatus: "PRESENT",
    tutees: [
      { tuteeId, status: "EXCUSED_ABSENT", absenceReason: "Illness" },
    ],
    comments: "All excused",
  });
  expect(excused.shCount).toBe(0);
  expect(
    await db.session.findUniqueOrThrow({ where: { id: excused.id } }),
  ).toMatchObject({
    startMin: 0,
    endMin: 0,
    durationMin: 0,
    shFactor: 0,
    shCount: 0,
  });

  // 3. All tutees unexcused absent on the same day/slot -> 00:00–00:00, 1x baseline credit from planned 60-min slot (1.0 h), no overlap warning.
  const unexcused = await tutorCaller.tutor.submitAttendance({
    pairingId: "pairing-unexcused",
    date,
    tutorStatus: "PRESENT",
    tutees: [{ tuteeId, status: "UNEXCUSED_ABSENT" }],
    comments: "Student no-show",
  });
  expect(unexcused.shCount).toBe(1);
  expect(
    await db.session.findUniqueOrThrow({ where: { id: unexcused.id } }),
  ).toMatchObject({
    startMin: 0,
    endMin: 0,
    durationMin: 0,
    shFactor: 1,
    shCount: 1,
  });

  // 4. Held session at 15:00–16:00 on the exact same day does NOT collide with any of the 00:00–00:00 records.
  const heldWarnings = await tutorCaller.tutor.checkAttendanceWarnings({
    pairingId: "pairing-held",
    date,
    tutorStatus: "PRESENT",
    tuteeStatuses: ["PRESENT"],
    startMin: 900,
    endMin: 960,
    tuteeIds: [tuteeId],
  });
  expect(heldWarnings.warnings).toEqual([]);
  const held = await tutorCaller.tutor.submitAttendance({
    pairingId: "pairing-held",
    date,
    tutorStatus: "PRESENT",
    startMin: 900,
    endMin: 960,
    tutees: [{ tuteeId, status: "PRESENT" }],
    ratingPreparedness: 4,
    ratingParticipation: 4,
    ratingUnderstanding: 4,
    ratingBehavior: 4,
    ratingProgress: 4,
    comments: "Held cleanly in the freed slot",
  });
  expect(held.shCount).toBe(2);
  expect(await db.sessionFlag.count()).toBe(0);

  // 5. Updating the linked TimeSlot from 60 min (900..960) to 90 min (900..990):
  //    - Held session moves to 900..990 (shCount = 3) without colliding with the 00:00–00:00 blocks.
  //    - Non-held blocks keep startMin=0, endMin=0, durationMin=0.
  //    - Unexcused no-show refreshes its 1x baseline credit from 1.0 h to 1.5 h; 0-factor blocks stay 0.
  await editSlot(900, 990);
  expect(
    await db.session.findUniqueOrThrow({ where: { id: held.id } }),
  ).toMatchObject({ startMin: 900, endMin: 990, durationMin: 90, shCount: 3 });
  expect(
    await db.session.findUniqueOrThrow({ where: { id: tutorAbsent.id } }),
  ).toMatchObject({ startMin: 0, endMin: 0, durationMin: 0, shCount: 0 });
  expect(
    await db.session.findUniqueOrThrow({ where: { id: excused.id } }),
  ).toMatchObject({ startMin: 0, endMin: 0, durationMin: 0, shCount: 0 });
  expect(
    await db.session.findUniqueOrThrow({ where: { id: unexcused.id } }),
  ).toMatchObject({
    startMin: 0,
    endMin: 0,
    durationMin: 0,
    shFactor: 1,
    shCount: 1.5,
  });
});

const longAttendance = {
  pairingId,
  date,
  tutorStatus: "PRESENT" as const,
  tutees: [{ tuteeId, status: "PRESENT" as const }],
  startMin: 900,
  endMin: 1080,
  online: true,
  comments: "Held online for three hours",
  ratingPreparedness: 4,
  ratingParticipation: 4,
  ratingUnderstanding: 4,
  ratingBehavior: 4,
  ratingProgress: 4,
};

async function savedCorrection(id: string) {
  const saved = await db.session.findUniqueOrThrow({
    where: { id },
    include: { tutees: true },
  });
  return {
    id,
    expectedUpdatedAt: saved.updatedAt,
    reason: "Correct the submitted record",
    date: saved.date,
    startMin: saved.startMin,
    endMin: saved.endMin,
    tutorStatus: saved.tutorStatus,
    tutorAbsentReason: saved.tutorAbsentReason,
    comments: saved.comments,
    online: saved.online,
    actualRoomId: saved.actualRoomId,
    ratingPreparedness: saved.ratingPreparedness,
    ratingParticipation: saved.ratingParticipation,
    ratingUnderstanding: saved.ratingUnderstanding,
    ratingBehavior: saved.ratingBehavior,
    ratingProgress: saved.ratingProgress,
    tutees: saved.tutees.map(({ tuteeId, status, absenceReason }) => ({
      tuteeId,
      status,
      absenceReason,
    })),
  };
}

it.each([false, true])(
  "comment and rating corrections keep the submission hold until dismissal (merged %s)",
  async (merged) => {
    const { id } = await caller("TUTOR").tutor.submitAttendance(longAttendance);
    if (merged) {
      await db.session.update({ where: { id }, data: { mergeGroupId: id } });
      await db.session.create({
        data: {
          ...sessionData("sibling", 900, 1080, otherSlotId),
          mergeGroupId: id,
          shCount: 0,
          shFactor: 0,
        },
      });
    }
    const flag = await db.sessionFlag.findUniqueOrThrow({
      where: { sessionId: id },
    });
    expect(flag.state).toBe("PENDING");
    for (const change of [
      { comments: "Edited comment" },
      { ratingProgress: 5 },
    ]) {
      await caller().corrections.correctAttendance({
        ...(await savedCorrection(id)),
        id: merged ? "sibling" : id,
        ...change,
      });
      expect(await db.sessionFlag.findMany()).toEqual([flag]);
      for (const row of await db.session.findMany()) {
        expect(row).toMatchObject({ ...change, shCount: 0, shFactor: 0 });
      }
    }
    const dismiss = () =>
      caller().admin.decideSessionFlag({ flagId: flag.id, action: "DISMISS" });
    await dismiss();
    await expect(dismiss()).rejects.toMatchObject({ code: "BAD_REQUEST" });
    for (const row of await db.session.findMany()) {
      expect(row.shCount).toBe(row.id === id ? 6 : 0);
      expect(row.shFactor).toBe(row.id === id ? 2 : 0);
    }
  },
);

it("a catalogue edit preserves a submission penalty and its audit history", async () => {
  const { id } = await caller("TUTOR").tutor.submitAttendance(longAttendance);
  const { id: flagId } = await db.sessionFlag.findUniqueOrThrow({
    where: { sessionId: id },
  });
  await caller().admin.decideSessionFlag({
    flagId,
    action: "PENALIZE",
    note: "Reviewed submission",
  });
  const before = await snapshot();
  await editSlot();
  await caller().corrections.correctAttendance({
    ...(await savedCorrection(id)),
    comments: "Clarified comment",
  });
  const after = await snapshot();
  expect(after.flags).toEqual(before.flags);
  expect(after.adjustments).toEqual(before.adjustments);
  expect(after.sessions).toMatchObject([
    { endMin: 990, shFactor: 0, shCount: 0 },
  ]);
  const audit = await db.auditLog.findFirstOrThrow({
    where: { entity: "TimeSlot", entityId: slotId },
  });
  expect(audit.details).toMatchObject({ removedFlagAdjustments: [] });
});

it("rolls back a credit release when an imported warning cannot be cleared", async () => {
  const { id } = await caller("TUTOR").tutor.submitAttendance(longAttendance);
  const { id: recordId } = await db.sessionFlag.findUniqueOrThrow({
    where: { sessionId: id },
  });
  await db.importedRecordProvenance.create({
    data: { entity: "SessionFlag", recordId },
  });
  const before = await snapshot();
  await expect(editSlot()).rejects.toMatchObject({ code: "CONFLICT" });
  expect(await snapshot()).toEqual(before);
  await expect(
    caller().corrections.correctAttendance({
      ...(await savedCorrection(id)),
      endMin: 960,
    }),
  ).rejects.toMatchObject({ code: "CONFLICT" });
  expect(await snapshot()).toEqual(before);
});

it.each(["clean", "correct", "dismiss"] as const)(
  "an unexcused no-show receives exactly one automatic card after %s",
  async (outcome) => {
    if (outcome !== "clean") await session();
    const { id } = await caller("TUTOR").tutor.submitAttendance({
      pairingId,
      date,
      tutorStatus: "PRESENT",
      tutees: [{ tuteeId, status: "UNEXCUSED_ABSENT" }],
      comments: "Student no-show",
    });
    const cards = () =>
      db.disciplinaryCard.findMany({
        where: { sessionId: id, tuteeId, source: "AUTO" },
      });
    if (outcome !== "clean") {
      const flag = await db.sessionFlag.findUniqueOrThrow({
        where: { sessionId: id },
        include: { session: true },
      });
      expect(flag).toMatchObject({
        state: "PENDING",
        expected: -1,
        session: { shCount: 0, shFactor: 0 },
      });
      expect(await cards()).toEqual([]);
      if (outcome === "correct") {
        await expect(
          caller().corrections.correctAttendance({
            ...(await savedCorrection(id)),
            tutorStatus: "RESCHEDULED",
          }),
        ).rejects.toMatchObject({ code: "CONFLICT" });
        expect(
          await db.sessionFlag.findUnique({ where: { sessionId: id } }),
        ).toMatchObject({ id: flag.id, state: "PENDING" });
        expect(await cards()).toEqual([]);
        await caller().corrections.correctAttendance({
          ...(await savedCorrection(id)),
          date: new Date("2026-01-12T00:00:00Z"),
        });
        expect(await db.sessionFlag.count()).toBe(0);
      } else {
        await caller().admin.decideSessionFlag({
          flagId: flag.id,
          action: "DISMISS",
        });
      }
    }
    expect(await db.session.findUniqueOrThrow({ where: { id } })).toMatchObject(
      { shCount: 1, shFactor: 1 },
    );
    const issued = await cards();
    expect(issued).toMatchObject([{ color: "RED", reviewStatus: "VALID" }]);
    await caller().corrections.correctAttendance({
      ...(await savedCorrection(id)),
      comments: "Rechecked",
    });
    expect(await cards()).toEqual(issued);
  },
);

it.each(["PRESENT", "UNEXCUSED_ABSENT"] as const)(
  "an imported sibling warning checks the whole roster for slot-based credit (primary learner %s)",
  async (status) => {
    const other = await db.tutee.create({
      data: { englishName: "Second learner", status: "ACTIVE" },
    });
    const block = { mergeGroupId: "primary", shFactor: 0, shCount: 0 };
    await db.session.create({
      data: {
        ...sessionData("primary", 0, 0, otherSlotId),
        ...block,
        tutees: { create: { tuteeId: other.id, status } },
      },
    });
    await db.session.create({
      data: {
        ...sessionData("sibling", 0, 0),
        ...block,
        tutees: { create: { tuteeId, status: "UNEXCUSED_ABSENT" } },
        flags: { create: { tutorId, expected: -1, observed: -1 } },
      },
    });
    await db.importedRecordProvenance.create({
      data: { entity: "Session", recordId: "sibling" },
    });
    const before = await snapshot();
    if (status === "UNEXCUSED_ABSENT") {
      await expect(editSlot()).rejects.toMatchObject({ code: "CONFLICT" });
      expect(await snapshot()).toEqual(before);
    } else {
      await expect(editSlot()).resolves.toMatchObject({ updatedSessions: 0 });
      expect((await snapshot()).flags).toEqual(before.flags);
    }
  },
);

it.each(["future-only", "imported"] as const)(
  "a %s edit cannot change pending no-show credit behind a preserved warning",
  async (mode) => {
    await session();
    const { id } = await caller("TUTOR").tutor.submitAttendance({
      pairingId,
      date,
      tutorStatus: "PRESENT",
      tutees: [{ tuteeId, status: "UNEXCUSED_ABSENT" }],
      comments: "Duplicate no-show",
    });
    if (mode === "imported")
      await db.importedRecordProvenance.create({
        data: { entity: "Session", recordId: id },
      });
    const before = await snapshot();
    const change = (endMin: number) =>
      caller().admin.updateTimeSlot({
        id: slotId,
        label: "Updated slot",
        dayOfWeek: 1,
        startMin: 900,
        endMin,
        active: true,
        preserveHistory: mode === "future-only",
      });
    await expect(change(990)).rejects.toMatchObject({ code: "CONFLICT" });
    expect(await snapshot()).toEqual(before);
    // The existing approval remains valid when rounding leaves credit unchanged.
    await change(965);
    expect(await db.sessionFlag.findMany()).toEqual(before.flags);
    await caller().admin.decideSessionFlag({
      flagId: before.flags[0]!.id,
      action: "DISMISS",
    });
    expect(await db.session.findUniqueOrThrow({ where: { id } })).toMatchObject({
      shCount: 1,
    });
    await change(990);
  },
);

it.each([
  { endMin: 990, leaked: false, restored: 1.5 },
  { endMin: 965, leaked: true, restored: 1 },
])(
  "a slot ending at $endMin renews the zero-window no-show hold, including rounded credit",
  async ({ endMin, leaked, restored }) => {
    await session();
    const { id } = await caller("TUTOR").tutor.submitAttendance({
      pairingId,
      date,
      tutorStatus: "PRESENT",
      tutees: [{ tuteeId, status: "UNEXCUSED_ABSENT" }],
      comments: "Duplicate no-show",
    });
    const old = await db.sessionFlag.findUniqueOrThrow({
      where: { sessionId: id },
    });
    if (leaked)
      await db.session.update({
        where: { id },
        data: { shFactor: 1, shCount: 1 },
      });
    await editSlot(900, endMin);
    const read = () =>
      db.session.findUniqueOrThrow({
        where: { id },
        include: { flags: true, cards: true },
      });
    const held = await read();
    expect(held).toMatchObject({
      startMin: 0,
      endMin: 0,
      shFactor: 0,
      shCount: 0,
      flags: [
        {
          state: "PENDING",
          createdAt: old.createdAt,
          decisionNote: old.decisionNote,
        },
      ],
      cards: [],
    });
    const dismiss = (flagId: string) =>
      caller().admin.decideSessionFlag({ flagId, action: "DISMISS" });
    await expect(dismiss(old.id)).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
    expect(await read()).toEqual(held);
    await dismiss(held.flags[0]!.id);
    expect(await read()).toMatchObject({
      shFactor: 1,
      shCount: restored,
      cards: [{ source: "AUTO", reviewStatus: "VALID" }],
    });
  },
);

it.each([
  { durationMin: 90, endMin: 990, restoredHours: 3 },
  { durationMin: 150, endMin: 1050, restoredHours: 5 },
])(
  "a catalogue edit to $durationMin minutes keeps a pending duration warning actionable and restores credit only on dismissal",
  async ({ durationMin, endMin, restoredHours }) => {
    const submitted =
      await caller("TUTOR").tutor.submitAttendance(longAttendance);
    const readSession = () =>
      db.session.findUniqueOrThrow({ where: { id: submitted.id } });
    expect(await readSession()).toMatchObject({
      timeSlotId: slotId,
      startMin: 900,
      endMin: 1080,
      durationMin: 180,
      shFactor: 0,
      shCount: 0,
    });
    const flag = await db.sessionFlag.findUniqueOrThrow({
      where: { sessionId: submitted.id },
    });
    expect(flag).toMatchObject({
      state: "PENDING",
      expected: -1,
      observed: -1,
    });
    expect(flag.decisionNote).toContain("unusually long session duration");

    expect(await editSlot(900, endMin)).toMatchObject({ updatedSessions: 1 });
    expect(await readSession()).toMatchObject({
      startMin: 900,
      endMin,
      durationMin,
      shFactor: 0,
      shCount: 0,
    });

    const admin = caller().admin;
    const queue = await admin.sessionFlags();
    expect(queue).toMatchObject([
      {
        state: "PENDING",
        expected: -1,
        observed: -1,
        decisionNote: flag.decisionNote,
        startMin: 900,
        endMin,
      },
    ]);

    const flagId = queue[0]!.id;
    expect(flagId).not.toBe(flag.id);
    await expect(
      admin.decideSessionFlag({ flagId: flag.id, action: "DISMISS" }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(await readSession()).toMatchObject({ shCount: 0, shFactor: 0 });
    const dismiss = () =>
      admin.decideSessionFlag({ flagId, action: "DISMISS" });
    await dismiss();
    expect(await admin.sessionFlags()).toEqual([]);
    expect(await admin.sessionFlags({ state: "DISMISSED" })).toMatchObject([
      { id: flagId, state: "DISMISSED" },
    ]);
    const approved = await readSession();
    expect(approved).toMatchObject({
      startMin: 900,
      endMin,
      durationMin,
      shFactor: 2,
      shCount: restoredHours,
    });

    await expect(dismiss()).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(await readSession()).toEqual(approved);
    expect(await db.serviceHourAdjustment.count({ where: { tutorId } })).toBe(
      0,
    );
  },
);

it("merged-block sibling submission holds keep primary at zero credit during slot propagation without resetting sibling patrol decisions", async () => {
  const otherTutee = await db.tutee.create({
    data: { englishName: "Merged Sibling Learner", status: "ACTIVE" },
  });
  // 1. Timed merged block: sibling holds a WARNED submission warning, primary has leaked credit.
  await db.session.create({
    data: {
      ...sessionData("timed-primary", 900, 960, slotId),
      mergeGroupId: "timed-primary",
      shFactor: 2,
      shCount: 2,
    },
  });
  await db.session.create({
    data: {
      ...sessionData("timed-sibling", 900, 960, otherSlotId),
      mergeGroupId: "timed-primary",
      shFactor: 0,
      shCount: 0,
      tutees: { create: { tuteeId: otherTutee.id, status: "PRESENT" } },
      flags: {
        create: {
          tutorId,
          expected: -1,
          observed: -1,
          state: "WARNED",
          resolvedAt: new Date(),
          resolvedById: "integrity-head",
          decisionNote: "Sibling submission warning decided",
        },
      },
    },
  });

  // 2. Zero-window merged block: primary has a PENALIZED patrol flag + deduction,
  //    sibling has a PENDING submission warning.
  const otherDate = new Date("2026-01-12T00:00:00Z");
  await db.session.create({
    data: {
      ...sessionData("zero-primary", 0, 0, slotId),
      date: otherDate,
      mergeGroupId: "zero-primary",
      shFactor: 0,
      shCount: 0,
      tutees: { create: { tuteeId, status: "UNEXCUSED_ABSENT" } },
    },
  });
  const patrolFlag = await db.sessionFlag.create({
    data: {
      sessionId: "zero-primary",
      tutorId,
      expected: 2,
      observed: 1,
      state: "PENALIZED",
      resolvedAt: new Date(),
      resolvedById: "integrity-head",
      decisionNote: "Reviewed patrol discrepancy",
    },
  });
  await db.serviceHourAdjustment.create({
    data: {
      id: `flag:${patrolFlag.id}`,
      tutorId,
      type: "PUNISHMENT",
      amount: 0.5,
      month: "2026-01",
      schoolYear: "26-27",
      quarter: "Q1",
      reason: "Reviewed patrol deduction",
    },
  });
  await db.session.create({
    data: {
      ...sessionData("zero-sibling", 0, 0, otherSlotId),
      date: otherDate,
      mergeGroupId: "zero-primary",
      shFactor: 0,
      shCount: 0,
      tutees: { create: { tuteeId: otherTutee.id, status: "UNEXCUSED_ABSENT" } },
    },
  });
  const pendingSiblingFlag = await db.sessionFlag.create({
    data: {
      sessionId: "zero-sibling",
      tutorId,
      expected: -1,
      observed: -1,
      state: "PENDING",
      decisionNote: "Sibling no-show overlap",
    },
  });

  await editSlot(900, 990);

  // Timed merged block kept primary at zero credit despite the window edit.
  expect(
    await db.session.findUniqueOrThrow({ where: { id: "timed-primary" } }),
  ).toMatchObject({ startMin: 900, endMin: 990, shFactor: 0, shCount: 0 });
  expect(
    await db.session.findUniqueOrThrow({ where: { id: "timed-sibling" } }),
  ).toMatchObject({ startMin: 900, endMin: 990, shFactor: 0, shCount: 0 });

  // Zero-window merged block renewed sibling's PENDING warning ID, kept primary at 0,
  // and left primary's PENALIZED patrol flag + adjustment completely intact.
  const renewedSiblingFlag = await db.sessionFlag.findUniqueOrThrow({
    where: { sessionId: "zero-sibling" },
  });
  expect(renewedSiblingFlag.id).not.toBe(pendingSiblingFlag.id);
  expect(renewedSiblingFlag).toMatchObject({
    state: "PENDING",
    createdAt: pendingSiblingFlag.createdAt,
    decisionNote: "Sibling no-show overlap",
  });
  expect(
    await db.sessionFlag.findUniqueOrThrow({ where: { id: patrolFlag.id } }),
  ).toMatchObject({
    state: "PENALIZED",
    decisionNote: "Reviewed patrol discrepancy",
  });
  expect(
    await db.serviceHourAdjustment.findUnique({
      where: { id: `flag:${patrolFlag.id}` },
    }),
  ).not.toBeNull();
  expect(
    await db.session.findUniqueOrThrow({ where: { id: "zero-primary" } }),
  ).toMatchObject({ shFactor: 0, shCount: 0 });
});

it("decideSessionFlag(DISMISS) withholds credit and AUTO red cards while another merged sibling holds submission credit", async () => {
  const otherTutee = await db.tutee.create({
    data: { englishName: "Sibling Absent Learner", status: "ACTIVE" },
  });
  // Case A: Pending primary + terminal imported sibling warning.
  await db.session.create({
    data: {
      ...sessionData("dismiss-primary", 0, 0, slotId),
      mergeGroupId: "dismiss-primary",
      shFactor: 0,
      shCount: 0,
      tutees: { create: { tuteeId, status: "UNEXCUSED_ABSENT" } },
    },
  });
  await db.session.create({
    data: {
      ...sessionData("dismiss-sibling", 0, 0, otherSlotId),
      mergeGroupId: "dismiss-primary",
      shFactor: 0,
      shCount: 0,
      tutees: { create: { tuteeId: otherTutee.id, status: "UNEXCUSED_ABSENT" } },
    },
  });
  const primaryFlag = await db.sessionFlag.create({
    data: {
      sessionId: "dismiss-primary",
      tutorId,
      expected: -1,
      observed: -1,
      state: "PENDING",
      decisionNote: "Primary pending hold",
    },
  });
  const siblingFlag = await db.sessionFlag.create({
    data: {
      sessionId: "dismiss-sibling",
      tutorId,
      expected: -1,
      observed: -1,
      state: "WARNED",
      resolvedAt: new Date(),
      resolvedById: "integrity-head",
      decisionNote: "Imported terminal warning",
    },
  });
  await db.importedRecordProvenance.create({
    data: { entity: "SessionFlag", recordId: siblingFlag.id },
  });

  await caller().admin.decideSessionFlag({
    flagId: primaryFlag.id,
    action: "DISMISS",
  });
  expect(
    await db.sessionFlag.findUniqueOrThrow({ where: { id: primaryFlag.id } }),
  ).toMatchObject({ state: "DISMISSED" });
  expect(
    await db.session.findUniqueOrThrow({ where: { id: "dismiss-primary" } }),
  ).toMatchObject({ shFactor: 0, shCount: 0 });
  expect(
    await db.disciplinaryCard.count({
      where: { sessionId: "dismiss-primary", source: "AUTO" },
    }),
  ).toBe(0);

  // Case B: Two pending flags on a merged block — only the second dismissal
  // releases credit and issues withheld AUTO red cards once.
  const secondDate = new Date("2026-01-19T00:00:00Z");
  await db.session.create({
    data: {
      ...sessionData("dual-primary", 0, 0, slotId),
      date: secondDate,
      mergeGroupId: "dual-primary",
      shFactor: 0,
      shCount: 0,
      tutees: { create: { tuteeId, status: "UNEXCUSED_ABSENT" } },
    },
  });
  await db.session.create({
    data: {
      ...sessionData("dual-sibling", 0, 0, otherSlotId),
      date: secondDate,
      mergeGroupId: "dual-primary",
      shFactor: 0,
      shCount: 0,
      tutees: { create: { tuteeId: otherTutee.id, status: "UNEXCUSED_ABSENT" } },
    },
  });
  const dualPrimaryFlag = await db.sessionFlag.create({
    data: {
      sessionId: "dual-primary",
      tutorId,
      expected: -1,
      observed: -1,
      state: "PENDING",
    },
  });
  const dualSiblingFlag = await db.sessionFlag.create({
    data: {
      sessionId: "dual-sibling",
      tutorId,
      expected: -1,
      observed: -1,
      state: "PENDING",
    },
  });

  await caller().admin.decideSessionFlag({
    flagId: dualPrimaryFlag.id,
    action: "DISMISS",
  });
  expect(
    await db.session.findUniqueOrThrow({ where: { id: "dual-primary" } }),
  ).toMatchObject({ shFactor: 0, shCount: 0 });
  expect(
    await db.disciplinaryCard.count({ where: { sessionId: "dual-primary" } }),
  ).toBe(0);

  await caller().admin.decideSessionFlag({
    flagId: dualSiblingFlag.id,
    action: "DISMISS",
  });
  expect(
    await db.session.findUniqueOrThrow({ where: { id: "dual-primary" } }),
  ).toMatchObject({ shFactor: 1, shCount: 1 });
  expect(
    await db.disciplinaryCard.findMany({
      where: { sessionId: "dual-primary", source: "AUTO" },
      orderBy: { tuteeId: "asc" },
    }),
  ).toHaveLength(2);
});

it("correctAttendance respects sibling submission holds and distinguishes terminal vs pending imported warning blockers", async () => {
  const otherTutee = await db.tutee.create({
    data: { englishName: "Sibling Correction Learner", status: "ACTIVE" },
  });
  await db.session.create({
    data: {
      ...sessionData("corr-primary", 900, 960, slotId),
      mergeGroupId: "corr-primary",
      shFactor: 0,
      shCount: 0,
    },
  });
  await db.session.create({
    data: {
      ...sessionData("corr-sibling", 900, 960, otherSlotId),
      mergeGroupId: "corr-primary",
      shFactor: 0,
      shCount: 0,
      tutees: { create: { tuteeId: otherTutee.id, status: "UNEXCUSED_ABSENT" } },
    },
  });
  const siblingFlag = await db.sessionFlag.create({
    data: {
      sessionId: "corr-sibling",
      tutorId,
      expected: -1,
      observed: -1,
      state: "WARNED",
      resolvedAt: new Date(),
      resolvedById: "integrity-head",
      decisionNote: "Archived terminal warning",
    },
  });
  await db.importedRecordProvenance.create({
    data: { entity: "SessionFlag", recordId: siblingFlag.id },
  });

  const baseInput = async () => {
    const saved = await db.session.findUniqueOrThrow({
      where: { id: "corr-primary" },
    });
    return {
      id: "corr-primary",
      expectedUpdatedAt: saved.updatedAt,
      reason: "Clarify notes",
      date: saved.date,
      startMin: saved.startMin,
      endMin: saved.endMin,
      tutorStatus: saved.tutorStatus,
      tutorAbsentReason: saved.tutorAbsentReason,
      comments: "Notes updated",
      online: saved.online,
      actualRoomId: saved.actualRoomId,
      ratingPreparedness: 4,
      ratingParticipation: 4,
      ratingUnderstanding: 4,
      ratingBehavior: 4,
      ratingProgress: 4,
      tutees: [
        { tuteeId, status: "PRESENT" as const, absenceReason: null },
        {
          tuteeId: otherTutee.id,
          status: "UNEXCUSED_ABSENT" as const,
          absenceReason: null,
        },
      ],
    };
  };

  // Comment-only edit succeeds while keeping primary at 0 credit and sibling warning intact.
  await caller().corrections.correctAttendance(await baseInput());
  expect(
    await db.session.findUniqueOrThrow({ where: { id: "corr-primary" } }),
  ).toMatchObject({ comments: "Notes updated", shFactor: 0, shCount: 0 });
  expect(
    await db.sessionFlag.findUnique({ where: { id: siblingFlag.id } }),
  ).not.toBeNull();

  // Evidence-changing edit fails closed with terminal imported warning copy (not "Review...").
  await expect(
    caller().corrections.correctAttendance({
      ...(await baseInput()),
      endMin: 990,
    }),
  ).rejects.toThrow(
    "A decided imported attendance warning keeps this session's hours frozen and cannot be cleared by a correction.",
  );

  // Removing provenance turns it into a native hold: evidence-changing edit clears sibling warning
  // and restores credit + deferred AUTO card.
  await db.importedRecordProvenance.deleteMany({
    where: { entity: "SessionFlag", recordId: siblingFlag.id },
  });
  await caller().corrections.correctAttendance({
    ...(await baseInput()),
    endMin: 990,
  });
  expect(
    await db.sessionFlag.findUnique({ where: { id: siblingFlag.id } }),
  ).toBeNull();
  expect(
    await db.session.findUniqueOrThrow({ where: { id: "corr-primary" } }),
  ).toMatchObject({ endMin: 990, shFactor: 2, shCount: 3 });
  expect(
    await db.disciplinaryCard.findMany({
      where: { sessionId: "corr-primary", tuteeId: otherTutee.id, source: "AUTO" },
    }),
  ).toHaveLength(1);
});

it("guards pairing-fallback zero-window no-shows when session.timeSlotId is null without treating them as catalogue-owned", async () => {
  // Pending zero-window no-show with timeSlotId: null, planningCohortId: null on confirmed active pairing.
  const fallback = await db.session.create({
    data: {
      ...sessionData("fallback-no-show", 0, 0, null),
      shFactor: 0,
      shCount: 0,
      tutees: { create: { tuteeId, status: "UNEXCUSED_ABSENT" } },
      flags: {
        create: {
          tutorId,
          expected: -1,
          observed: -1,
          state: "PENDING",
          decisionNote: "Legacy pairing-fallback no-show",
        },
      },
    },
  });
  const before = await snapshot();

  // Both historical and future-only edits changing rounded credit (60 -> 90 min) reject and roll back.
  for (const preserveHistory of [false, true]) {
    await expect(
      caller().admin.updateTimeSlot({
        id: slotId,
        label: "Updated slot",
        dayOfWeek: 1,
        startMin: 900,
        endMin: 990,
        active: true,
        preserveHistory,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(await snapshot()).toEqual(before);
  }

  // Same rounded duration (60 -> 65 min) succeeds without treating the timeSlotId:null row as catalogue-owned.
  await caller().admin.updateTimeSlot({
    id: slotId,
    label: "Updated slot",
    dayOfWeek: 1,
    startMin: 900,
    endMin: 965,
    active: true,
  });
  expect(
    await db.sessionFlag.findUniqueOrThrow({ where: { sessionId: fallback.id } }),
  ).toMatchObject({ id: before.flags[0]!.id, state: "PENDING" });

  // Reset slot to 900..960 and move pairing to an inactive term:
  // preserveHistory: true (activeOnly) does NOT block, while preserveHistory: false DOES block.
  await db.timeSlot.update({ where: { id: slotId }, data: { endMin: 960 } });
  await db.pairing.update({ where: { id: pairingId }, data: { endMin: 960 } });
  const inactiveTerm = await db.term.create({
    data: {
      id: "inactive-fallback-term",
      schoolYear: "25-26",
      quarter: "Q4",
      name: "Prior term",
      active: false,
    },
  });
  await db.pairing.update({
    where: { id: pairingId },
    data: { termId: inactiveTerm.id },
  });
  await expect(
    caller().admin.updateTimeSlot({
      id: slotId,
      label: "Historical edit",
      dayOfWeek: 1,
      startMin: 900,
      endMin: 990,
      active: true,
      preserveHistory: false,
    }),
  ).rejects.toMatchObject({ code: "CONFLICT" });

  await caller().admin.updateTimeSlot({
    id: slotId,
    label: "Future-only edit",
    dayOfWeek: 1,
    startMin: 900,
    endMin: 990,
    active: true,
    preserveHistory: true,
  });
  expect(
    await db.pairing.findUniqueOrThrow({ where: { id: pairingId } }),
  ).toMatchObject({ endMin: 960 });

  // Reset slot to 900..960; verify exemptions (superseded pairing, cohort precedence,
  // other timeSlot precedence, factor !== 1) do NOT block.
  await db.timeSlot.update({ where: { id: slotId }, data: { endMin: 960 } });
  await db.pairing.update({
    where: { id: pairingId },
    data: { termId: "integrity-term", endMin: 960 },
  });

  // Factor !== 1 (PRESENT tutee -> factor 2) does not block.
  await db.sessionTutee.update({
    where: { sessionId_tuteeId: { sessionId: fallback.id, tuteeId } },
    data: { status: "PRESENT" },
  });
  await editSlot(900, 990);
  expect(
    await db.sessionFlag.findUniqueOrThrow({ where: { sessionId: fallback.id } }),
  ).toMatchObject({ id: before.flags[0]!.id });

  // Restore to UNEXCUSED_ABSENT and 900..960, then test timeSlotId: otherSlotId precedence.
  await db.timeSlot.update({ where: { id: slotId }, data: { endMin: 960 } });
  await db.pairing.update({ where: { id: pairingId }, data: { endMin: 960 } });
  await db.sessionTutee.update({
    where: { sessionId_tuteeId: { sessionId: fallback.id, tuteeId } },
    data: { status: "UNEXCUSED_ABSENT" },
  });
  await db.session.update({
    where: { id: fallback.id },
    data: { timeSlotId: otherSlotId },
  });
  await editSlot(900, 990);

  // Verify cohort precedence (planningCohortId !== null) does NOT block.
  await db.timeSlot.update({ where: { id: slotId }, data: { endMin: 960 } });
  await db.pairing.update({ where: { id: pairingId }, data: { endMin: 960 } });
  await db.session.update({
    where: { id: fallback.id },
    data: { timeSlotId: null },
  });
  await db.sessionPlan.create({
    data: {
      id: "fallback-plan",
      generationKey: "fallback-plan-key",
      tutorId,
      termId: "integrity-term",
      originalDate: "2026-01-05",
      timeZone: "Asia/Shanghai",
      sourceFingerprint: "fp-fallback",
      cohorts: {
        create: {
          id: "fallback-cohort",
          date: "2026-01-05",
          startMin: 900,
          endMin: 945,
          startsAt: new Date("2026-01-05T07:00:00Z"),
          endsAt: new Date("2026-01-05T07:45:00Z"),
          online: true,
        },
      },
    },
  });
  await db.session.update({
    where: { id: fallback.id },
    data: { planningCohortId: "fallback-cohort" },
  });
  await editSlot(900, 990);

  // Combined PairingGroup unit expansion: archived grouped sibling pairing with timeSlotId: null is
  // expanded by roomUnitMembers alongside its slot-linked group mate, so its pending zero-window no-show blocks.
  await db.timeSlot.update({ where: { id: slotId }, data: { endMin: 960 } });
  await db.pairing.update({
    where: { id: pairingId },
    data: { termId: inactiveTerm.id, endMin: 960 },
  });
  const group = await db.pairingGroup.create({
    data: {
      id: "fallback-group",
      tutorId,
      termId: inactiveTerm.id,
      primaryPairingId: pairingId,
    },
  });
  await db.pairing.update({
    where: { id: pairingId },
    data: { groupId: group.id },
  });
  const groupSibling = await db.pairing.create({
    data: {
      id: "fallback-group-sibling",
      tutorId,
      termId: inactiveTerm.id,
      groupId: group.id,
      subject: "Grouped Chemistry",
      timeSlotId: null,
      scheduleConfirmed: true,
      dayOfWeek: 1,
      startMin: 900,
      endMin: 960,
      tutees: { create: { tuteeId } },
    },
  });
  await db.session.update({
    where: { id: fallback.id },
    data: {
      planningCohortId: null,
      timeSlotId: null,
      pairingId: groupSibling.id,
    },
  });
  await expect(editSlot(900, 990)).rejects.toMatchObject({ code: "CONFLICT" });
  expect(
    await db.pairing.findUniqueOrThrow({ where: { id: groupSibling.id } }),
  ).toMatchObject({ endMin: 960 });

  // Clean up grouped sibling and verify continuation detachment: an active confirmed pairing detached
  // to timeSlotId: null for a signed continuation commitment is NOT moved by allocateSlotCohort, so
  // its pending timeSlotId: null no-show does not block a preserveHistory: false slot edit.
  await db.session.update({
    where: { id: fallback.id },
    data: { pairingId },
  });
  await db.pairing.update({
    where: { id: pairingId },
    data: { groupId: null, termId: "integrity-term" },
  });
  await db.pairing.delete({ where: { id: groupSibling.id } });
  await db.pairingGroup.delete({ where: { id: group.id } });
  await db.studentContinuationAssignment.create({
    data: {
      surveyId: "fallback-continuation-survey",
      sourcePairingId: pairingId,
      sourceTuteeId: tuteeId,
      targetTermId: "integrity-term",
      targetPairingId: pairingId,
      tuteeId,
      tutorId,
      status: "ASSIGNED",
      snapshot: {
        tutorId,
        subject: "Integrity subject",
        dayOfWeek: 1,
        startMin: 900,
        endMin: 960,
      },
    },
  });
  await editSlot(900, 990);
  expect(
    await db.pairing.findUniqueOrThrow({ where: { id: pairingId } }),
  ).toMatchObject({ timeSlotId: null, endMin: 960 });
});

it("does not block pairing-fallback zero-window no-shows on a superseded pairing", async () => {
  await db.session.create({
    data: {
      ...sessionData("superseded-fallback", 0, 0, null),
      shFactor: 0,
      shCount: 0,
      tutees: { create: { tuteeId, status: "UNEXCUSED_ABSENT" } },
      flags: {
        create: {
          tutorId,
          expected: -1,
          observed: -1,
          state: "PENDING",
          decisionNote: "Superseded pairing no-show",
        },
      },
    },
  });
  const successor = await db.pairing.create({
    data: {
      id: "successor-pairing",
      tutorId,
      termId: "integrity-term",
      subject: "Integrity subject",
      timeSlotId: otherSlotId,
      scheduleConfirmed: true,
      dayOfWeek: 1,
      startMin: 960,
      endMin: 1020,
    },
  });
  await db.pairingExecutionSuccessor.create({
    data: {
      sourcePairingId: pairingId,
      targetPairingId: successor.id,
      receiptId: "transfer-receipt",
      effectiveAt: new Date("2026-01-01T00:00:00Z"),
    },
  });
  await editSlot(900, 990);
  expect(
    await db.pairing.findUniqueOrThrow({ where: { id: pairingId } }),
  ).toMatchObject({ endMin: 960 });
});

it.each(["WARNED", "PENALIZED", "ESCALATED"] as const)(
  "closed %s zero-window submission warnings cause no phantom writes or notifications at zero credit, while still repairing leaked credit",
  async (state) => {
    const zero = await db.session.create({
      data: {
        ...sessionData("closed-zero", 0, 0, slotId),
        shFactor: 0,
        shCount: 0,
        tutees: { create: { tuteeId, status: "UNEXCUSED_ABSENT" } },
      },
    });
    const flag = await db.sessionFlag.create({
      data: {
        sessionId: zero.id,
        tutorId,
        expected: -1,
        observed: -1,
        state,
        resolvedAt: new Date(),
        resolvedById: "integrity-head",
        decisionNote: `Closed as ${state}`,
      },
    });
    if (state === "PENALIZED") {
      await db.serviceHourAdjustment.create({
        data: {
          id: `flag:${flag.id}`,
          tutorId,
          type: "PUNISHMENT",
          amount: 0.5,
          month: "2026-01",
          schoolYear: "26-27",
          quarter: "Q1",
          reason: "Penalty from closed warning",
        },
      });
    }

    // 1. Already at zero credit -> no session write, no audit log, no notification.
    const beforeZero = await db.session.findUniqueOrThrow({
      where: { id: zero.id },
    });
    await editSlot(900, 990);
    expect(
      await db.session.findUniqueOrThrow({ where: { id: zero.id } }),
    ).toEqual(beforeZero);
    expect(
      await db.auditLog.count({
        where: {
          entity: "TimeSlot",
          entityId: slotId,
          action: "Updated historical attendance through catalogue slot change",
        },
      }),
    ).toBe(0);
    expect(
      await db.notification.count({
        where: { title: "Catalogue change updated historical attendance" },
      }),
    ).toBe(0);

    // 2. Leaked positive credit on the closed hold -> repaired back to 0, audit & notification written,
    //    closed flag and any adjustment preserved.
    await db.session.update({
      where: { id: zero.id },
      data: { shFactor: 1, shCount: 1 },
    });
    await editSlot(900, 1020);
    expect(
      await db.session.findUniqueOrThrow({ where: { id: zero.id } }),
    ).toMatchObject({ startMin: 0, endMin: 0, shFactor: 0, shCount: 0 });
    expect(
      await db.sessionFlag.findUniqueOrThrow({ where: { id: flag.id } }),
    ).toMatchObject({ state, decisionNote: `Closed as ${state}` });
    if (state === "PENALIZED") {
      expect(
        await db.serviceHourAdjustment.findUnique({
          where: { id: `flag:${flag.id}` },
        }),
      ).not.toBeNull();
    }
    expect(
      await db.auditLog.count({
        where: {
          entity: "TimeSlot",
          entityId: slotId,
          action: "Updated historical attendance through catalogue slot change",
        },
      }),
    ).toBe(1);
    expect(
      await db.notification.count({
        where: { title: "Catalogue change updated historical attendance" },
      }),
    ).toBe(1);
  },
);

it("in-person merged blocks with a sibling submission hold do not raise a crew patrol flag until all submission holds are released", async () => {
  const room = await db.room.create({ data: { name: "Held Block Room" } });
  const otherTutee = await db.tutee.create({
    data: { englishName: "In-Person Sibling Learner", status: "ACTIVE" },
  });
  await db.session.create({
    data: {
      ...sessionData("ip-primary", 900, 960, slotId),
      mergeGroupId: "ip-primary",
      online: false,
      actualRoomId: room.id,
      shFactor: 0,
      shCount: 0,
    },
  });
  await db.session.create({
    data: {
      ...sessionData("ip-sibling", 900, 960, otherSlotId),
      mergeGroupId: "ip-primary",
      online: false,
      actualRoomId: room.id,
      shFactor: 0,
      shCount: 0,
      tutees: { create: { tuteeId: otherTutee.id, status: "PRESENT" } },
    },
  });
  await db.patrol.create({
    data: {
      crewUserId: "integrity-head",
      hours: 0.5,
      observations: {
        create: {
          roomId: room.id,
          headcount: "ONE",
          observedAt: new Date("2026-01-05T15:30:00+08:00"),
        },
      },
    },
  });
  const siblingFlag = await db.sessionFlag.create({
    data: {
      sessionId: "ip-sibling",
      tutorId,
      expected: -1,
      observed: -1,
      state: "PENDING",
      decisionNote: "Sibling submission hold",
    },
  });

  // 1. Slot propagation keeps primary at 0 hours and does NOT create a crew flag on primary.
  await editSlot(900, 990);
  expect(
    await db.sessionFlag.findUnique({ where: { sessionId: "ip-primary" } }),
  ).toBeNull();
  const renewedSibling = await db.sessionFlag.findUniqueOrThrow({
    where: { sessionId: "ip-sibling" },
  });
  expect(renewedSibling.id).not.toBe(siblingFlag.id);

  // 2. Dismissing primary's pending warning while sibling still holds credit keeps no crew flag.
  const primaryWarning = await db.sessionFlag.create({
    data: {
      sessionId: "ip-primary",
      tutorId,
      expected: -1,
      observed: -1,
      state: "PENDING",
      decisionNote: "Primary submission hold",
    },
  });
  await caller().admin.decideSessionFlag({
    flagId: primaryWarning.id,
    action: "DISMISS",
  });
  expect(
    await db.sessionFlag.findUniqueOrThrow({ where: { id: primaryWarning.id } }),
  ).toMatchObject({ state: "DISMISSED", expected: -1, observed: -1 });
  expect(
    await db.session.findUniqueOrThrow({ where: { id: "ip-primary" } }),
  ).toMatchObject({ shFactor: 0, shCount: 0 });

  // 3. Dismissing the final sibling hold restores hours and runs the crew check, raising a PENDING crew flag on primary.
  await caller().admin.decideSessionFlag({
    flagId: renewedSibling.id,
    action: "DISMISS",
  });
  expect(
    await db.session.findUniqueOrThrow({ where: { id: "ip-primary" } }),
  ).toMatchObject({ shFactor: 3, shCount: 4.5 });
  expect(
    await db.sessionFlag.findUniqueOrThrow({ where: { sessionId: "ip-primary" } }),
  ).toMatchObject({ state: "PENDING", expected: 2, observed: 1 });
});

it("handles SessionFlag-only imported zero-window warnings, pre-existing INVALID auto cards on release, unchanged-window overlaps, and drifted-pairing weekday edits", async () => {
  // 1. SessionFlag-only imported PENDING warning on a zero-window native block rolls back editSlot;
  //    once closed (WARNED), it stays a no-op at zero credit and repairs leaked credit without throwing.
  const zero = await db.session.create({
    data: {
      ...sessionData("imported-zero-flag", 0, 0, slotId),
      shFactor: 0,
      shCount: 0,
      tutees: { create: { tuteeId, status: "UNEXCUSED_ABSENT" } },
    },
  });
  const importedFlag = await db.sessionFlag.create({
    data: {
      sessionId: zero.id,
      tutorId,
      expected: -1,
      observed: -1,
      state: "PENDING",
      decisionNote: "Imported zero-window warning",
    },
  });
  await db.importedRecordProvenance.create({
    data: { entity: "SessionFlag", recordId: importedFlag.id },
  });
  const beforeImported = await snapshot();
  await expect(editSlot(900, 990)).rejects.toMatchObject({ code: "CONFLICT" });
  expect(await snapshot()).toEqual(beforeImported);

  await db.sessionFlag.update({
    where: { id: importedFlag.id },
    data: { state: "WARNED", resolvedAt: new Date(), resolvedById: "integrity-head" },
  });
  const beforeWarned = await db.session.findUniqueOrThrow({ where: { id: zero.id } });
  await editSlot(900, 990);
  expect(await db.session.findUniqueOrThrow({ where: { id: zero.id } })).toEqual(beforeWarned);

  await db.session.update({
    where: { id: zero.id },
    data: { shFactor: 1, shCount: 1 },
  });
  await editSlot(900, 1020);
  expect(
    await db.session.findUniqueOrThrow({ where: { id: zero.id } }),
  ).toMatchObject({ shFactor: 0, shCount: 0 });
  await db.session.delete({ where: { id: zero.id } });

  // 2. Weekday-only edit with a drifted pairing duration still guards pairing-fallback no-shows.
  await db.timeSlot.update({ where: { id: slotId }, data: { startMin: 900, endMin: 960 } });
  await db.pairing.update({ where: { id: pairingId }, data: { startMin: 900, endMin: 990 } });
  const driftedFallback = await db.session.create({
    data: {
      ...sessionData("drifted-fallback", 0, 0, null),
      shFactor: 0,
      shCount: 0,
      tutees: { create: { tuteeId, status: "UNEXCUSED_ABSENT" } },
      flags: { create: { tutorId, expected: -1, observed: -1, state: "PENDING" } },
    },
  });
  await expect(
    caller().admin.updateTimeSlot({
      id: slotId,
      label: "Tuesday drifted",
      dayOfWeek: 2,
      startMin: 900,
      endMin: 960,
      active: true,
    }),
  ).rejects.toMatchObject({ code: "CONFLICT" });
  await db.session.delete({ where: { id: driftedFallback.id } });
  await db.pairing.update({ where: { id: pairingId }, data: { startMin: 900, endMin: 960 } });

  // 3. Releasing a sibling hold with an unchanged-window evidence edit checks overlap first,
  //    and respects a pre-existing INVALID AUTO card (no duplicate AUTO card issued).
  const secondTutee = await db.tutee.create({
    data: { englishName: "Pre-invalidated Learner", status: "ACTIVE" },
  });
  await db.session.create({
    data: {
      ...sessionData("rel-primary", 900, 960, slotId),
      mergeGroupId: "rel-primary",
      shFactor: 0,
      shCount: 0,
      tutees: { create: { tuteeId, status: "UNEXCUSED_ABSENT" } },
      cards: {
        create: {
          tuteeId,
          color: "RED",
          source: "AUTO",
          reason: "Earlier auto card",
          reviewStatus: "INVALID",
          reviewNote: "Appeal upheld",
          issuedByTutorId: tutorId,
        },
      },
    },
  });
  await db.session.create({
    data: {
      ...sessionData("rel-sibling", 900, 960, otherSlotId),
      mergeGroupId: "rel-primary",
      shFactor: 0,
      shCount: 0,
      tutees: { create: { tuteeId: secondTutee.id, status: "PRESENT" } },
      flags: { create: { tutorId, expected: -1, observed: -1, state: "PENDING" } },
    },
  });
  const blockerSession = await db.session.create({
    data: {
      ...sessionData("rel-overlap", 900, 960, null),
      tutees: { create: { tuteeId: secondTutee.id, status: "PRESENT" } },
    },
  });
  const readPrimary = () =>
    db.session.findUniqueOrThrow({ where: { id: "rel-primary" } });
  const corrInput = async () => {
    const saved = await readPrimary();
    return {
      id: "rel-primary",
      expectedUpdatedAt: saved.updatedAt,
      reason: "Switch status on unchanged window",
      date: saved.date,
      startMin: saved.startMin,
      endMin: saved.endMin,
      tutorStatus: "RESCHEDULED" as const,
      tutorAbsentReason: null,
      comments: saved.comments,
      online: saved.online,
      actualRoomId: saved.actualRoomId,
      ratingPreparedness: 4,
      ratingParticipation: 4,
      ratingUnderstanding: 4,
      ratingBehavior: 4,
      ratingProgress: 4,
      tutees: [
        { tuteeId, status: "UNEXCUSED_ABSENT" as const, absenceReason: null },
        { tuteeId: secondTutee.id, status: "PRESENT" as const, absenceReason: null },
      ],
    };
  };
  await expect(
    caller().corrections.correctAttendance(await corrInput()),
  ).rejects.toMatchObject({ code: "CONFLICT" });

  await db.session.delete({ where: { id: blockerSession.id } });
  await caller().corrections.correctAttendance(await corrInput());
  expect(
    await db.sessionFlag.findUnique({ where: { sessionId: "rel-sibling" } }),
  ).toBeNull();
  expect(await readPrimary()).toMatchObject({ shFactor: 2, shCount: 2 });
  expect(
    await db.disciplinaryCard.findMany({
      where: { sessionId: "rel-primary", tuteeId, source: "AUTO" },
    }),
  ).toMatchObject([{ reviewStatus: "INVALID", reviewNote: "Appeal upheld" }]);
});
