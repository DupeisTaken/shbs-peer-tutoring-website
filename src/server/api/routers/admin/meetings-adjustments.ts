import { TRPCError } from "@trpc/server";
import { z } from "zod";
import {
  activeManagementActor,
  ADJUSTMENT_TYPE,
  cuid,
  MEETING_STATUS,
  monthInput,
  optionalReason,
} from "~/server/admin/management-helpers";
import { adminProcedure, viewerProcedure } from "~/server/api/trpc";
import { recordAudit } from "~/server/audit/log";
import { lockUsernameNamespace } from "~/server/auth/username";
import { assertMutableProgramRecords } from "~/server/imported-records";
import { lockAdjustmentDeletion } from "~/server/interview-adjustment-source";
import { reconcileMeetingHours } from "~/server/meeting-hours";
import {
  adminMeetingPeriods,
  meetingPeriodInput,
  meetingScope,
  resolveMeetingTermId,
} from "~/server/meeting-periods";
import { getActivePeriod } from "~/server/period";
import { assertFeatureEnabled } from "~/server/program/features";
import { getProgramTimeZone } from "~/server/program/time-zone";
import { isLivePrismaClient } from "~/server/db-scope";
import { inTransaction, lockEntity } from "~/server/transactions";

export const adminMeetingsAdjustmentsProcedures = {
  // --------------------------------------------------------------------------
  // Tutor meetings + attendance (P / EA / UA / X)
  // --------------------------------------------------------------------------
  meetingPeriods: viewerProcedure.query(({ ctx }) =>
    adminMeetingPeriods(ctx.db),
  ),

  // The optional scope preserves existing all-record readers; the workspace
  // always supplies a recorded period and loads older groups on demand.
  meetings: viewerProcedure
    .input(meetingPeriodInput.optional())
    .query(async ({ ctx, input }) =>
      ctx.db.tutorMeeting.findMany({
        where: input
          ? await meetingScope(
              ctx.db,
              input.period,
              new Date(),
              input.outsideCurrent,
            )
          : undefined,
        orderBy: { date: "desc" },
        select: {
          id: true,
          title: true,
          date: true,
          termId: true,
          attendances: {
            select: {
              tutorId: true,
              status: true,
              excusedAt: true,
              reason: true,
              tutor: { select: { englishName: true } },
            },
          },
        },
      }),
    ),

  createMeeting: adminProcedure
    .input(
      z.object({
        title: z.string().min(1),
        date: z.coerce.date(),
        termId: cuid.optional(),
      }),
    )
    .mutation(({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        await lockEntity(tx, "program:period");
        await lockUsernameNamespace(tx);
        await activeManagementActor(tx, ctx.session.user.id);
        await assertFeatureEnabled(tx, "MEETINGS");
        let resolvedTermId: string | null;
        if (input.termId !== undefined) {
          const term = await tx.term.findUnique({
            where: { id: input.termId },
            select: { id: true },
          });
          if (!term) {
            throw new TRPCError({
              code: "NOT_FOUND",
              message: "Term not found.",
            });
          }
          resolvedTermId = term.id;
        } else {
          resolvedTermId = await resolveMeetingTermId(
            tx,
            input.date,
            await getProgramTimeZone(tx),
          );
        }
        return tx.tutorMeeting.create({
          data: {
            title: input.title,
            date: input.date,
            termId: resolvedTermId,
          },
          include: {
            term: {
              select: {
                id: true,
                schoolYear: true,
                quarter: true,
                name: true,
              },
            },
          },
        });
      }),
    ),

  deleteMeeting: adminProcedure
    .input(z.object({ id: cuid, reason: optionalReason }))
    .mutation(({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        await lockEntity(tx, "program:period");
        await lockUsernameNamespace(tx);
        await activeManagementActor(tx, ctx.session.user.id);
        await assertFeatureEnabled(tx, "MEETINGS");
        await lockEntity(tx, `meeting-record:${input.id}`);
        const meeting = await tx.tutorMeeting.findUnique({
          where: { id: input.id },
          select: { id: true },
        });
        if (!meeting) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Meeting not found.",
          });
        }
        const participants = await tx.meetingAttendance.findMany({
          where: { meetingId: input.id },
          select: { id: true, tutorId: true },
        });
        await assertMutableProgramRecords(tx, [
          { entity: "TutorMeeting", recordId: input.id },
          ...participants.map((row) => ({
            entity: "MeetingAttendance",
            recordId: row.id,
          })),
        ]);
        const tutorIds = [
          ...new Set(participants.map((p) => p.tutorId)),
        ].sort();
        for (const id of tutorIds) await lockEntity(tx, `meeting-hours:${id}`);
        await tx.$queryRaw`SELECT id FROM "TutorMeeting" WHERE id=${input.id} FOR SHARE`;
        const removed = await tx.tutorMeeting.delete({
          where: { id: input.id },
        });
        for (const id of tutorIds) await reconcileMeetingHours(tx, id);
        await recordAudit(
          {
            userId: ctx.session.user.id,
            userName: ctx.session.user.name,
            role: ctx.session.role,
            operation: "admin.deleteMeeting",
            action: `Deleted meeting "${removed.title}"`,
            entity: "TutorMeeting",
            entityId: removed.id,
            before: removed,
            after: null,
            reason: input.reason,
          },
          tx,
        );
        return removed;
      }),
    ),

  recordMeetingAttendance: adminProcedure
    .input(
      z.object({
        meetingId: cuid,
        entries: z
          .array(z.object({ tutorId: cuid, status: z.enum(MEETING_STATUS) }))
          .max(500),
        reason: optionalReason,
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await inTransaction(ctx.db, async (tx) => {
        await lockEntity(tx, "program:period");
        await lockUsernameNamespace(tx);
        await activeManagementActor(tx, ctx.session.user.id);
        await assertFeatureEnabled(tx, "MEETINGS");
        await lockEntity(tx, `meeting-record:${input.meetingId}`);
        const tutorIds = [
          ...new Set(input.entries.map((e) => e.tutorId)),
        ].sort();
        for (const id of tutorIds) await lockEntity(tx, `meeting-hours:${id}`);
        await tx.$queryRaw`SELECT id FROM "TutorMeeting" WHERE id=${input.meetingId} FOR SHARE`;
        const meeting = await tx.tutorMeeting.findUnique({
          where: { id: input.meetingId },
          select: { id: true },
        });
        if (!meeting)
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Meeting not found.",
          });
        if (tutorIds.length > 0) {
          const existingTutors = await tx.tutor.count({
            where: { id: { in: tutorIds } },
          });
          if (existingTutors !== tutorIds.length) {
            throw new TRPCError({
              code: "NOT_FOUND",
              message: "One or more tutors were not found.",
            });
          }
        }
        const recorded = await tx.meetingAttendance.findMany({
          where: {
            meetingId: input.meetingId,
            tutorId: { in: tutorIds },
          },
          select: { id: true, tutorId: true, excusedAt: true },
        });
        await assertMutableProgramRecords(tx, [
          { entity: "TutorMeeting", recordId: input.meetingId },
          ...recorded.map((row) => ({
            entity: "MeetingAttendance",
            recordId: row.id,
          })),
        ]);
        // Collapse duplicate tutorId entries (last-write-wins, matching prior
        // sequential loop semantics) in sorted tutorId order before upserting so
        // batched ON CONFLICT DO UPDATE never touches the same key twice.
        const finalEntryByTutor = new Map<
          string,
          (typeof input.entries)[number]["status"]
        >();
        for (const e of input.entries) {
          finalEntryByTutor.set(e.tutorId, e.status);
        }
        const dedupEntries = [...finalEntryByTutor.entries()].sort(([a], [b]) =>
          a < b ? -1 : a > b ? 1 : 0,
        );
        if (dedupEntries.length > 0) {
          const recordedByTutor = new Map(
            recorded.map((row) => [row.tutorId, row]),
          );
          if (isLivePrismaClient(tx)) {
            // Use Prisma delegates (never raw $executeRaw) so `auditCaptureScope`
            // records per-row before/after snapshots and `wrapDelegateWithNotify`
            // emits `shbs_schedule` PG NOTIFY while still staying O(1) SQL queries.
            const toCreate: Array<{
              meetingId: string;
              tutorId: string;
              status: (typeof dedupEntries)[number][1];
              excusedAt: null;
            }> = [];
            const updateBuckets = new Map<
              string,
              {
                status: (typeof dedupEntries)[number][1];
                clearReason: boolean;
                tutorIds: string[];
              }
            >();
            for (const [tutorId, status] of dedupEntries) {
              const previous = recordedByTutor.get(tutorId);
              if (!previous) {
                toCreate.push({
                  meetingId: input.meetingId,
                  tutorId,
                  status,
                  excusedAt: null,
                });
                continue;
              }
              const clearReason = Boolean(previous.excusedAt);
              const bucketKey = `${status}:${clearReason ? "1" : "0"}`;
              const bucket = updateBuckets.get(bucketKey);
              if (bucket) {
                bucket.tutorIds.push(tutorId);
              } else {
                updateBuckets.set(bucketKey, {
                  status,
                  clearReason,
                  tutorIds: [tutorId],
                });
              }
            }
            if (toCreate.length > 0) {
              await tx.meetingAttendance.createManyAndReturn({
                data: toCreate,
              });
            }
            // A staff save adopts the row even when its status did not change.
            // Superseded self-service text (`excusedAt != null`) is cleared while
            // staff-entered notes (`excusedAt == null`) stay intact.
            for (const bucket of updateBuckets.values()) {
              await tx.meetingAttendance.updateMany({
                where: {
                  meetingId: input.meetingId,
                  tutorId: { in: bucket.tutorIds },
                },
                data: {
                  status: bucket.status,
                  excusedAt: null,
                  ...(bucket.clearReason ? { reason: null } : {}),
                },
              });
            }
          } else {
            for (const [tutorId, status] of dedupEntries) {
              const previous = recordedByTutor.get(tutorId);
              await tx.meetingAttendance.upsert({
                where: {
                  meetingId_tutorId: {
                    meetingId: input.meetingId,
                    tutorId,
                  },
                },
                // A staff save adopts the row even when its status did not change.
                // Superseded self-service text must not become a staff audit note.
                update: {
                  status,
                  excusedAt: null,
                  ...(previous?.excusedAt ? { reason: null } : {}),
                },
                create: {
                  meetingId: input.meetingId,
                  tutorId,
                  status,
                  excusedAt: null,
                },
              });
            }
          }
        }
        for (const id of tutorIds) await reconcileMeetingHours(tx, id);
        await recordAudit(
          {
            userId: ctx.session.user.id,
            userName: ctx.session.user.name,
            role: ctx.session.role,
            operation: "admin.recordMeetingAttendance",
            action: "Recorded tutor meeting attendance",
            entity: "TutorMeeting",
            entityId: input.meetingId,
            reason: input.reason,
            effects: { entryCount: input.entries.length },
          },
          tx,
        );
      });
      return { ok: true };
    }),

  // --------------------------------------------------------------------------
  // Service-hour adjustments (per tutor, per month). Tutor "punishments" are PUNISHMENT-type
  // adjustments (they deduct hours); tutee discipline lives in the card system instead.
  // --------------------------------------------------------------------------
  adjustments: viewerProcedure
    .input(z.object({ month: monthInput.optional() }).optional())
    .query(async ({ ctx, input }) => {
      const isViewer = ctx.portalAccess.maskManagementData;
      const rows = await ctx.db.serviceHourAdjustment.findMany({
        where: input?.month ? { month: input.month } : {},
        orderBy: { createdAt: "desc" },
        select: {
          id: true,
          tutorId: true,
          month: true,
          type: true,
          amount: true,
          reason: true,
          tutor: { select: { englishName: true } },
        },
      });
      const { inspectInterviewAdjustmentSources } =
        await import("~/server/interview-adjustment-source");
      const sources = await inspectInterviewAdjustmentSources(ctx.db, rows);
      // A shared source classifier owns deletion support. Observer summaries
      // receive only a coarse label, never source IDs, evidence or editor links.
      return rows.map((row) => {
        const source = sources.get(row.id);
        if (!source) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });
        const correctionId = source.correctionApplicationId;
        const linkableCorrection =
          typeof correctionId === "string" &&
          correctionId.trim().length > 0 &&
          correctionId.length <= 200 &&
          [...correctionId].every(
            (character) =>
              character.charCodeAt(0) >= 32 && character.charCodeAt(0) !== 127,
          );
        return {
          ...row,
          reason: isViewer ? null : row.reason,
          source: {
            kind: isViewer
              ? source.kind === "INDEPENDENT"
                ? ("INDEPENDENT" as const)
                : ("INTERVIEW" as const)
              : source.kind,
            canDelete: !isViewer && source.canDelete,
            correctionHref:
              !isViewer && linkableCorrection
                ? `/admin/applications#interview-completion-${encodeURIComponent(correctionId)}`
                : null,
          },
        };
      });
    }),

  createAdjustment: adminProcedure
    .input(
      z.object({
        tutorId: cuid,
        month: monthInput,
        type: z.enum(ADJUSTMENT_TYPE),
        amount: z.number().finite().positive().max(200),
        reason: z.string().trim().max(1000).optional(),
      }),
    )
    .mutation(({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        await lockEntity(tx, "program:period");
        await lockUsernameNamespace(tx);
        await activeManagementActor(tx, ctx.session.user.id);
        await assertFeatureEnabled(tx, "SERVICE_HOURS");
        const tutor = await tx.tutor.findUnique({
          where: { id: input.tutorId },
          select: { id: true },
        });
        if (!tutor) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Tutor not found.",
          });
        }
        // Stamp the active program period so the adjustment counts toward the right semester.
        const period = await getActivePeriod(tx);
        const trimmedReason =
          input.reason && input.reason.length > 0 ? input.reason : undefined;
        const adjustment = await tx.serviceHourAdjustment.create({
          data: {
            ...input,
            reason: trimmedReason,
            schoolYear: period.schoolYear,
            quarter: period.quarter,
          },
        });
        await recordAudit(
          {
            userId: ctx.session.user.id,
            userName: ctx.session.user.name,
            role: ctx.session.role,
            operation: "admin.createAdjustment",
            action: `Created ${input.type.toLowerCase()} service-hour adjustment (${input.amount}h)`,
            entity: "ServiceHourAdjustment",
            entityId: adjustment.id,
            after: adjustment,
            reason: trimmedReason,
          },
          tx,
        );
        return adjustment;
      }),
    ),

  deleteAdjustment: adminProcedure
    .input(z.object({ id: cuid, reason: optionalReason }))
    .mutation(({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        await lockEntity(tx, "program:period");
        const row = await lockAdjustmentDeletion(tx, input.id, async () => {
          // Freeze the applying reviewer after the namespace wait, before any
          // private source read. Approval replay uses that reviewer's context.
          const actor = await activeManagementActor(tx, ctx.session.user.id);
          if (actor.recoveryVoidedAt || actor.role !== ctx.session.role)
            throw new TRPCError({
              code: "FORBIDDEN",
              message:
                "Your current management authority changed. Reload before deleting an adjustment.",
            });
          await assertFeatureEnabled(tx, "SERVICE_HOURS");
        });
        const deleted = await tx.serviceHourAdjustment.delete({
          where: { id: row.id },
        });
        await recordAudit(
          {
            userId: ctx.session.user.id,
            userName: ctx.session.user.name,
            role: ctx.session.role,
            operation: "admin.deleteAdjustment",
            action: `Deleted service-hour adjustment (${deleted.amount}h)`,
            entity: "ServiceHourAdjustment",
            entityId: deleted.id,
            before: deleted,
            after: null,
            reason: input.reason,
          },
          tx,
        );
        return deleted;
      }),
    ),
};
