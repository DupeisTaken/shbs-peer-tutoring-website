import { beforeEach, describe, expect, it, vi } from "vitest";
import type { RoomMode } from "~/lib/room-allocation";
import type * as RoomAllocationModule from "./room-allocation";

const mocks = vi.hoisted(() => ({
  materializePreCutoverPlansForPairings: vi.fn(),
  allocateRoom: vi.fn(),
  persistRoomUnit: vi.fn(),
  notifyRoomShortage: vi.fn(),
  supersededPairingIds: vi.fn(),
  activePairingRosterWhere: vi.fn(),
  lockPolicy: vi.fn(),
  requirePolicy: vi.fn(),
}));

vi.mock("./policy-acceptance", () => ({
  lockPolicy: mocks.lockPolicy,
  requirePolicy: mocks.requirePolicy,
}));

vi.mock("./session-planning", () => ({
  materializePreCutoverPlansForPairings:
    mocks.materializePreCutoverPlansForPairings,
}));

vi.mock("./room-allocation", async (importOriginal) => {
  const actual = await importOriginal<typeof RoomAllocationModule>();
  return {
    ...actual,
    allocateRoom: mocks.allocateRoom,
    persistRoomUnit: mocks.persistRoomUnit,
    notifyRoomShortage: mocks.notifyRoomShortage,
  };
});

vi.mock("./participant-execution", () => ({
  supersededPairingIds: mocks.supersededPairingIds,
  activePairingRosterWhere: mocks.activePairingRosterWhere,
}));

import {
  partitionReleasedPairingIds,
  readPairingGroups,
  resolvePairingGroupScheduleTransition,
  savePairingGroups,
  shouldClearReleasedPairingRoom,
} from "./pairing-groups";
import type { DomainDb } from "./transactions";

type MockPairingRow = {
  id: string;
  tutorId: string;
  termId: string;
  subject: string;
  groupId: string | null;
  group: { primaryPairingId: string } | null;
  scheduleConfirmed: boolean;
  scheduleEffectiveFrom: string | null;
  dayOfWeek: number;
  startMin: number;
  endMin: number;
  timeSlotId: string | null;
  roomId: string | null;
  roomMode: RoomMode;
  roomNeedsAssignment: boolean;
  roomShortageKey: string | null;
  roomVersion: number;
  room: { id: string; name: string } | null;
  tutees: Array<{
    tuteeId: string;
    tutee: {
      englishName: string;
      status: string;
      user: { username: string | null } | null;
    };
  }>;
};

function makePairing(overrides: Partial<MockPairingRow> & { id: string }): MockPairingRow {
  return {
    tutorId: "tutor-1",
    termId: "term-1",
    subject: "Math",
    groupId: "group-1",
    group: { primaryPairingId: "p1" },
    scheduleConfirmed: true,
    scheduleEffectiveFrom: null,
    dayOfWeek: 1,
    startMin: 900,
    endMin: 960,
    timeSlotId: "slot-mon",
    roomId: "room-1",
    roomMode: "AUTO",
    roomNeedsAssignment: false,
    roomShortageKey: null,
    roomVersion: 1,
    room: { id: "room-1", name: "A101" },
    tutees: [
      {
        tuteeId: "tutee-1",
        tutee: {
          englishName: "Student One",
          status: "ACTIVE",
          user: { username: "student1" },
        },
      },
    ],
    ...overrides,
  };
}

function makeMockTx(options: {
  pairings: MockPairingRow[];
  groups?: Array<{ id: string; tutorId: string; termId: string; primaryPairingId: string }>;
  timeZone?: string;
  calendarDays?: Array<{ date: string; isSchoolDay: boolean; timetableWeekday?: number | null }>;
  events?: string[];
}) {
  const events = options.events ?? [];
  const slots = [
    { id: "slot-mon", label: "Monday", dayOfWeek: 1, startMin: 900, endMin: 960 },
    { id: "slot-tue", label: "Tuesday", dayOfWeek: 2, startMin: 900, endMin: 960 },
    { id: "slot-wed", label: "Wednesday", dayOfWeek: 3, startMin: 900, endMin: 960 },
  ];
  const updateManyCalls: Array<{ where: { id: { in: string[] } }; data: Record<string, unknown> }> = [];
  const tx = {
    $queryRaw: vi.fn().mockResolvedValue([]),
    $executeRaw: vi.fn().mockResolvedValue(0),
    user: {
      findUnique: vi.fn().mockResolvedValue({
        id: "tutor-user-1",
        role: "TUTOR",
        tutorId: "tutor-1",
        tutorAccessRevoked: false,
        suspendedAt: null,
        mergedIntoId: null,
        recoveryVoidedAt: null,
        schoolDeparture: null,
      }),
    },
    term: {
      findFirst: vi.fn().mockResolvedValue({ id: "term-1" }),
    },
    tutor: {
      findUnique: vi.fn().mockResolvedValue({ status: "ACTIVE" }),
    },
    timeSlot: {
      findMany: vi.fn().mockResolvedValue(slots),
    },
    programSettings: {
      findUnique: vi.fn().mockResolvedValue({
        id: "program",
        timeZone: options.timeZone ?? "Asia/Shanghai",
      }),
    },
    schoolCalendarDay: {
      findMany: vi.fn().mockResolvedValue(options.calendarDays ?? []),
    },
    pairing: {
      findMany: vi.fn().mockImplementation(() => Promise.resolve(options.pairings)),
      updateMany: vi.fn().mockImplementation((args: { where: { id: { in: string[] } }; data: Record<string, unknown> }) => {
        events.push("pairing.updateMany");
        updateManyCalls.push(args);
        return Promise.resolve({ count: args.where.id.in.length });
      }),
    },
    pairingGroup: {
      findMany: vi.fn().mockResolvedValue(
        options.groups ?? [{ id: "group-1", tutorId: "tutor-1", termId: "term-1", primaryPairingId: "p1" }],
      ),
      deleteMany: vi.fn().mockResolvedValue({ count: 0 }),
      update: vi.fn().mockImplementation(({ where }: { where: { id: string } }) => {
        events.push("pairingGroup.update");
        return Promise.resolve({ id: where.id });
      }),
      create: vi.fn().mockImplementation(() => {
        events.push("pairingGroup.create");
        return Promise.resolve({ id: "group-new" });
      }),
    },
  };
  return { tx: tx as unknown as DomainDb, rawTx: tx, updateManyCalls };
}

beforeEach(() => {
  mocks.materializePreCutoverPlansForPairings.mockReset().mockResolvedValue(undefined);
  mocks.allocateRoom.mockReset().mockResolvedValue({
    roomId: "room-1",
    roomMode: "AUTO",
    roomNeedsAssignment: false,
    roomShortageKey: null,
  });
  mocks.persistRoomUnit.mockReset().mockResolvedValue(undefined);
  mocks.notifyRoomShortage.mockReset().mockResolvedValue(undefined);
  mocks.supersededPairingIds.mockReset().mockResolvedValue([]);
  mocks.activePairingRosterWhere.mockReset().mockReturnValue({});
  mocks.lockPolicy.mockReset().mockResolvedValue(undefined);
  mocks.requirePolicy.mockReset().mockResolvedValue(undefined);
});

describe("pairing-groups pure helpers (#1062)", () => {
  it("classifies schedule transitions for unchanged, rescheduled, first-time, unscheduled, and regrouped cases", () => {
    const basePrimary = {
      dayOfWeek: 1,
      startMin: 900,
      endMin: 960,
      timeSlotId: "slot-mon",
      scheduleConfirmed: true,
      scheduleEffectiveFrom: "2026-11-02",
    };

    // Unchanged confirmed group keeping same slot preserves scheduleEffectiveFrom.
    expect(
      resolvePairingGroupScheduleTransition(
        {
          existingGroup: { pairingIds: ["p1", "p2"], scheduleConfirmed: true },
          nextPairingIds: ["p2", "p1"],
          primary: basePrimary,
          slot: { id: "slot-mon", dayOfWeek: 1, startMin: 900, endMin: 960 },
        },
        "2026-11-09",
      ),
    ).toMatchObject({
      unchangedMembership: true,
      sameExistingSchedule: true,
      needsRecurringCutoff: false,
      schedule: { scheduleEffectiveFrom: "2026-11-02", scheduleConfirmed: true },
    });

    // Unchanged confirmed group changing slot triggers recurring cutoff.
    expect(
      resolvePairingGroupScheduleTransition(
        {
          existingGroup: { pairingIds: ["p1", "p2"], scheduleConfirmed: true },
          nextPairingIds: ["p1", "p2"],
          primary: basePrimary,
          slot: { id: "slot-tue", dayOfWeek: 2, startMin: 900, endMin: 960 },
        },
        "2026-11-09",
      ),
    ).toMatchObject({
      unchangedMembership: true,
      sameExistingSchedule: false,
      needsRecurringCutoff: true,
      schedule: {
        dayOfWeek: 2,
        timeSlotId: "slot-tue",
        scheduleConfirmed: true,
        scheduleEffectiveFrom: "2026-11-09",
      },
    });

    // First-time confirmation takes effect immediately (null) without cutoff.
    expect(
      resolvePairingGroupScheduleTransition(
        {
          existingGroup: { pairingIds: ["p1", "p2"], scheduleConfirmed: false },
          nextPairingIds: ["p1", "p2"],
          primary: { ...basePrimary, scheduleConfirmed: false, scheduleEffectiveFrom: null },
          slot: { id: "slot-tue", dayOfWeek: 2, startMin: 900, endMin: 960 },
        },
        "2026-11-09",
      ),
    ).toMatchObject({
      needsRecurringCutoff: false,
      schedule: { scheduleConfirmed: true, scheduleEffectiveFrom: null },
    });

    // Membership change takes effect immediately (null) without cutoff.
    expect(
      resolvePairingGroupScheduleTransition(
        {
          existingGroup: { pairingIds: ["p1", "p2"], scheduleConfirmed: true },
          nextPairingIds: ["p1", "p2", "p3"],
          primary: basePrimary,
          slot: { id: "slot-tue", dayOfWeek: 2, startMin: 900, endMin: 960 },
        },
        "2026-11-09",
      ),
    ).toMatchObject({
      unchangedMembership: false,
      needsRecurringCutoff: false,
      schedule: { scheduleConfirmed: true, scheduleEffectiveFrom: null },
    });

    // Returning to Awaiting clears confirmation and scheduleEffectiveFrom.
    expect(
      resolvePairingGroupScheduleTransition(
        {
          existingGroup: { pairingIds: ["p1", "p2"], scheduleConfirmed: true },
          nextPairingIds: ["p1", "p2"],
          primary: basePrimary,
          slot: undefined,
        },
        "2026-11-09",
      ),
    ).toMatchObject({
      needsRecurringCutoff: false,
      schedule: { scheduleConfirmed: false, timeSlotId: null, scheduleEffectiveFrom: null },
    });
  });

  it("partitions released pairings by roomMode so AUTO/NONE clear roomId while FIXED/LEGACY keep it", () => {
    expect(shouldClearReleasedPairingRoom("AUTO")).toBe(true);
    expect(shouldClearReleasedPairingRoom("NONE")).toBe(true);
    expect(shouldClearReleasedPairingRoom("FIXED")).toBe(false);
    expect(shouldClearReleasedPairingRoom("LEGACY")).toBe(false);

    expect(
      partitionReleasedPairingIds(
        [
          { id: "auto-dissolved", groupId: "g1", roomMode: "AUTO" },
          { id: "none-dissolved", groupId: "g1", roomMode: "NONE" },
          { id: "fixed-dissolved", groupId: "g1", roomMode: "FIXED" },
          { id: "legacy-regrouped", groupId: null, roomMode: "LEGACY" },
          { id: "untouched-standalone", groupId: null, roomMode: "AUTO" },
        ],
        new Set(["legacy-regrouped"]),
      ),
    ).toEqual({
      keepRoomIds: ["fixed-dissolved", "legacy-regrouped"],
      clearRoomIds: ["auto-dissolved", "none-dissolved"],
    });
  });
});

describe("savePairingGroups cutoff materialization and AUTO room cleanup (#1062)", () => {
  it("enforces before-cutoff nextMonday and materializes pre-cutover plans strictly before releasing pairings", async () => {
    const events: string[] = [];
    mocks.materializePreCutoverPlansForPairings.mockImplementation(async () => {
      events.push("materializePreCutoverPlansForPairings");
    });
    mocks.allocateRoom.mockImplementation(async () => {
      events.push("allocateRoom");
      return {
        roomId: "room-1",
        roomMode: "AUTO",
        roomNeedsAssignment: false,
        roomShortageKey: null,
      };
    });
    mocks.persistRoomUnit.mockImplementation(async () => {
      events.push("persistRoomUnit");
    });

    const pairings = [
      makePairing({ id: "p1", subject: "Math" }),
      makePairing({ id: "p2", subject: "Physics" }),
    ];
    const { tx } = makeMockTx({ pairings, events });
    const snapshot = (await readPairingGroups(tx, "tutor-1")).snapshot;

    // Wednesday 2026-10-28 15:00 Asia/Shanghai (before Friday 22:00 cutoff) -> next Monday 2026-11-02.
    const beforeCutoffNow = new Date("2026-10-28T07:00:00Z");
    await savePairingGroups(
      tx,
      "tutor-1",
      {
        snapshot,
        groups: [{ id: "group-1", pairingIds: ["p1", "p2"], slotId: "slot-tue" }],
      },
      { now: beforeCutoffNow },
    );

    expect(mocks.materializePreCutoverPlansForPairings).toHaveBeenCalledWith(
      tx,
      ["p1", "p2"],
      "2026-11-02",
      beforeCutoffNow,
    );
    expect(events).toEqual([
      "materializePreCutoverPlansForPairings",
      "pairing.updateMany",
      "pairingGroup.update",
      "allocateRoom",
      "persistRoomUnit",
    ]);
    expect(mocks.allocateRoom).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({
        dayOfWeek: 2,
        scheduleConfirmed: true,
        scheduleEffectiveFrom: "2026-11-02",
        effectiveFrom: "2026-11-02",
      }),
      {},
      expect.objectContaining({ id: "p1", roomId: "room-1" }),
    );
    expect(mocks.persistRoomUnit).toHaveBeenCalledWith(
      tx,
      expect.any(Array),
      expect.any(Object),
      expect.objectContaining({ scheduleEffectiveFrom: "2026-11-02" }),
    );
  });

  it("enforces at/after cutoff and holiday-shifted cutoff -> Monday after next", async () => {
    const pairings = [
      makePairing({ id: "p1", subject: "Math" }),
      makePairing({ id: "p2", subject: "Physics" }),
    ];
    // Thu 2026-10-29 and Fri 2026-10-30 closed -> cutoff shifts to Wed 2026-10-28 22:00 Asia/Shanghai (14:00Z).
    const { tx } = makeMockTx({
      pairings,
      calendarDays: [
        { date: "2026-10-29", isSchoolDay: false },
        { date: "2026-10-30", isSchoolDay: false },
      ],
    });
    const snapshot = (await readPairingGroups(tx, "tutor-1")).snapshot;

    // Exactly Wed 2026-10-28 22:00 Asia/Shanghai -> Monday after next = 2026-11-09.
    const atHolidayCutoff = new Date("2026-10-28T14:00:00Z");
    await savePairingGroups(
      tx,
      "tutor-1",
      {
        snapshot,
        groups: [{ id: "group-1", pairingIds: ["p1", "p2"], slotId: "slot-wed" }],
      },
      { now: atHolidayCutoff },
    );

    expect(mocks.materializePreCutoverPlansForPairings).toHaveBeenCalledWith(
      tx,
      ["p1", "p2"],
      "2026-11-09",
      atHolidayCutoff,
    );
    expect(mocks.persistRoomUnit).toHaveBeenCalledWith(
      tx,
      expect.any(Array),
      expect.any(Object),
      expect.objectContaining({ scheduleEffectiveFrom: "2026-11-09" }),
    );
  });

  it("skips materialization on first-time confirmation or unchanged schedule", async () => {
    const unconfirmedPairings = [
      makePairing({ id: "p1", subject: "Math", scheduleConfirmed: false, timeSlotId: null, roomId: null }),
      makePairing({ id: "p2", subject: "Physics", scheduleConfirmed: false, timeSlotId: null, roomId: null }),
    ];
    const { tx: tx1 } = makeMockTx({ pairings: unconfirmedPairings });
    const snap1 = (await readPairingGroups(tx1, "tutor-1")).snapshot;
    await savePairingGroups(tx1, "tutor-1", {
      snapshot: snap1,
      groups: [{ id: "group-1", pairingIds: ["p1", "p2"], slotId: "slot-tue" }],
    });
    expect(mocks.materializePreCutoverPlansForPairings).not.toHaveBeenCalled();
    expect(mocks.persistRoomUnit).toHaveBeenCalledWith(
      tx1,
      expect.any(Array),
      expect.any(Object),
      expect.objectContaining({ scheduleEffectiveFrom: null }),
    );

    // Unchanged confirmed schedule preserves existing scheduleEffectiveFrom without materializing.
    const confirmedPairings = [
      makePairing({ id: "p1", subject: "Math", scheduleEffectiveFrom: "2026-11-02" }),
      makePairing({ id: "p2", subject: "Physics", scheduleEffectiveFrom: "2026-11-02" }),
    ];
    const { tx: tx2 } = makeMockTx({ pairings: confirmedPairings });
    const snap2 = (await readPairingGroups(tx2, "tutor-1")).snapshot;
    await savePairingGroups(tx2, "tutor-1", {
      snapshot: snap2,
      groups: [{ id: "group-1", pairingIds: ["p1", "p2"], slotId: "slot-mon" }],
    });
    expect(mocks.materializePreCutoverPlansForPairings).not.toHaveBeenCalled();
    expect(mocks.persistRoomUnit).toHaveBeenCalledWith(
      tx2,
      expect.any(Array),
      expect.any(Object),
      expect.objectContaining({ scheduleEffectiveFrom: "2026-11-02" }),
    );
  });

  it("clears roomId on dissolved AUTO/NONE pairings while preserving roomId on dissolved FIXED pairings", async () => {
    const pairings = [
      makePairing({ id: "auto-1", subject: "Math", roomMode: "AUTO", roomId: "room-auto" }),
      makePairing({ id: "fixed-1", subject: "Physics", roomMode: "FIXED", roomId: "room-fixed" }),
      makePairing({
        id: "standalone-auto",
        subject: "Chemistry",
        groupId: null,
        group: null,
        roomMode: "AUTO",
        roomId: "room-keep",
      }),
    ];
    const { tx, updateManyCalls } = makeMockTx({ pairings });
    const snapshot = (await readPairingGroups(tx, "tutor-1")).snapshot;

    // Dissolve the group completely (groups: []).
    await savePairingGroups(tx, "tutor-1", { snapshot, groups: [] });

    expect(mocks.materializePreCutoverPlansForPairings).not.toHaveBeenCalled();
    expect(updateManyCalls).toHaveLength(2);
    const fixedCall = updateManyCalls.find((call) =>
      call.where.id.in.includes("fixed-1"),
    );
    const autoCall = updateManyCalls.find((call) =>
      call.where.id.in.includes("auto-1"),
    );
    expect(fixedCall?.where.id.in).toEqual(["fixed-1"]);
    expect(fixedCall?.data).not.toHaveProperty("roomId");
    expect(autoCall?.where.id.in).toEqual(["auto-1"]);
    expect(autoCall?.data).toMatchObject({
      groupId: null,
      scheduleConfirmed: false,
      scheduleEffectiveFrom: null,
      roomId: null,
    });
  });
});
