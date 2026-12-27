import { TRPCError } from "@trpc/server";
import { z } from "zod";
import {
  batchCreateRoomBlocksSchema,
  batchRemoveRoomBlocksSchema,
  batchUpdateRoomBlocksSchema,
  createRoomBlockSchema,
  removeRoomBlockSchema,
  updateRoomAvailabilitySchema,
  updateRoomBlockSchema,
} from "~/lib/room-blocks";
import { roomReference } from "~/lib/room-reference";
import { roundToHalfHour } from "~/lib/service-hours";
import { nextRecurringEffectiveDate } from "~/lib/session-planning";
import {
  activeManagementActor,
  blankToNull,
  cuid,
  optionalReason,
  prismaErrorCode,
  resolveSlot,
} from "~/server/admin/management-helpers";
import { adminProcedure, viewerProcedure } from "~/server/api/trpc";
import { enforceAssignmentQualification } from "~/server/assignment-qualification";
import {
  assertPairingFallbackNoShowCredit,
  assertPreservedNoShowCredit,
  lockAttendanceSchedule,
  propagateSlotAttendance,
} from "~/server/attendance-schedule";
import { recordAudit } from "~/server/audit/log";
import { lockUsernameNamespace } from "~/server/auth/username";
import {
  autoAssignUnassignedRooms,
  bulkRoomAllocationInput,
} from "~/server/bulk-room-allocation";
import { staleConflict } from "~/server/concurrency";
import { pairingCreationReceipt } from "~/server/pairing-creation";
import {
  activePairingRosterWhere,
  assertOperationalPairing,
  supersededPairingIds,
} from "~/server/participant-execution";
import { getActivePeriod } from "~/server/period";
import { findDatabaseErrorCode } from "~/server/pg-errors";
import { getProgramTimeZone } from "~/server/program/time-zone";
import { lockCatalogue } from "~/server/qualifications";
import {
  allocateAndPersistRoomUnit,
  allocateRoom,
  allocateSlotCohort,
  allocationData,
  assertRoomVersion,
  notifyRoomShortage,
  roomUnitInclude,
} from "~/server/room-allocation";
import {
  assertRoomAvailabilityChangeAllowed,
  assertRoomBlackoutAvailable,
  lockPlannedRoomSchedule,
  roomBlockForWrite,
} from "~/server/room-bookings";
import {
  lockProgramRooms,
  programRoomOrder,
  reorderProgramRooms,
  roomOrderInput,
} from "~/server/room-order";
import {
  lockSessionPlanning,
  materializePreCutoverPlansForPairings,
} from "~/server/session-planning";
import { assertNoPublishedPairingDeletion } from "~/server/session-planning/deletion-guards";
import { reconcileTutorContinuations } from "~/server/student-continuation-assignment";
import { lockStudentRequestExecution } from "~/server/student-request-execution";
import {
  assertStudentRequestAssignable,
  lockStudentRequestsInCanonicalOrder,
  stampStudentAssignment,
} from "~/server/student-request-state";
import { assertHeadDiscretionarySignupChange } from "~/server/student-signup-management";
import { inTransaction, lockEntity } from "~/server/transactions";
import {
  assertPairingGroupsRemainEligible,
  reconcilePairingGroupAfterMemberRemoval,
} from "~/server/tutor-scheduling";

async function orNullOnNotFound<T>(query: Promise<T>): Promise<T | null> {
  try {
    return await query;
  } catch (error) {
    if (findDatabaseErrorCode(error, ["P2025"]) !== null) {
      return null;
    }
    throw error;
  }
}

export const adminSchedulingProcedures = {
  rooms: viewerProcedure.query(({ ctx }) =>
    ctx.db.room.findMany({
      orderBy: [...programRoomOrder],
      include: {
        allowedSlots: {
          select: { slotId: true },
          orderBy: { slotId: "asc" },
        },
        unavailabilities: {
          orderBy: [{ dayOfWeek: "asc" }, { startMin: "asc" }],
        },
      },
    }),
  ),

  timeSlots: viewerProcedure.query(({ ctx }) =>
    ctx.db.timeSlot.findMany({
      orderBy: [{ dayOfWeek: "asc" }, { startMin: "asc" }],
    }),
  ),

  // --------------------------------------------------------------------------
  // Pairings (+ room grid)
  // --------------------------------------------------------------------------
  // "Current pairings" = those in the active term. A program refresh activates a new term, so
  // the board clears automatically; past terms' pairings remain for history but aren't shown here.
  pairings: viewerProcedure.query(async ({ ctx }) => {
    const isViewer = ctx.portalAccess.maskManagementData;
    const superseded = await supersededPairingIds(ctx.db);
    return ctx.db.pairing.findMany({
      where: {
        id: { notIn: superseded },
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
        createdAt: true,
        tutor: {
          select: {
            id: true,
            englishName: true,
            firstName: true,
            lastName: true,
            preferredName: true,
            legacyName: true,
            alternativeNames: true,
            username: true,
            email: !isViewer,
            status: true,
          },
        },
        room: { select: { id: true, name: true } },
        term: {
          select: {
            id: true,
            name: true,
            schoolYear: true,
            quarter: true,
            active: true,
          },
        },
        timeSlot: {
          select: {
            id: true,
            label: true,
            dayOfWeek: true,
            startMin: true,
            endMin: true,
            active: true,
          },
        },
        group: { select: { primaryPairingId: true } },
        tutees: {
          select: {
            pairingId: true,
            tuteeId: true,
            tutee: {
              select: {
                id: true,
                englishName: true,
                firstName: true,
                lastName: true,
                preferredName: true,
                legacyName: true,
                alternativeNames: true,
                status: true,
              },
            },
          },
        },
      },
    });
  }),

  createPairing: adminProcedure
    .input(
      z.object({
        overrideTicket: z.string().optional(),
        clientKey: z.string().uuid().optional(),
        tutorId: cuid,
        roomId: roomReference.optional(),
        roomMode: z.enum(["AUTO", "FIXED", "NONE"]).optional(),
        // Pairings are scheduled by picking a published time slot — the slot is the single
        // source of truth for day/start/end (no free-form time entry).
        timeSlotId: cuid,
        subject: z.string().min(1),
        subjectId: cuid.optional(),
        tuteeIds: z.array(cuid).max(100).default([]),
        reason: optionalReason,
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const { tutorId, roomId, timeSlotId, subject } = input;
      const uniqueTuteeIds = [...new Set(input.tuteeIds)].sort();
      // Confirmation evidence and catalogue identity are never spread into Pairing columns.
      const data = { tutorId, roomId, timeSlotId, subject };
      return inTransaction(ctx.db, async (tx) => {
        await lockEntity(tx, "program:period");
        await lockUsernameNamespace(tx);
        await activeManagementActor(tx, ctx.session.user.id);
        await lockCatalogue(tx);
        const receipt = await pairingCreationReceipt(
          tx,
          ctx.session.user.id,
          input,
        );
        if (receipt?.replay) return receipt.replay;
        await enforceAssignmentQualification(
          tx,
          ctx.session.user.id,
          "admin.createPairing",
          input,
        );
        // Acquire planned-room-schedule -> session-planning before student-survey:* / tutee:*
        // so allocateRoom -> assertSessionPlanningWeeklyAvailable never inverts lock order.
        await lockSessionPlanning(tx);

        // New pairings always belong to the active program period.
        const [slot, period] = await Promise.all([
          resolveSlot(tx, input.timeSlotId),
          getActivePeriod(tx),
        ]);
        const allocation = await allocateRoom(
          tx,
          {
            termId: period.termId,
            tutorId,
            tuteeIds: uniqueTuteeIds,
            timeSlotId: input.timeSlotId,
            scheduleConfirmed: true,
            dayOfWeek: slot.dayOfWeek,
            startMin: slot.startMin,
            endMin: slot.endMin,
          },
          input,
        );
        // Generic roster tools share the same request lock and first-assignment clock.
        // Pre-lock all tutees in canonical two-phase order (sorted student-survey:* -> sorted tutee:*)
        // before per-tutee assignability checks so mixed legacy+survey or email-vs-ID orders never invert.
        await lockStudentRequestsInCanonicalOrder(tx, uniqueTuteeIds);
        for (const tuteeId of uniqueTuteeIds)
          await assertStudentRequestAssignable(
            tx,
            tuteeId,
            {
              subject,
              ...(input.subjectId ? { subjectId: input.subjectId } : {}),
            },
            { prelocked: true },
          );
        const pairing = await tx.pairing.create({
          data: {
            ...data,
            ...allocationData(allocation),
            termId: period.termId,
            scheduleConfirmed: true,
            dayOfWeek: slot.dayOfWeek,
            startMin: slot.startMin,
            endMin: slot.endMin,
            tutees: { create: uniqueTuteeIds.map((tuteeId) => ({ tuteeId })) },
          },
        });
        for (const tuteeId of uniqueTuteeIds)
          await stampStudentAssignment(tx, tuteeId);
        await notifyRoomShortage(tx, pairing.id, allocation);
        if (receipt)
          await tx.pairingCreationRequest.create({
            data: {
              actorId: receipt.actorId,
              clientKey: receipt.clientKey,
              payloadHash: receipt.payloadHash,
              pairingId: pairing.id,
            },
          });
        await recordAudit(
          {
            userId: ctx.session.user.id,
            userName: ctx.session.user.name,
            role: ctx.session.role,
            operation: "admin.createPairing",
            action: `Created pairing (${pairing.subject})`,
            entity: "Pairing",
            entityId: pairing.id,
            after: pairing,
            reason: input.reason,
          },
          tx,
        );
        // Nested roster writes advance the independent schedule snapshot in the database.
        return {
          ...(await tx.pairing.findUniqueOrThrow({
            where: { id: pairing.id },
          })),
          roomOutcome: allocation.roomOutcome,
        };
      });
    }),

  updatePairing: adminProcedure
    .input(
      z.object({
        overrideTicket: z.string().optional(),
        id: cuid,
        tutorId: cuid,
        roomId: roomReference.nullable().optional(),
        roomMode: z.enum(["AUTO", "FIXED", "NONE"]).optional(),
        releaseRoomToAuto: z.boolean().optional(),
        expectedRoomVersion: z.number().int().nonnegative().optional(),
        timeSlotId: cuid,
        subject: z.string().min(1),
        subjectId: cuid.optional(),
        tuteeIds: z.array(cuid).max(100),
        reason: optionalReason,
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const { id, tutorId, timeSlotId, subject } = input;
      const uniqueTuteeIds = [...new Set(input.tuteeIds)].sort();
      const data = { tutorId, timeSlotId, subject };
      // Replace roster atomically; day/start/end follow the chosen slot.
      return inTransaction(ctx.db, async (tx) => {
        await lockEntity(tx, "program:period");
        await lockUsernameNamespace(tx);
        await activeManagementActor(tx, ctx.session.user.id);
        await lockCatalogue(tx);
        await assertOperationalPairing(tx, input.id);
        await enforceAssignmentQualification(
          tx,
          ctx.session.user.id,
          "admin.updatePairing",
          input,
        );
        await assertHeadDiscretionarySignupChange(
          tx,
          ctx.session.user.id,
          "admin.updatePairing",
          input,
        );
        // Acquire planned-room-schedule -> session-planning upfront so retainGroup === true
        // (which calls allocateAndPersistRoomUnit -> allocateRoom -> lockSessionPlanning
        // after roster updates) never acquires session-planning after student-survey:* / tutee:*.
        await lockSessionPlanning(tx);
        const current = await orNullOnNotFound(
          tx.pairing.findUniqueOrThrow({
            where: { id },
            include: roomUnitInclude,
          }),
        );
        if (!current) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Pairing not found.",
          });
        }
        const slot = await resolveSlot(tx, input.timeSlotId, {
          allowRetiredSlotId: current.timeSlotId,
        });

        assertRoomVersion(current, input.expectedRoomVersion);
        // Retained roster/subject edits preserve an explicit group. Independent
        // tutor, schedule or room-intent edits keep the existing member-detach rule.
        const requestedMode =
          input.roomMode ??
          (input.roomId
            ? "FIXED"
            : input.roomId === null
              ? "NONE"
              : current.roomMode);
        const retainGroup =
          current.groupId &&
          tutorId === current.tutorId &&
          timeSlotId === current.timeSlotId &&
          requestedMode === current.roomMode &&
          (requestedMode !== "FIXED" ||
            input.roomId === undefined ||
            input.roomId === current.roomId);
        await assertPairingGroupsRemainEligible(tx, {
          replacement: {
            id,
            subject,
            tuteeIds: uniqueTuteeIds,
            detach: !retainGroup,
          },
        });
        const existingTuteeIds = [...current.tutees]
          .map((row) => row.tuteeId)
          .sort();
        const rosterChanged =
          existingTuteeIds.length !== uniqueTuteeIds.length ||
          existingTuteeIds.some((value, idx) => value !== uniqueTuteeIds[idx]);
        const identityChanged =
          tutorId !== current.tutorId ||
          subject !== current.subject ||
          rosterChanged ||
          Boolean(current.groupId && !retainGroup);
        const scheduleChanged =
          current.scheduleConfirmed &&
          (slot.dayOfWeek !== current.dayOfWeek ||
            slot.startMin !== current.startMin ||
            slot.endMin !== current.endMin);
        let scheduleEffectiveFrom = current.scheduleEffectiveFrom;
        if (identityChanged || !current.scheduleConfirmed) {
          scheduleEffectiveFrom = null;
        } else if (scheduleChanged) {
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
          await materializePreCutoverPlansForPairings(
            tx,
            [id],
            effectiveFrom,
            now,
          );
          scheduleEffectiveFrom = effectiveFrom;
        }
        const allocation = retainGroup
          ? { ...current, roomOutcome: "RETAINED" as const }
          : await allocateRoom(
              tx,
              {
                id,
                tutorId,
                tuteeIds: uniqueTuteeIds,
                timeSlotId,
                scheduleConfirmed: true,
                effectiveFrom: scheduleEffectiveFrom,
                termId: current.termId,
                dayOfWeek: slot.dayOfWeek,
                startMin: slot.startMin,
                endMin: slot.endMin,
              },
              input,
              current,
            );
        // Pre-lock both existing (removed/retained) and next tutees in canonical two-phase
        // order (sorted student-survey:* -> sorted tutee:*) before assignability checks and
        // roster writes. Only check assignability on next tutees so removed tutees that were
        // closed or withdrawn can still be cleanly detached.
        await lockStudentRequestsInCanonicalOrder(tx, [
          ...existingTuteeIds,
          ...uniqueTuteeIds,
        ]);
        for (const tuteeId of uniqueTuteeIds)
          await assertStudentRequestAssignable(
            tx,
            tuteeId,
            {
              subject,
              ...(input.subjectId ? { subjectId: input.subjectId } : {}),
            },
            { prelocked: true },
          );
        await tx.pairingTutee.deleteMany({ where: { pairingId: id } });
        const pairing = await tx.pairing.update({
          where: { id },
          data: {
            ...data,
            ...allocationData(allocation),
            ...(current.groupId && !retainGroup ? { groupId: null } : {}),
            roomVersion: { increment: 1 },
            scheduleConfirmed: true,
            scheduleEffectiveFrom,
            dayOfWeek: slot.dayOfWeek,
            startMin: slot.startMin,
            endMin: slot.endMin,
            tutees: { create: uniqueTuteeIds.map((tuteeId) => ({ tuteeId })) },
          },
        });
        if (current.groupId && pairing.groupId !== current.groupId) {
          await reconcilePairingGroupAfterMemberRemoval(tx, current.groupId);
        }
        for (const tuteeId of uniqueTuteeIds)
          await stampStudentAssignment(tx, tuteeId);
        await recordAudit(
          {
            userId: ctx.session.user.id,
            userName: ctx.session.user.name,
            role: ctx.session.role,
            operation: "admin.updatePairing",
            action: `Updated pairing (${pairing.subject})`,
            entity: "Pairing",
            entityId: pairing.id,
            before: current,
            after: pairing,
            reason: input.reason,
          },
          tx,
        );
        if (retainGroup) {
          const selected = await tx.pairing.findUniqueOrThrow({
            where: { id },
            include: roomUnitInclude,
          });
          return allocateAndPersistRoomUnit(tx, selected, {
            ...input,
            expectedRoomVersion: undefined,
          });
        }
        await notifyRoomShortage(
          tx,
          pairing.id,
          allocation,
          current.roomShortageKey,
        );
        return {
          ...(await tx.pairing.findUniqueOrThrow({
            where: { id: pairing.id },
          })),
          roomOutcome: allocation.roomOutcome,
        };
      });
    }),

  /** Room intent is its own save scope: never replace a roster or consume an assignment ticket. */
  setPairingRoom: adminProcedure
    .input(
      z.object({
        id: cuid,
        expectedRoomVersion: z.number().int().nonnegative(),
        roomMode: z.enum(["AUTO", "FIXED", "NONE"]),
        roomId: roomReference.nullable().optional(),
        releaseRoomToAuto: z.boolean().optional(),
      }),
    )
    .mutation(({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        await lockEntity(tx, "program:period");
        await lockUsernameNamespace(tx);
        await activeManagementActor(tx, ctx.session.user.id);
        await lockPlannedRoomSchedule(tx);
        const pairing = await tx.pairing.findFirst({
          where: {
            id: input.id,
            AND: [{ id: { notIn: await supersededPairingIds(tx) } }],
            term: { active: true },
          },
          include: roomUnitInclude,
        });
        if (!pairing)
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Current pairing not found.",
          });
        return allocateAndPersistRoomUnit(tx, pairing, input);
      }),
    ),

  /** Room-only recovery deliberately leaves roster and qualification/ticket evidence alone. */
  retryRoomAllocation: adminProcedure
    .input(
      z.object({
        id: cuid,
        expectedRoomVersion: z.number().int().nonnegative(),
      }),
    )
    .mutation(({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        await lockEntity(tx, "program:period");
        await lockUsernameNamespace(tx);
        await activeManagementActor(tx, ctx.session.user.id);
        await lockPlannedRoomSchedule(tx);
        const pairing = await tx.pairing.findFirst({
          where: {
            id: input.id,
            AND: [{ id: { notIn: await supersededPairingIds(tx) } }],
            term: { active: true },
          },
          include: roomUnitInclude,
        });
        if (!pairing)
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Current pairing not found.",
          });
        assertRoomVersion(pairing, input.expectedRoomVersion);
        if (pairing.roomMode !== "AUTO" || !pairing.roomNeedsAssignment)
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "Only an automatic room shortage can be retried.",
          });
        return allocateAndPersistRoomUnit(tx, pairing, {
          expectedRoomVersion: input.expectedRoomVersion,
        });
      }),
    ),

  /** One reviewed batch owns complete reservation units; never move assigned rooms. */
  autoAssignUnassignedRooms: adminProcedure
    .input(bulkRoomAllocationInput)
    .mutation(({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        await lockEntity(tx, "program:period");
        await lockUsernameNamespace(tx);
        await activeManagementActor(tx, ctx.session.user.id);
        return autoAssignUnassignedRooms(tx, input);
      }),
    ),

  deletePairing: adminProcedure
    .input(z.object({ id: cuid, reason: optionalReason }))
    .mutation(async ({ ctx, input }) => {
      return inTransaction(ctx.db, async (tx) => {
        await lockEntity(tx, "program:period");
        await lockUsernameNamespace(tx);
        await activeManagementActor(tx, ctx.session.user.id);
        await assertOperationalPairing(tx, input.id);
        await lockCatalogue(tx);
        await assertHeadDiscretionarySignupChange(
          tx,
          ctx.session.user.id,
          "admin.deletePairing",
          input,
        );
        await lockSessionPlanning(tx);
        const existing = await tx.pairing.findUnique({
          where: { id: input.id },
          select: { id: true },
        });
        if (!existing) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Pairing not found.",
          });
        }
        await assertPairingGroupsRemainEligible(tx, {
          pairingIds: [input.id],
          removePairingIds: [input.id],
        });
        const { staleRequestAssignments } =
          await assertNoPublishedPairingDeletion(tx, input.id);
        const sessions = await tx.session.count({
          where: { pairingId: input.id },
        });
        if (sessions > 0) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "Cannot delete a pairing that has attendance submissions.",
          });
        }
        if (staleRequestAssignments.length > 0) {
          await lockStudentRequestExecution(
            tx,
            staleRequestAssignments.flatMap((row) => [
              row.tuteeId,
              row.sourceTuteeId,
            ]),
          );
          await tx.studentRequestExecutionAssignment.updateMany({
            where: { pairingId: input.id, releasedAt: null },
            data: { releasedAt: new Date(), revision: { increment: 1 } },
          });
        }
        await tx.pairingTutee.deleteMany({ where: { pairingId: input.id } });
        const deleted = await (async () => {
          try {
            return await tx.pairing.delete({ where: { id: input.id } });
          } catch (error) {
            if (findDatabaseErrorCode(error, ["P2025"]) !== null) {
              throw new TRPCError({
                code: "NOT_FOUND",
                message: "Pairing not found.",
                cause: error,
              });
            }
            throw error;
          }
        })();
        if (deleted.groupId) {
          await reconcilePairingGroupAfterMemberRemoval(tx, deleted.groupId);
        }
        await recordAudit(
          {
            userId: ctx.session.user.id,
            userName: ctx.session.user.name,
            role: ctx.session.role,
            operation: "admin.deletePairing",
            action: `Deleted pairing (${deleted.subject})`,
            entity: "Pairing",
            entityId: deleted.id,
            before: deleted,
            after: null,
            reason: input.reason,
          },
          tx,
        );
        return deleted;
      });
    }),

  // --------------------------------------------------------------------------
  // Time-slot catalog (reference scheduling; tutors/tutees mark availability)
  // --------------------------------------------------------------------------
  createTimeSlot: adminProcedure
    .input(
      z
        .object({
          label: z.string().trim().min(1),
          dayOfWeek: z.number().int().min(1).max(7),
          startMin: z.number().int().min(0).max(1439),
          endMin: z.number().int().min(1).max(1440),
        })
        .superRefine((v, ctx) => {
          if (v.endMin <= v.startMin) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: ["endMin"],
              message: "End must be after start.",
            });
          }
        }),
    )
    .mutation(({ ctx, input }) => {
      if (input.endMin <= input.startMin) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "End must be after start.",
        });
      }
      return inTransaction(ctx.db, async (tx) => {
        await lockUsernameNamespace(tx);
        await activeManagementActor(tx, ctx.session.user.id);
        await lockCatalogue(tx);
        return tx.timeSlot.create({ data: input });
      });
    }),

  updateTimeSlot: adminProcedure
    .input(
      z
        .object({
          id: cuid,
          label: z.string().trim().min(1),
          dayOfWeek: z.number().int().min(1).max(7),
          startMin: z.number().int().min(0).max(1439),
          endMin: z.number().int().min(1).max(1440),
          active: z.boolean(),
          preserveHistory: z.boolean().optional(),
          expectedSlot: z
            .object({
              label: z.string(),
              dayOfWeek: z.number().int().min(1).max(7),
              startMin: z.number().int().min(0).max(1439),
              endMin: z.number().int().min(1).max(1440),
              active: z.boolean(),
            })
            .optional(),
        })
        .superRefine((v, ctx) => {
          if (v.endMin <= v.startMin) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: ["endMin"],
              message: "End must be after start.",
            });
          }
        }),
    )
    .mutation(async ({ ctx, input }) => {
      if (input.endMin <= input.startMin) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "End must be after start.",
        });
      }
      const { id, preserveHistory = false, expectedSlot, ...data } = input;

      // One transaction keeps the catalog, copied pairing schedule, attendance history, and
      // derived service-hour totals from ever exposing a partially updated timetable.
      return inTransaction(ctx.db, async (tx) => {
        await lockAttendanceSchedule(tx, true);
        await lockEntity(tx, "program:period");
        await lockUsernameNamespace(tx);
        await activeManagementActor(tx, ctx.session.user.id);
        await lockCatalogue(tx);
        await lockSessionPlanning(tx);
        const current = expectedSlot
          ? await tx.timeSlot.findUnique({
              where: { id },
              select: {
                label: true,
                dayOfWeek: true,
                startMin: true,
                endMin: true,
                active: true,
              },
            })
          : await orNullOnNotFound(
              tx.timeSlot.findUniqueOrThrow({
                where: { id },
                select: {
                  label: true,
                  dayOfWeek: true,
                  startMin: true,
                  endMin: true,
                  active: true,
                },
              }),
            );
        if (!current) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Time slot not found.",
          });
        }
        if (
          expectedSlot &&
          (current.label !== expectedSlot.label ||
            current.dayOfWeek !== expectedSlot.dayOfWeek ||
            current.startMin !== expectedSlot.startMin ||
            current.endMin !== expectedSlot.endMin ||
            current.active !== expectedSlot.active)
        ) {
          staleConflict();
        }
        const scheduleChanged =
          current.dayOfWeek !== data.dayOfWeek ||
          current.startMin !== data.startMin ||
          current.endMin !== data.endMin;
        const timeChanged =
          current.startMin !== data.startMin || current.endMin !== data.endMin;
        const baselineChanged =
          roundToHalfHour(current.endMin - current.startMin) !==
          roundToHalfHour(data.endMin - data.startMin);
        if (preserveHistory && baselineChanged)
          await assertPreservedNoShowCredit(tx, id);

        const slot = await tx.timeSlot.update({ where: { id }, data });
        // Catalogue edits change tutor availability too. Release only the commitments
        // this feature owns before the ordinary timetable propagation runs.
        const tutors = await tx.tutorAvailability.findMany({
          where: { slotId: id },
          select: { tutorId: true },
        });
        if (preserveHistory) {
          if (!scheduleChanged) {
            // Deactivating a slot still withdraws tutor availability for active
            // continuations even when past attendance is preserved.
            if (current.active && !data.active) {
              for (const tutor of tutors)
                await reconcileTutorContinuations(tx, tutor.tutorId);
            }
            return { ...slot, updatedPairings: 0, updatedSessions: 0 };
          }
          // An operational timetable change owns active copied schedules, not
          // recorded attendance or completed periods. Move current assignments
          // before ending old continuation ownership: reconciling their signed
          // old interval first would remove learners from the live roster.
          // Guard pending zero-window no-shows on active confirmed pairing units
          // whose fallback planned credit would change under this slot edit.
          await assertPairingFallbackNoShowCredit(
            tx,
            id,
            data.endMin - data.startMin,
            { activeOnly: true },
          );
          const pairingCount = await allocateSlotCohort(
            tx,
            { id, ...data },
            { activeOnly: true },
          );
          // Persisted units include every group sibling. Scope old shortcut
          // ownership to these actual moves: a tutor's unrelated explicit
          // commitments do not depend on this catalog edit's availability.
          const moved = await tx.pairing.findMany({
            where: {
              AND: [{ id: { notIn: await supersededPairingIds(tx) } }],
              timeSlotId: id,
              scheduleConfirmed: true,
              term: { active: true },
            },
            select: { id: true, tutorId: true },
          });
          for (const tutorId of new Set(
            moved.map((pairing) => pairing.tutorId),
          ))
            await reconcileTutorContinuations(tx, tutorId, new Date(), {
              targetPairingIds: moved
                .filter((pairing) => pairing.tutorId === tutorId)
                .map((pairing) => pairing.id),
            });
          return { ...slot, updatedPairings: pairingCount, updatedSessions: 0 };
        }
        for (const tutor of tutors)
          await reconcileTutorContinuations(tx, tutor.tutorId);
        if (!scheduleChanged) {
          return { ...slot, updatedPairings: 0, updatedSessions: 0 };
        }

        // Widening an available slot does not authorize rescheduling signed prior
        // commitments. Preserve their tuple while ordinary catalogue pairings follow.
        const linked = await tx.pairing.findMany({
          where: {
            timeSlotId: id,
            term: { active: true },
            scheduleConfirmed: true,
          },
          select: { id: true },
        });
        const continued = await tx.studentContinuationAssignment.findMany({
          where: {
            status: "ASSIGNED",
            targetPairingId: { in: linked.map((pairing) => pairing.id) },
          },
          select: { targetPairingId: true, tuteeId: true, snapshot: true },
        });
        const commitment = z.object({
          tutorId: z.string(),
          subject: z.string(),
          dayOfWeek: z.number(),
          startMin: z.number(),
          endMin: z.number(),
        });
        for (const row of continued) {
          if (!row.targetPairingId) continue;
          const snapshot = commitment.safeParse(row.snapshot);
          if (snapshot.success)
            await tx.pairing.updateMany({
              where: {
                id: row.targetPairingId,
                timeSlotId: id,
                term: { active: true },
                scheduleConfirmed: true,
                ...snapshot.data,
                tutees: { some: { tuteeId: row.tuteeId } },
              },
              data: { timeSlotId: null },
            });
        }

        await assertPairingFallbackNoShowCredit(
          tx,
          id,
          data.endMin - data.startMin,
          { activeOnly: false },
        );
        const pairingCount = await allocateSlotCohort(tx, { id, ...data });

        // A weekday-only change does not alter a submitted session's actual calendar date. Clock
        // edits do flow to every session stamped with this slot, including sessions from pairings
        // that have since moved elsewhere.
        if (!timeChanged) {
          return {
            ...slot,
            updatedPairings: pairingCount,
            updatedSessions: 0,
          };
        }

        const updatedSessions = await propagateSlotAttendance(
          tx,
          id,
          { startMin: data.startMin, endMin: data.endMin },
          ctx.session.user,
          baselineChanged,
        );

        return {
          ...slot,
          updatedPairings: pairingCount,
          updatedSessions,
        };
      });
    }),

  deleteTimeSlot: adminProcedure
    .input(z.object({ id: cuid }))
    .mutation(async ({ ctx, input }) => {
      return inTransaction(ctx.db, async (tx) => {
        await lockEntity(tx, "program:period");
        await lockUsernameNamespace(tx);
        await activeManagementActor(tx, ctx.session.user.id);
        await lockCatalogue(tx);
        await lockSessionPlanning(tx);
        const slot = await tx.timeSlot.findUnique({
          where: { id: input.id },
          select: { id: true },
        });
        if (!slot) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Time slot not found.",
          });
        }
        const used = await tx.pairing.count({
          where: { timeSlotId: input.id },
        });
        if (used > 0) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message:
              "Slot is referenced by a pairing. Mark it inactive instead.",
          });
        }
        // Pre-check restricted rooms referencing this slot before deleting so
        // the PG BEFORE DELETE trigger on RoomAllowedSlot never aborts the
        // enclosing audited transaction into 25P02.
        const restrictedRoomLinks = await tx.roomAllowedSlot.findMany({
          where: {
            slotId: input.id,
            room: { restrictToAllowedSlots: true },
          },
          select: { roomId: true },
        });
        if (restrictedRoomLinks.length > 0) {
          const roomIds = [
            ...new Set(restrictedRoomLinks.map((row) => row.roomId)),
          ];
          const superseded = await supersededPairingIds(tx);
          const activePairings = await tx.pairing.findMany({
            where: {
              roomId: { in: roomIds },
              scheduleConfirmed: true,
              term: { active: true },
              ...(superseded.length ? { id: { notIn: superseded } } : {}),
            },
            select: {
              id: true,
              roomId: true,
              timeSlotId: true,
              dayOfWeek: true,
              startMin: true,
              endMin: true,
            },
          });
          if (activePairings.length > 0) {
            const remainingAllowed = await tx.roomAllowedSlot.findMany({
              where: {
                roomId: { in: roomIds },
                slotId: { not: input.id },
              },
              select: {
                roomId: true,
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
            });
            const remainingByRoom = new Map<
              string,
              typeof remainingAllowed
            >();
            for (const row of remainingAllowed) {
              const list = remainingByRoom.get(row.roomId) ?? [];
              list.push(row);
              remainingByRoom.set(row.roomId, list);
            }
            const uncovered = activePairings.some((p) => {
              if (!p.roomId) return false;
              const alternatives = remainingByRoom.get(p.roomId) ?? [];
              return !alternatives.some(
                (a) =>
                  (p.timeSlotId !== null && a.slotId === p.timeSlotId) ||
                  (a.slot.active &&
                    a.slot.dayOfWeek === p.dayOfWeek &&
                    a.slot.startMin <= p.startMin &&
                    a.slot.endMin >= p.endMin),
              );
            });
            if (uncovered) {
              throw new TRPCError({
                code: "CONFLICT",
                message:
                  "This time slot authorizes a room that is currently allocated to an active pairing. Mark it inactive instead.",
              });
            }
          }
        }
        // Tutor/tutee availability rows cascade-delete with the slot.
        const tutors = await tx.tutorAvailability.findMany({
          where: { slotId: input.id },
          select: { tutorId: true },
        });
        const deleted = await (async () => {
          try {
            return await tx.timeSlot.delete({ where: { id: input.id } });
          } catch (error) {
            if (findDatabaseErrorCode(error, ["P0001"]) !== null) {
              throw new TRPCError({
                code: "CONFLICT",
                message:
                  "This time slot authorizes a room that is currently allocated to an active pairing. Mark it inactive instead.",
                cause: error,
              });
            }
            if (findDatabaseErrorCode(error, ["P2025"]) !== null) {
              throw new TRPCError({
                code: "NOT_FOUND",
                message: "Time slot not found.",
                cause: error,
              });
            }
            throw error;
          }
        })();
        for (const tutor of tutors)
          await reconcileTutorContinuations(tx, tutor.tutorId);
        return deleted;
      });
    }),

  createRoom: adminProcedure
    .input(z.object({ name: z.string().trim().min(1).max(120) }))
    .mutation(({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        await lockUsernameNamespace(tx);
        await activeManagementActor(tx, ctx.session.user.id);
        await lockProgramRooms(tx);
        // Keep catalog membership stable for the complete allocation transaction,
        // using the same catalog-before-schedule order as room deletion.
        await lockPlannedRoomSchedule(tx);
        const last = await tx.room.aggregate({ _max: { programOrder: true } });
        try {
          return await tx.room.create({
            data: {
              ...input,
              programOrder: (last._max.programOrder ?? -1) + 1,
            },
          });
        } catch (error) {
          if (prismaErrorCode(error) === "P2002") {
            throw new TRPCError({
              code: "CONFLICT",
              message: "A room with that name already exists.",
            });
          }
          throw error;
        }
      }),
    ),

  reorderRooms: adminProcedure
    .input(roomOrderInput)
    .mutation(({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        await lockUsernameNamespace(tx);
        await activeManagementActor(tx, ctx.session.user.id);
        return reorderProgramRooms(tx, input);
      }),
    ),

  updateRoom: adminProcedure
    .input(
      z.object({
        id: cuid,
        name: z.string().trim().min(1).max(120),
        expectedName: z.string().optional(),
      }),
    )
    .mutation(({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        await lockUsernameNamespace(tx);
        await activeManagementActor(tx, ctx.session.user.id);
        await lockProgramRooms(tx);
        const existing = await tx.room.findUnique({
          where: { id: input.id },
          select: { name: true },
        });
        if (!existing) {
          if (input.expectedName !== undefined) staleConflict();
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Room not found.",
          });
        }
        if (
          input.expectedName !== undefined &&
          existing.name !== input.expectedName
        ) {
          staleConflict();
        }
        try {
          return await tx.room.update({
            where: { id: input.id },
            data: { name: input.name },
          });
        } catch (error) {
          if (prismaErrorCode(error) === "P2002") {
            throw new TRPCError({
              code: "CONFLICT",
              message: "A room with that name already exists.",
            });
          }
          if (prismaErrorCode(error) === "P2025") {
            throw new TRPCError({
              code: "NOT_FOUND",
              message: "Room not found.",
            });
          }
          throw error;
        }
      }),
    ),

  deleteRoom: adminProcedure
    .input(z.object({ id: cuid }))
    .mutation(({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        await lockUsernameNamespace(tx);
        await activeManagementActor(tx, ctx.session.user.id);
        // Serialize catalog membership with room reorder drafts before reservation checks.
        await lockProgramRooms(tx);
        // Do not race an allocator, dated-session planner, or retained attendance/patrol evidence.
        await lockSessionPlanning(tx);
        // Attendance and patrol writers acquire this row's FK key-share lock without the
        // planned-room advisory lock. Wait for them before counting references;
        // otherwise ON DELETE SET NULL could erase a concurrently committed room
        // or a patrol observation FK constraint could fail with P2003.
        const lockedRooms = await tx.$queryRaw<{ id: string }[]>`
          SELECT id FROM "Room" WHERE id = ${input.id} FOR UPDATE
        `;
        if (lockedRooms.length === 0) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Room not found.",
          });
        }
        const [
          used,
          actual,
          patrolObservations,
          plannedCohorts,
          planningOffers,
          planningSuggestions,
        ] = await Promise.all([
          tx.pairing.count({ where: { roomId: input.id } }),
          tx.session.count({ where: { actualRoomId: input.id } }),
          tx.patrolObservation.count({ where: { roomId: input.id } }),
          tx.sessionPlanCohort.count({ where: { roomId: input.id } }),
          tx.sessionPlanningOffer.count({ where: { roomId: input.id } }),
          tx.sessionPlanningSuggestion.count({ where: { roomId: input.id } }),
        ]);
        if (
          used > 0 ||
          actual > 0 ||
          patrolObservations > 0 ||
          plannedCohorts > 0 ||
          planningOffers > 0 ||
          planningSuggestions > 0
        ) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message:
              "Room is in use by a pairing, dated session plan, patrol observation, or retained attendance record.",
          });
        }
        try {
          return await tx.room.delete({ where: { id: input.id } });
        } catch (error) {
          if (prismaErrorCode(error) === "P2025") {
            throw new TRPCError({
              code: "NOT_FOUND",
              message: "Room not found.",
            });
          }
          throw error;
        }
      }),
    ),

  // --------------------------------------------------------------------------
  // Room availability (catalog time-slot allowlist + recurring weekly blackouts)
  // --------------------------------------------------------------------------
  updateRoomAvailability: adminProcedure
    .input(updateRoomAvailabilitySchema)
    .mutation(({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        await lockUsernameNamespace(tx);
        await activeManagementActor(tx, ctx.session.user.id);
        const { allowedSlotIds } = await assertRoomAvailabilityChangeAllowed(
          tx,
          input,
        );
        const existing = await tx.roomAllowedSlot.findMany({
          where: { roomId: input.roomId },
          select: { slotId: true },
        });
        const existingSet = new Set(existing.map((row) => row.slotId));
        const desiredSet = new Set(allowedSlotIds);
        const toAdd = allowedSlotIds.filter(
          (slotId) => !existingSet.has(slotId),
        );
        const toRemove = existing
          .map((row) => row.slotId)
          .filter((slotId) => !desiredSet.has(slotId));
        // Insert new allowed slots before enabling restriction or deleting old slots
        // so DB triggers never observe an intermediate disallowed state.
        if (toAdd.length) {
          await tx.roomAllowedSlot.createMany({
            data: toAdd.map((slotId) => ({ roomId: input.roomId, slotId })),
            skipDuplicates: true,
          });
        }
        await tx.room.update({
          where: { id: input.roomId },
          data: { restrictToAllowedSlots: input.restrictToAllowedSlots },
        });
        if (toRemove.length) {
          await tx.roomAllowedSlot.deleteMany({
            where: { roomId: input.roomId, slotId: { in: toRemove } },
          });
        }
        return tx.room.findUniqueOrThrow({
          where: { id: input.roomId },
          include: {
            allowedSlots: {
              select: { slotId: true },
              orderBy: { slotId: "asc" },
            },
            unavailabilities: {
              orderBy: [{ dayOfWeek: "asc" }, { startMin: "asc" }],
            },
          },
        });
      }),
    ),

  createRoomUnavailability: adminProcedure
    .input(createRoomBlockSchema)
    .mutation(({ ctx, input }) => {
      return inTransaction(ctx.db, async (tx) => {
        await lockUsernameNamespace(tx);
        await activeManagementActor(tx, ctx.session.user.id);
        await assertRoomBlackoutAvailable(tx, input);
        return tx.roomUnavailability.create({
          data: {
            roomId: input.roomId,
            dayOfWeek: input.dayOfWeek,
            startMin: input.startMin,
            endMin: input.endMin,
            reason: blankToNull(input.reason),
          },
        });
      });
    }),

  updateRoomUnavailability: adminProcedure
    .input(updateRoomBlockSchema)
    .mutation(({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        await lockUsernameNamespace(tx);
        await activeManagementActor(tx, ctx.session.user.id);
        if (input.expectedBlock) {
          await lockPlannedRoomSchedule(tx);
          const current = await tx.roomUnavailability.findUnique({
            where: { id: input.id },
            select: {
              dayOfWeek: true,
              startMin: true,
              endMin: true,
              reason: true,
            },
          });
          if (!current) {
            staleConflict();
          }
          if (
            current.dayOfWeek !== input.expectedBlock.dayOfWeek ||
            current.startMin !== input.expectedBlock.startMin ||
            current.endMin !== input.expectedBlock.endMin ||
            (current.reason ?? null) !== (input.expectedBlock.reason ?? null)
          ) {
            staleConflict();
          }
        }
        // Resolve the room from the persisted block; an edit cannot move it to an
        // unrelated room. Approval replay reuses this transaction and validation.
        const block = await roomBlockForWrite(tx, input.id);
        await assertRoomBlackoutAvailable(tx, {
          ...input,
          roomId: block.roomId,
          excludeBlockId: block.id,
        });
        return tx.roomUnavailability.update({
          where: { id: block.id },
          data: {
            dayOfWeek: input.dayOfWeek,
            startMin: input.startMin,
            endMin: input.endMin,
            reason: blankToNull(input.reason),
          },
        });
      }),
    ),

  deleteRoomUnavailability: adminProcedure
    .input(removeRoomBlockSchema)
    .mutation(({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        await lockUsernameNamespace(tx);
        await activeManagementActor(tx, ctx.session.user.id);
        await roomBlockForWrite(tx, input.id);
        return tx.roomUnavailability.delete({ where: { id: input.id } });
      }),
    ),

  batchCreateRoomUnavailabilities: adminProcedure
    .input(batchCreateRoomBlocksSchema)
    .mutation(({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        await lockUsernameNamespace(tx);
        await activeManagementActor(tx, ctx.session.user.id);
        const reason = blankToNull(input.reason);
        const rows: {
          roomId: string;
          dayOfWeek: number;
          startMin: number;
          endMin: number;
          reason: string | null;
        }[] = [];
        for (const roomId of input.roomIds) {
          for (const dayOfWeek of input.daysOfWeek) {
            await assertRoomBlackoutAvailable(tx, {
              roomId,
              dayOfWeek,
              startMin: input.startMin,
              endMin: input.endMin,
            });
            rows.push({
              roomId,
              dayOfWeek,
              startMin: input.startMin,
              endMin: input.endMin,
              reason,
            });
          }
        }
        await tx.roomUnavailability.createMany({ data: rows });
        return { createdCount: rows.length };
      }),
    ),

  batchUpdateRoomUnavailabilities: adminProcedure
    .input(batchUpdateRoomBlocksSchema)
    .mutation(({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        await lockUsernameNamespace(tx);
        await activeManagementActor(tx, ctx.session.user.id);
        for (const id of input.ids) {
          await roomBlockForWrite(tx, id);
        }
        const reason = blankToNull(input.reason);
        const rows: {
          roomId: string;
          dayOfWeek: number;
          startMin: number;
          endMin: number;
          reason: string | null;
        }[] = [];
        for (const roomId of input.roomIds) {
          for (const dayOfWeek of input.daysOfWeek) {
            await assertRoomBlackoutAvailable(tx, {
              roomId,
              dayOfWeek,
              startMin: input.startMin,
              endMin: input.endMin,
              excludeBlockIds: input.ids,
            });
            rows.push({
              roomId,
              dayOfWeek,
              startMin: input.startMin,
              endMin: input.endMin,
              reason,
            });
          }
        }
        await tx.roomUnavailability.deleteMany({
          where: { id: { in: input.ids } },
        });
        await tx.roomUnavailability.createMany({ data: rows });
        return { updatedCount: rows.length };
      }),
    ),

  batchDeleteRoomUnavailabilities: adminProcedure
    .input(batchRemoveRoomBlocksSchema)
    .mutation(({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        await lockUsernameNamespace(tx);
        await activeManagementActor(tx, ctx.session.user.id);
        for (const id of input.ids) {
          await roomBlockForWrite(tx, id);
        }
        const deleted = await tx.roomUnavailability.deleteMany({
          where: { id: { in: input.ids } },
        });
        return { deletedCount: deleted.count };
      }),
    ),
};
