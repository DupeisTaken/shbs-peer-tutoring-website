import { TRPCError } from "@trpc/server";
import type { Session } from "next-auth";
import { APPROVAL_OPERATIONS } from "~/lib/approval-policy";
import {
  lockAccountAppealDecisionReview,
  parseAccountAppealDecisionReview,
} from "~/server/account-appeals";
import {
  ApprovalQueued,
  CATALOGUE_AUTHORITY_OPERATIONS,
  canRequestProposal,
  proposalAuthority,
  queueProposal,
  queueProposalPrelocked,
} from "~/server/approvals";
import type { db } from "~/server/db";
import { approvalScope, databaseScope } from "~/server/db-scope";
import { inTransaction } from "~/server/transactions";
import { withTranslationWrite } from "~/server/translation-destination";
import {
  captureTranslationReviewAuthority,
  lockTranslationReviewAuthority,
} from "~/server/translation-review-authority";
import {
  lockTranslationReviewDecision,
  parseTranslationReviewDecision,
} from "~/server/translation-review-preflight";
import type { ProtectedAccountRow } from "../request-cache";

type ActiveProtectedAccount = NonNullable<ProtectedAccountRow>;

export const SUSPENDED_ALLOWED_PATHS: ReadonlySet<string> = new Set([
  "account.me",
  "account.suspension",
  "account.submitAppeal",
]);

export const DEPARTED_BLOCKED_MUTATIONS: ReadonlySet<string> = new Set([
  "tutor.activateAccount",
  "tutor.requestReentry",
  "tutor.setAvailability",
  "tutor.setInterviewTime",
  "tutor.recallTuteeRemoval",
  "studentWorkflow.editAvailability",
  "studentWorkflow.editSignup",
  "studentWorkflow.appealOwnedSignup",
  "studentWorkflow.recall",
  "studentWorkflow.applyAbort",
  "studentWorkflow.applyLegacyWithdrawal",
  "studentWorkflow.applySubjectDrop",
  "studentWorkflow.reopenDroppedSubject",
  "studentWorkflow.joinContinuation",
  "crew.requestOptOut",
  "crew.recallOptOut",
  "crew.requestReentry",
  "student.acceptPolicy",
  "studentWorkflow.acceptPolicy",
  "sessionPlanning.excuseTuteeSession",
  "sessionPlanning.cancelTuteeSessionExcuse",
  "sessionPlanning.reviewTuteeSessionExcuse",
]);

export const TUTEE_CONSENT_OPERATIONS: ReadonlySet<string> = new Set([
  "student.me",
  "student.feedback",
  "student.appeal",
  "studentWorkflow.mine",
  "studentWorkflow.signup",
  "studentWorkflow.signupRestriction",
  "studentWorkflow.legacyParticipation",
  "studentWorkflow.continuationStatus",
  "studentWorkflow.continuationReceipt",
  "studentWorkflow.joinContinuation",
  "studentWorkflow.applyLegacyWithdrawal",
  "studentWorkflow.editAvailability",
  "studentWorkflow.editSignup",
  "studentWorkflow.appealOwnedSignup",
  "studentWorkflow.recall",
  "studentWorkflow.applyAbort",
  "studentWorkflow.abortReceipt",
  "studentWorkflow.applySubjectDrop",
  "studentWorkflow.reopenDroppedSubject",
  "sessionPlanning.tuteeExcuseSummary",
  "sessionPlanning.excuseTuteeSession",
  "sessionPlanning.cancelTuteeSessionExcuse",
]);

export const TRANSLATION_HOME_WRITES: ReadonlySet<string> = new Set([
  "home.setContent",
  "home.setNewsTranslation",
  "home.setSectionTranslation",
  "home.setPageTitle",
]);

export const TRANSLATION_DRAFT_WRITES: ReadonlySet<string> = new Set([
  "localization.setString",
  ...TRANSLATION_HOME_WRITES,
]);

export const EAGER_EXPIRE_STUDENT_OPERATIONS: ReadonlySet<string> = new Set([
  "tutee.submitSignedInSurvey",
  "studentWorkflow.joinContinuation",
  "studentWorkflow.editAvailability",
  "studentWorkflow.recall",
  "studentWorkflow.applyAbort",
  "studentWorkflow.applySubjectDrop",
  "studentWorkflow.reopenDroppedSubject",
]);

const EAGER_EXPIRE_ELEVATED_OPERATIONS: ReadonlySet<string> = new Set([
  "studentWorkflow.assign",
  "studentWorkflow.resolveReview",
  "studentWorkflow.resend",
]);

const INTERVIEW_APPLICATION_GATED_OPERATIONS: ReadonlySet<string> = new Set([
  "admin.assignInterviewers",
  "admin.setApplicationStatus",
  "admin.deleteApplication",
  "tutor.decideInterview",
]);

const MANAGEMENT_PRE_LOCK_GATED_OPERATIONS: ReadonlySet<string> = new Set([
  "interviewManagement.complete",
  "admin.deleteAdjustment",
]);

export function shouldEagerExpireStudentRequests(
  path: string,
  account: Pick<
    ActiveProtectedAccount,
    "role" | "tutorId" | "tutorAccessRevoked"
  >,
  isElevatedRole: (role: string) => boolean,
): boolean {
  return (
    EAGER_EXPIRE_STUDENT_OPERATIONS.has(path) ||
    (path === "studentWorkflow.rejectSchedule" &&
      !!account.tutorId &&
      !account.tutorAccessRevoked) ||
    (EAGER_EXPIRE_ELEVATED_OPERATIONS.has(path) && isElevatedRole(account.role))
  );
}

/**
 * Central classification covers legacy entry points as well as profile editing.
 * Participant requests cannot execute mutations; their eventual reviewer is Admin/Head.
 * Check additional requests before legacy membership/coordinator proposal middleware.
 * A coordinator must not turn a prohibited decision into an approval replay loophole.
 */
export async function enforceInterviewApplicationGate(
  dbClient: typeof db,
  account: Pick<
    ActiveProtectedAccount,
    "role" | "tutorId" | "tutorAccessRevoked"
  >,
  path: string,
  getRawInput: () => Promise<unknown>,
): Promise<void> {
  if (!INTERVIEW_APPLICATION_GATED_OPERATIONS.has(path)) return;

  const allowedRoles =
    path === "tutor.decideInterview"
      ? ["TUTOR", "COORDINATOR", "ADMIN", "HEAD"]
      : ["COORDINATOR", "ADMIN", "HEAD"];
  if (!allowedRoles.includes(account.role)) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "Your current role cannot submit this change.",
    });
  }

  const raw = await getRawInput();
  if (
    path === "tutor.decideInterview" &&
    !["ADMIN", "HEAD"].includes(account.role)
  ) {
    if (
      !(
        raw &&
        typeof raw === "object" &&
        "accept" in raw &&
        raw.accept === false
      )
    ) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "Your current role cannot submit this change.",
      });
    }
    const id =
      raw && typeof raw === "object" && "applicationId" in raw
        ? raw.applicationId
        : null;
    const chair =
      account.tutorId && !account.tutorAccessRevoked && typeof id === "string"
        ? await dbClient.interviewAssignment.findUnique({
            where: {
              applicationId_tutorId: {
                applicationId: id,
                tutorId: account.tutorId,
              },
            },
            select: { isHead: true },
          })
        : null;
    if (!chair?.isHead) {
      throw new TRPCError({
        code: "FORBIDDEN",
        message: "Your current role cannot submit this change.",
      });
    }
  }

  if (raw && typeof raw === "object") {
    const id =
      "applicationId" in raw ? raw.applicationId : "id" in raw ? raw.id : null;
    const app =
      typeof id === "string"
        ? await dbClient.tutorApplication.findUnique({
            where: { id },
            select: { type: true, status: true },
          })
        : null;
    if (app && app.type !== "INITIAL") {
      if (!["ADMIN", "HEAD"].includes(account.role)) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "Only Admin or Head may review qualification requests.",
        });
      }
      if (path !== "admin.assignInterviewers") {
        throw new TRPCError({
          code: "FORBIDDEN",
          message:
            "Use the qualification request decision controls. Request history cannot be deleted.",
        });
      }
      // Open panels have an explicit, reasoned repair in the resolver. Final
      // decisions and recalls remain immutable, including legacy entry points.
      if (!["PENDING", "INTERVIEW"].includes(app.status)) {
        throw new TRPCError({
          code: "CONFLICT",
          message:
            "This request already has a review or final decision; its panel history must be retained.",
        });
      }
    }
  }
}

/**
 * Pre-transaction management role check, approval-queue admission (including
 * prelocked appeal and translation review proposals), and Coordinator pre-tx
 * refusal for non-proposable home/localization mutations (e.g. `home.deleteImage`).
 */
export async function enforceApprovalAdmission(
  dbClient: typeof db,
  session: Session,
  account: Pick<ActiveProtectedAccount, "role">,
  path: string,
  getRawInput: () => Promise<unknown>,
): Promise<void> {
  // Preserve management authorization before source-aware and catalogue authority
  // checks: forbidden callers must not inspect source ownership or touch locks/state.
  if (
    (MANAGEMENT_PRE_LOCK_GATED_OPERATIONS.has(path) ||
      CATALOGUE_AUTHORITY_OPERATIONS.has(path)) &&
    !["HEAD", "ADMIN", "COORDINATOR"].includes(account.role)
  ) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "Admin access required.",
    });
  }

  // Text-only translator mutations validate and create destination-bound drafts in
  // their resolvers. Other coordinator website changes use the general approval queue.
  const translationDraftWrite = TRANSLATION_DRAFT_WRITES.has(path);
  if (!translationDraftWrite && Object.hasOwn(APPROVAL_OPERATIONS, path)) {
    const raw = await getRawInput();
    const authority = await proposalAuthority(dbClient, path, raw, {
      lock: false,
    });
    if (authority && !authority.directRoles.includes(account.role)) {
      // This check precedes queuing and resolver-specific gates, so a forbidden role
      // cannot turn an inaccessible management mutation into a request/replay loophole.
      if (
        !authority.requesterRoles.includes(account.role) ||
        !canRequestProposal(authority, account.role, session.user.id, path, raw)
      ) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "Your current role cannot submit this change.",
        });
      }
      const appealReview =
        path === "admin.decideAppeal"
          ? parseAccountAppealDecisionReview(raw)
          : null;
      const translationReview =
        path === "translationReview.decide"
          ? {
              input: parseTranslationReviewDecision(raw),
              authority: captureTranslationReviewAuthority(session),
            }
          : null;
      const request = appealReview
        ? await inTransaction(dbClient, (tx) =>
            databaseScope.run(tx, async () => {
              // Queue the original reviewed evidence while its source fences are
              // held. Throw ApprovalQueued only after this transaction commits.
              await lockAccountAppealDecisionReview(
                tx,
                appealReview,
                session.user.id,
              );
              return queueProposalPrelocked(
                tx,
                { ...session, role: account.role },
                "admin.decideAppeal",
                raw,
              );
            }),
          )
        : translationReview
          ? await withTranslationWrite(dbClient, (tx) =>
              databaseScope.run(tx, async () => {
                // Approval requests capture valid, current intent under the same
                // source locks as publication; queue writes share this transaction.
                const requester = await lockTranslationReviewAuthority(
                  tx,
                  translationReview.authority,
                  "PROPOSE",
                  translationReview.input,
                );
                await lockTranslationReviewDecision(tx, translationReview.input);
                return queueProposalPrelocked(
                  tx,
                  { ...session, role: requester.role },
                  "translationReview.decide",
                  raw,
                );
              }),
            )
          : await queueProposal({ ...session, role: account.role }, path, raw);
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message:
          authority.reviewerRoles.includes("HEAD") &&
          !authority.reviewerRoles.includes("ADMIN")
            ? "Submitted for Head approval. No live changes have been applied."
            : "Submitted for management approval. No live changes have been applied.",
        cause: new ApprovalQueued(request.id),
      });
    }
  }

  // Non-proposable home/localization mutations (such as `home.deleteImage`) refuse
  // Coordinators before opening the audited mutation transaction.
  if (
    account.role === "COORDINATOR" &&
    !translationDraftWrite &&
    (path.startsWith("home.") ||
      path.startsWith("localization.") ||
      path === "tutor.decideInterview") &&
    !Object.hasOwn(APPROVAL_OPERATIONS, path)
  ) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "This action requires an administrator.",
    });
  }
}

export async function enforceInTxOperationLocks(
  auditedDb: typeof db,
  session: Session,
  account: Pick<ActiveProtectedAccount, "role">,
  path: string,
  getRawInput: () => Promise<unknown>,
): Promise<{
  effectiveRole: ActiveProtectedAccount["role"];
  catalogueActorPrelocked: boolean;
  interviewReceiptVerified: boolean;
}> {
  if (path === "interviewManagement.complete") {
    const raw = await getRawInput();
    if (
      raw &&
      typeof raw === "object" &&
      "applicationId" in raw &&
      typeof raw.applicationId === "string"
    ) {
      // A receipt classification can authorize only a no-op. Hold the source
      // lock through the authoritative recheck and resolver so a concurrent
      // correction cannot turn a Coordinator retry into a new hours write.
      const { lockApplicationReview } = await import("~/server/request-review");
      const { lockUsernameNamespace } = await import("~/server/auth/username");
      // Completion's live actor check follows the same namespace-before-
      // application order as panel repair and lifecycle writers.
      try {
        await lockUsernameNamespace(auditedDb);
      } catch (cause) {
        const { isSerializationFailure } =
          await import("~/server/auth/username-snapshot");
        // The namespace fence rejects a pre-wait Serializable snapshot.
        // Surface that refusal as a stale review; never retry its write.
        if (isSerializationFailure(cause)) {
          throw new TRPCError({
            code: "CONFLICT",
            message:
              "Interview service changed while this review waited. Reload the current evidence.",
            cause,
          });
        }
        throw cause;
      }
      await auditedDb.$queryRaw`SELECT id FROM "User" WHERE id = ${session.user.id} FOR SHARE`;
      const { lockCatalogue } = await import("~/server/qualifications");
      await lockCatalogue(auditedDb);
      await lockApplicationReview(auditedDb, raw.applicationId);
    }
  }

  if (path === "admin.updateTimeSlot") {
    // A slot correction must observe attendance committed while waiting for the
    // schedule barrier. READ COMMITTED plus the same role/slot locks as approval
    // retains authority without a pre-wait Serializable snapshot hiding that work.
    const { lockAttendanceApproval, lockAttendanceApprovalTarget } =
      await import("~/server/attendance-approval");
    await lockAttendanceApproval(auditedDb, path, [session.user.id]);
    await lockAttendanceApprovalTarget(auditedDb, path, await getRawInput());
    const currentActor = await auditedDb.user.findUnique({
      where: { id: session.user.id },
      select: {
        role: true,
        suspendedAt: true,
        mergedIntoId: true,
        recoveryVoidedAt: true,
      },
    });
    if (
      !currentActor ||
      currentActor.suspendedAt ||
      currentActor.mergedIntoId ||
      currentActor.recoveryVoidedAt ||
      currentActor.role !== account.role
    ) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "Your current authority changed. Reload before editing this slot.",
      });
    }
  }

  let effectiveRole = account.role;
  let catalogueActorPrelocked = false;
  let interviewReceiptVerified = false;
  if (
    !TRANSLATION_DRAFT_WRITES.has(path) &&
    Object.hasOwn(APPROVAL_OPERATIONS, path)
  ) {
    // Canonical lock order: acquire username-namespace -> User FOR SHARE BEFORE
    // proposalAuthority takes course-catalogue so direct catalogue mutations never
    // invert course-catalogue -> username-namespace / User FOR SHARE.
    if (CATALOGUE_AUTHORITY_OPERATIONS.has(path)) {
      if (!approvalScope.getStore()) {
        const { lockUsernameNamespace } =
          await import("~/server/auth/username");
        await lockUsernameNamespace(auditedDb);
        await auditedDb.$queryRaw`SELECT id FROM "User" WHERE id = ${session.user.id} FOR SHARE`;
      }
      const liveActor = await auditedDb.user.findUnique({
        where: { id: session.user.id },
        select: {
          role: true,
          suspendedAt: true,
          mergedIntoId: true,
          recoveryVoidedAt: true,
        },
      });
      if (
        !liveActor ||
        liveActor.suspendedAt ||
        liveActor.mergedIntoId ||
        liveActor.recoveryVoidedAt ||
        !["ADMIN", "HEAD"].includes(liveActor.role)
      ) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "Admin access required.",
        });
      }
      effectiveRole = liveActor.role;
      catalogueActorPrelocked = true;
    }
    // Conditional direct authority is re-read inside the application transaction.
    // Its Serializable boundary rejects a concurrent first decision/correction too.
    const currentAuthority = await proposalAuthority(
      auditedDb,
      path,
      await getRawInput(),
      CATALOGUE_AUTHORITY_OPERATIONS.has(path)
        ? { prelockedNamespace: true }
        : undefined,
    );
    if (!currentAuthority?.directRoles.includes(effectiveRole)) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "The action now requires review. Reload and submit a fresh request.",
      });
    }
    if (
      path === "interviewManagement.complete" &&
      currentAuthority.directRoles.includes("COORDINATOR")
    ) {
      interviewReceiptVerified = true;
    }
  }

  return {
    effectiveRole,
    catalogueActorPrelocked,
    interviewReceiptVerified,
  };
}
