import {
  activePairingRosterWhere,
  assertOperationalPairing,
  executionAssignments,
  executionParticipantId,
  executionSourceIds,
  executionSourceIdsBatch,
  supersededPairingIds,
} from "~/server/participant-execution";
import { consolidateSessionBlocks } from "~/lib/session-blocks";
import {
  sessionAttendanceContext,
  markSessionCohortRecorded,
  lockSessionPlanning,
  materializePreCutoverPlansForPairings,
  type AttendanceSubmissionWarning,
} from "~/server/session-planning";
import {
  assignmentRoster,
  UNUSUAL_SESSION_DURATION_MAX_MIN,
  nextRecurringEffectiveDate,
} from "~/lib/session-planning";
import { minToHm } from "~/lib/time";
import {
  lockTutorContinuationRequests,
  reconcileTutorContinuations,
} from "~/server/student-continuation-assignment";
import { approveQualification, lockCatalogue } from "~/server/qualifications";
import { normalizeEmailLocale } from "~/lib/email-locale";
import { emailSender, isEmailDeliveryAvailable } from "~/server/email/sender";
import { interviewScheduledEmailCopy } from "~/server/email/direct-email-copy";
import {
  notificationList,
  notificationCard,
  notificationInstant,
} from "~/lib/notification-facts";
import { notificationInAppEvent } from "~/lib/notification-details";
import {
  isInterviewChairRole,
  isInterviewRejectionProposalChairRole,
} from "~/lib/interview-chair";
import {
  meetingPeriodInput,
  meetingPeriodContext,
  meetingPeriods,
  meetingPeriodsOverlap,
  meetingScope,
  recordedMeetingPeriod,
} from "~/server/meeting-periods";
import {
  INTERVIEW_HOURS_REASON,
  interviewHoursId,
  interviewServiceInput,
  interviewHourRows,
  sameInterviewCompletionEvidence,
  recordInterviewApprovalService,
} from "~/server/interview-hours";
import { optionalPersonNameFields } from "~/lib/person-name";
import {
  saveWorkloadPreference,
  tutorWorkloads,
  workloadPreferenceInput,
} from "~/server/tutor-workload";
import { programRoomOrder } from "~/server/room-order";
import {
  assertRequestProcessable,
  lockApplicationReview,
} from "~/server/request-invalidity";
import { lockTuteeReviewsInOrder } from "~/server/request-review";
import { lockUsernameNamespace } from "~/server/auth/username";
import { MAX_CODE_ATTEMPTS } from "~/server/auth/registration";
import { requireParticipantSourceParticipation } from "~/server/participant-source-restrictions";
import { requireSchoolParticipation } from "~/server/school-departure";
import { requireAcademicConfirmation } from "~/server/academics";
import { INTERVIEW_CHAIR_POLICY_REQUIRED_ERROR } from "~/lib/policy-evidence";
import { accountHistoryIds } from "~/server/account-history";
import {
  lockAccountProfile,
  updateAccountProfile,
} from "~/server/account-profile";
import { requestMembership, recallMembership } from "~/server/membership";
import {
  afterCommitDatabase,
  approvalScope,
  databaseScope,
  deferUntilCommit,
} from "~/server/db-scope";
import { lockPolicy, requirePolicy } from "~/server/policy-acceptance";
import { validateInterviewDecision } from "~/server/interviews";
import { reconcileMeetingHours } from "~/server/meeting-hours";
import {
  meetingForTutorExcuse,
  selfMeetingExcuseIds,
  staffMeetingAttendanceConflict,
} from "~/server/meeting-excuse";
import { TRPCError } from "@trpc/server";
import { getProgramTimeZone } from "~/server/program/time-zone";
import { getProgramTimingSettings } from "~/server/program/timing-settings";
import {
  isEffectiveTuteeExcuse,
} from "~/lib/tutee-excuse";
import { optOutCooldownMs } from "~/lib/program-timing";
import {
  filterPlanSubjectsForTutees,
  maybeAwardExcuseRedCard,
  reconcileExcuseAutoRedCardOnRevocation,
} from "~/server/session-planning/tutee-excuse";
import { notificationTuteeRecipients } from "~/server/session-planning/notification-recipients";
import { parseProgramDateTime, programDateKey } from "~/lib/program-time";
import { readRegularTutoringPausedAt } from "~/server/program/calendar-policy-history";
import { z } from "zod";
import { roomReference } from "~/lib/room-reference";
import { announcementVisibility } from "~/lib/announcement-recipients";
import { createHash } from "node:crypto";
import { inTransaction, lockEntity, safeErrorMeta } from "~/server/transactions";
import { lockAttendanceSchedule } from "~/server/attendance-schedule";

import {
  activeTutorProcedure,
  createTRPCRouter,
  protectedProcedure,
  tutorProcedure,
} from "~/server/api/trpc";
import { cleanServiceHoursSum, computeSessionHours } from "~/lib/service-hours";
import {
  autoAbsenceCardTuteeIds,
  isNoActualSession,
  resolvePlannedSessionDurationMin,
} from "~/lib/attendance-submission";
import { semesterQuarters } from "~/lib/period";
import {
  getActivePeriodOrNull,
  getActiveSemesterPatrolScope,
} from "~/server/period";
import {
  reconcileApplicationPrelocked,
  resolveApplicationReconcileProfileLockIds,
} from "~/server/tutors/application-status";
import { lockAccountProfilesWithActors } from "~/server/account-profile-lock";
import {
  beginAdmissionRecoveryCapture,
  finishAdmissionRecoveryCapture,
} from "~/server/recovery/capture";
import {
  notifyAdmins,
  notifyTutors,
  notifyUsers,
} from "~/server/notifications/create";
import { withRecoveryDeliverySource } from "~/server/recovery/delivery-effects";
import {
  changePasswordInput,
  changeSelfPassword,
  requestPasswordChangeCodeInput,
  requestSelfPasswordChangeCode,
} from "~/server/auth/password-change";
import { getFeatures, assertFeatureEnabled } from "~/server/program/features";
import {
  finalizeDueOptOuts,
  syncPunishmentRemoval,
} from "~/server/discipline/removal";
import { planAttendanceSubmissionDisciplineLocks } from "~/server/discipline/attendance-lock-plan";
import { resolveAndLockTuteeProfiles } from "~/server/corrections/card";
import { standingFromCounts } from "~/lib/discipline";
import { syncSessionFlag } from "~/server/crew/flags";
import { expectedUpdatedAt, staleConflict } from "~/server/concurrency";
import { lockPlannedRoomSchedule } from "~/server/room-bookings";
import {
  allocateAndPersistRoomUnit,
  assertRoomVersion,
  roomUnitInclude,
  roomUnitMembers,
} from "~/server/room-allocation";
import { pairingGroupEligibility } from "~/lib/pairing-group-eligibility";
import { pairingEntries } from "~/lib/pairing-groups";
import { canExcusePersonalMeeting } from "~/lib/personal-schedule";

const TUTOR_STATUS = [
  "PRESENT",
  "RESCHEDULED",
  "EXTRA",
  "TUTOR_ABSENT",
] as const;
const TUTEE_STATUS = ["PRESENT", "EXCUSED_ABSENT", "UNEXCUSED_ABSENT"] as const;

const rating = z.number().int().min(1).max(5).optional();
const ATTENDANCE_WARNING_LABELS: Record<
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

const RATING_KEYS = [
  "ratingPreparedness",
  "ratingParticipation",
  "ratingUnderstanding",
  "ratingBehavior",
  "ratingProgress",
] as const;
const monthInput = z
  .string()
  .regex(/^\d{4}-(0[1-9]|1[0-2])$/)
  .optional();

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

/**
 * Project one `tutor.myInterviews` row with least-privilege privacy masking:
 * - Active participating tutors (`tutor.status === "ACTIVE" && portalAccess.canParticipate`)
 *   keep active interview details on valid records; applicant contact email is still masked
 *   on invalidated or closed (`ACCEPTED`/`REJECTED`/`RECALLED`) historical records, and
 *   invalidated records mask private applicant academic/qualification/commentary fields.
 * - Inactive (`OPTED_OUT`, `GRADUATED`, `TRANSFERRED`, `ARCHIVED`, `PENDING`) or departed
 *   callers receive `canChair: false` and masked applicant `email`, `subjectIntents[].grade`,
 *   `qualificationReason`, other panelists' `votes[].comment`, and `decisionComment`, while
 *   retaining read-only historical summaries and their own authored vote.
 */
export function projectTutorInterviewPrivacy<
  TSubjectIntent extends { grade: string | null },
  TVote extends { tutorId: string; comment: string | null },
>(params: {
  activeTutor: boolean;
  myTutorId: string;
  role: string;
  isHead: boolean;
  isInvalid: boolean;
  status: string;
  email: string;
  qualificationReason: string | null;
  decisionComment: string | null;
  subjectIntents: readonly TSubjectIntent[];
  votes: readonly TVote[];
}) {
  const isOpen = params.status === "PENDING" || params.status === "INTERVIEW";
  const canViewContact = params.activeTutor && !params.isInvalid && isOpen;
  const canViewDetails = params.activeTutor && !params.isInvalid;
  return {
    canChair:
      params.activeTutor && params.isHead && isInterviewChairRole(params.role),
    email: canViewContact ? params.email : null,
    qualificationReason: canViewDetails ? params.qualificationReason : null,
    decisionComment: canViewDetails ? params.decisionComment : null,
    subjectIntents: canViewDetails
      ? [...params.subjectIntents]
      : params.subjectIntents.map((intent) => ({ ...intent, grade: null })),
    votes: canViewDetails
      ? [...params.votes]
      : params.votes.map((vote) => ({
          ...vote,
          comment: vote.tutorId === params.myTutorId ? vote.comment : null,
        })),
  };
}

/** Re-verify live active-tutor participation after acquiring Tier 3–4 account locks. */
async function assertLiveActiveTutor(
  tx: Parameters<typeof requirePolicy>[0],
  userId: string,
  tutorId: string,
): Promise<string> {
  const account = await tx.user.findUnique({
    where: { id: userId },
    select: {
      role: true,
      tutorId: true,
      tutorAccessRevoked: true,
      suspendedAt: true,
      mergedIntoId: true,
      recoveryVoidedAt: true,
      schoolDeparture: { select: { reason: true } },
      tutor: { select: { status: true } },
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
    account.schoolDeparture?.reason ||
    account.tutor?.status !== "ACTIVE"
  ) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "This action requires an active tutor account.",
    });
  }
  return account.tutorId;
}

/** Collect all active-term co-tutee IDs linked to any of the candidate tutees so
 * multi-tutee `syncPunishmentRemoval` iterations never acquire `student-survey:*`
 * or `tutee:*` after an earlier iteration holds `Tutee FOR UPDATE`. */
async function activePairingCoTuteeIds(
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

export const tutorRouter = createTRPCRouter({
  workloadPreference: tutorProcedure.query(async ({ ctx }) => {
    const workload = await tutorWorkloads(ctx.db, ctx.session.tutorId);
    const own = workload.tutors[0];
    return own
      ? {
          ...own,
          canEdit: own.status === "ACTIVE" && ctx.portalAccess.canParticipate,
        }
      : null;
  }),
  setWorkloadPreference: activeTutorProcedure
    .input(workloadPreferenceInput)
    .mutation(({ ctx, input }) =>
      saveWorkloadPreference(
        ctx.db,
        ctx.session.user.id,
        ctx.session.tutorId,
        input,
        { requireTutorPolicy: true },
      ),
    ),
  /** The signed-in tutor's *current* pairings (active program period), with tutees/room/term. */
  myPairings: tutorProcedure.query(async ({ ctx }) => {
    const superseded = await supersededPairingIds(ctx.db);
    return ctx.db.pairing.findMany({
      where: {
        id: { notIn: superseded },
        tutorId: ctx.session.tutorId,
        term: { active: true },
        ...activePairingRosterWhere(superseded),
      },
      orderBy: [{ dayOfWeek: "asc" }, { startMin: "asc" }],
      include: {
        room: true,
        term: true,
        timeSlot: true,
        group: { select: { primaryPairingId: true } },
        // Removed (INACTIVE) tutees drop off the roster immediately — only show current ones.
        tutees: {
          where: { tutee: { status: { not: "INACTIVE" } } },
          include: {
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
  }),

  /**
   * Disciplinary standing for each of the caller's active-term tutees — the 6-slot meter data
   * plus a reason-free card timeline (color / valid-or-pending / date). **Card reasons are
   * intentionally never returned to tutors** — only the count/standing is visible on their side.
   * Drives the meter in the attendance form and the punishment-history section.
   */
  myTuteeDiscipline: tutorProcedure.query(async ({ ctx }) => {
    if (!ctx.portalAccess.canParticipate) return [];
    const callerTutor = await ctx.db.tutor.findUnique({
      where: { id: ctx.session.tutorId },
      select: { status: true },
    });
    if (callerTutor?.status !== "ACTIVE") return [];
    const superseded = await supersededPairingIds(ctx.db);
    const pairings = await ctx.db.pairing.findMany({
      where: {
        id: { notIn: superseded },
        tutorId: ctx.session.tutorId,
        term: { active: true },
        ...activePairingRosterWhere(superseded),
      },
      select: {
        tutees: {
          where: { tutee: { status: { not: "INACTIVE" } } },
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
    });
    // Current roster identity only; immutable session/audit name evidence stays raw.
    const names = new Map<string, { name: string; username: string | null }>();
    for (const p of pairings) {
      for (const x of p.tutees)
        names.set(x.tuteeId, {
          name: x.tutee.englishName,
          username: x.tutee.user?.username ?? null,
        });
    }
    const tuteeIds = [...names.keys()];
    if (tuteeIds.length === 0) return [];

    const cardSources = new Map<string, string>();
    const sourcesByTarget = await executionSourceIdsBatch(
      ctx.db,
      "TUTEE",
      tuteeIds,
    );
    for (const tuteeId of tuteeIds) {
      for (const sourceId of sourcesByTarget.get(tuteeId) ?? [tuteeId]) {
        cardSources.set(sourceId, tuteeId);
      }
    }
    // VALID + PENDING cards remain on their original source, but follow current execution standing.
    const cards = await ctx.db.disciplinaryCard.findMany({
      where: {
        tuteeId: { in: [...cardSources.keys()] },
        reviewStatus: { in: ["VALID", "PENDING"] },
      },
      orderBy: { createdAt: "desc" },
      select: {
        id: true,
        tuteeId: true,
        color: true,
        reviewStatus: true,
        createdAt: true,
        session: { select: { date: true } },
      },
    });

    const byTutee = new Map<string, typeof cards>();
    for (const c of cards) {
      const targetId = cardSources.get(c.tuteeId) ?? c.tuteeId;
      const list = byTutee.get(targetId) ?? [];
      list.push(c);
      byTutee.set(targetId, list);
    }

    return tuteeIds
      .map((id) => {
        const list = byTutee.get(id) ?? [];
        const counts = {
          validYellow: 0,
          validRed: 0,
          pendingYellow: 0,
          pendingRed: 0,
        };
        for (const c of list) {
          if (c.reviewStatus === "VALID") {
            if (c.color === "YELLOW") counts.validYellow++;
            else counts.validRed++;
          } else {
            if (c.color === "YELLOW") counts.pendingYellow++;
            else counts.pendingRed++;
          }
        }
        const standing = standingFromCounts(counts);
        return {
          tuteeId: id,
          englishName: names.get(id)?.name ?? "",
          username: names.get(id)?.username ?? null,
          validYellow: standing.validYellow,
          validRed: standing.validRed,
          pendingCount: counts.pendingYellow + counts.pendingRed,
          effectiveReds: standing.effectiveReds,
          removalPending: standing.removalPending,
          cards: list.map((c) => ({
            id: c.id,
            color: c.color,
            reviewStatus: c.reviewStatus,
            date: c.session?.date ?? c.createdAt,
          })),
        };
      })
      .sort(
        (a, b) =>
          b.effectiveReds - a.effectiveReds ||
          a.englishName.localeCompare(b.englishName),
      );
  }),

  /** Rooms catalogue (id + name) — for the "room used" picker on the attendance form. */
  rooms: tutorProcedure.query(({ ctx }) =>
    ctx.db.room.findMany({
      orderBy: [...programRoomOrder],
      select: { id: true, name: true },
    }),
  ),

  /** The signed-in tutor's current-semester crew patrol tally (separate from tutoring hours). Zero if not crew. */
  myCrew: tutorProcedure.query(async ({ ctx }) => {
    const [me, scope] = await Promise.all([
      ctx.db.user.findUnique({
        where: { id: ctx.session.user.id },
        select: { crewStatus: true },
      }),
      getActiveSemesterPatrolScope(ctx.db),
    ]);
    if (!me?.crewStatus) return { isCrew: false, patrols: 0, hours: 0 };
    if (!scope) return { isCrew: true, patrols: 0, hours: 0 };
    const agg = await ctx.db.patrol.aggregate({
      where: {
        crewUserId: {
          in: await accountHistoryIds(ctx.db, ctx.session.user.id),
        },
        termId: { in: scope.termIds },
      },
      _sum: { hours: true },
      _count: { _all: true },
    });
    return {
      isCrew: true,
      patrols: agg._count._all,
      hours: agg._sum.hours ?? 0,
    };
  }),

  /** The signed-in tutor's attendance submissions (optionally filtered by month). */
  mySessions: tutorProcedure
    .input(z.object({ month: monthInput }).optional())
    .query(async ({ ctx, input }) => {
      const rows = await ctx.db.session.findMany({
        where: {
          tutorId: ctx.session.tutorId,
          ...(input?.month ? { month: input.month } : {}),
        },
        orderBy: [{ date: "desc" }, { createdAt: "desc" }, { id: "asc" }],
        include: {
          pairing: { select: { subject: true } },
          tutees: { include: { tutee: { select: { englishName: true } } } },
        },
      });
      return consolidateSessionBlocks(rows);
    }),

  /**
   * Live service-hour total for the signed-in tutor, scoped to the **current semester** (hours
   * accumulate across the semester's two quarters and reset when a new semester begins):
   *   SUM(shCount) - PUNISHMENT adjustments + EXTRA adjustments.
   */
  myMonthlyTotal: tutorProcedure.query(async ({ ctx }) => {
    const active = await getActivePeriodOrNull(ctx.db);
    if (!active) {
      return {
        periodLabel: null,
        schoolYear: null,
        semester: null,
        earned: 0,
        punishments: 0,
        extras: 0,
        total: 0,
      };
    }
    const where = {
      tutorId: ctx.session.tutorId,
      schoolYear: active.schoolYear,
      quarter: { in: semesterQuarters(active.semester) },
    };

    const [sessionAgg, adjustments] = await Promise.all([
      ctx.db.session.aggregate({ where, _sum: { shCount: true } }),
      ctx.db.serviceHourAdjustment.findMany({
        where,
        select: { type: true, amount: true },
      }),
    ]);

    const earned = cleanServiceHoursSum(sessionAgg._sum.shCount ?? 0);
    const punishments = cleanServiceHoursSum(
      adjustments
        .filter((a) => a.type === "PUNISHMENT")
        .reduce((sum, a) => sum + a.amount, 0),
    );
    const extras = cleanServiceHoursSum(
      adjustments
        .filter((a) => a.type === "EXTRA")
        .reduce((sum, a) => sum + a.amount, 0),
    );

    return {
      periodLabel: `${active.schoolYear} ${active.semester}`,
      schoolYear: active.schoolYear,
      semester: active.semester,
      earned,
      punishments,
      extras,
      total: cleanServiceHoursSum(earned - punishments + extras),
    };
  }),

  /**
   * Read-only pre-check run before submitting attendance so the tutor sees a confirmation
   * popup for any review warnings (e.g. overlapping session, unusually long duration,
   * roster/schedule drift, missing room) and can choose Edit or Submit.
   * Sessions shorter than 5 minutes do not trigger review warnings.
   */
  checkAttendanceWarnings: activeTutorProcedure
    .input(
      z.object({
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
      }),
    )
    .query(async ({ ctx, input }) => {
      const tutorId = ctx.session.tutorId;
      const dateKey = input.date.toISOString().slice(0, 10);
      const result: { code: AttendanceSubmissionWarning; detail?: string }[] =
        [];
      const seen = new Set<AttendanceSubmissionWarning>();
      const addWarning = (
        code: AttendanceSubmissionWarning,
        detail?: string,
      ) => {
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
            ctx.db,
            { id: ctx.session.user.id, tutorId },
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
        ...new Set(
          plannedContext?.pairingIds ?? input.mergePairingIds ?? [],
        ),
      ].filter((id) => id !== input.pairingId);
      const allPairingIds = [input.pairingId, ...mergeIds];
      const currentMembers = await ctx.db.pairing.findMany({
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

      if (!noActualSession && endMin - startMin > UNUSUAL_SESSION_DURATION_MAX_MIN) {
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
        const exists = await ctx.db.room.findUnique({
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
      const overlapping = await ctx.db.session.findFirst({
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
    }),

  /**
   * Submit one attendance record. Service hours are computed server-side and stored on the row.
   * Row-scoped: the pairing must belong to the caller, and every selected tutee must be on
   * that pairing's roster.
   */
  submitAttendance: activeTutorProcedure
    .input(
      z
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
          if (
            val.tutorStatus === "TUTOR_ABSENT" &&
            !val.tutorAbsentReason?.trim()
          ) {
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
        }),
    )
    .mutation(async ({ ctx, input }) => {
      const tutorId = ctx.session.tutorId;
      const warnings = new Set<AttendanceSubmissionWarning>();
      // Attendance dates are school calendar dates stored at UTC midnight. Block dates
      // before the planned session date; allow from 00:00 once the session's day begins.
      const schoolToday = programDateKey(
        new Date(),
        await getProgramTimeZone(ctx.db),
      );
      if (input.date.toISOString().slice(0, 10) > schoolToday) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Attendance cannot be submitted for a future school date.",
        });
      }
      // Dated attendance derives its subject set from the immutable lesson snapshot.
      // A split cohort can contain only part of a recurring pairing's roster.
      const executedPlanIds = input.cohortId ? (await ctx.db.sessionPlanExecution.findMany({ where: { tutorId }, select: { planId: true } })).map((row) => row.planId) : [];
      const planned = input.cohortId
        ? await ctx.db.sessionPlanCohort.findFirst({
            where: { id: input.cohortId, plan: { OR: [{ tutorId }, { id: { in: executedPlanIds } }] } },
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
      const execution = planned ? await ctx.db.sessionPlanExecution.findUnique({ where: { planId: planned.planId } }) : null;
      if (execution && plannedAssignments) {
        const pairingMap = new Map(executionAssignments.parse(execution.assignments).map((row) => [row.sourcePairingId, row.targetPairingId]));
        for (const assignment of plannedAssignments) assignment.pairingId = pairingMap.get(assignment.pairingId) ?? assignment.pairingId;
      }
      if (
        planned &&
        (!plannedAssignments?.some(
          (row) => row.pairingId === input.pairingId,
        ) ||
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
      const found = await ctx.db.pairing.findMany({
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

      return ctx.db.$transaction(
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
          const initialDisciplinePlan =
            planAttendanceSubmissionDisciplineLocks({
              actorUserId: ctx.session.user.id,
              disciplineEnabled: features.DISCIPLINE,
              tutorStatus: input.tutorStatus,
              tutees: tuteeRows,
              excusedAutoRedTuteeIds,
            });
          const executionByRawTuteeId = new Map<string, string>();
          let prelockedTuteeIds: string[] = [];
          if (initialDisciplinePlan.needsDisciplinePrelock) {
            if (
              typeof tx.participantConsolidation?.findUnique === "function"
            ) {
              for (const rawId of initialDisciplinePlan.candidateAutoRedTuteeIds) {
                executionByRawTuteeId.set(
                  rawId,
                  await executionParticipantId(tx, "TUTEE", rawId),
                );
              }
            }
            const prelocked = await resolveAndLockTuteeProfiles(
              tx,
              ctx.session.user.id,
              initialDisciplinePlan.candidateAutoRedTuteeIds,
            );
            prelockedTuteeIds = prelocked.tuteeIds;
          } else {
            await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${ctx.session.user.id} FOR SHARE`;
          }
          await assertLiveActiveTutor(tx, ctx.session.user.id, tutorId);
          await lockPolicy(tx, "tutor-policy");
          await requirePolicy(tx, ctx.session.user.id, "tutor-policy");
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
            const coTuteeIds = await activePairingCoTuteeIds(
              tx,
              prelockedTuteeIds,
            );
            const scopePlan = planAttendanceSubmissionDisciplineLocks({
              actorUserId: ctx.session.user.id,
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
            const scheduledStartMin = noActualSession
              ? primary.startMin
              : startMin;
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
                { id: ctx.session.user.id, tutorId },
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
            (currentMembers.some(
              (member) => member.termId !== primary.termId,
            ) ||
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
          // Enforce tutee self-excuse rules: tutors cannot manually mark EXCUSED_ABSENT
          // without a tutee-submitted excuse, cannot overwrite an already-excused absence
          // to UNEXCUSED_ABSENT, and inline-resolve any PENDING_TUTOR late excuses.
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
          if (plannedContext && input.tutorStatus === "TUTOR_ABSENT") {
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
              const execId = await executionParticipantId(
                tx,
                "TUTEE",
                pinnedOrRaw,
              );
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
            if (presentPendingExcuses.length > 0) {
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
            if (presentEffectiveExcuses.length > 0) {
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
            if (inlineDecisions.length > 0) {
              const decidedAt = new Date();
              const tz = await getProgramTimeZone(tx);
              for (const { excuse, decision } of inlineDecisions) {
                await tx.sessionTuteeExcuse.update({
                  where: { id: excuse.id },
                  data: {
                    status: decision,
                    reviewedAt: decidedAt,
                    reviewedById: ctx.session.user.id,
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
                const whenEn = notificationInstant(
                  excuse.cohort.startsAt,
                  tz,
                  "en",
                );
                const whenZh = notificationInstant(
                  excuse.cohort.startsAt,
                  tz,
                  "zh",
                );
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
          // For sessions >= 5 minutes, non-held 00:00–00:00 records with non-time
          // warnings, or ANY overlapping attendance submission (regardless of duration),
          // auto-null service hours and pend admin review; non-overlapping held sessions
          // < 5 minutes do not warn admins (and already earn 0 hours).
          const { triggerReview, overlappingReviewHold } =
            shouldTriggerAttendanceReview({
              warnings,
              noActualSession,
              durationMin: computed.durationMin,
            });
          const sessionIds: string[] = [];
          let primaryId = "";
          for (const [i, p] of activeOrdered.entries()) {
            const isPrimary = i === 0;
            const roster = rosterByPairing.get(p.id) ?? new Set<string>();
            const rows = effectiveTuteeRows.filter(
              (t) => roster.has(t.tuteeId) || (isPrimary && !unionRoster.has(t.tuteeId)),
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
          // Skip auto-issued absence cards when the tutor was absent or when an overlapping
          // submission is held for review so a non-held or duplicate entry cannot card a tutee.
          const autoRed = autoAbsenceCardTuteeIds({
            tutorStatus: input.tutorStatus,
            tutees: tuteeRows,
            overlappingReviewHold,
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
                    en: `${ctx.session.user.name ?? "Tutor"} requested ${cardRequests.length === 1 ? "1 discipline card" : `${cardRequests.length} discipline cards`} for ${primary.subject} (${input.date.toISOString().slice(0, 10)}): ${notificationList(cardRequests.map((card) => `${cardPeople.find((person) => person.id === card.tuteeId)?.englishName ?? "Tutee"} (${notificationCard(card.color, "en")})`))}.`,
                    zh: `${ctx.session.user.name ?? "辅导伙伴"} 为 ${input.date.toISOString().slice(0, 10)} 的 ${primary.subject} 辅导申请了 ${cardRequests.length} 张纪律卡：${notificationList(cardRequests.map((card) => `${cardPeople.find((person) => person.id === card.tuteeId)?.englishName ?? "学习伙伴"}（${notificationCard(card.color, "zh")}）`))}。`,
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
          // create a PENDING SessionFlag (expected: -1, observed: -1) with hours held at 0
          // and notify both admins and the submitting tutor.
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
                expected: -1,
                observed: -1,
                decisionNote: `Attendance review warnings: ${enReasons}.`,
              },
            });
            await notifyAdmins(
              {
                ...notificationInAppEvent("attendance_review_warning", undefined, {
                  en: `${ctx.session.user.name ?? "Tutor"} submitted attendance for ${primary.subject} (${slotText}) with review warnings (${enReasons}). Service hours were set to 0 pending admin review.`,
                  zh: `${ctx.session.user.name ?? "辅导伙伴"} 提交了 ${slotText} 的 ${primary.subject} 出勤记录，存在需核对情况（${zhReasons}）。该次辅导服务时长已暂记为 0，等待管理员审核。`,
                }),
                title: "Attendance pending review",
                body: `${ctx.session.user.name ?? "Tutor"} (${primary.subject}, ${slotText}): ${enReasons}. Hours held at 0 pending review.`,
                link: "/admin/session-flags",
              },
              undefined,
              tx,
            );
            await notifyUsers(
              [ctx.session.user.id],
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
    }),

  // --------------------------------------------------------------------------
  // Availability: the tutor marks which catalog time slots they can teach.
  // Slots are reference-only; admins use them when assigning tutees/pairings.
  // --------------------------------------------------------------------------

  /** The active time-slot catalog plus the slot ids the signed-in tutor has selected. */
  myAvailability: tutorProcedure.query(async ({ ctx }) => {
    const [slots, selected, timeZone, calendarDays] = await Promise.all([
      ctx.db.timeSlot.findMany({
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
      ctx.db.tutorAvailability.findMany({
        where: { tutorId: ctx.session.tutorId },
        select: { slotId: true },
      }),
      getProgramTimeZone(ctx.db),
      ctx.db.schoolCalendarDay.findMany(),
    ]);
    const now = new Date();
    return {
      slots,
      selectedSlotIds: selected.map((s) => s.slotId),
      programToday: programDateKey(now, timeZone),
      nextEffectiveDate: nextRecurringEffectiveDate(now, timeZone, calendarDays),
    };
  }),

  /** Replace the signed-in tutor's availability with the given set of slot ids. */
  setAvailability: activeTutorProcedure
    .input(z.object({ slotIds: z.array(z.string().min(1)).max(200) }))
    .mutation(async ({ ctx, input }) => {
      const slotIds = [...new Set(input.slotIds)];
      return inTransaction(ctx.db, async (tx) => {
        // Continuation admission and release share these fences. Availability
        // cannot change between the tutee's final check and assignment commit.
        // Follow canonical lock order: program:period -> account-profile (username-namespace
        // -> account-profile:* -> User FOR UPDATE) -> policy:tutor-policy -> catalogue
        // -> session-planning -> continuation.
        await lockEntity(tx, "program:period");
        await lockAccountProfile(tx, ctx.session.user.id);
        const account = await tx.user.findUniqueOrThrow({
          where: { id: ctx.session.user.id },
        });
        const tutor = await tx.tutor.findUnique({
          where: { id: ctx.session.tutorId },
        });
        if (
          account.tutorId !== ctx.session.tutorId ||
          account.suspendedAt ||
          account.mergedIntoId ||
          account.recoveryVoidedAt ||
          account.tutorAccessRevoked ||
          account.role === "VIEWER" ||
          tutor?.status !== "ACTIVE"
        )
          throw new TRPCError({ code: "FORBIDDEN" });
        await requireSchoolParticipation(tx, account.id);
        await requireParticipantSourceParticipation(tx, "TUTOR", ctx.session.tutorId);
        await lockPolicy(tx, "tutor-policy");
        await requirePolicy(tx, ctx.session.user.id, "tutor-policy");
        await lockCatalogue(tx);
        await lockSessionPlanning(tx);
        await lockTutorContinuationRequests(tx, ctx.session.tutorId);
        const valid = await tx.timeSlot.findMany({
          where: { id: { in: slotIds }, active: true },
          select: { id: true },
        });
        const validIds = valid.map((slot) => slot.id);
        await tx.tutorAvailability.deleteMany({
          where: { tutorId: ctx.session.tutorId },
        });
        await tx.tutorAvailability.createMany({
          data: validIds.map((slotId) => ({
            tutorId: ctx.session.tutorId,
            slotId,
          })),
        });
        const reconciliation = await reconcileTutorContinuations(
          tx,
          ctx.session.tutorId,
          new Date(),
        );
        return {
          ok: true,
          count: validIds.length,
          released: reconciliation.released,
        };
      });
    }),

  /** The signed-in tutor's own domain record (used to gate the read-only inactive state). */
  me: tutorProcedure.query(async ({ ctx }) => {
    const [tutor, timing] = await Promise.all([
      ctx.db.tutor.findUniqueOrThrow({
        where: { id: ctx.session.tutorId },
        select: {
          id: true,
          englishName: true,
          status: true,
          email: true,
          gradeLevel: true,
        },
      }),
      getProgramTimingSettings(ctx.db),
    ]);
    return {
      ...tutor,
      optOutCooldownDays: timing.optOutCooldownDays,
    };
  }),

  // --------------------------------------------------------------------------
  // Self-service profile (a tutor editing their own personal information)
  // --------------------------------------------------------------------------
  /** The signed-in tutor's editable profile (+ read-only name/username/grade). */
  myProfile: tutorProcedure.query(async ({ ctx }) => {
    const [tutor, user] = await Promise.all([
      ctx.db.tutor.findUniqueOrThrow({
        where: { id: ctx.session.tutorId },
        select: {
          englishName: true,
          username: true,
          alternativeNames: true,
          firstName: true,
          lastName: true,
          preferredName: true,
          legacyName: true,
          gradeLevel: true,
        },
      }),
      ctx.db.user.findUniqueOrThrow({
        where: { id: ctx.session.user.id },
        select: { email: true, profileVersion: true },
      }),
    ]);
    return { ...tutor, email: user.email, profileVersion: user.profileVersion };
  }),

  /**
   * Update the tutor's own alternative name(s), contact email, and self-reported grade.
   * Grade is self-reported (handles retained grades); the class-of year is derived from it and
   * is NOT directly editable. Tutors can't change their own status here — that's the opt-out flow.
   */
  updateProfile: tutorProcedure
    .input(
      z.object({
        ...optionalPersonNameFields,
        expectedProfileVersion: z.number().int().nonnegative().optional(),
        alternativeNames: z.string().trim().max(200).nullable().optional(),
        email: z.string().email().optional(),
        gradeLevel: z.number().int().min(6).max(12).nullable().optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      if (ctx.portalAccess.departed) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message:
            "School departure is confirmed. Ask Head to review your return before participating.",
        });
      }
      if (input.email) {
        const email = input.email.trim().toLowerCase();
        // Never query other users' emails here: email changes belong to the verified account
        // email flow, and probing other rows would create an unthrottled enumeration oracle.
        const current = await ctx.db.user.findUniqueOrThrow({
          where: { id: ctx.session.user.id },
          select: { email: true },
        });
        if (email !== current.email.trim().toLowerCase())
          throw new TRPCError({
            code: "BAD_REQUEST",
            message:
              "Verify the new email using account email settings before changing it.",
          });
      }
      const tutorData: {
        alternativeNames?: string | null;
        gradeLevel?: number | null;
      } = {};
      if (input.alternativeNames !== undefined) {
        tutorData.alternativeNames = input.alternativeNames?.trim()
          ? input.alternativeNames.trim()
          : null;
      }
      if (input.gradeLevel !== undefined) {
        const current = await ctx.db.tutor.findUniqueOrThrow({
          where: { id: ctx.session.tutorId },
          select: { gradeLevel: true },
        });
        if (input.gradeLevel !== current.gradeLevel)
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "ACADEMIC_SHARED_EDITOR_REQUIRED",
          });
      }
      if (
        Object.keys(tutorData).length > 0 ||
        input.firstName !== undefined ||
        input.lastName !== undefined ||
        input.preferredName !== undefined
      ) {
        await inTransaction(ctx.db, async (tx) => {
          await lockUsernameNamespace(tx);
          await lockAccountProfile(tx, ctx.session.user.id);
          // Re-verify confirmed SchoolDeparture under lock to prevent concurrent TOCTOU writes.
          const departure = await tx.schoolDeparture.findUnique({
            where: { userId: ctx.session.user.id },
            select: { reason: true },
          });
          if (departure?.reason) {
            throw new TRPCError({
              code: "FORBIDDEN",
              message:
                "School departure is confirmed. Ask Head to review your return before participating.",
            });
          }
          await tx.tutor.update({
            where: { id: ctx.session.tutorId },
            data: tutorData,
          });
          await updateAccountProfile(tx, ctx.session.user.id, {
            firstName: input.firstName,
            lastName: input.lastName,
            preferredName: input.preferredName,
            expectedProfileVersion: input.expectedProfileVersion,
            alternativeNames: input.alternativeNames,
          });
        });
      }
      return { ok: true };
    }),

  /**
   * Step 1 of a password change: verify the current password, then email a one-time verification
   * code (step-up 2FA). Returns the masked address. The code is required in `changePassword`.
   */
  requestPasswordChangeCode: tutorProcedure
    .input(requestPasswordChangeCodeInput)
    .mutation(({ ctx, input }) =>
      requestSelfPasswordChangeCode(ctx.db, ctx.session.user.id, input),
    ),

  /**
   * Step 2: change the tutor's own password. Requires the current password AND the emailed
   * verification code (issued by `requestPasswordChangeCode`). The code is single-use + expiring.
   */
  changePassword: tutorProcedure
    .input(changePasswordInput)
    .mutation(({ ctx, input }) =>
      changeSelfPassword(ctx.db, ctx.session.user.id, input),
    ),

  // --------------------------------------------------------------------------
  // Announcements: team broadcasts surfaced on the dashboard every login until acked.
  // --------------------------------------------------------------------------

  /** Active announcements, newest first, each flagged with whether the caller acked it. */
  myAnnouncements: tutorProcedure.query(async ({ ctx }) => {
    if (!ctx.portalAccess.canParticipate) return [];
    const callerTutor = await ctx.db.tutor.findUnique({
      where: { id: ctx.session.tutorId },
      select: { status: true },
    });
    if (callerTutor?.status !== "ACTIVE") return [];
    const announcements = await ctx.db.announcement.findMany({
      where: { active: true, ...announcementVisibility(ctx.session.tutorId) },
      orderBy: [{ pinned: "desc" }, { createdAt: "desc" }],
      select: {
        id: true,
        title: true,
        body: true,
        pinned: true,
        createdAt: true,
        acks: {
          where: { userId: ctx.session.user.id },
          select: { userId: true },
        },
      },
    });
    return announcements.map(({ acks, ...a }) => ({
      ...a,
      acked: acks.length > 0,
    }));
  }),

  /** Mark an announcement acknowledged for the signed-in user (idempotent). */
  acknowledgeAnnouncement: activeTutorProcedure
    .input(z.object({ announcementId: z.string().min(1) }))
    .mutation(({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        // Canonical lock order: username-namespace -> User FOR SHARE
        // -> policy:tutor-policy -> announcements.
        await lockUsernameNamespace(tx);
        await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${ctx.session.user.id} FOR SHARE`;
        const liveTutorId = await assertLiveActiveTutor(
          tx,
          ctx.session.user.id,
          ctx.session.tutorId,
        );
        await lockPolicy(tx, "tutor-policy");
        await requirePolicy(tx, ctx.session.user.id, "tutor-policy");
        await lockEntity(tx, "announcements");
        const visible = await tx.announcement.findFirst({
          where: {
            id: input.announcementId,
            active: true,
            ...announcementVisibility(liveTutorId),
          },
          select: { id: true },
        });
        if (!visible)
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Announcement not found.",
          });
        await tx.announcementAck.upsert({
          where: {
            announcementId_userId: {
              announcementId: input.announcementId,
              userId: ctx.session.user.id,
            },
          },
          update: {},
          create: {
            announcementId: input.announcementId,
            userId: ctx.session.user.id,
          },
        });
        return { ok: true };
      }),
    ),

  /**
   * Set (or clear) the default reference time slot for one of the caller's pairings.
   * Row-scoped: the pairing MUST belong to this tutor. Choosing a slot copies its
   * day/start/end onto the pairing so attendance defaults follow the slot.
   */
  setPairingSlot: activeTutorProcedure
    .input(
      z.object({
        pairingId: z.string().min(1),
        slotId: z.string().min(1).nullable(),
        expectedRoomVersion: z.number().int().nonnegative().optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      return inTransaction(ctx.db, async (tx) => {
        // Canonical lock order: period -> username-namespace -> User FOR SHARE
        // -> policy:tutor-policy -> planned-room-schedule -> Tutor FOR UPDATE.
        await lockEntity(tx, "program:period");
        await lockUsernameNamespace(tx);
        await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${ctx.session.user.id} FOR SHARE`;
        await assertLiveActiveTutor(tx, ctx.session.user.id, ctx.session.tutorId);
        await lockPolicy(tx, "tutor-policy");
        await requirePolicy(tx, ctx.session.user.id, "tutor-policy");
        // Lock before reading the room so a concurrent management room change
        // cannot combine with this slot change into an unvalidated final tuple.
        await lockPlannedRoomSchedule(tx);
        await tx.$queryRaw`SELECT id FROM "Tutor" WHERE id = ${ctx.session.tutorId} FOR UPDATE`;
        const tutor = await tx.tutor.findUniqueOrThrow({
          where: { id: ctx.session.tutorId },
        });
        if (tutor.status !== "ACTIVE")
          throw new TRPCError({
            code: "FORBIDDEN",
            message: "This action requires an active tutor account.",
          });
        const pairing = await tx.pairing.findFirst({
          where: {
            id: input.pairingId,
            tutorId: ctx.session.tutorId,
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
    }),

  /**
   * Read-only schedule for the room grid on the tutor page: rooms, the active slot catalog,
   * every scheduled pairing (room + slot occupancy), and room blackout periods. Restricted to
   * active participating tutors so departed/inactive accounts never see school-wide occupancy
   * or unredacted blackout reasons.
   */
  schedule: activeTutorProcedure.query(async ({ ctx }) => {
    const superseded = await supersededPairingIds(ctx.db);
    const [rooms, slots, pairings, blocks] = await Promise.all([
      ctx.db.room.findMany({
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
      ctx.db.timeSlot.findMany({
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
      ctx.db.pairing.findMany({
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
      ctx.db.roomUnavailability.findMany({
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
    return { rooms, slots, pairings, blocks, myTutorId: ctx.session.tutorId };
  }),

  // --------------------------------------------------------------------------
  // Tutor-applicant interviews (this tutor is an assigned interviewer)
  // --------------------------------------------------------------------------

  /** Applications the signed-in tutor is assigned to interview, with candidate details,
   *  the panel's votes, and the head's final decision. */
  myInterviews: tutorProcedure.query(async ({ ctx }) => {
    await assertFeatureEnabled(ctx.db, "INTERVIEWS");
    const myTutorId = ctx.session.tutorId;
    const [callerTutor, assignments] = await Promise.all([
      ctx.db.tutor.findUnique({
        where: { id: myTutorId },
        select: { status: true },
      }),
      ctx.db.interviewAssignment.findMany({
        where: { tutorId: myTutorId },
        orderBy: { application: { createdAt: "desc" } },
        select: {
          isHead: true,
          application: {
            select: {
              id: true,
              name: true,
              type: true,
              qualificationReason: true,
              invalidatedAt: true,
              email: true,
              status: true,
              updatedAt: true,
              interviewAt: true,
              interviewCompletedAt: true,
              interviewDurationMin: true,
              decisionComment: true,
              decidedAt: true,
              decidedByTutor: { select: { englishName: true } },
              subjectIntents: {
                select: {
                  subjectId: true,
                  taken: true,
                  grade: true,
                  subject: {
                    select: {
                      id: true,
                      name: true,
                      active: true,
                      level: { select: { name: true, active: true } },
                    },
                  },
                },
              },
              interviewers: {
                select: {
                  tutorId: true,
                  attended: true,
                  isHead: true,
                  tutor: { select: { englishName: true } },
                },
              },
              votes: {
                select: {
                  tutorId: true,
                  accept: true,
                  comment: true,
                  tutor: { select: { englishName: true } },
                },
              },
            },
          },
        },
      }),
    ]);
    const activeTutor =
      callerTutor?.status === "ACTIVE" && ctx.portalAccess.canParticipate;
    const [credits, pendingDecisions] = assignments.length
      ? await Promise.all([
          ctx.db.serviceHourAdjustment.findMany({
            where: {
              tutorId: myTutorId,
              id: {
                in: assignments.map((a) =>
                  interviewHoursId(a.application.id, myTutorId),
                ),
              },
              type: "EXTRA",
              reason: INTERVIEW_HOURS_REASON,
            },
            select: { id: true, amount: true },
          }),
          ctx.db.approvalRequest.findMany({
            where: {
              state: "PENDING",
              operation: "tutor.decideInterview",
              OR: assignments.map((a) => ({
                payload: {
                  path: ["json", "applicationId"],
                  equals: a.application.id,
                },
              })),
            },
            select: { payload: true },
          }),
        ])
      : [[], []];
    return assignments.map((a) => {
      const { invalidatedAt, ...application } = a.application;
      const isInvalid = !!invalidatedAt;
      const privacy = projectTutorInterviewPrivacy({
        activeTutor,
        myTutorId,
        role: ctx.session.role,
        isHead: a.isHead,
        isInvalid,
        status: application.status,
        email: application.email,
        qualificationReason: application.qualificationReason,
        decisionComment: application.decisionComment,
        subjectIntents: application.subjectIntents,
        votes: application.votes,
      });
      const myVote =
        privacy.votes.find((v) => v.tutorId === myTutorId) ?? null;
      const accepts = privacy.votes.filter((v) => v.accept).length;
      const rejects = privacy.votes.length - accepts;
      return {
        isHead: a.isHead,
        ...application,
        // Keep historical chair assignment distinct from current active authority
        // and mask private applicant PII / third-party panel notes for inactive,
        // departed, invalidated, or closed records.
        ...privacy,
        panel: application.interviewers.map((person) => ({
          tutorId: person.tutorId,
          name: person.tutor.englishName,
          isHead: person.isHead,
          attended: person.attended,
        })),
        isInvalid,
        myAwardedHours:
          credits.find(
            (row) => row.id === interviewHoursId(application.id, myTutorId),
          )?.amount ?? 0,
        pendingDecision:
          ["PENDING", "INTERVIEW"].includes(application.status) &&
          pendingDecisions.some(
            ({ payload }) =>
              payload &&
              typeof payload === "object" &&
              !Array.isArray(payload) &&
              payload.json &&
              typeof payload.json === "object" &&
              !Array.isArray(payload.json) &&
              payload.json.applicationId === application.id,
          ),
        myVote: myVote
          ? { accept: myVote.accept, comment: myVote.comment }
          : null,
        tally: { accepts, rejects },
      };
    });
  }),

  /**
   * Set the interview time for an application. Only its assigned Admin/Head chair
   * may do this; other panelists' current eligibility does not block scheduling.
   */
  setInterviewTime: activeTutorProcedure
    .input(
      z.object({
        applicationId: z.string().min(1),
        interviewAt: z.coerce.date().nullable(),
        expectedUpdatedAt: z.coerce.date().optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      let candidateEmail:
        | {
            to: string;
            startsAt: Date;
            timeZone: string;
            rescheduled: boolean;
            locale: ReturnType<typeof normalizeEmailLocale>;
          }
        | undefined;
      const updated = await inTransaction(ctx.db, async (tx) => {
        // Canonical order: username-namespace -> email-notifications-setting -> User FOR SHARE
        // -> policy:tutor-policy -> application-review. Holding username-namespace serializes
        // Notification inserts with account deletion; email-notifications-setting serializes
        // ProgramSettings.emailNotificationsEnabled reads with program.setEmailNotifications;
        // panel replacement uses the same namespace/application locks, so recheck current chair
        // authority and policy consent only after acquiring them.
        await lockUsernameNamespace(tx);
        await lockEntity(tx, "email-notifications-setting");
        await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${ctx.session.user.id} FOR SHARE`;
        await lockPolicy(tx, "tutor-policy");
        await lockApplicationReview(tx, input.applicationId);
        await assertFeatureEnabled(tx, "INTERVIEWS");
        const assignment = await tx.interviewAssignment.findUnique({
          where: {
            applicationId_tutorId: {
              applicationId: input.applicationId,
              tutorId: ctx.session.tutorId,
            },
          },
          select: { isHead: true },
        });
        const currentChair = await tx.user.findUnique({
          where: { id: ctx.session.user.id },
          select: {
            role: true,
            tutorId: true,
            suspendedAt: true,
            mergedIntoId: true,
            recoveryVoidedAt: true,
            tutorAccessRevoked: true,
            schoolDeparture: { select: { reason: true } },
            tutor: { select: { status: true } },
          },
        });
        if (
          !assignment?.isHead ||
          currentChair?.tutorId !== ctx.session.tutorId ||
          !isInterviewChairRole(currentChair.role) ||
          currentChair.suspendedAt ||
          currentChair.mergedIntoId ||
          currentChair.recoveryVoidedAt ||
          currentChair.tutorAccessRevoked ||
          currentChair.schoolDeparture?.reason ||
          currentChair.tutor?.status !== "ACTIVE"
        ) {
          throw new TRPCError({
            code: "FORBIDDEN",
            message:
              "Only the assigned Admin or Head chair can set the interview time.",
          });
        }
        await requirePolicy(tx, ctx.session.user.id, "tutor-policy");
        const application = await tx.tutorApplication.findUniqueOrThrow({
          where: { id: input.applicationId },
        });
        assertRequestProcessable(application);
        if (application.status === "RECALLED")
          throw new TRPCError({
            code: "CONFLICT",
            message: "This qualification request was recalled.",
          });
        if (
          application.status === "ACCEPTED" ||
          application.status === "REJECTED"
        )
          throw new TRPCError({
            code: "CONFLICT",
            message: "This interview is closed.",
          });
        if (
          input.expectedUpdatedAt &&
          application.updatedAt.getTime() !== input.expectedUpdatedAt.getTime()
        )
          throw new TRPCError({
            code: "CONFLICT",
            message:
              "This interview changed since you loaded it. Reload and try again.",
          });
        const timeChanged =
          (application.interviewAt?.getTime() ?? null) !==
          (input.interviewAt?.getTime() ?? null);
        // Saving the same instant (or leaving it unset) after access/version checks
        // is a no-op: do not churn updatedAt or re-notify panelists/applicants.
        if (!timeChanged) {
          return application;
        }
        const saved = await tx.tutorApplication.update({
          where: { id: input.applicationId },
          data: { interviewAt: input.interviewAt },
        });
        // Tell the rest of the panel (and the candidate) when a time is set or changed.
        if (input.interviewAt) {
          const panel = await tx.interviewAssignment.findMany({
            where: {
              applicationId: input.applicationId,
              tutorId: { not: ctx.session.tutorId },
            },
            select: { tutorId: true },
          });
          const tz = await getProgramTimeZone(tx);
          await notifyTutors(
            panel.map((p) => p.tutorId),
            {
              ...notificationInAppEvent(
                "interview_scheduled",
                {
                  startsAt: input.interviewAt.toISOString(),
                  timeZone: tz,
                },
                {
                  en: `Interview scheduled for ${saved.name} on ${notificationInstant(input.interviewAt, tz, "en")}.`,
                  zh: `已为 ${saved.name} 安排面试，时间：${notificationInstant(input.interviewAt, tz, "zh")}。`,
                },
              ),
              title: "Interview scheduled",
              body: `An interview was scheduled for ${new Intl.DateTimeFormat("en", { timeZone: tz, dateStyle: "medium", timeStyle: "short" }).format(input.interviewAt)}.`,
              link: "/schedule#tutor-interviews",
            },
            tx,
          );
          if (
            application.type !== "INITIAL" &&
            application.requestedTutorId &&
            application.requestedTutorId !== ctx.session.tutorId &&
            !panel.some((p) => p.tutorId === application.requestedTutorId)
          ) {
            // Existing tutor requesting an additional subject or higher level.
            await notifyTutors(
              [application.requestedTutorId],
              {
                ...notificationInAppEvent(
                  "interview_scheduled",
                  {
                    startsAt: input.interviewAt.toISOString(),
                    timeZone: tz,
                  },
                  {
                    en: `Your qualification interview is scheduled for ${notificationInstant(input.interviewAt, tz, "en")}.`,
                    zh: `你的科目资格面试已安排在 ${notificationInstant(input.interviewAt, tz, "zh")}。`,
                  },
                ),
                title: "Interview scheduled",
                body: `Your qualification interview is scheduled for ${new Intl.DateTimeFormat("en", { timeZone: tz, dateStyle: "medium", timeStyle: "short" }).format(input.interviewAt)}.`,
                link: "/dashboard#qualification-requests",
              },
              tx,
            );
          } else if (application.type === "INITIAL") {
            const email = application.email.trim().toLowerCase();
            const programSettings = await tx.programSettings.findUnique({
              where: { id: "program" },
              select: { emailNotificationsEnabled: true },
            });
            if (
              programSettings?.emailNotificationsEnabled &&
              z.string().email().safeParse(email).success &&
              isEmailDeliveryAvailable("PROGRAM")
            ) {
              candidateEmail = {
                to: email,
                startsAt: input.interviewAt,
                timeZone: tz,
                rescheduled: application.interviewAt !== null,
                locale: normalizeEmailLocale(application.emailLocale),
              };
            }
          }
        }
        return saved;
      });
      // Schedule best-effort applicant interview notice via afterCommitScope so SMTP
      // runs strictly after commit inside this try/catch rather than being bypassed
      // by emailSender.send's internal deferUntilCommit or triggering onFailure.
      if (candidateEmail) {
        const deliveryDb = afterCommitDatabase(ctx.db);
        const mail = {
          category: "PROGRAM" as const,
          to: candidateEmail.to,
          ...interviewScheduledEmailCopy({
            startsAt: candidateEmail.startsAt,
            timeZone: candidateEmail.timeZone,
            rescheduled: candidateEmail.rescheduled,
            locale: candidateEmail.locale,
          }),
        };
        const deliverCandidateEmail = async () => {
          try {
            const liveSettings = await deliveryDb.programSettings.findUnique({
              where: { id: "program" },
              select: { emailNotificationsEnabled: true },
            });
            if (
              !liveSettings?.emailNotificationsEnabled ||
              !isEmailDeliveryAvailable("PROGRAM")
            ) {
              return;
            }
            await emailSender.send(mail);
          } catch (error) {
            /* Best-effort candidate email; schedule update already committed. */
            console.error(
              "[tutor.setInterviewTime] applicant interview email failed",
              safeErrorMeta(error),
            );
          }
        };
        if (
          !deferUntilCommit(deliverCandidateEmail) &&
          !databaseScope.getStore()
        ) {
          await deliverCandidateEmail();
        }
      }
      return updated;
    }),

  /**
   * Cast (or update) the caller's interview vote for an application. Any assigned panelist
   * may vote; row-scoped to applications the caller is actually on the panel for.
   */
  castInterviewVote: activeTutorProcedure
    .input(
      z.object({
        applicationId: z.string().min(1),
        accept: z.boolean(),
        comment: z.string().trim().max(500).optional(),
      }),
    )
    .mutation(async ({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        // Canonical order: username-namespace -> User FOR SHARE -> policy:tutor-policy
        // -> application-review. Holding username-namespace serializes AuditLog writes
        // with account deletion.
        await lockUsernameNamespace(tx);
        await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${ctx.session.user.id} FOR SHARE`;
        await lockPolicy(tx, "tutor-policy");
        await lockApplicationReview(tx, input.applicationId);
        await assertLiveActiveTutor(tx, ctx.session.user.id, ctx.session.tutorId);
        await assertFeatureEnabled(tx, "INTERVIEWS");
        const assignment = await tx.interviewAssignment.findUnique({
          where: {
            applicationId_tutorId: {
              applicationId: input.applicationId,
              tutorId: ctx.session.tutorId,
            },
          },
          select: { tutorId: true },
        });
        if (!assignment) {
          throw new TRPCError({
            code: "FORBIDDEN",
            message: "You are not on this interview panel.",
          });
        }
        await requirePolicy(tx, ctx.session.user.id, "tutor-policy");
        const app = await tx.tutorApplication.findUniqueOrThrow({
          where: { id: input.applicationId },
        });
        assertRequestProcessable(app);
        if (app.status !== "INTERVIEW")
          throw new TRPCError({
            code: "CONFLICT",
            message: "This interview is closed.",
          });
        const comment = input.comment?.trim() ? input.comment.trim() : null;
        const existingVote = await tx.interviewVote.findUnique({
          where: {
            applicationId_tutorId: {
              applicationId: input.applicationId,
              tutorId: ctx.session.tutorId,
            },
          },
          select: { tutorId: true },
        });
        const vote = await tx.interviewVote.upsert({
          where: {
            applicationId_tutorId: {
              applicationId: input.applicationId,
              tutorId: ctx.session.tutorId,
            },
          },
          update: { accept: input.accept, comment },
          create: {
            applicationId: input.applicationId,
            tutorId: ctx.session.tutorId,
            accept: input.accept,
            comment,
          },
        });
        // Notify the chair once when the final missing panelist submits their vote.
        if (!existingVote) {
          const panel = await tx.interviewAssignment.findMany({
            where: { applicationId: input.applicationId },
            select: { tutorId: true, isHead: true },
          });
          const chair = panel.find((person) => person.isHead);
          if (chair && chair.tutorId !== ctx.session.tutorId) {
            const votedCount = await tx.interviewVote.count({
              where: {
                applicationId: input.applicationId,
                tutorId: { in: panel.map((person) => person.tutorId) },
              },
            });
            if (panel.length > 0 && votedCount === panel.length) {
              const link =
                app.type === "INITIAL"
                  ? "/dashboard#chair-interviews"
                  : `/admin/applications#application-${app.id}`;
              await notifyTutors(
                [chair.tutorId],
                {
                  ...notificationInAppEvent("interview_votes_ready", undefined, {
                    en: `All panel votes are in for ${app.name}. Open the interview to record the final decision.`,
                    zh: `${app.name} 的面试小组已全部完成投票，可前往记录最终决定。`,
                  }),
                  title: "Interview ready for decision",
                  body: `All panel votes are in for ${app.name}.`,
                  link,
                  inAppOnly: true,
                },
                tx,
              );
            }
          }
        }
        return vote;
      }),
    ),

  /**
   * The assigned Admin/Head chair approves admission and service atomically.
   * Rejections and previously queued decisions retain their reviewed workflow.
   */
  decideInterview: protectedProcedure
    .input(
      z.object({
        applicationId: z.string().min(1),
        accept: z.boolean(),
        comment: z.string().trim().min(1, "Add a brief comment").max(500),
        expectedUpdatedAt,
        completion: interviewServiceInput.optional(),
        approvedSubjectIds: z.array(z.string().min(1)).max(10).optional(),
      }),
    )
    .mutation(async ({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        await lockEntity(tx, "program:period");
        await lockUsernameNamespace(tx);
        // The reviewer authorizes the change; the assigned chair remains the decision's author.
        const reviewId = approvalScope.getStore();
        let chairUserId = ctx.session.user.id;
        if (reviewId) {
          const proposal = await tx.approvalRequest.findUniqueOrThrow({
            where: { id: reviewId },
          });
          if (
            proposal.operation !== "tutor.decideInterview" ||
            !["ADMIN", "HEAD"].includes(ctx.session.role)
          )
            throw new TRPCError({ code: "FORBIDDEN" });
          chairUserId = proposal.requesterId;
        }
        // Canonical order: program:period -> username-namespace -> sorted account-profile:*
        // (covering both admission promotion candidates and promoted/grant tutor owners on
        // accept and reject, matching reconcileApplicationPrelocked & approval.ts replay) ->
        // sorted User locks -> policy:tutor-policy -> course-catalogue ->
        // planned-room-schedule -> session-planning -> application-review.
        const prelockedProfileIds =
          await resolveApplicationReconcileProfileLockIds(
            tx,
            input.applicationId,
          );
        await lockAccountProfilesWithActors(
          tx,
          prelockedProfileIds,
          reviewId
            ? [ctx.session.user.id, chairUserId]
            : [ctx.session.user.id],
        );
        await lockPolicy(tx, "tutor-policy");
        await lockCatalogue(tx);
        await lockSessionPlanning(tx);
        await lockApplicationReview(tx, input.applicationId);
        await assertFeatureEnabled(tx, "INTERVIEWS");
        if (reviewId) {
          const currentReviewer = await tx.user.findUnique({
            where: { id: ctx.session.user.id },
            select: {
              role: true,
              suspendedAt: true,
              mergedIntoId: true,
              recoveryVoidedAt: true,
            },
          });
          if (
            !currentReviewer ||
            !["ADMIN", "HEAD"].includes(currentReviewer.role) ||
            currentReviewer.suspendedAt ||
            currentReviewer.mergedIntoId ||
            currentReviewer.recoveryVoidedAt
          )
            throw new TRPCError({ code: "FORBIDDEN" });
        }
        const currentChair = await tx.user.findUnique({
          where: { id: chairUserId },
          select: {
            name: true,
            username: true,
            role: true,
            tutorId: true,
            suspendedAt: true,
            mergedIntoId: true,
            recoveryVoidedAt: true,
            tutorAccessRevoked: true,
            schoolDeparture: { select: { reason: true } },
          },
        });
        const chairTutorId = reviewId
          ? (currentChair?.tutorId ?? null)
          : ctx.session.tutorId;
        const queuedRejectionProposal = Boolean(reviewId && !input.accept);
        const chairRoleEligible = queuedRejectionProposal
          ? isInterviewRejectionProposalChairRole(currentChair?.role)
          : isInterviewChairRole(currentChair?.role);
        if (
          !chairTutorId ||
          currentChair?.tutorId !== chairTutorId ||
          !chairRoleEligible ||
          currentChair.suspendedAt ||
          currentChair.mergedIntoId ||
          currentChair.recoveryVoidedAt ||
          currentChair.tutorAccessRevoked ||
          currentChair.schoolDeparture?.reason ||
          !(await tx.tutor.count({
            where: { id: chairTutorId, status: "ACTIVE" },
          }))
        )
          throw new TRPCError({
            code: "FORBIDDEN",
            message: "An active assigned interview chair is required.",
          });
        await requirePolicy(tx, chairUserId, "tutor-policy", {
          message:
            chairUserId === ctx.session.user.id
              ? undefined
              : INTERVIEW_CHAIR_POLICY_REQUIRED_ERROR,
        });
        await validateInterviewDecision(
          tx,
          input.applicationId,
          input.accept,
          chairTutorId,
          queuedRejectionProposal ? { chairEligibility: "recorded" } : undefined,
        );
        const assignment = await tx.interviewAssignment.findUnique({
          where: {
            applicationId_tutorId: {
              applicationId: input.applicationId,
              tutorId: chairTutorId,
            },
          },
          select: { isHead: true },
        });
        if (!assignment?.isHead) {
          throw new TRPCError({
            code: "FORBIDDEN",
            message: "Only the head interviewer can record the decision.",
          });
        }

        const before = await tx.tutorApplication.findUniqueOrThrow({
          where: { id: input.applicationId },
          include: {
            interviewers: true,
            subjectIntents: { select: { subjectId: true } },
          },
        });
        if (before.type !== "INITIAL" || before.status === "RECALLED")
          throw new TRPCError({
            code: "CONFLICT",
            message: "This application cannot receive this interview decision.",
          });
        const requestedQualifications = input.accept
          ? [...new Set(input.approvedSubjectIds ?? [])]
          : [];
        if (requestedQualifications.length > 0) {
          const appliedSubjectIds = new Set(
            before.subjectIntents.map((intent) => intent.subjectId),
          );
          if (
            requestedQualifications.some(
              (subjectId) => !appliedSubjectIds.has(subjectId),
            )
          )
            throw new TRPCError({
              code: "BAD_REQUEST",
              message:
                "Only subjects requested on this application can be confirmed during interview approval.",
            });
        }
        if (input.accept) {
          // Only a previously queued, Head-reviewed payload may omit completion.
          // A new direct approval can never recreate the former decision-only path.
          if (!input.completion && !reviewId)
            throw new TRPCError({
              code: "BAD_REQUEST",
              message:
                "Report interview duration, completion time and attendance before approving.",
            });
          if (
            before.status === "ACCEPTED" &&
            input.completion &&
            before.decidedByTutorId === chairTutorId &&
            before.decisionComment === input.comment
          ) {
            const credits = await interviewHourRows(
              tx,
              before.id,
              before.interviewers.map((p) => p.tutorId),
            );
            const confirmedLogs = before.promotedTutorId
              ? await tx.auditLog.findMany({
                  where: {
                    operation: "tutor.decideInterview",
                    entity: "TutorQualification",
                    entityId: before.promotedTutorId,
                  },
                  select: { details: true },
                })
              : [];
            const confirmedSet = new Set<string>();
            for (const entry of confirmedLogs) {
              const details = entry.details as {
                applicationId?: unknown;
                subjectId?: unknown;
              } | null;
              if (
                details?.applicationId === before.id &&
                typeof details.subjectId === "string"
              )
                confirmedSet.add(details.subjectId);
            }
            const qualificationsMatch =
              confirmedSet.size === requestedQualifications.length &&
              requestedQualifications.every((subjectId) =>
                confirmedSet.has(subjectId),
              );
            if (
              qualificationsMatch &&
              sameInterviewCompletionEvidence(before, credits, input.completion)
            )
              return { ok: true };
          }
        }
        // A fresh version cannot reopen a final outcome. Keep the exact accepted
        // receipt above read-only, then apply this boundary to both decisions.
        if (before.status !== "INTERVIEW")
          throw new TRPCError({
            code: "CONFLICT",
            message:
              "This interview has already been decided. Reload its current outcome.",
          });
        if (before.updatedAt.getTime() !== input.expectedUpdatedAt.getTime())
          staleConflict();
        if (input.accept && input.completion) {
          if (!z.string().email().safeParse(before.email.trim()).success)
            throw new TRPCError({
              code: "BAD_REQUEST",
              message:
                "Add a valid applicant email before approving so tutor registration can be prepared.",
            });
          await recordInterviewApprovalService(
            tx,
            before.id,
            before,
            input.completion,
          );
        }

        const recoveryActionId = input.accept
          ? await beginAdmissionRecoveryCapture(tx, input.applicationId)
          : null;
        // The source lock and pre-write version check cover both completion and decision.
        await tx.tutorApplication.update({
          where: { id: input.applicationId },
          data: {
            status: input.accept ? "ACCEPTED" : "REJECTED",
            decisionComment: input.comment,
            decidedAt: new Date(),
            decidedByTutorId: chairTutorId,
          },
        });

        // On the transition to ACCEPTED, issue a registration code so the applicant can
        // self-register a verified account (see promoteApplicantToTutor).
        const chairActorName =
          currentChair.name ?? currentChair.username ?? null;
        await reconcileApplicationPrelocked(
          tx,
          input.applicationId,
          prelockedProfileIds,
          {
            id: chairUserId,
            name: chairActorName,
          },
        );
        let confirmedQualificationTutorId: string | null = null;
        if (input.accept && requestedQualifications.length > 0) {
          const promotedForQual = await tx.tutorApplication.findUniqueOrThrow({
            where: { id: before.id },
            select: { promotedTutorId: true },
          });
          if (promotedForQual.promotedTutorId) {
            confirmedQualificationTutorId = promotedForQual.promotedTutorId;
            for (const subjectId of requestedQualifications) {
              await approveQualification(
                tx,
                promotedForQual.promotedTutorId,
                subjectId,
                chairUserId,
              );
            }
          }
        }
        await finishAdmissionRecoveryCapture(tx, recoveryActionId);
        if (confirmedQualificationTutorId) {
          for (const subjectId of requestedQualifications) {
            await tx.auditLog.create({
              data: {
                userId: chairUserId,
                userName: chairActorName,
                operation: "tutor.decideInterview",
                entity: "TutorQualification",
                entityId: confirmedQualificationTutorId,
                action: `Confirmed subject qualification during interview approval: ${subjectId}`,
                details: {
                  applicationId: before.id,
                  subjectId,
                  qualified: true,
                },
              },
            });
          }
        }
        if (input.accept && input.completion) {
          // Reconciliation owns provisioning. Verify its exact outcome rather than
          // claiming success if a malformed legacy code prevented valid issuance.
          const promoted = await tx.tutorApplication.findUniqueOrThrow({
            where: { id: before.id },
            select: { promotedTutorId: true },
          });
          const email = before.email.trim().toLowerCase();
          const tutorId = promoted.promotedTutorId;
          const linked =
            tutorId &&
            (await tx.user.count({
              where: {
                tutorId,
                email,
                emailVerifiedAt: { not: null },
                tutorAccessRevoked: false,
                suspendedAt: null,
                mergedIntoId: null,
                recoveryVoidedAt: null,
              },
            }));
          const codes = tutorId
            ? await tx.registrationCode.findMany({
                where: {
                  applicationId: before.id,
                  tutorId,
                  email,
                  kind: "TUTOR",
                  code: { not: null },
                  attempts: { lt: MAX_CODE_ATTEMPTS },
                  usedAt: null,
                  expiresAt: { gt: new Date() },
                },
                select: { code: true },
              })
            : [];
          // Legacy rows may contain blank plaintext, which cannot be shared for setup.
          const usableCode = codes.some(({ code }) => !!code?.trim());
          if (!linked && !usableCode)
            throw new TRPCError({
              code: "CONFLICT",
              message:
                "Tutor registration could not be prepared. Review the application's existing account or invitation before approving.",
            });
          const grants = tutorId
            ? await tx.qualificationGrant.findMany({
                where: { tutorId },
                select: { subjectId: true },
              })
            : [];
          const grantedSubjects = grants.length
            ? await tx.subject.findMany({
                where: { id: { in: grants.map((grant) => grant.subjectId) } },
                select: { name: true, level: { select: { name: true } } },
                orderBy: { name: "asc" },
              })
            : [];
          const awarded = notificationList(
            grantedSubjects.map(
              (subject) =>
                `${subject.name}${subject.level ? ` (${subject.level.name})` : ""}`,
            ),
          );
          await withRecoveryDeliverySource(
            tx,
            {
              entity: "TutorApplication",
              recordId: input.applicationId,
              ...(recoveryActionId ? { actionId: recoveryActionId } : {}),
            },
            () =>
              notifyAdmins(
                {
                  title: "Interview approved",
                  ...notificationInAppEvent("interview_approved", undefined, {
                    en: `${before.name}'s interview was approved and they were admitted as a tutor.${awarded ? ` Subjects: ${awarded}.` : ""}`,
                    zh: `${before.name} 通过了面试，已录取为辅导伙伴。${awarded ? `获批科目：${awarded}。` : ""}`,
                  }),
                  link: `/admin/applications#application-${input.applicationId}`,
                  inAppOnly: true,
                },
                undefined,
                tx,
              ),
          );
        }
        return { ok: true };
      }),
    ),

  // --------------------------------------------------------------------------
  // Lifecycle requests (opt-out / reentry) — a tutor manages their own membership.
  // --------------------------------------------------------------------------
  /** The signed-in tutor's open (PENDING) lifecycle request, if any, plus eligibility timing. */
  myStatusRequest: tutorProcedure.query(async ({ ctx }) => {
    const req = await ctx.db.tutorStatusRequest.findFirst({
      where: { tutorId: ctx.session.tutorId, state: "PENDING" },
      orderBy: { createdAt: "desc" },
      select: {
        id: true,
        kind: true,
        eligibleAt: true,
        reason: true,
        createdAt: true,
      },
    });
    if (!req) return null;
    return {
      ...req,
      cooldownActive:
        req.kind === "OPT_OUT" &&
        Boolean(req.eligibleAt && req.eligibleAt > new Date()),
    };
  }),

  /**
   * Submit an opt-out request. Requires an ACTIVE tutor with no other open request. The configured
   * opt-out cooldown (`eligibleAt`) must pass before an admin can approve it; the tutor may recall it
   * meanwhile. The tutor stays ACTIVE until an admin approves.
   */
  requestOptOut: activeTutorProcedure
    .input(z.object({ reason: z.string().trim().max(1000).optional() }))
    .mutation(({ ctx, input }) =>
      requestMembership(
        ctx.db,
        { kind: "tutor", id: ctx.session.tutorId },
        "OPT_OUT",
        input.reason,
      ),
    ),

  /**
   * Request reentry to the program. Requires an OPTED_OUT tutor with no other open request.
   * No cooldown — an admin can approve immediately, flipping the tutor back to ACTIVE.
   */
  requestReentry: tutorProcedure
    .input(z.object({ reason: z.string().trim().max(1000).optional() }))
    .mutation(({ ctx, input }) =>
      requestMembership(
        ctx.db,
        { kind: "tutor", id: ctx.session.tutorId },
        "REENTRY",
        input.reason,
      ),
    ),

  /** Recall (cancel) the tutor's own open request while it is still PENDING. */
  recallStatusRequest: tutorProcedure
    .input(z.object({ requestId: z.string().cuid("Select a valid request.") }))
    .mutation(({ ctx, input }) =>
      recallMembership(
        ctx.db,
        { kind: "tutor", id: ctx.session.tutorId },
        input.requestId,
      ),
    ),

  // --------------------------------------------------------------------------
  // Tutee opt-out — the tutee asks to leave; their tutor relays it. A 7-day recall window then
  // auto-approves (removed). The tutor can recall meanwhile. (Punishment removals are automatic
  // and need no tutor action — see src/server/discipline/removal.ts.)
  // --------------------------------------------------------------------------
  /** The caller's open (PENDING) opt-out requests, keyed for the pairings UI. */
  myTuteeRemovalRequests: tutorProcedure.query(async ({ ctx }) => {
    // Lazily finalize any opt-out whose recall window elapsed (no scheduler).
    await finalizeDueOptOuts(ctx.db);
    return ctx.db.tuteeRemovalRequest.findMany({
      where: {
        requestedByTutorId: ctx.session.tutorId,
        kind: "VOLUNTARY",
        state: "PENDING",
      },
      select: {
        id: true,
        tuteeId: true,
        pairingId: true,
        reason: true,
        createdAt: true,
        eligibleAt: true,
      },
    });
  }),

  /**
   * Relay a tutee's opt-out (they asked to leave). Scoped: the pairing must belong to the caller
   * and the tutee must be on it. Opens a PENDING request with a 7-day recall window (`eligibleAt`);
   * the tutee stays active until then. If not recalled (tutor) or cancelled (admin), it
   * auto-approves and the tutee is removed. Notifies admins. Idempotent per tutee+pairing.
   */
  requestTuteeRemoval: activeTutorProcedure
    .input(
      z.object({
        pairingId: z.string().cuid("Select a valid pairing."),
        tuteeId: z.string().cuid("Select a valid tutee."),
        reason: z.string().trim().max(1000).optional(),
      }),
    )
    .mutation(async ({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        // Canonical lock order: period -> username-namespace -> User FOR SHARE
        // -> policy:tutor-policy -> tutee.
        await lockEntity(tx, "program:period");
        await lockUsernameNamespace(tx);
        await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${ctx.session.user.id} FOR SHARE`;
        await assertLiveActiveTutor(tx, ctx.session.user.id, ctx.session.tutorId);
        await lockPolicy(tx, "tutor-policy");
        await requirePolicy(tx, ctx.session.user.id, "tutor-policy");
        await lockEntity(tx, `tutee:${input.tuteeId}`);
        const link = await tx.pairingTutee.findFirst({
          where: {
            tuteeId: input.tuteeId,
            pairingId: input.pairingId,
            pairing: { tutorId: ctx.session.tutorId, term: { active: true } },
            tutee: { status: "ACTIVE" },
          },
          select: { tuteeId: true },
        });
        if (!link) {
          throw new TRPCError({
            code: "FORBIDDEN",
            message: "That tutee isn't on one of your pairings.",
          });
        }
        await assertOperationalPairing(tx, input.pairingId);
        if (
          await tx.studentSurvey.findUnique({
            where: { tuteeId: input.tuteeId },
          })
        )
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message:
              "Tutees apply to leave the current period from their own account. Use schedule rejection for scheduling problems.",
          });
        const open = await tx.tuteeRemovalRequest.findFirst({
          where: { tuteeId: input.tuteeId, state: "PENDING" },
          select: { id: true },
        });
        if (open) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "A withdrawal request for this tutee is already pending.",
          });
        }
        const [tutee, tutor, timing] = await Promise.all([
          tx.tutee.findUnique({
            where: { id: input.tuteeId },
            select: { englishName: true },
          }),
          tx.tutor.findUnique({
            where: { id: ctx.session.tutorId },
            select: { englishName: true },
          }),
          getProgramTimingSettings(tx),
        ]);
        const cooldownDays = timing.optOutCooldownDays;
        const eligibleAt = new Date(
          Date.now() + optOutCooldownMs(cooldownDays),
        );
        const req = await tx.tuteeRemovalRequest.create({
          data: {
            tuteeId: input.tuteeId,
            kind: "VOLUNTARY",
            pairingId: input.pairingId,
            requestedByTutorId: ctx.session.tutorId,
            reason: input.reason?.trim() ? input.reason.trim() : null,
            eligibleAt,
          },
          select: { id: true },
        });
        const cooldownDaysLabel = `${cooldownDays} ${cooldownDays === 1 ? "day" : "days"}`;
        await notifyAdmins(
          {
            ...notificationInAppEvent("tutee_optout_requested", undefined, {
              en: `${tutor?.englishName ?? "A tutor"} submitted a withdrawal request for ${tutee?.englishName ?? "a tutee"}. It will auto-approve after ${cooldownDaysLabel}.`,
              zh: `${tutor?.englishName ?? "辅导伙伴"}为${tutee?.englishName ?? "一位学习伙伴"}提交了退出申请，${cooldownDays} 天后将自动生效。`,
            }),
            title: "Tutee withdrawal",
            body: `${tutor?.englishName ?? "A tutor"} relayed a withdrawal request for ${tutee?.englishName ?? "a tutee"} (auto-approves in ${cooldownDaysLabel}).`,
            link: "/admin/tutee-requests",
          },
          undefined,
          tx,
        );
        return { ok: true, id: req.id, eligibleAt };
      }),
    ),

  /** Recall (cancel) the caller's own pending opt-out while it's still in the recall window. */
  recallTuteeRemoval: activeTutorProcedure
    .input(z.object({ requestId: z.string().cuid("Select a valid request.") }))
    .mutation(async ({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        // Canonical lock order: period -> username-namespace -> User FOR SHARE -> tutee:*.
        // Matches requestTuteeRemoval, finalization, and recovery. The winner holds the
        // period and participant fences through its pending-state write.
        await lockEntity(tx, "program:period");
        await lockUsernameNamespace(tx);
        await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${ctx.session.user.id} FOR SHARE`;
        await assertLiveActiveTutor(tx, ctx.session.user.id, ctx.session.tutorId);
        const request = await tx.tuteeRemovalRequest.findFirst({
          where: {
            id: input.requestId,
            requestedByTutorId: ctx.session.tutorId,
            kind: "VOLUNTARY",
            state: "PENDING",
          },
          select: { tuteeId: true },
        });
        if (!request) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "No open request to recall.",
          });
        }
        await lockEntity(tx, `tutee:${request.tuteeId}`);
        const res = await tx.tuteeRemovalRequest.updateMany({
          where: {
            id: input.requestId,
            requestedByTutorId: ctx.session.tutorId,
            kind: "VOLUNTARY",
            state: "PENDING",
          },
          data: {
            state: "RECALLED",
            resolvedAt: new Date(),
            resolvedByName: "self",
          },
        });
        if (res.count === 0) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "No open request to recall.",
          });
        }
        return { ok: true };
      }),
    ),

  /**
   * Start-of-term activation. After a semester refresh a continuing tutor is PENDING and must
   * choose: available (-> ACTIVE) or opt out (-> OPTED_OUT). Their choice syncs straight to the
   * admin views. Only valid while PENDING.
   */
  activateAccount: tutorProcedure
    .input(z.object({ available: z.boolean() }))
    .mutation(async ({ ctx, input }) => {
      // Match rollover's period lock, then take the account lock before its tutor mirror.
      // Validation and transition see one academic report and one active school year.
      const { tutor, status } = await inTransaction(ctx.db, async (tx) => {
        await lockEntity(tx, "program:period");
        await lockAccountProfile(tx, ctx.session.user.id);
        const account = await tx.user.findUnique({
          where: { id: ctx.session.user.id },
          select: {
            role: true,
            tutorId: true,
            tutorAccessRevoked: true,
            suspendedAt: true,
            mergedIntoId: true,
            recoveryVoidedAt: true,
          },
        });
        if (
          !account ||
          account.role === "VIEWER" ||
          account.tutorId !== ctx.session.tutorId ||
          account.tutorAccessRevoked ||
          account.suspendedAt ||
          account.mergedIntoId ||
          account.recoveryVoidedAt
        ) {
          throw new TRPCError({
            code: "FORBIDDEN",
            message: "This action requires a tutor account.",
          });
        }
        if (input.available) await lockPolicy(tx, "tutor-policy");
        const tutor = await tx.tutor.findUniqueOrThrow({
          where: { id: ctx.session.tutorId },
          select: { status: true, englishName: true },
        });
        if (tutor.status !== "PENDING") {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "Your account isn't awaiting activation.",
          });
        }
        await requireSchoolParticipation(tx, ctx.session.user.id);
        if (input.available) {
          await requireParticipantSourceParticipation(tx, "TUTOR", ctx.session.tutorId);
          await requirePolicy(tx, ctx.session.user.id, "tutor-policy");
          await requireAcademicConfirmation(tx, ctx.session.user.id);
        }
        const status = input.available
          ? ("ACTIVE" as const)
          : ("OPTED_OUT" as const);
        await tx.tutor.update({
          where: { id: ctx.session.tutorId },
          data: { status },
        });
        return { tutor, status };
      });
      await notifyAdmins({
        title: input.available ? "Tutor reactivated" : "Tutor opted out",
        ...notificationInAppEvent(
          input.available ? "tutor_reactivated" : "tutor_opted_out",
          undefined,
          {
            en: `${tutor.englishName} ${input.available ? "is active" : "opted out"} for this term.`,
            zh: `${tutor.englishName} 已${input.available ? "确认本周期参与" : "退出本周期"}。`,
          },
        ),
        body: `${tutor.englishName} ${input.available ? "is available" : "opted out"} this term.`,
        link: "/admin/tutors",
      });
      return { ok: true, status };
    }),

  // --------------------------------------------------------------------------
  // Tutor meetings — self-excuse an upcoming absence (up to 45 min before the meeting).
  // --------------------------------------------------------------------------
  meetingPeriods: tutorProcedure.query(async ({ ctx }) => {
    await assertFeatureEnabled(ctx.db, "MEETINGS");
    const callerTutor = ctx.portalAccess.canParticipate
      ? await ctx.db.tutor.findUnique({
          where: { id: ctx.session.tutorId },
          select: { status: true },
        })
      : null;
    const activeParticipant =
      ctx.portalAccess.canParticipate && callerTutor?.status === "ACTIVE";
    return meetingPeriods(ctx.db, ctx.session.tutorId, activeParticipant);
  }),

  /** The current linked tutor's evidence only. Retained historical identities keep
   * their existing owned personal-history route; this read accepts no tutor ID. */
  meetingRecords: tutorProcedure
    .input(meetingPeriodInput)
    .query(async ({ ctx, input }) => {
      await assertFeatureEnabled(ctx.db, "MEETINGS");
      const callerTutor = ctx.portalAccess.canParticipate
        ? await ctx.db.tutor.findUnique({
            where: { id: ctx.session.tutorId },
            select: { status: true },
          })
        : null;
      const activeParticipant =
        ctx.portalAccess.canParticipate && callerTutor?.status === "ACTIVE";
      if (!activeParticipant && input.period === "upcomingOutside") {
        return [];
      }
      const now = new Date();
      const { current } = await meetingPeriodContext(ctx.db);
      const historical =
        !["current", "upcomingOutside"].includes(input.period) &&
        !meetingPeriodsOverlap(input.period, current?.key);
      const meetings = await ctx.db.tutorMeeting.findMany({
        where: {
          AND: [
            await meetingScope(ctx.db, input.period, now, input.outsideCurrent),
            // A retained semester key can overlap today's quarter without granting
            // access to other tutors' past evidence in its other quarter.
            // Inactive and departed tutors only read meetings with their own attendance record.
            activeParticipant
              ? {
                  OR: [
                    { attendances: { some: { tutorId: ctx.session.tutorId } } },
                    { date: { gte: now } },
                    ...(current ? [recordedMeetingPeriod(current.key)] : []),
                  ],
                }
              : {
                  attendances: { some: { tutorId: ctx.session.tutorId } },
                },
          ],
        },
        orderBy: [{ date: "asc" }, { id: "asc" }],
        select: {
          id: true,
          title: true,
          date: true,
          attendances: {
            where: { tutorId: ctx.session.tutorId },
            select: { id: true, status: true, reason: true, excusedAt: true },
          },
        },
      });
      const [selfExcuses, timing] = await Promise.all([
        selfMeetingExcuseIds(
          ctx.db,
          meetings.flatMap((meeting) => meeting.attendances),
        ),
        getProgramTimingSettings(ctx.db),
      ]);
      return meetings.map((meeting) => {
        const own = meeting.attendances[0];
        const excused = !!own && selfExcuses.has(own.id);
        return {
          id: meeting.id,
          title: meeting.title,
          date: meeting.date,
          status: own?.status ?? null,
          reason: own?.reason ?? null,
          upcoming: meeting.date >= now,
          excused,
          excuseCutoffMinutes: timing.meetingExcuseCutoffMinutes,
          canExcuse:
            activeParticipant &&
            !historical &&
            (!own || excused) &&
            canExcusePersonalMeeting(
              meeting.date,
              now,
              timing.meetingExcuseCutoffMinutes,
            ),
          serverNow: now,
        };
      });
    }),

  /** Upcoming task count deliberately stays independent of period/history browsing. */
  myMeetings: tutorProcedure.query(async ({ ctx }) => {
    await assertFeatureEnabled(ctx.db, "MEETINGS");
    if (!ctx.portalAccess.canParticipate) return [];
    const callerTutor = await ctx.db.tutor.findUnique({
      where: { id: ctx.session.tutorId },
      select: { status: true },
    });
    if (callerTutor?.status !== "ACTIVE") return [];
    const now = new Date();
    const meetings = await ctx.db.tutorMeeting.findMany({
      where: { date: { gte: now } },
      orderBy: { date: "asc" },
      select: {
        id: true,
        title: true,
        date: true,
        attendances: {
          where: { tutorId: ctx.session.tutorId },
          select: { id: true, status: true, reason: true, excusedAt: true },
        },
      },
    });
    const [selfExcuses, timing] = await Promise.all([
      selfMeetingExcuseIds(
        ctx.db,
        meetings.flatMap((meeting) => meeting.attendances),
      ),
      getProgramTimingSettings(ctx.db),
    ]);
    return meetings.map((m) => {
      const mine = m.attendances[0] ?? null;
      const excused = !!mine && selfExcuses.has(mine.id);
      return {
        id: m.id,
        title: m.title,
        date: m.date,
        status: mine?.status ?? null,
        reason: mine?.reason ?? null,
        excused,
        excuseCutoffMinutes: timing.meetingExcuseCutoffMinutes,
        // Staff attendance requires staff correction, even before the cutoff.
        canExcuse:
          (!mine || excused) &&
          canExcusePersonalMeeting(
            m.date,
            now,
            timing.meetingExcuseCutoffMinutes,
          ),
      };
    });
  }),

  /**
   * Self-excuse an absence from an upcoming meeting (sets the tutor's attendance to EXCUSED_ABSENT
   * with a reason + timestamp). Allowed only until 45 min before the meeting; an active tutor only.
   * Surfaces to coordinators on /admin/meetings (panel + notification). Clears any stray
   * unexcused-absence deduction for this meeting.
   */
  excuseMeeting: activeTutorProcedure
    .input(
      z.object({
        meetingId: z.string().cuid("Select a valid meeting."),
        reason: z.string().trim().max(500).optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const reason = input.reason?.trim() ? input.reason.trim() : null;
      const meeting = await inTransaction(ctx.db, async (tx) => {
        const currentMeeting = await meetingForTutorExcuse(tx, {
          userId: ctx.session.user.id,
          tutorId: ctx.session.tutorId,
          meetingId: input.meetingId,
        });
        const timing = await getProgramTimingSettings(tx);
        if (
          !canExcusePersonalMeeting(
            currentMeeting.date,
            new Date(),
            timing.meetingExcuseCutoffMinutes,
          )
        ) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: `Too late to excuse — this meeting is within ${timing.meetingExcuseCutoffMinutes} minutes.`,
          });
        }
        const current = await tx.meetingAttendance.findUnique({
          where: {
            meetingId_tutorId: {
              meetingId: input.meetingId,
              tutorId: ctx.session.tutorId,
            },
          },
        });
        const excusedAt = new Date();
        if (current) {
          if (!(await selfMeetingExcuseIds(tx, [current])).has(current.id))
            staffMeetingAttendanceConflict();
          // Keep source ownership in the write predicate as well as the fenced read.
          const changed = await tx.meetingAttendance.updateMany({
            where: {
              id: current.id,
              status: "EXCUSED_ABSENT",
              excusedAt: current.excusedAt,
            },
            data: { reason, excusedAt },
          });
          if (changed.count !== 1) staffMeetingAttendanceConflict();
        } else {
          await tx.meetingAttendance.create({
            data: {
              meetingId: input.meetingId,
              tutorId: ctx.session.tutorId,
              status: "EXCUSED_ABSENT",
              reason,
              excusedAt,
            },
          });
        }
        await reconcileMeetingHours(tx, ctx.session.tutorId);
        return currentMeeting;
      });
      const tutor = await ctx.db.tutor.findUnique({
        where: { id: ctx.session.tutorId },
        select: { englishName: true },
      });
      await notifyAdmins({
        ...notificationInAppEvent("meeting_absence_excused", undefined, {
          en: `${tutor?.englishName ?? "A tutor"} will be absent from the meeting “${meeting.title}” on ${notificationInstant(meeting.date, await getProgramTimeZone(ctx.db), "en")}.`,
          zh: `${tutor?.englishName ?? "辅导伙伴"} 将缺席 ${notificationInstant(meeting.date, await getProgramTimeZone(ctx.db), "zh")} 的会议“${meeting.title}”。`,
        }),
        title: "Meeting absence excused",
        body: `${tutor?.englishName ?? "A tutor"} will miss "${meeting.title}".`,
        link: "/admin/meetings",
      });
      return { ok: true };
    }),

  /** Cancel a self-excuse (only one the tutor submitted, and only while still >=45 min out). */
  cancelMeetingExcuse: activeTutorProcedure
    .input(z.object({ meetingId: z.string().cuid("Select a valid meeting.") }))
    .mutation(async ({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        const meeting = await meetingForTutorExcuse(tx, {
          userId: ctx.session.user.id,
          tutorId: ctx.session.tutorId,
          meetingId: input.meetingId,
        });
        const timing = await getProgramTimingSettings(tx);
        if (
          !canExcusePersonalMeeting(
            meeting.date,
            new Date(),
            timing.meetingExcuseCutoffMinutes,
          )
        ) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: `Too late to change — this meeting is within ${timing.meetingExcuseCutoffMinutes} minutes.`,
          });
        }
        const current = await tx.meetingAttendance.findUnique({
          where: {
            meetingId_tutorId: {
              meetingId: input.meetingId,
              tutorId: ctx.session.tutorId,
            },
          },
        });
        if (!current) return { ok: true };
        if (!(await selfMeetingExcuseIds(tx, [current])).has(current.id))
          staffMeetingAttendanceConflict();
        const removed = await tx.meetingAttendance.deleteMany({
          where: {
            id: current.id,
            status: "EXCUSED_ABSENT",
            excusedAt: current.excusedAt,
          },
        });
        if (removed.count !== 1) staffMeetingAttendanceConflict();
        await reconcileMeetingHours(tx, ctx.session.tutorId);
        return { ok: true };
      }),
    ),
});
