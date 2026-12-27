import {
  attendanceCorrectionInput,
  correctAttendance,
} from "~/server/corrections/attendance";
import { notificationInAppEvent } from "~/lib/notification-details";
import {
  notificationList,
  notificationInstant,
} from "~/lib/notification-facts";
import { managementNotificationRecipients } from "~/server/notifications/create";
import { getProgramTimeZone } from "~/server/program/time-zone";
import { programDateKey } from "~/lib/program-time";
import { notifyUsers } from "~/server/notifications/create";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import {
  adminProcedure,
  createTRPCRouter,
  viewerProcedure,
} from "~/server/api/trpc";
import { inTransaction, lockEntity } from "~/server/transactions";
import {
  patrolOverlapsSessionWindow,
  reconsiderSessionFlag,
} from "~/server/crew/flags";
import { lockAttendanceSchedule } from "~/server/attendance-schedule";
import { lockUsernameNamespace } from "~/server/auth/username-namespace";
import { accountRetirementChain } from "~/server/account-history";
import { assertObservedTimes } from "~/server/crew/observation-time";
import {
  lockPatrolCreditOwner,
  reservePatrolEvidence,
} from "~/server/crew/patrol-credit";
import { safeAuditSnapshot } from "~/server/audit/evidence";
import { roomReference } from "~/lib/room-reference";
import { requireExistingRooms } from "~/server/room-references";

const reason = z.string().trim().min(1, "Explain the correction.").max(1000);

export const correctionsRouter = createTRPCRouter({
  attendance: viewerProcedure
    .input(z.object({ id: z.string() }))
    .query(({ ctx, input }) =>
      inTransaction(
        ctx.db,
        async (tx) => {
          const row = await tx.session.findUnique({
            where: { id: input.id },
          });
          if (!row) {
            throw new TRPCError({
              code: "NOT_FOUND",
              message: "Session not found.",
            });
          }
          const primaryId = row.mergeGroupId ?? row.id;
          return tx.session.findMany({
            where: { OR: [{ id: primaryId }, { mergeGroupId: primaryId }] },
            include: {
              tutees: { include: { tutee: { select: { englishName: true } } } },
              pairing: {
                select: { subject: true, startMin: true, endMin: true },
              },
              timeSlot: { select: { startMin: true, endMin: true } },
              planningCohort: { select: { startMin: true, endMin: true } },
            },
            orderBy: { id: "asc" },
          });
        },
        { isolationLevel: "RepeatableRead" },
      ),
    ),

  correctAttendance: adminProcedure
    .input(attendanceCorrectionInput)
    .mutation(({ ctx, input }) =>
      correctAttendance(ctx.db, input, ctx.session.user),
    ),

  patrols: viewerProcedure
    .input(z.object({ cursor: z.string().optional() }).optional())
    .query(({ ctx, input }) =>
      ctx.db.patrol.findMany({
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: 50,
        ...(input?.cursor ? { cursor: { id: input.cursor }, skip: 1 } : {}),
        include: {
          crewUser: { select: { name: true } },
          observations: {
            include: { room: { select: { name: true } } },
            orderBy: { observedAt: "asc" },
          },
        },
      }),
    ),

  // Reload a captured correction target independently of the moving 50-row list.
  // This editing baseline is management-only and excludes submission/credit metadata.
  patrolById: adminProcedure
    .input(z.object({ id: z.string().min(1) }))
    .query(async ({ ctx, input }) => {
      if (ctx.portalAccess.managementReadOnly)
        throw new TRPCError({ code: "FORBIDDEN" });
      const row = await ctx.db.patrol.findUnique({
        where: { id: input.id },
        select: {
          id: true,
          updatedAt: true,
          createdAt: true,
          note: true,
          hours: true,
          crewUser: { select: { name: true } },
          observations: {
            select: {
              id: true,
              roomId: true,
              headcount: true,
              observedAt: true,
              room: { select: { name: true } },
            },
            orderBy: [{ observedAt: "asc" }, { id: "asc" }],
          },
        },
      });
      if (!row) throw new TRPCError({ code: "NOT_FOUND" });
      return row;
    }),

  correctPatrol: adminProcedure
    .input(
      z.object({
        id: z.string(),
        expectedUpdatedAt: z.coerce.date(),
        reason,
        note: z.string().max(500).nullable(),
        observations: z
          .array(
            z.object({
              id: z.string(),
              headcount: z.enum(["ZERO", "ONE", "TWO", "THREE", "FOUR_PLUS"]),
              observedAt: z.coerce.date(),
              roomId: roomReference,
            }),
          )
          .min(1)
          .max(200),
      }),
    )
    .mutation(async ({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        const readAuthor = () =>
          typeof tx.patrol.findUnique === "function"
            ? tx.patrol.findUnique({
                where: { id: input.id },
                select: { crewUserId: true },
              })
            : tx.patrol.findUniqueOrThrow({
                where: { id: input.id },
                select: { crewUserId: true },
              });
        const initialAuthor = await readAuthor();
        const initialChain =
          initialAuthor && typeof tx.user?.findUnique === "function"
            ? await accountRetirementChain(tx, initialAuthor.crewUserId)
            : null;
        await lockAttendanceSchedule(tx);
        await lockEntity(tx, "program:period");
        await lockUsernameNamespace(tx);
        const author = await readAuthor();
        if (author) {
          await lockPatrolCreditOwner(tx, author.crewUserId, true);
          if (initialChain && typeof tx.user?.findUnique === "function") {
            const currentChain = await accountRetirementChain(
              tx,
              author.crewUserId,
            );
            if (JSON.stringify(currentChain) !== JSON.stringify(initialChain)) {
              throw new TRPCError({
                code: "CONFLICT",
                message: "Account changed. Reload before submitting.",
              });
            }
          }
        }
        await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${ctx.session.user.id} FOR SHARE`;
        const liveActor = await tx.user.findUnique({
          where: { id: ctx.session.user.id },
          select: {
            name: true,
            username: true,
            role: true,
            suspendedAt: true,
            mergedIntoId: true,
            recoveryVoidedAt: true,
          },
        });
        if (
          !liveActor ||
          !["ADMIN", "HEAD"].includes(liveActor.role) ||
          liveActor.suspendedAt ||
          liveActor.mergedIntoId ||
          liveActor.recoveryVoidedAt
        ) {
          throw new TRPCError({
            code: "FORBIDDEN",
            message: "Administrator access required.",
          });
        }
        if (!author) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Patrol not found.",
          });
        }
        await lockEntity(tx, `patrol:${input.id}`);
        assertObservedTimes(input.observations);
        const before = await tx.patrol.findUniqueOrThrow({
          where: { id: input.id },
          include: {
            observations: { include: { room: { select: { name: true } } } },
          },
        });
        if (before.updatedAt.getTime() !== input.expectedUpdatedAt.getTime())
          throw new TRPCError({
            code: "CONFLICT",
            message: "Patrol changed. Reload before correcting it.",
          });
        if (
          input.observations.length !== before.observations.length ||
          new Set(input.observations.map((o) => o.id)).size !==
            before.observations.length ||
          input.observations.some(
            (o) => !before.observations.some((b) => b.id === o.id),
          )
        )
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "Include each observation exactly once.",
          });
        if (
          new Set(input.observations.map((o) => o.roomId)).size !==
          input.observations.length
        )
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "Record each room once per patrol.",
          });
        await requireExistingRooms(
          tx,
          input.observations.map((o) => o.roomId),
        );
        await tx.patrol.update({
          where: { id: input.id },
          data: { note: input.note, updatedAt: new Date() },
        });
        for (const { id, ...data } of input.observations)
          await tx.patrolObservation.update({ where: { id }, data });
        if (before.hours > 0)
          await reservePatrolEvidence(tx, before, input.observations, true);
        // Query both old and new evidence windows so moved observations clear old discrepancies.
        // Scope strictly to non-online sessions on the matching UTC calendar day whose time
        // window (plus MATCH_GRACE_MIN) overlaps an old or new patrol observation.
        const evidence = [...before.observations, ...input.observations];
        const timeZone = await getProgramTimeZone(tx);
        const roomDayWindows = new Map<
          string,
          { roomId: string; dayStart: Date; nextDayStart: Date }
        >();
        for (const o of evidence) {
          const dateKey = programDateKey(o.observedAt, timeZone);
          const key = `${o.roomId}:${dateKey}`;
          if (!roomDayWindows.has(key)) {
            const dayStart = new Date(`${dateKey}T00:00:00Z`);
            roomDayWindows.set(key, {
              roomId: o.roomId,
              dayStart,
              nextDayStart: new Date(dayStart.getTime() + 24 * 60 * 60 * 1000),
            });
          }
        }
        const candidateSessions = roomDayWindows.size
          ? await tx.session.findMany({
              where: {
                online: false,
                OR: [...roomDayWindows.values()].map(
                  ({ roomId, dayStart, nextDayStart }) => ({
                    actualRoomId: roomId,
                    date: { gte: dayStart, lt: nextDayStart },
                  }),
                ),
              },
              include: { flags: true },
              orderBy: { id: "asc" },
            })
          : [];
        const sessions = candidateSessions.filter((s) =>
          evidence.some((o) => patrolOverlapsSessionWindow(s, o, timeZone)),
        );
        const changedEvidence = input.observations.some((o) => {
          const old = before.observations.find((b) => b.id === o.id)!;
          return (
            old.headcount !== o.headcount ||
            old.roomId !== o.roomId ||
            old.observedAt.getTime() !== o.observedAt.getTime()
          );
        });
        if (changedEvidence) {
          const orderedPrimaryIds = [
            ...new Set(sessions.map((s) => s.mergeGroupId ?? s.id)),
          ].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
          for (const sessionId of orderedPrimaryIds) {
            await reconsiderSessionFlag(tx, sessionId, { source: "patrol" });
          }
        }
        const actorName =
          liveActor.name !== undefined || liveActor.username !== undefined
            ? (liveActor.name ?? liveActor.username ?? null)
            : (ctx.session.user.name ?? null);
        await tx.auditLog.create({
          data: {
            userId: ctx.session.user.id,
            userName: actorName,
            operation: "corrections.correctPatrol",
            entity: "Patrol",
            entityId: input.id,
            action: `Corrected patrol: ${input.reason}`,
            details: {
              before: {
                ...safeAuditSnapshot(before, "Patrol"),
                observations: before.observations.map((o) =>
                  safeAuditSnapshot(o, "PatrolObservation"),
                ),
              },
              flagIds: changedEvidence
                ? [
                    ...new Set(
                      sessions.flatMap((s) =>
                        s.flags
                          .filter(
                            (f) =>
                              ((f.expected ?? 0) >= 0 &&
                                (f.observed ?? 0) >= 0) ||
                              f.state === "DISMISSED",
                          )
                          .map((f) => f.id),
                      ),
                    ),
                  ]
                : [],
              after: {
                ...safeAuditSnapshot(input, "Patrol"),
                observations: input.observations.map((o) =>
                  safeAuditSnapshot(o, "PatrolObservation"),
                ),
              },
              reason: input.reason,
            },
          },
        });
        const heads = await managementNotificationRecipients(
          tx,
          "record_corrected",
        );
        const correctedRooms = await tx.room.findMany({
          where: { id: { in: input.observations.map((row) => row.roomId) } },
          select: { id: true, name: true },
        });
        const counts: Record<string, string> = {
          ZERO: "0",
          ONE: "1",
          TWO: "2",
          THREE: "3",
          FOUR_PLUS: "4+",
        };
        const observationChanges = (locale: "en" | "zh") =>
          notificationList(
            input.observations.flatMap((row) => {
              const old = before.observations.find(
                (previous) => previous.id === row.id,
              )!;
              const changes = [
                ...(old.roomId !== row.roomId
                  ? [
                      `${old.room.name} → ${correctedRooms.find((room) => room.id === row.roomId)?.name ?? "—"}`,
                    ]
                  : []),
                ...(old.headcount !== row.headcount
                  ? [`${counts[old.headcount]} → ${counts[row.headcount]}`]
                  : []),
                ...(old.observedAt.getTime() !== row.observedAt.getTime()
                  ? [
                      `${notificationInstant(old.observedAt, timeZone, locale)} → ${notificationInstant(row.observedAt, timeZone, locale)}`,
                    ]
                  : []),
              ];
              return changes.length
                ? [`${old.room.name}: ${changes.join("; ")}`]
                : [];
            }),
          );
        await notifyUsers(
          heads.map((h) => h.id),
          {
            ...notificationInAppEvent("record_corrected", undefined, {
              en: `Management corrected the patrol recorded on ${programDateKey(before.createdAt, timeZone)} (${timeZone}). Room / headcount / observation-time changes: ${observationChanges("en") || "No observation changes; patrol note corrected"}.`,
              zh: `管理人员已更正 ${programDateKey(before.createdAt, timeZone)}（${timeZone}）的巡查记录。教室／人数／观察时间变更：${observationChanges("zh") || "观察记录未变更，巡查备注已更正"}。`,
            }),
            title: "Management corrected a record",
            body: `${actorName ?? "Management"}: ${input.reason}`,
            link: "/admin/audit",
          },
          tx,
        );
        return { ok: true };
      }),
    ),
});
