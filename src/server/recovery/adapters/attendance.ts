import { TRPCError } from "@trpc/server";
import { z } from "zod";
import {
  attendanceCorrectionInput,
  attendanceCorrectionReview,
  correctAttendance,
  planAttendanceAutoCardReconciliation,
  resolveActivePairingCoTuteeIds,
} from "~/server/corrections/attendance";
import { lockAttendanceSchedule } from "~/server/attendance-schedule-lock";
import { executionParticipantId } from "~/server/participant-execution";
import { getFeatures } from "~/server/program/features";
import { getProgramTimingSettings } from "~/server/program/timing-settings-reader";
import { countTuteeEffectiveExcusedAbsences } from "~/server/session-planning/tutee-excuse";
import { lockEntity, type TransactionDb } from "~/server/transactions";
import { recoveryHash, recoveryJson } from "../capture";
import {
  UnsupportedCheckpointSnapshot,
  type CheckpointAdapter,
  type CheckpointJournalChange,
} from "../checkpoint-contract";
import {
  fieldsOnly,
  participantIdentity,
  preservedCheckpointChange,
} from "./shared";
import {
  correctionParticipant,
  correctionParticipantState,
  inspectCorrectionRestoration,
  lockCorrectionAssignments,
} from "./correction-state";
import {
  independentCard,
  lockCorrectionTutees,
  supportedCardConsequence,
} from "./card";

const inputSchema = z
  .object(attendanceCorrectionInput.shape)
  .omit({ id: true, expectedUpdatedAt: true, reason: true });
const snapshot = z.object({
  version: z.literal(1),
  id: z.string(),
  structureHash: z.string(),
  tutorBindingHash: z.string(),
  input: inputSchema,
  participants: z.array(correctionParticipant),
  flagIds: z.array(z.string()),
});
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
async function state(tx: TransactionDb, id: string) {
  const requested = await tx.session.findUnique({ where: { id } });
  if (!requested) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: "Session not found.",
    });
  }
  const primaryId = requested.mergeGroupId ?? requested.id;
  const sessions = await tx.session.findMany({
    where: { OR: [{ id: primaryId }, { mergeGroupId: primaryId }] },
    include: {
      tutees: { orderBy: { tuteeId: "asc" } },
      cards: { orderBy: { id: "asc" } },
      flags: true,
    },
    orderBy: { id: "asc" },
  });
  const primary = sessions.find((row) => row.id === primaryId);
  if (!primary) throw new Error("Attendance primary record is missing.");
  const tutorIdentity = await participantIdentity(tx, "TUTOR", primary.tutorId);
  const tuteeIds = [
    ...new Set(
      sessions.flatMap((row) => row.tutees.map((link) => link.tuteeId)),
    ),
  ].sort();
  const participants = [];
  for (const tuteeId of tuteeIds)
    participants.push(await correctionParticipantState(tx, tuteeId));
  const deductions = await tx.serviceHourAdjustment.findMany({
    where: {
      id: {
        in: sessions.flatMap((row) =>
          row.flags.map((flag) => `flag:${flag.id}`),
        ),
      },
    },
    orderBy: { id: "asc" },
  });
  const structure = sessions.map((row) => ({
    id: row.id,
    tutorId: row.tutorId,
    pairingId: row.pairingId,
    mergeGroupId: row.mergeGroupId,
    timeSlotId: row.timeSlotId,
    planningCohortId: row.planningCohortId,
    schoolYear: row.schoolYear,
    quarter: row.quarter,
    roster: row.tutees.map((link) => link.tuteeId),
  }));
  const primaryCohortId =
    primary.planningCohortId ??
    sessions.find((row) => row.planningCohortId)?.planningCohortId ??
    null;
  const cohortExcuseByParticipantId: Record<string, string> = {};
  let cohortExcuses: Array<{ id: string; tuteeId: string; status: string }> =
    [];
  if (
    primaryCohortId &&
    participants.length > 0 &&
    typeof tx.sessionTuteeExcuse?.findMany === "function"
  ) {
    const pinnedBySource = new Map<string, string>();
    const sourceByPinned = new Map<string, string>();
    if (
      typeof tx.sessionPlanParticipant?.findMany === "function" &&
      typeof tx.sessionParticipantExecution?.findMany === "function"
    ) {
      const planParticipants = await tx.sessionPlanParticipant.findMany({
        where: { cohortId: primaryCohortId },
        select: { id: true, tuteeId: true },
      });
      if (planParticipants.length > 0) {
        const pinnedRows = await tx.sessionParticipantExecution.findMany({
          where: {
            participantId: { in: planParticipants.map((row) => row.id) },
          },
          select: { participantId: true, tuteeId: true },
        });
        const pinnedByParticipant = new Map(
          pinnedRows.map((row) => [row.participantId, row.tuteeId]),
        );
        for (const planParticipant of planParticipants) {
          const pinnedId = pinnedByParticipant.get(planParticipant.id);
          if (pinnedId) {
            pinnedBySource.set(planParticipant.tuteeId, pinnedId);
            sourceByPinned.set(pinnedId, planParticipant.tuteeId);
          }
        }
      }
    }
    const lookupIds = new Set<string>();
    for (const participant of participants) {
      for (const sourceId of participant.execution.sourceIds) {
        lookupIds.add(sourceId);
        const pinned = pinnedBySource.get(sourceId);
        if (pinned) lookupIds.add(pinned);
        const rawSource = sourceByPinned.get(sourceId);
        if (rawSource) lookupIds.add(rawSource);
      }
    }
    cohortExcuses = await tx.sessionTuteeExcuse.findMany({
      where: {
        cohortId: primaryCohortId,
        tuteeId: { in: [...lookupIds] },
      },
      select: { id: true, tuteeId: true, status: true },
      orderBy: { id: "asc" },
    });
    for (const participant of participants) {
      const ownIds = new Set<string>(participant.execution.sourceIds);
      for (const sourceId of participant.execution.sourceIds) {
        const pinned = pinnedBySource.get(sourceId);
        if (pinned) ownIds.add(pinned);
        const rawSource = sourceByPinned.get(sourceId);
        if (rawSource) ownIds.add(rawSource);
      }
      const matched = cohortExcuses.find((row) => ownIds.has(row.tuteeId));
      if (matched) cohortExcuseByParticipantId[participant.record.id] = matched.id;
    }
  }
  const cohortExcuseIdSet = new Set(cohortExcuses.map((row) => row.id));
  const seenCohortExcuseCardIds = new Set<string>();
  const cohortExcuseCards = participants.flatMap((participant) =>
    participant.cards.filter((card) => {
      if (
        card.source !== "AUTO" ||
        typeof card.excuseId !== "string" ||
        !cohortExcuseIdSet.has(card.excuseId) ||
        seenCohortExcuseCardIds.has(card.id)
      ) {
        return false;
      }
      seenCohortExcuseCardIds.add(card.id);
      return true;
    }),
  );
  return {
    primary,
    primaryCohortId,
    sessions,
    tutorIdentity,
    tuteeIds,
    participants,
    deductions,
    structure,
    cohortExcuses,
    cohortExcuseByParticipantId,
    cohortExcuseCards,
    features: await getFeatures(tx),
    timing: await getProgramTimingSettings(tx),
  };
}
function correctionInput(current: Awaited<ReturnType<typeof state>>) {
  const input = inputSchema.parse({
    ...current.primary,
    tutees: current.tuteeIds.map((id) => {
      const row = current.sessions
        .flatMap((session) => session.tutees)
        .find((entry) => entry.tuteeId === id)!;
      return {
        tuteeId: id,
        status: row.status,
        absenceReason: row.absenceReason,
      };
    }),
  });
  // Capture must satisfy the writer's cross-field refinements as well as shape.
  // Invalid legacy evidence is recorded as unsupported by automatic capture.
  attendanceCorrectionInput.parse({
    ...input,
    id: current.primary.id,
    expectedUpdatedAt: current.primary.updatedAt,
    reason: "Validate captured attendance",
  });
  return input;
}
export const attendanceCheckpointAdapter: CheckpointAdapter = {
  id: "ATTENDANCE",
  version: 1,
  sourceEntity: "Session",
  directRoles: ["ADMIN", "HEAD"],
  async lock(tx, id, raw) {
    await lockAttendanceSchedule(tx);
    await lockCorrectionAssignments(tx);
    const requested = await tx.session.findUnique({ where: { id } });
    if (!requested) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: "Session not found.",
      });
    }
    const primaryId = requested.mergeGroupId ?? requested.id;
    await lockEntity(tx, `attendance-correction:${primaryId}`);
    const sessions = await tx.session.findMany({
      where: { OR: [{ id: primaryId }, { mergeGroupId: primaryId }] },
      select: {
        id: true,
        tutorId: true,
        date: true,
        tutees: { select: { tuteeId: true } },
      },
      orderBy: { id: "asc" },
    });
    const primary = sessions.find((row) => row.id === primaryId);
    if (!primary) throw new Error("Attendance primary record is missing.");
    const saved = raw ? snapshot.parse(raw) : null;
    const dates = [
      ...new Set(
        [primary.date, ...(saved ? [saved.input.date] : [])].map((date) =>
          date.toISOString().slice(0, 10),
        ),
      ),
    ].sort();
    for (const date of dates)
      await lockEntity(tx, `attendance-day:${primary.tutorId}:${date}`);
    const baseTuteeIds = [
      ...new Set([
        ...sessions.flatMap((row) => row.tutees.map((link) => link.tuteeId)),
        ...(saved ? saved.input.tutees.map((entry) => entry.tuteeId) : []),
        ...(saved ? saved.participants.map((participant) => participant.id) : []),
      ]),
    ];
    const resolvedBaseTuteeIds = new Set<string>(baseTuteeIds);
    if (typeof tx.participantConsolidation?.findUnique === "function") {
      for (const tuteeId of baseTuteeIds) {
        resolvedBaseTuteeIds.add(
          await executionParticipantId(tx, "TUTEE", tuteeId),
        );
      }
    }
    const coTuteeIds = await resolveActivePairingCoTuteeIds(tx, [
      ...resolvedBaseTuteeIds,
    ]);
    await lockCorrectionTutees(tx, [...baseTuteeIds, ...coTuteeIds]);
    for (const sessionId of sessions.map((row) => row.id).sort()) {
      await lockEntity(tx, `session-flag:${sessionId}`);
    }
  },
  async capture(tx, id) {
    const current = await state(tx, id);
    const input = correctionInput(current);
    for (const session of current.sessions) {
      const common = inputSchema.parse({ ...session, tutees: input.tutees });
      if (
        session.tutorId !== current.primary.tutorId ||
        recoveryHash(common) !== recoveryHash(input)
      )
        throw new UnsupportedCheckpointSnapshot(
          "Merged attendance has differing shared evidence; its earlier rows cannot be flattened into one correction.",
        );
    }
    // A merged block must have one coherent correction input before capture.
    for (const session of current.sessions)
      for (const row of session.tutees) {
        const chosen = input.tutees.find(
          (entry) => entry.tuteeId === row.tuteeId,
        )!;
        if (
          chosen.status !== row.status ||
          chosen.absenceReason !== row.absenceReason
        )
          throw new UnsupportedCheckpointSnapshot(
            "Merged attendance has conflicting student evidence; its earlier state cannot be safely replayed.",
          );
      }
    return {
      snapshot: recoveryJson(
        snapshot.parse({
          version: 1,
          id,
          structureHash: recoveryHash(current.structure),
          tutorBindingHash: recoveryHash(current.tutorIdentity.binding),
          input,
          participants: current.participants.map((row) => row.snapshot),
          flagIds: current.sessions.flatMap((row) =>
            row.flags.map((flag) => flag.id),
          ),
        }),
      ),
      scope: [
        { entity: "Tutor", recordId: current.primary.tutorId },
        ...current.sessions.map((row) => ({
          entity: "Session",
          recordId: row.id,
        })),
        ...current.tuteeIds.map((recordId) => ({ entity: "Tutee", recordId })),
        ...current.participants.flatMap((row) =>
          row.memberships.map((link) => ({
            entity: "Pairing",
            recordId: link.pairingId,
          })),
        ),
        ...current.participants.flatMap((row) =>
          row.groupPairings.map((pairing) => ({
            entity: "Pairing",
            recordId: pairing.id,
          })),
        ),
        ...[
          ...new Set([
            ...current.sessions.flatMap((row) =>
              row.cards.map((card) => card.id),
            ),
            ...current.cohortExcuseCards.map((card) => card.id),
          ]),
        ].map((recordId) => ({
          entity: "DisciplinaryCard",
          recordId,
        })),
      ],
    };
  },
  async inspect(tx, id, raw, context) {
    const saved = snapshot.parse(raw);
    const current = await state(tx, id);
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
          (card): card is typeof card & { excuseId: string } =>
            card.source === "AUTO" &&
            card.color === "RED" &&
            card.reviewStatus === "VALID" &&
            Boolean(card.excuseId),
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
          excuseId: card.excuseId,
          reviewStatus: card.reviewStatus,
          reviewedById: card.reviewedById,
          hasRejectedAppeal: rejectedAppealCardIds.has(card.id),
          reason: card.reason,
          createdAt: card.createdAt,
        }));
        const existingAutoExcuseCards = participant.cards
          .filter(
            (card): card is typeof card & { excuseId: string } =>
              card.source === "AUTO" &&
              card.color === "RED" &&
              Boolean(card.excuseId) &&
              (card.reviewStatus !== "INVALID" || card.reviewedById !== null),
          )
          .map((card) => ({
            id: card.id,
            excuseId: card.excuseId,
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
    const saved = snapshot.parse(raw);
    const current = await state(tx, id);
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
