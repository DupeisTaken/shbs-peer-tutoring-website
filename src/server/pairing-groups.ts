import {
  activePairingRosterWhere,
  supersededPairingIds,
} from "./participant-execution";
import { createHash } from "node:crypto";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { pairingEntries } from "~/lib/pairing-groups";
import { pairingGroupEligibility } from "~/lib/pairing-group-eligibility";
import type { RoomMode } from "~/lib/room-allocation";
import { nextRecurringEffectiveDate } from "~/lib/session-planning";
import {
  inTransaction,
  lockEntity,
  type DomainDb,
  type TransactionDb,
} from "./transactions";
import { lockPlannedRoomSchedule } from "./room-bookings";
import { lockUsernameNamespace } from "./auth/username-namespace";
import { lockPolicy, requirePolicy } from "./policy-acceptance";
import {
  allocateRoom,
  persistRoomUnit,
  roomUnitInclude,
  roomUnitSchedule,
  notifyRoomShortage,
} from "./room-allocation";
import { getProgramTimeZone } from "./program/time-zone-reader";
import { materializePreCutoverPlansForPairings } from "./session-planning";

export const pairingGroupsInput = z.object({
  snapshot: z.string().length(64),
  groups: z
    .array(
      z.object({
        id: z.string().min(1).optional(),
        pairingIds: z.array(z.string().min(1)).min(2).max(6),
        slotId: z.string().min(1).nullable(),
        // An explicit keep-current choice preserves a confirmed custom interval.
        // Null without this flag explicitly returns the group to Awaiting schedule.
        retainSchedule: z.boolean().optional(),
      }),
    )
    .max(100),
});

export async function readPairingGroups(db: DomainDb, tutorId: string) {
  const term = await db.term.findFirst({
    where: { active: true },
    orderBy: { createdAt: "desc" },
    select: { id: true },
  });
  const superseded = term ? await supersededPairingIds(db) : [];
  const pairings = term
    ? await db.pairing.findMany({
        where: {
          AND: [{ id: { notIn: superseded } }],
          tutorId,
          termId: term.id,
          ...activePairingRosterWhere(superseded),
        },
        orderBy: { id: "asc" },
        select: {
          id: true,
          subject: true,
          groupId: true,
          group: { select: { primaryPairingId: true } },
          scheduleConfirmed: true,
          scheduleEffectiveFrom: true,
          dayOfWeek: true,
          startMin: true,
          endMin: true,
          timeSlotId: true,
          roomId: true,
          roomMode: true,
          roomNeedsAssignment: true,
          roomVersion: true,
          room: { select: { id: true, name: true } },
          tutees: {
            where: { tutee: { status: { not: "INACTIVE" } } },
            orderBy: { tuteeId: "asc" },
            select: {
              tuteeId: true,
              tutee: {
                select: {
                  englishName: true,
                  user: { select: { username: true } },
                },
              },
            },
          },
        },
      })
    : [];
  const slots = await db.timeSlot.findMany({
    where: { active: true },
    orderBy: { id: "asc" },
    select: {
      id: true,
      label: true,
      dayOfWeek: true,
      startMin: true,
      endMin: true,
    },
  });
  const snapshot = createHash("sha256")
    .update(JSON.stringify({ term, pairings, slots }))
    .digest("hex");
  return {
    termId: term?.id ?? null,
    snapshot,
    groups: pairingEntries(pairings)
      .filter((p) => p.groupId)
      .map((p) => ({
        id: p.groupId!,
        pairingIds: p.pairings.map((x) => x.id),
        slotId: p.groupStatus === "scheduled" ? p.primary.timeSlotId : null,
        scheduleConfirmed: p.groupStatus === "scheduled",
        dayOfWeek: p.primary.dayOfWeek,
        startMin: p.primary.startMin,
        endMin: p.primary.endMin,
        retainSchedule: p.groupStatus === "scheduled" &&
          !slots.some((slot) => slot.id === p.primary.timeSlotId),
        groupStatus: p.groupStatus,
        groupEligibility: p.groupEligibility,
      })),
    pairings,
    slots,
  };
}

export type PairingGroupScheduleTransitionInput = {
  existingGroup?: {
    pairingIds: readonly string[];
    scheduleConfirmed: boolean;
  };
  nextPairingIds: readonly string[];
  primary: {
    dayOfWeek: number;
    startMin: number;
    endMin: number;
    timeSlotId: string | null;
    scheduleConfirmed: boolean;
    scheduleEffectiveFrom: string | null;
  };
  slot?: {
    id: string;
    dayOfWeek: number;
    startMin: number;
    endMin: number;
  };
  retainSchedule?: boolean;
};

export type PairingGroupScheduleTransition = {
  unchangedMembership: boolean;
  sameExistingSchedule: boolean;
  needsRecurringCutoff: boolean;
  schedule: {
    dayOfWeek: number;
    startMin: number;
    endMin: number;
    timeSlotId: string | null;
    scheduleConfirmed: boolean;
    scheduleEffectiveFrom: string | null;
  };
};

/**
 * Pure schedule-transition resolver for `savePairingGroups`:
 * - Unchanged confirmed group keeping its existing clock preserves `scheduleEffectiveFrom`.
 * - Unchanged confirmed group changing its recurring slot triggers the end-of-week cutoff
 *   (`needsRecurringCutoff = true`) and pre-cutover materialization.
 * - First-time confirmation, unscheduling, repairing, or membership changes take effect
 *   immediately (`scheduleEffectiveFrom = null`) without pre-cutover materialization.
 */
export function resolvePairingGroupScheduleTransition(
  input: PairingGroupScheduleTransitionInput,
  recurringCutoffEffectiveFrom: string | null = null,
): PairingGroupScheduleTransition {
  const { existingGroup, nextPairingIds, primary, slot, retainSchedule } = input;
  const existingSet = existingGroup ? new Set(existingGroup.pairingIds) : null;
  const nextSet = new Set(nextPairingIds);
  const unchangedMembership =
    existingSet !== null &&
    existingSet.size === nextSet.size &&
    [...existingSet].every((id) => nextSet.has(id));
  const wasConfirmedGroup =
    unchangedMembership &&
    Boolean(existingGroup?.scheduleConfirmed) &&
    primary.scheduleConfirmed;
  const nextScheduleConfirmed = Boolean(slot) || retainSchedule === true;
  const sameExistingSchedule =
    wasConfirmedGroup &&
    nextScheduleConfirmed &&
    (retainSchedule === true ||
      (slot?.dayOfWeek === primary.dayOfWeek &&
        slot.startMin === primary.startMin &&
        slot.endMin === primary.endMin));
  const needsRecurringCutoff =
    wasConfirmedGroup && nextScheduleConfirmed && !sameExistingSchedule;
  // Placeholder clocks remain storage-only for unscheduled groups. A saved
  // custom interval is retained only through the explicit reviewed choice.
  const schedule = {
    dayOfWeek: slot?.dayOfWeek ?? primary.dayOfWeek,
    startMin: slot?.startMin ?? primary.startMin,
    endMin: slot?.endMin ?? primary.endMin,
    timeSlotId: retainSchedule ? primary.timeSlotId : (slot?.id ?? null),
    scheduleConfirmed: nextScheduleConfirmed,
    scheduleEffectiveFrom: sameExistingSchedule
      ? primary.scheduleEffectiveFrom
      : needsRecurringCutoff
        ? recurringCutoffEffectiveFrom
        : null,
  };
  return {
    unchangedMembership,
    sameExistingSchedule,
    needsRecurringCutoff,
    schedule,
  };
}

/** Matches `allocateRoom`: AUTO and NONE pairings never retain a room while unscheduled. */
export function shouldClearReleasedPairingRoom(roomMode: RoomMode): boolean {
  return roomMode === "AUTO" || roomMode === "NONE";
}

/** Partition released pairings into disjoint room-preserving and room-clearing ID lists. */
export function partitionReleasedPairingIds(
  pairings: readonly { id: string; groupId: string | null; roomMode: RoomMode }[],
  regroupedIds: ReadonlySet<string>,
): { keepRoomIds: string[]; clearRoomIds: string[] } {
  const keepRoomIds: string[] = [];
  const clearRoomIds: string[] = [];
  for (const pairing of pairings) {
    if (pairing.groupId === null && !regroupedIds.has(pairing.id)) continue;
    if (shouldClearReleasedPairingRoom(pairing.roomMode)) {
      clearRoomIds.push(pairing.id);
    } else {
      keepRoomIds.push(pairing.id);
    }
  }
  return { keepRoomIds, clearRoomIds };
}

/** Share canonical lock order with self-service schedules, policy consent, and management
 * room writers. The fingerprint fences group, roster, period and schedule changes made after preview. */
export async function savePairingGroups(
  db: DomainDb,
  tutorId: string,
  input: z.infer<typeof pairingGroupsInput>,
  options?: { actorUserId?: string; now?: Date },
) {
  const actorUserId = options?.actorUserId;
  const now = options?.now;
  return inTransaction(db, async (tx) => {
    await lockEntity(tx, "program:period");
    await lockUsernameNamespace(tx);
    const policyUserId =
      actorUserId ??
      (
        await tx.user.findUnique({
          where: { tutorId },
          select: { id: true },
        })
      )?.id ??
      null;
    if (policyUserId) {
      await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${policyUserId} FOR SHARE`;
      const account = await tx.user.findUnique({
        where: { id: policyUserId },
        select: {
          role: true,
          tutorId: true,
          tutorAccessRevoked: true,
          suspendedAt: true,
          mergedIntoId: true,
          recoveryVoidedAt: true,
          schoolDeparture: { select: { reason: true } },
        },
      });
      if (
        !account ||
        account.role === "VIEWER" ||
        account.tutorId !== tutorId ||
        account.tutorAccessRevoked ||
        account.suspendedAt ||
        account.mergedIntoId ||
        account.recoveryVoidedAt ||
        account.schoolDeparture?.reason
      ) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "An active tutor account is required.",
        });
      }
    }
    await lockPolicy(tx, "tutor-policy");
    if (policyUserId) {
      await requirePolicy(tx, policyUserId, "tutor-policy");
    }
    await lockPlannedRoomSchedule(tx);
    await tx.$queryRaw`SELECT id FROM "Tutor" WHERE id = ${tutorId} FOR UPDATE`;
    const tutor = await tx.tutor.findUnique({
      where: { id: tutorId },
      select: { status: true },
    });
    if (tutor?.status !== "ACTIVE")
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "An active tutor account is required.",
      });
    await tx.$queryRaw`SELECT p.id FROM "Pairing" p JOIN "Term" t ON t.id=p."termId" WHERE p."tutorId"=${tutorId} AND t.active ORDER BY p.id FOR UPDATE OF p`;
    const before = await readPairingGroups(tx, tutorId);
    if (!before.termId || before.snapshot !== input.snapshot)
      throw new TRPCError({
        code: "CONFLICT",
        message:
          "Pairings or schedules changed. Reload before saving this group draft.",
      });
    const pairings = new Map(before.pairings.map((p) => [p.id, p]));
    // Display projections omit inactive students; allocation evidence keeps the full roster.
    const fullPairings = new Map((await tx.pairing.findMany({
      where: {
        AND: [{ id: { notIn: await supersededPairingIds(tx) } }], tutorId, termId: before.termId }, include: roomUnitInclude,
    })).map(pairing => [pairing.id, pairing]));
    const stored = await tx.pairingGroup.findMany({
      where: { tutorId, termId: before.termId },
    });
    const storedIds = new Set(stored.map((g) => g.id));
    const seen = new Set<string>();
    const groupIds = new Set<string>();
    for (const group of input.groups) {
      if (group.id && (!storedIds.has(group.id) || groupIds.has(group.id)))
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Unknown or duplicate pairing group.",
        });
      if (group.id) groupIds.add(group.id);
      for (const id of group.pairingIds) {
        if (seen.has(id) || !pairings.get(id)?.tutees.length)
          throw new TRPCError({
            code: "BAD_REQUEST",
            message:
              "Choose each of your current, populated assignments at most once.",
          });
        seen.add(id);
      }
      const members = group.pairingIds.map((id) => pairings.get(id)!);
      const eligibility = pairingGroupEligibility(members);
      if (!eligibility.eligible) {
        const missing = eligibility.missing.map(({ tuteeId, subjects }) => {
          const student = members.flatMap((p) => p.tutees).find((p) => p.tuteeId === tuteeId);
          const name = [student?.tutee.englishName, student?.tutee.user?.username]
            .find((label) => typeof label === "string" && label.trim().length > 0) ?? tuteeId;
          return `${name}: ${subjects.join(", ")}`;
        }).join("; ");
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: `Every student must have every selected subject. Missing assignments: ${missing}`,
        });
      }
      if (group.slotId !== null && !before.slots.some((s) => s.id === group.slotId))
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Choose an available catalog time slot.",
        });
      if (group.retainSchedule) {
        const current = before.groups.find((g) => g.id === group.id);
        if (group.slotId !== null || !current?.retainSchedule ||
          current.pairingIds.length !== group.pairingIds.length ||
          !current.pairingIds.every((id) => group.pairingIds.includes(id)))
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "Keep current time requires the same complete, scheduled group. Choose a time or Awaiting schedule.",
          });
      }
    }

    const plannedGroups = input.groups.map((group) => {
      const primary = fullPairings.get(group.pairingIds[0]!)!;
      const slot = before.slots.find((s) => s.id === group.slotId);
      const existingGroup = group.id
        ? before.groups.find((g) => g.id === group.id)
        : undefined;
      const transition = resolvePairingGroupScheduleTransition({
        existingGroup,
        nextPairingIds: group.pairingIds,
        primary,
        slot,
        retainSchedule: group.retainSchedule,
      });
      return { group, primary, transition };
    });

    // Materialize kept pre-cutover sessions BEFORE releasing group/schedule rows,
    // since `materializePreCutoverPlansForPairings` reads confirmed group memberships.
    const rescheduledPairingIds = plannedGroups.flatMap(({ group, transition }) =>
      transition.needsRecurringCutoff ? group.pairingIds : [],
    );
    let recurringEffectiveFrom: string | null = null;
    if (rescheduledPairingIds.length > 0) {
      const cutoffNow = now ?? new Date();
      const [timeZone, calendarDays] = await Promise.all([
        getProgramTimeZone(tx),
        tx.schoolCalendarDay.findMany(),
      ]);
      recurringEffectiveFrom = nextRecurringEffectiveDate(
        cutoffNow,
        timeZone,
        calendarDays,
      );
      await materializePreCutoverPlansForPairings(
        tx,
        rescheduledPairingIds,
        recurringEffectiveFrom,
        cutoffNow,
      );
    }

    // Temporarily release affected planned bookings inside this atomic transaction.
    // Leaving a group returns to Awaiting schedule; AUTO/NONE pairings clear roomId
    // so dissolved unscheduled pairings never retain stale automatic room claims.
    // Completed Sessions are never touched.
    const { keepRoomIds, clearRoomIds } = partitionReleasedPairingIds(
      before.pairings,
      seen,
    );
    const releaseData = {
      groupId: null,
      scheduleConfirmed: false,
      scheduleEffectiveFrom: null,
      timeSlotId: null,
      roomNeedsAssignment: false,
      roomShortageKey: null,
      roomVersion: { increment: 1 },
    };
    if (keepRoomIds.length > 0) {
      await tx.pairing.updateMany({
        where: { id: { in: keepRoomIds } },
        data: releaseData,
      });
    }
    if (clearRoomIds.length > 0) {
      await tx.pairing.updateMany({
        where: { id: { in: clearRoomIds } },
        data: { ...releaseData, roomId: null },
      });
    }
    await tx.pairingGroup.deleteMany({
      where: { tutorId, termId: before.termId, id: { notIn: [...groupIds] } },
    });
    for (const { group, primary, transition } of plannedGroups) {
      const schedule = transition.needsRecurringCutoff
        ? {
            ...transition.schedule,
            scheduleEffectiveFrom: recurringEffectiveFrom,
          }
        : transition.schedule;
      const saved = group.id
        ? await tx.pairingGroup.update({
            where: { id: group.id },
            data: { primaryPairingId: primary.id },
          })
        : await tx.pairingGroup.create({
            data: {
              tutorId,
              termId: before.termId,
              primaryPairingId: primary.id,
            },
          });
      const members = group.pairingIds.map((id) => ({
        ...fullPairings.get(id)!,
        groupId: saved.id,
      }));
      const allocation = await allocateRoom(
        tx,
        {
          ...roomUnitSchedule(members),
          ...schedule,
          effectiveFrom: schedule.scheduleEffectiveFrom,
        },
        {},
        primary,
      );
      await persistRoomUnit(tx, members, allocation, schedule);
      await notifyRoomShortage(tx, primary.id, allocation, primary.roomShortageKey);
    }
    return readPairingGroups(tx, tutorId);
  });
}

/** Legacy member schedule controls update their complete current group as well. */
export async function groupMembersForSchedule(
  tx: TransactionDb,
  pairing: {
    id: string;
    groupId: string | null;
    tutorId: string;
    termId: string;
  },
) {
  if (!pairing.groupId) return [{ id: pairing.id, roomId: null }];
  const members = await tx.pairing.findMany({
        where: {
        AND: [{ id: { notIn: await supersededPairingIds(tx) } }],
          groupId: pairing.groupId,
          tutorId: pairing.tutorId,
          termId: pairing.termId,
        },
        select: {
          id: true, roomId: true, subject: true,
          tutees: {
            where: { tutee: { status: { not: "INACTIVE" } } },
            select: { tuteeId: true },
          },
        },
      });
  if (!pairingGroupEligibility(members).eligible)
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "This group needs repair. Every student must have every selected subject before scheduling.",
    });
  return members;
}
