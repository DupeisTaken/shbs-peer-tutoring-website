import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { lockUsernameNamespace } from "~/server/auth/username-namespace";
import { staleConflict } from "~/server/concurrency";
import { approvalScope } from "~/server/db-scope";
import { lockEntity } from "~/server/transactions";
import { slotAttendance } from "../authority";
import { assertExpectedOrderIds, type TargetCaptureContext } from "./shared";

export async function guardCatalogueRoomsTarget(
  ctx: TargetCaptureContext,
): Promise<void> {
  const { client, operation, input, fields, evidence } = ctx;

  if (operation === "admin.reorderRooms") {
    const { assertProgramRoomOrder, roomOrderInput } =
      await import("~/server/room-order");
    await assertProgramRoomOrder(client, roomOrderInput.parse(input));
    return;
  }

  if (operation === "admin.reorderCatalogue") {
    const { lockCatalogue } = await import("~/server/qualifications");
    await lockCatalogue(client);
    const kind = z.enum(["levels", "groups"]).parse(fields.kind);
    const rows =
      kind === "levels"
        ? await client.subjectLevel.findMany({
            orderBy: [{ rank: "asc" }, { id: "asc" }],
            select: { id: true },
          })
        : await client.courseGroup.findMany({
            orderBy: [{ rank: "asc" }, { id: "asc" }],
            select: { id: true },
          });
    assertExpectedOrderIds(
      rows.map((row) => row.id),
      fields.expectedIds,
      fields.ids,
      "The catalogue changed. Refresh before reordering.",
    );
    return;
  }

  if (
    operation === "admin.updateSubjectLevel" &&
    typeof fields.id === "string"
  ) {
    const { lockCatalogue } = await import("~/server/qualifications");
    await lockCatalogue(client);
    const current = await client.subjectLevel.findUnique({
      where: { id: fields.id },
      select: {
        name: true,
        prefix: true,
        rank: true,
        apScored: true,
        active: true,
      },
    });
    if (fields.expectedLevel && typeof fields.expectedLevel === "object") {
      const expectedLevel = z
        .object({
          name: z.string(),
          prefix: z.string(),
          rank: z.number().int(),
          apScored: z.boolean(),
          active: z.boolean(),
        })
        .parse(fields.expectedLevel);
      if (!current) {
        staleConflict();
      }
      if (
        current.name !== expectedLevel.name ||
        current.prefix !== expectedLevel.prefix ||
        current.rank !== expectedLevel.rank ||
        current.apScored !== expectedLevel.apScored ||
        current.active !== expectedLevel.active
      ) {
        staleConflict();
      }
    } else if (!current && !approvalScope.getStore()) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: "Subject level not found.",
      });
    }
    return;
  }

  if (operation === "admin.updateSubject" && typeof fields.id === "string") {
    const { lockCatalogue } = await import("~/server/qualifications");
    await lockCatalogue(client);
    const current = await client.subject.findUnique({
      where: { id: fields.id },
      select: { name: true, levelId: true, active: true },
    });
    if (fields.expectedSubject && typeof fields.expectedSubject === "object") {
      const expectedSubject = z
        .object({
          name: z.string(),
          levelId: z.string().nullable(),
          active: z.boolean(),
        })
        .parse(fields.expectedSubject);
      if (!current) {
        staleConflict();
      }
      if (
        current.name !== expectedSubject.name ||
        current.levelId !== expectedSubject.levelId ||
        current.active !== expectedSubject.active
      ) {
        staleConflict();
      }
    } else if (!current && !approvalScope.getStore()) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: "Subject not found.",
      });
    }
    return;
  }

  if (
    operation === "admin.deleteSubject" &&
    typeof fields.id === "string" &&
    !approvalScope.getStore()
  ) {
    const { lockCatalogue } = await import("~/server/qualifications");
    await lockCatalogue(client);
    const current = await client.subject.findUnique({
      where: { id: fields.id },
      select: { id: true },
    });
    if (!current) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: "Subject not found.",
      });
    }
    return;
  }

  if (
    operation === "admin.deleteSubjectLevel" &&
    typeof fields.id === "string" &&
    !approvalScope.getStore()
  ) {
    const { lockCatalogue } = await import("~/server/qualifications");
    await lockCatalogue(client);
    const current = await client.subjectLevel.findUnique({
      where: { id: fields.id },
      select: { id: true },
    });
    if (!current) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: "Subject level not found.",
      });
    }
    return;
  }

  if (
    operation === "admin.batchUpdateSubjects" &&
    Array.isArray(fields.ids) &&
    Array.isArray(fields.expectedSubjects)
  ) {
    const { lockCatalogue } = await import("~/server/qualifications");
    await lockCatalogue(client);
    const submittedIds = z.array(z.string().min(1)).parse(fields.ids);
    const expectedSubjects = z
      .array(
        z.object({
          id: z.string().min(1),
          levelId: z.string().nullable(),
          active: z.boolean(),
        }),
      )
      .parse(fields.expectedSubjects);
    const uniqueIds = [...new Set(submittedIds)];
    const expectedById = new Map(expectedSubjects.map((row) => [row.id, row]));
    if (
      expectedById.size !== expectedSubjects.length ||
      expectedById.size !== uniqueIds.length ||
      uniqueIds.some((id) => !expectedById.has(id))
    ) {
      staleConflict();
    }
    const variants = await client.subject.findMany({
      where: { id: { in: uniqueIds } },
      select: { id: true, levelId: true, active: true },
    });
    if (variants.length !== uniqueIds.length) {
      staleConflict();
    }
    for (const variant of variants) {
      const expected = expectedById.get(variant.id);
      if (!expected) {
        staleConflict();
      }
      if (
        variant.levelId !== expected.levelId ||
        variant.active !== expected.active
      ) {
        staleConflict();
      }
    }
    return;
  }

  if (operation === "admin.saveCourseGroup") {
    const { lockCatalogue } = await import("~/server/qualifications");
    const { assertCourseGroupCas, expectedCourseGroupSchema } =
      await import("~/server/course-catalogue");
    const rawOfferings = Array.isArray(fields.offerings)
      ? (fields.offerings as Array<{ subjectId?: unknown }>)
      : [];
    const submittedSubjectIds = rawOfferings.flatMap((offering) =>
      offering &&
      typeof offering === "object" &&
      typeof offering.subjectId === "string" &&
      offering.subjectId.length > 0
        ? [offering.subjectId]
        : [],
    );
    if (typeof fields.id === "string" && fields.id.length > 0) {
      if (fields.expectedGroup !== undefined) {
        await lockCatalogue(client);
        const parsedExpected = expectedCourseGroupSchema.safeParse(
          fields.expectedGroup,
        );
        if (!parsedExpected.success) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message:
              "This course group changed before review. Reload and try again.",
          });
        }
        await assertCourseGroupCas(client, fields.id, parsedExpected.data);
      }
    } else if (submittedSubjectIds.length > 0) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message:
          "Cannot reference an existing subject when creating a new course group.",
      });
    }
    return;
  }

  if (operation === "admin.updateTimeSlot") {
    const id = z.string().parse(fields.id);
    const existing = await client.timeSlot.findUnique({
      where: { id },
      select: {
        label: true,
        dayOfWeek: true,
        startMin: true,
        endMin: true,
        active: true,
      },
    });
    if (!existing) {
      throw new TRPCError({ code: "NOT_FOUND" });
    }
    if (
      fields.expectedSlot &&
      typeof fields.expectedSlot === "object" &&
      !Array.isArray(fields.expectedSlot)
    ) {
      const exp = fields.expectedSlot as {
        label?: unknown;
        dayOfWeek?: unknown;
        startMin?: unknown;
        endMin?: unknown;
        active?: unknown;
      };
      if (
        existing.label !== exp.label ||
        existing.dayOfWeek !== exp.dayOfWeek ||
        existing.startMin !== exp.startMin ||
        existing.endMin !== exp.endMin ||
        existing.active !== exp.active
      ) {
        staleConflict();
      }
    }
    if (evidence.includeAuthorityContext) {
      const { lockAttendanceSchedule } =
        await import("~/server/attendance-schedule");
      await lockAttendanceSchedule(client, true);
    }
    return;
  }

  if (operation === "admin.setPatrolOrder") {
    const { lockProgramRooms } = await import("~/server/room-order");
    await lockProgramRooms(client);
    const rooms = await client.room.findMany({
      orderBy: [{ patrolOrder: "asc" }, { name: "asc" }],
      select: { id: true },
    });
    assertExpectedOrderIds(
      rooms.map((room) => room.id),
      fields.expectedRoomIds,
      fields.roomIds,
      "The room patrol order changed. Reload the current rooms before saving.",
      "Room catalog changed. Reload the current rooms before saving patrol order.",
    );
    return;
  }

  if (operation === "admin.updatePairing" && typeof fields.id === "string") {
    if (!evidence.prelockedScope) {
      await lockEntity(client, "program:period");
      await lockUsernameNamespace(client);
    }
    const { lockCatalogue } = await import("~/server/qualifications");
    await lockCatalogue(client);
    const { lockPlannedRoomSchedule } = await import("~/server/room-bookings");
    await lockPlannedRoomSchedule(client);
    const pairing = await client.pairing.findUnique({
      where: { id: fields.id },
      select: { id: true, roomVersion: true },
    });
    if (typeof fields.expectedRoomVersion === "number") {
      if (pairing?.roomVersion !== fields.expectedRoomVersion) {
        throw new TRPCError({
          code: "CONFLICT",
          message:
            "This pairing changed. Reload it before saving your schedule or room choice.",
        });
      }
    } else if (!pairing && !approvalScope.getStore()) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: "Pairing not found.",
      });
    }
    return;
  }

  // A tutor may update intent while a staff proposal is pending. Lock catalogue
  // before the compound record to match live recordSubjectWillingness lock order.
  if (operation === "subjectAvailability.setWillingness") {
    const { lockCatalogue } = await import("~/server/qualifications");
    await lockCatalogue(client);
    await lockEntity(
      client,
      `subject-willingness:${z.string().parse(fields.tutorId)}:${z.string().parse(fields.subjectId)}`,
    );
    return;
  }

  if (operation === "admin.createRoom" && typeof fields.name === "string") {
    const { lockProgramRooms } = await import("~/server/room-order");
    await lockProgramRooms(client);
    const existing = await client.room.findUnique({
      where: { name: fields.name },
      select: { id: true },
    });
    if (existing) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "A room with this name already exists.",
      });
    }
    return;
  }

  if (operation === "admin.updateRoom" && typeof fields.id === "string") {
    const { lockProgramRooms } = await import("~/server/room-order");
    await lockProgramRooms(client);
    const room = await client.room.findUnique({
      where: { id: fields.id },
      select: { id: true, name: true },
    });
    if (typeof fields.expectedName === "string") {
      if (room?.name !== fields.expectedName) {
        staleConflict();
      }
    }
    if (!room) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: "Room not found.",
      });
    }
    if (typeof fields.name === "string" && fields.name !== room.name) {
      const duplicate = await client.room.findUnique({
        where: { name: fields.name },
        select: { id: true },
      });
      if (duplicate && duplicate.id !== room.id) {
        throw new TRPCError({
          code: "CONFLICT",
          message: "A room with this name already exists.",
        });
      }
    }
    return;
  }

  if (operation === "admin.deleteRoom" && typeof fields.id === "string") {
    const { lockProgramRooms } = await import("~/server/room-order");
    await lockProgramRooms(client);
    const room = await client.room.findUnique({
      where: { id: fields.id },
      select: { id: true },
    });
    if (!room) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: "Room not found.",
      });
    }
    if (
      typeof client.pairing?.count === "function" &&
      typeof client.session?.count === "function" &&
      typeof client.patrolObservation?.count === "function" &&
      typeof client.sessionPlanCohort?.count === "function" &&
      typeof client.sessionPlanningOffer?.count === "function" &&
      typeof client.sessionPlanningSuggestion?.count === "function"
    ) {
      const { lockSessionPlanning } = await import("~/server/session-planning");
      await lockSessionPlanning(client);
      const [
        used,
        actual,
        patrolObservations,
        plannedCohorts,
        planningOffers,
        planningSuggestions,
      ] = await Promise.all([
        client.pairing.count({ where: { roomId: fields.id } }),
        client.session.count({ where: { actualRoomId: fields.id } }),
        client.patrolObservation.count({ where: { roomId: fields.id } }),
        client.sessionPlanCohort.count({ where: { roomId: fields.id } }),
        client.sessionPlanningOffer.count({ where: { roomId: fields.id } }),
        client.sessionPlanningSuggestion.count({
          where: { roomId: fields.id },
        }),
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
    }
    return;
  }

  if (
    operation === "admin.updateRoomUnavailability" &&
    typeof fields.id === "string" &&
    fields.expectedBlock &&
    typeof fields.expectedBlock === "object"
  ) {
    const { lockPlannedRoomSchedule } = await import("~/server/room-bookings");
    await lockPlannedRoomSchedule(client);
    const expectedBlock = z
      .object({
        dayOfWeek: z.number().int().min(1).max(7),
        startMin: z.number().int().min(0).max(1439),
        endMin: z.number().int().min(1).max(1440),
        reason: z.string().nullable(),
      })
      .parse(fields.expectedBlock);
    const block = await client.roomUnavailability.findUnique({
      where: { id: fields.id },
      select: { dayOfWeek: true, startMin: true, endMin: true, reason: true },
    });
    if (!block) {
      staleConflict();
    }
    if (
      block.dayOfWeek !== expectedBlock.dayOfWeek ||
      block.startMin !== expectedBlock.startMin ||
      block.endMin !== expectedBlock.endMin ||
      (block.reason ?? null) !== (expectedBlock.reason ?? null)
    ) {
      staleConflict();
    }
  }
}

export async function expandCatalogueRoomsIds(
  ctx: TargetCaptureContext,
  ids: Map<string, Set<string>>,
  automaticRoomIntent: boolean,
): Promise<void> {
  const { client, operation, fields, evidence } = ctx;

  // A room-only proposal owns the complete explicit group, including sibling
  // membership/roster/version evidence. Approval never silently targets a later unit.
  if (
    ["admin.setPairingRoom", "admin.retryRoomAllocation"].includes(operation)
  ) {
    await lockEntity(client, "program:period");
    const { lockPlannedRoomSchedule } = await import("~/server/room-bookings");
    await lockPlannedRoomSchedule(client);
    const selected = await client.pairing.findUnique({
      where: { id: z.string().parse(fields.id) },
      select: { groupId: true, roomVersion: true },
    });
    if (
      typeof fields.expectedRoomVersion === "number" &&
      selected?.roomVersion !== fields.expectedRoomVersion
    ) {
      throw new TRPCError({
        code: "CONFLICT",
        message:
          "This pairing changed. Reload it before saving your schedule or room choice.",
      });
    }
    if (selected?.groupId) {
      const members = await client.pairing.findMany({
        where: { groupId: selected.groupId },
        select: { id: true },
      });
      const pairingIds = ids.get("Pairing") ?? new Set<string>();
      members.forEach((member) => pairingIds.add(member.id));
      ids.set("Pairing", pairingIds);
    }
  }

  if (operation === "admin.autoAssignUnassignedRooms") {
    if (!evidence.prelockedScope) {
      await lockEntity(client, "program:period");
    }
    const { lockPlannedRoomSchedule } = await import("~/server/room-bookings");
    await lockPlannedRoomSchedule(client);
    const selected = await client.pairing.findMany({
      where: { id: { in: [...(ids.get("Pairing") ?? [])] } },
      select: { id: true, groupId: true, roomVersion: true },
    });
    if (Array.isArray(fields.targets)) {
      const byId = new Map(selected.map((row) => [row.id, row]));
      for (const rawTarget of fields.targets) {
        if (!rawTarget || typeof rawTarget !== "object") continue;
        const target = rawTarget as {
          id?: unknown;
          expectedRoomVersion?: unknown;
        };
        if (typeof target.id !== "string") continue;
        const live = byId.get(target.id);
        if (!live) {
          throw new TRPCError({
            code: "CONFLICT",
            message:
              "Pairings or room assignments changed. Reload before assigning rooms.",
          });
        }
        if (
          typeof target.expectedRoomVersion === "number" &&
          live.roomVersion !== target.expectedRoomVersion
        ) {
          throw new TRPCError({
            code: "CONFLICT",
            message:
              "This pairing changed. Reload it before saving your schedule or room choice.",
          });
        }
      }
    }
    const groupIds = [
      ...new Set(selected.flatMap((row) => (row.groupId ? [row.groupId] : []))),
    ];
    if (groupIds.length) {
      const members = await client.pairing.findMany({
        where: { groupId: { in: groupIds } },
        select: { id: true },
      });
      const pairingIds = ids.get("Pairing") ?? new Set<string>();
      members.forEach((member) => pairingIds.add(member.id));
      ids.set("Pairing", pairingIds);
      // Group primary drives allocation intent; capture it as immutable review
      // evidence even when no member's own room version changes.
      ids.set("PairingGroup", new Set(groupIds));
    }
  }

  if (automaticRoomIntent) ids.delete("Room");

  if (
    operation === "admin.updateTimeSlot" &&
    evidence.includeAuthorityContext &&
    fields.preserveHistory !== true
  ) {
    const sessions = await slotAttendance(client, z.string().parse(fields.id));
    if (sessions.length) {
      ids.set("Session", new Set(sessions.map((session) => session.id)));
      ids.set("Tutor", new Set(sessions.map((session) => session.tutorId)));
    }
  }
}

export async function captureCatalogueRoomsPreAuthorityTargets(
  ctx: TargetCaptureContext,
  targets: Record<string, unknown>,
): Promise<void> {
  const { client, operation } = ctx;
  if (operation === "admin.reorderRooms")
    targets.roomOrder = await client.room.findMany({
      orderBy: [{ programOrder: "asc" }, { name: "asc" }, { id: "asc" }],
      select: { id: true, name: true, programOrder: true },
    });
}

export async function captureCatalogueRoomsTargets(
  ctx: TargetCaptureContext,
  targets: Record<string, unknown>,
): Promise<void> {
  const { client, operation, primary, fields, evidence } = ctx;

  // Approval consequences include the complete ordered catalogue and concrete eligibility.
  if (
    operation === "interviewManagement.qualify" ||
    operation === "admin.saveCourseGroup" ||
    operation === "admin.importCourseGroups" ||
    operation === "admin.importSubjects" ||
    operation === "admin.reorderCatalogue"
  ) {
    targets.catalogue = await client.subject.findMany({
      orderBy: { id: "asc" },
    });
    targets.levels = await client.subjectLevel.findMany({
      orderBy: { id: "asc" },
    });
    targets.groups = await client.courseGroup.findMany({
      orderBy: { id: "asc" },
    });
  }

  // New block edit/removal requests retain a readable room identity. Older
  // immutable requests keep their original evidence shape during replay.
  if (evidence.includeRoomBlockContext && primary === "RoomUnavailability") {
    const block =
      typeof fields.id === "string"
        ? await client.roomUnavailability.findUnique({
            where: { id: fields.id },
            select: { roomId: true },
          })
        : null;
    const roomId =
      block?.roomId ??
      (typeof fields.roomId === "string" ? fields.roomId : null);
    targets.roomBlockContext = roomId
      ? await client.room.findUnique({
          where: { id: roomId },
          select: { id: true, name: true },
        })
      : null;
  }
}

export async function captureWillingnessTarget(
  ctx: TargetCaptureContext,
  targets: Record<string, unknown>,
): Promise<void> {
  const { client, operation, fields } = ctx;
  if (operation === "subjectAvailability.setWillingness") {
    targets.willingness = await client.tutorSubjectWillingness.findUnique({
      where: {
        tutorId_subjectId: {
          tutorId: z.string().parse(fields.tutorId),
          subjectId: z.string().parse(fields.subjectId),
        },
      },
    });
  }
}
