import { parseExcuseAutoRedCardReason } from "~/lib/tutee-excuse";
import {
  attendanceCorrectionReview,
  correctAttendance,
  planAttendanceAutoCardReconciliation,
} from "~/server/corrections/attendance";
import { countTuteeEffectiveExcusedAbsences } from "~/server/session-planning/tutee-excuse";
import { recoveryHash, recoveryJson } from "../capture";
import {
  attendanceCheckpointState,
  attendanceSnapshotSchema,
  captureAdapters,
} from "../checkpoint-capture-adapters";
import type {
  CheckpointAdapter,
  CheckpointJournalChange,
} from "../checkpoint-contract";
import { fieldsOnly, preservedCheckpointChange } from "./shared";
import { inspectCorrectionRestoration } from "./correction-state";
import { independentCard, supportedCardConsequence } from "./card";

const sessionFields = [
  "date",
  "startMin",
  "endMin",
  "tutorStatus",
  "tutorAbsentReason",
  "comments",
  "online",
  "actualRoomId",
  "ratingPreparedness",
  "ratingParticipation",
  "ratingUnderstanding",
  "ratingBehavior",
  "ratingProgress",
  "month",
  "durationMin",
  "shFactor",
  "shCount",
  "updatedAt",
];
const object = (value: CheckpointJournalChange["recordKey"]) =>
  value && typeof value === "object" && !Array.isArray(value) ? value : {};

export const attendanceCheckpointAdapter: CheckpointAdapter = {
  id: captureAdapters.ATTENDANCE.id,
  version: captureAdapters.ATTENDANCE.version,
  sourceEntity: captureAdapters.ATTENDANCE.sourceEntity,
  directRoles: captureAdapters.ATTENDANCE.directRoles,
  lock: captureAdapters.ATTENDANCE.lock,
  capture: captureAdapters.ATTENDANCE.capture,
  async inspect(tx, id, raw, context) {
    const saved = attendanceSnapshotSchema.parse(raw);
    const current = await attendanceCheckpointState(tx, id);
    const blockers: string[] = [];
    if (
      saved.id !== id ||
      saved.structureHash !== recoveryHash(current.structure) ||
      saved.tutorBindingHash !== recoveryHash(current.tutorIdentity.binding)
    )
      blockers.push(
        "Attendance ownership, merge structure, roster, period or original scheduling association changed.",
      );
    const review = await attendanceCorrectionReview(
      tx,
      current.primary,
      current.sessions,
      current.primaryCohortId,
      saved.input,
    );
    if (review.blocker) blockers.push(review.blocker);
    const restorationEvidence = [];
    for (const participant of current.participants) {
      const before = saved.participants.find(
        (row) => row.id === participant.record.id,
      );
      if (!before) blockers.push("Attendance has an uncaptured participant.");
      else {
        const desired = saved.input.tutees.find(
          (row) => row.tuteeId === participant.record.id,
        )!;
        const wasEffectivelyExcused = current.sessions.some(
          (session) =>
            session.tutorStatus !== "TUTOR_ABSENT" &&
            session.tutees.some(
              (row) =>
                row.tuteeId === participant.record.id &&
                row.status === "EXCUSED_ABSENT",
            ),
        );
        const isNowEffectivelyExcused =
          saved.input.tutorStatus !== "TUTOR_ABSENT" &&
          desired.status === "EXCUSED_ABSENT";
        const cohortExcuseId =
          current.cohortExcuseByParticipantId[participant.record.id] ?? null;
        const otherEffectiveExcusedCount =
          wasEffectivelyExcused !== isNowEffectivelyExcused
            ? await countTuteeEffectiveExcusedAbsences(
                tx,
                participant.execution.sourceIds,
                current.primaryCohortId
                  ? { excludeCohortId: current.primaryCohortId }
                  : { excludeBlockKey: `block:${current.primary.id}` },
              )
            : 0;
        const rawValidAutoExcuseCards = participant.cards.filter(
          (card) =>
            card.source === "AUTO" &&
            card.color === "RED" &&
            card.reviewStatus === "VALID" &&
            (Boolean(card.excuseId) ||
              parseExcuseAutoRedCardReason(card.reason) !== null),
        );
        const unreviewedValidAutoCardIds = rawValidAutoExcuseCards
          .filter((card) => card.reviewedById === null)
          .map((card) => card.id);
        const rejectedAppeals =
          unreviewedValidAutoCardIds.length > 0 &&
          typeof tx.studentAppeal?.findMany === "function"
            ? await tx.studentAppeal.findMany({
                where: {
                  cardId: { in: unreviewedValidAutoCardIds },
                  state: "REJECTED",
                },
                select: { cardId: true },
              })
            : [];
        const rejectedAppealCardIds = new Set(
          rejectedAppeals.map((row) => row.cardId),
        );
        const validAutoExcuseCards = rawValidAutoExcuseCards.map((card) => ({
          id: card.id,
          excuseId:
            card.excuseId ?? (card.sessionId ? `session:${card.sessionId}` : ""),
          reviewStatus: card.reviewStatus,
          reviewedById: card.reviewedById,
          hasRejectedAppeal: rejectedAppealCardIds.has(card.id),
          reason: card.reason,
          createdAt: card.createdAt,
        }));
        const existingAutoExcuseCards = participant.cards
          .filter(
            (card) =>
              card.source === "AUTO" &&
              card.color === "RED" &&
              (Boolean(card.excuseId) ||
                parseExcuseAutoRedCardReason(card.reason) !== null) &&
              (card.reviewStatus !== "INVALID" || card.reviewedById !== null),
          )
          .map((card) => ({
            id: card.id,
            excuseId:
              card.excuseId ??
              (card.sessionId ? `session:${card.sessionId}` : ""),
            reviewStatus: card.reviewStatus,
            reviewedById: card.reviewedById,
            reason: card.reason,
            createdAt: card.createdAt,
          }));
        const alreadyAwardedForCohortExcuse = Boolean(
          cohortExcuseId &&
            participant.cards.some(
              (card) =>
                card.excuseId === cohortExcuseId &&
                (card.reviewStatus !== "INVALID" || card.reviewedById !== null),
            ),
        );
        const cardPlan = planAttendanceAutoCardReconciliation({
          tuteeId: participant.record.id,
          nextTutorStatus: saved.input.tutorStatus,
          nextTuteeStatus: desired.status,
          disciplineEnabled: current.features.DISCIPLINE,
          beforeSessions: current.sessions,
          releasingSubmissionHold: review.releasingSubmissionHold,
          excusedAbsencesPerRedCard:
            current.timing.tuteeExcusedAbsencesPerRedCard,
          otherEffectiveExcusedCount,
          validAutoExcuseCards,
          existingAutoExcuseCards,
          cohortExcuseId,
          revokedExcuseId: cohortExcuseId ?? `session:${current.primary.id}`,
          alreadyAwardedForCohortExcuse,
        });
        const restoration = await inspectCorrectionRestoration(
          tx,
          before,
          participant,
          {
            reviews: cardPlan.invalidateIds.map((cardId) => ({
              id: cardId,
              reviewStatus: "INVALID" as const,
            })),
            addedRed: cardPlan.addedRed,
          },
        );
        blockers.push(...restoration.blockers);
        restorationEvidence.push(restoration.evidence);
      }
    }
    const sessionIds = new Set(current.sessions.map((row) => row.id));
    const blockPairingIds = new Set(
      current.sessions.flatMap((row) => (row.pairingId ? [row.pairingId] : [])),
    );
    const primaryCohort =
      current.primaryCohortId &&
      typeof tx.sessionPlanCohort?.findUnique === "function"
        ? await tx.sessionPlanCohort.findUnique({
            where: { id: current.primaryCohortId },
            select: { planId: true },
          })
        : null;
    const relatedCohortIds = new Set<string>(
      current.primaryCohortId ? [current.primaryCohortId] : [],
    );
    const relatedPlanIds = new Set<string>(
      primaryCohort?.planId ? [primaryCohort.planId] : [],
    );
    if (
      current.primaryCohortId === null &&
      blockPairingIds.size > 0 &&
      typeof tx.sessionPlanAssignment?.findMany === "function"
    ) {
      const existingPlanAssignments = await tx.sessionPlanAssignment.findMany({
        where: { pairingId: { in: [...blockPairingIds] } },
        select: { planId: true },
      });
      for (const row of existingPlanAssignments) relatedPlanIds.add(row.planId);
    }
    const relatedSessionIds = new Set<string>(sessionIds);
    for (const change of context.changes) {
      const beforeObj = object(change.before);
      const afterObj = object(change.after);
      const keyObj = object(change.recordKey);
      if (change.entity === "Session") {
        const sid = typeof keyObj.id === "string" ? keyObj.id : null;
        if (
          sid &&
          (beforeObj.mergeGroupId === current.primary.id ||
            afterObj.mergeGroupId === current.primary.id ||
            (current.primaryCohortId !== null &&
              (beforeObj.planningCohortId === current.primaryCohortId ||
                afterObj.planningCohortId === current.primaryCohortId)))
        ) {
          relatedSessionIds.add(sid);
        }
      } else if (
        change.entity === "SessionPlanCohort" &&
        current.primaryCohortId !== null &&
        keyObj.id === current.primaryCohortId
      ) {
        if (typeof beforeObj.planId === "string")
          relatedPlanIds.add(beforeObj.planId);
        if (typeof afterObj.planId === "string")
          relatedPlanIds.add(afterObj.planId);
      } else if (
        change.entity === "SessionPlanAssignment" &&
        current.primaryCohortId === null
      ) {
        const bPair =
          typeof beforeObj.pairingId === "string" ? beforeObj.pairingId : null;
        const aPair =
          typeof afterObj.pairingId === "string" ? afterObj.pairingId : null;
        if (
          (bPair !== null && blockPairingIds.has(bPair)) ||
          (aPair !== null && blockPairingIds.has(aPair))
        ) {
          if (typeof beforeObj.planId === "string")
            relatedPlanIds.add(beforeObj.planId);
          if (typeof afterObj.planId === "string")
            relatedPlanIds.add(afterObj.planId);
        }
      }
    }
    const cohortExcuseIds = new Set(current.cohortExcuses.map((row) => row.id));
    const isOwnAutoCard = (body: Record<string, unknown>) =>
      body.source === "AUTO" &&
      ((typeof body.sessionId === "string" && sessionIds.has(body.sessionId)) ||
        (typeof body.excuseId === "string" &&
          cohortExcuseIds.has(body.excuseId)));
    const flagIds = new Set([
      ...saved.flagIds,
      ...current.sessions.flatMap((row) => row.flags.map((flag) => flag.id)),
      ...context.changes.flatMap((change) => {
        const sessionId = object(change.after ?? change.before).sessionId;
        const flagId = object(change.recordKey).id;
        return change.entity === "SessionFlag" && typeof sessionId === "string"
          && sessionIds.has(sessionId) && typeof flagId === "string" ? [flagId] : [];
      }),
    ]);
    const tuteeIds = new Set(current.tuteeIds);
    const direct = (change: CheckpointJournalChange) =>
      typeof object(change.recordKey).id === "string" &&
      sessionIds.has(object(change.recordKey).id as string) &&
      fieldsOnly(change, "Session", sessionFields);
    const events = new Set(
      context.changes.filter(direct).map((row) => row.eventId),
    );
    // Because Tutor is in tracked scope, later writes for a different session or
    // session plan of the same tutor are recorded on this action's journal.
    // Treat unrelated Session/SessionTutee/SessionFlag and SessionPlan* rows
    // outside this block's sessions/cohort/pairings as independent preserved facts.
    const unrelatedSessionOrPlanning = (change: CheckpointJournalChange) => {
      if (events.has(change.eventId)) return false;
      const beforeObj = object(change.before);
      const afterObj = object(change.after);
      const key = object(change.recordKey);
      if (change.entity === "Session") {
        const sid = typeof key.id === "string" ? key.id : null;
        return (
          sid !== null &&
          !relatedSessionIds.has(sid) &&
          beforeObj.mergeGroupId !== current.primary.id &&
          afterObj.mergeGroupId !== current.primary.id &&
          (current.primaryCohortId === null ||
            (beforeObj.planningCohortId !== current.primaryCohortId &&
              afterObj.planningCohortId !== current.primaryCohortId))
        );
      }
      if (change.entity === "SessionTutee") {
        const kSid = typeof key.sessionId === "string" ? key.sessionId : null;
        const bSid =
          typeof beforeObj.sessionId === "string" ? beforeObj.sessionId : null;
        const aSid =
          typeof afterObj.sessionId === "string" ? afterObj.sessionId : null;
        return (
          (kSid !== null || bSid !== null || aSid !== null) &&
          (!kSid || !relatedSessionIds.has(kSid)) &&
          (!bSid || !relatedSessionIds.has(bSid)) &&
          (!aSid || !relatedSessionIds.has(aSid))
        );
      }
      if (change.entity === "SessionFlag") {
        const fid = typeof key.id === "string" ? key.id : null;
        const bSid =
          typeof beforeObj.sessionId === "string" ? beforeObj.sessionId : null;
        const aSid =
          typeof afterObj.sessionId === "string" ? afterObj.sessionId : null;
        return (
          (bSid !== null || aSid !== null) &&
          (!bSid || !relatedSessionIds.has(bSid)) &&
          (!aSid || !relatedSessionIds.has(aSid)) &&
          (!fid || !flagIds.has(fid))
        );
      }
      if (change.entity === "SessionPlan") {
        const pid = typeof key.id === "string" ? key.id : null;
        return pid !== null && !relatedPlanIds.has(pid);
      }
      if (change.entity === "SessionPlanCohort") {
        const cid = typeof key.id === "string" ? key.id : null;
        const bPid =
          typeof beforeObj.planId === "string" ? beforeObj.planId : null;
        const aPid =
          typeof afterObj.planId === "string" ? afterObj.planId : null;
        return (
          cid !== null &&
          !relatedCohortIds.has(cid) &&
          (!bPid || !relatedPlanIds.has(bPid)) &&
          (!aPid || !relatedPlanIds.has(aPid))
        );
      }
      if (change.entity === "SessionPlanAssignment") {
        const bPid =
          typeof beforeObj.planId === "string" ? beforeObj.planId : null;
        const aPid =
          typeof afterObj.planId === "string" ? afterObj.planId : null;
        const bPair =
          typeof beforeObj.pairingId === "string" ? beforeObj.pairingId : null;
        const aPair =
          typeof afterObj.pairingId === "string" ? afterObj.pairingId : null;
        return (
          (bPid !== null || aPid !== null || bPair !== null || aPair !== null) &&
          (!bPid || !relatedPlanIds.has(bPid)) &&
          (!aPid || !relatedPlanIds.has(aPid)) &&
          (current.primaryCohortId !== null ||
            ((!bPair || !blockPairingIds.has(bPair)) &&
              (!aPair || !blockPairingIds.has(aPair))))
        );
      }
      if (change.entity === "SessionPlanParticipant") {
        const bCid =
          typeof beforeObj.cohortId === "string" ? beforeObj.cohortId : null;
        const aCid =
          typeof afterObj.cohortId === "string" ? afterObj.cohortId : null;
        const bPid =
          typeof beforeObj.planId === "string" ? beforeObj.planId : null;
        const aPid =
          typeof afterObj.planId === "string" ? afterObj.planId : null;
        return (
          (bCid !== null || aCid !== null || bPid !== null || aPid !== null) &&
          (!bCid || !relatedCohortIds.has(bCid)) &&
          (!aCid || !relatedCohortIds.has(aCid)) &&
          (!bPid || !relatedPlanIds.has(bPid)) &&
          (!aPid || !relatedPlanIds.has(aPid))
        );
      }
      if (
        change.entity === "SessionPlanningSuggestion" ||
        change.entity === "SessionPlanningRequest"
      ) {
        const bPid =
          typeof beforeObj.planId === "string" ? beforeObj.planId : null;
        const aPid =
          typeof afterObj.planId === "string" ? afterObj.planId : null;
        return (
          (bPid !== null || aPid !== null) &&
          (!bPid || !relatedPlanIds.has(bPid)) &&
          (!aPid || !relatedPlanIds.has(aPid))
        );
      }
      if (change.entity === "SessionTuteeExcuse") {
        const eid = typeof key.id === "string" ? key.id : null;
        const bCid =
          typeof beforeObj.cohortId === "string" ? beforeObj.cohortId : null;
        const aCid =
          typeof afterObj.cohortId === "string" ? afterObj.cohortId : null;
        return (
          (bCid !== null || aCid !== null) &&
          (!eid || !cohortExcuseIds.has(eid)) &&
          (!bCid || !relatedCohortIds.has(bCid)) &&
          (!aCid || !relatedCohortIds.has(aCid))
        );
      }
      return false;
    };
    const supported = (change: CheckpointJournalChange) => {
      if (
        preservedCheckpointChange(change) ||
        direct(change) ||
        unrelatedSessionOrPlanning(change)
      )
        return true;
      const body = object(change.after ?? change.before);
      // Other cards keep their current judgment. A later manual judgment of this
      // block's own automatic card needs its own review before overwriting it.
      if (
        !isOwnAutoCard(body) &&
        current.tuteeIds.some((tuteeId) => independentCard(change, "", tuteeId))
      )
        return true;
      if (!events.has(change.eventId)) return false;
      const key = object(change.recordKey);
      if (
        fieldsOnly(change, "SessionTutee", ["status", "absenceReason"]) ||
        (change.entity === "SessionTutee" &&
          change.operation === "UPDATE" &&
          Array.isArray(change.changedFields) &&
          change.changedFields.length === 0)
      )
        return (
          typeof key.sessionId === "string" &&
          sessionIds.has(key.sessionId) &&
          typeof key.tuteeId === "string" &&
          tuteeIds.has(key.tuteeId)
        );
      if (change.entity === "DisciplinaryCard" && isOwnAutoCard(body))
        return (
          change.operation === "INSERT" ||
          fieldsOnly(change, "DisciplinaryCard", [
            "reviewStatus",
            "reviewNote",
            "reviewedById",
            "reviewedAt",
            "updatedAt",
          ])
        );
      if (
        change.entity === "SessionFlag" &&
        typeof body.sessionId === "string" &&
        sessionIds.has(body.sessionId)
      )
        return (
          ["INSERT", "DELETE"].includes(change.operation) ||
          fieldsOnly(change, "SessionFlag", [
            "expected",
            "observed",
            "state",
            "decisionNote",
            "resolvedAt",
            "resolvedById",
            "resolvedByName",
          ])
        );
      if (
        change.entity === "ServiceHourAdjustment" &&
        change.operation === "DELETE" &&
        typeof key.id === "string" &&
        [...flagIds].some((flagId) => key.id === `flag:${flagId}`)
      )
        return true;
      return supportedCardConsequence(
        change,
        tuteeIds,
        events,
        new Set(
          current.participants.flatMap((participant) =>
            participant.removals
              .filter((row) => row.kind === "PUNISHMENT")
              .map((row) => row.id),
          ),
        ),
        new Set(
          saved.participants.flatMap((participant) => [
            ...participant.memberships.map((row) => row.pairingId),
            ...participant.groupPairingIds,
          ]),
        ),
      );
    };
    if (context.changes.some((change) => !supported(change)))
      blockers.push(
        "Independent attendance, patrol, card or membership decisions require their own correction.",
      );
    return {
      current: recoveryJson({ ...current, restorationEvidence }),
      compensatedEventIds: [...events],
      blockers,
      warnings: [
        "Patrol evidence is evaluated again. A previous flag decision or service-hour deduction is never copied back.",
      ],
      effects: [
        "Apply a new attendance correction across the complete merged block.",
        "Recompute service hours, automatic absence cards and punishment consequences.",
        "Reopen the current discrepancy for fresh review when applicable.",
      ],
      preserved: [
        "Original submissions, correction audits and merged-block associations.",
        "Independent cards, patrol observations, access restrictions and consent.",
      ],
    };
  },
  async apply(tx, id, raw, actor, reason) {
    const saved = attendanceSnapshotSchema.parse(raw);
    const current = await attendanceCheckpointState(tx, id);
    await correctAttendance(
      tx,
      {
        ...saved.input,
        id: current.primary.id,
        expectedUpdatedAt: current.primary.updatedAt,
        reason: reason.slice(0, 1000),
      },
      actor,
      { refreshPatrol: true },
    );
    return {
      sessionId: current.primary.id,
      mergedSessionIds: current.sessions.map((row) => row.id),
      hoursRecomputed: true,
      flagReview: "FRESH",
    };
  },
};
