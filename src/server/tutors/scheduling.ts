import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { programDateKey } from "~/lib/program-time";
import { nextRecurringEffectiveDate } from "~/lib/session-planning";
import { lockAccountProfile } from "~/server/account-profile";
import { lockUsernameNamespace } from "~/server/auth/username";
import {
  activePairingRosterWhere,
  assertOperationalPairing,
  supersededPairingIds,
} from "~/server/participant-execution";
import { requireParticipantSourceParticipation } from "~/server/participant-source-restrictions";
import { lockPolicy, requirePolicy } from "~/server/policy-acceptance";
import { getProgramTimeZone } from "~/server/program/time-zone";
import { lockCatalogue } from "~/server/qualifications";
import {
  allocateAndPersistRoomUnit,
  assertRoomVersion,
  roomUnitInclude,
  roomUnitMembers,
} from "~/server/room-allocation";
import { lockPlannedRoomSchedule } from "~/server/room-bookings";
import { programRoomOrder } from "~/server/room-order";
import { requireSchoolParticipation } from "~/server/school-departure";
import {
  lockSessionPlanning,
  materializePreCutoverPlansForPairings,
} from "~/server/session-planning";
import {
  lockTutorContinuationRequests,
  reconcileTutorContinuations,
} from "~/server/student-continuation-assignment";
import {
  inTransaction,
  lockEntity,
  type DomainDb,
} from "~/server/transactions";
import {
  saveWorkloadPreference,
  tutorWorkloads,
  type workloadPreferenceInput,
} from "~/server/tutor-workload";
import { assertLiveActiveTutor } from "./profile";

export const setAvailabilityInput = z.object({
  slotIds: z.array(z.string().min(1)).max(200),
});

export const setPairingSlotInput = z.object({
  pairingId: z.string().min(1),
  slotId: z.string().min(1).nullable(),
  expectedRoomVersion: z.number().int().nonnegative().optional(),
});

function isPrismaNotFound(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const record = error as { code?: unknown; cause?: unknown };
  if (record.code === "P2025") return true;
  return isPrismaNotFound(record.cause);
}

async function findOrNull<T>(query: Promise<T>): Promise<T | null> {
  try {
    return await query;
  } catch (error) {
    if (isPrismaNotFound(error)) return null;
    throw error;
  }
}

export async function workloadPreference(
  db: DomainDb,
  tutorId: string,
  canParticipate: boolean,
) {
  const workload = await tutorWorkloads(db, tutorId);
  const own = workload.tutors[0];
  return own
    ? {
        ...own,
        canEdit: own.status === "ACTIVE" && canParticipate,
      }
    : null;
}

export function setWorkloadPreference(
  db: DomainDb,
  userId: string,
  tutorId: string,
  input: z.infer<typeof workloadPreferenceInput>,
) {
  return saveWorkloadPreference(db, userId, tutorId, input, {
    requireTutorPolicy: true,
  });
}

/** The signed-in tutor's *current* pairings (active program period), with narrow projections. */
export async function myPairings(db: DomainDb, tutorId: string) {
  const superseded = await supersededPairingIds(db);
  return db.pairing.findMany({
    where: {
      id: { notIn: superseded },
      tutorId,
      term: { active: true },
      ...activePairingRosterWhere(superseded),
    },
    orderBy: [{ dayOfWeek: "asc" }, { startMin: "asc" }],
    select: {
      id: true,
      tutorId: true,
      termId: true,
      roomId: true,
      timeSlotId: true,
      groupId: true,
      subject: true,
      dayOfWeek: true,
      startMin: true,
      endMin: true,
      scheduleConfirmed: true,
      scheduleEffectiveFrom: true,
      roomMode: true,
      roomNeedsAssignment: true,
      roomVersion: true,
      room: { select: { id: true, name: true } },
      term: { select: { id: true, name: true } },
      timeSlot: {
        select: {
          id: true,
          label: true,
          dayOfWeek: true,
          startMin: true,
          endMin: true,
        },
      },
      group: { select: { primaryPairingId: true } },
      // Removed (INACTIVE) tutees drop off the roster immediately — only show current ones.
      tutees: {
        where: { tutee: { status: { not: "INACTIVE" } } },
        select: {
          pairingId: true,
          tuteeId: true,
          tutee: {
            select: {
              id: true,
              englishName: true,
              user: { select: { username: true } },
            },
          },
        },
      },
    },
  });
}

/** Rooms catalogue (id + name) — for the "room used" picker on the attendance form. */
export function rooms(db: DomainDb) {
  return db.room.findMany({
    orderBy: [...programRoomOrder],
    select: { id: true, name: true },
  });
}

/** The active time-slot catalog plus the slot ids the signed-in tutor has selected. */
export async function myAvailability(db: DomainDb, tutorId: string) {
  const [slots, selected, timeZone, calendarDays] = await Promise.all([
    db.timeSlot.findMany({
      where: { active: true },
      orderBy: [{ dayOfWeek: "asc" }, { startMin: "asc" }],
      select: {
        id: true,
        label: true,
        dayOfWeek: true,
        startMin: true,
        endMin: true,
      },
    }),
    db.tutorAvailability.findMany({
      where: { tutorId },
      select: { slotId: true },
    }),
    getProgramTimeZone(db),
    db.schoolCalendarDay.findMany(),
  ]);
  const now = new Date();
  return {
    slots,
    selectedSlotIds: selected.map((s) => s.slotId),
    programToday: programDateKey(now, timeZone),
    nextEffectiveDate: nextRecurringEffectiveDate(now, timeZone, calendarDays),
  };
}

/** Replace the signed-in tutor's availability with the given set of slot ids. */
export function setAvailability(
  db: DomainDb,
  userId: string,
  tutorId: string,
  input: z.infer<typeof setAvailabilityInput>,
) {
  const slotIds = [...new Set(input.slotIds)];
  return inTransaction(db, async (tx) => {
    // Continuation admission and release share these fences. Availability
    // cannot change between the tutee's final check and assignment commit.
    // Follow canonical lock order: program:period -> account-profile (username-namespace
    // -> account-profile:* -> User FOR UPDATE) -> policy:tutor-policy -> catalogue
    // -> session-planning -> continuation.
    await lockEntity(tx, "program:period");
    await lockAccountProfile(tx, userId);
    const account = await findOrNull(
      tx.user.findUniqueOrThrow({
        where: { id: userId },
      }),
    );
    const tutor = await tx.tutor.findUnique({
      where: { id: tutorId },
    });
    if (!account) throw new TRPCError({ code: "FORBIDDEN" });
    if (
      account.tutorId !== tutorId ||
      account.suspendedAt ||
      account.mergedIntoId ||
      account.recoveryVoidedAt ||
      account.tutorAccessRevoked ||
      account.role === "VIEWER" ||
      tutor?.status !== "ACTIVE"
    )
      throw new TRPCError({ code: "FORBIDDEN" });
    await requireSchoolParticipation(tx, account.id);
    await requireParticipantSourceParticipation(tx, "TUTOR", tutorId);
    await lockPolicy(tx, "tutor-policy");
    await requirePolicy(tx, userId, "tutor-policy");
    await lockCatalogue(tx);
    await lockSessionPlanning(tx);
    await lockTutorContinuationRequests(tx, tutorId);
    const valid = await tx.timeSlot.findMany({
      where: { id: { in: slotIds }, active: true },
      select: { id: true },
    });
    const validIds = valid.map((slot) => slot.id);
    await tx.tutorAvailability.deleteMany({
      where: { tutorId },
    });
    await tx.tutorAvailability.createMany({
      data: validIds.map((slotId) => ({
        tutorId,
        slotId,
      })),
    });
    const reconciliation = await reconcileTutorContinuations(
      tx,
      tutorId,
      new Date(),
    );
    return {
      ok: true,
      count: validIds.length,
      released: reconciliation.released,
    };
  });
}

/**
 * Set (or clear) the default reference time slot for one of the caller's pairings.
 * Row-scoped: the pairing MUST belong to this tutor. Choosing a slot copies its
 * day/start/end onto the pairing so attendance defaults follow the slot.
 */
export function setPairingSlot(
  db: DomainDb,
  userId: string,
  tutorId: string,
  input: z.infer<typeof setPairingSlotInput>,
) {
  return inTransaction(db, async (tx) => {
    // Canonical lock order: period -> username-namespace -> User FOR SHARE
    // -> policy:tutor-policy -> planned-room-schedule -> Tutor FOR UPDATE.
    await lockEntity(tx, "program:period");
    await lockUsernameNamespace(tx);
    await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${userId} FOR SHARE`;
    await assertLiveActiveTutor(tx, userId, tutorId);
    await lockPolicy(tx, "tutor-policy");
    await requirePolicy(tx, userId, "tutor-policy");
    // Lock before reading the room so a concurrent management room change
    // cannot combine with this slot change into an unvalidated final tuple.
    await lockPlannedRoomSchedule(tx);
    await tx.$queryRaw`SELECT id FROM "Tutor" WHERE id = ${tutorId} FOR UPDATE`;
    const tutor = await tx.tutor.findUnique({
      where: { id: tutorId },
    });
    if (tutor?.status !== "ACTIVE")
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "This action requires an active tutor account.",
      });
    const pairing = await tx.pairing.findFirst({
      where: {
        id: input.pairingId,
        tutorId,
        term: { active: true },
      },
      include: roomUnitInclude,
    });
    if (!pairing)
      throw new TRPCError({
        code: "NOT_FOUND",
        message: "Current pairing not found for this tutor.",
      });
    await assertOperationalPairing(tx, pairing.id);
    assertRoomVersion(pairing, input.expectedRoomVersion);
    if (input.slotId === null) {
      const members = await roomUnitMembers(tx, pairing);
      // Detaching only the catalog link retains the confirmed shared reservation.
      await tx.pairing.updateMany({
        where: { id: { in: members.map((member) => member.id) } },
        data: { timeSlotId: null, roomVersion: { increment: 1 } },
      });
      const saved = await tx.pairing.findUniqueOrThrow({
        where: { id: pairing.id },
      });
      const roomOutcome = saved.roomId
        ? ("RETAINED" as const)
        : saved.roomNeedsAssignment
          ? ("UNAVAILABLE" as const)
          : saved.roomMode === "NONE"
            ? ("NONE" as const)
            : ("UNASSIGNED" as const);
      return { ...saved, roomOutcome };
    }
    const slot = await tx.timeSlot.findFirst({
      where: { id: input.slotId, active: true },
      select: { dayOfWeek: true, startMin: true, endMin: true },
    });
    if (!slot)
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "Time slot not found.",
      });
    const scheduleChanged =
      pairing.scheduleConfirmed &&
      (pairing.dayOfWeek !== slot.dayOfWeek ||
        pairing.startMin !== slot.startMin ||
        pairing.endMin !== slot.endMin);
    let scheduleEffectiveFrom: string | null | undefined;
    if (scheduleChanged) {
      const now = new Date();
      const [timeZone, calendarDays] = await Promise.all([
        getProgramTimeZone(tx),
        tx.schoolCalendarDay.findMany(),
      ]);
      const effectiveFrom = nextRecurringEffectiveDate(
        now,
        timeZone,
        calendarDays,
      );
      const members = await roomUnitMembers(tx, pairing);
      await materializePreCutoverPlansForPairings(
        tx,
        members.map((member) => member.id),
        effectiveFrom,
        now,
      );
      scheduleEffectiveFrom = effectiveFrom;
    } else if (!pairing.scheduleConfirmed) {
      // First-time confirmation takes effect immediately (no prior week to keep).
      scheduleEffectiveFrom = null;
    }
    return allocateAndPersistRoomUnit(
      tx,
      pairing,
      { expectedRoomVersion: input.expectedRoomVersion },
      {
        ...slot,
        timeSlotId: input.slotId,
        scheduleConfirmed: true,
        ...(scheduleEffectiveFrom !== undefined
          ? { scheduleEffectiveFrom }
          : {}),
      },
    );
  });
}

/**
 * Read-only schedule for the room grid on the tutor page: rooms, the active slot catalog,
 * every scheduled pairing (room + slot occupancy), and room blackout periods. Restricted to
 * active participating tutors so departed/inactive accounts never see school-wide occupancy
 * or unredacted blackout reasons.
 */
export async function schedule(db: DomainDb, tutorId: string) {
  const superseded = await supersededPairingIds(db);
  const [roomRows, slots, pairings, blocks] = await Promise.all([
    db.room.findMany({
      orderBy: [...programRoomOrder],
      select: {
        id: true,
        name: true,
        restrictToAllowedSlots: true,
        allowedSlots: {
          select: { slotId: true },
          orderBy: { slotId: "asc" },
        },
      },
    }),
    db.timeSlot.findMany({
      where: { active: true },
      orderBy: [{ dayOfWeek: "asc" }, { startMin: "asc" }],
      select: {
        id: true,
        label: true,
        dayOfWeek: true,
        startMin: true,
        endMin: true,
      },
    }),
    db.pairing.findMany({
      where: {
        id: { notIn: superseded },
        term: { active: true },
        scheduleConfirmed: true,
        ...activePairingRosterWhere(superseded),
      },
      select: {
        id: true,
        groupId: true,
        termId: true,
        subject: true,
        scheduleConfirmed: true,
        scheduleEffectiveFrom: true,
        dayOfWeek: true,
        startMin: true,
        endMin: true,
        tutorId: true,
        roomId: true,
        timeSlotId: true,
        tutor: {
          select: {
            englishName: true,
            username: true,
            user: { select: { username: true } },
          },
        },
      },
    }),
    db.roomUnavailability.findMany({
      select: {
        id: true,
        roomId: true,
        dayOfWeek: true,
        startMin: true,
        endMin: true,
        reason: true,
      },
    }),
  ]);
  return { rooms: roomRows, slots, pairings, blocks, myTutorId: tutorId };
}
