/** Explicit management authority inventory. Unknown coordinator writes fail closed.
 * Participant self-service remains owned by its separate account/tutor/student procedures. */
// program.resendStuckEmails and program.acknowledgeUncertainEmails remain immediate
// ADMIN/HEAD authority: they retry or acknowledge existing delivery evidence.
// notification.retryRequestEmail and notification.declineRequestAppeal are immediate
// ADMIN/HEAD authority. They retain receipt IDs and never bypass an invalidity proposal.
// recordTransfer.* requires ADMIN/HEAD directly. Imports/exports cannot be proposed or replayed.
// tuteeHistory.invite/link/cancelInvitation require ADMIN/HEAD directly. Conflict correction
// additionally reauthenticates the reviewer; public history account setup grants no membership.
// personCombine.partition uses its dedicated ADMIN/HEAD password-confirmed review;
// directory correction does not admit Coordinator proposals or grant private access.
// personCombine.historyCorrection and personCombine.participationTransfer likewise
// require direct ADMIN/HEAD exact review and password; no Coordinator replay path.
/** Effect categories remain independent from current reviewer authority.
 * classifyApproval explicitly allows Admin to issue Tutor/Crew invitations directly.
 * qualificationApplication.decide deliberately uses adminOnlyProcedure instead: subject grants
 * do not change account badges and coordinators cannot submit/replay these decisions. */
/** Policy version belongs to authorization, independently of immutable evidence shapes. */
export const APPROVAL_POLICY_VERSION = 2;
export const HEAD_APPROVAL_OPERATIONS = new Set([
  "admin.refresh",
  "admin.scheduleRefresh",
  "admin.cancelRefresh",
]);

const accountAccessOperations = new Set([
  "studentWorkflow.headEditSignup",
  "studentWorkflow.headUnassign",
  "program.setCaptcha",
  "program.setCalendarDay",
  "program.setNameFields",
  "program.removeCalendarDay",
  "program.setProfilePolicy",
  "program.setSignupField",
  "program.setSignupContactOptions",
  "program.setEmailNotifications",
  "program.setNotificationLocks",
  "program.setSecondaryEmailBinding",
  "program.setTimeZone",
  "program.setTimingSettings",
  "program.setPeriodEndDate",
  "schoolHours.save",
  "program.setSignupWindow",
  "program.prepareNextRecruitment",
  "program.setFeaturePending",
  "admin.refresh",
  "i18n.setLanguageEnabled",
  "i18n.deleteLanguage",
  "i18n.reorderLanguages",
  "messaging.setPermission",
  "student.setCalendarDay",
  "student.setCalendarHoliday",
  "student.updateCalendarHoliday",
  "student.resetCalendarHoliday",
  "student.resetCalendarDay",
  "student.setFeedbackSettings",
  "admin.upsertPolicy",
  "admin.deletePolicyLocale",
  "admin.updateAccountProfile",
  "admin.updateAccountAcademics",
  "admin.updateAccountUsername",
  "admin.updateTutee",
  "admin.setUserRole",
  "admin.undoAudit",
  "admin.reinstateTutee",
  "admin.reinstateUser",
  "admin.deleteAdjustment",
  "admin.revokeRegistrationCode",
  "corrections.correctAttendance",
  "corrections.correctPatrol",
  "historicalAcademics.correctBatch",
  "departure.setState",
  "admin.setMemberships",
  "admin.setUserCanTutor",
  "admin.setCrewStatus",
  "admin.decideCrewApplication",
  "admin.decideCrewRequest",
  "admin.decideTutorRequest",
  "admin.issueRegistrationCode",
  "admin.correctApplicationIdentity",
  "admin.setApplicationStatus",
  "tutor.decideInterview",
  "admin.suspendUser",
  "admin.createTutor",
  "admin.createTutee",
  "admin.createPairing",
  "interviewManagement.qualify",
]);
export const APPROVAL_OPERATIONS: Record<string, string> = {
  "recovery.voidAdmission": "RecoveryAction",
  "recovery.restoreCheckpoint": "RecoveryCheckpoint",
  "studentWorkflow.headEditSignup": "StudentSurvey",
  "studentWorkflow.headUnassign": "StudentSurvey",
  "studentWorkflow.resolveSignupAppeal": "StudentSignupAppeal",
  "program.setCalendarDay": "ProgramCalendarDay",
  "program.setNameFields": "ProgramSettings",
  "program.removeCalendarDay": "ProgramCalendarDay",
  "admin.reorderRooms": "Room",
  // Screening annotations are daily review decisions; they never change participation.
  "admin.setApplicationInvalidity": "TutorApplication",
  "admin.setSignupInvalidity": "Tutee",
  "studentWorkflow.setRequestInvalidity": "StudentSurvey",
  "program.setCaptcha": "ProgramSettings",
  "program.setProfilePolicy": "ProgramSettings",
  "program.setSignupField": "ProgramSettings",
  "program.setSignupContactOptions": "ProgramSettings",
  "program.setEmailNotifications": "ProgramSettings",
  "program.setNotificationLocks": "ProgramSettings",
  "program.setSecondaryEmailBinding": "ProgramSettings",
  "program.setTimeZone": "ProgramSettings",
  "program.setTimingSettings": "ProgramSettings",
  "program.setPeriodEndDate": "Term",
  "schoolHours.save": "SchoolHoursSchedule",
  "program.setSignupWindow": "Term",
  "program.prepareNextRecruitment": "NextRecruitmentPreparation",
  "program.setFeaturePending": "ProgramFeature",
  "admin.refresh": "Term",
  "admin.scheduleRefresh": "ScheduledProgramRefresh",
  "admin.cancelRefresh": "ScheduledProgramRefresh",
  "i18n.setLanguageEnabled": "Language",
  "i18n.deleteLanguage": "Language",
  "i18n.reorderLanguages": "Language",
  "messaging.setPermission": "MessagePermission",
  "admin.updateAccountUsername": "User",
  "admin.setUserRole": "User",
  "admin.setUserCanTranslate": "User",
  "admin.revokeRegistrationCode": "RegistrationCode",
  "messaging.moderate": "DirectMessage",
  "messaging.restrict": "User",
  "historicalAcademics.correctBatch": "HistoricalAcademicRecord",
  "departure.setState": "User",
  "corrections.correctAttendance": "Session",
  "corrections.correctPatrol": "Patrol",
  "interviewManagement.qualify": "Tutor",
  "subjectAvailability.setWillingness": "Tutor",
  "interviewManagement.complete": "TutorApplication",
  "student.setCalendarDay": "SchoolCalendarDay",
  "student.setCalendarHoliday": "SchoolCalendarDay",
  "student.updateCalendarHoliday": "SchoolCalendarDay",
  "student.resetCalendarHoliday": "SchoolCalendarDay",
  "student.resetCalendarDay": "SchoolCalendarDay",
  "student.setFeedbackSettings": "StudentSettings",
  "student.decideAppeal": "StudentAppeal",
  "studentWorkflow.assign": "StudentSurvey",
  "studentWorkflow.resolveReview": "StudentRequestReview",
  "translationReview.decide": "TranslationDraft",
  "tutor.decideInterview": "TutorApplication",
  "home.setContent": "HomeContent",
  "home.setNewsTranslation": "NewsPost",
  "home.setSectionTranslation": "LandingSection",
  "home.setPageTitle": "CustomPage",
  "localization.setString": "MessageOverride",
  "admin.saveCourseGroup": "CourseGroup",
  "admin.reorderCatalogue": "CourseGroup",
  "admin.createSubjectLevel": "SubjectLevel",
  "admin.updateSubjectLevel": "SubjectLevel",
  "admin.deleteSubjectLevel": "SubjectLevel",
  "admin.createPairing": "Pairing",
  "admin.updatePairing": "Pairing",
  "admin.retryRoomAllocation": "Pairing",
  "admin.autoAssignUnassignedRooms": "Pairing",
  "admin.setPairingRoom": "Pairing",
  "admin.deletePairing": "Pairing",
  "admin.setUserCanTutor": "User",
  "admin.setMemberships": "User",
  "admin.issueRegistrationCode": "RegistrationCode",
  "admin.createTutor": "Tutor",
  "admin.updateTutor": "Tutor",
  "admin.updateAccountProfile": "User",
  "admin.updateAccountAcademics": "User",
  "admin.createTutee": "Tutee",
  "admin.updateTutee": "Tutee",
  "admin.assignTuteeToTutor": "Tutee",
  "admin.assignSignup": "Tutee",
  "admin.setTuteeStatus": "Tutee",
  "admin.deleteTutee": "Tutee",
  "admin.declineSignup": "Tutee",
  "admin.createSubject": "Subject",
  "admin.updateSubject": "Subject",
  "admin.deleteSubject": "Subject",
  "admin.batchUpdateSubjects": "Subject",
  "admin.importSubjects": "Subject",
  "admin.importCourseGroups": "CourseGroup",
  "admin.createTimeSlot": "TimeSlot",
  "admin.updateTimeSlot": "TimeSlot",
  "admin.deleteTimeSlot": "TimeSlot",
  "admin.createRoom": "Room",
  "admin.updateRoom": "Room",
  "admin.updateRoomAvailability": "Room",
  "admin.deleteRoom": "Room",
  "admin.createRoomUnavailability": "RoomUnavailability",
  "admin.updateRoomUnavailability": "RoomUnavailability",
  "admin.deleteRoomUnavailability": "RoomUnavailability",
  "admin.batchCreateRoomUnavailabilities": "RoomUnavailability",
  "admin.batchUpdateRoomUnavailabilities": "RoomUnavailability",
  "admin.batchDeleteRoomUnavailabilities": "RoomUnavailability",
  "admin.createMeeting": "TutorMeeting",
  "admin.deleteMeeting": "TutorMeeting",
  "admin.recordMeetingAttendance": "MeetingAttendance",
  "admin.createAdjustment": "ServiceHourAdjustment",
  "admin.deleteAdjustment": "ServiceHourAdjustment",
  "admin.assignInterviewers": "TutorApplication",
  "admin.correctApplicationIdentity": "TutorApplication",
  "admin.setApplicationStatus": "TutorApplication",
  "admin.deleteApplication": "TutorApplication",
  "admin.decideTutorRequest": "TutorStatusRequest",
  "admin.requeueTutorTutees": "Tutor",
  "admin.cancelTuteeOptOut": "TuteeRemovalRequest",
  "admin.reinstateTutee": "TuteeRemovalRequest",
  "admin.setCrewStatus": "User",
  "admin.setPatrolOrder": "Room",
  "admin.decideCrewApplication": "CrewApplication",
  "admin.decideCrewRequest": "CrewStatusRequest",
  "admin.decideSessionFlag": "SessionFlag",
  "admin.suspendUser": "User",
  "admin.reinstateUser": "User",
  "admin.decideAppeal": "AccountAppeal",
  "admin.upsertPolicy": "PolicyDocument",
  "admin.deletePolicyLocale": "PolicyDocument",
  "admin.createAnnouncement": "Announcement",
  "admin.updateAnnouncement": "Announcement",
  "admin.deleteAnnouncement": "Announcement",
  "admin.reviewCard": "DisciplinaryCard",
  "admin.undoAudit": "AuditLog",
  "home.createNews": "NewsPost",
  "home.updateNews": "NewsPost",
  "home.removeNewsTranslation": "NewsPost",
  "home.deleteNews": "NewsPost",
  "home.setImageAlt": "HomeImage",
  "home.createSection": "LandingSection",
  "home.updateSection": "LandingSection",
  "home.reorderSections": "LandingSection",
  "home.removeSectionTranslation": "LandingSection",
  "home.deleteSection": "LandingSection",
  "home.setLayout": "PageLayout",
  "home.createPage": "CustomPage",
  "home.updatePage": "CustomPage",
  "home.reorderPages": "CustomPage",
  "home.deletePage": "CustomPage",
  "home.setAboutMode": "HomeContent",
};

export const COORDINATOR_DIRECT_OPERATIONS = new Set([
  "recovery.captureCheckpoint",
  "studentWorkflow.resendSignupNotice",
  // Read-only preview uses POST so academic CSV contents never enter a query URL.
  "historicalAcademics.preview",
  "assignment.prepare",
  "assignment.cancel",
  "admin.sendTutorSetup",
  // Email proof/setup only; no role, profile link or verified status is changed by sending.
  "admin.sendAccountVerification",
  // Resending an existing verification link neither assigns a tutor nor extends a deadline.
  "studentWorkflow.resend",
  // Tutors/crew still perform their own duties through their participant procedures.
]);

export type ManagementRole = "HEAD" | "ADMIN" | "COORDINATOR";
export type ApprovalAuthority = {
  category:
    "SIGNIFICANT_SETTING" | "ACCOUNT_ACCESS" | "REVERSAL" | "DAILY_OPERATION";
  directRoles: readonly string[];
  requesterRoles: readonly string[];
  reviewerRoles: readonly ManagementRole[];
};

const significantSettings = new Set([
  "schoolHours.save",
  "program.setNameFields",
  "program.setCalendarDay",
  "program.removeCalendarDay",
  "program.setCaptcha",
  "program.setProfilePolicy",
  "program.setSignupField",
  "program.setSignupContactOptions",
  "program.setEmailNotifications",
  "program.setSecondaryEmailBinding",
  "program.setTimeZone",
  "program.setTimingSettings",
  "program.setPeriodEndDate",
  "program.setSignupWindow",
  "program.prepareNextRecruitment",
  "program.setFeaturePending",
  "admin.refresh",
  "i18n.setLanguageEnabled",
  "i18n.deleteLanguage",
  "i18n.reorderLanguages",
  "messaging.setPermission",
  "student.setCalendarDay",
  "student.setCalendarHoliday",
  "student.updateCalendarHoliday",
  "student.resetCalendarHoliday",
  "student.resetCalendarDay",
  "student.setFeedbackSettings",
  "admin.upsertPolicy",
  "admin.deletePolicyLocale",
]);
const managementEdits = new Set([
  "admin.updateAccountProfile",
  "admin.updateAccountAcademics",
  "admin.updateAccountUsername",
  "admin.setUserRole",
  "admin.setMemberships",
  "admin.setUserCanTutor",
  "admin.setUserCanTranslate",
  "admin.setCrewStatus",
  "admin.updateTutor",
  "admin.updateTutee",
  // Submitted identity corrections retain their own revision and readiness safeguards.
  "admin.correctApplicationIdentity",
]);
const reversals = new Set([
  "admin.undoAudit",
  "admin.reinstateTutee",
  "admin.reinstateUser",
  "admin.createAdjustment",
  "admin.deleteAdjustment",
  "admin.deleteApplication",
  "admin.deleteTutee",
  "admin.deletePairing",
  "admin.declineSignup",
  "admin.cancelTuteeOptOut",
  "admin.requeueTutorTutees",
  "studentWorkflow.resolveSignupAppeal",
  "admin.revokeRegistrationCode",
  // A correction may remove a reviewed deduction and restore dependent participation.
  // Review the complete correction before applying any part of it.
  "corrections.correctAttendance",
  "corrections.correctPatrol",
  "historicalAcademics.correctBatch",
]);

/** Operations that mutate a specific User account (by `userId`) and therefore must
 * remain strictly Head-only whenever the target account holds the `HEAD` role. */
export const HEAD_TARGET_PROTECTED_USER_OPERATIONS: ReadonlySet<string> =
  new Set([
    "departure.setState",
    "admin.updateAccountProfile",
    "admin.updateAccountUsername",
    "admin.updateAccountAcademics",
    "admin.setCrewStatus",
    "admin.setUserCanTranslate",
    "admin.setUserCanTutor",
    "admin.setMemberships",
    "admin.setUserRole",
    "admin.suspendUser",
    "admin.reinstateUser",
    "messaging.restrict",
  ]);

/** Operations targeting a User, linked Tutor/Tutee account, or messaging permission
 * whose authority narrows to `HEAD` whenever the target currently holds `HEAD`. */
export const HEAD_TARGET_PROTECTED_OPERATIONS: ReadonlySet<string> = new Set([
  ...HEAD_TARGET_PROTECTED_USER_OPERATIONS,
  "admin.updateTutor",
  "admin.updateTutee",
  "messaging.setPermission",
]);

function applyHeadTargetProtection(
  operation: string,
  authority: ApprovalAuthority | null,
  currentAccountRole?: string,
): ApprovalAuthority | null {
  if (
    !authority ||
    currentAccountRole !== "HEAD" ||
    !HEAD_TARGET_PROTECTED_OPERATIONS.has(operation)
  ) {
    return authority;
  }
  return {
    ...authority,
    directRoles: ["HEAD"],
    requesterRoles: ["HEAD"],
    reviewerRoles: ["HEAD"],
  };
}

function isCoordinatorExcludedFromRequest(
  operation: string,
  value: Record<string, unknown>,
  context: {
    currentRegistrationKind?: string;
    currentAccountRole?: string;
  },
): boolean {
  return (
    operation.startsWith("messaging.") ||
    operation === "admin.setUserRole" ||
    (operation === "admin.setMemberships" &&
      (["ADMIN", "COORDINATOR", "HEAD"].includes(
        String((value.membership as { rank?: unknown } | undefined)?.rank),
      ) ||
        ["ADMIN", "COORDINATOR", "HEAD"].includes(
          context.currentAccountRole ?? "",
        ))) ||
    (operation === "admin.issueRegistrationCode" &&
      ["ADMIN", "COORDINATOR", "HEAD"].includes(String(value.kind))) ||
    (operation === "admin.revokeRegistrationCode" &&
      ["ADMIN", "COORDINATOR", "HEAD"].includes(
        context.currentRegistrationKind ?? "",
      )) ||
    (operation === "tutor.decideInterview" && value.accept !== false)
  );
}

/** Authority depends on effects, including legacy payloads. Context comes from live DB state;
 * callers cannot conceal dependent restoration effects from review. */
export function classifyApproval(
  operation: string,
  input?: unknown,
  context: {
    /** Retained for backwards-compatible callers/tests; all `admin.updateTutor` edits unconditionally classify as `ACCOUNT_ACCESS`. */
    currentTutorStatus?: string;
    currentCardReviewStatus?: string;
    currentTuteeStatus?: string;
    currentNewsStatus?: string;
    currentAnnouncementActive?: boolean;
    interviewCompleted?: boolean;
    changesRecordedMeetingAttendance?: boolean;
    meetingHasAttendance?: boolean;
    changesRecordedSlotAttendance?: boolean;
    currentRegistrationKind?: string;
    currentAccountRole?: string;
    restoresArchivedRecord?: boolean;
    discretionarySignupChange?: boolean;
    checkpointRequiresHead?: boolean;
  } = {},
): ApprovalAuthority | null {
  const authority = classifyApprovalBase(operation, input, context);
  return applyHeadTargetProtection(
    operation,
    authority,
    context.currentAccountRole,
  );
}

function classifyApprovalBase(
  operation: string,
  input?: unknown,
  context: {
    currentTutorStatus?: string;
    currentCardReviewStatus?: string;
    currentTuteeStatus?: string;
    currentNewsStatus?: string;
    currentAnnouncementActive?: boolean;
    interviewCompleted?: boolean;
    changesRecordedMeetingAttendance?: boolean;
    meetingHasAttendance?: boolean;
    changesRecordedSlotAttendance?: boolean;
    currentRegistrationKind?: string;
    currentAccountRole?: string;
    restoresArchivedRecord?: boolean;
    discretionarySignupChange?: boolean;
    checkpointRequiresHead?: boolean;
  } = {},
): ApprovalAuthority | null {
  if (!Object.hasOwn(APPROVAL_OPERATIONS, operation)) return null;
  // Required notifications take effect immediately and never admit Coordinator proposals.
  if (operation === "program.setNotificationLocks")
    return {
      category: "SIGNIFICANT_SETTING",
      directRoles: ["ADMIN", "HEAD"],
      requesterRoles: ["ADMIN", "HEAD"],
      reviewerRoles: ["ADMIN", "HEAD"],
    };
  // Causal admission recovery uses ordinary management review. The domain
  // service still enforces complete evidence and the website's 0/1 event cap.
  if (operation === "recovery.voidAdmission")
    return {
      category: "REVERSAL",
      directRoles: ["ADMIN", "HEAD"],
      requesterRoles: ["COORDINATOR", "ADMIN", "HEAD"],
      reviewerRoles: ["ADMIN", "HEAD"],
    };
  if (operation === "recovery.restoreCheckpoint")
    return {
      category: "REVERSAL",
      directRoles: context.checkpointRequiresHead
        ? ["HEAD"]
        : ["ADMIN", "HEAD"],
      requesterRoles: context.checkpointRequiresHead
        ? ["ADMIN", "HEAD"]
        : ["COORDINATOR", "ADMIN", "HEAD"],
      reviewerRoles: context.checkpointRequiresHead
        ? ["HEAD"]
        : ["ADMIN", "HEAD"],
    };
  const value =
    input && typeof input === "object"
      ? (input as Record<string, unknown>)
      : {};
  // Head inherits every Admin capability. Activation and its deferred authorization
  // remain exclusive: Admin may propose a schedule/change/cancellation for Head review.
  if (HEAD_APPROVAL_OPERATIONS.has(operation))
    return {
      category: "SIGNIFICANT_SETTING",
      directRoles: ["HEAD"],
      requesterRoles: ["ADMIN", "HEAD"],
      reviewerRoles: ["HEAD"],
    };
  if (
    context.discretionarySignupChange ||
    ["studentWorkflow.headEditSignup", "studentWorkflow.headUnassign"].includes(
      operation,
    )
  )
    return {
      category: "REVERSAL",
      directRoles: ["ADMIN", "HEAD"],
      requesterRoles: isCoordinatorExcludedFromRequest(
        operation,
        value,
        context,
      )
        ? ["ADMIN", "HEAD"]
        : ["ADMIN", "COORDINATOR", "HEAD"],
      reviewerRoles: ["ADMIN", "HEAD"],
    };
  if (significantSettings.has(operation))
    return {
      category: "SIGNIFICANT_SETTING",
      directRoles: ["ADMIN", "HEAD"],
      requesterRoles: operation.startsWith("messaging.")
        ? ["ADMIN", "HEAD"]
        : ["COORDINATOR", "ADMIN", "HEAD"],
      reviewerRoles: ["ADMIN", "HEAD"],
    };
  if (managementEdits.has(operation))
    return {
      category: "ACCOUNT_ACCESS",
      directRoles: ["ADMIN", "HEAD"],
      requesterRoles:
        operation === "admin.setUserRole" ||
        (operation === "admin.setMemberships" &&
          (["ADMIN", "COORDINATOR", "HEAD"].includes(
            String((value.membership as { rank?: unknown } | undefined)?.rank),
          ) ||
            ["ADMIN", "COORDINATOR", "HEAD"].includes(
              context.currentAccountRole ?? "",
            )))
          ? ["ADMIN", "HEAD"]
          : ["COORDINATOR", "ADMIN", "HEAD"],
      reviewerRoles: ["ADMIN", "HEAD"],
    };
  if (
    reversals.has(operation) ||
    context.restoresArchivedRecord === true ||
    (operation === "messaging.moderate" && value.hide === false) ||
    (operation === "messaging.restrict" && value.restricted === false) ||
    (operation === "admin.decideAppeal" && value.action === "APPROVE") ||
    (operation === "student.decideAppeal" && value.overturn === true) ||
    (operation === "admin.setTuteeStatus" &&
      context.currentTuteeStatus === "INACTIVE" &&
      value.status !== "INACTIVE") ||
    (operation === "admin.assignTuteeToTutor" &&
      context.currentTuteeStatus === "INACTIVE") ||
    (operation === "home.updateNews" &&
      context.currentNewsStatus === "ARCHIVED" &&
      value.status !== undefined &&
      value.status !== "ARCHIVED") ||
    (operation === "admin.updateAnnouncement" &&
      context.currentAnnouncementActive === false &&
      value.active === true) ||
    (operation === "interviewManagement.qualify" &&
      value.qualified === false) ||
    (operation === "interviewManagement.complete" &&
      context.interviewCompleted === true) ||
    (operation === "admin.recordMeetingAttendance" &&
      context.changesRecordedMeetingAttendance === true) ||
    (operation === "admin.deleteMeeting" &&
      context.meetingHasAttendance === true) ||
    (operation === "admin.updateTimeSlot" &&
      context.changesRecordedSlotAttendance === true) ||
    (operation === "admin.reviewCard" &&
      context.currentCardReviewStatus !== "PENDING")
  )
    return {
      category: "REVERSAL",
      directRoles: ["ADMIN", "HEAD"],
      requesterRoles: isCoordinatorExcludedFromRequest(
        operation,
        value,
        context,
      )
        ? ["ADMIN", "HEAD"]
        : ["COORDINATOR", "ADMIN", "HEAD"],
      reviewerRoles: ["ADMIN", "HEAD"],
    };
  // Supervision interventions remain immediate Admin/Head authority and never admit Coordinator requests.
  if (operation.startsWith("messaging."))
    return {
      category: "ACCOUNT_ACCESS",
      directRoles: ["ADMIN", "HEAD"],
      requesterRoles: ["ADMIN", "HEAD"],
      reviewerRoles: ["ADMIN", "HEAD"],
    };
  if (accountAccessOperations.has(operation)) {
    const managementCode =
      operation === "admin.issueRegistrationCode" &&
      ["ADMIN", "COORDINATOR", "HEAD"].includes(String(value.kind));
    // The resolver still validates recipient ownership and interview eligibility.
    // Only explicit rejection proposals (accept === false) admit recorded
    // Tutor/Coordinator chairs into the Admin/Head review queue; acceptance and
    // omitted/malformed payloads fail closed to Admin/Head only.
    const chairRejectionProposal =
      operation === "tutor.decideInterview" && value.accept === false;
    return {
      category: "ACCOUNT_ACCESS",
      directRoles: ["ADMIN", "HEAD"],
      requesterRoles: managementCode
        ? ["ADMIN", "HEAD"]
        : operation === "tutor.decideInterview"
          ? chairRejectionProposal
            ? ["TUTOR", "COORDINATOR", "ADMIN", "HEAD"]
            : ["ADMIN", "HEAD"]
          : ["COORDINATOR", "ADMIN", "HEAD"],
      reviewerRoles: ["ADMIN", "HEAD"],
    };
  }
  return {
    category: "DAILY_OPERATION",
    directRoles: ["ADMIN", "HEAD"],
    requesterRoles: ["COORDINATOR", "ADMIN", "HEAD"],
    reviewerRoles: ["ADMIN", "HEAD"],
  };
}

/** Messaging supervision is immediate ADMIN/HEAD authority, never a coordinator proposal.
 * Participant sends/read receipts retain protectedProcedure ownership checks. */
export const MESSAGING_ADMIN_OPERATIONS = new Set([
  "messaging.setPermission",
  "messaging.review",
  "messaging.moderate",
  "messaging.restrict",
]);

/** Each reviewer opens a fresh consequence dialog. Never replay another user's ticket. */
export function proposalConfirmation(operation: string, value: unknown) {
  if (
    !value ||
    typeof value !== "object" ||
    !("id" in value) ||
    typeof value.id !== "string"
  )
    return null;
  if (operation === "studentWorkflow.headEditSignup")
    return { action: "SIGNUP_EDIT" as const, target: value.id };
  if (
    operation === "studentWorkflow.headUnassign" &&
    "pairingId" in value &&
    typeof value.pairingId === "string"
  )
    return {
      action: "SIGNUP_UNASSIGN" as const,
      target: `${value.id}:${value.pairingId}`,
    };
  if (
    operation === "studentWorkflow.resolveSignupAppeal" &&
    "approve" in value &&
    typeof value.approve === "boolean"
  )
    return {
      action: "SIGNUP_APPEAL" as const,
      target: `${value.id}:${value.approve}`,
    };
  if (operation === "studentWorkflow.assign")
    return { action: "ASSIGN" as const, target: value.id };
  if (
    operation === "studentWorkflow.resolveReview" &&
    "approve" in value &&
    typeof value.approve === "boolean"
  )
    return {
      action: value.approve ? ("APPROVE" as const) : ("DENY" as const),
      target: value.id,
    };
  return null;
}

/** Stable, readable fallback for audit operations and proposal field labels. */
export function humanizeOperation(operation: string): string {
  const words = (operation.split(".").at(-1) ?? operation)
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_-]/g, " ");
  return words.charAt(0).toUpperCase() + words.slice(1);
}

export function actionKind(operation: string): "ACTION" | "DECISION" {
  return /\.(decide|review|vote|castInterviewVote|setApplicationStatus|completeInterview|qualify)/.test(
    operation,
  )
    ? "DECISION"
    : "ACTION";
}
