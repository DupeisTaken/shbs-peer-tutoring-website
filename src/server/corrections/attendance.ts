import { TRPCError } from "@trpc/server";
import type { z } from "zod";
import { DEFAULT_TIME_ZONE } from "~/i18n/config";
import { notificationInAppEvent } from "~/lib/notification-details";
import { programDateKey } from "~/lib/program-time";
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
  holdsSubmissionCredit,
  resolvePlannedSessionDurationMin,
} from "~/lib/attendance-submission";
import {
  parseExcuseAutoRedCardReason,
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
import { frozenFlagEvidence, reconsiderSessionFlag } from "~/server/crew/flags";
import { lockAttendanceSchedule } from "~/server/attendance-schedule-lock";
import { lockUsernameNamespace } from "~/server/auth/username-namespace";
import { syncPunishmentRemoval } from "~/server/discipline/removal";
import {
  executionParticipantId,
  executionSourceIds,
} from "~/server/participant-execution";
import { lockCorrectionAssignments } from "./lock-state";
import {
  lockTuteeReviewsInOrder,
  resolveActivePairingCoTuteeIds,
} from "~/server/request-review";
export { resolveActivePairingCoTuteeIds };
import {
  maybeAwardExcuseRedCard,
  reconcileDeferredCohortExcusesOnHoldRelease,
  reconcileExcuseAutoRedCardOnRevocation,
} from "~/server/session-planning/tutee-excuse";
import { resolveAndLockTuteeProfiles } from "./tutee-lock-plan";
import { attendanceCorrectionInput } from "./attendance-input";
export { attendanceCorrectionInput };
import { withAutomaticRecoveryCheckpoint } from "~/server/recovery/checkpoint-context";
import { getFeatures } from "~/server/program/features";
import { getProgramTimeZone } from "~/server/program/time-zone-reader";
import { requireExistingRooms } from "~/server/room-references";
import { withRecoveryDeliverySource } from "~/server/recovery/delivery-effects";
import { auditActorScope } from "~/server/db-scope";
import { safeAuditSnapshot } from "~/server/audit/evidence";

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
  reason?: string | null;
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
  releasingSubmissionHold?: boolean;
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
    .filter(
      (c) =>
        c.tuteeId === tuteeId &&
        c.source === "AUTO" &&
        parseExcuseAutoRedCardReason(c.reason) === null,
    );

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

  // An overlap can defer issuance even though the absence was already
  // recorded. Like dismissal, catch up only if no AUTO judgment exists.
  const shouldIssue = args.releasingSubmissionHold
    ? oldAutoCards.length === 0
    : !wasPreviouslyCardableUnexcused && !hasValidAutoCard;
  return { invalidateIds: [], createCard: disciplineEnabled && shouldIssue };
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
  releasingSubmissionHold?: boolean;
  excusedAbsencesPerRedCard: number;
  otherEffectiveExcusedCount: number;
  validAutoExcuseCards: readonly ValidAutoExcuseCardSnapshot[];
  existingAutoExcuseCards?: readonly AutoExcuseCardSnapshot[];
  cohortExcuseId?: string | null;
  revokedExcuseId?: string | null;
  alreadyAwardedForCohortExcuse?: boolean;
}): AttendanceAutoCardReconciliationPlan {
  const unexcusedPlan = planAutoAbsenceCardReconciliation({
    tuteeId: args.tuteeId,
    nextTutorStatus: args.nextTutorStatus,
    nextTuteeStatus: args.nextTuteeStatus,
    disciplineEnabled: args.disciplineEnabled,
    beforeSessions: args.beforeSessions,
    releasingSubmissionHold: args.releasingSubmissionHold,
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
      revokedExcuseId: args.revokedExcuseId ?? args.cohortExcuseId ?? null,
    });
  } else if (!wasEffectivelyExcused && isNowEffectivelyExcused) {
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

export const IMPORTED_PENDING_WARNING_BLOCKER =
  "Review the imported attendance warning before correcting this session.";

export const IMPORTED_DECIDED_WARNING_BLOCKER =
  "A decided imported attendance warning keeps this session's hours frozen and cannot be cleared by a correction.";

/** Recovery previews and the writer must agree on whether a correction can
 * release a warning. A fresh patrol comparison alone never approves it. */
export async function attendanceCorrectionReview(
  tx: TransactionDb,
  primary: AttendanceEvidenceSnapshot & {
    id: string;
    mergeGroupId: string | null;
    tutorId: string;
  },
  before: readonly {
    id: string;
    mergeGroupId: string | null;
    pairingId: string | null;
    tutees: readonly AttendanceTuteeStatusSnapshot[];
    flags: readonly {
      id: string;
      state: string;
      expected: number;
      observed: number;
    }[];
  }[],
  primaryCohortId: string | null,
  next: AttendanceEvidenceSnapshot & {
    tutees: readonly AttendanceTuteeStatusSnapshot[];
  },
) {
  const evidenceChanged = attendanceEvidenceChanged({
    primary,
    beforeSessions: before,
    next,
  });
  const holds = before.flatMap((session) =>
    session.flags
      .filter(holdsSubmissionCredit)
      .map((flag) => ({ session, flag })),
  );
  const hasSubmissionHold = holds.length > 0;
  const releasingSubmissionHold = hasSubmissionHold && evidenceChanged;
  const timeChanged =
    primary.date.getTime() !== next.date.getTime() ||
    primary.startMin !== next.startMin ||
    primary.endMin !== next.endMin;
  let blocker: string | null = null;
  // Existing overlaps may be annotated, but even an unchanged window must
  // be checked before crediting a held block or issuing a deferred card.
  if (timeChanged || releasingSubmissionHold) {
    const where = buildAttendanceCorrectionOverlapWhere({
      tutorId: primary.tutorId,
      excludeSessionIds: before.map((session) => session.id),
      date: next.date,
      dateChanged:
        primary.date.toISOString().slice(0, 10) !==
        next.date.toISOString().slice(0, 10),
      startMin: next.startMin,
      endMin: next.endMin,
      pairingIds: [
        ...new Set(before.flatMap((s) => (s.pairingId ? [s.pairingId] : []))),
      ],
      planningCohortId: primaryCohortId,
    });
    if (where && (await tx.session.findFirst({ where, select: { id: true } })))
      blocker =
        "This correction overlaps another saved attendance block for the tutor.";
    else if (releasingSubmissionHold) {
      const frozenHolds: typeof holds = [];
      for (const entry of holds) {
        if (await frozenFlagEvidence(tx, entry.session, entry.flag)) {
          frozenHolds.push(entry);
        }
      }
      if (frozenHolds.length > 0) {
        blocker = frozenHolds.some(({ flag }) => flag.state !== "PENDING")
          ? IMPORTED_DECIDED_WARNING_BLOCKER
          : IMPORTED_PENDING_WARNING_BLOCKER;
      }
    }
  }
  return {
    evidenceChanged,
    releasingSubmissionHold,
    creditPrimary: !hasSubmissionHold || evidenceChanged,
    blocker,
  };
}

/** Shared correction writer: caller supplies current management authority; this
 * service retains schedule/merge locks, exact roster validation and derived effects.
 * Recovery uses a newly reviewed correction, never stored hour/card balances. */
export async function correctAttendance(
  db: DomainDb,
  raw: z.input<typeof attendanceCorrectionInput>,
  actor: { id: string; name?: string | null },
  options?: { refreshPatrol: boolean },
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
    const foundRequested = await tx.session.findUnique({
      where: { id: input.id },
    });
    if (!foundRequested) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: "Session not found.",
      });
    }
    const requested =
      typeof (foundRequested as Partial<typeof foundRequested>).id === "string"
        ? foundRequested
        : await tx.session.findUniqueOrThrow({ where: { id: input.id } });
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
    const primary = before.find((s) => s.id === primaryId);
    if (!primary) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: "Session not found.",
      });
    }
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
    const timeZone =
      typeof tx.programSettings?.findUnique === "function"
        ? await getProgramTimeZone(tx)
        : DEFAULT_TIME_ZONE;
    const schoolToday = programDateKey(new Date(), timeZone);
    if (input.date.toISOString().slice(0, 10) > schoolToday) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "Session date cannot be in the future.",
      });
    }
    if (!raw.online && raw.actualRoomId) {
      await requireExistingRooms(tx, [raw.actualRoomId]);
    }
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
    const primaryCohortId =
      primary.planningCohortId ??
      before.find((session) => session.planningCohortId)?.planningCohortId ??
      null;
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
    await lockTuteeReviewsInOrder(tx, [...lockTutees]);
    const sortedSessionIds = before.map((session) => session.id).sort();
    for (const sessionId of sortedSessionIds) {
      await lockEntity(tx, `session-flag:${sessionId}`);
    }
    if (typeof tx.sessionFlag?.findMany === "function") {
      const liveFlags = await tx.sessionFlag.findMany({
        where: { sessionId: { in: sortedSessionIds } },
      });
      const flagsBySession = new Map<string, typeof liveFlags>();
      for (const flag of liveFlags) {
        const list = flagsBySession.get(flag.sessionId) ?? [];
        list.push(flag);
        flagsBySession.set(flag.sessionId, list);
      }
      for (const session of before) {
        session.flags = flagsBySession.get(session.id) ?? [];
      }
    }
    const review = await attendanceCorrectionReview(
      tx,
      primary,
      before,
      primaryCohortId,
      input,
    );
    if (review.blocker)
      throw new TRPCError({ code: "CONFLICT", message: review.blocker });
    return withAutomaticRecoveryCheckpoint(
      tx,
      { adapter: "ATTENDANCE", sourceId: input.id },
      actor,
      async () => {
        const preserveStoredHours = !review.evidenceChanged;
        for (const s of before) {
          const nextDurationMin =
            preserveStoredHours && typeof s.durationMin === "number"
              ? s.durationMin
              : computed.durationMin;
          const nextShFactor =
            s.id !== primaryId || !review.creditPrimary
              ? 0
              : preserveStoredHours && typeof s.shFactor === "number"
                ? s.shFactor
                : computed.shFactor;
          const nextShCount =
            s.id !== primaryId || !review.creditPrimary
              ? 0
              : preserveStoredHours && typeof s.shCount === "number"
                ? s.shCount
                : computed.shCount;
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
              durationMin: nextDurationMin,
              shFactor: nextShFactor,
              shCount: nextShCount,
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
        const settledDeferredPendingTuteeIds = new Set<string>();
        if (
          review.releasingSubmissionHold &&
          primaryCohortId &&
          typeof reconcileDeferredCohortExcusesOnHoldRelease === "function"
        ) {
          const deferredOutcome = await withRecoveryDeliverySource(
            tx,
            { entity: "Session", recordId: primaryId },
            () =>
              reconcileDeferredCohortExcusesOnHoldRelease(tx, {
                cohortId: primaryCohortId,
                tutorStatus: input.tutorStatus,
                tutees,
                reviewerUserId: actor.id,
                now: reviewedAt,
                disciplineEnabled: features.DISCIPLINE,
                skipRemovalReviewNotice: true,
              }),
          );
          for (const settledId of deferredOutcome.settledPendingTuteeIds) {
            settledDeferredPendingTuteeIds.add(settledId);
          }
        }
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
          if (
            wasEffectivelyExcused &&
            !isNowEffectivelyExcused &&
            !settledDeferredPendingTuteeIds.has(tt.tuteeId)
          ) {
            await reconcileExcuseAutoRedCardOnRevocation(tx, {
              tuteeId: tt.tuteeId,
              revokedExcuseId: cohortExcuseId ?? `session:${primaryId}`,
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
            releasingSubmissionHold: review.releasingSubmissionHold,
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

          // Evaluate excuse-threshold auto red-card awarding whenever an attendance
          // correction transitions a tutee into an effective excused absence — both
          // with a linked SessionTuteeExcuse row and on retroactive admin corrections
          // without one (so the 3-excused-absence milestone can never be skipped).
          if (
            !wasEffectivelyExcused &&
            isNowEffectivelyExcused &&
            features.DISCIPLINE &&
            !settledDeferredPendingTuteeIds.has(tt.tuteeId)
          ) {
            await withRecoveryDeliverySource(
              tx,
              { entity: "Session", recordId: primaryId },
              () =>
                maybeAwardExcuseRedCard(
                  tx,
                  primaryCohortId && cohortExcuseId
                    ? {
                        excuseId: cohortExcuseId,
                        cohortId: primaryCohortId,
                        tuteeId: tt.tuteeId,
                        subjectLabel,
                        now: reviewedAt,
                        deferRemovalSync: true,
                      }
                    : {
                        excuseId: null,
                        cohortId: primaryCohortId,
                        sessionId: primaryId,
                        excludeBlockKey: primaryCohortId
                          ? undefined
                          : `block:${primaryId}`,
                        tuteeId: tt.tuteeId,
                        subjectLabel,
                        now: reviewedAt,
                        deferRemovalSync: true,
                      },
                ),
            );
          }

          await syncPunishmentRemoval(tx, tt.tuteeId, {
            prelockedProfiles: true,
          });
        }
        const flaggedSiblingIds = before
          .filter(
            (session) => session.id !== primaryId && session.flags.length > 0,
          )
          .map((session) => session.id)
          .sort();
        if (review.evidenceChanged) {
          await reconsiderSessionFlag(tx, primaryId);
          for (const siblingId of flaggedSiblingIds) {
            await reconsiderSessionFlag(tx, siblingId);
          }
        } else if (options?.refreshPatrol) {
          await reconsiderSessionFlag(tx, primaryId, { source: "patrol" });
          for (const siblingId of flaggedSiblingIds) {
            await reconsiderSessionFlag(tx, siblingId, { source: "patrol" });
          }
        }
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
