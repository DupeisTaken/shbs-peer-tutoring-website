import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { lockAccountProfile } from "~/server/account-profile-lock";
import { lockUsernameNamespace } from "~/server/auth/username-namespace";
import { studentSignupAnswersInput } from "~/server/student-signup-state";
import { studentSignupLocalAnswers } from "~/server/student-signup-answers";
import {
  inTransaction,
  lockEntity,
  type DomainDb,
  type TransactionDb,
} from "~/server/transactions";
import { recoveryHash, recoveryJson } from "./capture";
import type { CheckpointActor } from "./checkpoint-contract";
import { participantIdentity } from "./adapters/shared";
import { notifyUsers, notificationData } from "~/server/notifications/core";
import { withRecoveryDeliverySource } from "./delivery-effects";

const id = z.string().min(1).max(200);
async function owner(tx: TransactionDb, userId: string) {
  const user = await tx.user.findUnique({
    where: { id: userId },
    select: {
      id: true,
      email: true,
      emailVerifiedAt: true,
      suspendedAt: true,
      mergedIntoId: true,
      recoveryVoidedAt: true,
    },
  });
  if (!user || user.suspendedAt || user.mergedIntoId || user.recoveryVoidedAt)
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "A current active account must review this draft.",
    });
  return user;
}
function isHealthyOwnerPerson(
  person:
    | {
        mergedIntoId: string | null;
        primaryUserId: string | null;
        resolutionState: string;
      }
    | null
    | undefined,
  userId: string,
) {
  return (
    !person ||
    (person.mergedIntoId === null &&
      person.resolutionState !== "REVIEW_REQUIRED" &&
      (person.primaryUserId == null || person.primaryUserId === userId))
  );
}

async function exactOwner(
  tx: TransactionDb,
  sourceTuteeId: string,
  userId: string,
  bindingHash: string,
  consumedSubmittedSurveyId?: string | null,
) {
  const identity = await participantIdentity(tx, "TUTEE", sourceTuteeId);
  if (identity.ownerIds.length !== 1 || identity.ownerIds[0] !== userId)
    throw new TRPCError({
      code: "CONFLICT",
      message:
        "Draft source ownership or grouping changed. Management must review a new draft.",
    });
  if (recoveryHash(identity.binding) === bindingHash) return;
  // Once a draft is CONSUMED and its adopted survey has confirmed and materialized
  // a new Tutee (for example via signed-in intake or completed email confirmation),
  // User.studentId legitimately advances to the new Tutee and syncAccountPerson bumps
  // the shared Person revision while retained ownership of sourceTuteeId stays intact.
  // Accept that exact post-confirmation state for CONSUMED receipts only; pending drafts,
  // revoked retained ownership, unhealthy/reassigned Person groups, and cross-group splits
  // continue to fail closed with CONFLICT.
  if (
    consumedSubmittedSurveyId &&
    identity.binding.retained?.userId === userId &&
    isHealthyOwnerPerson(identity.binding.person, userId)
  ) {
    const submitted = await tx.studentSurvey.findUnique({
      where: { id: consumedSubmittedSurveyId },
      select: { confirmedAt: true, tuteeId: true },
    });
    if (
      submitted?.confirmedAt &&
      submitted.tuteeId &&
      submitted.tuteeId !== sourceTuteeId
    ) {
      const adopted = await participantIdentity(
        tx,
        "TUTEE",
        submitted.tuteeId,
      );
      const samePersonGroup =
        !identity.binding.source.personId ||
        !adopted.binding.source.personId ||
        identity.binding.source.personId === adopted.binding.source.personId;
      if (
        adopted.ownerIds.length === 1 &&
        adopted.ownerIds[0] === userId &&
        isHealthyOwnerPerson(adopted.binding.person, userId) &&
        samePersonGroup
      ) {
        return;
      }
    }
  }
  throw new TRPCError({
    code: "CONFLICT",
    message:
      "Draft source ownership or grouping changed. Management must review a new draft.",
  });
}

/** Trusted checkpoint compensation creates a review draft, never a new signed
 * application. A participant must still submit through ordinary current intake. */
export async function createRecoveryWorkflowDraft(
  tx: TransactionDb,
  input: {
    actionId: string;
    sourceSurveyId: string;
    sourceTuteeId: string;
    answers: unknown;
  },
) {
  const identity = await participantIdentity(tx, "TUTEE", input.sourceTuteeId);
  if (identity.ownerIds.length !== 1)
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message:
        "A fresh request draft requires one exact current or retained owner.",
    });
  const [trusted] = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT checkpoint.id FROM "RecoveryCheckpoint" checkpoint JOIN "RecoveryAction" action ON action.id=checkpoint."actionId"
    WHERE checkpoint."actionId"=${input.actionId}
    AND ((checkpoint.adapter='STUDENT_WORKFLOW' AND checkpoint."sourceId"=${input.sourceSurveyId})
      OR (checkpoint.adapter='PROGRAM_REFRESH' AND EXISTS(SELECT 1 FROM jsonb_array_elements(action."before"->'surveys') row WHERE row->>'id'=${input.sourceSurveyId})))
    AND checkpoint."actionId"=NULLIF(current_setting('shbs.recovery_compensating',true),'')`;
  if (!trusted)
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "Reviewed recovery transaction required.",
    });
  const answers = studentSignupAnswersInput.parse(
    studentSignupLocalAnswers(input.answers),
  );
  const draft = await tx.recoveryWorkflowDraft.create({
    data: {
      actionId: input.actionId,
      sourceSurveyId: input.sourceSurveyId,
      sourceTuteeId: input.sourceTuteeId,
      ownerUserId: identity.ownerIds[0]!,
      ownerBindingHash: recoveryHash(identity.binding),
      answers: recoveryJson(answers),
    },
  });
  await withRecoveryDeliverySource(
    tx,
    {
      entity: "StudentSurvey",
      recordId: input.sourceSurveyId,
      actionId: input.actionId,
    },
    () =>
      notifyUsers(
        [draft.ownerUserId],
        {
          ...notificationData("recovery_workflow_draft"),
          link: `/signup?recoveryDraft=${encodeURIComponent(draft.id)}`,
          inAppOnly: true,
        },
        tx,
      ),
  );
  return {
    outcome: "AWAITING_OWNER_ACTION",
    draftId: draft.id,
    ownerUserId: draft.ownerUserId,
    version: draft.version,
    destination: `/signup?recoveryDraft=${encodeURIComponent(draft.id)}`,
    requiredAction:
      "Review and submit a new request with current policy agreement and fresh mailbox verification.",
  };
}

export async function readRecoveryWorkflowDraft(
  db: DomainDb,
  input: { draftId: string },
  actor: CheckpointActor,
) {
  return inTransaction(
    db,
    async (tx) => {
      await owner(tx, actor.id);
      const draft = await tx.recoveryWorkflowDraft.findUnique({
        where: { id: id.parse(input.draftId) },
      });
      if (draft?.ownerUserId !== actor.id)
        throw new TRPCError({ code: "NOT_FOUND" });
      await exactOwner(
        tx,
        draft.sourceTuteeId,
        actor.id,
        draft.ownerBindingHash,
        draft.state === "CONSUMED" ? draft.submittedSurveyId : null,
      );
      if (draft.state === "CONSUMED")
        return {
          draftId: draft.id,
          state: draft.state,
          version: draft.version,
          sourceSurveyId: draft.sourceSurveyId,
          submittedSurveyId: draft.submittedSurveyId,
          answers: null,
        };
      return {
        draftId: draft.id,
        state: draft.state,
        version: draft.version,
        sourceSurveyId: draft.sourceSurveyId,
        submittedSurveyId: null,
        answers: studentSignupAnswersInput.parse(draft.answers),
      };
    },
    { isolationLevel: "RepeatableRead" },
  );
}

function isUniqueConstraintError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const value = error as {
    code?: unknown;
    originalCode?: unknown;
    cause?: unknown;
    meta?: unknown;
  };
  return (
    value.code === "P2002" ||
    value.code === "23505" ||
    value.originalCode === "23505" ||
    isUniqueConstraintError(value.cause) ||
    isUniqueConstraintError(value.meta) ||
    ("driverAdapterError" in error &&
      isUniqueConstraintError(error.driverAdapterError))
  );
}

/** This receipt consumes only the draft. It does not verify a mailbox, accept a
 * policy, activate participation or change the ordinary signup's proof/deadline. */
export async function consumeRecoveryWorkflowDraft(
  db: DomainDb,
  input: {
    draftId: string;
    expectedVersion: number;
    surveyId: string;
  },
  actor: CheckpointActor,
  options?: { prelockedProfile?: boolean },
) {
  const parsed = z
    .object({
      draftId: id,
      expectedVersion: z.number().int().positive(),
      surveyId: id,
    })
    .strict()
    .parse(input);
  return inTransaction(
    db,
    async (tx) => {
      if (!options?.prelockedProfile) {
        await lockEntity(tx, "program:period");
        await lockUsernameNamespace(tx);
        await lockAccountProfile(tx, actor.id);
      }
      await lockEntity(tx, `recovery-workflow-draft:${parsed.draftId}`);
      const user = await owner(tx, actor.id);
      const draft = await tx.recoveryWorkflowDraft.findUnique({
        where: { id: parsed.draftId },
      });
      if (draft?.ownerUserId !== actor.id)
        throw new TRPCError({ code: "NOT_FOUND" });
      await exactOwner(
        tx,
        draft.sourceTuteeId,
        actor.id,
        draft.ownerBindingHash,
        draft.state === "CONSUMED" ? draft.submittedSurveyId : null,
      );
      if (draft.state === "CONSUMED") {
        if (
          draft.submittedSurveyId !== parsed.surveyId ||
          draft.version !== parsed.expectedVersion + 1
        )
          throw new TRPCError({
            code: "CONFLICT",
            message: "Draft adoption belongs to another submission.",
          });
        const submitted = await tx.studentSurvey.findUnique({
          where: { id: parsed.surveyId },
          select: { confirmedAt: true },
        });
        if (!submitted)
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Submitted signup request not found.",
          });
        return {
          draftId: draft.id,
          surveyId: parsed.surveyId,
          version: draft.version,
          replayed: true,
          verificationRequired: !submitted.confirmedAt,
        };
      }
      if (draft.version !== parsed.expectedVersion)
        throw new TRPCError({
          code: "CONFLICT",
          message: "Draft changed. Review it again.",
        });
      const survey = await tx.studentSurvey.findUnique({
        where: { id: parsed.surveyId },
      });
      if (!survey)
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Submitted signup request not found.",
        });
      const alias = await tx.accountEmail.findUnique({
        where: { email: survey.email.trim().toLowerCase() },
      });
      const ownedEmail =
        (user.email.trim().toLowerCase() ===
          survey.email.trim().toLowerCase() &&
          user.emailVerifiedAt !== null) ||
        (alias?.userId === actor.id && alias.verifiedAt !== null);
      const term = await tx.term.findUnique({
        where: { id: survey.intakeTermId },
        select: { active: true },
      });
      if (
        !ownedEmail ||
        survey.id === draft.sourceSurveyId ||
        survey.submittedAt < draft.createdAt ||
        survey.state !== "OPEN" ||
        !term?.active
      )
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message:
            "Submit a new ordinary request from your verified account mailbox before adopting this draft.",
        });
      const existingAdoption = await tx.recoveryWorkflowDraft.findUnique({
        where: { submittedSurveyId: survey.id },
        select: { id: true },
      });
      if (existingAdoption && existingAdoption.id !== draft.id)
        throw new TRPCError({
          code: "CONFLICT",
          message:
            "This signup request was already used to adopt another recovery draft.",
        });
      let updated: { count: number };
      try {
        updated = await tx.recoveryWorkflowDraft.updateMany({
          where: {
            id: draft.id,
            state: "PENDING_OWNER_REVIEW",
            version: parsed.expectedVersion,
          },
          data: {
            state: "CONSUMED",
            version: { increment: 1 },
            submittedSurveyId: survey.id,
            consumedAt: new Date(),
          },
        });
      } catch (error) {
        if (isUniqueConstraintError(error))
          throw new TRPCError({
            code: "CONFLICT",
            message:
              "This signup request was already used to adopt another recovery draft.",
            cause: error,
          });
        throw error;
      }
      if (updated.count !== 1)
        throw new TRPCError({
          code: "CONFLICT",
          message: "Draft adoption changed. Read its receipt.",
        });
      return {
        draftId: draft.id,
        surveyId: survey.id,
        version: draft.version + 1,
        replayed: false,
        verificationRequired: !survey.confirmedAt,
      };
    },
    { isolationLevel: "Serializable" },
  );
}
