import { createHash } from "node:crypto";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import {
  autoAbsenceCardTuteeIds,
  isNoActualSession,
  resolvePlannedSessionDurationMin,
} from "~/lib/attendance-submission";
import { notificationInAppEvent } from "~/lib/notification-details";
import {
  notificationCard,
  notificationInstant,
  notificationList,
} from "~/lib/notification-facts";
import { pairingGroupEligibility } from "~/lib/pairing-group-eligibility";
import { pairingEntries } from "~/lib/pairing-groups";
import { parseProgramDateTime, programDateKey } from "~/lib/program-time";
import { roomReference } from "~/lib/room-reference";
import { computeSessionHours } from "~/lib/service-hours";
import {
  assignmentRoster,
  EXTRA_SOURCE_GENERATION_PREFIX,
  UNUSUAL_SESSION_DURATION_MAX_MIN,
} from "~/lib/session-planning";
import { minToHm } from "~/lib/time";
import { isEffectiveTuteeExcuse } from "~/lib/tutee-excuse";
import { lockAttendanceSchedule } from "~/server/attendance-schedule";
import { lockUsernameNamespace } from "~/server/auth/username";
import { resolveAndLockTuteeProfiles } from "~/server/corrections/card";
import { syncSessionFlag } from "~/server/crew/flags";
import { planAttendanceSubmissionDisciplineLocks } from "~/server/discipline/attendance-lock-plan";
import { syncPunishmentRemoval } from "~/server/discipline/removal";
import { notifyAdmins, notifyUsers } from "~/server/notifications/create";
import {
  executionAssignments,
  executionParticipantId,
  executionSourceIds,
  supersededPairingIds,
} from "~/server/participant-execution";
import { lockPolicy, requirePolicy } from "~/server/policy-acceptance";
import { readRegularTutoringPausedAt } from "~/server/program/calendar-policy-history";
import { getFeatures } from "~/server/program/features";
import { getProgramTimeZone } from "~/server/program/time-zone";
import { lockCatalogue } from "~/server/qualifications";
import { lockTuteeReviewsInOrder } from "~/server/request-review";
import { lockPlannedRoomSchedule } from "~/server/room-bookings";
import {
  lockSessionPlanning,
  markSessionCohortRecorded,
  sessionAttendanceContext,
  type AttendanceSubmissionWarning,
} from "~/server/session-planning";
import { INVALIDATED_SCHEDULE_FINGERPRINT } from "~/server/session-planning/core";
import { notificationTuteeRecipients } from "~/server/session-planning/notification-recipients";
import {
  filterPlanSubjectsForTutees,
  maybeAwardExcuseRedCard,
  reconcileExcuseAutoRedCardOnRevocation,
} from "~/server/session-planning/tutee-excuse";
import { lockEntity, type DomainDb } from "~/server/transactions";
import { assertLiveActiveTutor } from "./profile";

export const TUTOR_STATUS = [
  "PRESENT",
  "RESCHEDULED",
  "EXTRA",
  "TUTOR_ABSENT",
] as const;

export const TUTEE_STATUS = [
  "PRESENT",
  "EXCUSED_ABSENT",
  "UNEXCUSED_ABSENT",
] as const;

const rating = z.number().int().min(1).max(5).optional();

export const ATTENDANCE_WARNING_LABELS: Record<
  AttendanceSubmissionWarning,
  { en: string; zh: string }
> = {
  stale_cohort_version: {
    en: "dated session schedule changed while recording",
    zh: "记录期间该次辅导安排发生了变化",
  },
  source_changed: {
    en: "underlying pairing roster or schedule changed",
    zh: "对应的配对名单或每周安排已变更",
  },
  session_date_mismatch: {
    en: "submitted date or pairing differed from the dated session",
    zh: "提交的日期或配对与计划辅导不一致",
  },
  group_needs_repair: {
    en: "combined pairing group needed repair",
    zh: "组合配对存在待修复问题",
  },
  room_missing: {
    en: "selected room no longer existed (saved without a room)",
    zh: "所选教室已不存在（已按未填教室保存）",
  },
  overlapping_attendance: {
    en: "overlaps another saved attendance block for this tutor",
    zh: "与该辅导伙伴同日另一条已保存的出勤时段重叠",
  },
  unusual_duration: {
    en: "unusually long session duration (>135 minutes / 3× regular time)",
    zh: "辅导时长异常偏长（超过 135 分钟，即常规时长的 3 倍）",
  },
  roster_mismatch: {
    en: "submitted tutee list differed from the current active roster",
    zh: "提交的学习伙伴名单与当前在册名单不一致",
  },
};

export const RATING_KEYS = [
  "ratingPreparedness",
  "ratingParticipation",
  "ratingUnderstanding",
  "ratingBehavior",
  "ratingProgress",
] as const;

/**
 * Determine whether attendance submission warnings must hold service-hour credit,
 * defer auto-issued absence cards, and raise a PENDING SessionFlag for admin review.
 * Overlapping submissions ALWAYS trigger review and hold auto-issued absence cards —
 * even for held sessions shorter than 5 minutes — so a short overlapping entry cannot
 * bypass review and auto-card or expel a tutee.
 */
export function shouldTriggerAttendanceReview(params: {
  warnings: ReadonlySet<AttendanceSubmissionWarning>;
  noActualSession: boolean;
  durationMin: number;
}): { triggerReview: boolean; overlappingReviewHold: boolean } {
  const overlappingReviewHold = params.warnings.has("overlapping_attendance");
  const triggerReview =
    params.warnings.size > 0 &&
    (params.noActualSession ||
      params.durationMin >= 5 ||
      overlappingReviewHold);
  return { triggerReview, overlappingReviewHold };
}

export const checkAttendanceWarningsInput = z.object({
  cohortId: z.string().min(1).optional(),
  expectedCohortVersion: z.number().int().positive().optional(),
  pairingId: z.string().min(1),
  mergePairingIds: z.array(z.string().min(1)).max(5).optional(),
  date: z.coerce.date(),
  tutorStatus: z.enum(TUTOR_STATUS).optional(),
  tuteeStatuses: z.array(z.enum(TUTEE_STATUS)).max(100).optional(),
  startMin: z.number().int().min(0).max(1439).optional(),
  endMin: z.number().int().min(0).max(1440).optional(),
  tuteeIds: z.array(z.string().min(1)).min(1).max(100),
  actualRoomId: roomReference.nullable().optional(),
  online: z.boolean().optional(),
});

export const submitAttendanceInput = z
  .object({
    cohortId: z.string().min(1).optional(),
    expectedCohortVersion: z.number().int().positive().optional(),
    pairingId: z.string().min(1),
    // Other pairings (subjects) run in the same combined block. Each becomes its own
    // Session linked by mergeGroupId; the block's clock time is counted once.
    mergePairingIds: z.array(z.string().min(1)).max(5).optional(),
    date: z.coerce.date(),
    // Tutor's own status (did the session happen?) + reason when absent.
    tutorStatus: z.enum(TUTOR_STATUS),
    tutorAbsentReason: z.string().trim().max(500).optional(),
    // Per-tutee attendance; a reason is required for an excused absence.
    tutees: z
      .array(
        z.object({
          tuteeId: z.string().min(1),
          status: z.enum(TUTEE_STATUS),
          absenceReason: z.string().trim().max(500).optional(),
        }),
      )
      .min(1)
      .max(100),
    // Optional overrides; default to the pairing's scheduled time (normalized to 00:00–00:00
    // when no actual session occurred so non-held records never collide with other sessions).
    startMin: z.number().int().min(0).max(1439).optional(),
    endMin: z.number().int().min(0).max(1440).optional(),
    // Where the session actually ran — the room used (defaults to the pairing's room) or
    // online. Used to match crew patrol observations to this session.
    actualRoomId: roomReference.nullable().optional(),
    online: z.boolean().optional(),
    ratingPreparedness: rating,
    ratingParticipation: rating,
    ratingUnderstanding: rating,
    ratingBehavior: rating,
    ratingProgress: rating,
    // Comments are required (policy §I.5 / survey accuracy).
    comments: z.string().trim().min(1, "Comments are required").max(2000),
    // Disciplinary card requests raised via the survey. Each needs a justification
    // comment (policy §V.5). These are created PENDING for the team to recheck.
    cards: z
      .array(
        z.object({
          tuteeId: z.string().min(1),
          color: z.enum(["YELLOW", "RED"]),
          reason: z
            .string()
            .trim()
            .min(1, "Add a reason for each card")
            .max(500),
        }),
      )
      .max(20)
      .optional(),
  })
  .superRefine((val, ctx) => {
    const noActualSession = isNoActualSession({
      tutorStatus: val.tutorStatus,
      tuteeStatuses: val.tutees.map((row) => row.status),
    });
    if (
      val.cohortId &&
      (val.expectedCohortVersion === undefined ||
        (!noActualSession &&
          (val.startMin === undefined || val.endMin === undefined)) ||
        !["PRESENT", "TUTOR_ABSENT"].includes(val.tutorStatus))
    ) {
      ctx.addIssue({
        code: "custom",
        path: ["cohortId"],
        message:
          "Use the dated session version, actual times and attendance outcome. Scheduling provenance is automatic.",
      });
    }
    if (val.tutorStatus === "TUTOR_ABSENT" && !val.tutorAbsentReason?.trim()) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["tutorAbsentReason"],
        message: "Give a reason for the tutor absence.",
      });
    }
    for (const [i, tuteeRow] of val.tutees.entries()) {
      if (
        !val.cohortId &&
        val.tutorStatus !== "TUTOR_ABSENT" &&
        tuteeRow.status === "EXCUSED_ABSENT"
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["tutees", i, "status"],
          message:
            "Excused absences must be submitted by the tutee on a scheduled session.",
        });
      }
    }
    // Ratings are required when a session was actually held with a present tutee
    // (present / rescheduled / extra — anything but a tutor absence).
    const held =
      val.tutorStatus !== "TUTOR_ABSENT" &&
      val.tutees.some((tt) => tt.status === "PRESENT");
    if (held) {
      for (const key of RATING_KEYS) {
        if (val[key] == null) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: [key],
            message: "Ratings are required for a held session.",
          });
        }
      }
    }
  });

/** Collect all active-term co-tutee IDs linked to any of the candidate tutees so
 * multi-tutee `syncPunishmentRemoval` iterations never acquire `student-survey:*`
 * or `tutee:*` after an earlier iteration holds `Tutee FOR UPDATE`. */
export async function activePairingCoTuteeIds(
  tx: Parameters<typeof requirePolicy>[0],
  tuteeIds: readonly string[],
): Promise<string[]> {
  const uniqueIds = [...new Set(tuteeIds)].sort();
  if (uniqueIds.length === 0) return [];
  if (
    typeof tx.term?.findFirst !== "function" ||
    typeof tx.pairing?.findMany !== "function"
  ) {
    return [];
  }
  const term = await tx.term.findFirst({
    where: { active: true },
    select: { id: true },
    orderBy: { id: "asc" },
  });
  if (!term) return [];
  const pairings = await tx.pairing.findMany({
    where: {
      termId: term.id,
      tutees: { some: { tuteeId: { in: uniqueIds } } },
    },
    select: {
      tutees: { select: { tuteeId: true }, orderBy: { tuteeId: "asc" } },
    },
    orderBy: { id: "asc" },
  });
  return [
    ...new Set(
      pairings.flatMap((row) => row.tutees.map((link) => link.tuteeId)),
    ),
  ].sort();
}

/**
 * Read-only pre-check run before submitting attendance so the tutor sees a confirmation
 * popup for any review warnings (e.g. overlapping session, unusually long duration,
 * roster/schedule drift, missing room) and can choose Edit or Submit.
 * Sessions shorter than 5 minutes do not trigger review warnings.
 */
export async function checkAttendanceWarnings(
  db: DomainDb,
  session: { user: { id: string }; tutorId: string },
  input: z.infer<typeof checkAttendanceWarningsInput>,
) {
  const tutorId = session.tutorId;
  const dateKey = input.date.toISOString().slice(0, 10);
  const result: { code: AttendanceSubmissionWarning; detail?: string }[] = [];
  const seen = new Set<AttendanceSubmissionWarning>();
  const addWarning = (code: AttendanceSubmissionWarning, detail?: string) => {
    if (seen.has(code)) return;
    seen.add(code);
    result.push(detail ? { code, detail } : { code });
  };

  let plannedContext: Awaited<
    ReturnType<typeof sessionAttendanceContext>
  > | null = null;
  if (input.cohortId) {
    try {
      plannedContext = await sessionAttendanceContext(
        db,
        { id: session.user.id, tutorId },
        input.cohortId,
        input.expectedCohortVersion,
        new Date(),
        false,
      );
    } catch {
      return { warnings: [] as typeof result };
    }
  }

  const mergeIds = [
    ...new Set(plannedContext?.pairingIds ?? input.mergePairingIds ?? []),
  ].filter((id) => id !== input.pairingId);
  const allPairingIds = [input.pairingId, ...mergeIds];
  const currentMembers = await db.pairing.findMany({
    where: { id: { in: allPairingIds }, tutorId },
    include: {
      tutees: {
        select: { tuteeId: true, tutee: { select: { status: true } } },
      },
    },
  });
  const primary = currentMembers.find((p) => p.id === input.pairingId);
  if (!primary || currentMembers.length !== allPairingIds.length) {
    return { warnings: [] as typeof result };
  }

  const noActualSession = isNoActualSession({
    tutorStatus: input.tutorStatus ?? "PRESENT",
    tuteeStatuses: input.tuteeStatuses ?? [],
  });
  const startMin = noActualSession
    ? 0
    : (input.startMin ?? plannedContext?.startMin ?? primary.startMin);
  const endMin = noActualSession
    ? 0
    : (input.endMin ?? plannedContext?.endMin ?? primary.endMin);
  if (!noActualSession && (endMin <= startMin || endMin - startMin < 5)) {
    return { warnings: [] as typeof result };
  }

  if (plannedContext) {
    for (const code of plannedContext.warnings) addWarning(code);
    if (
      plannedContext.date !== dateKey ||
      plannedContext.primaryPairingId !== input.pairingId ||
      [...plannedContext.pairingIds].sort().join(":") !==
        [...allPairingIds].sort().join(":")
    ) {
      addWarning("session_date_mismatch");
    }
  }

  if (
    !noActualSession &&
    endMin - startMin > UNUSUAL_SESSION_DURATION_MAX_MIN
  ) {
    addWarning("unusual_duration");
  }

  const activeMembersTutees = (member: (typeof currentMembers)[number]) =>
    member.tutees.filter((row) => row.tutee.status !== "INACTIVE");
  const unionRoster = new Set(
    plannedContext?.tuteeIds ??
      currentMembers.flatMap((member) =>
        activeMembersTutees(member).map((row) => row.tuteeId),
      ),
  );
  const submittedIdSet = new Set(input.tuteeIds);
  if (
    submittedIdSet.size !== unionRoster.size ||
    [...unionRoster].some((id) => !submittedIdSet.has(id)) ||
    input.tuteeIds.some((id) => !unionRoster.has(id))
  ) {
    addWarning("roster_mismatch");
  }

  if (
    !plannedContext &&
    mergeIds.length &&
    (currentMembers.some((member) => member.termId !== primary.termId) ||
      !pairingGroupEligibility(
        currentMembers.map((member) => ({
          ...member,
          tutees: activeMembersTutees(member),
        })),
      ).eligible)
  ) {
    addWarning("group_needs_repair");
  }

  const online = noActualSession ? false : (input.online ?? false);
  const actualRoomId = online
    ? null
    : noActualSession
      ? (input.actualRoomId ?? null)
      : (input.actualRoomId ?? primary.roomId ?? null);
  if (actualRoomId) {
    const exists = await db.room.findUnique({
      where: { id: actualRoomId },
      select: { id: true },
    });
    if (!exists) addWarning("room_missing");
  }

  const dayStart = new Date(`${dateKey}T00:00:00Z`);
  const dayEnd = new Date(dayStart.getTime() + 24 * 60 * 60 * 1000);
  const sameCohortFilter = plannedContext
    ? {
        OR: [
          { planningCohortId: null },
          { planningCohortId: plannedContext.cohortId },
        ],
      }
    : {};
  const overlapping = await db.session.findFirst({
    where: noActualSession
      ? {
          tutorId,
          date: { gte: dayStart, lt: dayEnd },
          pairingId: { in: allPairingIds },
          // Distinct dated cohorts on the same pairing/day do not collide,
          // while legacy unlinked (null cohort) records still match symmetrically.
          ...sameCohortFilter,
        }
      : {
          tutorId,
          date: { gte: dayStart, lt: dayEnd },
          OR: [
            {
              startMin: { lt: endMin },
              endMin: { gt: startMin },
            },
            {
              startMin: 0,
              endMin: 0,
              pairingId: { in: allPairingIds },
              ...sameCohortFilter,
            },
          ],
        },
    select: {
      id: true,
      startMin: true,
      endMin: true,
      pairing: { select: { subject: true } },
    },
  });
  if (overlapping) {
    addWarning(
      "overlapping_attendance",
      `${overlapping.pairing.subject} (${minToHm(overlapping.startMin)}–${minToHm(overlapping.endMin)})`,
    );
  }

  return { warnings: result };
}

/**
 * Submit one attendance record. Service hours are computed server-side and stored on the row.
 * Row-scoped: the pairing must belong to the caller, and every selected tutee must be on
 * that pairing's roster.
 */
export async function submitAttendance(
  db: DomainDb,
  session: { user: { id: string; name?: string | null }; tutorId: string },
  input: z.infer<typeof submitAttendanceInput>,
) {
  const tutorId = session.tutorId;
  const warnings = new Set<AttendanceSubmissionWarning>();
  // Attendance dates are school calendar dates stored at UTC midnight. Block dates
  // before the planned session date; allow from 00:00 once the session's day begins.
  const schoolToday = programDateKey(new Date(), await getProgramTimeZone(db));
  if (input.date.toISOString().slice(0, 10) > schoolToday) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Attendance cannot be submitted for a future school date.",
    });
  }
  // Dated attendance derives its subject set from the immutable lesson snapshot.
  // A split cohort can contain only part of a recurring pairing's roster.
  const executedPlanIds = input.cohortId
    ? (
        await db.sessionPlanExecution.findMany({
          where: { tutorId },
          select: { planId: true },
        })
      ).map((row) => row.planId)
    : [];
  const planned = input.cohortId
    ? await db.sessionPlanCohort.findFirst({
        where: {
          id: input.cohortId,
          plan: { OR: [{ tutorId }, { id: { in: executedPlanIds } }] },
        },
        include: {
          participants: true,
          plan: {
            include: { assignments: true, continuationMembers: true },
          },
        },
      })
    : null;
  if (input.cohortId && !planned)
    throw new TRPCError({
      code: "NOT_FOUND",
      message: "Dated session not found for this tutor.",
    });
  const plannedActiveParticipants = planned
    ? planned.participants.filter((person) => person.status === "SCHEDULED")
    : [];
  const plannedAssignments = planned?.plan.assignments.filter((row) =>
    assignmentRoster(planned.plan, row, planned.startsAt).some((id) =>
      plannedActiveParticipants.some((person) => person.tuteeId === id),
    ),
  );
  const execution = planned
    ? await db.sessionPlanExecution.findUnique({
        where: { planId: planned.planId },
      })
    : null;
  if (execution && plannedAssignments) {
    const pairingMap = new Map(
      executionAssignments
        .parse(execution.assignments)
        .map((row) => [row.sourcePairingId, row.targetPairingId]),
    );
    for (const assignment of plannedAssignments)
      assignment.pairingId =
        pairingMap.get(assignment.pairingId) ?? assignment.pairingId;
  }
  if (
    planned &&
    (!plannedAssignments?.some((row) => row.pairingId === input.pairingId) ||
      planned.date !== input.date.toISOString().slice(0, 10))
  ) {
    warnings.add("session_date_mismatch");
  }
  // The block can cover several subjects (pairings). Primary first, then the merged ones.
  const mergeIds = [
    ...new Set(
      plannedAssignments?.map((row) => row.pairingId) ??
        input.mergePairingIds ??
        [],
    ),
  ].filter((id) => id !== input.pairingId);
  const allPairingIds = [input.pairingId, ...mergeIds];

  // Row scoping: every pairing in the block must belong to this tutor.
  const found = await db.pairing.findMany({
    where: { id: { in: allPairingIds }, tutorId },
    include: {
      tutees: {
        where: { tutee: { status: { not: "INACTIVE" } } },
        select: { tuteeId: true },
      },
      // The session is stamped with this pairing's program period (for semester-scoped hours).
      term: { select: { schoolYear: true, quarter: true } },
    },
  });
  const primary = found.find((p) => p.id === input.pairingId);
  if (!primary || found.length !== allPairingIds.length) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: "Pairing not found for this tutor.",
    });
  }
  // Keep the requested order: primary, then merges as given.
  const ordered = [
    primary,
    ...mergeIds.map((id) => found.find((p) => p.id === id)!),
  ];

  const tuteeRows = input.tutees;
  const tutorAbsent = input.tutorStatus === "TUTOR_ABSENT";
  // Sessions where the tutor was absent never happened — ignore any submitted
  // disciplinary card requests or ratings so direct callers cannot persist them.
  const cardRequests = tutorAbsent ? [] : (input.cards ?? []);

  // Block attendance for unscheduled sessions (legacy non-cohort pairings must have a
  // confirmed schedule; dated cohorts are verified as SCHEDULED in sessionAttendanceContext).
  if (!planned && found.some((pairing) => !pairing.scheduleConfirmed)) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Attendance cannot be submitted for an unscheduled session.",
    });
  }
  const noActualSession = isNoActualSession({
    tutorStatus: input.tutorStatus,
    tuteeStatuses: tuteeRows.map((row) => row.status),
  });
  // When no actual session occurred (tutor absent or all tutees absent),
  // store 00:00–00:00 on the day so non-held records never collide with other sessions.
  const startMin = noActualSession
    ? 0
    : (input.startMin ?? planned?.startMin ?? primary.startMin);
  const endMin = noActualSession
    ? 0
    : (input.endMin ?? planned?.endMin ?? primary.endMin);
  if (!noActualSession && endMin <= startMin) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "End time must be after start time.",
    });
  }
  if (
    !noActualSession &&
    endMin - startMin > UNUSUAL_SESSION_DURATION_MAX_MIN
  ) {
    warnings.add("unusual_duration");
  }

  // Where the block ran: online (no room) or a physical room (defaults to the primary
  // pairing's assigned room when held; omitted when no actual session occurred).
  // Shared by every session in a merged block.
  const online = noActualSession ? false : (input.online ?? false);
  const actualRoomId = online
    ? null
    : noActualSession
      ? (input.actualRoomId ?? null)
      : (input.actualRoomId ?? primary.roomId ?? null);

  const ratings = noActualSession
    ? {
        ratingPreparedness: undefined,
        ratingParticipation: undefined,
        ratingUnderstanding: undefined,
        ratingBehavior: undefined,
        ratingProgress: undefined,
      }
    : {
        ratingPreparedness: input.ratingPreparedness,
        ratingParticipation: input.ratingParticipation,
        ratingUnderstanding: input.ratingUnderstanding,
        ratingBehavior: input.ratingBehavior,
        ratingProgress: input.ratingProgress,
      };

  return db.$transaction(
    async (tx) => {
      await lockAttendanceSchedule(tx);
      // Match canonical lock order: attendance-schedule -> program:period ->
      // username-namespace -> sorted account-profile:* -> sorted User rows
      // (FOR UPDATE dominates FOR SHARE) -> policy:tutor-policy ->
      // [course-catalogue when discipline auto-red may fire] ->
      // planned-room-schedule -> session-planning -> attendance-day:* ->
      // attendance:* -> sorted student-request-review/tutee:* -> Tutee FOR UPDATE.
      await lockEntity(tx, "program:period");
      // Read effective features inside the transaction after program:period so we
      // bypass the 30s root-client cache and fence against concurrent program refresh.
      const features = await getFeatures(tx);
      await lockUsernameNamespace(tx);
      const excusedAutoRedTuteeIds =
        input.cohortId && input.tutorStatus !== "TUTOR_ABSENT"
          ? tuteeRows
              .filter((row) => row.status === "EXCUSED_ABSENT")
              .map((row) => row.tuteeId)
          : [];
      const initialDisciplinePlan = planAttendanceSubmissionDisciplineLocks({
        actorUserId: session.user.id,
        disciplineEnabled: features.DISCIPLINE,
        tutorStatus: input.tutorStatus,
        tutees: tuteeRows,
        excusedAutoRedTuteeIds,
      });
      const executionByRawTuteeId = new Map<string, string>();
      let prelockedTuteeIds: string[] = [];
      if (initialDisciplinePlan.needsDisciplinePrelock) {
        if (typeof tx.participantConsolidation?.findUnique === "function") {
          for (const rawId of initialDisciplinePlan.candidateAutoRedTuteeIds) {
            executionByRawTuteeId.set(
              rawId,
              await executionParticipantId(tx, "TUTEE", rawId),
            );
          }
        }
        const prelocked = await resolveAndLockTuteeProfiles(
          tx,
          session.user.id,
          initialDisciplinePlan.candidateAutoRedTuteeIds,
        );
        prelockedTuteeIds = prelocked.tuteeIds;
      } else {
        await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${session.user.id} FOR SHARE`;
      }
      await assertLiveActiveTutor(tx, session.user.id, tutorId);
      await lockPolicy(tx, "tutor-policy");
      await requirePolicy(tx, session.user.id, "tutor-policy");
      if (initialDisciplinePlan.needsDisciplinePrelock) {
        await lockCatalogue(tx);
      }
      await lockPlannedRoomSchedule(tx);
      await lockSessionPlanning(tx);
      // Pairing subsets and slightly changed times must not buy a second credit for the
      // same teaching time. Serialize all of this tutor's submissions for the school date.
      const dateKey = input.date.toISOString().slice(0, 10);
      await lockEntity(tx, `attendance-day:${tutorId}:${dateKey}`);
      // Same tutoring block means one attendance record, even across retries/processes.
      const submissionKey = createHash("sha256")
        .update(
          input.cohortId
            ? `planned:${input.cohortId}`
            : JSON.stringify([
                tutorId,
                [...allPairingIds].sort(),
                input.date.toISOString().slice(0, 10),
                startMin,
                endMin,
              ]),
        )
        .digest("hex");
      const submissionPayloadHash = createHash("sha256")
        .update(
          JSON.stringify({
            ...input,
            tutees: [...input.tutees].sort((a, b) =>
              a.tuteeId.localeCompare(b.tuteeId),
            ),
          }),
        )
        .digest("hex");
      await lockEntity(tx, `attendance:${submissionKey}`);
      const previous = await tx.session.findUnique({
        where: { submissionKey },
      });
      if (previous) {
        if (previous.submissionPayloadHash !== submissionPayloadHash)
          throw new TRPCError({
            code: "CONFLICT",
            message:
              "Attendance already exists for this block. Correct the existing entry instead.",
          });
        return {
          id: previous.id,
          month: previous.month,
          shCount: previous.shCount,
        };
      }
      // Pre-lock sorted student-request-review and tutee:* fences for every candidate
      // auto-red tutee (raw, consolidated execution, and active-pairing co-tutees) so
      // multi-tutee syncPunishmentRemoval never acquires them after holding Tutee FOR UPDATE.
      if (prelockedTuteeIds.length > 0) {
        const coTuteeIds = await activePairingCoTuteeIds(tx, prelockedTuteeIds);
        const scopePlan = planAttendanceSubmissionDisciplineLocks({
          actorUserId: session.user.id,
          disciplineEnabled: features.DISCIPLINE,
          tutorStatus: input.tutorStatus,
          tutees: tuteeRows,
          executionIdByRawTuteeId: executionByRawTuteeId,
          activePairingCoTuteeIds: coTuteeIds,
          excusedAutoRedTuteeIds,
        });
        await lockTuteeReviewsInOrder(tx, scopePlan.scopeTuteeIds);
      }
      if (!input.cohortId) {
        const superseded = await supersededPairingIds(tx, allPairingIds);
        if (superseded.length > 0) {
          throw new TRPCError({
            code: "CONFLICT",
            message:
              "This assignment was transferred. Open its current execution assignment before changing it.",
          });
        }
        const scheduledStartMin = noActualSession ? primary.startMin : startMin;
        const startsAt = parseProgramDateTime(
          `${dateKey}T${String(Math.floor(scheduledStartMin / 60)).padStart(2, "0")}:${String(scheduledStartMin % 60).padStart(2, "0")}`,
          await getProgramTimeZone(tx),
        );
        // Paused tutoring dates have no regular session unless explicitly scheduled as a dated cohort.
        if (await readRegularTutoringPausedAt(tx, dateKey, startsAt)) {
          throw new TRPCError({
            code: "CONFLICT",
            message:
              "This tutoring date required explicit agreement. Record the agreed dated session from the schedule.",
          });
        }
        // Reject pairing-fallback attendance whenever a live dated session plan or
        // cohort already covers this pairing on dateKey (scheduled, cancelled,
        // already recorded, or rescheduled away from originalDate).
        // Resolve pairing/execution-first under the held locks to avoid scanning
        // all school-wide SessionPlan rows for dateKey.
        if (typeof tx.sessionPlan?.findMany === "function") {
          const coveringPlanSelect = {
            id: true,
            originalDate: true,
            sourceScheduleFingerprint: true,
            cohorts: {
              select: {
                id: true,
                date: true,
                status: true,
                refreshSuppressed: true,
                sourceInvalidated: true,
              },
            },
          } as const;
          let coveringPlans;
          if (typeof tx.sessionPlanAssignment?.findMany === "function") {
            const [assignedPlans, matchingExecPlans] = await Promise.all([
              tx.sessionPlanAssignment.findMany({
                where: { pairingId: { in: allPairingIds } },
                select: { planId: true },
              }),
              typeof tx.sessionPlanExecution?.findMany === "function"
                ? tx.sessionPlanExecution.findMany({
                    where: { tutorId },
                    select: { planId: true, assignments: true },
                  })
                : Promise.resolve([]),
            ]);
            const executedMatchingPlanIds = matchingExecPlans
              .filter((row) =>
                executionAssignments
                  .parse(row.assignments)
                  .some((assignment) =>
                    allPairingIds.includes(assignment.targetPairingId),
                  ),
              )
              .map((row) => row.planId);
            const candidatePlanIds = [
              ...new Set([
                ...assignedPlans.map((row) => row.planId),
                ...executedMatchingPlanIds,
              ]),
            ];
            coveringPlans =
              candidatePlanIds.length === 0
                ? []
                : await tx.sessionPlan.findMany({
                    where: {
                      id: { in: candidatePlanIds },
                      generationKey: {
                        not: { startsWith: EXTRA_SOURCE_GENERATION_PREFIX },
                      },
                      OR: [
                        { originalDate: dateKey },
                        { cohorts: { some: { date: dateKey } } },
                      ],
                    },
                    select: coveringPlanSelect,
                  });
          } else {
            const datePlans = await tx.sessionPlan.findMany({
              where: {
                generationKey: {
                  not: { startsWith: EXTRA_SOURCE_GENERATION_PREFIX },
                },
                OR: [
                  { originalDate: dateKey },
                  { cohorts: { some: { date: dateKey } } },
                ],
              },
              select: { id: true },
            });
            const datePlanIds = datePlans.map((row) => row.id);
            const matchingExecPlans =
              datePlanIds.length > 0 &&
              typeof tx.sessionPlanExecution?.findMany === "function"
                ? await tx.sessionPlanExecution.findMany({
                    where: {
                      tutorId,
                      planId: { in: datePlanIds },
                    },
                    select: { planId: true, assignments: true },
                  })
                : [];
            const executedMatchingPlanIds = matchingExecPlans
              .filter((row) =>
                executionAssignments
                  .parse(row.assignments)
                  .some((assignment) =>
                    allPairingIds.includes(assignment.targetPairingId),
                  ),
              )
              .map((row) => row.planId);
            coveringPlans =
              datePlanIds.length === 0
                ? []
                : await tx.sessionPlan.findMany({
                    where: {
                      id: { in: datePlanIds },
                      OR: [
                        {
                          assignments: {
                            some: { pairingId: { in: allPairingIds } },
                          },
                        },
                        ...(executedMatchingPlanIds.length > 0
                          ? [{ id: { in: executedMatchingPlanIds } }]
                          : []),
                      ],
                    },
                    select: coveringPlanSelect,
                  });
          }

          type FallbackBlockReason =
            | "SCHEDULED"
            | "RECORDED"
            | "CANCELLED"
            | "RESCHEDULED";
          let blockReason: FallbackBlockReason | null = null;
          const rank: Record<FallbackBlockReason, number> = {
            SCHEDULED: 4,
            RECORDED: 3,
            CANCELLED: 2,
            RESCHEDULED: 1,
          };
          const recordReason = (next: FallbackBlockReason) => {
            if (!blockReason || rank[next] > rank[blockReason]) {
              blockReason = next;
            }
          };

          for (const plan of coveringPlans) {
            const liveCohorts = plan.cohorts.filter(
              (cohort) =>
                !cohort.refreshSuppressed && !cohort.sourceInvalidated,
            );
            if (liveCohorts.length === 0) continue;
            if (
              plan.sourceScheduleFingerprint ===
                INVALIDATED_SCHEDULE_FINGERPRINT &&
              liveCohorts.every((cohort) => cohort.status === "CANCELLED")
            ) {
              continue;
            }
            const sameDateCohorts = liveCohorts.filter(
              (cohort) => cohort.date === dateKey,
            );
            if (sameDateCohorts.length > 0) {
              if (
                sameDateCohorts.some((cohort) => cohort.status === "SCHEDULED")
              ) {
                recordReason("SCHEDULED");
              } else if (
                sameDateCohorts.some((cohort) => cohort.status === "RECORDED")
              ) {
                recordReason("RECORDED");
              } else {
                recordReason("CANCELLED");
              }
            } else if (plan.originalDate === dateKey) {
              recordReason("RESCHEDULED");
            }
          }

          if (blockReason === "SCHEDULED") {
            throw new TRPCError({
              code: "CONFLICT",
              message:
                "A dated session is scheduled for this date. Record attendance from the scheduled session instead.",
            });
          }
          if (blockReason === "RECORDED") {
            throw new TRPCError({
              code: "CONFLICT",
              message:
                "Attendance has already been recorded for the dated session on this date.",
            });
          }
          if (blockReason === "CANCELLED") {
            throw new TRPCError({
              code: "CONFLICT",
              message:
                "The dated session for this date was cancelled. Attendance cannot be recorded for a cancelled session.",
            });
          }
          if (blockReason === "RESCHEDULED") {
            throw new TRPCError({
              code: "CONFLICT",
              message:
                "The scheduled session for this date was rescheduled. Record attendance from the rescheduled dated session instead.",
            });
          }
        }
      }
      // `prelocked = true` skips row locks inside `sourceIsCurrent` so no
      // Tutor/Tutee/Pairing/PairingTutee row locks are acquired after `tutee:*`
      // or legacy `Tutee FOR UPDATE`; the held schedule/planning advisory locks
      // serialize all source roster/lifecycle writers (only `Pairing.subject`
      // renames under `course-catalogue` can run concurrently when discipline
      // pre-lock is off, which is benign since `sourceIsCurrent` only feeds
      // the advisory `source_changed` warning).
      const plannedContext = input.cohortId
        ? await sessionAttendanceContext(
            tx,
            { id: session.user.id, tutorId },
            input.cohortId,
            input.expectedCohortVersion,
            new Date(),
            true,
            true,
          )
        : null;
      if (plannedContext) {
        for (const code of plannedContext.warnings) warnings.add(code);
        if (!plannedContext.pairingIds.includes(input.pairingId)) {
          throw new TRPCError({
            code: "CONFLICT",
            message:
              "This dated session's active subjects changed. Reload the session before submitting attendance.",
          });
        }
        if (
          plannedContext.date !== dateKey ||
          plannedContext.primaryPairingId !== input.pairingId ||
          [...plannedContext.pairingIds].sort().join(":") !==
            [...allPairingIds].sort().join(":")
        ) {
          warnings.add("session_date_mismatch");
        }
      }
      const activeOrdered = plannedContext
        ? ordered.filter((p) => plannedContext.pairingIds.includes(p.id))
        : ordered;
      const activePairingIds = activeOrdered.map((p) => p.id);
      const effectiveMerged = activeOrdered.length > 1;
      const currentMembers = await tx.pairing.findMany({
        where: { id: { in: activePairingIds }, tutorId },
        include: {
          tutees: {
            select: { tuteeId: true, tutee: { select: { status: true } } },
          },
        },
      });
      const activeMembersTutees = (member: (typeof currentMembers)[number]) =>
        member.tutees.filter((row) => row.tutee.status !== "INACTIVE");
      const currentPairing = currentMembers.find(
        (member) => member.id === primary.id,
      );
      if (
        !plannedContext &&
        (currentPairing?.timeSlotId !== primary.timeSlotId ||
          ((noActualSession || input.startMin === undefined) &&
            (currentPairing?.startMin !==
              (noActualSession ? primary.startMin : startMin) ||
              !currentPairing?.scheduleConfirmed)) ||
          ((noActualSession || input.endMin === undefined) &&
            (currentPairing?.endMin !==
              (noActualSession ? primary.endMin : endMin) ||
              !currentPairing?.scheduleConfirmed)))
      ) {
        warnings.add("source_changed");
      }
      // Compute service hours inside the transaction from locked schedule reads so
      // concurrent pairing/slot changes cannot produce stale unexcused no-show credit.
      const plannedDurationMin = resolvePlannedSessionDurationMin({
        planningCohort: plannedContext ?? planned,
        pairing: currentPairing ?? primary,
      });
      const computed = computeSessionHours({
        tutorStatus: input.tutorStatus,
        tuteeStatuses: tuteeRows.map((t) => t.status),
        startMin,
        endMin,
        date: input.date,
        plannedDurationMin,
      });
      const rosterKey = (rows: readonly { tuteeId: string }[]) =>
        rows
          .map((row) => row.tuteeId)
          .sort()
          .join(":");
      if (
        currentMembers.length !== found.length ||
        currentMembers.some((member) => {
          const earlier = found.find((row) => row.id === member.id);
          return (
            earlier?.termId !== member.termId ||
            earlier.subject !== member.subject ||
            rosterKey(earlier.tutees) !==
              rosterKey(activeMembersTutees(member))
          );
        })
      ) {
        warnings.add("source_changed");
      }
      // New attendance uses the active/planned roster as baseline, while admitting
      // any tutee linked to these pairings/plan with an admin warning if the roster drifted.
      const rosterByPairing = new Map(
        currentMembers.map((member) => [
          member.id,
          new Set(
            plannedContext?.assignments.find(
              (row) => row.pairingId === member.id,
            )?.tuteeIds ??
              activeMembersTutees(member).map((row) => row.tuteeId),
          ),
        ]),
      );
      const unionRoster = new Set(
        plannedContext?.tuteeIds ??
          currentMembers.flatMap((member) =>
            activeMembersTutees(member).map((row) => row.tuteeId),
          ),
      );
      const knownRoster = new Set([
        ...unionRoster,
        ...currentMembers.flatMap((member) =>
          member.tutees.map((row) => row.tuteeId),
        ),
      ]);
      const submittedIds = tuteeRows.map((row) => row.tuteeId);
      const submittedIdSet = new Set(submittedIds);
      if (submittedIdSet.size !== submittedIds.length)
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Record each tutee exactly once.",
        });
      if (tuteeRows.some((row) => !knownRoster.has(row.tuteeId)))
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Selected tutee is not on any of these pairings.",
        });
      if (
        submittedIdSet.size !== unionRoster.size ||
        [...unionRoster].some((id) => !submittedIdSet.has(id)) ||
        tuteeRows.some((row) => !unionRoster.has(row.tuteeId))
      ) {
        warnings.add("roster_mismatch");
      }
      if (cardRequests.some((row) => !knownRoster.has(row.tuteeId)))
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Cannot card a tutee who is not on these pairings.",
        });
      if (
        !plannedContext &&
        mergeIds.length &&
        (currentMembers.some((member) => member.termId !== primary.termId) ||
          !pairingGroupEligibility(
            currentMembers.map((member) => ({
              ...member,
              tutees: activeMembersTutees(member),
            })),
          ).eligible)
      ) {
        warnings.add("group_needs_repair");
      }
      const explicitGroups = [
        ...new Set(
          currentMembers.flatMap((member) =>
            member.groupId ? [member.groupId] : [],
          ),
        ),
      ];
      if (!plannedContext && mergeIds.length && explicitGroups.length) {
        const groupMembers = await tx.pairing.findMany({
          where: { groupId: { in: explicitGroups } },
          include: {
            group: { select: { primaryPairingId: true } },
            tutees: {
              where: { tutee: { status: { not: "INACTIVE" } } },
              select: { tuteeId: true },
            },
          },
        });
        if (
          pairingEntries(groupMembers).some(
            (entry) => entry.groupStatus === "needsRepair",
          )
        ) {
          warnings.add("group_needs_repair");
        }
      }
      let resolvedActualRoomId = actualRoomId;
      if (actualRoomId) {
        const exists = await tx.room.findUnique({
          where: { id: actualRoomId },
          select: { id: true },
        });
        if (!exists) {
          resolvedActualRoomId = null;
          warnings.add("room_missing");
        }
      }
      let overlapDetail: string | null = null;
      const dayStart = new Date(`${dateKey}T00:00:00Z`);
      const dayEnd = new Date(dayStart.getTime() + 24 * 60 * 60 * 1000);
      const submittedPairingIds = activeOrdered.map((member) => member.id);
      const sameCohortFilter = plannedContext
        ? {
            OR: [
              { planningCohortId: null },
              { planningCohortId: plannedContext.cohortId },
            ],
          }
        : {};
      const overlapping = await tx.session.findFirst({
        where: noActualSession
          ? {
              tutorId,
              date: { gte: dayStart, lt: dayEnd },
              pairingId: { in: submittedPairingIds },
              // Distinct dated cohorts on the same pairing/day do not collide,
              // while legacy unlinked (null cohort) records still match symmetrically.
              ...sameCohortFilter,
            }
          : {
              tutorId,
              date: { gte: dayStart, lt: dayEnd },
              OR: [
                {
                  startMin: { lt: endMin },
                  endMin: { gt: startMin },
                },
                {
                  startMin: 0,
                  endMin: 0,
                  pairingId: { in: submittedPairingIds },
                  ...sameCohortFilter,
                },
              ],
            },
        select: {
          id: true,
          startMin: true,
          endMin: true,
          pairing: { select: { subject: true } },
        },
      });
      if (overlapping) {
        warnings.add("overlapping_attendance");
        overlapDetail = `${overlapping.pairing.subject} (${minToHm(overlapping.startMin)}–${minToHm(overlapping.endMin)})`;
      }
      // For sessions >= 5 minutes, non-held 00:00–00:00 records with non-time
      // warnings, or ANY overlapping attendance submission (regardless of duration),
      // auto-null service hours, defer inline cohort excuse mutations/cards, and
      // pend admin review; non-overlapping held sessions < 5 minutes do not warn
      // admins (and already earn 0 hours).
      const { triggerReview, overlappingReviewHold } =
        shouldTriggerAttendanceReview({
          warnings,
          noActualSession,
          durationMin: computed.durationMin,
        });
      // Defer inline excuse mutations, auto-issued absence cards, and punishment
      // removal whenever an overlapping hold OR a stale-cohort / roster-mismatch
      // warning triggers admin review so a stale snapshot never silently rejects
      // an unseen late excuse or auto-cards/expels a tutee before admin review.
      const holdConsequences =
        overlappingReviewHold ||
        (triggerReview &&
          (warnings.has("stale_cohort_version") ||
            warnings.has("roster_mismatch")));
      // Enforce tutee self-excuse rules: tutors cannot manually mark EXCUSED_ABSENT
      // without a tutee-submitted excuse, cannot overwrite an already-excused absence
      // to UNEXCUSED_ABSENT, and inline-resolve any PENDING_TUTOR late excuses
      // (deferred whenever holdConsequences is true so an overlapping, stale-cohort,
      // or roster-mismatched entry cannot approve/reject late excuses, award
      // auto-excuse cards, or expel tutees before admin review).
      let effectiveTuteeRows = tuteeRows;
      if (!plannedContext && input.tutorStatus !== "TUTOR_ABSENT") {
        if (tuteeRows.some((row) => row.status === "EXCUSED_ABSENT")) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message:
              "Excused absences must be submitted by the tutee before attendance is recorded.",
          });
        }
      }
      const excuseAutoRedSyncTuteeIds: string[] = [];
      const notifiedRemovalReviewTuteeIds = new Set<string>();
      if (
        plannedContext &&
        input.tutorStatus === "TUTOR_ABSENT" &&
        !holdConsequences
      ) {
        const tutorAbsentAt = new Date();
        const [effectiveTutorAbsentExcuses, tutorAbsentParticipants] =
          await Promise.all([
            typeof tx.sessionTuteeExcuse?.findMany === "function"
              ? tx.sessionTuteeExcuse.findMany({
                  where: {
                    cohortId: plannedContext.cohortId,
                    status: { in: ["EXCUSED", "APPROVED"] },
                  },
                  select: { id: true, tuteeId: true },
                })
              : Promise.resolve([]),
            typeof tx.sessionPlanParticipant?.findMany === "function"
              ? tx.sessionPlanParticipant.findMany({
                  where: { cohortId: plannedContext.cohortId },
                  select: { id: true, tuteeId: true },
                })
              : Promise.resolve([]),
          ]);
        const tutorAbsentPinned =
          tutorAbsentParticipants.length &&
          typeof tx.sessionParticipantExecution?.findMany === "function"
            ? await tx.sessionParticipantExecution.findMany({
                where: {
                  participantId: {
                    in: tutorAbsentParticipants.map((p) => p.id),
                  },
                },
                select: { participantId: true, tuteeId: true },
              })
            : [];
        const tutorAbsentPinnedByParticipant = new Map(
          tutorAbsentPinned.map((p) => [p.participantId, p.tuteeId]),
        );
        const tutorAbsentExecBySource = new Map<string, string>();
        for (const participant of tutorAbsentParticipants) {
          const pinnedOrRaw =
            tutorAbsentPinnedByParticipant.get(participant.id) ??
            participant.tuteeId;
          tutorAbsentExecBySource.set(
            participant.tuteeId,
            await executionParticipantId(tx, "TUTEE", pinnedOrRaw),
          );
        }
        await tx.sessionTuteeExcuse.updateMany({
          where: {
            cohortId: plannedContext.cohortId,
            status: "PENDING_TUTOR",
          },
          data: {
            status: "CANCELLED",
            cancelledAt: tutorAbsentAt,
            version: { increment: 1 },
          },
        });
        for (const excuse of effectiveTutorAbsentExcuses) {
          const execId =
            tutorAbsentExecBySource.get(excuse.tuteeId) ??
            (await executionParticipantId(tx, "TUTEE", excuse.tuteeId));
          await reconcileExcuseAutoRedCardOnRevocation(tx, {
            tuteeId: execId,
            revokedExcuseId: excuse.id,
            reason: "Tutor absent; session did not take place.",
            now: tutorAbsentAt,
            excludeCohortId: plannedContext.cohortId,
            notifiedRemovalReviewTuteeIds,
          });
        }
      }
      if (plannedContext && input.tutorStatus !== "TUTOR_ABSENT") {
        const [cohortExcuses, cohortParticipants] = await Promise.all([
          tx.sessionTuteeExcuse.findMany({
            where: { cohortId: plannedContext.cohortId },
            include: {
              tutee: { select: { englishName: true } },
              cohort: {
                select: {
                  planId: true,
                  startsAt: true,
                  plan: {
                    select: {
                      termId: true,
                      assignments: {
                        orderBy: [
                          { primary: "desc" },
                          { subject: "asc" },
                          { pairingId: "asc" },
                        ],
                        select: {
                          pairingId: true,
                          primary: true,
                          subject: true,
                          tuteeIds: true,
                        },
                      },
                      continuationMembers: {
                        select: {
                          pairingId: true,
                          tuteeId: true,
                          releasedAt: true,
                        },
                      },
                    },
                  },
                },
              },
            },
          }),
          tx.sessionPlanParticipant.findMany({
            where: { cohortId: plannedContext.cohortId },
            select: { id: true, tuteeId: true },
          }),
        ]);
        const pinnedExecutions = cohortParticipants.length
          ? await tx.sessionParticipantExecution.findMany({
              where: {
                participantId: { in: cohortParticipants.map((p) => p.id) },
              },
              select: { participantId: true, tuteeId: true },
            })
          : [];
        const pinnedByParticipant = new Map(
          pinnedExecutions.map((p) => [p.participantId, p.tuteeId]),
        );
        const pinnedTuteeBySource = new Map<string, string>();
        const execTuteeBySource = new Map<string, string>();
        for (const participant of cohortParticipants) {
          const pinnedId = pinnedByParticipant.get(participant.id);
          if (pinnedId) {
            pinnedTuteeBySource.set(participant.tuteeId, pinnedId);
          }
          const pinnedOrRaw = pinnedId ?? participant.tuteeId;
          const execId = await executionParticipantId(tx, "TUTEE", pinnedOrRaw);
          execTuteeBySource.set(participant.tuteeId, execId);
        }
        const excuseByTuteeId = new Map<
          string,
          (typeof cohortExcuses)[number]
        >();
        for (const e of cohortExcuses) {
          excuseByTuteeId.set(e.tuteeId, e);
          const pinnedId = pinnedTuteeBySource.get(e.tuteeId);
          if (pinnedId) {
            excuseByTuteeId.set(pinnedId, e);
          }
          const execId =
            execTuteeBySource.get(e.tuteeId) ??
            (await executionParticipantId(tx, "TUTEE", e.tuteeId));
          excuseByTuteeId.set(execId, e);
        }
        const resolvedRows = [];
        const inlineDecisions: {
          excuse: (typeof cohortExcuses)[number];
          decision: "APPROVED" | "REJECTED";
        }[] = [];
        const presentPendingExcuses: (typeof cohortExcuses)[number][] = [];
        const presentEffectiveExcuses: (typeof cohortExcuses)[number][] = [];
        for (const row of tuteeRows) {
          const excuse =
            excuseByTuteeId.get(row.tuteeId) ??
            excuseByTuteeId.get(
              await executionParticipantId(tx, "TUTEE", row.tuteeId),
            );
          const excuseStatus = excuse?.status;
          if (row.status === "EXCUSED_ABSENT") {
            if (
              !excuse ||
              (!isEffectiveTuteeExcuse(excuseStatus) &&
                excuseStatus !== "PENDING_TUTOR")
            ) {
              throw new TRPCError({
                code: "BAD_REQUEST",
                message:
                  "Excused absences must be submitted by the tutee before attendance is recorded.",
              });
            }
            if (excuseStatus === "PENDING_TUTOR") {
              inlineDecisions.push({ excuse, decision: "APPROVED" });
            }
            resolvedRows.push({
              ...row,
              absenceReason: excuse.reason,
            });
          } else if (row.status === "UNEXCUSED_ABSENT") {
            if (isEffectiveTuteeExcuse(excuseStatus)) {
              throw new TRPCError({
                code: "BAD_REQUEST",
                message:
                  "This tutee's absence is already excused. Keep it as Excused Absent or mark Present if they attended.",
              });
            }
            if (excuse && excuseStatus === "PENDING_TUTOR") {
              inlineDecisions.push({ excuse, decision: "REJECTED" });
            }
            resolvedRows.push(row);
          } else {
            if (excuse && excuseStatus === "PENDING_TUTOR") {
              presentPendingExcuses.push(excuse);
            } else if (excuse && isEffectiveTuteeExcuse(excuseStatus)) {
              presentEffectiveExcuses.push(excuse);
            }
            resolvedRows.push(row);
          }
        }
        effectiveTuteeRows = resolvedRows;
        if (!holdConsequences && presentPendingExcuses.length > 0) {
          const settledAt = new Date();
          for (const excuse of presentPendingExcuses) {
            await tx.sessionTuteeExcuse.update({
              where: { id: excuse.id },
              data: {
                status: "CANCELLED",
                cancelledAt: settledAt,
                version: { increment: 1 },
              },
            });
          }
        }
        if (!holdConsequences && presentEffectiveExcuses.length > 0) {
          const attendedAt = new Date();
          for (const excuse of presentEffectiveExcuses) {
            const execTuteeId =
              execTuteeBySource.get(excuse.tuteeId) ??
              (await executionParticipantId(tx, "TUTEE", excuse.tuteeId));
            await reconcileExcuseAutoRedCardOnRevocation(tx, {
              tuteeId: execTuteeId,
              revokedExcuseId: excuse.id,
              reason: "Tutee attended session.",
              now: attendedAt,
              excludeCohortId: plannedContext.cohortId,
              notifiedRemovalReviewTuteeIds,
            });
          }
        }
        if (!holdConsequences && inlineDecisions.length > 0) {
          const decidedAt = new Date();
          const tz = await getProgramTimeZone(tx);
          for (const { excuse, decision } of inlineDecisions) {
            await tx.sessionTuteeExcuse.update({
              where: { id: excuse.id },
              data: {
                status: decision,
                reviewedAt: decidedAt,
                reviewedById: session.user.id,
                version: { increment: 1 },
              },
            });
            const execTuteeId =
              execTuteeBySource.get(excuse.tuteeId) ??
              (await executionParticipantId(tx, "TUTEE", excuse.tuteeId));
            const pinnedTuteeId = pinnedTuteeBySource.get(excuse.tuteeId);
            const subjectTuteeIds = [
              ...new Set([
                excuse.tuteeId,
                execTuteeId,
                ...(pinnedTuteeId ? [pinnedTuteeId] : []),
                ...(await executionSourceIds(tx, "TUTEE", execTuteeId)),
              ]),
            ];
            const subjects =
              filterPlanSubjectsForTutees(
                excuse.cohort.plan.assignments,
                subjectTuteeIds,
                excuse.cohort.plan.continuationMembers,
                excuse.cohort.startsAt,
              ).join(" + ") || "Tutoring";
            const whenEn = notificationInstant(excuse.cohort.startsAt, tz, "en");
            const whenZh = notificationInstant(excuse.cohort.startsAt, tz, "zh");
            const recipients = await notificationTuteeRecipients(tx, [
              ...new Set([excuse.tuteeId, execTuteeId]),
            ]);
            const recipientUserIds = [
              ...new Set(recipients.map((recipient) => recipient.user.id)),
            ];
            if (recipientUserIds.length > 0) {
              const event =
                decision === "APPROVED"
                  ? "tutee_excuse_approved"
                  : "tutee_excuse_rejected";
              await notifyUsers(
                recipientUserIds,
                {
                  ...notificationInAppEvent(event, undefined, {
                    en:
                      decision === "APPROVED"
                        ? `Your late absence excuse for ${subjects} on ${whenEn} was approved.`
                        : `Your late absence excuse for ${subjects} on ${whenEn} was declined by your tutor.`,
                    zh:
                      decision === "APPROVED"
                        ? `你提交的 ${whenZh} ${subjects} 辅导逾期请假已获辅导伙伴批准。`
                        : `你提交的 ${whenZh} ${subjects} 辅导逾期请假未被辅导伙伴批准。`,
                  }),
                  title:
                    decision === "APPROVED"
                      ? "Absence excuse approved"
                      : "Absence excuse declined",
                  body:
                    decision === "APPROVED"
                      ? `Your late excuse for ${subjects} was approved.`
                      : `Your late excuse for ${subjects} was declined.`,
                  link: `/student?view=schedule#session-${plannedContext.cohortId}`,
                },
                tx,
              );
            }
            if (decision === "APPROVED") {
              const cardOutcome = await maybeAwardExcuseRedCard(tx, {
                excuseId: excuse.id,
                cohortId: plannedContext.cohortId,
                tuteeId: execTuteeId,
                subjectLabel: subjects,
                now: decidedAt,
                deferRemovalSync: true,
              });
              if (cardOutcome.redCardAwarded) {
                excuseAutoRedSyncTuteeIds.push(cardOutcome.canonicalTuteeId);
              }
            }
          }
        }
      }
      const sessionIds: string[] = [];
      let primaryId = "";
      for (const [i, p] of activeOrdered.entries()) {
        const isPrimary = i === 0;
        const roster = rosterByPairing.get(p.id) ?? new Set<string>();
        const rows = effectiveTuteeRows.filter(
          (t) =>
            roster.has(t.tuteeId) || (isPrimary && !unionRoster.has(t.tuteeId)),
        );
        // The block's clock time counts once — on the primary session. Siblings carry 0 hours.
        // Sessions submitted with review warnings are auto-marked null pending admin review.
        const created = await tx.session.create({
          data: {
            pairingId: p.id,
            submissionKey: isPrimary ? submissionKey : null,
            submissionPayloadHash: isPrimary ? submissionPayloadHash : null,
            // A merged block ran at the primary pairing's time, so every sibling retains that
            // same slot. This keeps the whole block together when an admin later edits it.
            timeSlotId: plannedContext ? null : primary.timeSlotId,
            planningCohortId: plannedContext?.cohortId,
            tutorId,
            date: input.date,
            tutorStatus:
              input.tutorStatus === "TUTOR_ABSENT"
                ? "TUTOR_ABSENT"
                : plannedContext
                  ? plannedContext.kind === "EXTRA"
                    ? "EXTRA"
                    : plannedContext.rescheduled
                      ? "RESCHEDULED"
                      : "PRESENT"
                  : input.tutorStatus,
            tutorAbsentReason:
              input.tutorStatus === "TUTOR_ABSENT"
                ? (input.tutorAbsentReason?.trim() ?? null)
                : null,
            startMin,
            endMin,
            ...ratings,
            comments: input.comments,
            month: computed.month,
            // Program period this session counts toward (from the pairing's term).
            schoolYear: p.term.schoolYear,
            quarter: p.term.quarter,
            durationMin: computed.durationMin,
            shFactor: isPrimary && !triggerReview ? computed.shFactor : 0,
            shCount: isPrimary && !triggerReview ? computed.shCount : 0,
            actualRoomId: resolvedActualRoomId,
            online,
            tutees: {
              create: rows.map((t) => ({
                tuteeId: t.tuteeId,
                status: t.status,
                absenceReason:
                  t.status === "EXCUSED_ABSENT"
                    ? (t.absenceReason?.trim() ?? null)
                    : null,
              })),
            },
          },
          select: { id: true },
        });
        if (isPrimary) primaryId = created.id;
        sessionIds.push(created.id);
      }

      // Link merged siblings under the primary session's id as the group key.
      if (plannedContext)
        await markSessionCohortRecorded(tx, plannedContext.cohortId);
      if (effectiveMerged) {
        await tx.session.updateMany({
          where: { id: { in: sessionIds } },
          data: { mergeGroupId: primaryId },
        });
      }

      // Disciplinary cards for the whole block, attached to the primary session and
      // de-duplicated by tutee (so a merged block can't double-card the same person):
      //  - tutor-requested -> PENDING (team rechecks), with the required reason;
      //  - auto-issued: each UNEXCUSED_ABSENT tutee -> RED (created VALID per policy).
      // Skip auto-issued absence cards when the tutor was absent or when an overlapping,
      // stale-cohort, or roster-mismatched submission is held for admin review so a
      // non-held, duplicate, or stale entry cannot card or expel a tutee before review.
      const autoRed = autoAbsenceCardTuteeIds({
        tutorStatus: input.tutorStatus,
        tutees: tuteeRows,
        overlappingReviewHold: holdConsequences,
      }).sort();
      const cardRows: {
        tuteeId: string;
        color: "YELLOW" | "RED";
        source: "TUTOR" | "AUTO";
        reason: string;
        reviewStatus: "PENDING" | "VALID";
        issuedByTutorId: string | null;
        sessionId: string;
      }[] = [
        ...cardRequests.map((c) => ({
          tuteeId: c.tuteeId,
          color: c.color,
          source: "TUTOR" as const,
          reason: c.reason,
          reviewStatus: "PENDING" as const,
          issuedByTutorId: tutorId,
          sessionId: primaryId,
        })),
        ...autoRed.map((tuteeId) => ({
          tuteeId,
          color: "RED" as const,
          source: "AUTO" as const,
          reason: "Unexcused absence (auto-issued).",
          reviewStatus: "VALID" as const,
          issuedByTutorId: tutorId,
          sessionId: primaryId,
        })),
      ];
      if (features.DISCIPLINE && cardRows.length > 0) {
        await tx.disciplinaryCard.createMany({ data: cardRows });
      }

      const result = {
        id: primaryId,
        month: computed.month,
        shCount: triggerReview ? 0 : computed.shCount,
      };

      // Tutor-requested cards need a team review — surface them for admins.
      if (features.DISCIPLINE && cardRequests.length > 0) {
        const cardPeople = await tx.tutee.findMany({
          where: { id: { in: cardRequests.map((card) => card.tuteeId) } },
          select: { id: true, englishName: true },
        });
        await notifyAdmins(
          {
            ...notificationInAppEvent(
              "attendance_cards_pending",
              {
                count: cardRequests.length,
              },
              {
                en: `${session.user.name ?? "Tutor"} requested ${cardRequests.length === 1 ? "1 discipline card" : `${cardRequests.length} discipline cards`} for ${primary.subject} (${input.date.toISOString().slice(0, 10)}): ${notificationList(cardRequests.map((card) => `${cardPeople.find((person) => person.id === card.tuteeId)?.englishName ?? "Tutee"} (${notificationCard(card.color, "en")})`))}.`,
                zh: `${session.user.name ?? "辅导伙伴"} 为 ${input.date.toISOString().slice(0, 10)} 的 ${primary.subject} 辅导申请了 ${cardRequests.length} 张纪律卡：${notificationList(cardRequests.map((card) => `${cardPeople.find((person) => person.id === card.tuteeId)?.englishName ?? "学习伙伴"}（${notificationCard(card.color, "zh")}）`))}。`,
              },
            ),
            title: "Discipline cards to review",
            body: `${cardRequests.length} card(s) submitted with an attendance survey.`,
            link: "/admin/discipline",
          },
          undefined,
          tx,
        );
      }

      // Auto-issued (VALID) red cards for unexcused absences can push a tutee over the removal
      // threshold — reconcile their punishment-removal request. (Tutor-requested cards stay
      // PENDING, so they don't count until reviewed.)
      // syncPunishmentRemoval removes immediately and notifies the tutor + admins itself.
      if (
        features.DISCIPLINE &&
        (autoRed.length > 0 || excuseAutoRedSyncTuteeIds.length > 0)
      ) {
        const syncTuteeIds = [
          ...new Set([
            ...autoRed.map((id) => executionByRawTuteeId.get(id) ?? id),
            ...excuseAutoRedSyncTuteeIds,
          ]),
        ].sort();
        for (const tuteeId of syncTuteeIds) {
          await syncPunishmentRemoval(tx, tuteeId, {
            prelockedProfiles: true,
          });
        }
      }

      // When review warnings triggered (>= 5 min, non-held warnings, or any overlap),
      // create a PENDING SessionFlag (expected: -1; observed: -2 for overlapping holds,
      // -1 otherwise) with hours held at 0 and notify both admins and the submitting tutor.
      if (triggerReview) {
        const codes = [...warnings];
        const formatReason = (
          code: AttendanceSubmissionWarning,
          lang: "en" | "zh",
        ) => {
          if (code === "overlapping_attendance" && overlapDetail) {
            return lang === "en"
              ? `overlaps ${overlapDetail}`
              : `与 ${overlapDetail} 时段重叠`;
          }
          return ATTENDANCE_WARNING_LABELS[code][lang];
        };
        const enReasons = notificationList(
          codes.map((code) => formatReason(code, "en")),
        );
        const zhReasons = notificationList(
          codes.map((code) => formatReason(code, "zh")),
        );
        const slotText = `${dateKey} ${minToHm(startMin)}–${minToHm(endMin)}`;
        await tx.sessionFlag.create({
          data: {
            sessionId: primaryId,
            tutorId,
            // observed: -2 marks an overlapping submission hold and -3 marks a
            // stale-cohort/roster-mismatch consequence hold structurally so custom
            // admin decisionNotes (on PENALIZE/WARN/ESCALATE) cannot erase hold status
            // while keeping expected: -1 compatible with all submission-warning contracts.
            expected: -1,
            observed: overlappingReviewHold ? -2 : holdConsequences ? -3 : -1,
            decisionNote: `Attendance review warnings: ${enReasons}.`,
          },
        });
        await notifyAdmins(
          {
            ...notificationInAppEvent("attendance_review_warning", undefined, {
              en: `${session.user.name ?? "Tutor"} submitted attendance for ${primary.subject} (${slotText}) with review warnings (${enReasons}). Service hours were set to 0 pending admin review.`,
              zh: `${session.user.name ?? "辅导伙伴"} 提交了 ${slotText} 的 ${primary.subject} 出勤记录，存在需核对情况（${zhReasons}）。该次辅导服务时长已暂记为 0，等待管理员审核。`,
            }),
            title: "Attendance pending review",
            body: `${session.user.name ?? "Tutor"} (${primary.subject}, ${slotText}): ${enReasons}. Hours held at 0 pending review.`,
            link: "/admin/session-flags",
          },
          undefined,
          tx,
        );
        await notifyUsers(
          [session.user.id],
          {
            ...notificationInAppEvent("attendance_review_warning", undefined, {
              en: `Your attendance for ${primary.subject} (${slotText}) was submitted with warnings (${enReasons}). Its service hours are currently 0 pending admin review.`,
              zh: `你提交的 ${slotText} ${primary.subject} 出勤记录存在需核对情况（${zhReasons}）。该次辅导服务时长目前暂记为 0，等待管理员审核。`,
            }),
            title: "Attendance pending admin review",
            body: `${primary.subject} (${slotText}): ${enReasons}. Hours are held at 0 pending review.`,
            link: "/dashboard#tutor-history",
          },
          tx,
        );
      }

      // Attendance surveys allow multiple sessions in the same room at the same time
      // and are unrestricted by recurring room bans or slot allowlists.
      // Validate this entry against any crew patrol of the same room/time (raises a flag if the
      // crew saw fewer students than were marked present). Preserves submission-warning flags.
      await syncSessionFlag(tx, result.id);

      return result;
    },
    { timeout: 15000 },
  );
}
