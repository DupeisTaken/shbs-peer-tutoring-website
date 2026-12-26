import { describe, expect, it, vi } from "vitest";
import type { TransactionDb } from "./transactions";
import { validateRoomBlockProposal } from "./room-block-proposals";

type RoomMock = { id: string };
type BlockMock = { id: string; roomId: string };
type SlotMock = {
  id: string;
  active: boolean;
  dayOfWeek: number;
  startMin: number;
  endMin: number;
};
type PairingMock = {
  id: string;
  timeSlotId: string | null;
  dayOfWeek: number;
  startMin: number;
  endMin: number;
};

type FixtureOptions = {
  rooms?: Record<string, RoomMock | null>;
  blocksById?: Record<string, BlockMock | null>;
  overlappingBlock?: (args: {
    roomId: string;
    dayOfWeek: number;
    startMin: number;
    endMin: number;
    excludedIds: string[];
  }) => { id: string } | null;
  overlappingPairing?: (args: {
    roomId: string;
    dayOfWeek: number;
    startMin: number;
    endMin: number;
  }) => { id: string } | null;
  slots?: SlotMock[];
  activePairings?: PairingMock[];
};

function makeTx(options: FixtureOptions = {}) {
  const rooms = options.rooms ?? { "room-1": { id: "room-1" }, "room-2": { id: "room-2" } };
  const blocksById = options.blocksById ?? {
    "blk-1": { id: "blk-1", roomId: "room-1" },
    "blk-2": { id: "blk-2", roomId: "room-2" },
  };
  const executeRaw = vi.fn(async () => 0);
  const queryRaw = vi.fn(async () => []);
  const findFirstCalls: {
    roomId: string;
    dayOfWeek: number;
    startMin: { lt: number };
    endMin: { gt: number };
    id?: { notIn: string[] };
  }[] = [];
  const roomUnavailabilityFindFirst = vi.fn(
    async ({
      where,
    }: {
      where: {
        roomId: string;
        dayOfWeek: number;
        startMin: { lt: number };
        endMin: { gt: number };
        id?: { notIn: string[] };
      };
    }) => {
      findFirstCalls.push(where);
      return (
        options.overlappingBlock?.({
          roomId: where.roomId,
          dayOfWeek: where.dayOfWeek,
          startMin: where.endMin.gt,
          endMin: where.startMin.lt,
          excludedIds: where.id?.notIn ?? [],
        }) ?? null
      );
    },
  );

  const db = {
    $executeRaw: executeRaw,
    $queryRaw: queryRaw,
    room: {
      findUnique: vi.fn(
        async ({ where }: { where: { id: string } }) => rooms[where.id] ?? null,
      ),
    },
    roomUnavailability: {
      findUnique: vi.fn(
        async ({ where }: { where: { id: string } }) =>
          blocksById[where.id] ?? null,
      ),
      findFirst: roomUnavailabilityFindFirst,
    },
    pairingExecutionSuccessor: {
      findMany: vi.fn(async () => []),
    },
    pairing: {
      findFirst: vi.fn(
        async ({
          where,
        }: {
          where: {
            roomId: string;
            dayOfWeek: number;
            startMin: { lt: number };
            endMin: { gt: number };
          };
        }) =>
          options.overlappingPairing?.({
            roomId: where.roomId,
            dayOfWeek: where.dayOfWeek,
            startMin: where.endMin.gt,
            endMin: where.startMin.lt,
          }) ?? null,
      ),
      findMany: vi.fn(async () => options.activePairings ?? []),
    },
    timeSlot: {
      findMany: vi.fn(async ({ where }: { where: { id: { in: string[] } } }) =>
        (options.slots ?? []).filter((slot) => where.id.in.includes(slot.id)),
      ),
    },
  } as unknown as TransactionDb;

  return { db, executeRaw, queryRaw, roomUnavailabilityFindFirst, findFirstCalls };
}

describe("validateRoomBlockProposal", () => {
  it("accepts valid boundary ranges for single create and ignores unknown operations", async () => {
    const { db, executeRaw } = makeTx();
    await expect(
      validateRoomBlockProposal(db, "admin.createRoomUnavailability", {
        roomId: "room-1",
        dayOfWeek: 1,
        startMin: 0,
        endMin: 1440,
        reason: "Full-day exam",
      }),
    ).resolves.toBeUndefined();
    await expect(
      validateRoomBlockProposal(db, "admin.createRoomUnavailability", {
        roomId: "room-1",
        dayOfWeek: 7,
        startMin: 1439,
        endMin: 1440,
      }),
    ).resolves.toBeUndefined();

    const untouched = makeTx();
    await expect(
      validateRoomBlockProposal(untouched.db, "admin.unrelatedOp", { foo: 1 }),
    ).resolves.toBeUndefined();
    expect(untouched.executeRaw).not.toHaveBeenCalled();
    expect(executeRaw).toHaveBeenCalled();
  });

  it.each([
    { dayOfWeek: 0, startMin: 60, endMin: 120 },
    { dayOfWeek: 8, startMin: 60, endMin: 120 },
    { dayOfWeek: 1, startMin: -1, endMin: 60 },
    { dayOfWeek: 1, startMin: 1440, endMin: 1440 },
    { dayOfWeek: 1, startMin: 120, endMin: 120 },
    { dayOfWeek: 1, startMin: 180, endMin: 120 },
    { dayOfWeek: 1, startMin: 60, endMin: 1441 },
    { dayOfWeek: 1, startMin: 60.5, endMin: 120 },
    { dayOfWeek: 1, startMin: 60, endMin: 120, reason: "a".repeat(201) },
  ])("rejects invalid time range or reason: %j", async (invalid) => {
    const { db } = makeTx();
    await expect(
      validateRoomBlockProposal(db, "admin.createRoomUnavailability", {
        roomId: "room-1",
        ...invalid,
      }),
    ).rejects.toThrow();
  });

  it("rejects missing rooms, overlapping blocks, and overlapping active bookings", async () => {
    await expect(
      validateRoomBlockProposal(
        makeTx({ rooms: {} }).db,
        "admin.createRoomUnavailability",
        { roomId: "missing", dayOfWeek: 2, startMin: 900, endMin: 960 },
      ),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });

    await expect(
      validateRoomBlockProposal(
        makeTx({ overlappingBlock: () => ({ id: "blk-other" }) }).db,
        "admin.createRoomUnavailability",
        { roomId: "room-1", dayOfWeek: 2, startMin: 900, endMin: 960 },
      ),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      message: "This time overlaps another blocked period for the room.",
    });

    await expect(
      validateRoomBlockProposal(
        makeTx({ overlappingPairing: () => ({ id: "pair-1" }) }).db,
        "admin.createRoomUnavailability",
        { roomId: "room-1", dayOfWeek: 2, startMin: 900, endMin: 960 },
      ),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      message: "That room already has a planned booking during this time.",
    });
  });

  it("excludes the updated block itself on update and verifies target existence on delete", async () => {
    const { db, findFirstCalls } = makeTx();
    await expect(
      validateRoomBlockProposal(db, "admin.updateRoomUnavailability", {
        id: "blk-1",
        dayOfWeek: 3,
        startMin: 600,
        endMin: 660,
      }),
    ).resolves.toBeUndefined();
    expect(findFirstCalls[0]).toMatchObject({
      roomId: "room-1",
      id: { notIn: ["blk-1"] },
    });

    await expect(
      validateRoomBlockProposal(
        makeTx({ blocksById: {} }).db,
        "admin.deleteRoomUnavailability",
        { id: "blk-missing" },
      ),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("validates batch create, update, and delete proposals including duplicate-input guards", async () => {
    const { db, roomUnavailabilityFindFirst } = makeTx();
    await expect(
      validateRoomBlockProposal(db, "admin.batchCreateRoomUnavailabilities", {
        roomIds: ["room-1", "room-2"],
        daysOfWeek: [1, 3],
        startMin: 900,
        endMin: 960,
      }),
    ).resolves.toBeUndefined();
    expect(roomUnavailabilityFindFirst).toHaveBeenCalledTimes(4);

    // Duplicate rooms or days rejected by schema before DB check
    await expect(
      validateRoomBlockProposal(db, "admin.batchCreateRoomUnavailabilities", {
        roomIds: ["room-1", "room-1"],
        daysOfWeek: [1],
        startMin: 900,
        endMin: 960,
      }),
    ).rejects.toThrow("Duplicate rooms are not allowed.");
    await expect(
      validateRoomBlockProposal(db, "admin.batchCreateRoomUnavailabilities", {
        roomIds: ["room-1"],
        daysOfWeek: [2, 2],
        startMin: 900,
        endMin: 960,
      }),
    ).rejects.toThrow("Duplicate days are not allowed.");

    // Batch update excludes all replaced block IDs
    const batchUpdate = makeTx();
    await expect(
      validateRoomBlockProposal(
        batchUpdate.db,
        "admin.batchUpdateRoomUnavailabilities",
        {
          ids: ["blk-1", "blk-2"],
          roomIds: ["room-1"],
          daysOfWeek: [4],
          startMin: 800,
          endMin: 860,
        },
      ),
    ).resolves.toBeUndefined();
    expect(batchUpdate.findFirstCalls[0]).toMatchObject({
      roomId: "room-1",
      id: { notIn: ["blk-1", "blk-2"] },
    });

    // Batch delete rejects duplicates and missing blocks
    await expect(
      validateRoomBlockProposal(db, "admin.batchDeleteRoomUnavailabilities", {
        ids: ["blk-1", "blk-1"],
      }),
    ).rejects.toThrow("Duplicate blocked periods are not allowed.");
    await expect(
      validateRoomBlockProposal(db, "admin.batchDeleteRoomUnavailabilities", {
        ids: ["blk-1", "blk-missing"],
      }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("validates room slot availability restrictions against active confirmed pairings", async () => {
    const slotMon: SlotMock = {
      id: "slot-mon",
      active: true,
      dayOfWeek: 1,
      startMin: 900,
      endMin: 960,
    };

    // Missing time slot -> BAD_REQUEST
    await expect(
      validateRoomBlockProposal(
        makeTx({ slots: [slotMon] }).db,
        "admin.updateRoomAvailability",
        {
          roomId: "room-1",
          restrictToAllowedSlots: true,
          allowedSlotIds: ["slot-mon", "slot-missing"],
        },
      ),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    // Retired (inactive) time slot -> BAD_REQUEST
    const slotRetired: SlotMock = {
      id: "slot-retired",
      active: false,
      dayOfWeek: 3,
      startMin: 900,
      endMin: 960,
    };
    for (const restrictToAllowedSlots of [true, false]) {
      await expect(
        validateRoomBlockProposal(
          makeTx({ slots: [slotMon, slotRetired] }).db,
          "admin.updateRoomAvailability",
          {
            roomId: "room-1",
            restrictToAllowedSlots,
            allowedSlotIds: ["slot-mon", "slot-retired"],
          },
        ),
      ).rejects.toMatchObject({
        code: "BAD_REQUEST",
        message: "One or more selected time slots are no longer active.",
      });
    }

    // Active pairing outside allowed slot -> CONFLICT
    await expect(
      validateRoomBlockProposal(
        makeTx({
          slots: [slotMon],
          activePairings: [
            {
              id: "p-tue",
              timeSlotId: "slot-tue",
              dayOfWeek: 2,
              startMin: 900,
              endMin: 960,
            },
          ],
        }).db,
        "admin.updateRoomAvailability",
        {
          roomId: "room-1",
          restrictToAllowedSlots: true,
          allowedSlotIds: ["slot-mon"],
        },
      ),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      message:
        "That room already has a planned booking outside the selected available time slots.",
    });

    // Active pairing covered by allowed slot -> passes
    await expect(
      validateRoomBlockProposal(
        makeTx({
          slots: [slotMon],
          activePairings: [
            {
              id: "p-mon",
              timeSlotId: "slot-mon",
              dayOfWeek: 1,
              startMin: 900,
              endMin: 960,
            },
          ],
        }).db,
        "admin.updateRoomAvailability",
        {
          roomId: "room-1",
          restrictToAllowedSlots: true,
          allowedSlotIds: ["slot-mon"],
        },
      ),
    ).resolves.toBeUndefined();
  });
});
