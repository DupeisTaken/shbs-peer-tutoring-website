import { TRPCError } from "@trpc/server";
import type { Session } from "next-auth";
import { z } from "zod";
import {
  applyAccountProfileLockPlan,
  planAccountProfileLocks,
} from "~/server/account-profile-lock";
import { lockUsernameNamespace } from "~/server/auth/username-namespace";
import {
  historicalApplyInput,
  lockHistoricalCorrections,
  verifyHistoricalPreview,
} from "~/server/historical-academics";
import { lockAdjustmentDeletion } from "~/server/interview-adjustment-source";
import {
  inspectInterviewCompletionReview,
  type interviewCompletionInput,
} from "~/server/interview-hours";
import { lockNextRecruitment } from "~/server/program/next-recruitment";
import { lockEntity, type TransactionDb } from "~/server/transactions";

/** Catalogue mutations whose approval authority depends on whether archived records are restored. */
export const CATALOGUE_AUTHORITY_OPERATIONS = new Set([
  "admin.updateSubject",
  "admin.batchUpdateSubjects",
  "admin.updateSubjectLevel",
  "admin.saveCourseGroup",
]);

export const QUEUE_NEXT_RECRUITMENT_OPERATIONS: ReadonlySet<string> = new Set([
  "program.prepareNextRecruitment",
  "admin.refresh",
  "admin.scheduleRefresh",
  "admin.cancelRefresh",
  "program.setTimeZone",
]);

export const QUEUE_PERIOD_LOCK_OPERATIONS: ReadonlySet<string> = new Set([
  "recovery.restoreCheckpoint",
  "recovery.voidAdmission",
  "schoolHours.save",
  "program.setSignupWindow",
  "program.setPeriodEndDate",
  "program.setFeaturePending",
  "program.setCalendarDay",
  "program.removeCalendarDay",
  "student.setCalendarDay",
  "student.resetCalendarDay",
  "student.setCalendarHoliday",
  "student.updateCalendarHoliday",
  "student.resetCalendarHoliday",
  "student.decideAppeal",
  "studentWorkflow.setRequestInvalidity",
  "studentWorkflow.assign",
  "studentWorkflow.headEditSignup",
  "studentWorkflow.headUnassign",
  "studentWorkflow.resolveReview",
  "studentWorkflow.resolveSignupAppeal",
  "admin.updateAccountAcademics",
  "admin.setUserCanTutor",
  "admin.setMemberships",
  "departure.setState",
  "admin.createPairing",
  "admin.updatePairing",
  "admin.deletePairing",
  "admin.setPairingRoom",
  "admin.retryRoomAllocation",
  "admin.autoAssignUnassignedRooms",
  "admin.assignTuteeToTutor",
  "admin.assignSignup",
  "admin.declineSignup",
  "admin.setSignupInvalidity",
  "admin.reviewCard",
  "admin.updateTutor",
  "admin.updateTutee",
  "admin.deleteTutee",
  "admin.requeueTutorTutees",
  "admin.cancelTuteeOptOut",
  "admin.reinstateTutee",
  "admin.setTuteeStatus",
  "admin.createAnnouncement",
  "admin.decideSessionFlag",
  "admin.createMeeting",
  "admin.deleteMeeting",
  "admin.recordMeetingAttendance",
  "admin.createAdjustment",
  "admin.decideTutorRequest",
  "admin.decideCrewRequest",
  "admin.setApplicationStatus",
  "admin.assignInterviewers",
  "admin.deleteTimeSlot",
]);

export const QUEUE_ACCOUNT_PROFILE_USER_ID_OPERATIONS: ReadonlySet<string> =
  new Set([
    "admin.updateAccountProfile",
    "admin.updateAccountUsername",
    "admin.updateAccountAcademics",
    "admin.setUserCanTutor",
    "admin.setUserCanTranslate",
    "admin.setMemberships",
    "admin.setUserRole",
    "admin.setCrewStatus",
    "admin.suspendUser",
    "admin.reinstateUser",
    "departure.setState",
  ]);

export const QUEUE_LEADERSHIP_OPERATIONS: ReadonlySet<string> = new Set([
  "admin.setMemberships",
  "admin.setUserRole",
  "admin.setUserCanTranslate",
  "admin.suspendUser",
  "admin.reinstateUser",
  "admin.decideAppeal",
]);

/** Operations whose direct handlers acquire `translation:destinations` immediately
 * after `identity:username-namespace` (via `withTranslationWrite` or `lockIntentActor`).
 * Shared by `queueProposal` and `approval.decide` so queueing and replay always lock
 * `username-namespace -> translation:destinations` before any `account-profile:*`,
 * `User` row lock, `proposal:*`/`approval:*`, `home:images`, `home:layout:*`, or `i18n:languages`. */
export const TRANSLATION_DESTINATION_APPROVAL_OPERATIONS: ReadonlySet<string> =
  new Set([
    "home.createNews",
    "home.removeNewsTranslation",
    "home.deleteNews",
    "home.deleteImage",
    "home.createSection",
    "home.removeSectionTranslation",
    "home.deleteSection",
    "home.setLayout",
    "home.deletePage",
    "home.setContent",
    "home.setNewsTranslation",
    "home.setSectionTranslation",
    "home.setPageTitle",
    "localization.setString",
    "i18n.addLanguage",
    "i18n.setLanguageEnabled",
    "i18n.reorderLanguages",
    "i18n.deleteLanguage",
    "translationReview.decide",
  ]);

export function isTranslationDestinationApprovalOperation(
  operation: string,
): boolean {
  return TRANSLATION_DESTINATION_APPROVAL_OPERATIONS.has(operation);
}

export const QUEUE_ASSIGNMENT_OPERATIONS: ReadonlySet<string> = new Set([
  "admin.createPairing",
  "admin.updatePairing",
  "admin.assignSignup",
  "admin.assignTuteeToTutor",
  "studentWorkflow.assign",
]);

const QUEUE_SETTING_LOCK_BY_OPERATION: Readonly<Record<string, string>> = {
  "program.setProfilePolicy": "program:profile-policy",
  "program.setNameFields": "program:profile-policy",
  "program.setCaptcha": "program:captcha",
  "program.setSignupField": "signup-fields",
  "program.setSignupContactOptions": "signup-fields",
  "program.setEmailNotifications": "email-notifications-setting",
  "program.setNotificationLocks": "email-notifications-setting",
  "program.setSecondaryEmailBinding": "secondary-email-binding-setting",
  "program.setTimingSettings": "program:timing-settings",
};

async function resolveQueueTargetProfileIds(
  tx: TransactionDb,
  operation: string,
  valueFields: Record<string, unknown>,
): Promise<string[]> {
  const targetProfileIds: string[] = [];
  if (
    QUEUE_ACCOUNT_PROFILE_USER_ID_OPERATIONS.has(operation) &&
    typeof valueFields.userId === "string"
  ) {
    targetProfileIds.push(valueFields.userId);
  } else if (
    operation === "admin.decideAppeal" &&
    typeof valueFields.appealId === "string"
  ) {
    const appeal = await tx.accountAppeal.findUnique({
      where: { id: valueFields.appealId },
      select: { userId: true },
    });
    if (appeal?.userId) targetProfileIds.push(appeal.userId);
  } else if (
    operation === "admin.updateTutor" &&
    typeof valueFields.id === "string"
  ) {
    const linked = await tx.user.findUnique({
      where: { tutorId: valueFields.id },
      select: { id: true },
    });
    if (linked?.id) targetProfileIds.push(linked.id);
  } else if (
    operation === "admin.updateTutee" &&
    typeof valueFields.id === "string"
  ) {
    const linked = await tx.user.findUnique({
      where: { studentId: valueFields.id },
      select: { id: true },
    });
    if (linked?.id) targetProfileIds.push(linked.id);
  } else if (
    operation === "studentWorkflow.resolveReview" &&
    valueFields.approve === true &&
    typeof valueFields.id === "string"
  ) {
    const { resolveStudentReviewWithdrawalProfileLockIds } =
      await import("~/server/student-workflow");
    targetProfileIds.push(
      ...(await resolveStudentReviewWithdrawalProfileLockIds(
        tx,
        valueFields.id,
      )),
    );
  }
  return targetProfileIds;
}

/** Enforce canonical lock ordering before reading actor or acquiring domain/proposal locks:
 * [attendance-schedule] -> [program:period / next-recruitment] -> username-namespace ->
 * [setting / leadership / account-profile:* barriers] -> sorted User row locks -> domain/proposal locks. */
export async function acquireQueueLocks(
  tx: TransactionDb,
  params: {
    session: Session;
    operation: string;
    value: unknown;
    valueFields: Record<string, unknown>;
    interviewCompletion: z.infer<typeof interviewCompletionInput> | null;
    interviewDecision: { applicationId: string; accept: boolean } | null;
  },
): Promise<void> {
  const {
    session,
    operation,
    value,
    valueFields,
    interviewCompletion,
    interviewDecision,
  } = params;

  if (operation === "admin.deleteAdjustment") {
    const deletion = z.object({ id: z.string().min(1) }).parse(value);
    // Retain fresh ownership through capture/commit, before the proposal lock.
    // A formerly missing/manual row may become an owned source while waiting.
    await lockAdjustmentDeletion(tx, deletion.id, async () => {
      await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${session.user.id} FOR SHARE`;
      const current = await tx.user.findUnique({
        where: { id: session.user.id },
        select: {
          role: true,
          suspendedAt: true,
          mergedIntoId: true,
          recoveryVoidedAt: true,
        },
      });
      if (
        !current ||
        current.suspendedAt ||
        current.mergedIntoId ||
        current.recoveryVoidedAt ||
        current.role !== session.role ||
        !["HEAD", "ADMIN", "COORDINATOR"].includes(current.role)
      )
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "Admin access required.",
        });
    });
    return;
  }

  if (operation === "admin.updateTimeSlot") {
    // Capture both requested authority and attendance after any in-flight writer
    // has committed, under the same locks that protect the eventual application.
    const { lockAttendanceApproval, lockAttendanceApprovalTarget } =
      await import("~/server/attendance-approval");
    await lockAttendanceApproval(tx, operation, [session.user.id]);
    await lockAttendanceApprovalTarget(tx, operation, value);
    return;
  }

  if (interviewCompletion) {
    // Source evidence cannot change between classification and immutable
    // proposal capture. Match the writer's namespace -> User FOR SHARE -> application
    // order before taking the proposal fingerprint lock, and retain all to commit.
    try {
      await lockUsernameNamespace(tx);
    } catch (cause) {
      const { isSerializationFailure } =
        await import("~/server/auth/username-snapshot");
      if (isSerializationFailure(cause))
        throw new TRPCError({
          code: "CONFLICT",
          message:
            "Interview service changed while this review waited. Reload the current evidence.",
          cause,
        });
      throw cause;
    }
    await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${session.user.id} FOR SHARE`;
    const { lockApplicationReview } =
      await import("~/server/request-invalidity");
    await lockApplicationReview(tx, interviewCompletion.applicationId);
    if (
      (await inspectInterviewCompletionReview(tx, value)) === "EXACT_RECEIPT"
    )
      // An identical writer may finish after the outer classification chose
      // the proposal path. A fresh retry takes its normal direct receipt path;
      // never queue an already-applied action or invent an approval receipt.
      throw new TRPCError({
        code: "CONFLICT",
        message:
          "This interview service is already recorded. Retry against the current evidence to read its receipt.",
      });
    return;
  }

  if (operation === "tutor.decideInterview") {
    // Match tutor.decideInterview's program:period -> namespace -> User FOR SHARE
    // -> policy:tutor-policy -> catalogue -> planned-room-schedule -> session-planning
    // -> application lock order before taking the proposal lock.
    await lockEntity(tx, "program:period");
    await lockUsernameNamespace(tx);
    await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${session.user.id} FOR SHARE`;
    const { lockPolicy } = await import("~/server/policy-acceptance");
    await lockPolicy(tx, "tutor-policy");
    const { lockCatalogue } = await import("~/server/qualifications");
    await lockCatalogue(tx);
    const { lockSessionPlanning } = await import("~/server/session-planning");
    await lockSessionPlanning(tx);
    const { lockApplicationReview } =
      await import("~/server/request-invalidity");
    await lockApplicationReview(tx, interviewDecision!.applicationId);
    return;
  }

  // Phase 1: attendance schedule fence
  if (
    operation === "corrections.correctAttendance" ||
    operation === "corrections.correctPatrol"
  ) {
    const { lockAttendanceSchedule } =
      await import("~/server/attendance-schedule");
    await lockAttendanceSchedule(tx);
  }

  // Phase 2: period / next-recruitment fence
  if (
    QUEUE_NEXT_RECRUITMENT_OPERATIONS.has(operation) ||
    (operation === "program.setFeaturePending" &&
      valueFields.key === "QUARTER_SYSTEM")
  ) {
    await lockNextRecruitment(tx);
  } else if (QUEUE_PERIOD_LOCK_OPERATIONS.has(operation)) {
    await lockEntity(tx, "program:period");
  }

  // Phase 3: username namespace fence
  await lockUsernameNamespace(tx);

  // Phase 4: translation destinations, setting barriers, leadership barrier
  if (TRANSLATION_DESTINATION_APPROVAL_OPERATIONS.has(operation)) {
    await lockEntity(tx, "translation:destinations");
  }
  const settingLockKey = Object.hasOwn(
    QUEUE_SETTING_LOCK_BY_OPERATION,
    operation,
  )
    ? QUEUE_SETTING_LOCK_BY_OPERATION[operation]
    : undefined;
  if (settingLockKey) {
    await lockEntity(tx, settingLockKey);
  }
  if (QUEUE_LEADERSHIP_OPERATIONS.has(operation)) {
    await lockEntity(tx, "program:leadership");
  }

  // Phase 5: patrol credit owner fence (when correcting a patrol)
  if (
    operation === "corrections.correctPatrol" &&
    typeof valueFields.id === "string"
  ) {
    const author = await tx.patrol.findUnique({
      where: { id: valueFields.id },
      select: { crewUserId: true },
    });
    if (author) {
      const { lockPatrolCreditOwner } =
        await import("~/server/crew/patrol-credit");
      await lockPatrolCreditOwner(tx, author.crewUserId, true);
    }
  }

  // Phase 6: account-profile locks and sorted User row locks
  if (operation === "historicalAcademics.correctBatch") {
    const { ticket, ...proposal } = historicalApplyInput.parse(value);
    verifyHistoricalPreview(proposal, ticket);
    await lockHistoricalCorrections(tx, proposal, session.user.id);
    return;
  }

  const targetProfileIds = await resolveQueueTargetProfileIds(
    tx,
    operation,
    valueFields,
  );
  await applyAccountProfileLockPlan(
    tx,
    planAccountProfileLocks(targetProfileIds, [session.user.id]),
  );
}
