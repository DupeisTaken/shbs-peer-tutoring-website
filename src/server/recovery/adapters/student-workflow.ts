import type { Prisma } from "../../../../generated/prisma";
import { activeDroppedSubjectIds } from "~/lib/subject-drop";
import { assignedSignupSubjects, droppedSignupSubjects, normalizeStudentSignupAnswers, restoreStudentSignupAnswers } from "~/server/student-signup-state";
import {
  captureAdapters,
  serializeSubjectDropReviews,
  studentWorkflowOwnerIds,
  studentWorkflowSavedSchema,
  studentWorkflowState,
} from "../checkpoint-capture-adapters";
export { studentWorkflowOwnerIds };
import type { TransactionDb } from "~/server/transactions";
import { recoveryHash, recoveryJson } from "../capture";
import type { CheckpointAdapter, CheckpointJournalChange } from "../checkpoint-contract";
import { createRecoveryWorkflowDraft } from "../workflow-draft";
import { tuteeCheckpointAdapter } from "./participant";
import { eligibilityBlocker, fieldsOnly, preservedCheckpointChange } from "./shared";
function localChange(
  change: CheckpointJournalChange,
  sourceId: string,
  tuteeId: string | null,
  hasSubjectDropSnapshot: boolean,
) {
  const key = change.recordKey && typeof change.recordKey === "object" && !Array.isArray(change.recordKey) ? change.recordKey : {};
  const surveyFields = [
    "currentPayload", "currentVersion", "editedAt", "state", "resolvedAt",
    "firstAssignedAt", "verificationDueAt", "confirmedAt", "publicSignupEmailConfirmedAt",
    "tokenHash", "verificationAttempts", "emailCodeVersion", "expiresAt", "lastLinkSentAt",
    "invalidReason", "invalidatedAt", "invalidatedById", "invalidatedByName", "invalidityVersion",
    ...(hasSubjectDropSnapshot ? ["priorityAt"] : []),
  ];
  if (key.id === sourceId && fieldsOnly(change, "StudentSurvey", surveyFields)) return true;
  if (change.entity === "StudentSignupRevision" && change.operation === "INSERT" && key.surveyId === sourceId) return true;
  if (key.id === tuteeId && fieldsOnly(change, "Tutee", ["phone", "preferredContact", "firstChoiceId", "secondChoiceId", "updatedAt"])) return true;
  if (change.entity === "TuteeAvailability" && key.tuteeId === tuteeId && ["INSERT", "DELETE"].includes(change.operation)) return true;
  if (change.entity === "StudentRequestReview" && key.surveyId === sourceId && change.operation === "INSERT") return true;
  const reviewFields = [
    "state", "resolvedAt", "resolvedByUserId",
    ...(hasSubjectDropSnapshot ? ["subjectId", "reopenEligibleAt", "reopenedAt"] : []),
  ];
  if (fieldsOnly(change, "StudentRequestReview", reviewFields) && key.surveyId === sourceId) return true;
  if (change.entity === "StudentQuarterBlock" && change.operation === "INSERT" && key.surveyId === sourceId) return true;
  return false;
}
export type StudentWorkflowCheckpointAdapter = Omit<
  CheckpointAdapter,
  "lock"
> & {
  lock(
    tx: TransactionDb,
    sourceId: string,
    snapshot?: Prisma.JsonValue,
    options?: { prelockedProfiles?: boolean },
  ): Promise<void>;
};
export const studentWorkflowCheckpointAdapter: StudentWorkflowCheckpointAdapter = {
  id: captureAdapters.STUDENT_WORKFLOW.id,
  version: captureAdapters.STUDENT_WORKFLOW.version,
  sourceEntity: captureAdapters.STUDENT_WORKFLOW.sourceEntity,
  directRoles: captureAdapters.STUDENT_WORKFLOW.directRoles,
  lock: captureAdapters.STUDENT_WORKFLOW.lock,
  capture: captureAdapters.STUDENT_WORKFLOW.capture,
  async inspect(tx, id, raw, context) {
    const saved = studentWorkflowSavedSchema.parse(raw);
    const current = await studentWorkflowState(tx, id);
    const hasSubjectDropSnapshot =
      saved.priorityAt !== undefined && saved.subjectDropReviews !== undefined;
    const blockers: string[] = [];
    if (saved.id !== id || saved.intakeTermId !== current.row.intakeTermId || saved.tuteeId !== current.row.tuteeId || saved.bindingHash !== (current.identity ? recoveryHash(current.identity.binding) : null))
      blockers.push("Request source, grouping or exact ownership changed.");
    const terminal = current.row.state !== "OPEN" || !current.term.active || (!current.row.confirmedAt && !!current.row.verificationDueAt && current.row.verificationDueAt <= new Date());
    const remaining = context.changes.filter((change) => !localChange(change, id, saved.tuteeId, hasSubjectDropSnapshot) && !preservedCheckpointChange(change));
    let participantCurrent: unknown = null;
    let normalizationEvidence: unknown = null;
    if (terminal) {
      if (!saved.tuteeId || current.identity?.ownerIds.length !== 1) blockers.push("A fresh request draft requires one exact current or retained owner.");
      if (remaining.some((change) => !["PairingTutee", "Tutee", "TuteeRemovalRequest"].includes(change.entity))) blockers.push("Unsupported request descendants require review before creating an owner draft.");
    } else {
      const assigned = saved.tuteeId ? await assignedSignupSubjects(tx, current.row) : { subjectIds: [], unresolved: false };
      const savedChoiceIds = [saved.answers.firstChoiceId, saved.answers.secondChoiceId].filter(
        (value): value is string => typeof value === "string" && value.length > 0,
      );
      const effectiveDroppedSubjectIds = saved.subjectDropReviews !== undefined
        ? activeDroppedSubjectIds(
            saved.subjectDropReviews.map((review) => ({
              kind: "SUBJECT_DROP",
              state: review.state,
              subjectId: review.subjectId,
              reopenEligibleAt: review.reopenEligibleAt,
              reopenedAt: review.reopenedAt,
            })),
          ).filter((subjectId) => savedChoiceIds.includes(subjectId))
        : (await droppedSignupSubjects(tx, current.row.id, savedChoiceIds)).subjectIds;
      const retainedSubjectIds = [
        ...new Set([...assigned.subjectIds, ...effectiveDroppedSubjectIds]),
      ];
      let normalizedPreview: unknown = null;
      const validation = await eligibilityBlocker(async () => {
        normalizedPreview = await normalizeStudentSignupAnswers(tx, saved.answers, retainedSubjectIds, current.answers, "READ_ONLY", effectiveDroppedSubjectIds);
      });
      const subjectIds = [...new Set([saved.answers.firstChoiceId, saved.answers.secondChoiceId,
        current.answers.firstChoiceId, current.answers.secondChoiceId, ...retainedSubjectIds].filter((value): value is string => !!value))];
      const slotIds = [...new Set([...saved.answers.slotIds, ...current.answers.slotIds])];
      const [configuration, subjects, slots, revisions] = await Promise.all([
        tx.programSettings.findUnique({ where: { id: "program" }, select: {
          signupFields: true, nameFields: true, nameFieldsVersion: true, requireLatinNames: true,
          requireLatinLegalNames: true, usePreferredNames: true, showAlternateNames: true,
          offeredGrades: true, updatedAt: true,
        } }),
        tx.subject.findMany({ where: { id: { in: subjectIds } }, select: { id: true, name: true, active: true, groupId: true, levelId: true }, orderBy: { id: "asc" } }),
        tx.timeSlot.findMany({ where: { id: { in: slotIds } }, select: { id: true, label: true, active: true, dayOfWeek: true, startMin: true, endMin: true }, orderBy: { id: "asc" } }),
        // Catalogue rows have no application revision. PostgreSQL tuple versions
        // invalidate an A→B→A edit without copying private data or taking locks.
        tx.$queryRaw<Array<{ entity: string; id: string; revision: string }>>`
          SELECT 'Subject' AS entity,id,xmin::text AS revision FROM "Subject" WHERE id=ANY(${subjectIds}::text[])
          UNION ALL SELECT 'TimeSlot',id,xmin::text FROM "TimeSlot" WHERE id=ANY(${slotIds}::text[])
          UNION ALL SELECT 'ProgramSettings',id,xmin::text FROM "ProgramSettings" WHERE id='program'
          ORDER BY entity,id`,
      ]);
      normalizationEvidence = { assigned, droppedSubjectIds: effectiveDroppedSubjectIds, normalizedPreview, configuration, subjects, slots, revisions };
      if (validation) blockers.push(validation);
      if (current.row.invalidatedAt) blockers.push("Current request invalidity remains in effect; resolve it through its owning workflow.");
      if (saved.tuteeId && saved.participant) {
        const participant = await tuteeCheckpointAdapter.inspect(tx, saved.tuteeId, saved.participant, { ...context, changes: remaining });
        blockers.push(...participant.blockers);
        participantCurrent = participant.current;
      } else if (remaining.length) blockers.push("Unsupported unmaterialized request changes require a separate correction.");
    }
    return { current: recoveryJson({ request: { id, intakeTermId: current.row.intakeTermId, tuteeId: current.row.tuteeId,
      state: current.row.state, currentVersion: current.row.currentVersion, answers: current.answers,
      priorityAt: current.row.priorityAt,
      subjectDropReviews: serializeSubjectDropReviews(current.subjectDropReviews),
      confirmedAt: current.row.confirmedAt, verificationDueAt: current.row.verificationDueAt, invalidityVersion: current.row.invalidityVersion,
      term: current.term, identity: current.identity }, participant: participantCurrent, normalizationEvidence }), blockers,
      warnings: terminal ? ["Restoration awaits the owner's new submission, current policy agreement and ordinary mailbox verification."] : [],
      effects: terminal ? ["Create a new owner-review draft from captured request-local answers; keep the original request closed."]
        : ["Append a compensating answer revision through current signup validation and restore supported captured assignment memberships."],
      preserved: ["Original signatures, accepted policies, submission priority, proof/deadline state and finalized decisions.", "Current account security, restrictions and ownership."],
      compensatedEventIds: terminal ? [] : context.events.filter((event) => context.changes.some((change) => change.eventId === event.id && !preservedCheckpointChange(change))).map((event) => event.id) };
  },
  async apply(tx, id, raw, actor, _reason, context) {
    const saved = studentWorkflowSavedSchema.parse(raw);
    const current = await studentWorkflowState(tx, id);
    if (current.row.state !== "OPEN" || !current.term.active || (!current.row.confirmedAt && current.row.verificationDueAt && current.row.verificationDueAt <= new Date())) {
      if (!saved.tuteeId) throw new Error("Reviewed owner draft has no exact participant");
      return createRecoveryWorkflowDraft(tx, { actionId: context.actionId, sourceSurveyId: id, sourceTuteeId: saved.tuteeId, answers: saved.answers });
    }
    if (saved.subjectDropReviews !== undefined) {
      const savedById = new Map(
        saved.subjectDropReviews.map((review) => [review.id, review]),
      );
      for (const savedReview of saved.subjectDropReviews) {
        await tx.studentRequestReview.updateMany({
          where: { id: savedReview.id, surveyId: id, kind: "SUBJECT_DROP" },
          data: {
            state: savedReview.state,
            subjectId: savedReview.subjectId,
            resolvedAt: savedReview.resolvedAt
              ? new Date(savedReview.resolvedAt)
              : null,
            resolvedByUserId: savedReview.resolvedByUserId,
            reopenEligibleAt: savedReview.reopenEligibleAt
              ? new Date(savedReview.reopenEligibleAt)
              : null,
            reopenedAt: savedReview.reopenedAt
              ? new Date(savedReview.reopenedAt)
              : null,
          },
        });
      }
      const postCheckpointDropIds = current.subjectDropReviews
        .filter((review) => !savedById.has(review.id) && review.state !== "DENIED")
        .map((review) => review.id);
      if (postCheckpointDropIds.length) {
        await tx.studentRequestReview.updateMany({
          where: {
            id: { in: postCheckpointDropIds },
            surveyId: id,
            kind: "SUBJECT_DROP",
          },
          data: {
            state: "DENIED",
            resolvedAt: new Date(),
            resolvedByUserId: actor.id,
            reopenEligibleAt: null,
            reopenedAt: null,
          },
        });
      }
    }
    const revision = await restoreStudentSignupAnswers(tx, actor.id, { id, expectedVersion: current.row.currentVersion, answers: saved.answers }, context.actionId);
    if (saved.priorityAt !== undefined) {
      await tx.studentSurvey.update({
        where: { id },
        data: {
          priorityAt: saved.priorityAt ? new Date(saved.priorityAt) : null,
        },
      });
    }
    const participant = saved.tuteeId && saved.participant
      ? await tuteeCheckpointAdapter.apply(tx, saved.tuteeId, saved.participant, actor, _reason, context) : null;
    return recoveryJson({ outcome: "APPLIED", sourceSurveyId: id, revision, participant });
  },
};
