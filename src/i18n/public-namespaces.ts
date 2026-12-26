import type { AbstractIntlMessages } from "next-intl";

/**
 * Top-level message namespaces reachable by client components on unauthenticated public routes
 * (`/signin`, `/`, `/about`, `/privacy`, `/help/*`, `/p/*`, signup/registration/recovery flows,
 * and route error/not-found boundaries).
 *
 * `RootLayout` scopes `<IntlProvider>` to these namespaces when `session?.user` is absent,
 * avoiding serializing ~310 KB of admin/staff/tutor-only messages into every public HTML response.
 *
 * Keep synchronized with `src/i18n/public-namespaces.test.ts`, which walks the public import graph.
 */
export const PUBLIC_CLIENT_MESSAGE_NAMESPACES = [
  "academics",
  "accountInvitation",
  "accountProfile",
  "auth",
  "captcha",
  "codes",
  "combineRecords",
  "common",
  "components",
  "errorRecovery",
  "formPosition",
  "formValidation",
  "helpNav",
  "historicalAcademics",
  "historicalInvitation",
  "nameFields",
  "pageRecovery",
  "participantNames",
  "personName",
  "profilePolicy",
  "public",
  "recoveryWorkflow",
  "recruitment",
  "registrationFlow",
  "requestAppeal",
  "signupAppeal",
  "signupBanner",
  "signupEditing",
  "signupFields",
  "signupProtection",
  "signupSections",
  "signupTransition",
  "survey",
  "tablePatterns",
  "tuteeHistory",
  "tuteePortal",
  "uiPatterns",
  "unsubscribe",
  "workflow",
  "workflows",
] as const;

/**
 * Heavy admin/management-only top-level message namespaces excluded from `RootLayout`
 * for signed-in non-admin routes (tutor dashboard, schedule, student portal, messages, etc.)
 * and merged back inside `AdminLayout` via `<MergedIntlProvider>`.
 *
 * Note: `admin` and `approvals` are included here for full-catalog stripping, while
 * `pickSignedInClientMessages` retains their tiny non-admin leaves (~1 KB total).
 */
export const ADMIN_ONLY_CLIENT_MESSAGE_NAMESPACES = [
  "accountDeletion",
  "admin",
  "adminNavigation",
  "applicationAccountSetup",
  "applicationIdentity",
  "approvals",
  "assignmentQualification",
  "auditEventDetails",
  "auditFilters",
  "checkpointRecovery",
  "combineAccounts",
  "corrections",
  "courseCatalogue",
  "courseGroups",
  "eventTitles",
  "legacySignupDecline",
  "monthlyHours",
  "nextRecruitment",
  "notificationLocks",
  "pastTutors",
  "personHistoryCorrection",
  "personPartition",
  "personParticipation",
  "personParticipationTransfer",
  "policyHistory",
  "profileCorrection",
  "programEmail",
  "programEndDate",
  "programTimeZone",
  "programTiming",
  "recordInspector",
  "recordTransfer",
  "recovery",
  "requestAccount",
  "roomOrder",
  "rosterSearch",
  "saveErrors",
  "saveNotifications",
  "scheduledRefresh",
  "schoolHours",
  "tuteeDetails",
  "tutorDetails",
  "tutorHistory",
  "userMultiFilters",
  "usersDirectory",
] as const;

/**
 * Namespaces required by `ApprovalReviewDetails` on account-review surfaces
 * (`/my-account` and the un-enrolled `TuteePersonalView` in `/student`), merged
 * on top of `pickSignedInClientMessages` without shipping them to `/dashboard` or `/schedule`.
 */
export const ACCOUNT_REVIEW_CLIENT_MESSAGE_NAMESPACES = [
  "approvals",
  "assignmentQualification",
  "auditEventDetails",
  "eventTitles",
  "nextRecruitment",
  "roomOrder",
  "scheduledRefresh",
] as const;

const SIGNED_IN_APPROVALS_KEYS = [
  "queued",
  "queuedBody",
  "dismiss",
  "viewRequest",
  "requestAdmin",
  "requestChange",
  "sensitiveHelp",
] as const;

const SIGNED_IN_INTERVENTION_KEYS = [
  "confirmOverturnTitle",
  "confirmOverturn",
  "confirmRejectAppealTitle",
  "confirmRejectAppeal",
] as const;

const SIGNED_IN_REQUEST_CONTACT_KEYS = [
  "contactHeading",
  "phone",
  "reach",
  "missingPhoneHint",
] as const;

const SIGNED_IN_MEETING_KEYS = ["exempt", "status"] as const;

const ACCOUNT_REVIEW_NOTIFICATION_LOCK_KEYS = [
  "reload",
  "loadFailed",
] as const;

const ACCOUNT_REVIEW_PROGRAM_KEYS = [
  "features",
  "effectTutees",
  "effectPairings",
  "effectReactivate",
  "effectHoursReset",
  "effectHoursKeep",
] as const;

const ACCOUNT_REVIEW_ROOM_KEYS = [
  "noReason",
  "reviewUnavailable",
  "reviewSummary",
  "reviewRoom",
  "reviewRoomUnavailable",
  "reviewRemove",
  "reviewCurrent",
  "reviewProposed",
] as const;

const ACCOUNT_REVIEW_ANNOUNCEMENT_RECIPIENT_KEYS = [
  "button",
  "include",
  "exclude",
  "mode",
  "grades",
  "statuses",
  "subjects",
  "assignment",
  "all",
  "filtered",
  "specific",
  "any",
  "with",
  "without",
] as const;

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function pickKeys(
  record: Record<string, unknown> | null,
  keys: readonly string[],
): AbstractIntlMessages | null {
  if (!record) return null;
  const picked: AbstractIntlMessages = {};
  for (const key of keys) {
    if (Object.hasOwn(record, key)) {
      picked[key] = record[key] as AbstractIntlMessages[string];
    }
  }
  return Object.keys(picked).length > 0 ? picked : null;
}

/** Return a shallow subset of top-level message namespaces for client serialization. */
export function pickClientMessages(
  messages: AbstractIntlMessages,
  namespaces: readonly string[],
): AbstractIntlMessages {
  const picked: AbstractIntlMessages = {};
  for (const namespace of namespaces) {
    if (Object.hasOwn(messages, namespace)) {
      picked[namespace] = messages[namespace]!;
    }
  }
  return picked;
}

/**
 * Scope client messages for signed-in `RootLayout` so non-admin routes avoid
 * serializing ~230 KB of admin/management catalogs, while preserving tiny
 * cross-namespace leaves used by shared signed-in components (`ApprovalNotice`,
 * `AcademicPanel`, role/status labels).
 */
export function pickSignedInClientMessages(
  messages: AbstractIntlMessages,
): AbstractIntlMessages {
  const excluded = new Set<string>(ADMIN_ONLY_CLIENT_MESSAGE_NAMESPACES);
  const picked: AbstractIntlMessages = {};
  for (const [namespace, value] of Object.entries(messages)) {
    if (!excluded.has(namespace)) {
      picked[namespace] = value;
    }
  }

  // Retain tiny `approvals` keys used by `ApprovalNotice` and `AcademicPanel`.
  const slimApprovals = pickKeys(
    asRecord(messages.approvals),
    SIGNED_IN_APPROVALS_KEYS,
  );
  if (slimApprovals) {
    picked.approvals = slimApprovals;
  }

  // Retain tiny `admin` leaves referenced on non-admin signed-in surfaces.
  const admin = asRecord(messages.admin);
  if (admin) {
    const slimAdmin: AbstractIntlMessages = {};
    const users = pickKeys(asRecord(admin.users), ["roles"]);
    if (users) {
      slimAdmin.users = users;
    }
    const cards = pickKeys(asRecord(admin.cards), ["reviewStatus"]);
    if (cards) {
      slimAdmin.cards = cards;
    }
    const adjustments = pickKeys(asRecord(admin.adjustments), ["typeLabel"]);
    if (adjustments) {
      slimAdmin.adjustments = adjustments;
    }
    const slimInterventions = pickKeys(
      asRecord(admin.interventions),
      SIGNED_IN_INTERVENTION_KEYS,
    );
    if (slimInterventions) {
      slimAdmin.interventions = slimInterventions;
    }
    const slimRequests = pickKeys(
      asRecord(admin.requests),
      SIGNED_IN_REQUEST_CONTACT_KEYS,
    );
    if (slimRequests) {
      slimAdmin.requests = slimRequests;
    }
    const slimMeetings = pickKeys(
      asRecord(admin.meetings),
      SIGNED_IN_MEETING_KEYS,
    );
    if (slimMeetings) {
      slimAdmin.meetings = slimMeetings;
    }
    if (Object.keys(slimAdmin).length > 0) {
      picked.admin = slimAdmin;
    }
  }

  // Retain tiny `auditEventDetails.notRecorded` leaf used by `SessionRecordDetails`.
  const auditEventDetails = pickKeys(asRecord(messages.auditEventDetails), [
    "notRecorded",
  ]);
  if (auditEventDetails) {
    picked.auditEventDetails = auditEventDetails;
  }

  return picked;
}

/** Incremental admin namespaces merged by `AdminLayout` on top of `RootLayout`. */
export function pickAdminClientMessages(
  messages: AbstractIntlMessages,
): AbstractIntlMessages {
  return pickClientMessages(messages, ADMIN_ONLY_CLIENT_MESSAGE_NAMESPACES);
}

/**
 * Incremental review-detail and notification-lock recovery namespaces merged by
 * `/my-account` and un-enrolled `/student` on top of `pickSignedInClientMessages`.
 */
export function pickAccountReviewClientMessages(
  messages: AbstractIntlMessages,
): AbstractIntlMessages {
  const picked = pickClientMessages(
    messages,
    ACCOUNT_REVIEW_CLIENT_MESSAGE_NAMESPACES,
  );
  // Retain recovery labels used by `EmailPreferences` inside `AccountSettings`.
  const notificationLocks = pickKeys(
    asRecord(messages.notificationLocks),
    ACCOUNT_REVIEW_NOTIFICATION_LOCK_KEYS,
  );
  if (notificationLocks) {
    picked.notificationLocks = notificationLocks;
  }

  // Retain review-only `admin` leaves used by `ApprovalReviewDetails`,
  // `ProgramRefreshEffects`, `NextRecruitmentReview`, and `RoomBlockReview`.
  const admin = asRecord(messages.admin);
  if (admin) {
    const slimAdmin: AbstractIntlMessages = {};
    const program = pickKeys(
      asRecord(admin.program),
      ACCOUNT_REVIEW_PROGRAM_KEYS,
    );
    if (program) {
      slimAdmin.program = program;
    }
    const rooms = pickKeys(asRecord(admin.rooms), ACCOUNT_REVIEW_ROOM_KEYS);
    if (rooms) {
      slimAdmin.rooms = rooms;
    }
    const announcements = asRecord(admin.announcements);
    const recipients = pickKeys(
      asRecord(announcements?.recipients),
      ACCOUNT_REVIEW_ANNOUNCEMENT_RECIPIENT_KEYS,
    );
    if (recipients) {
      slimAdmin.announcements = { recipients };
    }
    if (Object.keys(slimAdmin).length > 0) {
      picked.admin = slimAdmin;
    }
  }
  return picked;
}
