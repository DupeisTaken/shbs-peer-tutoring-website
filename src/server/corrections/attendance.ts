import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { notificationInAppEvent } from "~/lib/notification-details";
import {
  notificationAttendanceStatus,
  notificationList,
} from "~/lib/notification-facts";
import {
  managementNotificationRecipients,
  notifyUsers,
} from "~/server/notifications/core";
import {
  computeSessionHours,
  type SessionTutorStatus,
  type TuteeAttendanceStatus,
} from "~/lib/service-hours";
import {
  isNoActualSession,
  resolvePlannedSessionDurationMin,
} from "~/lib/attendance-submission";
import {
  inTransaction,
  lockEntity,
  type DomainDb,
} from "~/server/transactions";
import { reconsiderSessionFlag } from "~/server/crew/flags";
import { lockAttendanceSchedule } from "~/server/attendance-schedule-lock";
import { lockUsernameNamespace } from "~/server/auth/username-namespace";
import { syncPunishmentRemoval } from "~/server/discipline/removal";
import { executionParticipantId } from "~/server/participant-execution";
import { lockCorrectionAssignments } from "~/server/recovery/adapters/correction-state";
import {
  lockLegacySignupReview,
  lockStudentRequestReview,
} from "~/server/request-review";
import { resolveAndLockTuteeProfiles } from "./card";
import { getFeatures } from "~/server/program/features";
import { withRecoveryDeliverySource } from "~/server/recovery/delivery-effects";
import { auditActorScope } from "~/server/db-scope";
import { safeAuditSnapshot } from "~/server/audit/evidence";

const reason = z.string().trim().min(1, "Explain the correction.").max(1000);
const rating = z.number().int().min(1).max(5).nullable();

export const attendanceCorrectionInput = z
  .object({
    id: z.string(),
    expectedUpdatedAt: z.coerce.date(),
    reason,
    date: z.coerce.date(),
    startMin: z.number().int().min(0).max(1439),
    endMin: z.number().int().min(0).max(1440),
    tutorStatus: z.enum(["PRESENT", "RESCHEDULED", "EXTRA", "TUTOR_ABSENT"]),
    tutorAbsentReason: z.string().trim().max(1000).nullable(),
    comments: z.string().max(5000).nullable(),
    online: z.boolean(),
    actualRoomId: z.string().nullable(),
    ratingPreparedness: rating,
    ratingParticipation: rating,
    ratingUnderstanding: rating,
    ratingBehavior: rating,
    ratingProgress: rating,
    tutees: z
      .array(
        z.object({
          tuteeId: z.string(),
          status: z.enum(["PRESENT", "EXCUSED_ABSENT", "UNEXCUSED_ABSENT"]),
          absenceReason: z.string().trim().max(1000).nullable(),
        }),
      )
      .min(1),
  })
  .superRefine((v, c) => {
    const fail = (message: string) =>
      c.addIssue({ code: z.ZodIssueCode.custom, message });
    const noActualSession = isNoActualSession({
      tutorStatus: v.tutorStatus,
      tuteeStatuses: v.tutees.map((t) => t.status),
    });
    const zeroWindow = v.startMin === 0 && v.endMin === 0;
    if (zeroWindow ? !noActualSession : v.endMin <= v.startMin)
      fail("End time must be after start time.");
    if (v.tutorStatus === "TUTOR_ABSENT" && !v.tutorAbsentReason)
      fail("Give a tutor absence reason.");
    if (
      v.tutorStatus !== "TUTOR_ABSENT" &&
      v.tutees.some((t) => t.status === "EXCUSED_ABSENT" && !t.absenceReason)
    )
      fail("Give each excused absence a reason.");
    if (
      v.tutorStatus !== "TUTOR_ABSENT" &&
      v.tutees.some((t) => t.status === "PRESENT") &&
      [
        v.ratingPreparedness,
        v.ratingParticipation,
        v.ratingUnderstanding,
        v.ratingBehavior,
        v.ratingProgress,
      ].some((x) => x === null)
    )
      fail("Complete all five ratings for a held session.");
  });

export type AttendanceEvidenceSnapshot = {
  date: Date;
  startMin: number;
  endMin: number;
  tutorStatus: SessionTutorStatus;
  online: boolean;
  actualRoomId: string | null;
};

export type AttendanceTuteeStatusSnapshot = {
  tuteeId: string;
  status: TuteeAttendanceStatus;
};

export type AutoCardSnapshot = {
  id: string;
  tuteeId: string;
  source: "TUTOR" | "AUTO";
  reviewStatus: "PENDING" | "VALID" | "INVALID";
};

export type PriorBlockSessionSnapshot = {
  tutorStatus: SessionTutorStatus;
  tutees: readonly AttendanceTuteeStatusSnapshot[];
  cards: readonly AutoCardSnapshot[];
};

export type AutoAbsenceCardPlan = {
  /** IDs of non-INVALID AUTO cards across the block to mark INVALID. */
  invalidateIds: string[];
  /** Whether to issue a new VALID RED AUTO absence card on the primary session. */
  createCard: boolean;
};

/** Determine whether any attendance evidence read by `reconcileFlag` changed so
 * `reconsiderSessionFlag` runs (clearing stale flags/deductions or re-evaluating patrols). */
export function attendanceEvidenceChanged(args: {
  primary: AttendanceEvidenceSnapshot;
  beforeSessions: readonly {
    tutees: readonly AttendanceTuteeStatusSnapshot[];
  }[];
  next: AttendanceEvidenceSnapshot & {
    tutees: readonly AttendanceTuteeStatusSnapshot[];
  };
}): boolean {
  const { primary, beforeSessions, next } = args;
  const nextActualRoomId = next.online ? null : next.actualRoomId;
  return (
    primary.date.getTime() !== next.date.getTime() ||
    primary.startMin !== next.startMin ||
    primary.endMin !== next.endMin ||
    primary.tutorStatus !== next.tutorStatus ||
    primary.online !== next.online ||
    primary.actualRoomId !== nextActualRoomId ||
    next.tutees.some((t) =>
      beforeSessions.some((s) =>
        s.tutees.some(
          (old) => old.tuteeId === t.tuteeId && old.status !== t.status,
        ),
      ),
    )
  );
}

/** Pure reconciliation plan for one tutee's AUTO unexcused-absence cards across a
 * standalone or merged attendance block during `correctAttendance`. */
export function planAutoAbsenceCardReconciliation(args: {
  tuteeId: string;
  nextTutorStatus: SessionTutorStatus;
  nextTuteeStatus: TuteeAttendanceStatus;
  disciplineEnabled: boolean;
  beforeSessions: readonly PriorBlockSessionSnapshot[];
}): AutoAbsenceCardPlan {
  const {
    tuteeId,
    nextTutorStatus,
    nextTuteeStatus,
    disciplineEnabled,
    beforeSessions,
  } = args;

  const oldAutoCards = beforeSessions
    .flatMap((s) => s.cards)
    .filter((c) => c.tuteeId === tuteeId && c.source === "AUTO");

  const absenceApplies =
    nextTutorStatus !== "TUTOR_ABSENT" && nextTuteeStatus === "UNEXCUSED_ABSENT";

  if (!absenceApplies) {
    return {
      invalidateIds: oldAutoCards
        .filter((c) => c.reviewStatus !== "INVALID")
        .map((c) => c.id),
      createCard: false,
    };
  }

  const wasPreviouslyCardableUnexcused = beforeSessions.some(
    (s) =>
      s.tutorStatus !== "TUTOR_ABSENT" &&
      s.tutees.some(
        (row) => row.tuteeId === tuteeId && row.status === "UNEXCUSED_ABSENT",
      ),
  );
  const hasValidAutoCard = oldAutoCards.some(
    (c) => c.reviewStatus === "VALID",
  );

  return {
    invalidateIds: [],
    createCard:
      disciplineEnabled && !wasPreviouslyCardableUnexcused && !hasValidAutoCard,
  };
}

/** Shared correction writer: caller supplies current management authority; this
 * service retains schedule/merge locks, exact roster validation and derived effects.
 * Recovery uses a newly reviewed correction, never stored hour/card balances. */
export async function correctAttendance(
  db: DomainDb,
  raw: z.input<typeof attendanceCorrectionInput>,
  actor: { id: string; name?: string | null },
) {
  const input = attendanceCorrectionInput.parse(raw);
  return inTransaction(db, async (tx) => {
    await lockAttendanceSchedule(tx);
    await lockEntity(tx, "program:period");
    await lockUsernameNamespace(tx);
    const preflightRawTuteeIds = new Set(input.tutees.map((t) => t.tuteeId));
    if (
      typeof tx.session?.findUnique === "function" &&
      typeof tx.session?.findMany === "function"
    ) {
      const preflightRequested = await tx.session.findUnique({
        where: { id: input.id },
        select: { id: true, mergeGroupId: true },
      });
      if (preflightRequested) {
        const preflightPrimaryId =
          preflightRequested.mergeGroupId ?? preflightRequested.id;
        const preflightSessions = await tx.session.findMany({
          where: {
            OR: [
              { id: preflightPrimaryId },
              { mergeGroupId: preflightPrimaryId },
            ],
          },
          select: { tutees: { select: { tuteeId: true } } },
        });
        for (const row of preflightSessions) {
          for (const tt of row.tutees) preflightRawTuteeIds.add(tt.tuteeId);
        }
      }
    }
    const prelocked = await resolveAndLockTuteeProfiles(tx, actor.id, [
      ...preflightRawTuteeIds,
    ]);
    const liveActor = await tx.user.findUnique({
      where: { id: actor.id },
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
    // Acquire course-catalogue -> planned-room-schedule -> session-planning before
    // attendance-correction / attendance-day / tutee:* / session-flag:* so ordinary
    // corrections, outer ATTENDANCE checkpoints, and nested syncPunishmentRemoval share
    // one canonical lock DAG.
    await lockCorrectionAssignments(tx);
    const requested = await tx.session.findUniqueOrThrow({
      where: { id: input.id },
    });
    const primaryId = requested.mergeGroupId ?? requested.id;
    await lockEntity(tx, `attendance-correction:${primaryId}`);
    const before = await tx.session.findMany({
      where: { OR: [{ id: primaryId }, { mergeGroupId: primaryId }] },
      include: {
        tutees: { include: { tutee: { select: { englishName: true } } } },
        cards: true,
        flags: true,
        planningCohort: { select: { startMin: true, endMin: true } },
        timeSlot: { select: { startMin: true, endMin: true } },
        pairing: { select: { startMin: true, endMin: true } },
      },
    });
    const primary = before.find((s) => s.id === primaryId)!;
    // Corrections share the tutor/day locks used by attendance submission. Lock dates in
    // order so two corrections moving between days cannot introduce duplicate credit.
    const dateKeys = [
      ...new Set(
        [primary.date, input.date].map((date) =>
          date.toISOString().slice(0, 10),
        ),
      ),
    ].sort();
    for (const dateKey of dateKeys)
      await lockEntity(tx, `attendance-day:${primary.tutorId}:${dateKey}`);
    if (primary.updatedAt.getTime() !== input.expectedUpdatedAt.getTime())
      throw new TRPCError({
        code: "CONFLICT",
        message: "Attendance changed. Reload before correcting it.",
      });
    const roster = new Set(
      before.flatMap((s) => s.tutees.map((t) => t.tuteeId)),
    );
    if (
      input.tutees.length !== roster.size ||
      new Set(input.tutees.map((t) => t.tuteeId)).size !== roster.size ||
      input.tutees.some((t) => !roster.has(t.tuteeId))
    )
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "Include each recorded tutee exactly once.",
      });
    const {
      id: _id,
      expectedUpdatedAt: _version,
      reason: explanation,
      tutees,
      ...raw
    } = input;
    void _id;
    void _version;
    const plannedDurationMin = resolvePlannedSessionDurationMin({
      planningCohort: primary.planningCohort,
      timeSlot: primary.timeSlot,
      pairing: primary.pairing,
    });
    const computed = computeSessionHours({
      ...input,
      tuteeStatuses: tutees.map((t) => t.status),
      plannedDurationMin,
    });
    const evidenceChanged = attendanceEvidenceChanged({
      primary,
      beforeSessions: before,
      next: {
        date: input.date,
        startMin: input.startMin,
        endMin: input.endMin,
        tutorStatus: input.tutorStatus,
        online: input.online,
        actualRoomId: input.actualRoomId,
        tutees,
      },
    });
    const timeChanged =
      primary.date.getTime() !== input.date.getTime() ||
      primary.startMin !== input.startMin ||
      primary.endMin !== input.endMin;
    // Preserve the ability to correct old overlapping data without moving its window;
    // new overlaps need the existing block corrected rather than another credit.
    // Non-held 00:00–00:00 records never collide with other sessions on the day.
    if (timeChanged && !(input.startMin === 0 && input.endMin === 0)) {
      const dayStart = new Date(
        `${input.date.toISOString().slice(0, 10)}T00:00:00Z`,
      );
      const overlap = await tx.session.findFirst({
        where: {
          tutorId: primary.tutorId,
          id: { notIn: before.map((session) => session.id) },
          date: {
            gte: dayStart,
            lt: new Date(dayStart.getTime() + 24 * 60 * 60 * 1000),
          },
          startMin: { lt: input.endMin },
          endMin: { gt: input.startMin },
        },
        select: { id: true },
      });
      if (overlap)
        throw new TRPCError({
          code: "CONFLICT",
          message:
            "This correction overlaps another saved attendance block for the tutor.",
        });
    }
    const lockTutees = new Set([...roster, ...prelocked.tuteeIds]);
    if (typeof tx.participantConsolidation?.findUnique === "function") {
      for (const tuteeId of roster) {
        if (!prelocked.tuteeIds.includes(tuteeId)) {
          lockTutees.add(await executionParticipantId(tx, "TUTEE", tuteeId));
        }
      }
    }
    for (const tuteeId of [...lockTutees].sort()) {
      if (typeof tx.studentSurvey?.findUnique === "function") {
        const survey = await tx.studentSurvey.findUnique({
          where: { tuteeId },
          select: { id: true, email: true },
        });
        if (survey) await lockStudentRequestReview(tx, survey);
        else await lockLegacySignupReview(tx, tuteeId);
      }
      await lockEntity(tx, `tutee:${tuteeId}`);
    }
    await lockEntity(tx, `session-flag:${primaryId}`);
    const { withAutomaticRecoveryCheckpoint } =
      await import("~/server/recovery/checkpoint");
    return withAutomaticRecoveryCheckpoint(
      tx,
      { adapter: "ATTENDANCE", sourceId: input.id },
      actor,
      async () => {
        for (const s of before) {
          await tx.session.update({
            where: { id: s.id },
            data: {
              ...raw,
              actualRoomId: raw.online ? null : raw.actualRoomId,
              tutorAbsentReason:
                raw.tutorStatus === "TUTOR_ABSENT"
                  ? raw.tutorAbsentReason
                  : null,
              ...computed,
              shFactor: s.id === primaryId ? computed.shFactor : 0,
              shCount: s.id === primaryId ? computed.shCount : 0,
            },
          });
          for (const tt of s.tutees) {
            const value = tutees.find((t) => t.tuteeId === tt.tuteeId)!;
            const absenceReason =
              value.status === "EXCUSED_ABSENT" ? value.absenceReason : null;
            if (
              tt.status === value.status &&
              tt.absenceReason === absenceReason
            )
              continue;
            await tx.sessionTutee.update({
              where: {
                sessionId_tuteeId: { sessionId: s.id, tuteeId: tt.tuteeId },
              },
              data: {
                status: value.status,
                absenceReason,
              },
            });
          }
        }
        const features = await getFeatures(tx);
        const reviewedAt = new Date();
        for (const tt of [...tutees].sort((a, b) =>
          a.tuteeId.localeCompare(b.tuteeId),
        )) {
          const cardPlan = planAutoAbsenceCardReconciliation({
            tuteeId: tt.tuteeId,
            nextTutorStatus: input.tutorStatus,
            nextTuteeStatus: tt.status,
            disciplineEnabled: features.DISCIPLINE,
            beforeSessions: before,
          });
          // Keep issued cards as historical evidence, but withdraw non-INVALID AUTO
          // absence cards when the absence was corrected or the tutor was absent.
          if (cardPlan.invalidateIds.length > 0)
            await tx.disciplinaryCard.updateMany({
              where: {
                id: { in: cardPlan.invalidateIds },
                reviewStatus: { not: "INVALID" },
              },
              data: {
                reviewStatus: "INVALID",
                reviewNote: `Attendance correction: ${explanation}`,
                reviewedById: actor.id,
                reviewedAt,
              },
            });
          else if (cardPlan.createCard)
            await tx.disciplinaryCard.create({
              data: {
                tuteeId: tt.tuteeId,
                sessionId: primaryId,
                color: "RED",
                source: "AUTO",
                reason: "Unexcused absence (corrected attendance).",
                reviewStatus: "VALID",
                issuedByTutorId: primary.tutorId,
              },
            });
          await syncPunishmentRemoval(tx, tt.tuteeId, {
            prelockedProfiles: true,
          });
        }
        if (evidenceChanged) await reconsiderSessionFlag(tx, primaryId);
        const scopedActor = auditActorScope.getStore();
        const actorName =
          liveActor.name !== undefined || liveActor.username !== undefined
            ? (liveActor.name ?? liveActor.username ?? null)
            : scopedActor?.id === actor.id
              ? (scopedActor.name ?? null)
              : (actor.name ?? null);
        await tx.auditLog.create({
          data: {
            userId: actor.id,
            userName: actorName,
            operation: "corrections.correctAttendance",
            entity: "Session",
            entityId: primaryId,
            action: `Corrected attendance: ${explanation}`,
            details: {
              before: before.map((session) => ({
                ...safeAuditSnapshot(session, "Session"),
                tutees: session.tutees.map((tt) =>
                  safeAuditSnapshot(tt, "SessionTutee"),
                ),
              })),
              after: {
                ...safeAuditSnapshot(input, "Session"),
                tutees: input.tutees.map((tt) =>
                  safeAuditSnapshot(tt, "SessionTutee"),
                ),
              },
              reason: explanation,
            },
          },
        });
        const heads = await managementNotificationRecipients(
          tx,
          "record_corrected",
        );
        const tutor = await tx.tutor.findUnique({
          where: { id: primary.tutorId },
          select: { englishName: true },
        });
        const rooms = await tx.room.findMany({
          where: {
            id: {
              in: [primary.actualRoomId, input.actualRoomId].filter(
                (id): id is string => !!id,
              ),
            },
          },
          select: { id: true, name: true },
        });
        const roomLabel = (
          id: string | null,
          online: boolean,
          locale: "en" | "zh",
        ) =>
          online
            ? locale === "en"
              ? "Online"
              : "线上"
            : (rooms.find((room) => room.id === id)?.name ?? "—");
        const changes = (locale: "en" | "zh") =>
          notificationList([
            ...(primary.tutorStatus !== input.tutorStatus
              ? [
                  `${notificationAttendanceStatus(primary.tutorStatus, locale)} → ${notificationAttendanceStatus(input.tutorStatus, locale)}`,
                ]
              : []),
            ...(primary.actualRoomId !== input.actualRoomId ||
            primary.online !== input.online
              ? [
                  `${roomLabel(primary.actualRoomId, primary.online, locale)} → ${roomLabel(input.actualRoomId, input.online, locale)}`,
                ]
              : []),
            ...tutees.flatMap((tutee) => {
              const old = before
                .flatMap((session) => session.tutees)
                .find((row) => row.tuteeId === tutee.tuteeId);
              return old && old.status !== tutee.status
                ? [
                    `${old.tutee.englishName}: ${notificationAttendanceStatus(old.status, locale)} → ${notificationAttendanceStatus(tutee.status, locale)}`,
                  ]
                : [];
            }),
          ]);
        const clock = (minute: number) =>
          `${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`;
        const oldSlot = `${primary.date.toISOString().slice(0, 10)} ${clock(primary.startMin)}–${clock(primary.endMin)}`;
        const newSlot = `${input.date.toISOString().slice(0, 10)} ${clock(input.startMin)}–${clock(input.endMin)}`;
        const slotSummary =
          oldSlot === newSlot ? oldSlot : `${oldSlot} → ${newSlot}`;
        const enChanges = changes("en");
        const zhChanges = changes("zh");
        await withRecoveryDeliverySource(
          tx,
          { entity: "Session", recordId: primaryId },
          () =>
            notifyUsers(
              heads.map((h) => h.id),
              {
                ...notificationInAppEvent("record_corrected", undefined, {
                  en: `Management corrected ${tutor?.englishName ?? "Tutor"}'s attendance (${slotSummary}).${enChanges ? ` ${enChanges}` : ""}`,
                  zh: `管理人员已更正 ${tutor?.englishName ?? "辅导伙伴"} 的出勤记录（${slotSummary}）。${zhChanges}`,
                }),
                title: "Management corrected a record",
                body: `${actorName ?? "Management"}: ${input.reason}`,
                link: "/admin/audit",
              },
              tx,
            ),
        );
        return { ok: true };
      },
      { allowedRoles: ["ADMIN", "HEAD"], prelockedProfiles: true },
    );
  });
}
