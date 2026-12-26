import { supersededPairingIds } from "./participant-execution";
import { TRPCError } from "@trpc/server";

import { lockEntity, type TransactionDb } from "~/server/transactions";

type PlannedRoomBooking = {
  preservedPlanIds?: readonly string[];
  roomId: string | null | undefined;
  termId: string;
  timeSlotId?: string | null;
  dayOfWeek: number;
  startMin: number;
  endMin: number;
  excludePairingId?: string;
  excludePairingIds?: string[];
};

type RoomBlackout = {
  roomId: string;
  dayOfWeek: number;
  startMin: number;
  endMin: number;
  excludeBlockId?: string;
  excludeBlockIds?: readonly string[];
};

type RoomAllowedSlotRule = {
  restrictToAllowedSlots: boolean;
  allowedSlots: readonly {
    slotId: string;
    slot: {
      active: boolean;
      dayOfWeek: number;
      startMin: number;
      endMin: number;
    };
  }[];
};

/** Recurring weekly scheduling obeys a room's catalog time-slot allowlist when enabled. */
export function isScheduleAllowedByRoom(
  room: RoomAllowedSlotRule,
  schedule: {
    timeSlotId?: string | null;
    dayOfWeek: number;
    startMin: number;
    endMin: number;
  },
): boolean {
  if (!room.restrictToAllowedSlots) return true;
  return room.allowedSlots.some(
    (entry) =>
      (schedule.timeSlotId != null && entry.slotId === schedule.timeSlotId) ||
      (entry.slot.active &&
        entry.slot.dayOfWeek === schedule.dayOfWeek &&
        entry.slot.startMin <= schedule.startMin &&
        entry.slot.endMin >= schedule.endMin),
  );
}

/** All planned-room writers share one infrequent lock, including slot propagation and blackouts. */
export const lockPlannedRoomSchedule = (db: TransactionDb) =>
  lockEntity(db, "planned-room-schedule");

/**
 * Enforce the published planned-room guarantee inside the caller's write transaction.
 * The shared lock serializes competing bookings, slot propagation, room changes, and blackouts,
 * while strict inequalities keep back-to-back sessions valid. Blackouts recur in every term.
 */
export async function assertPlannedRoomAvailable(
  db: TransactionDb,
  booking: PlannedRoomBooking,
): Promise<void> {
  if (!booking.roomId) return;

  await lockPlannedRoomSchedule(db);
  const excludedIds = [
    ...(booking.excludePairingIds ?? []),
    ...(booking.excludePairingId ? [booking.excludePairingId] : []),
  ];
  const overlap = {
    startMin: { lt: booking.endMin },
    endMin: { gt: booking.startMin },
  };
  // A roster/subject edit can retain the exact booking already shared by a group.
  // Different schedules still see siblings as conflicts until explicitly regrouped.
  const current = booking.excludePairingId
    ? await db.pairing.findUnique({
        where: { id: booking.excludePairingId },
        select: {
          groupId: true,
          roomId: true,
          termId: true,
          dayOfWeek: true,
          startMin: true,
          endMin: true,
        },
      })
    : null;
  const retainedGroup =
    current?.groupId &&
    current.roomId === booking.roomId &&
    current.termId === booking.termId &&
    current.dayOfWeek === booking.dayOfWeek &&
    current.startMin === booking.startMin &&
    current.endMin === booking.endMin
      ? current.groupId
      : null;
  const [room, blackout, pairing] = await Promise.all([
    db.room.findUnique({
      where: { id: booking.roomId },
      select: {
        id: true,
        restrictToAllowedSlots: true,
        allowedSlots: {
          select: {
            slotId: true,
            slot: {
              select: {
                active: true,
                dayOfWeek: true,
                startMin: true,
                endMin: true,
              },
            },
          },
        },
      },
    }),
    db.roomUnavailability.findFirst({
      where: {
        roomId: booking.roomId,
        dayOfWeek: booking.dayOfWeek,
        ...overlap,
      },
      select: { id: true },
    }),
    db.pairing.findFirst({
      where: {
        AND: [{ id: { notIn: await supersededPairingIds(db) } }],
        roomId: booking.roomId,
        termId: booking.termId,
        scheduleConfirmed: true,
        dayOfWeek: booking.dayOfWeek,
        ...overlap,
        ...(excludedIds.length ? { id: { notIn: excludedIds } } : {}),
        ...(retainedGroup
          ? { OR: [{ groupId: null }, { groupId: { not: retainedGroup } }] }
          : {}),
      },
      select: { id: true },
    }),
  ]);

  if (blackout || (room && !isScheduleAllowedByRoom(room, booking))) {
    throw new TRPCError({
      code: "CONFLICT",
      message: "That room is unavailable during the selected time.",
    });
  }
  if (pairing) {
    throw new TRPCError({
      code: "CONFLICT",
      message: "That room is already booked during the selected time.",
    });
  }
  // Dated session room assignments are non-binding: automatic weekly allocation
  // still avoids them when choosing an open room, but they do not block weekly bookings.
}

/** Validate creates and edits against other blocks and current planned bookings. */
export async function assertRoomBlackoutAvailable(
  db: TransactionDb,
  blackout: RoomBlackout,
): Promise<void> {
  await lockPlannedRoomSchedule(db);
  const room = await db.room.findUnique({
    where: { id: blackout.roomId },
    select: { id: true },
  });
  if (!room)
    throw new TRPCError({
      code: "NOT_FOUND",
      message: "This room no longer exists.",
    });
  const excludedIds = [
    ...(blackout.excludeBlockId ? [blackout.excludeBlockId] : []),
    ...(blackout.excludeBlockIds ?? []),
  ];
  const otherBlock = await db.roomUnavailability.findFirst({
    where: {
      roomId: blackout.roomId,
      dayOfWeek: blackout.dayOfWeek,
      startMin: { lt: blackout.endMin },
      endMin: { gt: blackout.startMin },
      ...(excludedIds.length > 0 ? { id: { notIn: excludedIds } } : {}),
    },
    select: { id: true },
  });
  if (otherBlock)
    throw new TRPCError({
      code: "CONFLICT",
      message: "This time overlaps another blocked period for the room.",
    });
  const pairing = await db.pairing.findFirst({
    where: {
        AND: [{ id: { notIn: await supersededPairingIds(db) } }],
      roomId: blackout.roomId,
      dayOfWeek: blackout.dayOfWeek,
      startMin: { lt: blackout.endMin },
      endMin: { gt: blackout.startMin },
      // A newly configured recurring blackout governs the live room calendar;
      // completed program periods remain historical evidence.
      term: { active: true },
      scheduleConfirmed: true,
    },
    select: { id: true },
  });
  if (pairing) {
    throw new TRPCError({
      code: "CONFLICT",
      message: "That room already has a planned booking during this time.",
    });
  }
  // Recurring room blocks govern recurring weekly pairing scheduling only;
  // one-off dated sessions and recorded attendance are unrestricted.
}

/** Validate catalog time-slot allowlist updates against active confirmed recurring pairings. */
export async function assertRoomAvailabilityChangeAllowed(
  db: TransactionDb,
  input: {
    roomId: string;
    restrictToAllowedSlots: boolean;
    allowedSlotIds: readonly string[];
  },
): Promise<{ allowedSlotIds: string[] }> {
  await lockPlannedRoomSchedule(db);
  const room = await db.room.findUnique({
    where: { id: input.roomId },
    select: { id: true },
  });
  if (!room)
    throw new TRPCError({
      code: "NOT_FOUND",
      message: "This room no longer exists.",
    });
  const allowedSlotIds = [...new Set(input.allowedSlotIds)].sort();
  const slots = allowedSlotIds.length
    ? await db.timeSlot.findMany({
        where: { id: { in: allowedSlotIds } },
        select: {
          id: true,
          active: true,
          dayOfWeek: true,
          startMin: true,
          endMin: true,
        },
      })
    : [];
  if (slots.length !== allowedSlotIds.length)
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "One or more selected time slots no longer exist.",
    });
  if (slots.some((slot) => !slot.active))
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "One or more selected time slots are no longer active.",
    });
  if (input.restrictToAllowedSlots) {
    const rule: RoomAllowedSlotRule = {
      restrictToAllowedSlots: true,
      allowedSlots: slots.map((slot) => ({ slotId: slot.id, slot })),
    };
    const activePairings = await db.pairing.findMany({
      where: {
        AND: [{ id: { notIn: await supersededPairingIds(db) } }],
        roomId: input.roomId,
        term: { active: true },
        scheduleConfirmed: true,
      },
      select: {
        id: true,
        timeSlotId: true,
        dayOfWeek: true,
        startMin: true,
        endMin: true,
      },
    });
    if (activePairings.some((pairing) => !isScheduleAllowedByRoom(rule, pairing)))
      throw new TRPCError({
        code: "CONFLICT",
        message:
          "That room already has a planned booking outside the selected available time slots.",
      });
  }
  return { allowedSlotIds };
}

/** Read edit/remove targets under the same lock as schedule writers. */
export async function roomBlockForWrite(db: TransactionDb, id: string) {
  await lockPlannedRoomSchedule(db);
  const block = await db.roomUnavailability.findUnique({ where: { id } });
  if (!block)
    throw new TRPCError({
      code: "NOT_FOUND",
      message: "This blocked period no longer exists. Refresh the room list.",
    });
  return block;
}

/** Validate the prospective schedule shared by every pairing linked to a catalog slot. */
export async function assertLinkedSlotScheduleAvailable(
  db: TransactionDb,
  slot: { id: string; dayOfWeek: number; startMin: number; endMin: number },
): Promise<void> {
  await lockPlannedRoomSchedule(db);
  const linked = await db.pairing.findMany({
    where: {
      AND: [{ id: { notIn: await supersededPairingIds(db) } }],
      timeSlotId: slot.id,
      scheduleConfirmed: true,
    },
    select: { id: true, roomId: true, termId: true, groupId: true },
  });
  const linkedIds = linked.map((pairing) => pairing.id);
  const occupied = new Map<string, string | null>();
  for (const pairing of linked) {
    if (!pairing.roomId) continue;
    const roomPeriod = `${pairing.termId}:${pairing.roomId}`;
    if (
      occupied.has(roomPeriod) &&
      (!pairing.groupId || occupied.get(roomPeriod) !== pairing.groupId)
    ) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "That slot would double-book a room in one program period.",
      });
    }
    occupied.set(roomPeriod, pairing.groupId);
    await assertPlannedRoomAvailable(db, {
      roomId: pairing.roomId,
      termId: pairing.termId,
      timeSlotId: slot.id,
      dayOfWeek: slot.dayOfWeek,
      startMin: slot.startMin,
      endMin: slot.endMin,
      excludePairingIds: linkedIds,
    });
  }
}
