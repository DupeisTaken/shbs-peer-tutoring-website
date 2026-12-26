import { describe, expect, it, vi } from "vitest";
import { rankRoomCandidates } from "~/lib/room-allocation";
import {
  allocateRoom,
  allocateSlotCohort,
  assertRoomVersion,
  notifyRoomShortage,
} from "./room-allocation";
import type { TransactionDb } from "./transactions";

const schedule = {
  id: "changed",
  termId: "period",
  tutorId: "tutor",
  tuteeIds: ["student-a", "student-b"],
  scheduleConfirmed: true,
  dayOfWeek: 1,
  startMin: 600,
  endMin: 660,
};
const current = {
  roomMode: "AUTO" as const,
  roomId: null,
  roomNeedsAssignment: false,
  roomShortageKey: null,
  roomVersion: 2,
};
type Booking = {
  id: string;
  groupId?: string | null;
  roomId: string;
  tutorId: string;
  dayOfWeek: number;
  startMin: number;
  endMin: number;
  tutees: { tuteeId: string }[];
};
function booking(
  id: string,
  roomId: string,
  tutorId = "other",
  tutees: string[] = [],
  duration = 60,
): Booking {
  return {
    id,
    roomId,
    tutorId,
    dayOfWeek: 2,
    startMin: 600,
    endMin: 600 + duration,
    tutees: tutees.map((tuteeId) => ({ tuteeId })),
  };
}
/** Small evidence fixtures exercise selection; real database constraint/race tests live in routers. */
function fixture(
  bookings: Booking[] = [],
  options: {
    enabled?: boolean;
    blocks?: string[];
    users?: { id: string; tutorId: string | null; studentId: string | null }[];
    ownership?: { tuteeId: string; userId: string }[];
    rooms?: {
      id: string;
      restrictToAllowedSlots: boolean;
      allowedSlots: {
        slotId: string;
        slot: {
          active: boolean;
          dayOfWeek: number;
          startMin: number;
          endMin: number;
        };
      }[];
    }[];
  } = {},
) {
  // Supply the new raw read with the same canonical evidence as the legacy
  // findMany doubles below. SQL precedence itself is covered against PostgreSQL.
  const tutorUsers = new Map<string, string>();
  const tuteeUsers = new Map(
    (options.ownership ?? []).map((row) => [row.tuteeId, row.userId]),
  );
  for (const user of options.users ?? []) {
    if (user.tutorId) tutorUsers.set(user.tutorId, user.id);
    if (user.studentId) tuteeUsers.set(user.studentId, user.id);
  }
  const canonicalRows = [
    ...[...tutorUsers].map(([profileId, userId]) => ({
      role: "tutor",
      profileId,
      userId,
    })),
    ...[...tuteeUsers].map(([profileId, userId]) => ({
      role: "tutee",
      profileId,
      userId,
    })),
  ];
  const successorRows: { sourcePairingId: string; targetPairingId: string }[] = [];
  const planExecutions: { planId: string; tutorId: string }[] = [];
  const originalParticipants: { id: string; planId: string; tuteeId: string }[] = [];
  const participantExecutions: { participantId: string; tuteeId: string }[] = [];
  const db = {
    $executeRaw: vi.fn().mockResolvedValue(1),
    $queryRaw: vi.fn().mockResolvedValue(canonicalRows),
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
    programFeature: {
      findMany: vi
        .fn()
        .mockResolvedValue([
          { key: "AUTO_ASSIGN_ROOMS", enabled: options.enabled ?? true },
        ]),
    },
    room: {
      findMany: vi.fn().mockResolvedValue(
        options.rooms ?? [
          { id: "a", restrictToAllowedSlots: false, allowedSlots: [] },
          { id: "b", restrictToAllowedSlots: false, allowedSlots: [] },
        ],
      ),
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) =>
        (
          options.rooms ?? [
            { id: "a", restrictToAllowedSlots: false, allowedSlots: [] },
            { id: "b", restrictToAllowedSlots: false, allowedSlots: [] },
          ]
        ).find((room) => room.id === where.id) ?? null,
      ),
      count: vi.fn().mockResolvedValue(1),
    },
    pairing: {
      findMany: vi.fn().mockResolvedValue(bookings),
      findFirst: vi.fn().mockResolvedValue(null),
      findUnique: vi.fn().mockResolvedValue(null),
      update: vi.fn().mockResolvedValue(null),
      updateMany: vi.fn(
        async (arg?: { where?: { id?: { in?: string[] } } }) => ({
          count: arg?.where?.id?.in?.length ?? 1,
        }),
      ),
    },
    roomUnavailability: {
      findMany: vi
        .fn()
        .mockResolvedValue(
          (options.blocks ?? []).map((roomId) => ({ roomId })),
        ),
      findFirst: vi.fn().mockResolvedValue(null),
    },
    user: { findMany: vi.fn().mockResolvedValue(options.users ?? []) },
    tutorProfileOwnership: { findMany: vi.fn().mockResolvedValue([]) },
    studentProfileOwnership: {
      findMany: vi.fn().mockResolvedValue(options.ownership ?? []),
    },
    notification: { createMany: vi.fn().mockResolvedValue({ count: 1 }) },
  };
  return { raw: db, db: db as unknown as TransactionDb, successorRows, planExecutions, originalParticipants, participantExecutions };
}

describe("automatic room ranking", () => {
  it("retains its original dated reservation through a successor without excluding another session", async () => {
    const { db, raw, successorRows } = fixture();
    successorRows.push({ sourcePairingId: "retained-original", targetPairingId: schedule.id });
    const own = {
      id: "dated-own", planId: "own-plan", date: "2026-11-02",
      startMin: 600, endMin: 660, roomId: "a",
      plan: { tutorId: "other", originalDate: "2026-11-02", assignments: [{ pairingId: "retained-original" }] },
      participants: [{ id: "member", tuteeId: "other-student" }],
    };
    raw.sessionPlanCohort.findMany.mockResolvedValue([own]);
    await expect(allocateRoom(db, schedule, {}, current)).resolves.toMatchObject({ roomId: "a" });
    raw.sessionPlanCohort.findMany.mockResolvedValue([own, {
      ...own, id: "dated-independent", planId: "independent-plan",
      plan: { ...own.plan, assignments: [{ pairingId: "independent" }] },
    }]);
    // Automatic ranking avoids the room occupied by an independent dated session,
    // while explicit FIXED room selection remains non-binding.
    await expect(allocateRoom(db, schedule, {}, current)).resolves.toMatchObject({ roomId: "b" });
    await expect(allocateRoom(db, schedule, { roomMode: "FIXED", roomId: "a" }, current)).resolves.toMatchObject({ roomId: "a" });
  });
  it("excludes an otherwise preferred room occupied by another tutor's dated exception", async () => {
    const { db, raw } = fixture();
    raw.sessionPlanCohort.findMany.mockResolvedValue([
      {
        id: "dated",
        planId: "dated-plan",
        date: "2026-11-02",
        startMin: 610,
        endMin: 655,
        roomId: "a",
        plan: {
          tutorId: "other",
          originalDate: "2026-11-01",
          assignments: [{ pairingId: "other-pairing" }],
        },
        participants: [{ id: "other-commitment", tuteeId: "other-student" }],
      },
    ]);
    expect((await allocateRoom(db, schedule, {}, current)).roomId).toBe("b");
    await expect(
      allocateRoom(db, schedule, { roomMode: "FIXED", roomId: "a" }, current),
    ).resolves.toMatchObject({ roomId: "a" });
  });
  it("counts an explicit combined reservation once for usage instead of once per subject", async () => {
    const { db } = fixture([
      { ...booking("group-a", "a"), groupId: "one-explicit-group" },
      { ...booking("group-b", "a"), groupId: "one-explicit-group" },
      booking("independent", "b", "other", [], 90),
    ]);
    expect((await allocateRoom(db, schedule, {}, current)).roomId).toBe("a");
  });
  it.each([
    { firstMinutes: 120, lastMinutes: 30, expectedRoom: "a" },
    { firstMinutes: 30, lastMinutes: 120, expectedRoom: "b" },
  ])(
    "uses the last subject row's minutes for interleaved reservation evidence ($firstMinutes then $lastMinutes)",
    async ({ firstMinutes, lastMinutes, expectedRoom }) => {
      const { db } = fixture([
        {
          ...booking("first-subject", "a", "other", [], firstMinutes),
          groupId: "combined",
        },
        booking("other-room", "b", "other", [], 90),
        {
          ...booking("last-subject", "a", "other", [], lastMinutes),
          groupId: "combined",
        },
      ]);
      expect(await allocateRoom(db, schedule, {}, current)).toEqual({
        roomId: expectedRoom,
        roomMode: "AUTO",
        roomOutcome: "ASSIGNED",
        roomNeedsAssignment: false,
        roomShortageKey: null,
      });
    },
  );
  it("keeps reservation usage scoped to its room even when group evidence spans rooms", async () => {
    const { db } = fixture([
      {
        ...booking("first-room", "a", "other", [], 120),
        groupId: "combined",
      },
      {
        ...booking("second-room", "b", "other", [], 30),
        groupId: "combined",
      },
    ]);
    expect((await allocateRoom(db, schedule, {}, current)).roomId).toBe("b");
  });
  it("refuses a conflict from the final room check after candidate selection", async () => {
    const { db, raw } = fixture();
    raw.pairing.findFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ id: "room-conflict" });
    await expect(allocateRoom(db, schedule, {}, current)).rejects.toMatchObject({
      code: "CONFLICT",
      message: "That room is already booked during the selected time.",
    });
    expect(raw.pairing.findFirst.mock.lastCall).toMatchObject([
      { where: { roomId: "a", termId: schedule.termId } },
    ]);
  });
  it("ranks participant count ahead of tutor preference and occupied minutes", () => {
    expect(
      rankRoomCandidates([
        {
          id: "tutor",
          familiarParticipants: 1,
          familiarTutor: true,
          occupiedMinutes: 0,
        },
        {
          id: "students",
          familiarParticipants: 2,
          familiarTutor: false,
          occupiedMinutes: 500,
        },
      ])[0]?.id,
    ).toBe("students");
  });
  it("uses tutor familiarity on equal counts, then minutes and stable ID", () => {
    const candidate = {
      familiarParticipants: 2,
      familiarTutor: true,
      occupiedMinutes: 90,
    };
    expect(
      rankRoomCandidates([
        { id: "z", ...candidate },
        { id: "a", ...candidate },
        { id: "b", ...candidate, occupiedMinutes: 10 },
        { id: "c", ...candidate, familiarTutor: false, occupiedMinutes: 0 },
      ]).map((row) => row.id),
    ).toEqual(["b", "a", "z", "c"]);
  });
  it("selects the room familiar to more students even when the tutor knows the alternative", async () => {
    const { db } = fixture([
      booking("1", "a", "tutor"),
      booking("2", "b", "other", ["student-a", "student-b"]),
    ]);
    expect((await allocateRoom(db, schedule, {}, current)).roomId).toBe("b");
  });
  it("repeated bookings and duplicate roster evidence give each participant one vote", async () => {
    const { db } = fixture([
      booking("1", "a", "other", ["student-a", "student-a"]),
      booking("2", "a", "other", ["student-a"]),
      booking("3", "b", "tutor"),
    ]);
    expect(
      (
        await allocateRoom(
          db,
          { ...schedule, tuteeIds: ["student-a", "student-a"] },
          {},
          current,
        )
      ).roomId,
    ).toBe("b");
  });
  it("canonical linked identity connects historical aliases and deduplicates current tutees", async () => {
    const { db } = fixture(
      [booking("1", "a", "other", ["old-a"]), booking("2", "b", "tutor")],
      {
        users: [{ id: "account", tutorId: null, studentId: "student-a" }],
        ownership: [
          { tuteeId: "old-a", userId: "account" },
          { tuteeId: "student-b", userId: "account" },
        ],
      },
    );
    expect((await allocateRoom(db, schedule, {}, current)).roomId).toBe("b");
  });
  it("retains an eligible automatic room before considering better scoring alternatives", async () => {
    const { db } = fixture([
      booking("1", "b", "tutor", ["student-a", "student-b"]),
    ]);
    expect(
      await allocateRoom(db, schedule, {}, { ...current, roomId: "a" }),
    ).toMatchObject({ roomId: "a", roomOutcome: "RETAINED" });
  });
  it("recognizes the same person across roles while counting tutor and tutee votes separately", async () => {
    const { db } = fixture(
      [
        booking("1", "a", "other", ["former-student"]),
        booking("2", "b", "other", ["student-b"]),
      ],
      {
        users: [
          { id: "same-person", tutorId: "tutor", studentId: "student-a" },
        ],
        ownership: [{ tuteeId: "former-student", userId: "same-person" }],
      },
    );
    expect((await allocateRoom(db, schedule, {}, current)).roomId).toBe("a");
  });
  it("filters blackouts before continuity and balances only when continuity ties", async () => {
    const { db } = fixture(
      [booking("1", "a", "tutor", ["student-a", "student-b"])],
      { blocks: ["a"] },
    );
    expect((await allocateRoom(db, schedule, {}, current)).roomId).toBe("b");
    const balanced = fixture([booking("1", "a", "other", [], 120)]);
    expect(
      (await allocateRoom(balanced.db, schedule, {}, current)).roomId,
    ).toBe("b");
  });
  it("rejects overlapping copied intervals but permits adjacency and different weekdays", async () => {
    const overlap = {
      ...booking("1", "a"),
      dayOfWeek: 1,
      startMin: 650,
      endMin: 700,
    };
    const adjacent = {
      ...booking("2", "b"),
      dayOfWeek: 1,
      startMin: 660,
      endMin: 700,
    };
    const { db } = fixture([overlap, adjacent]);
    expect((await allocateRoom(db, schedule, {}, current)).roomId).toBe("b");
  });
  it("returns visible shortage with a stable material-change signature", async () => {
    const { db } = fixture([], { blocks: ["a", "b"] });
    const first = await allocateRoom(db, schedule, {}, current);
    const same = await allocateRoom(
      db,
      { ...schedule, tuteeIds: [...schedule.tuteeIds].reverse() },
      {},
      current,
    );
    expect(first).toMatchObject({
      roomId: null,
      roomNeedsAssignment: true,
      roomOutcome: "UNAVAILABLE",
    });
    expect(first.roomShortageKey).toBe(same.roomShortageKey);
  });
  it("requires explicit fixed-room release, and preserves intentional no-room on tutor scheduling", async () => {
    const { db } = fixture();
    await expect(
      allocateRoom(
        db,
        schedule,
        { roomMode: "AUTO" },
        { ...current, roomMode: "FIXED", roomId: "a" },
      ),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(
      await allocateRoom(
        db,
        schedule,
        { roomMode: "AUTO", releaseRoomToAuto: true },
        { ...current, roomMode: "FIXED", roomId: "a" },
      ),
    ).toMatchObject({ roomMode: "AUTO", roomId: "a" });
    expect(
      await allocateRoom(db, schedule, {}, { ...current, roomMode: "NONE" }),
    ).toMatchObject({ roomMode: "NONE", roomId: null, roomOutcome: "NONE" });
  });
  it("disabled automation preserves existing room and still checks its constraints", async () => {
    const { db, raw } = fixture([], { enabled: false });
    expect(
      await allocateRoom(db, schedule, {}, { ...current, roomId: "a" }),
    ).toMatchObject({ roomId: "a", roomOutcome: "DISABLED" });
    expect(raw.pairing.findFirst).toHaveBeenCalled();
    expect(raw.room.findMany).not.toHaveBeenCalled();
    raw.pairing.findFirst.mockResolvedValue({ id: "conflict" });
    await expect(
      allocateRoom(db, schedule, {}, { ...current, roomId: "a" }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
  });
  it("unconfirmed schedule never selects a room and legacy changes are explicit", async () => {
    const { db, raw } = fixture();
    expect(
      await allocateRoom(
        db,
        { ...schedule, scheduleConfirmed: false },
        {},
        current,
      ),
    ).toMatchObject({ roomOutcome: "AWAITING" });
    expect(raw.room.findMany).not.toHaveBeenCalled();
    expect(
      await allocateRoom(
        db,
        schedule,
        {},
        { ...current, roomMode: "LEGACY" },
        { preserveLegacy: true },
      ),
    ).toMatchObject({ roomMode: "LEGACY", roomId: null });
    expect(
      await allocateRoom(db, schedule, {}, { ...current, roomMode: "LEGACY" }),
    ).toMatchObject({ roomMode: "AUTO", roomId: "a" });
  });
  it("reads history and utilization only from the scheduled term", async () => {
    const { db, raw } = fixture();
    await allocateRoom(db, schedule, {}, current);
    expect(raw.pairing.findMany.mock.calls[0]).toMatchObject([
      { where: { termId: "period", scheduleConfirmed: true } },
    ]);
  });
  it("refuses a stale independent schedule version", () => {
    expect(() => assertRoomVersion(current, 1)).toThrow("Reload");
    expect(() => assertRoomVersion(current, 2)).not.toThrow();
  });
  it("suppresses unchanged shortage notices and uses the caller transaction", async () => {
    const { db, raw } = fixture([], {
      users: [{ id: "admin", tutorId: null, studentId: null }, { id: "head", tutorId: null, studentId: null }],
      blocks: ["a", "b"],
    });
    const allocation = await allocateRoom(db, schedule, {}, current);
    await notifyRoomShortage(
      db,
      "pairing",
      allocation,
      allocation.roomShortageKey,
    );
    expect(raw.notification.createMany).not.toHaveBeenCalled();
    await notifyRoomShortage(db, "pairing", allocation, null);
    expect(raw.notification.createMany).toHaveBeenCalledTimes(1);
    expect(raw.user.findMany.mock.lastCall).toMatchObject([
      { where: { role: { in: ["ADMIN", "HEAD"] }, suspendedAt: null, mergedIntoId: null } },
    ]);
    expect(raw.notification.createMany).toHaveBeenCalledExactlyOnceWith({ data: [
      expect.objectContaining({ userId: "admin" }) as unknown,
      expect.objectContaining({ userId: "head" }) as unknown,
    ] });
  });
  it("skips rooms restricted to other catalog time slots during automatic and fixed allocation", async () => {
    const { db } = fixture([], {
      rooms: [
        {
          id: "a",
          restrictToAllowedSlots: true,
          allowedSlots: [
            {
              slotId: "other-slot",
              slot: { active: true, dayOfWeek: 4, startMin: 970, endMin: 1015 },
            },
          ],
        },
        {
          id: "b",
          restrictToAllowedSlots: true,
          allowedSlots: [
            {
              slotId: "mon-slot",
              slot: { active: true, dayOfWeek: 1, startMin: 600, endMin: 660 },
            },
          ],
        },
      ],
    });
    expect(
      (
        await allocateRoom(
          db,
          { ...schedule, timeSlotId: "mon-slot" },
          {},
          current,
        )
      ).roomId,
    ).toBe("b");
    await expect(
      allocateRoom(
        db,
        { ...schedule, timeSlotId: "mon-slot" },
        { roomMode: "FIXED", roomId: "a" },
        current,
      ),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      message: "That room is unavailable during the selected time.",
    });
  });

  it("allocateSlotCohort preserves pairing id and never excludes an unrelated booking whose id collides with slot.id", async () => {
    const collidingId = "shared-slot-and-pairing-id";
    const linkedPairing = {
      id: "cohort-pairing",
      termId: "term",
      tutorId: "tutor-cohort",
      timeSlotId: collidingId,
      groupId: null,
      group: null,
      dayOfWeek: 1,
      startMin: 600,
      endMin: 660,
      scheduleConfirmed: true,
      scheduleEffectiveFrom: null,
      roomId: null,
      roomMode: "AUTO" as const,
      roomNeedsAssignment: false,
      roomShortageKey: null,
      roomVersion: 1,
      term: { active: true },
      tutees: [{ tuteeId: "tutee-cohort", tutee: { status: "ACTIVE" } }],
    };
    const unrelatedCollidingBooking = {
      id: collidingId,
      termId: "term",
      groupId: null,
      roomId: "a",
      tutorId: "tutor-other",
      dayOfWeek: 1,
      startMin: 600,
      endMin: 660,
      tutees: [{ tuteeId: "tutee-other" }],
    };

    const { db, raw } = fixture([unrelatedCollidingBooking]);
    const updates: Array<{ where: { id: string }; data: { roomId?: string | null } }> = [];
    raw.pairing.findMany = vi.fn(async (arg?: { where?: { timeSlotId?: string; roomId?: unknown } }) => {
      if (arg?.where?.timeSlotId === collidingId) return [linkedPairing];
      if (arg?.where?.roomId && typeof arg.where.roomId === "object") {
        return [unrelatedCollidingBooking];
      }
      return [];
    });
    raw.pairing.findFirst = vi.fn(async (arg?: { where?: { roomId?: string; id?: { not?: string; notIn?: string[] } } }) => {
      const excluded = new Set<string>([
        ...(arg?.where?.id?.not ? [arg.where.id.not] : []),
        ...(arg?.where?.id?.notIn ?? []),
      ]);
      if (arg?.where?.roomId === "a" && !excluded.has(unrelatedCollidingBooking.id)) {
        return { id: unrelatedCollidingBooking.id };
      }
      return null;
    });
    raw.pairing.update = vi.fn(async (arg: { where: { id: string }; data: { roomId?: string | null } }) => {
      updates.push(arg);
      return arg;
    });

    await allocateSlotCohort(db, {
      id: collidingId,
      dayOfWeek: 1,
      startMin: 600,
      endMin: 660,
    });

    // Room "a" is occupied by unrelated booking with id === slot.id; cohort pairing MUST land in "b"!
    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({
      where: { id: "cohort-pairing" },
      data: { roomId: "b" },
    });
  });
});
