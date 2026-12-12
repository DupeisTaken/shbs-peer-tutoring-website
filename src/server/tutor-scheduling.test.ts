import { describe, expect, it, vi } from "vitest";
import { allocateRoom, roomUnitSchedule } from "./room-allocation";
import {
  assertPairingGroupsRemainEligible,
  assertTutorScheduleAvailable,
  assertTutorScheduleCohortAvailable,
  findParticipantScheduleConflict,
  scheduleParticipantKeys,
} from "./tutor-scheduling";
import type { TransactionDb } from "./transactions";

const candidate = {
  termId: "current",
  tutorId: "tutor",
  scheduleConfirmed: true,
  dayOfWeek: 1,
  startMin: 600,
  endMin: 660,
};
type Row = typeof candidate & {
  id: string;
  groupId?: string | null;
  subject?: string;
  tutees?: { tuteeId: string; status?: "ACTIVE" | "INACTIVE" }[];
  scheduleEffectiveFrom?: string | null;
};

/** Query-aware fixture verifies the server predicate, rather than returning an
 * unconditional conflict that could hide wrong term/weekday/exclusion logic. */
function fixture(rows: Row[] = []) {
  const successorRows: { sourcePairingId: string; targetPairingId: string }[] = [];
  const planExecutions: { planId: string; tutorId: string }[] = [];
  const originalParticipants: { id: string; planId: string; tuteeId: string }[] = [];
  const participantExecutions: { participantId: string; tuteeId: string }[] = [];
  const users: { id: string; tutorId: string | null; studentId: string | null }[] = [];
  const tutorOwnerships: { tutorId: string; userId: string }[] = [];
  const studentOwnerships: { tuteeId: string; userId: string }[] = [];
  const consolidations: { kind: "TUTOR" | "TUTEE"; sourceId: string; targetId: string; active: boolean }[] = [];

  const matchesTutor = (row: Row, predicate: unknown): boolean => {
    if (typeof predicate === "string") return row.tutorId === predicate;
    if (predicate && typeof predicate === "object" && "in" in predicate) {
      return (predicate as { in: string[] }).in.includes(row.tutorId);
    }
    return false;
  };
  const matchesTutees = (row: Row, predicate: unknown): boolean => {
    const some = (predicate as {
      some?: {
        tuteeId?: { in: string[] };
        tutee?: { status?: { not: string } };
      };
    })?.some;
    if (!some?.tuteeId?.in) return false;
    return (row.tutees ?? []).some(
      (member) =>
        some.tuteeId!.in.includes(member.tuteeId) &&
        (some.tutee?.status?.not
          ? (member.status ?? "ACTIVE") !== some.tutee.status.not
          : true),
    );
  };

  const findFirst = vi.fn(
    async ({ where }: { where: Record<string, unknown> }) =>
      rows.find((row) => {
        const excluded = where.id as { notIn: string[] } | undefined;
        const constraints = where.AND as { id: { notIn: string[] } }[] | undefined;
        const orClauses = where.OR as Record<string, unknown>[] | undefined;
        const participantMatches = orClauses
          ? orClauses.some(
              (clause) =>
                (clause.tutorId !== undefined && matchesTutor(row, clause.tutorId)) ||
                (clause.tutees !== undefined && matchesTutees(row, clause.tutees)),
            )
          : matchesTutor(row, where.tutorId);
        return (
          row.termId === where.termId &&
          participantMatches &&
          row.scheduleConfirmed &&
          row.dayOfWeek === where.dayOfWeek &&
          row.startMin < (where.startMin as { lt: number }).lt &&
          row.endMin > (where.endMin as { gt: number }).gt &&
          !excluded?.notIn.includes(row.id) &&
          !constraints?.some((clause) => clause.id.notIn.includes(row.id))
        );
      }) ?? null,
  );
  const raw = {
    $executeRaw: vi.fn().mockResolvedValue(1),
    // This fixture has no direct or retained ownership; role:id keys stay distinct.
    $queryRaw: vi.fn().mockResolvedValue([]),
    pairing: { findFirst, findMany: vi.fn() },
    pairingTutee: {
      findMany: vi.fn(
        async ({
          where,
        }: {
          where: { pairingId: { in: string[] }; tutee?: { status?: { not: string } } };
        }) =>
          rows
            .filter((row) => where.pairingId.in.includes(row.id))
            .flatMap((row) =>
              (row.tutees ?? [])
                .filter((member) =>
                  where.tutee?.status?.not
                    ? (member.status ?? "ACTIVE") !== where.tutee.status.not
                    : true,
                )
                .map((member) => ({ tuteeId: member.tuteeId })),
            ),
      ),
    },
    room: { count: vi.fn().mockResolvedValue(1) },
    schoolCalendarDay: { findMany: vi.fn().mockResolvedValue([]) },
    programCalendarDay: { findMany: vi.fn().mockResolvedValue([]) },
    scheduledProgramRefresh: { findMany: vi.fn().mockResolvedValue([]) },
    programSettings: {
      findUnique: vi.fn().mockResolvedValue({ timeZone: "Asia/Shanghai" }),
    },
    term: {
      findUniqueOrThrow: vi
        .fn()
        .mockResolvedValue({ startDate: null, endDate: null }),
    },
    pairingExecutionSuccessor: {
      findMany: vi.fn(async ({ where }: { where?: { targetPairingId: { in: string[] } } }) =>
        successorRows.filter((row) => !where || where.targetPairingId.in.includes(row.targetPairingId))),
    },
    sessionPlanExecution: {
      findMany: vi.fn(async ({ where }: { where: { planId: { in: string[] } } }) =>
        planExecutions.filter((row) => where.planId.in.includes(row.planId))),
    },
    sessionPlanParticipant: {
      findMany: vi.fn(async ({ where }: { where: { planId: { in: string[] } } }) =>
        originalParticipants.filter((row) => where.planId.in.includes(row.planId))),
    },
    sessionParticipantExecution: {
      findMany: vi.fn(async ({ where }: { where: { participantId: { in: string[] } } }) =>
        participantExecutions.filter((row) => where.participantId.in.includes(row.participantId))),
    },
    sessionPlanCohort: { findMany: vi.fn().mockResolvedValue([]) },
    sessionPlanningRequest: { findMany: vi.fn().mockResolvedValue([]) },
    user: {
      findMany: vi.fn(async () => users),
    },
    tutorProfileOwnership: {
      findMany: vi.fn(async () => tutorOwnerships),
    },
    studentProfileOwnership: {
      findMany: vi.fn(async () => studentOwnerships),
    },
    participantConsolidation: {
      findMany: vi.fn(async () => consolidations.filter((row) => row.active)),
    },
  };
  return {
    raw,
    db: raw as unknown as TransactionDb,
    successorRows,
    planExecutions,
    originalParticipants,
    participantExecutions,
    users,
    tutorOwnerships,
    studentOwnerships,
    consolidations,
  };
}

describe("authoritative tutor scheduling", () => {
  it("excludes retained recurrence evidence while still rejecting an unrelated live collision", async () => {
    const rows = [{ ...candidate, id: "retained-original" }];
    const { db, successorRows } = fixture(rows);
    successorRows.push({ sourcePairingId: "retained-original", targetPairingId: "current-successor" });
    await expect(assertTutorScheduleAvailable(db, candidate)).resolves.toBeUndefined();
    rows.push({ ...candidate, id: "independent-live" });
    await expect(assertTutorScheduleAvailable(db, candidate)).rejects.toMatchObject({ code: "CONFLICT" });
  });
  it.each(["tutor", "learner"] as const)("reserves the mapped %s of a dated commitment", async (role) => {
    const { db, raw, planExecutions, originalParticipants, participantExecutions } = fixture();
    raw.sessionPlanCohort.findMany.mockResolvedValue([{
      id: "dated", planId: "dated-plan", date: "2026-11-02",
      startMin: 610, endMin: 655, roomId: null,
      plan: { tutorId: "original-tutor", originalDate: "2026-11-01", assignments: [] },
      participants: [{ tuteeId: "original-learner" }],
    }]);
    planExecutions.push({ planId: "dated-plan", tutorId: role === "tutor" ? "tutor" : "other" });
    originalParticipants.push({ id: "member", planId: "dated-plan", tuteeId: "original-learner" });
    participantExecutions.push({ participantId: "member", tuteeId: "current-learner" });
    await expect(allocateRoom(db, { ...candidate, tuteeIds: role === "learner" ? ["current-learner"] : [] }, { roomMode: "NONE" })).rejects.toMatchObject({ code: "CONFLICT" });
  });
  it("refuses a recurring write that overlaps an agreed dated exception", async () => {
    const { db, raw } = fixture();
    raw.sessionPlanCohort.findMany.mockResolvedValue([
      {
        id: "dated",
        planId: "dated-plan",
        date: "2026-11-02",
        startMin: 610,
        endMin: 655,
        roomId: null,
        plan: { tutorId: "tutor", originalDate: "2026-11-01", assignments: [] },
        participants: [{ tuteeId: "learner" }],
      },
    ]);
    await expect(
      assertTutorScheduleAvailable(db, candidate),
    ).rejects.toMatchObject({ code: "CONFLICT" });
  });
  it.each(["NONE", "AUTO", "FIXED"] as const)(
    "rejects an external collision before %s room intent or room shortage work",
    async (roomMode) => {
      const { db, raw } = fixture([{ ...candidate, id: "unlinked" }]);
      await expect(
        allocateRoom(
          db,
          { ...candidate, tuteeIds: [] },
          { roomMode, roomId: roomMode === "FIXED" ? "room" : undefined },
        ),
      ).rejects.toMatchObject({ code: "CONFLICT" });
      expect(raw.room.count).not.toHaveBeenCalled();
    },
  );
  it("excludes a complete explicit unit but never an unrelated equal-time row", async () => {
    const rows = ["primary", "sibling", "independent"].map((id) => ({
      ...candidate,
      id,
    }));
    const { db } = fixture(rows);
    await expect(
      assertTutorScheduleAvailable(db, {
        ...candidate,
        id: "primary",
        excludePairingIds: ["sibling"],
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(
      assertTutorScheduleAvailable(fixture(rows.slice(0, 2)).db, {
        ...candidate,
        id: "primary",
        excludePairingIds: ["sibling"],
      }),
    ).resolves.toBeUndefined();
  });
  it("includes confirmed schedules with no slot link and allows adjacency, other terms, tutors and weekdays", async () => {
    const rows = [
      { ...candidate, id: "adjacent", startMin: 660, endMin: 720 },
      { ...candidate, id: "past", termId: "past" },
      { ...candidate, id: "other", tutorId: "other" },
      { ...candidate, id: "day", dayOfWeek: 2 },
      { ...candidate, id: "placeholder", scheduleConfirmed: false },
    ];
    await expect(
      assertTutorScheduleAvailable(fixture(rows).db, candidate),
    ).resolves.toBeUndefined();
    await expect(
      assertTutorScheduleAvailable(
        fixture([{ ...candidate, id: "copied" }]).db,
        candidate,
      ),
    ).rejects.toMatchObject({ code: "CONFLICT" });
  });
  it("ignores unconfirmed candidate placeholders without reading occupancy", async () => {
    const { db, raw } = fixture([{ ...candidate, id: "other" }]);
    await expect(
      assertTutorScheduleAvailable(db, {
        ...candidate,
        scheduleConfirmed: false,
      }),
    ).resolves.toBeUndefined();
    expect(raw.pairing.findFirst).not.toHaveBeenCalled();
  });
  it("rejects independent final-cohort collisions before observing stale source times", async () => {
    const { db, raw } = fixture();
    await expect(
      assertTutorScheduleCohortAvailable(db, [
        { ...candidate, memberIds: ["a", "b"] },
        { ...candidate, memberIds: ["c"] },
      ]),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(raw.pairing.findFirst).not.toHaveBeenCalled();
  });
  it("excludes all old cohort members while checking its distinct final units against external bookings", async () => {
    const { db, raw } = fixture([
      { ...candidate, id: "old-a" },
      { ...candidate, id: "old-b" },
    ]);
    await expect(
      assertTutorScheduleCohortAvailable(db, [
        { ...candidate, memberIds: ["old-a"], dayOfWeek: 2 },
        { ...candidate, memberIds: ["old-b"], tutorId: "other" },
      ]),
    ).resolves.toBeUndefined();
    expect(raw.pairing.findFirst.mock.calls[0]?.[0].where.id).toEqual({
      notIn: ["old-a", "old-b"],
    });
    await expect(
      assertTutorScheduleCohortAvailable(
        fixture([{ ...candidate, id: "external" }]).db,
        [{ ...candidate, memberIds: ["old-a", "old-b"] }],
      ),
    ).rejects.toMatchObject({ code: "CONFLICT" });
  });
  it("propagates occupancy read failures instead of authorizing the write", async () => {
    const { db, raw } = fixture();
    raw.pairing.findFirst.mockRejectedValueOnce(
      new Error("Occupancy read unavailable"),
    );
    await expect(
      allocateRoom(db, { ...candidate, tuteeIds: [] }, { roomMode: "NONE" }),
    ).rejects.toThrow("Occupancy read unavailable");
  });
  it("never leaks a unit's old roomId into tutor/participant weekly availability checks", async () => {
    const { db, raw } = fixture();
    raw.sessionPlanCohort.findMany.mockResolvedValue([
      {
        id: "other-room-cohort",
        planId: "other-plan",
        date: "2026-11-02",
        startMin: 600,
        endMin: 645,
        roomId: "old-room",
        rescheduled: false,
        refreshSuppressed: false,
        plan: {
          kind: "REGULAR",
          termId: "current",
          tutorId: "other-tutor",
          originalDate: "2026-11-02",
          assignments: [{ pairingId: "other-pairing" }],
        },
        participants: [{ tuteeId: "other-learner", scheduleOverride: false }],
      },
    ]);
    raw.pairing.findMany.mockResolvedValue([
      {
        id: "other-pairing",
        tutorId: "other-tutor",
        termId: "current",
        groupId: null,
        scheduleConfirmed: true,
        dayOfWeek: 1,
        startMin: 600,
        roomId: "old-room",
        term: { active: true },
        tutor: { status: "ACTIVE" },
        tutees: [{ tuteeId: "other-learner" }],
      },
    ]);
    const unitSchedule = roomUnitSchedule([
      {
        id: "moving",
        termId: "current",
        tutorId: "tutor",
        dayOfWeek: 2,
        startMin: 600,
        endMin: 660,
        scheduleConfirmed: true,
        roomId: "old-room",
        roomMode: "AUTO",
        roomNeedsAssignment: false,
        roomShortageKey: null,
        roomVersion: 1,
        groupId: null,
        group: null,
        term: { active: true },
        tutees: [{ tuteeId: "my-learner", tutee: { status: "ACTIVE" } }],
      } as unknown as Parameters<typeof roomUnitSchedule>[0][number],
    ]);
    expect("roomId" in unitSchedule).toBe(false);
    await expect(
      assertTutorScheduleAvailable(db, {
        ...unitSchedule,
        dayOfWeek: 1,
        startMin: 600,
        endMin: 660,
      }),
    ).resolves.toBeUndefined();
  });
  it("ignores stale ordinary weekly cohorts after their source pairing moved, while preserving agreed dated exceptions", async () => {
    const { db, raw } = fixture();
    raw.sessionPlanCohort.findMany.mockResolvedValue([
      {
        id: "stale-ordinary",
        planId: "stale-plan",
        date: "2026-11-02",
        startMin: 600,
        endMin: 645,
        roomId: "room-a",
        rescheduled: false,
        refreshSuppressed: false,
        plan: {
          kind: "REGULAR",
          termId: "current",
          tutorId: "tutor",
          originalDate: "2026-11-02",
          assignments: [{ pairingId: "moved-pairing" }],
        },
        participants: [{ tuteeId: "learner-a", scheduleOverride: false }],
      },
    ]);
    // Source pairing has already moved to Tuesday (dayOfWeek: 2).
    raw.pairing.findMany.mockResolvedValue([
      {
        id: "moved-pairing",
        tutorId: "tutor",
        termId: "current",
        groupId: null,
        scheduleConfirmed: true,
        dayOfWeek: 2,
        startMin: 600,
        roomId: "room-a",
        term: { active: true },
        tutor: { status: "ACTIVE" },
        tutees: [{ tuteeId: "learner-a" }],
      },
    ]);
    await expect(
      assertTutorScheduleAvailable(db, {
        ...candidate,
        tuteeIds: ["learner-a"],
      }),
    ).resolves.toBeUndefined();

    // An explicit scheduleOverride participant on that same date still conflicts.
    raw.sessionPlanCohort.findMany.mockResolvedValue([
      {
        id: "agreed-override",
        planId: "stale-plan",
        date: "2026-11-02",
        startMin: 600,
        endMin: 645,
        roomId: "room-a",
        rescheduled: false,
        refreshSuppressed: false,
        plan: {
          kind: "REGULAR",
          termId: "current",
          tutorId: "tutor",
          originalDate: "2026-11-02",
          assignments: [{ pairingId: "moved-pairing" }],
        },
        participants: [{ tuteeId: "learner-a", scheduleOverride: true }],
      },
    ]);
    await expect(
      assertTutorScheduleAvailable(db, {
        ...candidate,
        tuteeIds: ["learner-a"],
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
  });
  it("skips active-period dated session conflicts when validating an inactive historical term", async () => {
    const { db, raw } = fixture();
    raw.term.findUniqueOrThrow.mockResolvedValue({
      active: false,
      startDate: null,
      endDate: null,
    });
    raw.sessionPlanCohort.findMany.mockResolvedValue([
      {
        id: "live-active-cohort",
        planId: "live-plan",
        date: "2026-11-02",
        startMin: 600,
        endMin: 645,
        roomId: "room-a",
        rescheduled: true,
        refreshSuppressed: false,
        plan: {
          kind: "EXTRA",
          termId: "active-term",
          tutorId: "tutor",
          originalDate: "2026-11-02",
          assignments: [],
        },
        participants: [{ tuteeId: "learner-a", scheduleOverride: true }],
      },
    ]);
    await expect(
      assertTutorScheduleAvailable(db, { ...candidate, termId: "past-term" }),
    ).resolves.toBeUndefined();
  });

  it("rejects overlapping recurring pairings for a multi-tutor tutee even when unmaterialized (#1099)", async () => {
    const { db, successorRows } = fixture([
      {
        ...candidate,
        id: "other-tutor-pairing",
        tutorId: "tutor-a",
        tutees: [{ tuteeId: "shared-tutee", status: "ACTIVE" }],
        scheduleEffectiveFrom: "2026-12-01",
      },
    ]);
    await expect(
      assertTutorScheduleAvailable(db, {
        ...candidate,
        tutorId: "tutor-b",
        tuteeIds: ["shared-tutee"],
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    // Adjacent or different weekday remains allowed.
    await expect(
      assertTutorScheduleAvailable(db, {
        ...candidate,
        tutorId: "tutor-b",
        tuteeIds: ["shared-tutee"],
        startMin: 660,
        endMin: 720,
      }),
    ).resolves.toBeUndefined();

    // Excluded or superseded pairing no longer blocks.
    await expect(
      assertTutorScheduleAvailable(db, {
        ...candidate,
        tutorId: "tutor-b",
        tuteeIds: ["shared-tutee"],
        excludePairingIds: ["other-tutor-pairing"],
      }),
    ).resolves.toBeUndefined();
    successorRows.push({
      sourcePairingId: "other-tutor-pairing",
      targetPairingId: "successor-1",
    });
    await expect(
      assertTutorScheduleAvailable(db, {
        ...candidate,
        tutorId: "tutor-b",
        tuteeIds: ["shared-tutee"],
      }),
    ).resolves.toBeUndefined();
  });

  it("ignores INACTIVE tutee rows on existing pairings when checking recurring tutee overlaps (#1099)", async () => {
    const { db } = fixture([
      {
        ...candidate,
        id: "disbanded-tutee-pairing",
        tutorId: "tutor-a",
        tutees: [{ tuteeId: "shared-tutee", status: "INACTIVE" }],
      },
    ]);
    await expect(
      assertTutorScheduleAvailable(db, {
        ...candidate,
        tutorId: "tutor-b",
        tuteeIds: ["shared-tutee"],
      }),
    ).resolves.toBeUndefined();
  });

  it("rejects recurring overlaps for dual-role tutor/tutee users in both directions (#1099)", async () => {
    // Direction 1: user is already scheduled as a tutee, now assigned as tutor at the same time.
    const f1 = fixture([
      {
        ...candidate,
        id: "as-tutee",
        tutorId: "other-tutor",
        tutees: [{ tuteeId: "dual-student", status: "ACTIVE" }],
      },
    ]);
    f1.users.push({
      id: "dual-user",
      tutorId: "dual-tutor",
      studentId: "dual-student",
    });
    await expect(
      assertTutorScheduleAvailable(f1.db, {
        ...candidate,
        tutorId: "dual-tutor",
        tuteeIds: ["unrelated-tutee"],
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    // Direction 2: user is already scheduled as a tutor, now assigned as tutee at the same time (via retained ownership).
    const f2 = fixture([
      {
        ...candidate,
        id: "as-tutor",
        tutorId: "dual-tutor",
        tutees: [{ tuteeId: "someone-else", status: "ACTIVE" }],
      },
    ]);
    f2.tutorOwnerships.push({ tutorId: "dual-tutor", userId: "dual-user" });
    f2.studentOwnerships.push({ tuteeId: "dual-student", userId: "dual-user" });
    await expect(
      assertTutorScheduleAvailable(f2.db, {
        ...candidate,
        tutorId: "other-tutor",
        tuteeIds: ["dual-student"],
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
  });

  it("rejects intra-cohort shared-tutee and dual-role overlaps in assertTutorScheduleCohortAvailable (#1099)", async () => {
    // Two distinct tutors in one cohort sharing a tutee.
    const f1 = fixture();
    await expect(
      assertTutorScheduleCohortAvailable(f1.db, [
        { ...candidate, tutorId: "tutor-a", tuteeIds: ["shared-tutee"], memberIds: ["p1"] },
        { ...candidate, tutorId: "tutor-b", tuteeIds: ["shared-tutee"], memberIds: ["p2"] },
      ]),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(f1.raw.pairing.findFirst).not.toHaveBeenCalled();

    // Two distinct units in one cohort where unit 1's tutor is unit 2's tutee (dual-role User).
    const f2 = fixture();
    f2.users.push({
      id: "dual-user",
      tutorId: "dual-tutor",
      studentId: "dual-student",
    });
    await expect(
      assertTutorScheduleCohortAvailable(f2.db, [
        { ...candidate, tutorId: "dual-tutor", tuteeIds: ["other-student"], memberIds: ["p1"] },
        { ...candidate, tutorId: "other-tutor", tuteeIds: ["dual-student"], memberIds: ["p2"] },
      ]),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(f2.raw.pairing.findFirst).not.toHaveBeenCalled();
  });

  it("hydrates active tuteeIds when omitted on existing pairings and ignores INACTIVE hydrated rows (#1099)", async () => {
    const f1 = fixture([
      {
        ...candidate,
        id: "self-pairing",
        tutorId: "tutor-b",
        tutees: [{ tuteeId: "hydrated-tutee", status: "ACTIVE" }],
      },
      {
        ...candidate,
        id: "other-pairing",
        tutorId: "tutor-a",
        tutees: [{ tuteeId: "hydrated-tutee", status: "ACTIVE" }],
      },
    ]);
    await expect(
      assertTutorScheduleAvailable(f1.db, {
        ...candidate,
        id: "self-pairing",
        tutorId: "tutor-b",
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    const f2 = fixture([
      {
        ...candidate,
        id: "self-pairing",
        tutorId: "tutor-b",
        tutees: [{ tuteeId: "inactive-tutee", status: "INACTIVE" }],
      },
      {
        ...candidate,
        id: "other-pairing",
        tutorId: "tutor-a",
        tutees: [{ tuteeId: "inactive-tutee", status: "ACTIVE" }],
      },
    ]);
    await expect(
      assertTutorScheduleAvailable(f2.db, {
        ...candidate,
        id: "self-pairing",
        tutorId: "tutor-b",
      }),
    ).resolves.toBeUndefined();
  });

  it("keeps direct User links authoritative over stale retained ownerships in forward and reverse expansion (#1099)", async () => {
    // Forward: T1 has stale retained ownership to old-user, but direct User link to new-user.
    // old-user's other student (old-student) must NOT conflict with T1.
    const f1 = fixture([
      {
        ...candidate,
        id: "old-user-pairing",
        tutorId: "unrelated-tutor",
        tutees: [{ tuteeId: "old-student", status: "ACTIVE" }],
      },
    ]);
    f1.tutorOwnerships.push({ tutorId: "t1", userId: "old-user" });
    f1.studentOwnerships.push({ tuteeId: "old-student", userId: "old-user" });
    f1.users.push(
      { id: "new-user", tutorId: "t1", studentId: null },
      { id: "old-user", tutorId: null, studentId: "old-student" },
    );
    await expect(
      assertTutorScheduleAvailable(f1.db, {
        ...candidate,
        tutorId: "t1",
        tuteeIds: ["new-student"],
      }),
    ).resolves.toBeUndefined();

    // Reverse: u1 owns t1 directly and has stale retained StudentProfileOwnership(s-reassigned -> u1),
    // but s-reassigned is now directly linked to u2. s-reassigned must NOT conflict with t1.
    const f2 = fixture([
      {
        ...candidate,
        id: "reassigned-student-pairing",
        tutorId: "unrelated-tutor",
        tutees: [{ tuteeId: "s-reassigned", status: "ACTIVE" }],
      },
    ]);
    f2.users.push(
      { id: "u1", tutorId: "t1", studentId: null },
      { id: "u2", tutorId: null, studentId: "s-reassigned" },
    );
    f2.studentOwnerships.push({ tuteeId: "s-reassigned", userId: "u1" });
    await expect(
      assertTutorScheduleAvailable(f2.db, {
        ...candidate,
        tutorId: "t1",
        tuteeIds: ["other-student"],
      }),
    ).resolves.toBeUndefined();
  });

  it("resolves consolidation target root ownership and tolerates minimal mock DBs (#1099)", async () => {
    // a-old consolidates into z-new; a-old has stale retained owner u-old,
    // while z-new is directly owned by u-new (who also tutors as t-new).
    const f1 = fixture();
    f1.consolidations.push({
      kind: "TUTEE",
      sourceId: "a-old",
      targetId: "z-new",
      active: true,
    });
    f1.studentOwnerships.push({ tuteeId: "a-old", userId: "u-old" });
    f1.users.push({ id: "u-new", tutorId: "t-new", studentId: "z-new" });
    await expect(
      assertTutorScheduleCohortAvailable(f1.db, [
        { ...candidate, tutorId: "t-new", tuteeIds: ["someone"], memberIds: ["p1"] },
        { ...candidate, tutorId: "other-tutor", tuteeIds: ["a-old"], memberIds: ["p2"] },
      ]),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    // Minimal mock DB omitting optional identity delegates still works cleanly.
    const minimalRaw = {
      $executeRaw: vi.fn().mockResolvedValue(1),
      $queryRaw: vi.fn().mockResolvedValue([]),
      pairing: { findFirst: vi.fn().mockResolvedValue(null) },
      pairingExecutionSuccessor: { findMany: vi.fn().mockResolvedValue([]) },
      schoolCalendarDay: { findMany: vi.fn().mockResolvedValue([]) },
      programCalendarDay: { findMany: vi.fn().mockResolvedValue([]) },
      scheduledProgramRefresh: { findMany: vi.fn().mockResolvedValue([]) },
      programSettings: { findUnique: vi.fn().mockResolvedValue({ timeZone: "Asia/Shanghai" }) },
      term: { findUniqueOrThrow: vi.fn().mockResolvedValue({ startDate: null, endDate: null }) },
      sessionPlanCohort: { findMany: vi.fn().mockResolvedValue([]) },
      sessionPlanningRequest: { findMany: vi.fn().mockResolvedValue([]) },
      sessionPlanExecution: { findMany: vi.fn().mockResolvedValue([]) },
      sessionPlanParticipant: { findMany: vi.fn().mockResolvedValue([]) },
      sessionParticipantExecution: { findMany: vi.fn().mockResolvedValue([]) },
    };
    await expect(
      assertTutorScheduleAvailable(minimalRaw as unknown as TransactionDb, {
        ...candidate,
        tuteeIds: ["tutee-1"],
      }),
    ).resolves.toBeUndefined();

    // Pure helpers: self-pairing within one unit does not self-conflict when excluded.
    const keys = {
      tutor: new Map([["t1", "user:u1"]]),
      tutee: new Map([["s1", "user:u1"]]),
    };
    expect([...scheduleParticipantKeys({ tutorId: "t1", tuteeIds: ["s1"] }, keys)]).toEqual([
      "user:u1",
    ]);
    const single = { ...candidate, id: "u1", tutorId: "t1", tuteeIds: ["s1"] };
    expect(findParticipantScheduleConflict(single, [single], ["u1"], keys)).toBeUndefined();
  });
});

describe("management group lifecycle validation", () => {
  const member = (id: string, subject: string, students: string[]) => ({
    ...candidate,
    id,
    groupId: "group",
    subject,
    tutees: students.map((tuteeId) => ({ tuteeId })),
  });
  const complete = [
    member("chem", "Chemistry", ["a", "b"]),
    member("math", "Mathematics", ["a", "b"]),
  ];
  function groupFixture(rows = complete) {
    const { db, raw } = fixture();
    raw.pairing.findMany
      .mockResolvedValueOnce([{ groupId: "group" }])
      .mockResolvedValueOnce(rows);
    return { db, raw };
  }
  it("rejects a subject/roster edit that removes one student's coverage", async () => {
    await expect(
      assertPairingGroupsRemainEligible(groupFixture().db, {
        replacement: {
          id: "chem",
          subject: "Chemistry",
          tuteeIds: ["a"],
          detach: false,
        },
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });
  it("permits a repair of an already invalid group and consistent shared removal", async () => {
    await expect(
      assertPairingGroupsRemainEligible(
        groupFixture([member("chem", "Chemistry", ["a"]), complete[1]!]).db,
        {
          replacement: {
            id: "chem",
            subject: "Chemistry",
            tuteeIds: ["a", "b"],
            detach: false,
          },
        },
      ),
    ).resolves.toBeUndefined();
    await expect(
      assertPairingGroupsRemainEligible(groupFixture().db, {
        tuteeIds: ["a"],
        removeTuteeIds: ["a"],
      }),
    ).resolves.toBeUndefined();
  });
  it("requires an explicit split before deletion leaves a singleton or all rosters empty", async () => {
    await expect(
      assertPairingGroupsRemainEligible(groupFixture().db, {
        removePairingIds: ["chem"],
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(
      assertPairingGroupsRemainEligible(groupFixture().db, {
        removeTuteeIds: ["a", "b"],
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });
  it("includes a prospectively reactivated student's retained links when validating coverage", async () => {
    const { db, raw } = groupFixture([
      member("chem", "Chemistry", ["a", "b"]),
      member("math", "Mathematics", ["a"]),
    ]);
    await expect(
      assertPairingGroupsRemainEligible(db, { activateTuteeIds: ["b"] }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(raw.pairing.findMany.mock.calls[1]).toMatchObject([
      {
        select: {
          tutees: {
            where: {
              OR: [
                { tutee: { status: { not: "INACTIVE" } } },
                { tuteeId: { in: ["b"] } },
              ],
            },
          },
        },
      },
    ]);
  });
});
