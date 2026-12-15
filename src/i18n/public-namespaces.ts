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
  "programTimeZone",
  "recordInspector",
  "recordTransfer",
  "roomOrder",
  "rosterSearch",
  "saveErrors",
  "saveNotifications",
  "scheduledRefresh",
  "schoolHours",
  "tuteeDetails",
  "tutorDetails",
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

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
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
  const approvals = asRecord(messages.approvals);
  if (approvals) {
    const slimApprovals: AbstractIntlMessages = {};
    for (const key of SIGNED_IN_APPROVALS_KEYS) {
      if (Object.hasOwn(approvals, key)) {
        slimApprovals[key] = approvals[key] as AbstractIntlMessages[string];
      }
    }
    if (Object.keys(slimApprovals).length > 0) {
      picked.approvals = slimApprovals;
    }
  }

  // Retain tiny `admin` leaves referenced on non-admin signed-in surfaces.
  const admin = asRecord(messages.admin);
  if (admin) {
    const slimAdmin: AbstractIntlMessages = {};
    const users = asRecord(admin.users);
    if (users && Object.hasOwn(users, "roles")) {
      slimAdmin.users = { roles: users.roles as AbstractIntlMessages[string] };
    }
    const cards = asRecord(admin.cards);
    if (cards && Object.hasOwn(cards, "reviewStatus")) {
      slimAdmin.cards = {
        reviewStatus: cards.reviewStatus as AbstractIntlMessages[string],
      };
    }
    const adjustments = asRecord(admin.adjustments);
    if (adjustments && Object.hasOwn(adjustments, "typeLabel")) {
      slimAdmin.adjustments = {
        typeLabel: adjustments.typeLabel as AbstractIntlMessages[string],
      };
    }
    const interventions = asRecord(admin.interventions);
    if (interventions) {
      const slimInterventions: AbstractIntlMessages = {};
      for (const key of SIGNED_IN_INTERVENTION_KEYS) {
        if (Object.hasOwn(interventions, key)) {
          slimInterventions[key] = interventions[
            key
          ] as AbstractIntlMessages[string];
        }
      }
      if (Object.keys(slimInterventions).length > 0) {
        slimAdmin.interventions = slimInterventions;
      }
    }
    const requests = asRecord(admin.requests);
    if (requests) {
      const slimRequests: AbstractIntlMessages = {};
      for (const key of SIGNED_IN_REQUEST_CONTACT_KEYS) {
        if (Object.hasOwn(requests, key)) {
          slimRequests[key] = requests[key] as AbstractIntlMessages[string];
        }
      }
      if (Object.keys(slimRequests).length > 0) {
        slimAdmin.requests = slimRequests;
      }
    }
    if (Object.keys(slimAdmin).length > 0) {
      picked.admin = slimAdmin;
    }
  }

  // Retain tiny `auditEventDetails.notRecorded` leaf used by `SessionRecordDetails`.
  const auditEventDetails = asRecord(messages.auditEventDetails);
  if (auditEventDetails && Object.hasOwn(auditEventDetails, "notRecorded")) {
    picked.auditEventDetails = {
      notRecorded:
        auditEventDetails.notRecorded as AbstractIntlMessages[string],
    };
  }

  return picked;
}

/** Incremental admin namespaces merged by `AdminLayout` on top of `RootLayout`. */
export function pickAdminClientMessages(
  messages: AbstractIntlMessages,
): AbstractIntlMessages {
  return pickClientMessages(messages, ADMIN_ONLY_CLIENT_MESSAGE_NAMESPACES);
}

/** Incremental review-detail namespaces merged by `/my-account` and un-enrolled `/student`. */
export function pickAccountReviewClientMessages(
  messages: AbstractIntlMessages,
): AbstractIntlMessages {
  const picked = pickClientMessages(
    messages,
    ACCOUNT_REVIEW_CLIENT_MESSAGE_NAMESPACES,
  );
  const admin = asRecord(messages.admin);
  const program = asRecord(admin?.program);
  if (program && Object.hasOwn(program, "features")) {
    picked.admin = {
      program: {
        features: program.features as AbstractIntlMessages[string],
      },
    };
  }
  return picked;
}
