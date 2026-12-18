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
  planExcuseAutoRedCard,
  selectAutoExcuseCardsToInvalidateOnRevocation,
  type AutoExcuseCardSnapshot,
} from "~/lib/tutee-excuse";
import {
  inTransaction,
  lockEntity,
  type DomainDb,
  type TransactionDb,
} from "~/server/transactions";
import { reconsiderSessionFlag } from "~/server/crew/flags";
import { lockAttendanceSchedule } from "~/server/attendance-schedule-lock";
import { lockUsernameNamespace } from "~/server/auth/username-namespace";
import { syncPunishmentRemoval } from "~/server/discipline/removal";
import {
  executionParticipantId,
  executionSourceIds,
} from "~/server/participant-execution";
import { lockCorrectionAssignments } from "~/server/recovery/adapters/correction-state";
import {
  lockLegacySignupReview,
  lockStudentRequestReview,
} from "~/server/request-review";
import {
  maybeAwardExcuseRedCard,
  reconcileExcuseAutoRedCardOnRevocation,
} from "~/server/session-planning/tutee-excuse";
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

export type ValidAutoExcuseCardSnapshot = AutoExcuseCardSnapshot;

export type AttendanceAutoCardReconciliationPlan = {
  /** Session-linked non-INVALID AUTO unexcused-absence cards to mark INVALID. */
  unexcusedInvalidateIds: string[];
  /** Whether to issue a new VALID RED AUTO unexcused-absence card on the primary session. */
  createUnexcusedCard: boolean;
  /** Excuse-linked VALID RED AUTO cards to system-invalidate (`reviewedById: null`). */
  excuseInvalidateIds: string[];
  /** Whether to issue a new VALID RED AUTO excuse-threshold card linked to `cohortExcuseId`. */
  createExcuseCard: boolean;
  /** Combined deduplicated card IDs invalidated by this correction. */
  invalidateIds: string[];
  /** Total new VALID RED AUTO cards created by this correction (0 or 1). */
  addedRed: number;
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

/** Pure combined reconciliation plan for one tutee's session-linked unexcused AUTO
 * cards AND excuse-linked threshold AUTO red cards during `correctAttendance` and
 * `attendanceCheckpointAdapter.inspect`. */
export function planAttendanceAutoCardReconciliation(args: {
  tuteeId: string;
  nextTutorStatus: SessionTutorStatus;
  nextTuteeStatus: TuteeAttendanceStatus;
  disciplineEnabled: boolean;
  beforeSessions: readonly PriorBlockSessionSnapshot[];
  excusedAbsencesPerRedCard: number;
  otherEffectiveExcusedCount: number;
  validAutoExcuseCards: readonly ValidAutoExcuseCardSnapshot[];
  existingAutoExcuseCards?: readonly AutoExcuseCardSnapshot[];
  cohortExcuseId?: string | null;
  alreadyAwardedForCohortExcuse?: boolean;
}): AttendanceAutoCardReconciliationPlan {
  const unexcusedPlan = planAutoAbsenceCardReconciliation({
    tuteeId: args.tuteeId,
    nextTutorStatus: args.nextTutorStatus,
    nextTuteeStatus: args.nextTuteeStatus,
    disciplineEnabled: args.disciplineEnabled,
    beforeSessions: args.beforeSessions,
  });

  const wasEffectivelyExcused = args.beforeSessions.some(
    (session) =>
      session.tutorStatus !== "TUTOR_ABSENT" &&
      session.tutees.some(
        (row) => row.tuteeId === args.tuteeId && row.status === "EXCUSED_ABSENT",
      ),
  );
  const isNowEffectivelyExcused =
    args.nextTutorStatus !== "TUTOR_ABSENT" &&
    args.nextTuteeStatus === "EXCUSED_ABSENT";

  let excuseInvalidateIds: string[] = [];
  let createExcuseCard = false;

  if (wasEffectivelyExcused && !isNowEffectivelyExcused) {
    excuseInvalidateIds = selectAutoExcuseCardsToInvalidateOnRevocation({
      remainingExcusedCount: args.otherEffectiveExcusedCount,
      threshold: args.excusedAbsencesPerRedCard,
      validAutoExcuseCards: args.validAutoExcuseCards,
      revokedExcuseId: args.cohortExcuseId ?? null,
    });
  } else if (!wasEffectivelyExcused && isNowEffectivelyExcused) {
    if (args.cohortExcuseId) {
      if (args.existingAutoExcuseCards !== undefined) {
        const excusePlan = planExcuseAutoRedCard({
          previousExcusedCount: args.otherEffectiveExcusedCount,
          threshold: args.excusedAbsencesPerRedCard,
          disciplineEnabled: args.disciplineEnabled,
          alreadyEffective: false,
          existingAutoExcuseCards: args.existingAutoExcuseCards,
        });
        createExcuseCard = excusePlan.shouldAwardRedCard;
      } else {
        const excusePlan = planExcuseAutoRedCard({
          previousExcusedCount: args.otherEffectiveExcusedCount,
          threshold: args.excusedAbsencesPerRedCard,
          disciplineEnabled: args.disciplineEnabled,
          alreadyEffective: false,
          alreadyAwardedForExcuse: Boolean(args.alreadyAwardedForCohortExcuse),
        });
        const threshold = Math.floor(args.excusedAbsencesPerRedCard);
        const belowCap =
          threshold > 0 &&
          args.validAutoExcuseCards.length <
            Math.floor(excusePlan.nextExcusedCount / threshold);
        createExcuseCard = excusePlan.shouldAwardRedCard && belowCap;
      }
    }
  }

  const invalidateIds = [
    ...new Set([...unexcusedPlan.invalidateIds, ...excuseInvalidateIds]),
  ];
  const addedRed =
    (unexcusedPlan.createCard ? 1 : 0) + (createExcuseCard ? 1 : 0);

  return {
    unexcusedInvalidateIds: unexcusedPlan.invalidateIds,
    createUnexcusedCard: unexcusedPlan.createCard,
    excuseInvalidateIds,
    createExcuseCard,
    invalidateIds,
    addedRed,
  };
}

/** Build the symmetric same-day overlap predicate for `correctAttendance` (#1386):
 * - Held windows collide with any overlapping held window for the tutor OR any
 *   `00:00–00:00` record for the same pairing.
 * - `00:00–00:00` windows collide with any saved session for the same pairing.
 * - Distinct dated cohorts on the same pairing/day only coexist when staying on the
 *   same calendar date (`!dateChanged`); moving onto a different date rejects any
 *   same-pairing `00:00–00:00` collision regardless of cohort. */
export function buildAttendanceCorrectionOverlapWhere(params: {
  tutorId: string;
  excludeSessionIds: readonly string[];
  date: Date;
  dateChanged: boolean;
  startMin: number;
  endMin: number;
  pairingIds: readonly string[];
  planningCohortId: string | null;
}) {
  const dayStart = new Date(
    `${params.date.toISOString().slice(0, 10)}T00:00:00Z`,
  );
  const dayEnd = new Date(dayStart.getTime() + 24 * 60 * 60 * 1000);
  const zeroWindow = params.startMin === 0 && params.endMin === 0;
  const cohortMatch =
    !params.dateChanged && params.planningCohortId
      ? {
          OR: [
            { planningCohortId: null },
            { planningCohortId: params.planningCohortId },
          ],
        }
      : {};
  const base = {
    tutorId: params.tutorId,
    id: { notIn: [...params.excludeSessionIds] },
    date: { gte: dayStart, lt: dayEnd },
  };
  if (zeroWindow) {
    if (params.pairingIds.length === 0) return null;
    return {
      ...base,
      pairingId: { in: [...params.pairingIds] },
      ...cohortMatch,
    };
  }
  return {
    ...base,
    OR: [
      {
        startMin: { lt: params.endMin },
        endMin: { gt: params.startMin },
      },
      ...(params.pairingIds.length > 0
        ? [
            {
              startMin: 0,
              endMin: 0,
              pairingId: { in: [...params.pairingIds] },
              ...cohortMatch,
            },
          ]
        : []),
    ],
  };
}

/** Resolve active-term pairing co-tutees (including consolidated execution targets)
 * so every `student-survey:*` and `tutee:*` lock is acquired before `syncPunishmentRemoval`. */
export async function resolveActivePairingCoTuteeIds(
  tx: TransactionDb,
  tuteeIds: readonly string[],
): Promise<string[]> {
  if (
    tuteeIds.length === 0 ||
    typeof tx.pairingTutee?.findMany !== "function"
  ) {
    return [];
  }
  const ownMemberships = await tx.pairingTutee.findMany({
    where: {
      tuteeId: { in: [...new Set(tuteeIds)] },
      pairing: { term: { active: true } },
    },
    select: { pairingId: true },
  });
  const pairingIds = [...new Set(ownMemberships.map((m) => m.pairingId))];
  if (pairingIds.length === 0) return [];
  const coMembers = await tx.pairingTutee.findMany({
    where: { pairingId: { in: pairingIds } },
    select: { tuteeId: true },
  });
  const ids = new Set(coMembers.map((m) => m.tuteeId));
  if (typeof tx.participantConsolidation?.findUnique === "function") {
    for (const member of coMembers) {
      ids.add(await executionParticipantId(tx, "TUTEE", member.tuteeId));
    }
  }
  return [...ids].sort();
}

async function resolveCohortExcuseIdForTutee(
  tx: TransactionDb,
  cohortId: string,
  tuteeId: string,
): Promise<string | null> {
  if (typeof tx.sessionTuteeExcuse?.findFirst !== "function") return null;
  const canonicalTuteeId =
    typeof tx.participantConsolidation?.findUnique === "function"
      ? await executionParticipantId(tx, "TUTEE", tuteeId)
      : tuteeId;
  const lookupIds = new Set<string>(
    typeof tx.participantConsolidation?.findMany === "function"
      ? await executionSourceIds(tx, "TUTEE", canonicalTuteeId)
      : [tuteeId, canonicalTuteeId],
  );
  lookupIds.add(tuteeId);
  if (
    typeof tx.sessionPlanParticipant?.findMany === "function" &&
    typeof tx.sessionParticipantExecution?.findMany === "function"
  ) {
    const participants = await tx.sessionPlanParticipant.findMany({
      where: { cohortId },
      select: { id: true, tuteeId: true },
    });
    if (participants.length > 0) {
      const pinned = await tx.sessionParticipantExecution.findMany({
        where: { participantId: { in: participants.map((p) => p.id) } },
        select: { participantId: true, tuteeId: true },
      });
      const pinnedByParticipant = new Map(
        pinned.map((row) => [row.participantId, row.tuteeId]),
      );
      for (const participant of participants) {
        const pinnedId = pinnedByParticipant.get(participant.id);
        if (
          lookupIds.has(participant.tuteeId) ||
          (pinnedId && lookupIds.has(pinnedId))
        ) {
          lookupIds.add(participant.tuteeId);
          if (pinnedId) lookupIds.add(pinnedId);
        }
      }
    }
  }
  const excuse = await tx.sessionTuteeExcuse.findFirst({
    where: {
      cohortId,
      tuteeId: { in: [...lookupIds] },
    },
    orderBy: { id: "asc" },
    select: { id: true },
  });
  return excuse?.id ?? null;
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
        pairing: { select: { startMin: true, endMin: true, subject: true } },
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
    const dateChanged =
      primary.date.toISOString().slice(0, 10) !==
      input.date.toISOString().slice(0, 10);
    const timeChanged =
      primary.date.getTime() !== input.date.getTime() ||
      primary.startMin !== input.startMin ||
      primary.endMin !== input.endMin;
    const primaryCohortId =
      primary.planningCohortId ??
      before.find((session) => session.planningCohortId)?.planningCohortId ??
      null;
    const blockPairingIds = [
      ...new Set(
        before
          .map((session) => session.pairingId)
          .filter((id): id is string => Boolean(id)),
      ),
    ];
    // Preserve the ability to correct old overlapping data without moving its window;
    // new overlaps (including symmetric 00:00–00:00 same-pairing collisions) need the
    // existing block corrected rather than another credit.
    if (timeChanged) {
      const overlapWhere = buildAttendanceCorrectionOverlapWhere({
        tutorId: primary.tutorId,
        excludeSessionIds: before.map((session) => session.id),
        date: input.date,
        dateChanged,
        startMin: input.startMin,
        endMin: input.endMin,
        pairingIds: blockPairingIds,
        planningCohortId: primaryCohortId,
      });
      const overlap = overlapWhere
        ? await tx.session.findFirst({
            where: overlapWhere,
            select: { id: true },
          })
        : null;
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
    for (const coTuteeId of await resolveActivePairingCoTuteeIds(tx, [
      ...lockTutees,
    ])) {
      lockTutees.add(coTuteeId);
    }
    const sortedLockTutees = [...lockTutees].sort();
    const surveys: Array<{ tuteeId: string; id: string; email: string }> = [];
    const surveyTuteeIds = new Set<string>();
    if (typeof tx.studentSurvey?.findUnique === "function") {
      for (const tuteeId of sortedLockTutees) {
        const survey = await tx.studentSurvey.findUnique({
          where: { tuteeId },
          select: { id: true, email: true },
        });
        if (survey) {
          surveys.push({ tuteeId, id: survey.id, email: survey.email });
          surveyTuteeIds.add(tuteeId);
        }
      }
    }
    surveys.sort((left, right) =>
      left.email !== right.email
        ? left.email < right.email
          ? -1
          : 1
        : left.id !== right.id
          ? left.id < right.id
            ? -1
            : 1
          : left.tuteeId.localeCompare(right.tuteeId),
    );
    for (const survey of surveys) await lockStudentRequestReview(tx, survey);
    for (const tuteeId of sortedLockTutees) {
      if (
        typeof tx.studentSurvey?.findUnique === "function" &&
        !surveyTuteeIds.has(tuteeId)
      ) {
        await lockLegacySignupReview(tx, tuteeId);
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
        const subjectLabel =
          [
            ...new Set(
              before
                .map((session) => session.pairing?.subject)
                .filter((subject): subject is string => Boolean(subject)),
            ),
          ].join(" + ") || "Tutoring";
        for (const tt of [...tutees].sort((a, b) =>
          a.tuteeId.localeCompare(b.tuteeId),
        )) {
          const wasEffectivelyExcused = before.some(
            (session) =>
              session.tutorStatus !== "TUTOR_ABSENT" &&
              session.tutees.some(
                (row) =>
                  row.tuteeId === tt.tuteeId && row.status === "EXCUSED_ABSENT",
              ),
          );
          const isNowEffectivelyExcused =
            input.tutorStatus !== "TUTOR_ABSENT" &&
            tt.status === "EXCUSED_ABSENT";
          const cohortExcuseId =
            primaryCohortId && wasEffectivelyExcused !== isNowEffectivelyExcused
              ? await resolveCohortExcuseIdForTutee(
                  tx,
                  primaryCohortId,
                  tt.tuteeId,
                )
              : null;

          // System-invalidate excess excuse-linked AUTO red cards before creating
          // any session-linked unexcused card or syncing punishment removal (#1362).
          if (wasEffectivelyExcused && !isNowEffectivelyExcused) {
            await reconcileExcuseAutoRedCardOnRevocation(tx, {
              tuteeId: tt.tuteeId,
              revokedExcuseId: cohortExcuseId,
              reason: `Attendance correction: ${explanation}`,
              now: reviewedAt,
              excludeCohortId: primaryCohortId ?? undefined,
              excludeBlockKey: primaryCohortId
                ? undefined
                : `block:${primaryId}`,
              skipRemovalReviewNotice: true,
            });
          }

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

          // Evaluate excuse-threshold auto red-card awarding when a cohort session
          // with a tutee excuse row transitions into an effective excused absence.
          if (
            !wasEffectivelyExcused &&
            isNowEffectivelyExcused &&
            features.DISCIPLINE &&
            primaryCohortId &&
            cohortExcuseId
          ) {
            await withRecoveryDeliverySource(
              tx,
              { entity: "Session", recordId: primaryId },
              () =>
                maybeAwardExcuseRedCard(tx, {
                  excuseId: cohortExcuseId,
                  cohortId: primaryCohortId,
                  tuteeId: tt.tuteeId,
                  subjectLabel,
                  now: reviewedAt,
                  deferRemovalSync: true,
                }),
            );
          }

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
