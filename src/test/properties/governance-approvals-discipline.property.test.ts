import * as fc from "fast-check";
import { TRPCError } from "@trpc/server";
import superjson from "superjson";
import { describe, expect, it, vi } from "vitest";
import {
  APPROVAL_OPERATIONS,
  COORDINATOR_DIRECT_OPERATIONS,
  HEAD_APPROVAL_OPERATIONS,
  HEAD_TARGET_PROTECTED_OPERATIONS,
  classifyApproval,
  proposalConfirmation,
  type ApprovalAuthority,
} from "~/lib/approval-policy";
import { queuedApprovalId } from "~/lib/approval-outcome";
import {
  CATALOGUE_AUTHORITY_OPERATIONS,
  canRequestProposal,
  fingerprint,
  proposalAuthority,
  proposalTargets,
} from "~/server/approvals";
import {
  approvalSettingLockKey,
  isIdentityApprovalOperation,
  isPeriodIdentityApprovalOperation,
} from "~/server/api/routers/approval";
import { approvalReview, reviewTechnicalFields } from "~/lib/approval-review";
import {
  reviewCollection,
  reviewCollectionFieldEqual,
} from "~/lib/approval-review-collections";
import {
  approvalReferences,
  approvalSummary,
  approvalSummaryContexts,
  isReviewReference,
} from "~/lib/approval-summary";
import { approvalPresentation } from "~/lib/approval-presentation";
import { approvalNotificationDetail } from "~/server/approvals/notification-detail";
import { requesterLabels } from "~/lib/requester-labels";
import { reviewInstant, reviewInstantValue } from "~/lib/review-instant";
import {
  isInterviewChairRole,
  isInterviewRejectionProposalChairRole,
} from "~/lib/interview-chair";
import { isOpenInterview, orderInterviews } from "~/lib/interview-order";
import {
  validateInterviewDecision,
  validatePanel,
} from "~/server/interviews";
import { planParticipantUserLocks } from "~/server/corrections/card";
import {
  planCanonicalExecutionTargets,
  planTwoPhaseTuteeLocks,
} from "~/server/student-request-state";
import { planAttendanceSubmissionDisciplineLocks } from "~/server/discipline/attendance-lock-plan";
import {
  withIsolationScope,
  type DomainDb,
  type TransactionDb,
} from "~/server/transactions";
import {
  planApplicationReversalLocks,
  reconcileApplicationPrelocked,
} from "~/server/tutors/application-status";
import { buildInterviewOptionsWhere } from "~/server/api/routers/interview-management";
import {
  assignmentIdentity,
  assignmentOperations,
  groupAssignmentTutors,
  isAssignableTutor,
} from "~/lib/assignment-qualification";
import { overrideTarget } from "~/server/assignment-qualification";
import {
  inheritedSubjectIds,
  sortCourseChoices,
} from "~/lib/course-catalogue";
import { qualificationSnapshot } from "~/lib/qualification-applications";
import { assertQualificationReviewer } from "~/server/qualification-applications";
import {
  REDS_FOR_REMOVAL,
  YELLOW_PER_RED,
  disciplineStanding,
  planCardAppealDecision,
  standingFromCounts,
  type CardColor,
  type CardLike,
  type CardReviewStatus,
} from "~/lib/discipline";
import {
  countEffectiveExcusedAbsenceKeys,
  formatExcuseAutoRedCardReason,
  isStaffReviewedAutoExcuseCard,
  parseExcuseAutoRedCardReason,
  planExcuseAutoRedCard,
  selectAutoExcuseCardsToInvalidateOnRevocation,
  type AutoExcuseCardSnapshot,
  type TuteeExcuseCountRecord,
} from "~/lib/tutee-excuse";
import {
  roundToHalfHour,
  shCount,
  type SessionTutorStatus,
  type TuteeAttendanceStatus,
} from "~/lib/service-hours";
import {
  holdsSubmissionCredit,
  pairingIdsChangingFallbackCredit,
  resolvePlannedSessionDurationMin,
  slotEditChangesRecordedAttendance,
  zeroWindowBlockNeedsSlotUpdate,
  type SubmissionCreditFlag,
} from "~/lib/attendance-submission";
import {
  attendanceEvidenceChanged,
  buildAttendanceCorrectionOverlapWhere,
  planAttendanceAutoCardReconciliation,
  planAutoAbsenceCardReconciliation,
  type PriorBlockSessionSnapshot,
  type ValidAutoExcuseCardSnapshot,
} from "~/server/corrections/attendance";
import {
  evidenceChildPath,
  recordedEvidenceDiff,
} from "~/lib/recorded-evidence-diff";
import { auditChangeSummary } from "~/lib/audit-change-summary";
import { auditDirectField } from "~/lib/audit-review-presentation";
import { auditActorLabel, auditActors } from "~/lib/audit-actors";
import {
  auditEnumLabelKey,
  auditFieldLabelKey,
  auditReferenceEntity,
} from "~/lib/review-vocabulary";
import { checkpointEvidenceText } from "~/lib/checkpoint-evidence";
import { safeAuditSnapshot } from "~/server/audit/evidence";
import { auditFilters, auditWhere } from "~/server/audit/filters";
import {
  AUDIT_LOG_SUMMARY_SELECT,
  SUPERVISION_AUDIT_ENTITIES,
  SUPERVISION_AUDIT_OPERATIONS,
  canViewSupervisionAudit,
  isSupervisionAuditEntry,
  isUndoSerializationOrDeadlockError,
  scopeAuditLogWhere,
  undoSchema,
} from "~/server/audit/record";
import { UsernameSnapshotConflict } from "~/server/auth/username-snapshot";
import { projectManagementRead } from "~/server/management-read-models";
import {
  preservedRecoveryChange,
  preservedRecoveryEvent,
} from "~/server/recovery/independent-changes";
import { recoveryDeliveryDisposition } from "~/server/recovery/delivery-effects";
import {
  effectiveNotificationPreference,
  eligibleManagementNotificationRecipient,
  eligibleReviewRecipient,
  isCategoryPermittedForUser,
  notificationCategories,
  notificationCategory,
  notificationCategoryGroups,
  notificationEventCategories,
  notificationLockCategories,
  notificationLockFor,
  reviewNotificationEvents,
  type NotificationCategory,
} from "~/lib/notification-categories";
import {
  notificationEvent,
  notificationEvents,
} from "~/lib/notification-events";
import { notificationInAppEvent } from "~/lib/notification-details";
import {
  isNotificationRecordDestination,
  schoolCalendarHashDate,
} from "~/lib/notification-navigation";
import { selectManagementReviewers } from "~/server/notifications/core";
import {
  isValidUnsubscribeCategoryList,
  optionalEmailCategory,
} from "~/server/email/unsubscribe";
import {
  REMINDER_LATE_MS,
  REMINDER_LEADS,
  reminderIsDue,
} from "~/server/email/event-reminders";
import {
  ReminderSourceBusy,
  isReminderSourceBusy,
} from "~/server/email/reminder-source-locks";
import {
  assertRequestProcessable,
  requestInvalidity,
} from "~/server/request-review";
import {
  defaultAnnouncementAudience,
  selectAnnouncementRecipients,
  type AnnouncementCandidate,
} from "~/lib/announcement-recipients";
import {
  defaultMessageGroups,
  isMessageManager,
  isMessageSupervisor,
  messageDestination,
} from "~/lib/messaging";
import {
  applicablePolicySlugs,
  localizedSnapshot,
  policyActionTarget,
  policySnapshotDocuments,
} from "~/lib/policy-evidence";
import {
  MAX_POLICY_BODY_LENGTH,
  POLICY_SLUGS,
  policyBodySchema,
  policySlugSchema,
} from "~/server/policy-acceptance";
import {
  PROP_RUNS,
  boundedDateArb,
  hexStringArb,
  ianaTimeZoneArb,
  isoDateKeyArb,
  permuteWithKeys,
  prototypeKeyArb,
  reverseObjectKeys,
  safeIdArb,
} from "./helpers";

const ALL_ROLES = [
  "HEAD",
  "ADMIN",
  "COORDINATOR",
  "VIEWER",
  "CREW",
  "TUTOR",
  "STUDENT",
] as const;

const NON_MANAGEMENT_ROLES = ["VIEWER", "CREW", "TUTOR", "STUDENT"] as const;

const ALL_APPROVAL_OP_KEYS = Object.keys(APPROVAL_OPERATIONS);

const approvalOpArb = fc.constantFrom(...ALL_APPROVAL_OP_KEYS);

const safePlainTextArb = (minLength = 1, maxLength = 24): fc.Arbitrary<string> =>
  fc.string({
    unit: fc.constantFrom(
      ..."abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789 ".split(
        "",
      ),
    ),
    minLength,
    maxLength,
  });

/** Bounded JSON-like value with safe non-prototype keys for key-order invariance properties. */
const safeJsonValueArb: fc.Arbitrary<unknown> = fc.letrec((tie) => ({
  scalar: fc.oneof(
    fc.constant(null),
    fc.boolean(),
    fc.integer({ min: -10_000, max: 10_000 }),
    safePlainTextArb(0, 16),
  ),
  array: fc.array(tie("node"), { maxLength: 4 }),
  object: fc.dictionary(safeIdArb(1, 10), tie("node"), {
    maxKeys: 5,
    noNullPrototype: true,
  }),
  node: fc.oneof(
    { depthSize: "small", withCrossShrink: true },
    tie("scalar"),
    tie("array"),
    tie("object"),
  ),
})).node;

const safeJsonObjectArb: fc.Arbitrary<Record<string, unknown>> = fc.dictionary(
  safeIdArb(1, 10),
  safeJsonValueArb,
  { minKeys: 1, maxKeys: 6, noNullPrototype: true },
);

function expectTrpcErrorCode(fn: () => unknown, code: TRPCError["code"]): void {
  try {
    fn();
    expect.unreachable(`Expected TRPCError(${code}) to be thrown`);
  } catch (error: unknown) {
    expect(error).toBeInstanceOf(TRPCError);
    expect((error as TRPCError).code).toBe(code);
  }
}

async function expectAsyncTrpcErrorCode(
  fn: () => Promise<unknown>,
  code: TRPCError["code"],
): Promise<void> {
  try {
    await fn();
    expect.unreachable(`Expected TRPCError(${code}) to reject`);
  } catch (error: unknown) {
    expect(error).toBeInstanceOf(TRPCError);
    expect((error as TRPCError).code).toBe(code);
  }
}

// ============================================================================
// 1. Approval authority, policy classification, self-service fences & fingerprint
// ============================================================================
describe("Cluster 1: Approval authority, policy classification, self-service fences & JSONB fingerprint (d73fa11f5, 55c598b23, 2c16627a0, 7bb2f30e1, 0ab2bc355, dd49b9a48, 66f7697bc)", () => {
  it("fails closed on unknown and prototype operations and keeps COORDINATOR_DIRECT_OPERATIONS disjoint from APPROVAL_OPERATIONS", () => {
    for (const op of COORDINATOR_DIRECT_OPERATIONS) {
      expect(Object.hasOwn(APPROVAL_OPERATIONS, op)).toBe(false);
      expect(classifyApproval(op)).toBeNull();
    }

    fc.assert(
      fc.property(
        fc.oneof(
          prototypeKeyArb,
          fc
            .string({ minLength: 0, maxLength: 40 })
            .filter((s) => !Object.hasOwn(APPROVAL_OPERATIONS, s)),
        ),
        safeJsonObjectArb,
        (unknownOp, payload) => {
          expect(classifyApproval(unknownOp, payload)).toBeNull();
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("maintains Head universal authority, forbids Coordinator direct/reviewer roles, and isolates Head-only operations", () => {
    const contextArb = fc.record(
      {
        currentTutorStatus: fc.constantFrom("ACTIVE", "PENDING", "OPTED_OUT"),
        currentCardReviewStatus: fc.constantFrom("PENDING", "VALID", "INVALID"),
        currentTuteeStatus: fc.constantFrom("ACTIVE", "INACTIVE", "PENDING"),
        currentNewsStatus: fc.constantFrom("DRAFT", "PUBLISHED", "ARCHIVED"),
        currentAnnouncementActive: fc.boolean(),
        interviewCompleted: fc.boolean(),
        changesRecordedMeetingAttendance: fc.boolean(),
        meetingHasAttendance: fc.boolean(),
        changesRecordedSlotAttendance: fc.boolean(),
        currentRegistrationKind: fc.constantFrom(
          "TUTOR",
          "CREW",
          "COORDINATOR",
          "ADMIN",
        ),
        currentAccountRole: fc.constantFrom(...ALL_ROLES),
        restoresArchivedRecord: fc.boolean(),
        discretionarySignupChange: fc.boolean(),
        checkpointRequiresHead: fc.boolean(),
      },
      { requiredKeys: [] },
    );

    fc.assert(
      fc.property(approvalOpArb, safeJsonObjectArb, contextArb, (op, input, ctx) => {
        const auth = classifyApproval(op, input, ctx);
        expect(auth).not.toBeNull();
        if (!auth) return;

        expect(auth.directRoles).toContain("HEAD");
        expect(auth.requesterRoles).toContain("HEAD");
        expect(auth.reviewerRoles).toContain("HEAD");
        expect(auth.directRoles).not.toContain("COORDINATOR");
        expect(auth.reviewerRoles).not.toContain("COORDINATOR");

        if (HEAD_APPROVAL_OPERATIONS.has(op)) {
          expect(auth.directRoles).toEqual(["HEAD"]);
          expect(auth.reviewerRoles).toEqual(["HEAD"]);
          expect(auth.requesterRoles).not.toContain("COORDINATOR");
        }
      }),
      { numRuns: PROP_RUNS.standard },
    );

    fc.assert(
      fc.property(fc.boolean(), safeJsonObjectArb, (requiresHead, input) => {
        const auth = classifyApproval("recovery.restoreCheckpoint", input, {
          checkpointRequiresHead: requiresHead,
        });
        expect(auth).not.toBeNull();
        expect(auth?.category).toBe("REVERSAL");
        if (requiresHead) {
          expect(auth?.directRoles).toEqual(["HEAD"]);
          expect(auth?.reviewerRoles).toEqual(["HEAD"]);
          expect(auth?.requesterRoles).not.toContain("COORDINATOR");
        } else {
          expect(auth?.directRoles).toContain("ADMIN");
          expect(auth?.reviewerRoles).toContain("ADMIN");
          expect(auth?.requesterRoles).toContain("COORDINATOR");
        }
      }),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("escalates every reversal condition to category REVERSAL", () => {
    const archivableOps = fc.constantFrom(
      "admin.updateSubject",
      "admin.batchUpdateSubjects",
      "admin.updateSubjectLevel",
      "admin.saveCourseGroup",
      "admin.updateTimeSlot",
    );

    fc.assert(
      fc.property(archivableOps, safeJsonObjectArb, (op, input) => {
        const auth = classifyApproval(op, input, {
          restoresArchivedRecord: true,
        });
        expect(auth?.category).toBe("REVERSAL");
      }),
      { numRuns: PROP_RUNS.fast },
    );

    fc.assert(
      fc.property(
        fc.constantFrom("VALID", "INVALID", "UNKNOWN", undefined),
        fc.constantFrom("ACTIVE", "PENDING", "OPTED_OUT"),
        fc.constantFrom("DRAFT", "PUBLISHED"),
        (cardStatus, nextTuteeStatus, nextNewsStatus) => {
          expect(
            classifyApproval("messaging.moderate", { hide: false })?.category,
          ).toBe("REVERSAL");
          expect(
            classifyApproval("messaging.moderate", { hide: true })?.category,
          ).toBe("ACCOUNT_ACCESS");
          expect(
            classifyApproval("messaging.restrict", { restricted: false })
              ?.category,
          ).toBe("REVERSAL");
          expect(
            classifyApproval("messaging.restrict", { restricted: true })
              ?.category,
          ).toBe("ACCOUNT_ACCESS");
          expect(
            classifyApproval("admin.decideAppeal", { action: "APPROVE" })
              ?.category,
          ).toBe("REVERSAL");
          expect(
            classifyApproval("student.decideAppeal", { overturn: true })
              ?.category,
          ).toBe("REVERSAL");
          expect(
            classifyApproval("admin.reviewCard", {}, {
              currentCardReviewStatus: cardStatus,
            })?.category,
          ).toBe("REVERSAL");
          expect(
            classifyApproval("admin.reviewCard", {}, {
              currentCardReviewStatus: "PENDING",
            })?.category,
          ).toBe("DAILY_OPERATION");
          expect(
            classifyApproval("interviewManagement.qualify", {
              qualified: false,
            })?.category,
          ).toBe("REVERSAL");
          expect(
            classifyApproval("interviewManagement.complete", {}, {
              interviewCompleted: true,
            })?.category,
          ).toBe("REVERSAL");
          expect(
            classifyApproval(
              "admin.setTuteeStatus",
              { status: nextTuteeStatus },
              { currentTuteeStatus: "INACTIVE" },
            )?.category,
          ).toBe("REVERSAL");
          expect(
            classifyApproval(
              "home.updateNews",
              { status: nextNewsStatus },
              { currentNewsStatus: "ARCHIVED" },
            )?.category,
          ).toBe("REVERSAL");
          expect(
            classifyApproval(
              "admin.updateAnnouncement",
              { active: true },
              { currentAnnouncementActive: false },
            )?.category,
          ).toBe("REVERSAL");
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("forbids Coordinator requesterRoles on notification locks, messaging, user roles, management codes, and interview acceptance", () => {
    const messagingOps = ALL_APPROVAL_OP_KEYS.filter((op) =>
      op.startsWith("messaging."),
    );
    expect(messagingOps.length).toBeGreaterThan(0);

    fc.assert(
      fc.property(
        fc.constantFrom(...messagingOps),
        fc.constantFrom("ADMIN", "COORDINATOR"),
        fc.constantFrom("HEAD", "ADMIN", "COORDINATOR"),
        safeJsonObjectArb,
        (msgOp, mgmtCodeKind, mgmtRole, extra) => {
          expect(
            classifyApproval("program.setNotificationLocks", extra)
              ?.requesterRoles,
          ).not.toContain("COORDINATOR");
          expect(
            classifyApproval(msgOp, { ...extra, hide: false, restricted: false })
              ?.requesterRoles,
          ).not.toContain("COORDINATOR");
          expect(
            classifyApproval(msgOp, { ...extra, hide: true, restricted: true })
              ?.requesterRoles,
          ).not.toContain("COORDINATOR");
          expect(
            classifyApproval("admin.setUserRole", extra)?.requesterRoles,
          ).not.toContain("COORDINATOR");
          expect(
            classifyApproval("admin.issueRegistrationCode", {
              ...extra,
              kind: mgmtCodeKind,
            })?.requesterRoles,
          ).not.toContain("COORDINATOR");
          expect(
            classifyApproval("admin.revokeRegistrationCode", extra, {
              currentRegistrationKind: mgmtCodeKind,
            })?.requesterRoles,
          ).not.toContain("COORDINATOR");
          expect(
            classifyApproval("tutor.decideInterview", {
              ...extra,
              accept: true,
            })?.requesterRoles,
          ).not.toContain("COORDINATOR");
          expect(
            classifyApproval("admin.setMemberships", {
              ...extra,
              membership: { rank: mgmtRole },
            })?.requesterRoles,
          ).not.toContain("COORDINATOR");
          expect(
            classifyApproval("admin.setMemberships", extra, {
              currentAccountRole: mgmtRole,
            })?.requesterRoles,
          ).not.toContain("COORDINATOR");
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("enforces canRequestProposal self-service fences for tutoring access, departure state, and memberships", () => {
    const strictAuth: ApprovalAuthority = {
      category: "ACCOUNT_ACCESS",
      directRoles: ["ADMIN", "HEAD"],
      requesterRoles: ["ADMIN", "HEAD"],
      reviewerRoles: ["ADMIN", "HEAD"],
    };

    fc.assert(
      fc.property(
        safeIdArb(1, 16),
        fc.boolean(),
        safeIdArb(1, 16),
        fc.constantFrom(...NON_MANAGEMENT_ROLES),
        fc.constantFrom(
          "GRADUATED",
          "TRANSFERRED",
          "RETURN",
          "REVOKE",
          "RESTORE",
        ),
        fc.constantFrom("NONE", "COORDINATOR", "ADMIN", "HEAD"),
        fc.boolean(),
        (
          actorId,
          sameActor,
          otherId,
          nonMgmtRole,
          departureAction,
          rank,
          selfService,
        ) => {
          const targetId = sameActor
            ? actorId
            : otherId === actorId
              ? `${otherId}_x`
              : otherId;
          const canTutorAuth = classifyApproval("admin.setUserCanTutor", {
            userId: targetId,
          });
          expect(canTutorAuth).not.toBeNull();
          if (canTutorAuth) {
            expect(
              canRequestProposal(
                canTutorAuth,
                "COORDINATOR",
                actorId,
                "admin.setUserCanTutor",
                { userId: targetId },
              ),
            ).toBe(actorId === targetId);
          }

          const departureAllowed = canRequestProposal(
            strictAuth,
            nonMgmtRole,
            actorId,
            "departure.setState",
            { userId: targetId, action: departureAction },
          );
          // #1068: Standalone VIEWER accounts are never school participants and cannot queue departure requests.
          const isSelfDeparture =
            nonMgmtRole !== "VIEWER" &&
            actorId === targetId &&
            (departureAction === "GRADUATED" ||
              departureAction === "TRANSFERRED" ||
              departureAction === "RETURN");
          expect(departureAllowed).toBe(isSelfDeparture);

          const membershipAllowed = canRequestProposal(
            strictAuth,
            nonMgmtRole,
            actorId,
            "admin.setMemberships",
            { userId: targetId, membership: { rank } },
            selfService,
          );
          expect(membershipAllowed).toBe(
            selfService && actorId === targetId && rank === "NONE",
          );
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("binds proposalConfirmation targets to exact operation inputs and rejects invalid shapes", () => {
    fc.assert(
      fc.property(
        safeIdArb(1, 16),
        safeIdArb(1, 16),
        fc.boolean(),
        (id, pairingId, approve) => {
          expect(
            proposalConfirmation("studentWorkflow.headEditSignup", { id }),
          ).toEqual({ action: "SIGNUP_EDIT", target: id });
          expect(
            proposalConfirmation("studentWorkflow.headUnassign", {
              id,
              pairingId,
            }),
          ).toEqual({
            action: "SIGNUP_UNASSIGN",
            target: `${id}:${pairingId}`,
          });
          expect(
            proposalConfirmation("studentWorkflow.headUnassign", { id }),
          ).toBeNull();
          expect(
            proposalConfirmation("studentWorkflow.resolveSignupAppeal", {
              id,
              approve,
            }),
          ).toEqual({
            action: "SIGNUP_APPEAL",
            target: `${id}:${String(approve)}`,
          });
          expect(
            proposalConfirmation("studentWorkflow.assign", { id }),
          ).toEqual({ action: "ASSIGN", target: id });
          expect(
            proposalConfirmation("studentWorkflow.resolveReview", {
              id,
              approve,
            }),
          ).toEqual({
            action: approve ? "APPROVE" : "DENY",
            target: id,
          });
          expect(proposalConfirmation("admin.updateTutor", { id })).toBeNull();
          expect(
            proposalConfirmation("studentWorkflow.assign", { id: 123 }),
          ).toBeNull();
          expect(
            proposalConfirmation("studentWorkflow.assign", null),
          ).toBeNull();
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("computes key-order-invariant SHA-256 fingerprints on modern authority envelopes", () => {
    fc.assert(
      fc.property(
        safeJsonObjectArb,
        fc.constantFrom("authorityContext", "reviewAuthority"),
        safeIdArb(1, 12),
        (body, markerKey, mutationTag) => {
          const envelope: Record<string, unknown> = {
            ...body,
            [markerKey]: { version: 2, nested: { b: 2, a: 1 } },
          };
          const reversed = reverseObjectKeys(envelope);
          const digest = fingerprint(envelope);
          expect(digest).toMatch(/^[0-9a-f]{64}$/);
          expect(fingerprint(reversed)).toBe(digest);

          const mutated: Record<string, unknown> = {
            ...envelope,
            __mutatedLeaf__: mutationTag,
          };
          expect(fingerprint(mutated)).not.toBe(digest);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("extracts queuedApprovalId safely on arbitrary unknown inputs", () => {
    fc.assert(
      fc.property(fc.anything(), (value) => {
        const result = queuedApprovalId(value);
        if (result !== undefined) {
          expect(typeof result).toBe("string");
          expect(result.length).toBeGreaterThan(0);
        }
      }),
      { numRuns: PROP_RUNS.standard },
    );

    fc.assert(
      fc.property(safeIdArb(1, 24), (approvalId) => {
        expect(queuedApprovalId({ data: { approvalId } })).toBe(approvalId);
        expect(queuedApprovalId({ data: { approvalId: "" } })).toBeUndefined();
        expect(queuedApprovalId({ data: null })).toBeUndefined();
        expect(queuedApprovalId(null)).toBeUndefined();
      }),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("classifies admin.updateTutor unconditionally as ACCOUNT_ACCESS without querying tutor status (#1195)", async () => {
    const statusArb = fc.constantFrom(
      "ACTIVE",
      "PENDING",
      "OPTED_OUT",
      "ARCHIVED",
      "GRADUATED",
      undefined,
    );
    fc.assert(
      fc.property(
        safeIdArb(1, 16),
        statusArb,
        statusArb,
        safeJsonObjectArb,
        (id, nextStatus, currentTutorStatus, extra) => {
          const input =
            nextStatus === undefined
              ? { ...extra, id }
              : { ...extra, id, status: nextStatus };
          expect(
            classifyApproval("admin.updateTutor", input, {
              currentTutorStatus,
            }),
          ).toEqual({
            category: "ACCOUNT_ACCESS",
            directRoles: ["ADMIN", "HEAD"],
            requesterRoles: ["COORDINATOR", "ADMIN", "HEAD"],
            reviewerRoles: ["ADMIN", "HEAD"],
          });
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    const tutorFindUnique = vi.fn(() => {
      throw new Error("proposalAuthority must not query tutor.findUnique for admin.updateTutor");
    });
    const mockDb = {
      tutor: { findUnique: tutorFindUnique },
      user: { findUnique: vi.fn().mockResolvedValue(null) },
    } as unknown as TransactionDb;

    await fc.assert(
      fc.asyncProperty(safeIdArb(1, 16), statusArb, async (id, status) => {
        const auth = await proposalAuthority(mockDb, "admin.updateTutor", {
          id,
          ...(status ? { status } : {}),
        });
        expect(auth).toEqual({
          category: "ACCOUNT_ACCESS",
          directRoles: ["ADMIN", "HEAD"],
          requesterRoles: ["COORDINATOR", "ADMIN", "HEAD"],
          reviewerRoles: ["ADMIN", "HEAD"],
        });
      }),
      { numRuns: PROP_RUNS.fast },
    );
    expect(tutorFindUnique).not.toHaveBeenCalled();
  });

  it("never executes locks or UsernameNamespaceGuard writes during pre-classification or on root clients for CATALOGUE_AUTHORITY_OPERATIONS (#1186)", async () => {
    const catalogueOpArb = fc.constantFrom(...CATALOGUE_AUTHORITY_OPERATIONS);
    await fc.assert(
      fc.asyncProperty(
        catalogueOpArb,
        safeIdArb(1, 16),
        fc.boolean(),
        async (op, id, isArchived) => {
          const executeRawCalls: string[] = [];
          const baseMock = {
            $executeRaw: vi.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
              executeRawCalls.push(
                strings.reduce((acc, s, i) => {
                  const v = values[i];
                  const rendered =
                    typeof v === "string" || typeof v === "number" || typeof v === "boolean"
                      ? String(v)
                      : "";
                  return acc + s + rendered;
                }, ""),
              );
              return 1;
            }),
            subject: {
              findUnique: vi.fn(async () => ({ active: !isArchived })),
              count: vi.fn(async () => (isArchived ? 1 : 0)),
              findMany: vi.fn(async () => [{ id, levelId: null }]),
            },
            subjectLevel: {
              findUnique: vi.fn(async () => ({ active: !isArchived })),
            },
          };
          const input =
            op === "admin.batchUpdateSubjects"
              ? { ids: [id], active: true }
              : op === "admin.saveCourseGroup"
                ? { id, offerings: [{ subjectId: id, levelId: null }] }
                : { id, active: true };

          // Explicit lock: false (pre-classification) never executes raw lock/guard SQL.
          const preAuth = await proposalAuthority(
            baseMock as unknown as TransactionDb,
            op,
            input,
            { lock: false },
          );
          expect(executeRawCalls).toHaveLength(0);
          expect(preAuth?.category).toBe(isArchived ? "REVERSAL" : "DAILY_OPERATION");

          // Root PrismaClient (has $transaction function, outside databaseScope) never executes autocommit locks/writes.
          const rootClientMock = { ...baseMock, $transaction: vi.fn() };
          const rootAuth = await proposalAuthority(
            rootClientMock as unknown as TransactionDb,
            op,
            input,
          );
          expect(executeRawCalls).toHaveLength(0);
          expect(rootAuth?.category).toBe(isArchived ? "REVERSAL" : "DAILY_OPERATION");

          // Prisma 7 interactive transaction client keeps `typeof tx.$transaction === "function"`
          // (nested savepoints) and tags `tx` with `Symbol.for("prisma.client.transaction.scope_context")`.
          // It MUST still be treated as an active transaction and acquire locks in canonical order.
          const prisma7ItxClient = {
            ...rootClientMock,
            [Symbol.for("prisma.client.transaction.scope_context")]: {
              kind: "nested",
              txId: "tx-1",
            },
          };
          const prisma7Auth = await proposalAuthority(
            prisma7ItxClient as unknown as TransactionDb,
            op,
            input,
          );
          expect(prisma7Auth?.category).toBe(isArchived ? "REVERSAL" : "DAILY_OPERATION");
          const p7NsIdx = executeRawCalls.findIndex((sql) =>
            sql.includes("UsernameNamespaceGuard"),
          );
          const p7CatIdx = executeRawCalls.findIndex((sql) =>
            sql.includes("course-catalogue"),
          );
          expect(p7NsIdx).toBeGreaterThanOrEqual(0);
          expect(p7CatIdx).toBeGreaterThan(p7NsIdx);
          executeRawCalls.length = 0;

          // Active `withIsolationScope` / `inTransaction` boundary MUST also acquire locks even on a client with `$transaction`.
          const scopedAuth = await withIsolationScope("ReadCommitted", () =>
            proposalAuthority(
              rootClientMock as unknown as TransactionDb,
              op,
              input,
            ),
          );
          expect(scopedAuth?.category).toBe(isArchived ? "REVERSAL" : "DAILY_OPERATION");
          const scopedNsIdx = executeRawCalls.findIndex((sql) =>
            sql.includes("UsernameNamespaceGuard"),
          );
          const scopedCatIdx = executeRawCalls.findIndex((sql) =>
            sql.includes("course-catalogue"),
          );
          expect(scopedNsIdx).toBeGreaterThanOrEqual(0);
          expect(scopedCatIdx).toBeGreaterThan(scopedNsIdx);
          executeRawCalls.length = 0;

          // Pre-Prisma-7 / proxy interactive transaction client (`"$transaction" in tx === true`, `tx.$transaction === undefined`).
          const prismaTxProxy = new Proxy(rootClientMock, {
            get(target, prop, receiver) {
              if (prop === "$transaction") return undefined;
              return Reflect.get(target, prop, receiver) as unknown;
            },
          });
          expect("$transaction" in prismaTxProxy).toBe(true);
          expect(Reflect.get(prismaTxProxy, "$transaction")).toBeUndefined();
          const proxyAuth = await proposalAuthority(
            prismaTxProxy as unknown as TransactionDb,
            op,
            input,
          );
          expect(proxyAuth?.category).toBe(isArchived ? "REVERSAL" : "DAILY_OPERATION");
          const proxyNsIdx = executeRawCalls.findIndex((sql) =>
            sql.includes("UsernameNamespaceGuard"),
          );
          const proxyCatIdx = executeRawCalls.findIndex((sql) =>
            sql.includes("course-catalogue"),
          );
          expect(proxyNsIdx).toBeGreaterThanOrEqual(0);
          expect(proxyCatIdx).toBeGreaterThan(proxyNsIdx);
          executeRawCalls.length = 0;

          // Inside a transaction with prelockedNamespace: true, acquires course-catalogue without touching UsernameNamespaceGuard.
          const prelockedAuth = await proposalAuthority(
            baseMock as unknown as TransactionDb,
            op,
            input,
            { prelockedNamespace: true },
          );
          expect(prelockedAuth?.category).toBe(isArchived ? "REVERSAL" : "DAILY_OPERATION");
          expect(
            executeRawCalls.some((sql) => sql.includes("UsernameNamespaceGuard")),
          ).toBe(false);
          expect(
            executeRawCalls.some((sql) => sql.includes("course-catalogue")),
          ).toBe(true);

          // Inside a transaction with default options, acquires username-namespace before course-catalogue.
          executeRawCalls.length = 0;
          await proposalAuthority(baseMock as unknown as TransactionDb, op, input);
          const nsIdx = executeRawCalls.findIndex((sql) =>
            sql.includes("UsernameNamespaceGuard"),
          );
          const catIdx = executeRawCalls.findIndex((sql) =>
            sql.includes("course-catalogue"),
          );
          expect(nsIdx).toBeGreaterThanOrEqual(0);
          expect(catIdx).toBeGreaterThan(nsIdx);
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("maps admin.decideCrewApplication to CrewApplication and captures PageLayout/catalogue targets with sensitive fingerprints (#1185, #1194)", async () => {
    await fc.assert(
      fc.asyncProperty(
        safeIdArb(1, 16),
        safePlainTextArb(1, 16),
        safePlainTextArb(1, 16),
        async (id, valueA, valueB) => {
          const distinctB = valueB === valueA ? `${valueB}_changed` : valueB;
          const makeMock = (
            crewName: string,
            layoutBlock: string,
            subjectName: string,
            pageSlug = "custom",
            aboutUseCustom = "true",
          ) => {
            const queriedTables: string[] = [];
            const mock = {
              $queryRaw: vi.fn(async (sql: { sql?: string; strings?: readonly string[]; values?: readonly unknown[] }) => {
                const text =
                  typeof sql.sql === "string"
                    ? sql.sql
                    : (sql.strings ?? []).join("");
                const match = /FROM "([^"]+)"/.exec(text);
                if (match?.[1]) queriedTables.push(match[1]);
                if (match?.[1] === "CrewApplication") {
                  return [{ record: { id, name: crewName, status: "PENDING" } }];
                }
                if (match?.[1] === "CustomPage") {
                  return [{ record: { id, slug: pageSlug, title: { en: "Title" } } }];
                }
                return [];
              }),
              customPage: {
                findUnique: vi.fn(async () => ({ slug: pageSlug })),
              },
              homeContent: {
                findMany: vi.fn(async () => [
                  { key: "about.useCustom", locale: "en", value: aboutUseCustom },
                ]),
              },
              pageLayout: {
                findMany: vi.fn(async (args: { where: { ownerKey: string } }) => [
                  { ownerKey: args.where.ownerKey, blocks: [{ type: "text", body: layoutBlock }] },
                ]),
              },
              subject: {
                findMany: vi.fn(async () => [{ id: "subj-1", name: subjectName }]),
              },
              subjectLevel: {
                findMany: vi.fn(async () => [{ id: "lvl-1", name: "Standard" }]),
              },
              courseGroup: {
                findMany: vi.fn(async () => [{ id: "grp-1", name: "Math" }]),
              },
              term: {
                findFirst: vi.fn(async () => ({ id: "term-1", schoolYear: "25-26", quarter: "Q1" })),
              },
            };
            return { mock: mock as unknown as TransactionDb, queriedTables };
          };

          // #1185: CrewApplication collected instead of TutorApplication; changes invalidate fingerprint.
          const crew1 = makeMock(valueA, valueA, valueA);
          const crew2 = makeMock(distinctB, valueA, valueA);
          const crewPayload = superjson.serialize({ applicationId: id, action: "ACCEPT" });
          const crewTargets1 = await proposalTargets(crew1.mock, "admin.decideCrewApplication", crewPayload);
          const crewTargets2 = await proposalTargets(crew2.mock, "admin.decideCrewApplication", crewPayload);
          expect(crew1.queriedTables).toContain("CrewApplication");
          expect(crew1.queriedTables).not.toContain("TutorApplication");
          expect(crewTargets1).toHaveProperty("CrewApplication");
          expect(crewTargets1).not.toHaveProperty("TutorApplication");
          expect(fingerprint(crewTargets1)).not.toBe(fingerprint(crewTargets2));

          // #1194 (home.deletePage): snapshots PageLayout with ownerKey "page:<id>" and omits about content for ordinary pages.
          const page1 = makeMock(valueA, valueA, valueA);
          const page2 = makeMock(valueA, distinctB, valueA);
          const pagePayload = superjson.serialize({ id });
          const pageTargets1 = await proposalTargets(page1.mock, "home.deletePage", pagePayload);
          const pageTargets2 = await proposalTargets(page2.mock, "home.deletePage", pagePayload);
          expect(pageTargets1.layout).toEqual([
            { ownerKey: `page:${id}`, blocks: [{ type: "text", body: valueA }] },
          ]);
          expect(pageTargets1).not.toHaveProperty("content");
          expect(fingerprint(pageTargets1)).not.toBe(fingerprint(pageTargets2));

          // #1194 (home.deletePage on /about): also snapshots HomeContent(about.useCustom).
          const about1 = makeMock(valueA, valueA, valueA, "about", "true");
          const about2 = makeMock(valueA, valueA, valueA, "about", "false");
          const aboutTargets1 = await proposalTargets(about1.mock, "home.deletePage", pagePayload);
          const aboutTargets2 = await proposalTargets(about2.mock, "home.deletePage", pagePayload);
          expect(aboutTargets1.content).toEqual([
            { key: "about.useCustom", locale: "en", value: "true" },
          ]);
          expect(fingerprint(aboutTargets1)).not.toBe(fingerprint(aboutTargets2));

          // #1194 (admin.importSubjects): snapshots catalogue, levels, groups.
          const imp1 = makeMock(valueA, valueA, valueA);
          const imp2 = makeMock(valueA, valueA, distinctB);
          const impPayload = superjson.serialize({ subjects: [{ name: "Calculus" }] });
          const impTargets1 = await proposalTargets(imp1.mock, "admin.importSubjects", impPayload);
          const impTargets2 = await proposalTargets(imp2.mock, "admin.importSubjects", impPayload);
          expect(impTargets1).toHaveProperty("catalogue");
          expect(impTargets1).toHaveProperty("levels");
          expect(impTargets1).toHaveProperty("groups");
          expect(fingerprint(impTargets1)).not.toBe(fingerprint(impTargets2));
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });
});

// ============================================================================
// 2. Approval review, collections, references, presentation & notification detail
// ============================================================================
describe("Cluster 2: Approval review, collection diffing, reference disambiguation, presentation & notification privacy (2c16627a0, 57b30ae04, f20ba9dd9, 0ab2bc355, 865a9096b, f6f4e3aa4)", () => {
  it("never exposes reviewTechnicalFields and never mutates input payloads or targets", () => {
    const techKeyArb = fc.constantFrom(...reviewTechnicalFields);

    fc.assert(
      fc.property(
        fc.constantFrom(
          "admin.updateTutor",
          "admin.updateRoom",
          "admin.deleteRoom",
          "admin.updateTutee",
        ),
        safeIdArb(1, 12),
        safePlainTextArb(1, 16),
        fc.array(techKeyArb, { minLength: 1, maxLength: 6 }),
        (operation, id, nextName, techKeys) => {
          const payload: Record<string, unknown> = {
            id,
            name: nextName,
            englishName: nextName,
          };
          const primaryRow: Record<string, unknown> = {
            id,
            name: "Original",
            englishName: "Original",
          };
          for (const key of techKeys) {
            payload[key] = `tech-${key}`;
            primaryRow[key] = `old-${key}`;
          }
          const table = APPROVAL_OPERATIONS[operation] ?? "Room";
          const targets: Record<string, unknown> = {
            [table]: [{ record: primaryRow }],
          };
          const payloadBefore = JSON.stringify(payload);
          const targetsBefore = JSON.stringify(targets);

          const model = approvalReview(operation, payload, targets);

          expect(JSON.stringify(payload)).toBe(payloadBefore);
          expect(JSON.stringify(targets)).toBe(targetsBefore);

          for (const field of [...model.changes, ...model.unchanged]) {
            expect(reviewTechnicalFields.has(field.key)).toBe(false);
          }
          for (const entry of model.context) {
            expect(reviewTechnicalFields.has(entry.key)).toBe(false);
          }
          for (const [removedKey] of model.removed) {
            expect(reviewTechnicalFields.has(removedKey)).toBe(false);
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("maps every APPROVAL_OPERATIONS key in approvalSummaryContexts and preserves noChange invariant", () => {
    for (const op of ALL_APPROVAL_OP_KEYS) {
      expect(Object.hasOwn(approvalSummaryContexts, op)).toBe(true);
    }

    fc.assert(
      fc.property(
        safeIdArb(1, 12),
        safePlainTextArb(1, 16),
        safePlainTextArb(1, 16),
        fc.boolean(),
        (id, beforeName, requestedName, keepSame) => {
          const targetName = keepSame ? beforeName : requestedName;
          const payload = { id, name: targetName };
          const targets = { Room: [{ record: { id, name: beforeName } }] };
          const presentation = approvalPresentation(
            "admin.updateRoom",
            payload,
            targets,
          );
          expect(presentation.summary.known).toBe(true);
          expect(presentation.summary.noChange).toBe(
            presentation.summary.changes.length === 0 &&
              presentation.summary.unchangedCount > 0,
          );
          if (presentation.summary.noChange) {
            expect(presentation.summary.changes).toHaveLength(0);
            expect(presentation.summary.unchangedCount).toBeGreaterThan(0);
          }

          const directSummary = approvalSummary({
            operation: "admin.updateRoom",
            payload,
            facts: presentation.facts,
            changes: presentation.changes,
            unchanged: presentation.unchanged,
            referenceFor: presentation.referenceFor,
          });
          expect(directSummary.noChange).toBe(
            directSummary.changes.length === 0 &&
              directSummary.unchangedCount > 0,
          );
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("enforces reviewCollection accounting, duplicate/missing ID rejection, undoData invisibility, and Date/naive-ISO equality", () => {
    const rowArb = fc.record({
      id: safeIdArb(1, 10),
      status: fc.constantFrom("PRESENT", "EXCUSED", "ABSENT"),
      note: safePlainTextArb(0, 10),
    });

    fc.assert(
      fc.property(
        fc.uniqueArray(rowArb, { selector: (r) => r.id, maxLength: 8 }),
        fc.uniqueArray(rowArb, { selector: (r) => r.id, maxLength: 8 }),
        (before, requested) => {
          const result = reviewCollection(before, requested, "id");
          expect(result).not.toBeNull();
          if (!result) return;

          const sum =
            result.counts.added +
            result.counts.removed +
            result.counts.changed +
            result.counts.unchanged;
          expect(sum).toBe(result.rows.length);
          expect(result.counts.added).toBe(
            result.rows.filter((r) => r.state === "added").length,
          );
          expect(result.counts.removed).toBe(
            result.rows.filter((r) => r.state === "removed").length,
          );
          expect(result.counts.changed).toBe(
            result.rows.filter((r) => r.state === "changed").length,
          );
          expect(result.counts.unchanged).toBe(
            result.rows.filter((r) => r.state === "unchanged").length,
          );
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    fc.assert(
      fc.property(
        safeIdArb(1, 10),
        boundedDateArb,
        safePlainTextArb(1, 12),
        (id, instant, secretUndo) => {
          // Duplicate IDs return null
          expect(
            reviewCollection([{ id }, { id }], [{ id }], "id"),
          ).toBeNull();
          expect(
            reviewCollection([{ id }], [{ id }, { id }], "id"),
          ).toBeNull();
          // Missing / empty IDs return null
          expect(reviewCollection([{ id: "" }], [{ id }], "id")).toBeNull();
          expect(reviewCollection([{}], [{ id }], "id")).toBeNull();

          // undoData ignored & Date vs naive PG ISO equal on dateFields
          const naivePgIso = instant.toISOString().slice(0, -1);
          const beforeRow = {
            id,
            observedAt: naivePgIso,
            undoData: { old: secretUndo },
          };
          const requestedRow = {
            id,
            observedAt: instant,
            undoData: { replaced: true },
          };
          const diff = reviewCollection(
            [beforeRow],
            [requestedRow],
            "id",
            ["observedAt"],
          );
          expect(diff?.counts.unchanged).toBe(1);
          expect(diff?.counts.changed).toBe(0);
          expect(
            reviewCollectionFieldEqual(
              naivePgIso,
              instant,
              "observedAt",
              ["observedAt"],
            ),
          ).toBe(true);
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("rejects forged ReviewReferences, isolates cross-entity same-IDs, flags conflicting names as ambiguous, and terminates on cyclic FKs", () => {
    fc.assert(
      fc.property(
        safeIdArb(1, 12),
        safePlainTextArb(1, 14).filter((s) => s.trim().length > 0),
        safePlainTextArb(1, 14).filter((s) => s.trim().length > 0),
        (sharedId, nameA, nameB) => {
          const forged = {
            kind: "reviewReference" as const,
            entity: "Tutor",
            id: sharedId,
            name: nameA,
            state: "recorded" as const,
            facts: [],
          };
          expect(isReviewReference(forged)).toBe(false);

          // Cross-entity same-ID isolation
          const refFor = approvalReferences(
            "admin.assignTuteeToTutor",
            { tuteeId: sharedId, tutorId: sharedId },
            {
              Tutor: [{ id: sharedId, englishName: nameA }],
              Tutee: [{ id: sharedId, englishName: nameB }],
            },
          );
          const tutorRef = refFor("tutorId", sharedId);
          const tuteeRef = refFor("tuteeId", sharedId);
          expect(isReviewReference(tutorRef)).toBe(true);
          expect(isReviewReference(tuteeRef)).toBe(true);
          expect(tutorRef?.entity).toBe("Tutor");
          expect(tutorRef?.name).toBe(nameA);
          expect(tuteeRef?.entity).toBe("Tutee");
          expect(tuteeRef?.name).toBe(nameB);

          // Conflicting names for the same entity+ID mark ambiguous without arbitrary pick
          if (nameA !== nameB) {
            const conflictingRef = approvalReferences(
              "admin.updateTutor",
              { id: sharedId },
              {
                Tutor: [{ id: sharedId, englishName: nameA }],
                reviewReferences: {
                  version: 1,
                  entities: {
                    Tutor: [{ id: sharedId, englishName: nameB }],
                  },
                },
              },
            )("id", sharedId);
            expect(isReviewReference(conflictingRef)).toBe(true);
            expect(conflictingRef?.state).toBe("ambiguous");
            expect(conflictingRef?.name).toBeUndefined();
          }

          // Cyclic / self-referential FK graphs terminate cleanly
          const cyclicRefFor = approvalReferences(
            "admin.updatePairing",
            { id: sharedId },
            {
              PairingGroup: [
                {
                  id: sharedId,
                  tutorId: sharedId,
                  termId: sharedId,
                  primaryPairingId: sharedId,
                },
              ],
              Pairing: [
                {
                  id: sharedId,
                  tutorId: sharedId,
                  subject: "Math",
                  roomId: sharedId,
                  termId: sharedId,
                },
              ],
              "Pairing.PairingTutee": [
                { pairingId: sharedId, tuteeId: sharedId },
              ],
              Tutee: [{ id: sharedId, englishName: nameB }],
              DirectMessage: [
                {
                  id: sharedId,
                  senderId: sharedId,
                  recipientId: sharedId,
                },
              ],
              User: [{ id: sharedId, name: nameA }],
            },
          );
          const resolvedPairing = cyclicRefFor("id", sharedId);
          const resolvedMessage = cyclicRefFor("id", sharedId, "DirectMessage");
          expect(isReviewReference(resolvedPairing)).toBe(true);
          expect(isReviewReference(resolvedMessage)).toBe(true);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("never leaks sensitive reason/note/body/password/email payloads in approvalNotificationDetail", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(
          "admin.updateTutor",
          "admin.updateTutee",
          "admin.updateAnnouncement",
          "admin.reviewCard",
          "recovery.voidAdmission",
        ),
        fc.constantFrom("pending", "approved", "rejected", "withdrawn"),
        hexStringArb(12),
        (operation, outcome, token) => {
          const secrets = {
            reason: `SECRET_REASON_${token}`,
            note: `SECRET_NOTE_${token}`,
            body: `SECRET_BODY_${token}`,
            password: `SECRET_PASS_${token}`,
            email: `secret_${token}@private.invalid`,
          };
          const payload = {
            id: `rec_${token}`,
            actionId: `act_${token}`,
            ...secrets,
          };
          const targets =
            operation === "recovery.voidAdmission"
              ? {
                  applicantName: "Pat Applicant",
                  reason: secrets.reason,
                  actionId: `act_${token}`,
                }
              : {
                  Tutor: [{ id: `rec_${token}`, englishName: "Alex Tutor" }],
                  Tutee: [{ id: `rec_${token}`, englishName: "Sam Tutee" }],
                };

          const detail = approvalNotificationDetail(
            operation,
            payload,
            targets,
            outcome,
          );
          expect(detail.en.length).toBeGreaterThan(0);
          expect(detail.zh.length).toBeGreaterThan(0);
          for (const secret of Object.values(secrets)) {
            expect(detail.en).not.toContain(secret);
            expect(detail.zh).not.toContain(secret);
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("sorts requesterLabels, never leaks raw requesterId, and disambiguates duplicate names", () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(
          fc.record({
            requesterId: hexStringArb(16).map((h) => `usr_${h}`),
            displayName: fc.option(
              fc.constantFrom("Alex Chen", "Jordan Lee", "Taylor Kim"),
              { nil: null },
            ),
            username: fc.option(safeIdArb(3, 10), { nil: null }),
            email: fc.option(
              safeIdArb(3, 8).map((u) => `${u}@school.edu`),
              { nil: null },
            ),
            rawIdAsName: fc.boolean(),
          }),
          { selector: (r) => r.requesterId, minLength: 1, maxLength: 8 },
        ),
        (entries) => {
          const requests = entries.map((e) => ({
            requesterId: e.requesterId,
            requesterName: e.rawIdAsName
              ? e.requesterId
              : (e.displayName ?? "Historical Staff"),
          }));
          const users = entries
            .filter((e) => !e.rawIdAsName)
            .map((e) => ({
              id: e.requesterId,
              name: e.displayName,
              username: e.username,
              email: e.email,
            }));

          const labels = requesterLabels(requests, users);
          expect(labels).toHaveLength(requests.length);

          // Sorted by localeCompare
          for (let i = 1; i < labels.length; i++) {
            const prev = labels[i - 1];
            const curr = labels[i];
            expect(prev).toBeDefined();
            expect(curr).toBeDefined();
            if (prev && curr) {
              expect(prev.label.localeCompare(curr.label)).toBeLessThanOrEqual(
                0,
              );
            }
          }

          // Raw requesterId never leaks as the label
          for (const item of labels) {
            expect(item.label).not.toBe(item.id);
            expect(item.label).not.toContain(item.id);
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    // Explicit duplicate-name disambiguation property
    fc.assert(
      fc.property(
        safePlainTextArb(2, 12).filter((s) => s.trim().length > 0),
        safeIdArb(3, 8),
        safeIdArb(3, 8),
        (sharedName, u1, u2) => {
          fc.pre(u1 !== u2);
          const labels = requesterLabels(
            [
              { requesterId: "id-1", requesterName: sharedName },
              { requesterId: "id-2", requesterName: sharedName },
            ],
            [
              {
                id: "id-1",
                name: sharedName,
                username: u1,
                email: `${u1}@example.com`,
              },
              {
                id: "id-2",
                name: sharedName,
                username: u2,
                email: null,
              },
            ],
          );
          expect(labels).toHaveLength(2);
          const byId = new Map(labels.map((row) => [row.id, row.label]));
          expect(byId.get("id-1")).toBe(`${sharedName.trim()} (${u1}@example.com)`);
          expect(byId.get("id-2")).toBe(`${sharedName.trim()} (${u2})`);
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("interprets naive PG ISO timestamps as UTC in reviewInstant/reviewInstantValue and preserves date-only strings verbatim", () => {
    fc.assert(
      fc.property(boundedDateArb, isoDateKeyArb, (instant, dateOnly) => {
        const iso = instant.toISOString();
        const naivePg = iso.slice(0, -1); // strips trailing Z
        expect(reviewInstant(naivePg).getTime()).toBe(instant.getTime());
        expect(reviewInstant(instant).getTime()).toBe(instant.getTime());
        expect(reviewInstantValue(naivePg)).toBe(iso);
        expect(reviewInstantValue(instant)).toBe(iso);
        expect(reviewInstantValue(dateOnly)).toBe(dateOnly);
      }),
      { numRuns: PROP_RUNS.standard },
    );
  });
});

// ============================================================================
// 3. Interviews, chair eligibility, ordering & panel/decision validation
// ============================================================================
describe("Cluster 3: Interviews, chair eligibility, ordering & panel/decision validation (453b435d1, 14b2f80e6, ddb827b7b, 17abd7f99, 7bb2f30e1)", () => {
  it("restricts isInterviewChairRole strictly to ADMIN and HEAD", () => {
    expect(isInterviewChairRole("ADMIN")).toBe(true);
    expect(isInterviewChairRole("HEAD")).toBe(true);
    expect(isInterviewChairRole("COORDINATOR")).toBe(false);
    expect(isInterviewChairRole(null)).toBe(false);
    expect(isInterviewChairRole(undefined)).toBe(false);

    fc.assert(
      fc.property(
        fc.oneof(fc.constantFrom(...ALL_ROLES), fc.string({ maxLength: 24 })),
        (role) => {
          expect(isInterviewChairRole(role)).toBe(
            role === "ADMIN" || role === "HEAD",
          );
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("orders interviews with non-mutation, permutation, idempotence, exact 3-group partition, and tie-breaking", () => {
    const interviewRowArb = fc.record({
      id: safeIdArb(1, 12),
      status: fc.constantFrom(
        "PENDING",
        "INTERVIEW",
        "ACCEPTED",
        "REJECTED",
        "RECALLED",
      ),
      isInvalid: fc.boolean(),
      interviewAt: fc.option(boundedDateArb, { nil: null }),
      decidedAt: fc.option(boundedDateArb, { nil: null }),
      updatedAt: boundedDateArb,
    });

    fc.assert(
      fc.property(
        fc.uniqueArray(interviewRowArb, { selector: (r) => r.id, maxLength: 14 }),
        fc.array(fc.integer({ min: 0, max: 1000 }), {
          minLength: 14,
          maxLength: 14,
        }),
        (rows, permKeys) => {
          const snapshot = rows.map((r) => ({ ...r }));
          const ordered = orderInterviews(rows);

          // Non-mutation
          expect(rows).toEqual(snapshot);
          // Permutation
          expect(ordered).toHaveLength(rows.length);
          expect(ordered.map((r) => r.id).sort()).toEqual(
            rows.map((r) => r.id).sort(),
          );
          // Idempotence & permutation invariance
          expect(orderInterviews(ordered)).toEqual(ordered);
          expect(orderInterviews(permuteWithKeys(rows, permKeys))).toEqual(
            ordered,
          );

          const groupOf = (r: (typeof ordered)[number]) =>
            isOpenInterview(r) ? (r.isInvalid ? 1 : 0) : 2;

          for (const r of ordered) {
            expect(isOpenInterview(r)).toBe(
              r.status === "PENDING" || r.status === "INTERVIEW",
            );
          }

          for (let i = 1; i < ordered.length; i++) {
            const a = ordered[i - 1];
            const b = ordered[i];
            if (!a || !b) continue;
            const ga = groupOf(a);
            const gb = groupOf(b);
            expect(ga).toBeLessThanOrEqual(gb);
            if (ga === gb) {
              if (isOpenInterview(a)) {
                const ta = a.interviewAt?.getTime() ?? Infinity;
                const tb = b.interviewAt?.getTime() ?? Infinity;
                expect(ta).toBeLessThanOrEqual(tb);
                if (ta === tb) {
                  expect(a.id < b.id).toBe(true);
                }
              } else {
                const da = (a.decidedAt ?? a.updatedAt).getTime();
                const db = (b.decidedAt ?? b.updatedAt).getTime();
                expect(da).toBeGreaterThanOrEqual(db);
                if (da === db) {
                  expect(a.id < b.id).toBe(true);
                }
              }
            }
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("enforces validatePanel requirements via mock TransactionDb", async () => {
    interface MockTutorRow {
      id: string;
      status: string;
      user: {
        role: string;
        suspendedAt: Date | null;
        tutorAccessRevoked: boolean;
        mergedIntoId: string | null;
      } | null;
    }

    const buildPanelTx = (config: {
      tutors: MockTutorRow[];
      subjectIds: string[];
      qualifiedCount: number;
    }): TransactionDb => {
      const mock = {
        $executeRaw: async () => 0,
        tutor: {
          findMany: async (args: {
            where: { id: { in: string[] }; status: string };
          }) =>
            config.tutors.filter(
              (t) =>
                args.where.id.in.includes(t.id) &&
                t.status === args.where.status,
            ),
        },
        applicationSubjectIntent: {
          findMany: async () =>
            config.subjectIds.map((subjectId) => ({ subjectId })),
        },
        qualificationGrant: {
          count: async () => config.qualifiedCount,
        },
      };
      return mock as unknown as TransactionDb;
    };

    await fc.assert(
      fc.asyncProperty(
        fc.uniqueArray(safeIdArb(2, 10), { minLength: 1, maxLength: 6 }),
        fc.constantFrom(...ALL_ROLES),
        fc.constantFrom(
          "OK",
          "INACTIVE_TUTOR",
          "NO_USER",
          "SUSPENDED",
          "REVOKED",
          "MERGED",
        ),
        fc.integer({ min: 0, max: 3 }),
        fc.boolean(),
        async (
          tutorIds,
          chairRole,
          memberDefect,
          qualifiedCount,
          chairOutsidePanel,
        ) => {
          const chairId = chairOutsidePanel
            ? "outside-chair"
            : (tutorIds[0] ?? "chair");
          const tutors: MockTutorRow[] = tutorIds.map((id, idx) => {
            const isDefective = idx === tutorIds.length - 1 && memberDefect !== "OK";
            return {
              id,
              status:
                isDefective && memberDefect === "INACTIVE_TUTOR"
                  ? "OPTED_OUT"
                  : "ACTIVE",
              user:
                isDefective && memberDefect === "NO_USER"
                  ? null
                  : {
                      role: idx === 0 ? chairRole : "TUTOR",
                      suspendedAt:
                        isDefective && memberDefect === "SUSPENDED"
                          ? new Date("2025-01-01T00:00:00Z")
                          : null,
                      tutorAccessRevoked:
                        isDefective && memberDefect === "REVOKED",
                      mergedIntoId:
                        isDefective && memberDefect === "MERGED"
                          ? "other-user"
                          : null,
                    },
            };
          });
          const tx = buildPanelTx({
            tutors,
            subjectIds: ["subj-1"],
            qualifiedCount,
          });

          const shouldPass =
            tutorIds.length >= 3 &&
            memberDefect === "OK" &&
            !chairOutsidePanel &&
            isInterviewChairRole(chairRole) &&
            qualifiedCount > 0;

          if (shouldPass) {
            await expect(
              validatePanel(tx, "app-1", tutorIds, chairId),
            ).resolves.toBeUndefined();
          } else {
            await expectAsyncTrpcErrorCode(
              () => validatePanel(tx, "app-1", tutorIds, chairId),
              "BAD_REQUEST",
            );
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("enforces validateInterviewDecision invalidity, full vote count, majority agreement, and chair-only tie-break", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 3, max: 6 }),
        fc.boolean(),
        fc.integer({ min: 0, max: 6 }),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        async (
          panelSize,
          isInvalidated,
          rawYesCount,
          missingVote,
          proposedAccept,
          actorIsChair,
        ) => {
          const panelIds = Array.from(
            { length: panelSize },
            (_, idx) => `tutor-${String(idx)}`,
          );
          const chairId = panelIds[0] ?? "tutor-0";
          const nonChairId = panelIds[1] ?? "tutor-1";
          const yesCount = Math.min(rawYesCount, panelSize);
          const voteCount = missingVote ? panelSize - 1 : panelSize;
          const votes = panelIds.slice(0, voteCount).map((tutorId, idx) => ({
            applicationId: "app-1",
            tutorId,
            accept: idx < yesCount,
          }));

          const mockTx = {
            $executeRaw: async () => 0,
            tutorApplication: {
              findUniqueOrThrow: async () => ({
                invalidatedAt: isInvalidated
                  ? new Date("2025-05-01T00:00:00Z")
                  : null,
              }),
            },
            interviewAssignment: {
              findMany: async () =>
                panelIds.map((tutorId) => ({
                  applicationId: "app-1",
                  tutorId,
                  isHead: tutorId === chairId,
                })),
            },
            tutor: {
              findMany: async () =>
                panelIds.map((id) => ({
                  id,
                  status: "ACTIVE",
                  user: {
                    role: id === chairId ? "ADMIN" : "TUTOR",
                    suspendedAt: null,
                    tutorAccessRevoked: false,
                    mergedIntoId: null,
                  },
                })),
            },
            applicationSubjectIntent: {
              findMany: async () => [{ subjectId: "subj-1" }],
            },
            qualificationGrant: {
              count: async () => 1,
            },
            interviewVote: {
              findMany: async () => votes,
            },
          } as unknown as TransactionDb;

          const actorTutorId = actorIsChair ? chairId : nonChairId;

          if (isInvalidated || missingVote) {
            await expectAsyncTrpcErrorCode(
              () =>
                validateInterviewDecision(
                  mockTx,
                  "app-1",
                  proposedAccept,
                  actorTutorId,
                ),
              "PRECONDITION_FAILED",
            );
            return;
          }

          const isTie = yesCount * 2 === panelSize;
          if (isTie) {
            if (actorIsChair) {
              await expect(
                validateInterviewDecision(
                  mockTx,
                  "app-1",
                  proposedAccept,
                  actorTutorId,
                ),
              ).resolves.toBeUndefined();
            } else {
              await expectAsyncTrpcErrorCode(
                () =>
                  validateInterviewDecision(
                    mockTx,
                    "app-1",
                    proposedAccept,
                    actorTutorId,
                  ),
                "FORBIDDEN",
              );
            }
            return;
          }

          const majorityAccept = yesCount * 2 > panelSize;
          if (proposedAccept === majorityAccept) {
            await expect(
              validateInterviewDecision(
                mockTx,
                "app-1",
                proposedAccept,
                actorTutorId,
              ),
            ).resolves.toBeUndefined();
          } else {
            await expectAsyncTrpcErrorCode(
              () =>
                validateInterviewDecision(
                  mockTx,
                  "app-1",
                  proposedAccept,
                  actorTutorId,
                ),
              "BAD_REQUEST",
            );
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });
});

// ============================================================================
// 4. Qualifications, course catalogue ordering, inheritance & assignment overrides
// ============================================================================
describe("Cluster 4: Qualifications, course catalogue ordering, inheritance & assignment overrides (8561a93ce, 84187e537, cfebb89eb, 9205c8fe2, 2dca03a12)", () => {
  it("enforces isAssignableTutor across all account restriction states and order-preserving disjoint partition in groupAssignmentTutors (#1135)", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("ACTIVE", "PENDING", "OPTED_OUT", "GRADUATED", "ARCHIVED"),
        fc.option(
          fc.record({
            role: fc.constantFrom("HEAD", "ADMIN", "COORDINATOR", "TUTOR", "STUDENT", "CREW", "VIEWER"),
            tutorAccessRevoked: fc.boolean(),
            suspendedAt: fc.option(
              fc.constantFrom(new Date("2026-09-01T00:00:00Z"), "2026-09-01T00:00:00Z"),
              { nil: null },
            ),
            mergedIntoId: fc.option(safeIdArb(1, 10), { nil: null }),
            recoveryVoidedAt: fc.option(
              fc.constantFrom(new Date("2026-09-02T00:00:00Z"), "2026-09-02T00:00:00Z"),
              { nil: null },
            ),
            schoolDeparture: fc.option(
              fc.record({
                reason: fc.option(fc.constantFrom("GRADUATED", "TRANSFERRED"), { nil: null }),
              }),
              { nil: null },
            ),
          }),
          { nil: null },
        ),
        (status, user) => {
          const tutor = { status, user };
          const expected =
            status === "ACTIVE" &&
            (user === null ||
              (!user.tutorAccessRevoked &&
                user.role !== "VIEWER" &&
                !user.suspendedAt &&
                !user.mergedIntoId &&
                !user.recoveryVoidedAt &&
                !user.schoolDeparture?.reason));
          expect(isAssignableTutor(tutor)).toBe(expected);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    // #1112: tutor.decideInterview admits non-Admin/Head chairs in requesterRoles
    // ONLY when accept === false explicitly; acceptance & omitted/non-boolean fail closed.
    fc.assert(
      fc.property(
        fc.oneof(
          fc.constant(true),
          fc.constant(false),
          fc.constant(undefined),
          fc.constant(null),
          fc.constant("false"),
        ),
        fc.constantFrom("HEAD", "ADMIN", "COORDINATOR", "TUTOR", "STUDENT", "CREW", "VIEWER"),
        (accept, role) => {
          const authority = classifyApproval(
            "tutor.decideInterview",
            accept === undefined ? {} : { accept },
          );
          expect(authority?.directRoles).toEqual(["ADMIN", "HEAD"]);
          expect(authority?.reviewerRoles).toEqual(["ADMIN", "HEAD"]);
          if (accept === false) {
            expect(authority?.requesterRoles).toEqual([
              "TUTOR",
              "COORDINATOR",
              "ADMIN",
              "HEAD",
            ]);
          } else {
            expect(authority?.requesterRoles).toEqual(["ADMIN", "HEAD"]);
          }
          expect(isInterviewRejectionProposalChairRole(role)).toBe(
            isInterviewChairRole(role) || role === "COORDINATOR" || role === "TUTOR",
          );
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );

    fc.assert(
      fc.property(
        fc.uniqueArray(
          fc.record({ id: safeIdArb(1, 10), englishName: safePlainTextArb(1, 12) }),
          { selector: (t) => t.id, maxLength: 10 },
        ),
        fc.uniqueArray(safeIdArb(1, 8), { minLength: 1, maxLength: 4 }),
        fc.array(
          fc.record({
            tutorId: safeIdArb(1, 10),
            subjectId: safeIdArb(1, 8),
          }),
          { maxLength: 12 },
        ),
        (tutors, subjectIds, rawGrants) => {
          const grants = [
            ...rawGrants,
            ...(tutors[0] && subjectIds[0]
              ? [{ tutorId: tutors[0].id, subjectId: subjectIds[0] }]
              : []),
          ];
          const { qualified, unqualified } = groupAssignmentTutors(
            tutors,
            subjectIds,
            grants,
          );

          expect(qualified.length + unqualified.length).toBe(tutors.length);
          const qIds = new Set(qualified.map((t) => t.id));
          const uIds = new Set(unqualified.map((t) => t.id));
          for (const id of qIds) {
            expect(uIds.has(id)).toBe(false);
          }

          // Order preservation
          const orderIndex = new Map(tutors.map((t, idx) => [t.id, idx]));
          for (const bucket of [qualified, unqualified]) {
            for (let i = 1; i < bucket.length; i++) {
              const prev = bucket[i - 1];
              const curr = bucket[i];
              if (prev && curr) {
                expect(orderIndex.get(prev.id) ?? 0).toBeLessThan(
                  orderIndex.get(curr.id) ?? 0,
                );
              }
            }
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("keeps assignmentIdentity and overrideTarget invariant to key order and ticket stripping", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...assignmentOperations),
        safeJsonObjectArb,
        safeIdArb(4, 16),
        safeIdArb(4, 16),
        (operation, baseInput, ticketA, ticketB) => {
          const clean: Record<string, unknown> = { ...baseInput };
          delete clean.ticket;
          delete clean.overrideTicket;

          const withTickets: Record<string, unknown> = {
            ...clean,
            ticket: ticketA,
            overrideTicket: ticketB,
          };
          const reversed = reverseObjectKeys(clean);

          expect(assignmentIdentity(withTickets)).toBe(
            assignmentIdentity(clean),
          );
          expect(assignmentIdentity(reversed)).toBe(assignmentIdentity(clean));

          const targetClean = overrideTarget(operation, clean);
          expect(targetClean).toMatch(/^[0-9a-f]{64}$/);
          expect(overrideTarget(operation, withTickets)).toBe(targetClean);
          expect(overrideTarget(operation, reversed)).toBe(targetClean);

          const otherOp =
            operation === "admin.createPairing"
              ? "admin.updatePairing"
              : "admin.createPairing";
          expect(overrideTarget(otherOp, clean)).not.toBe(targetClean);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("sorts course choices idempotently with permutation invariance and non-decreasing tier rank", () => {
    const levelArb = fc.record({
      id: safeIdArb(1, 8),
      rank: fc.integer({ min: 0, max: 5 }),
      prefix: fc.constantFrom("", "Honors", "AP", "IB"),
    });

    fc.assert(
      fc.property(
        fc.uniqueArray(levelArb, {
          selector: (l) => l.id,
          minLength: 1,
          maxLength: 5,
        }),
        fc.uniqueArray(
          fc.record({
            id: safeIdArb(1, 10),
            baseName: safePlainTextArb(1, 12),
            levelIndex: fc.integer({ min: -1, max: 4 }),
          }),
          { selector: (s) => s.id, maxLength: 12 },
        ),
        fc.array(fc.integer({ min: 0, max: 1000 }), {
          minLength: 12,
          maxLength: 12,
        }),
        (levels, rawSubjects, permKeys) => {
          const subjects = rawSubjects.map((s) => {
            const level =
              s.levelIndex >= 0 ? (levels[s.levelIndex % levels.length] ?? null) : null;
            return {
              id: s.id,
              name: level ? `${level.prefix} ${s.baseName}`.trim() : s.baseName,
              baseName: s.baseName,
              level,
            };
          });
          const before = subjects.map((s) => s.id);
          const sorted = sortCourseChoices(subjects, levels);

          expect(subjects.map((s) => s.id)).toEqual(before);
          expect(sorted.map((s) => s.id).sort()).toEqual([...before].sort());
          expect(sortCourseChoices(sorted, levels)).toEqual(sorted);
          expect(
            sortCourseChoices(permuteWithKeys(subjects, permKeys), levels),
          ).toEqual(sorted);

          const orderedLevels = [...levels].sort(
            (a, b) => a.rank - b.rank || a.id.localeCompare(b.id),
          );
          const regular =
            orderedLevels.find((l) => !l.prefix.trim()) ?? orderedLevels[0];
          const tierRank = (s: (typeof sorted)[number]) =>
            (s.level ?? regular)?.rank ?? 0;

          for (let i = 1; i < sorted.length; i++) {
            const prev = sorted[i - 1];
            const curr = sorted[i];
            if (prev && curr) {
              expect(tierRank(prev)).toBeLessThanOrEqual(tierRank(curr));
            }
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("computes inheritedSubjectIds including self and only same-group active lower-or-equal rank offerings", () => {
    const offeringArb = fc.record({
      id: safeIdArb(1, 10),
      groupId: fc.option(fc.constantFrom("grp-math", "grp-sci", "grp-eng"), {
        nil: null,
      }),
      active: fc.boolean(),
      level: fc.option(
        fc.record({
          id: safeIdArb(1, 8),
          rank: fc.integer({ min: 0, max: 5 }),
          name: fc.constantFrom("Regular", "Honors", "AP"),
          active: fc.boolean(),
        }),
        { nil: null },
      ),
    });

    fc.assert(
      fc.property(
        fc.uniqueArray(offeringArb, {
          selector: (o) => o.id,
          minLength: 1,
          maxLength: 12,
        }),
        (offerings) => {
          const source = offerings[0];
          if (!source) return;
          const inherited = inheritedSubjectIds(source, offerings);
          expect(inherited).toContain(source.id);

          if (!source.groupId || !source.level) {
            expect(inherited).toEqual([source.id]);
            return;
          }

          const byId = new Map(offerings.map((o) => [o.id, o]));
          for (const id of inherited) {
            if (id === source.id) continue;
            const candidate = byId.get(id);
            expect(candidate).toBeDefined();
            if (!candidate) continue;
            expect(candidate.groupId).toBe(source.groupId);
            expect(candidate.active).toBe(true);
            expect(candidate.level?.active).toBe(true);
            const lvl = candidate.level;
            if (lvl) {
              expect(
                lvl.rank < source.level.rank ||
                  (lvl.rank === source.level.rank && lvl.id <= source.level.id),
              ).toBe(true);
            }
          }

          // Completeness: every eligible same-group offering must be included
          const inheritedSet = new Set(inherited);
          for (const candidate of offerings) {
            if (
              candidate.id !== source.id &&
              candidate.groupId === source.groupId &&
              candidate.active &&
              candidate.level?.active === true &&
              (candidate.level.rank < source.level.rank ||
                (candidate.level.rank === source.level.rank &&
                  candidate.level.id <= source.level.id))
            ) {
              expect(inheritedSet.has(candidate.id)).toBe(true);
            }
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("keeps same-name tutors distinct when grouping qualifications by ID and partitions ALL into QUALIFIED and NONE", () => {
    const groupByTutorId = (
      tutors: { id: string; englishName: string; status: string }[],
      subjects: { id: string; name: string }[],
      qualifications: { tutorId: string; subjectId: string }[],
    ) => {
      const subjectNames = new Map(subjects.map((s) => [s.id, s.name]));
      const byTutor = new Map<string, { subjectId: string; name: string }[]>();
      for (const q of qualifications) {
        const rows = byTutor.get(q.tutorId) ?? [];
        rows.push({
          subjectId: q.subjectId,
          name: subjectNames.get(q.subjectId) ?? q.subjectId,
        });
        byTutor.set(q.tutorId, rows);
      }
      return tutors
        .filter((t) => t.status === "ACTIVE" || byTutor.has(t.id))
        .map((t) => ({ ...t, subjects: byTutor.get(t.id) ?? [] }));
    };
    const filterGroups = <
      T extends { englishName: string; subjects: { name: string }[] },
    >(
      groups: T[],
      search: string,
      status: "ALL" | "QUALIFIED" | "NONE",
    ) => {
      const needle = search.trim().toLocaleLowerCase();
      return groups.filter(
        (group) =>
          (status === "ALL" ||
            (status === "NONE"
              ? group.subjects.length === 0
              : group.subjects.length > 0)) &&
          (!needle ||
            [
              group.englishName,
              ...group.subjects.map((subject) => subject.name),
            ].some((value) => value.toLocaleLowerCase().includes(needle))),
      );
    };

    fc.assert(
      fc.property(
        fc.uniqueArray(
          fc.record({
            id: safeIdArb(1, 10),
            englishName: fc.constantFrom("Alex Lin", "Sam Wu", "Chris Park"),
            status: fc.constantFrom("ACTIVE", "OPTED_OUT", "GRADUATED"),
          }),
          { selector: (t) => t.id, maxLength: 10 },
        ),
        fc.array(
          fc.record({
            tutorIdx: fc.integer({ min: 0, max: 9 }),
            subjectId: fc.constantFrom("sub-1", "sub-2", "sub-3"),
          }),
          { maxLength: 10 },
        ),
        fc.constantFrom("", "alex", "math", "wu", "none-match"),
        (tutors, rawQuals, search) => {
          const subjects = [
            { id: "sub-1", name: "Math" },
            { id: "sub-2", name: "Physics" },
            { id: "sub-3", name: "Chemistry" },
          ];
          const quals = rawQuals.flatMap((q) => {
            const tutor = tutors[q.tutorIdx];
            return tutor
              ? [{ tutorId: tutor.id, subjectId: q.subjectId }]
              : [];
          });

          const grouped = groupByTutorId(tutors, subjects, quals);
          // Every returned row has a unique tutor ID (same-name tutors never merged)
          expect(new Set(grouped.map((g) => g.id)).size).toBe(grouped.length);

          // Every ACTIVE tutor is included; inactive tutors only if they have quals
          const qualTutorIds = new Set(quals.map((q) => q.tutorId));
          const expectedIds = tutors
            .filter((t) => t.status === "ACTIVE" || qualTutorIds.has(t.id))
            .map((t) => t.id);
          expect(grouped.map((g) => g.id)).toEqual(expectedIds);

          const all = filterGroups(grouped, search, "ALL");
          const qualified = filterGroups(grouped, search, "QUALIFIED");
          const none = filterGroups(grouped, search, "NONE");

          expect(qualified.length + none.length).toBe(all.length);
          expect(
            [...qualified.map((g) => g.id), ...none.map((g) => g.id)].sort(),
          ).toEqual(all.map((g) => g.id).sort());
          expect(qualified.every((g) => g.subjects.length > 0)).toBe(true);
          expect(none.every((g) => g.subjects.length === 0)).toBe(true);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("ensures qualificationSnapshot totality and assertQualificationReviewer strictly ADMIN | HEAD", () => {
    fc.assert(
      fc.property(fc.anything(), (value) => {
        const parsed = qualificationSnapshot(value);
        expect(Array.isArray(parsed)).toBe(true);
        for (const item of parsed) {
          expect(typeof item.id).toBe("string");
          expect(typeof item.name).toBe("string");
        }
      }),
      { numRuns: PROP_RUNS.standard },
    );

    fc.assert(
      fc.property(
        fc.oneof(fc.constantFrom(...ALL_ROLES), fc.string({ maxLength: 20 })),
        (role) => {
          if (role === "ADMIN" || role === "HEAD") {
            expect(() => assertQualificationReviewer(role)).not.toThrow();
          } else {
            expectTrpcErrorCode(
              () => assertQualificationReviewer(role),
              "FORBIDDEN",
            );
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });
});

// ============================================================================
// 5. Discipline card escalation
// ============================================================================
describe("Cluster 5: Discipline card escalation (8561a93ce)", () => {
  const cardArb: fc.Arbitrary<CardLike> = fc.record({
    color: fc.constantFrom<CardColor>("YELLOW", "RED"),
    reviewStatus: fc.constantFrom<CardReviewStatus>(
      "PENDING",
      "VALID",
      "INVALID",
    ),
  });

  it("satisfies permutation invariance, INVALID irrelevance, PENDING isolation, exact arithmetic, monotonicity, and standingFromCounts equivalence", () => {
    fc.assert(
      fc.property(
        fc.array(cardArb, { maxLength: 20 }),
        fc.array(fc.integer({ min: 0, max: 1000 }), {
          minLength: 20,
          maxLength: 20,
        }),
        fc.array(fc.constantFrom<CardColor>("YELLOW", "RED"), { maxLength: 5 }),
        fc.array(fc.constantFrom<CardColor>("YELLOW", "RED"), { maxLength: 5 }),
        fc.constantFrom<CardColor>("YELLOW", "RED"),
        (cards, permKeys, invalidColors, pendingColors, extraValidColor) => {
          const standing = disciplineStanding(cards);

          // Permutation invariance
          expect(disciplineStanding(permuteWithKeys(cards, permKeys))).toEqual(
            standing,
          );

          // Exact arithmetic
          expect(standing.effectiveReds).toBe(
            standing.validRed +
              Math.floor(standing.validYellow / YELLOW_PER_RED),
          );
          expect(standing.yellowsTowardNextRed).toBe(
            standing.validYellow % YELLOW_PER_RED,
          );
          expect(standing.yellowsTowardNextRed).toBeGreaterThanOrEqual(0);
          expect(standing.yellowsTowardNextRed).toBeLessThan(YELLOW_PER_RED);
          expect(standing.removalPending).toBe(
            standing.effectiveReds >= REDS_FOR_REMOVAL,
          );

          // Equivalence with standingFromCounts
          const counts = {
            validYellow: cards.filter(
              (c) => c.reviewStatus === "VALID" && c.color === "YELLOW",
            ).length,
            validRed: cards.filter(
              (c) => c.reviewStatus === "VALID" && c.color === "RED",
            ).length,
            pendingYellow: cards.filter(
              (c) => c.reviewStatus === "PENDING" && c.color === "YELLOW",
            ).length,
            pendingRed: cards.filter(
              (c) => c.reviewStatus === "PENDING" && c.color === "RED",
            ).length,
          };
          expect(standingFromCounts(counts)).toEqual(standing);

          // INVALID irrelevance
          const withInvalid: CardLike[] = [
            ...cards,
            ...invalidColors.map((color) => ({
              color,
              reviewStatus: "INVALID" as const,
            })),
          ];
          expect(disciplineStanding(withInvalid)).toEqual(standing);

          // PENDING isolation from effectiveReds & removalPending
          const withPending: CardLike[] = [
            ...cards,
            ...pendingColors.map((color) => ({
              color,
              reviewStatus: "PENDING" as const,
            })),
          ];
          const pendingStanding = disciplineStanding(withPending);
          expect(pendingStanding.effectiveReds).toBe(standing.effectiveReds);
          expect(pendingStanding.removalPending).toBe(standing.removalPending);
          expect(pendingStanding.yellowsTowardNextRed).toBe(
            standing.yellowsTowardNextRed,
          );

          // Monotonicity on adding a VALID card
          const afterValid = disciplineStanding([
            ...cards,
            { color: extraValidColor, reviewStatus: "VALID" },
          ]);
          expect(afterValid.effectiveReds).toBeGreaterThanOrEqual(
            standing.effectiveReds,
          );
          if (standing.removalPending) {
            expect(afterValid.removalPending).toBe(true);
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("AUTO absence cards respect tutor status, prior judgments and deferred issuance across merged block permutations (#1040, #1513)", () => {
    const tutorStatusArb = fc.constantFrom<SessionTutorStatus>(
      "PRESENT",
      "RESCHEDULED",
      "EXTRA",
      "TUTOR_ABSENT",
    );
    const tuteeStatusArb = fc.constantFrom<TuteeAttendanceStatus>(
      "PRESENT",
      "EXCUSED_ABSENT",
      "UNEXCUSED_ABSENT",
    );
    const tuteeIdArb = fc.constantFrom("t1", "t2", "t3");
    const autoCardArb = fc.record({
      id: safeIdArb(2, 8),
      tuteeId: tuteeIdArb,
      source: fc.constantFrom<"TUTOR" | "AUTO">("TUTOR", "AUTO"),
      reviewStatus: fc.constantFrom<CardReviewStatus>(
        "PENDING",
        "VALID",
        "INVALID",
      ),
    });
    const priorSessionArb: fc.Arbitrary<PriorBlockSessionSnapshot> = fc.record({
      tutorStatus: tutorStatusArb,
      tutees: fc.uniqueArray(
        fc.record({ tuteeId: tuteeIdArb, status: tuteeStatusArb }),
        { maxLength: 3, selector: (r) => r.tuteeId },
      ),
      cards: fc.uniqueArray(autoCardArb, {
        maxLength: 4,
        selector: (c) => c.id,
      }),
    });

    fc.assert(
      fc.property(
        tuteeIdArb,
        tutorStatusArb,
        tuteeStatusArb,
        fc.boolean(),
        fc.boolean(),
        fc.array(priorSessionArb, { minLength: 1, maxLength: 4 }),
        fc.array(fc.integer({ min: 0, max: 1000 }), {
          minLength: 6,
          maxLength: 6,
        }),
        (
          tuteeId,
          nextTutorStatus,
          nextTuteeStatus,
          disciplineEnabled,
          releasingSubmissionHold,
          beforeSessions,
          permKeys,
        ) => {
          const plan = planAutoAbsenceCardReconciliation({
            tuteeId,
            nextTutorStatus,
            nextTuteeStatus,
            disciplineEnabled,
            releasingSubmissionHold,
            beforeSessions,
          });
          const permutedPlan = planAutoAbsenceCardReconciliation({
            tuteeId,
            nextTutorStatus,
            nextTuteeStatus,
            disciplineEnabled,
            releasingSubmissionHold,
            beforeSessions: permuteWithKeys(beforeSessions, permKeys),
          });
          expect([...permutedPlan.invalidateIds].sort()).toEqual(
            [...plan.invalidateIds].sort(),
          );
          expect(permutedPlan.createCard).toBe(plan.createCard);

          // Mutual exclusivity
          expect(plan.invalidateIds.length > 0 && plan.createCard).toBe(false);

          const allCards = beforeSessions.flatMap((s) => s.cards);
          const ownNonInvalidAutoIds = allCards
            .filter(
              (c) =>
                c.tuteeId === tuteeId &&
                c.source === "AUTO" &&
                c.reviewStatus !== "INVALID",
            )
            .map((c) => c.id);
          const invalidOrForeignIds = new Set(
            allCards
              .filter(
                (c) =>
                  c.tuteeId !== tuteeId ||
                  c.source !== "AUTO" ||
                  c.reviewStatus === "INVALID",
              )
              .map((c) => c.id),
          );
          for (const id of plan.invalidateIds) {
            expect(invalidOrForeignIds.has(id)).toBe(false);
          }

          if (
            nextTutorStatus === "TUTOR_ABSENT" ||
            nextTuteeStatus !== "UNEXCUSED_ABSENT"
          ) {
            expect(plan.createCard).toBe(false);
            expect([...plan.invalidateIds].sort()).toEqual(
              [...ownNonInvalidAutoIds].sort(),
            );
          } else {
            expect(plan.invalidateIds).toEqual([]);
            const hadHeldUnexcused = beforeSessions.some(
              (s) =>
                s.tutorStatus !== "TUTOR_ABSENT" &&
                s.tutees.some(
                  (r) =>
                    r.tuteeId === tuteeId && r.status === "UNEXCUSED_ABSENT",
                ),
            );
            const hasValidAuto = allCards.some(
              (c) =>
                c.tuteeId === tuteeId &&
                c.source === "AUTO" &&
                c.reviewStatus === "VALID",
            );
            const hadAutoJudgment = allCards.some(
              (c) => c.tuteeId === tuteeId && c.source === "AUTO",
            );
            expect(plan.createCard).toBe(
              disciplineEnabled &&
                (releasingSubmissionHold
                  ? !hadAutoJudgment
                  : !hadHeldUnexcused && !hasValidAuto),
            );
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("zeroWindowBlockNeedsSlotUpdate, slotEditChangesRecordedAttendance, and pairingIdsChangingFallbackCredit enforce block-level submission holds, no-op closed holds, and rounded fallback duration invariants", () => {
    const flagStateArb = fc.constantFrom(
      "PENDING",
      "DISMISSED",
      "WARNED",
      "PENALIZED",
      "ESCALATED",
    );
    const flagArb: fc.Arbitrary<SubmissionCreditFlag> = fc.record({
      state: flagStateArb,
      expected: fc.constantFrom(-1, 0, 1, 2),
      observed: fc.constantFrom(-1, 0, 1, 2),
    });
    const memberArb = fc.record({
      shFactor: fc.constantFrom(0, 1, 2),
      shCount: fc.constantFrom(0, 0.5, 1, 1.5, 2, 3),
      flags: fc.array(flagArb, { maxLength: 2 }),
    });

    fc.assert(
      fc.property(
        fc.array(memberArb, { minLength: 1, maxLength: 4 }),
        fc.integer({ min: 15, max: 180 }),
        fc.array(fc.integer({ min: 0, max: 1000 }), {
          minLength: 4,
          maxLength: 4,
        }),
        (rawMembers, durationMin, permKeys) => {
          const primaryId = "block-primary";
          const members = rawMembers.map((m, i) => ({
            id: i === 0 ? primaryId : `block-sib-${i}`,
            mergeGroupId: rawMembers.length > 1 ? primaryId : null,
            startMin: 0,
            endMin: 0,
            ...m,
          }));
          const primary = members[0]!;
          const result = zeroWindowBlockNeedsSlotUpdate({
            primary,
            members,
            durationMin,
          });

          // Permutation invariance across merged-block members.
          const permutedMembers = permuteWithKeys(members, permKeys);
          expect(
            zeroWindowBlockNeedsSlotUpdate({
              primary,
              members: permutedMembers,
              durationMin,
            }),
          ).toBe(result);
          expect(
            slotEditChangesRecordedAttendance({
              sessions: permutedMembers,
              startMin: 900,
              endMin: 900 + durationMin,
            }),
          ).toBe(result);

          const hasHold = members.some((m) =>
            m.flags.some(holdsSubmissionCredit),
          );
          const hasPendingHold = members.some((m) =>
            m.flags.some(
              (f) => f.state === "PENDING" && holdsSubmissionCredit(f),
            ),
          );
          const hasLeakedCredit = members.some(
            (m) => m.shFactor !== 0 || m.shCount !== 0,
          );
          if (hasHold) {
            expect(result).toBe(hasPendingHold || hasLeakedCredit);
          } else {
            expect(result).toBe(
              primary.shFactor > 0 &&
                shCount(durationMin, primary.shFactor) !== primary.shCount,
            );
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            startMin: fc.integer({ min: 0, max: 1200 }),
            endMin: fc.integer({ min: 0, max: 1380 }),
          }),
          { minLength: 1, maxLength: 6 },
        ),
        fc.integer({ min: 15, max: 180 }),
        (rawPairings, nextDurationMin) => {
          const pairings = rawPairings.map((p, i) => ({
            id: `pairing-${i}`,
            ...p,
          }));
          const selected = pairingIdsChangingFallbackCredit(
            pairings,
            nextDurationMin,
          );
          const expected = pairings
            .filter(
              (p) =>
                roundToHalfHour(
                  resolvePlannedSessionDurationMin({ pairing: p }),
                ) !== roundToHalfHour(nextDurationMin),
            )
            .map((p) => p.id);
          expect(selected).toEqual(expected);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("planAttendanceAutoCardReconciliation prevents double RED cards, revokes excess excuse cards, caps post-reinstatement awards, and is permutation-invariant (#1362)", () => {
    const tutorStatusArb = fc.constantFrom<SessionTutorStatus>(
      "PRESENT",
      "RESCHEDULED",
      "EXTRA",
      "TUTOR_ABSENT",
    );
    const tuteeStatusArb = fc.constantFrom<TuteeAttendanceStatus>(
      "PRESENT",
      "EXCUSED_ABSENT",
      "UNEXCUSED_ABSENT",
    );
    const tuteeIdArb = fc.constantFrom("t1", "t2");
    const autoCardArb = fc.record({
      id: safeIdArb(2, 8).map((id) => `sess-${id}`),
      tuteeId: tuteeIdArb,
      source: fc.constantFrom<"TUTOR" | "AUTO">("TUTOR", "AUTO"),
      reviewStatus: fc.constantFrom<CardReviewStatus>(
        "PENDING",
        "VALID",
        "INVALID",
      ),
    });
    const priorSessionArb: fc.Arbitrary<PriorBlockSessionSnapshot> = fc.record({
      tutorStatus: tutorStatusArb,
      tutees: fc.uniqueArray(
        fc.record({ tuteeId: tuteeIdArb, status: tuteeStatusArb }),
        { maxLength: 2, selector: (r) => r.tuteeId },
      ),
      cards: fc.uniqueArray(autoCardArb, {
        maxLength: 3,
        selector: (c) => c.id,
      }),
    });
    const excuseCardArb: fc.Arbitrary<ValidAutoExcuseCardSnapshot> = fc.record({
      id: safeIdArb(2, 8).map((id) => `exc-card-${id}`),
      excuseId: fc.constantFrom("exc-1", "exc-2", "exc-3"),
      createdAt: boundedDateArb,
    });

    fc.assert(
      fc.property(
        tuteeIdArb,
        tutorStatusArb,
        tuteeStatusArb,
        fc.boolean(),
        fc.array(priorSessionArb, { minLength: 1, maxLength: 3 }),
        fc.integer({ min: 0, max: 5 }),
        fc.integer({ min: 0, max: 12 }),
        fc.uniqueArray(excuseCardArb, {
          maxLength: 4,
          selector: (c) => c.id,
        }),
        fc.option(fc.constantFrom("exc-1", "exc-2", "exc-3"), { nil: null }),
        fc.boolean(),
        fc.array(fc.integer({ min: 0, max: 1000 }), {
          minLength: 8,
          maxLength: 8,
        }),
        (
          tuteeId,
          nextTutorStatus,
          nextTuteeStatus,
          disciplineEnabled,
          beforeSessions,
          threshold,
          otherEffectiveExcusedCount,
          validAutoExcuseCards,
          cohortExcuseId,
          alreadyAwardedForCohortExcuse,
          permKeys,
        ) => {
          const plan = planAttendanceAutoCardReconciliation({
            tuteeId,
            nextTutorStatus,
            nextTuteeStatus,
            disciplineEnabled,
            beforeSessions,
            excusedAbsencesPerRedCard: threshold,
            otherEffectiveExcusedCount,
            validAutoExcuseCards,
            cohortExcuseId,
            alreadyAwardedForCohortExcuse,
          });
          const permutedPlan = planAttendanceAutoCardReconciliation({
            tuteeId,
            nextTutorStatus,
            nextTuteeStatus,
            disciplineEnabled,
            beforeSessions: permuteWithKeys(beforeSessions, permKeys),
            excusedAbsencesPerRedCard: threshold,
            otherEffectiveExcusedCount,
            validAutoExcuseCards: permuteWithKeys(
              validAutoExcuseCards,
              permKeys,
            ),
            cohortExcuseId,
            alreadyAwardedForCohortExcuse,
          });

          // Permutation invariance
          expect([...permutedPlan.invalidateIds].sort()).toEqual(
            [...plan.invalidateIds].sort(),
          );
          expect(permutedPlan.createUnexcusedCard).toBe(
            plan.createUnexcusedCard,
          );
          expect(permutedPlan.createExcuseCard).toBe(plan.createExcuseCard);
          expect(permutedPlan.addedRed).toBe(plan.addedRed);

          // Unexcused and excuse card creation are mutually exclusive: never create 2 cards at once.
          expect(plan.createUnexcusedCard && plan.createExcuseCard).toBe(false);
          expect(plan.addedRed).toBe(
            (plan.createUnexcusedCard ? 1 : 0) + (plan.createExcuseCard ? 1 : 0),
          );

          const wasEffectivelyExcused = beforeSessions.some(
            (s) =>
              s.tutorStatus !== "TUTOR_ABSENT" &&
              s.tutees.some(
                (r) => r.tuteeId === tuteeId && r.status === "EXCUSED_ABSENT",
              ),
          );
          const isNowEffectivelyExcused =
            nextTutorStatus !== "TUTOR_ABSENT" &&
            nextTuteeStatus === "EXCUSED_ABSENT";

          if (wasEffectivelyExcused && !isNowEffectivelyExcused) {
            expect(plan.createExcuseCard).toBe(false);
            if (threshold > 0) {
              const remainingValidExcuseCards =
                validAutoExcuseCards.length - plan.excuseInvalidateIds.length;
              expect(remainingValidExcuseCards).toBeLessThanOrEqual(
                Math.floor(otherEffectiveExcusedCount / threshold),
              );
            }
          } else {
            expect(plan.excuseInvalidateIds).toEqual([]);
          }

          if (plan.createExcuseCard) {
            expect(!wasEffectivelyExcused && isNowEffectivelyExcused).toBe(
              true,
            );
            expect(disciplineEnabled).toBe(true);
            // Retroactive admin EXCUSED_ABSENT corrections without a SessionTuteeExcuse row
            // (cohortExcuseId === null) still evaluate the excuse-milestone red card when
            // not already awarded.
            if (cohortExcuseId !== null) {
              expect(alreadyAwardedForCohortExcuse).toBe(false);
            }
            expect(threshold).toBeGreaterThan(0);
            expect(
              Math.floor((otherEffectiveExcusedCount + 1) / threshold),
            ).toBeGreaterThan(
              Math.floor(otherEffectiveExcusedCount / threshold),
            );
            expect(validAutoExcuseCards.length).toBeLessThan(
              Math.floor((otherEffectiveExcusedCount + 1) / threshold),
            );
          }

          if (!disciplineEnabled) {
            expect(plan.addedRed).toBe(0);
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("buildAttendanceCorrectionOverlapWhere enforces symmetric 00:00–00:00 same-pairing collisions and omits cohort carveout across date moves (#1386)", () => {
    fc.assert(
      fc.property(
        boundedDateArb,
        fc.boolean(),
        fc.boolean(),
        fc.integer({ min: 480, max: 1100 }),
        fc.integer({ min: 15, max: 180 }),
        fc.uniqueArray(safeIdArb(2, 8), { minLength: 1, maxLength: 3 }),
        fc.option(safeIdArb(2, 8), { nil: null }),
        (
          date,
          dateChanged,
          zeroWindow,
          startBase,
          duration,
          pairingIds,
          planningCohortId,
        ) => {
          const startMin = zeroWindow ? 0 : startBase;
          const endMin = zeroWindow ? 0 : startBase + duration;
          const where = buildAttendanceCorrectionOverlapWhere({
            tutorId: "tutor-1",
            excludeSessionIds: ["sess-1"],
            date,
            dateChanged,
            startMin,
            endMin,
            pairingIds,
            planningCohortId,
          });
          expect(where).not.toBeNull();
          const shouldCarveOutCohort = !dateChanged && Boolean(planningCohortId);
          if (zeroWindow) {
            expect(where).toHaveProperty("pairingId", { in: pairingIds });
            if (shouldCarveOutCohort) {
              expect(where).toHaveProperty("OR", [
                { planningCohortId: null },
                { planningCohortId },
              ]);
            } else {
              expect(where).not.toHaveProperty("OR");
            }
          } else {
            expect(where).toHaveProperty("OR");
            const branches = (where as { OR: unknown[] }).OR;
            expect(branches).toHaveLength(2);
            expect(branches[0]).toEqual({
              startMin: { lt: endMin },
              endMin: { gt: startMin },
            });
            const zeroBranch = branches[1] as Record<string, unknown>;
            expect(zeroBranch).toMatchObject({
              startMin: 0,
              endMin: 0,
              pairingId: { in: pairingIds },
            });
            if (shouldCarveOutCohort) {
              expect(zeroBranch.OR).toEqual([
                { planningCohortId: null },
                { planningCohortId },
              ]);
            } else {
              expect(zeroBranch).not.toHaveProperty("OR");
            }
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("attendanceEvidenceChanged detects tutorStatus transitions (including TUTOR_ABSENT) and every evidence field change with permutation invariance (#1040)", () => {
    const tutorStatusArb = fc.constantFrom<SessionTutorStatus>(
      "PRESENT",
      "RESCHEDULED",
      "EXTRA",
      "TUTOR_ABSENT",
    );
    const tuteeStatusArb = fc.constantFrom<TuteeAttendanceStatus>(
      "PRESENT",
      "EXCUSED_ABSENT",
      "UNEXCUSED_ABSENT",
    );
    const roomIdArb = fc.option(fc.constantFrom("room-1", "room-2"), {
      nil: null,
    });

    fc.assert(
      fc.property(
        boundedDateArb,
        fc.integer({ min: 0, max: 1300 }),
        fc.integer({ min: 30, max: 120 }),
        tutorStatusArb,
        tutorStatusArb,
        fc.boolean(),
        roomIdArb,
        tuteeStatusArb,
        tuteeStatusArb,
        fc.array(fc.integer({ min: 0, max: 1000 }), {
          minLength: 4,
          maxLength: 4,
        }),
        (
          date,
          startMin,
          duration,
          beforeTutorStatus,
          otherTutorStatus,
          online,
          roomId,
          s1Status,
          s2Status,
          permKeys,
        ) => {
          const endMin = startMin + duration;
          const primary = {
            date,
            startMin,
            endMin,
            tutorStatus: beforeTutorStatus,
            online,
            actualRoomId: online ? null : roomId,
          };
          const beforeSessions = [
            { tutees: [{ tuteeId: "t1", status: s1Status }] },
            { tutees: [{ tuteeId: "t2", status: s2Status }] },
          ];
          const unchangedNext = {
            ...primary,
            // When online is true, arbitrary actualRoomId normalizes to null.
            actualRoomId: online ? "ignored-room" : roomId,
            tutees: [
              { tuteeId: "t1", status: s1Status },
              { tuteeId: "t2", status: s2Status },
            ],
          };

          // Reflexive false
          expect(
            attendanceEvidenceChanged({
              primary,
              beforeSessions,
              next: unchangedNext,
            }),
          ).toBe(false);

          // tutorStatus transition
          expect(
            attendanceEvidenceChanged({
              primary,
              beforeSessions: permuteWithKeys(beforeSessions, permKeys),
              next: { ...unchangedNext, tutorStatus: otherTutorStatus },
            }),
          ).toBe(beforeTutorStatus !== otherTutorStatus);

          // Single-field mutations
          expect(
            attendanceEvidenceChanged({
              primary,
              beforeSessions,
              next: {
                ...unchangedNext,
                date: new Date(date.getTime() + 86_400_000),
              },
            }),
          ).toBe(true);
          expect(
            attendanceEvidenceChanged({
              primary,
              beforeSessions,
              next: { ...unchangedNext, startMin: startMin + 5 },
            }),
          ).toBe(true);
          expect(
            attendanceEvidenceChanged({
              primary,
              beforeSessions,
              next: { ...unchangedNext, endMin: endMin + 5 },
            }),
          ).toBe(true);
          expect(
            attendanceEvidenceChanged({
              primary,
              beforeSessions,
              next: { ...unchangedNext, online: !online },
            }),
          ).toBe(true);
          const flippedS2: TuteeAttendanceStatus =
            s2Status === "PRESENT" ? "EXCUSED_ABSENT" : "PRESENT";
          expect(
            attendanceEvidenceChanged({
              primary,
              beforeSessions: permuteWithKeys(beforeSessions, permKeys),
              next: {
                ...unchangedNext,
                tutees: [
                  { tuteeId: "t1", status: s1Status },
                  { tuteeId: "t2", status: flippedS2 },
                ],
              },
            }),
          ).toBe(true);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });
});

// ============================================================================
// 6. Audit evidence, diffing, observer privacy, management read models & recovery
// ============================================================================
describe("Cluster 6: Audit evidence, diffing, observer privacy, management read models & recovery rules (d3a98dad2, 2c16627a0, e99f8c11d, 9a176a9f4, a9dddd0cf, dc5367f01, 5cec90d3a)", () => {
  it("verifies recordedEvidenceDiff reflexivity, key-order invariance, undoData invisibility, swap duality, and RFC 6901 pointer round-trip", () => {
    fc.assert(
      fc.property(
        safeJsonObjectArb,
        safeJsonObjectArb,
        safeJsonValueArb,
        (left, right, undoPayload) => {
          // Reflexivity
          expect(recordedEvidenceDiff(left, left).size).toBe(0);
          // Key-order invariance
          expect(
            recordedEvidenceDiff(left, reverseObjectKeys(left)).size,
          ).toBe(0);
          // undoData invisibility
          const withUndo = { ...left, undoData: undoPayload };
          const withoutUndo = { ...left };
          delete withoutUndo.undoData;
          expect(recordedEvidenceDiff(withUndo, withoutUndo).size).toBe(0);

          // Swap duality
          const forward = recordedEvidenceDiff(left, right);
          const backward = recordedEvidenceDiff(right, left);
          expect([...forward.keys()].sort()).toEqual(
            [...backward.keys()].sort(),
          );
          for (const [path, change] of forward) {
            const inverse = backward.get(path);
            if (change === "added") expect(inverse).toBe("removed");
            else if (change === "removed") expect(inverse).toBe("added");
            else expect(inverse).toBe("changed");
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    const rfc6901KeyArb = fc.string({
      unit: fc.constantFrom(..."abc01~/".split("")),
      minLength: 1,
      maxLength: 12,
    });
    fc.assert(
      fc.property(rfc6901KeyArb, rfc6901KeyArb, (k1, k2) => {
        const topPath = evidenceChildPath("", k1);
        expect(auditDirectField(topPath)).toBe(k1);
        expect(auditDirectField(evidenceChildPath(topPath, k2))).toBeNull();
      }),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("summarizes auditChangeSummary envelopes with exact count sum and zero undoData leakage", () => {
    fc.assert(
      fc.property(
        safeJsonObjectArb,
        safeJsonObjectArb,
        hexStringArb(8),
        (before, after, secretHex) => {
          const envelope = {
            evidenceVersion: 1,
            before: { ...before, undoData: { token: `UNDO_${secretHex}` } },
            after: { ...after, undoData: { token: `UNDO2_${secretHex}` } },
          };
          const summary = auditChangeSummary(envelope, "Tutor");
          expect(summary).not.toBeNull();
          if (!summary) return;

          const fieldTotal = summary.comparisons.reduce(
            (acc, c) => acc + c.fields.length,
            0,
          );
          expect(
            summary.counts.added +
              summary.counts.removed +
              summary.counts.changed,
          ).toBe(fieldTotal);
          expect(JSON.stringify(summary)).not.toContain(`UNDO_${secretHex}`);
          expect(JSON.stringify(summary)).not.toContain(`UNDO2_${secretHex}`);
          expect(JSON.stringify(summary)).not.toContain('"undoData"');

          // Unknown future evidenceVersion fails closed to null
          expect(
            auditChangeSummary({ evidenceVersion: 2, before, after }),
          ).toBeNull();
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("matches unique-ID auditChangeSummary arrays identically under arbitrary MVCC permutations (#1168)", () => {
    const rowArb = fc.record({
      id: safeIdArb(1, 10),
      active: fc.boolean(),
      count: fc.integer({ min: 0, max: 50 }),
    });
    fc.assert(
      fc.property(
        fc.uniqueArray(rowArb, {
          minLength: 1,
          maxLength: 12,
          selector: (row) => row.id,
        }),
        fc.array(fc.boolean(), { minLength: 12, maxLength: 12 }),
        fc.nat({ max: 1000 }),
        (before, flipMask, seed) => {
          const after = before.map((row, idx) =>
            flipMask[idx] ? { ...row, active: !row.active } : { ...row },
          );
          const expectedChanged = flipMask
            .slice(0, before.length)
            .filter(Boolean).length;
          // Deterministic permutation simulating MVCC heap tuple reordering
          const shuffled = [...after].sort((a, b) => {
            const ha = (a.id.charCodeAt(0) * 31 + seed) % 97;
            const hb = (b.id.charCodeAt(0) * 31 + seed) % 97;
            return ha !== hb ? ha - hb : b.id.localeCompare(a.id);
          });

          const canonical = auditChangeSummary({ before, after })!;
          const reordered = auditChangeSummary({ before, after: shuffled })!;
          expect(canonical.positional).toBe(false);
          expect(reordered.positional).toBe(false);
          expect(canonical.counts).toEqual({
            added: 0,
            removed: 0,
            changed: expectedChanged,
          });
          expect(reordered.counts).toEqual(canonical.counts);
          expect(
            reordered.comparisons.map((c) => c.beforeId).sort(),
          ).toEqual(canonical.comparisons.map((c) => c.beforeId).sort());
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("preserves subject.restore baseName/groupId, detects undo serialization/deadlock errors, and enforces supervision audit gating (#1166, #1167)", () => {
    // #1166: subject.restore round-trips baseName and groupId cleanly.
    fc.assert(
      fc.property(
        safeIdArb(1, 12),
        safePlainTextArb(1, 20),
        fc.option(safePlainTextArb(1, 20), { nil: undefined }),
        fc.option(safeIdArb(1, 12), { nil: null }),
        fc.option(safeIdArb(1, 12), { nil: null }),
        fc.boolean(),
        (id, name, baseName, groupId, levelId, active) => {
          const payload = {
            kind: "subject.restore" as const,
            payload: {
              id,
              name,
              ...(baseName !== undefined ? { baseName } : {}),
              groupId,
              levelId,
              active,
            },
          };
          const parsed = undoSchema.parse(payload);
          expect(parsed.kind).toBe("subject.restore");
          if (parsed.kind === "subject.restore") {
            expect(parsed.payload.baseName).toBe(baseName);
            expect(parsed.payload.groupId).toBe(groupId);
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    // #1166: serialization / deadlock detection handles arbitrary bounded nesting and rejects non-retryable codes.
    fc.assert(
      fc.property(
        fc.constantFrom("P2034", "40001", "40P01"),
        fc.integer({ min: 0, max: 6 }),
        fc.constantFrom("cause", "meta", "driverAdapterError"),
        (retryCode, depth, wrapperKey) => {
          let err: unknown = { code: retryCode };
          for (let i = 0; i < depth; i++) {
            err = { [wrapperKey]: err };
          }
          expect(isUndoSerializationOrDeadlockError(err)).toBe(true);
          expect(
            isUndoSerializationOrDeadlockError(
              new UsernameSnapshotConflict(new Error("conflict")),
            ),
          ).toBe(true);
          expect(
            isUndoSerializationOrDeadlockError({ code: "P2002", cause: { code: "23505" } }),
          ).toBe(false);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    // #1167: auditLog summary select never includes undoData/details, and supervision entries are Admin/Head-only.
    expect("undoData" in AUDIT_LOG_SUMMARY_SELECT).toBe(false);
    expect("details" in AUDIT_LOG_SUMMARY_SELECT).toBe(false);

    fc.assert(
      fc.property(
        fc.constantFrom(...SUPERVISION_AUDIT_OPERATIONS),
        fc.constantFrom(...SUPERVISION_AUDIT_ENTITIES),
        fc.constantFrom(
          "HEAD",
          "ADMIN",
          "COORDINATOR",
          "VIEWER",
          "TUTOR",
          "STUDENT",
          "CREW",
        ),
        hexStringArb(8),
        (supOp, supEntity, role, reasonSecret) => {
          expect(isSupervisionAuditEntry({ operation: supOp, entity: "messaging" })).toBe(true);
          expect(isSupervisionAuditEntry({ operation: null, entity: supEntity })).toBe(true);
          expect(
            isSupervisionAuditEntry({
              operation: "approval.decide",
              entity: "ApprovalRequest",
              details: {
                evidenceVersion: 1,
                changes: [
                  {
                    entity: supEntity,
                    after: [{ id: "m-1", reason: reasonSecret }],
                  },
                ],
              },
            }),
          ).toBe(true);
          expect(
            isSupervisionAuditEntry({
              operation: "admin.updateTutor",
              entity: "Tutor",
              details: { evidenceVersion: 1, before: { status: "ACTIVE" } },
            }),
          ).toBe(false);
          expect(canViewSupervisionAudit(role)).toBe(
            role === "HEAD" || role === "ADMIN",
          );

          const scoped = scopeAuditLogWhere(
            auditWhere({ search: "test" }, role === "VIEWER"),
            canViewSupervisionAudit(role),
          );
          if (role === "HEAD" || role === "ADMIN") {
            expect(scoped.AND).toBeUndefined();
          } else {
            expect(Array.isArray(scoped.AND)).toBe(true);
            expect(JSON.stringify(scoped.AND)).toContain('"operation":null');
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("enforces safeAuditSnapshot positive allowlist, patrolOrder preservation, MeetingAttendance excusedAt gating, and contactModels scoping", () => {
    fc.assert(
      fc.property(
        safeIdArb(1, 12),
        fc.option(fc.integer({ min: 0, max: 100 }), { nil: null }),
        safePlainTextArb(1, 16),
        fc.boolean(),
        fc.constantFrom("User", "Tutor", "Tutee", "AccountEmail"),
        fc.constantFrom("Room", "Session", "TutorApplication", "Patrol"),
        (id, patrolOrder, reason, isExcused, contactModel, nonContactModel) => {
          const raw = {
            id,
            patrolOrder,
            passwordHash: "hash_secret",
            tokenHash: "tok_secret",
            codeHash: "code_secret",
            body: "private body",
            undoData: { raw: 1 },
            name: { nestedObject: "should-strip" },
            email: "user@school.edu",
            phone: "555-0100",
            preferredContact: "wechat",
          };

          const contactSnap = safeAuditSnapshot(raw, contactModel);
          expect(contactSnap.id).toBe(id);
          expect(contactSnap.patrolOrder).toBe(patrolOrder);
          expect(contactSnap.email).toBe("user@school.edu");
          expect(contactSnap.phone).toBe("555-0100");
          expect(contactSnap.preferredContact).toBe("wechat");
          expect("passwordHash" in contactSnap).toBe(false);
          expect("tokenHash" in contactSnap).toBe(false);
          expect("codeHash" in contactSnap).toBe(false);
          expect("body" in contactSnap).toBe(false);
          expect("undoData" in contactSnap).toBe(false);
          expect("name" in contactSnap).toBe(false);

          const nonContactSnap = safeAuditSnapshot(raw, nonContactModel);
          expect("email" in nonContactSnap).toBe(false);
          expect("phone" in nonContactSnap).toBe(false);
          expect("preferredContact" in nonContactSnap).toBe(false);

          // Missing patrolOrder stays absent
          const withoutPatrol = safeAuditSnapshot({ id }, "Room");
          expect("patrolOrder" in withoutPatrol).toBe(false);

          // MeetingAttendance.reason stripped whenever excusedAt !== null
          const attendanceSnap = safeAuditSnapshot(
            {
              id,
              reason,
              excusedAt: isExcused ? new Date("2025-02-01T00:00:00Z") : null,
            },
            "MeetingAttendance",
          );
          if (isExcused) {
            expect("reason" in attendanceSnap).toBe(false);
          } else {
            expect(attendanceSnap.reason).toBe(reason);
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("validates auditFilters date bounds and prevents observer auditWhere from searching raw action", () => {
    fc.assert(
      fc.property(
        boundedDateArb,
        boundedDateArb,
        safePlainTextArb(1, 20).filter((s) => s.trim().length > 0),
        (d1, d2, search) => {
          const parsed = auditFilters.safeParse({ from: d1, until: d2 });
          expect(parsed.success).toBe(d1.getTime() < d2.getTime());

          const observerWhere = auditWhere({ search }, true);
          expect("action" in observerWhere).toBe(false);
          expect(Array.isArray(observerWhere.OR)).toBe(true);

          const staffWhere = auditWhere({ search }, false);
          expect("action" in staffWhere).toBe(true);

          expect(auditWhere({ userId: "__system__" }).userId).toBeNull();
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("enforces projectManagementRead FORBIDDEN on unknown/prototype paths, observer auditLog bucketing, and redacted null normalization", () => {
    const fixedAuditActions = new Set([
      "Management decision",
      "Management submission",
      "Management cancellation",
      "Management action",
    ]);

    fc.assert(
      fc.property(
        fc.oneof(
          prototypeKeyArb,
          fc
            .string({ minLength: 1, maxLength: 30 })
            .filter((p) => !p.startsWith("admin.") && !p.startsWith("corrections.")),
        ),
        (badPath) => {
          expectTrpcErrorCode(
            () => projectManagementRead(badPath, []),
            "FORBIDDEN",
          );
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );

    fc.assert(
      fc.property(
        safeIdArb(1, 12),
        fc.constantFrom(
          "ACTION",
          "DECISION",
          "SUBMISSION",
          "CANCELLATION",
          "ATTEMPT",
          "REVERSAL",
        ),
        hexStringArb(10),
        fc.boolean(),
        (id, kind, secretHex, omitRedacted) => {
          const rawRow: Record<string, unknown> = {
            id,
            createdAt: new Date("2025-03-01T00:00:00Z"),
            userId: "u-1",
            userName: "Staff",
            kind,
            operation: "admin.updateTutor",
            entity: "Tutor",
            entityId: "t-1",
            approvalId: null,
            undone: false,
            action: `PRIVATE_APPEAL_TEXT_${secretHex}`,
            ...(omitRedacted
              ? {}
              : {
                  details: { privateReason: secretHex },
                  undoData: { rawSecret: secretHex },
                }),
          };

          const projected = projectManagementRead(
            "admin.auditLog",
            [rawRow],
          ) as Array<Record<string, unknown>>;
          expect(projected).toHaveLength(1);
          const row = projected[0];
          expect(row).toBeDefined();
          if (!row) return;

          expect(row.details).toBeNull();
          expect(row.undoData).toBeNull();
          expect(typeof row.action).toBe("string");
          expect(fixedAuditActions.has(row.action as string)).toBe(true);
          expect(JSON.stringify(row)).not.toContain(secretHex);

          // Verify omitted vs present redacted fields normalize identically to null on admin.tutors
          const tutorRow: Record<string, unknown> = {
            id,
            englishName: "Tutor One",
            status: "ACTIVE",
            ...(omitRedacted ? {} : { email: `secret_${secretHex}@school.edu` }),
          };
          const projectedTutors = projectManagementRead("admin.tutors", [
            tutorRow,
          ]) as Array<Record<string, unknown>>;
          expect(projectedTutors[0]?.email).toBeNull();
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("hides all privateIdentityFields in review-vocabulary and handles prototype keys safely", () => {
    const privatePairs: ReadonlyArray<readonly [string, string]> = [
      ["RecoveryCheckpoint", "sourceId"],
      ["RecoveryCheckpoint", "capturedById"],
      ["RecoveryCheckpoint", "captureTransactionId"],
      ["RecoveryCheckpoint", "scope"],
      ["RecoveryWorkflowDraft", "sourceSurveyId"],
      ["RecoveryWorkflowDraft", "ownerUserId"],
      ["RecoveryWorkflowDraft", "ownerBindingHash"],
      ["RecoveryWorkflowDraft", "answers"],
      ["LegacySignupDecline", "intakeSnapshot"],
      ["LegacySignupDecline", "clientKey"],
      ["LegacySignupDecline", "inputHash"],
      ["SchedulingMaintenanceState", "settlementCursor"],
      ["SchedulingDirtyEvent", "sourceTable"],
      ["User", "historyAccessRevision"],
      ["Tutor", "historyIdentityRevision"],
      ["Tutee", "historyIdentityRevision"],
      ["EmailDelivery", "sourceNotificationId"],
      ["PersonCombineReceipt", "inputHash"],
      ["PersonPartitionReceipt", "sources"],
      ["PersonHistoryCorrectionReceipt", "before"],
      ["PersonParticipationTransferReceipt", "result"],
      ["RetiredHistoryOwnership", "readerUserId"],
      ["HistoryRowOwnership", "quarantineUserIds"],
      ["ParticipantConsolidation", "sourceId"],
      ["SessionPlanExecution", "assignments"],
      ["SessionParticipantExecution", "sourceSurveyIds"],
      ["SessionResponseExecution", "profileId"],
      ["TranslationIntentReceipt", "actorId"],
      ["TranslationIntentReceipt", "inputHash"],
    ];

    fc.assert(
      fc.property(
        fc.constantFrom(...privatePairs),
        fc.constantFrom("PENDING", "ASSIGNED", "en", "zh", "other"),
        ([entity, field], val) => {
          expect(auditFieldLabelKey(entity, field)).toBeNull();
          expect(auditEnumLabelKey(entity, field, val)).toBeNull();
          expect(auditReferenceEntity(entity, field)).toBeUndefined();
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    fc.assert(
      fc.property(prototypeKeyArb, prototypeKeyArb, (k1, k2) => {
        expect(auditFieldLabelKey(k1, k2)).toBeNull();
        expect(auditEnumLabelKey(k1, k2, k1)).toBeNull();
        expect(auditReferenceEntity(k1, k2)).toBeUndefined();
        expect(auditFieldLabelKey("User", k2)).toBeNull();
        expect(auditEnumLabelKey("User", "emailLocale", k2)).toBeNull();
        expect(auditReferenceEntity("User", k2)).toBeUndefined();
      }),
      { numRuns: PROP_RUNS.fast },
    );

    // #1467: Pairing.scheduleEffectiveFrom survives safeAuditSnapshot for any YYYY-MM-DD or null
    // value while private keys remain excluded, and all 7 audited fields resolve only on their owners.
    const auditedOwnerPairs: ReadonlyArray<readonly [string, string, string]> = [
      ["SchoolCalendarDay", "isSchoolDay", "Tutor"],
      ["SchoolCalendarDay", "timetableWeekday", "Pairing"],
      ["SchoolCalendarDay", "scheduleRevision", "Room"],
      ["Room", "patrolOrder", "Tutor"],
      ["StudentSettings", "shareFeedbackWithTutors", "User"],
      ["ProgramSettings", "notificationLocks", "User"],
      ["Pairing", "scheduleEffectiveFrom", "Room"],
    ];
    fc.assert(
      fc.property(
        fc.option(isoDateKeyArb, { nil: null }),
        safePlainTextArb(1, 16),
        fc.constantFrom(...auditedOwnerPairs),
        (effectiveFrom, secretText, [owner, field, unrelated]) => {
          const snapshot = safeAuditSnapshot(
            {
              id: "pairing-prop",
              scheduleEffectiveFrom: effectiveFrom,
              passwordHash: secretText,
              token: secretText,
            },
            "Pairing",
          );
          expect(snapshot).toEqual({
            id: "pairing-prop",
            scheduleEffectiveFrom: effectiveFrom,
          });
          expect(auditFieldLabelKey(owner, field)).toBe(
            `auditEventDetails.presentation.fields.${field}`,
          );
          expect(auditFieldLabelKey(unrelated, field)).toBeNull();
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("prioritizes current accounts over historical snapshots in auditActors and never leaks raw IDs as labels", () => {
    fc.assert(
      fc.property(
        hexStringArb(12).map((h) => `uid_${h}`),
        safePlainTextArb(2, 12).filter((s) => s.trim().length > 0),
        safePlainTextArb(2, 12).filter((s) => s.trim().length > 0),
        safeIdArb(3, 10),
        (id, currentName, oldName, username) => {
          const actors = auditActors(
            [{ id, name: currentName, username }],
            [{ userId: id, userName: oldName }],
          );
          expect(actors).toHaveLength(1);
          expect(actors[0]?.former).toBe(false);
          expect(actors[0]?.label).toBe(currentName.trim());

          // Raw ID never leaks as label even when userName === userId
          const formerOnly = auditActors([], [{ userId: id, userName: id }]);
          expect(formerOnly).toHaveLength(1);
          expect(formerOnly[0]?.former).toBe(true);
          expect(formerOnly[0]?.label).toBeNull();
          if (formerOnly[0]) {
            const formatted = auditActorLabel(formerOnly[0], {
              unnamed: "Unnamed",
              former: "Former",
            });
            expect(formatted).not.toContain(id);
            expect(formatted).toContain("Unnamed");
          }
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );

    // checkpointEvidenceText keeps non-zh and unknown zh strings verbatim
    fc.assert(
      fc.property(safePlainTextArb(1, 24), (msg) => {
        expect(checkpointEvidenceText(msg, "en")).toBe(msg);
        expect(checkpointEvidenceText(`UNKNOWN_DIAG_${msg}`, "zh")).toBe(
          `UNKNOWN_DIAG_${msg}`,
        );
      }),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("enforces preservedRecoveryChange and preservedRecoveryEvent rules", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("INSERT", "UPDATE", "DELETE"),
        fc.subarray(
          ["userId", "category", "badgeEnabled", "emailEnabled", "extraField"],
          { minLength: 0, maxLength: 5 },
        ),
        (operation, changedFields) => {
          const ok = preservedRecoveryChange({
            entity: "NotificationPreference",
            operation,
            changedFields,
            before: null,
            after: null,
          });
          const allowed =
            operation === "UPDATE"
              ? ["badgeEnabled", "emailEnabled"]
              : ["userId", "category", "badgeEnabled", "emailEnabled"];
          const expected =
            changedFields.length > 0 &&
            changedFields.every((f) => allowed.includes(f));
          expect(ok).toBe(expected);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    fc.assert(
      fc.property(
        fc.constantFrom(...ALL_ROLES),
        boundedDateArb,
        boundedDateArb,
        (nextRole, beforeExpiry, afterExpiry) => {
          // Standalone refreshAuthorityRevision is rejected
          expect(
            preservedRecoveryChange({
              entity: "User",
              operation: "UPDATE",
              changedFields: ["refreshAuthorityRevision"],
              before: {},
              after: {},
            }),
          ).toBe(false);

          // Coupled with suspendedAt is preserved
          expect(
            preservedRecoveryChange({
              entity: "User",
              operation: "UPDATE",
              changedFields: ["refreshAuthorityRevision", "suspendedAt"],
              before: {},
              after: {},
            }),
          ).toBe(true);

          // Role changes to TUTOR or STUDENT are rejected
          const rolePreserved = preservedRecoveryChange({
            entity: "User",
            operation: "UPDATE",
            changedFields: ["role"],
            before: {},
            after: { role: nextRole },
          });
          expect(rolePreserved).toBe(
            nextRole !== "TUTOR" && nextRole !== "STUDENT",
          );

          // RegistrationCode.expiresAt must be non-increasing
          const codePreserved = preservedRecoveryChange({
            entity: "RegistrationCode",
            operation: "UPDATE",
            changedFields: ["expiresAt"],
            before: { expiresAt: beforeExpiry.toISOString() },
            after: { expiresAt: afterExpiry.toISOString() },
          });
          expect(codePreserved).toBe(
            afterExpiry.getTime() <= beforeExpiry.getTime(),
          );
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    // Empty event list is never preserved
    expect(preservedRecoveryEvent([])).toBe(false);
  });

  it("classifies recoveryDeliveryDisposition with SENT precedence, in-flight detection, and prior-attempt protection", () => {
    type EffectRow = Parameters<typeof recoveryDeliveryDisposition>[0];
    const deliveryStatuses = [
      "SENT",
      "SENDING",
      "UNCERTAIN",
      "UNCERTAIN_RECOVERY",
      "CANCELLED",
      "CANCELLED_RECOVERY",
      "SKIPPED",
      "SUPERSEDED",
      "BLOCKED",
      "PENDING",
      "FAILED",
      "OTHER",
      null,
    ] as const;

    fc.assert(
      fc.property(
        fc.constantFrom(...deliveryStatuses),
        fc.integer({ min: 0, max: 5 }),
        fc.option(boundedDateArb, { nil: null }),
        fc.option(boundedDateArb, { nil: null }),
        boundedDateArb,
        (status, attempts, attemptStartedAt, leaseUntil, now) => {
          const effect: EffectRow = {
            id: "eff-1",
            actionId: "act-1",
            eventId: "evt-1",
            notificationId: null,
            deliveryId: "del-1",
            status,
            category: "info",
            attempts,
            leaseUntil,
            attemptId: null,
            attemptStartedAt,
            readAt: null,
            notificationExists: false,
            withdrawnAt: null,
            cancellation: null,
          };
          const disp = recoveryDeliveryDisposition(effect, now);
          if (status === "SENT") {
            expect(disp).toBe("SENT");
          } else if (
            status === "SENDING" ||
            status === "UNCERTAIN" ||
            status === "UNCERTAIN_RECOVERY" ||
            attemptStartedAt !== null
          ) {
            expect(disp).toBe("IN_FLIGHT_OR_UNKNOWN");
          } else if (
            status === "CANCELLED" ||
            status === "CANCELLED_RECOVERY" ||
            status === "SKIPPED" ||
            status === "SUPERSEDED" ||
            status === "BLOCKED"
          ) {
            expect(disp).toBe(attempts > 0 ? "PRIOR_ATTEMPT_UNKNOWN" : "STOPPED");
          } else if (status === "PENDING" || status === "FAILED") {
            expect(disp).toBe(
              attempts > 0
                ? "PRIOR_ATTEMPT_UNKNOWN"
                : leaseUntil !== null && leaseUntil.getTime() > now.getTime()
                  ? "LEASED"
                  : "PENDING",
            );
          } else {
            expect(disp).toBe("UNKNOWN");
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    // #1011: Exact lease-expiry boundary (<= now is PENDING, > now is LEASED)
    fc.assert(
      fc.property(
        fc.constantFrom("PENDING", "FAILED"),
        boundedDateArb,
        fc.integer({ min: -60_000, max: 60_000 }),
        (status, now, deltaMs) => {
          const base: EffectRow = {
            id: "eff-lease",
            actionId: "act-1",
            eventId: "evt-1",
            notificationId: null,
            deliveryId: "del-1",
            status,
            category: "info",
            attempts: 0,
            leaseUntil: new Date(now.getTime() + deltaMs),
            attemptId: null,
            attemptStartedAt: null,
            readAt: null,
            notificationExists: false,
            withdrawnAt: null,
            cancellation: null,
          };
          expect(recoveryDeliveryDisposition(base, now)).toBe(
            deltaMs > 0 ? "LEASED" : "PENDING",
          );
          expect(
            recoveryDeliveryDisposition({ ...base, leaseUntil: now }, now),
          ).toBe("PENDING");
          expect(
            recoveryDeliveryDisposition(
              { ...base, leaseUntil: new Date(now.getTime() + 1) },
              now,
            ),
          ).toBe("LEASED");
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );

    // Notification-only branch
    fc.assert(
      fc.property(
        fc.boolean(),
        fc.option(boundedDateArb, { nil: null }),
        fc.option(boundedDateArb, { nil: null }),
        (notificationExists, readAt, withdrawnAt) => {
          const disp = recoveryDeliveryDisposition({
            id: "eff-2",
            actionId: "act-1",
            eventId: "evt-1",
            notificationId: "notif-1",
            deliveryId: null,
            status: null,
            category: null,
            attempts: null,
            leaseUntil: null,
            attemptId: null,
            attemptStartedAt: null,
            readAt,
            notificationExists,
            withdrawnAt,
            cancellation: null,
          });
          if (!notificationExists) expect(disp).toBe("UNKNOWN");
          else if (readAt !== null) expect(disp).toBe("OBSERVED_NOTICE");
          else if (withdrawnAt !== null) expect(disp).toBe("STOPPED");
          else expect(disp).toBe("IN_APP_VISIBLE");
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });
});

// ============================================================================
// 7. Notifications, reviewer delegation, reminders, unsubscribe, requests, announcements, messaging & policy
// ============================================================================
describe("Cluster 7: Notifications, reviewer delegation, reminders, unsubscribe, request invalidity, announcements, messaging & policy evidence (a60bc9738, 7bb2f30e1, dc5367f01, 8d74c21ac, 17abd7f99)", () => {
  it("partitions notificationCategories in notificationCategoryGroups, keeps reminders badgeLocked false, and enforces lock overrides", () => {
    const grouped = notificationCategoryGroups.flatMap((g) => g.categories);
    expect(grouped).toHaveLength(notificationCategories.length);
    expect(new Set(grouped).size).toBe(notificationCategories.length);
    expect([...grouped].sort()).toEqual([...notificationCategories].sort());

    fc.assert(
      fc.property(
        fc.constantFrom<NotificationCategory>(...notificationCategories),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        (category, badgeLocked, emailLocked, savedBadge, savedEmail) => {
          const locks = {
            [category]: { badgeLocked, emailLocked },
            reminders: { badgeLocked: true, emailLocked },
          };
          expect(notificationLockFor(locks, "reminders").badgeLocked).toBe(
            false,
          );
          expect(
            notificationLockCategories(locks).find(
              (row) => row.category === "reminders",
            )?.badgeLocked,
          ).toBe(false);

          const effective = effectiveNotificationPreference(
            {
              emailMessages: false,
              emailInfo: false,
              emailReviewRequests: false,
              emailEventReminders: false,
            },
            category,
            [
              {
                category,
                badgeEnabled: savedBadge,
                emailEnabled: savedEmail,
              },
            ],
            locks,
          );

          if (emailLocked) {
            expect(effective.emailEnabled).toBe(true);
          }
          if (badgeLocked && category !== "reminders") {
            expect(effective.badgeEnabled).toBe(true);
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("gates eligibleReviewRecipient, eligibleManagementNotificationRecipient, isCategoryPermittedForUser, and notificationCategory on recoveryVoidedAt (Issue #1165)", () => {
    const roleArb = fc.constantFrom(
      "HEAD",
      "ADMIN",
      "COORDINATOR",
      "TUTOR",
      "CREW",
      "STUDENT",
      "VIEWER",
    );
    const maybeDateArb = fc.option(
      fc.constant(new Date("2026-02-01T00:00:00Z")),
      { nil: null },
    );
    const maybeMergedArb = fc.option(safeIdArb(1, 10), { nil: null });
    const reviewEventArb = fc.constantFrom(...reviewNotificationEvents);

    fc.assert(
      fc.property(
        roleArb,
        fc.boolean(),
        maybeDateArb,
        maybeMergedArb,
        maybeDateArb,
        reviewEventArb,
        fc.constantFrom<NotificationCategory>(...notificationCategories),
        (
          role,
          canTranslate,
          suspendedAt,
          mergedIntoId,
          recoveryVoidedAt,
          event,
          category,
        ) => {
          const user = {
            role,
            canTranslate,
            suspendedAt,
            mergedIntoId,
            recoveryVoidedAt,
          };
          const inactive =
            suspendedAt !== null ||
            mergedIntoId !== null ||
            recoveryVoidedAt !== null;
          const expectedReview =
            !inactive &&
            (role === "HEAD" ||
              (role === "ADMIN" && event !== "management_head_review_pending"));
          const expectedAnyReview =
            !inactive && (role === "HEAD" || role === "ADMIN");
          const expectedManagement =
            !inactive &&
            (role === "HEAD" ||
              role === "ADMIN" ||
              role === "COORDINATOR" ||
              canTranslate);

          expect(eligibleReviewRecipient(user, event)).toBe(expectedReview);
          expect(eligibleReviewRecipient(user)).toBe(expectedAnyReview);
          expect(eligibleManagementNotificationRecipient(user)).toBe(
            expectedManagement,
          );
          expect(isCategoryPermittedForUser(user, "reviews")).toBe(
            expectedAnyReview,
          );
          expect(isCategoryPermittedForUser(user, "management")).toBe(
            expectedManagement,
          );
          if (category !== "reviews" && category !== "management") {
            expect(isCategoryPermittedForUser(user, category)).toBe(true);
          }

          const resolved = notificationCategory(event, user);
          if (inactive) {
            expect(resolved).toBe(notificationEventCategories[event]);
          } else {
            expect(resolved).toBe(
              expectedReview ? "reviews" : notificationEventCategories[event],
            );
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("excludes actor before Admin-first / Head-fallback delegation in selectManagementReviewers", () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(
          fc.record({
            id: safeIdArb(1, 10),
            role: fc.constantFrom("HEAD", "ADMIN", "COORDINATOR", "TUTOR"),
          }),
          { selector: (u) => u.id, maxLength: 10 },
        ),
        fc.boolean(),
        fc.boolean(),
        fc.integer({ min: 0, max: 9 }),
        (candidates, headOnly, allowHeadSelfReview, excludeIdx) => {
          const exclude = candidates[excludeIdx]?.id;
          const selected = selectManagementReviewers(candidates, {
            exclude,
            headOnly,
            allowHeadSelfReview,
          });

          for (const user of selected) {
            expect(user.role === "ADMIN" || user.role === "HEAD").toBe(true);
            if (headOnly) {
              expect(user.role).toBe("HEAD");
            }
            if (user.id === exclude) {
              expect(allowHeadSelfReview && user.role === "HEAD").toBe(true);
            }
          }

          const eligibleAdmins = candidates.filter(
            (u) => !headOnly && u.role === "ADMIN" && u.id !== exclude,
          );
          if (eligibleAdmins.length > 0) {
            expect(selected).toEqual(eligibleAdmins);
          } else {
            const eligibleHeads = candidates.filter(
              (u) =>
                u.role === "HEAD" &&
                (u.id !== exclude || allowHeadSelfReview),
            );
            expect(selected).toEqual(eligibleHeads);
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("strips private unlisted keys in notificationEvent and validates calendar hashes & record destinations", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(...notificationEvents),
        hexStringArb(10),
        (event, token) => {
          const payload = {
            body: `SECRET_BODY_${token}`,
            reason: `SECRET_REASON_${token}`,
            email: `secret_${token}@example.com`,
            password: `SECRET_PW_${token}`,
            note: `SECRET_NOTE_${token}`,
            unlistedCustomField: `SECRET_CUSTOM_${token}`,
          };
          const out = notificationEvent(event, payload);
          const serialized = JSON.stringify(out.context);
          expect(serialized).not.toContain(token);
          expect("body" in out.context).toBe(false);
          expect("reason" in out.context).toBe(false);
          expect("email" in out.context).toBe(false);
          expect("password" in out.context).toBe(false);
          expect("unlistedCustomField" in out.context).toBe(false);

          const inApp = notificationInAppEvent(event, payload);
          expect(JSON.stringify(inApp.context)).not.toContain(token);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    fc.assert(
      fc.property(
        isoDateKeyArb,
        fc.constantFrom("/dashboard", "/schedule", "/student"),
        safeIdArb(1, 20),
        ianaTimeZoneArb,
        (dateKey, page, recordId, timeZone) => {
          expect(schoolCalendarHashDate(`#school-calendar/${dateKey}`)).toBe(
            dateKey,
          );
          expect(schoolCalendarHashDate("#school-calendar/2025-02-30")).toBeNull();
          expect(schoolCalendarHashDate(`#other/${dateKey}`)).toBeNull();

          expect(
            isNotificationRecordDestination(
              `${page}#school-calendar/${dateKey}`,
            ),
          ).toBe(true);
          expect(
            isNotificationRecordDestination(
              `/admin/applications#application-${recordId}`,
            ),
          ).toBe(true);
          expect(
            isNotificationRecordDestination(
              `/admin/requests#request-survey-${recordId}`,
            ),
          ).toBe(true);
          // External URLs, protocol-relative, and invalid calendar dates rejected
          expect(
            isNotificationRecordDestination(
              `https://evil.example${page}#school-calendar/${dateKey}`,
            ),
          ).toBe(false);
          expect(
            isNotificationRecordDestination(
              `//evil.example/admin/applications#application-${recordId}`,
            ),
          ).toBe(false);
          expect(
            isNotificationRecordDestination(
              `${page}#school-calendar/2025-02-30`,
            ),
          ).toBe(false);

          // Valid school calendar notification context passes timezone check
          const cal = notificationEvent("school_calendar_changed", {
            schoolDate: dateKey,
            isSchoolDay: true,
            timetableWeekday: 3,
            calendarRevision: 1,
            timeZone,
            secretNote: "must-strip",
          });
          expect(cal.context.schoolDate).toBe(dateKey);
          expect("secretNote" in cal.context).toBe(false);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("enforces exact reminderIsDue window bounds and recursive PostgreSQL code detection in isReminderSourceBusy", () => {
    fc.assert(
      fc.property(
        boundedDateArb,
        fc.constantFrom(...REMINDER_LEADS),
        fc.integer({ min: -REMINDER_LATE_MS * 2, max: REMINDER_LATE_MS * 3 }),
        (startsAt, leadMinutes, offsetFromDueMs) => {
          const dueMs = startsAt.getTime() - leadMinutes * 60_000;
          const now = new Date(dueMs + offsetFromDueMs);
          const expected =
            startsAt.getTime() > now.getTime() &&
            offsetFromDueMs >= 0 &&
            offsetFromDueMs <= REMINDER_LATE_MS;
          expect(reminderIsDue(startsAt, leadMinutes, now)).toBe(expected);

          // Exact boundaries
          expect(reminderIsDue(startsAt, leadMinutes, new Date(dueMs - 1))).toBe(
            false,
          );
          expect(reminderIsDue(startsAt, leadMinutes, new Date(dueMs))).toBe(
            true,
          );
          expect(
            reminderIsDue(
              startsAt,
              leadMinutes,
              new Date(dueMs + REMINDER_LATE_MS),
            ),
          ).toBe(true);
          expect(
            reminderIsDue(
              startsAt,
              leadMinutes,
              new Date(dueMs + REMINDER_LATE_MS + 1),
            ),
          ).toBe(false);
          expect(reminderIsDue(startsAt, leadMinutes, startsAt)).toBe(false);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    fc.assert(
      fc.property(
        fc.constantFrom("55P03", "40P01", "40001", "P2034"),
        fc.array(fc.constantFrom("cause", "meta", "driverAdapterError"), {
          minLength: 0,
          maxLength: 5,
        }),
        (code, wrapperKeys) => {
          expect(isReminderSourceBusy(new ReminderSourceBusy())).toBe(true);

          let err: Record<string, unknown> = { code };
          for (const key of wrapperKeys) {
            err = { [key]: err };
          }
          expect(isReminderSourceBusy(err)).toBe(true);

          let benign: Record<string, unknown> = { code: "23505" };
          for (const key of wrapperKeys) {
            benign = { [key]: benign };
          }
          expect(isReminderSourceBusy(benign)).toBe(false);
          expect(isReminderSourceBusy(null)).toBe(false);
          expect(isReminderSourceBusy("55P03")).toBe(false);
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("fails closed on isValidUnsubscribeCategoryList and optionalEmailCategory", () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(fc.constantFrom(...notificationCategories), {
          minLength: 1,
          maxLength: notificationCategories.length,
        }),
        (validList) => {
          expect(isValidUnsubscribeCategoryList(validList)).toBe(true);
          // Duplicate fails
          const first = validList[0];
          if (first) {
            expect(
              isValidUnsubscribeCategoryList([...validList, first]),
            ).toBe(false);
          }
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );

    expect(isValidUnsubscribeCategoryList([])).toBe(false);
    expect(isValidUnsubscribeCategoryList(null)).toBe(false);

    fc.assert(
      fc.property(
        fc.oneof(
          prototypeKeyArb,
          fc.constantFrom(
            "messages",
            "review",
            "reminder",
            "info",
            "information",
            "monthly_hours",
            "security",
            "request_service",
          ),
          fc.string({ maxLength: 24 }),
        ),
        (cat) => {
          const result = optionalEmailCategory(cat);
          if (cat === "messages" || cat === "review" || cat === "reminder") {
            expect(result).toBe(cat);
          } else if (
            cat === "info" ||
            cat === "information" ||
            cat === "monthly_hours"
          ) {
            expect(result).toBe("info");
          } else {
            expect(result).toBeNull();
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("redacts private invalidity fields when privateDetails=false and enforces assertRequestProcessable", () => {
    fc.assert(
      fc.property(
        fc.option(boundedDateArb, { nil: null }),
        fc.option(safePlainTextArb(1, 20), { nil: null }),
        fc.option(safeIdArb(1, 12), { nil: null }),
        fc.option(safePlainTextArb(1, 16), { nil: null }),
        fc.integer({ min: 0, max: 50 }),
        (
          invalidatedAt,
          invalidReason,
          invalidatedById,
          invalidatedByName,
          invalidityVersion,
        ) => {
          const row = {
            invalidReason,
            invalidatedAt,
            invalidatedById,
            invalidatedByName,
            invalidityVersion,
          };

          const redacted = requestInvalidity(row, false);
          expect(redacted).toEqual({
            isInvalid: invalidatedAt !== null,
            invalidReason: null,
            invalidatedAt: null,
            invalidatedById: null,
            invalidatedByName: null,
            invalidityVersion: 0,
          });

          const full = requestInvalidity(row, true);
          expect(full.isInvalid).toBe(invalidatedAt !== null);
          expect(full.invalidReason).toBe(invalidReason);
          expect(full.invalidatedAt).toBe(invalidatedAt);
          expect(full.invalidatedById).toBe(invalidatedById);
          expect(full.invalidatedByName).toBe(invalidatedByName);
          expect(full.invalidityVersion).toBe(invalidityVersion);

          if (invalidatedAt !== null) {
            expectTrpcErrorCode(
              () => assertRequestProcessable({ invalidatedAt }),
              "PRECONDITION_FAILED",
            );
          } else {
            expect(() =>
              assertRequestProcessable({ invalidatedAt }),
            ).not.toThrow();
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("enforces excludeTutorIds dominance and exact mode=specific set difference in selectAnnouncementRecipients", () => {
    const candidateArb: fc.Arbitrary<AnnouncementCandidate> = fc.record({
      id: safeIdArb(1, 8),
      name: safePlainTextArb(1, 12),
      gradeLevel: fc.option(fc.integer({ min: 9, max: 12 }), { nil: null }),
      status: fc.constantFrom("ACTIVE", "PENDING", "OPTED_OUT"),
      subjects: fc.subarray(["Math", "Physics", "English"]),
      activeTutees: fc.integer({ min: 0, max: 4 }),
    });

    fc.assert(
      fc.property(
        fc.uniqueArray(candidateArb, { selector: (c) => c.id, maxLength: 10 }),
        fc.constantFrom("all", "filtered", "specific"),
        fc.subarray([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]),
        fc.subarray([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]),
        (candidates, mode, includeIdxs, excludeIdxs) => {
          const includeTutorIds = includeIdxs
            .map((i) => candidates[i]?.id)
            .filter((id): id is string => id !== undefined);
          const excludeTutorIds = excludeIdxs
            .map((i) => candidates[i]?.id)
            .filter((id): id is string => id !== undefined);
          const excludeSet = new Set(excludeTutorIds);
          const includeSet = new Set(includeTutorIds);

          const audience = {
            ...defaultAnnouncementAudience(),
            mode,
            includeTutorIds,
            excludeTutorIds,
          };
          const selected = selectAnnouncementRecipients(candidates, audience);
          const selectedIds = selected.map((c) => c.id);

          // Exclusion always dominates include and mode
          for (const id of selectedIds) {
            expect(excludeSet.has(id)).toBe(false);
          }

          if (mode === "specific") {
            const expected = candidates
              .filter((c) => includeSet.has(c.id) && !excludeSet.has(c.id))
              .map((c) => c.id);
            expect(selectedIds).toEqual(expected);
          } else if (mode === "all") {
            const expected = candidates
              .filter((c) => !excludeSet.has(c.id))
              .map((c) => c.id);
            expect(selectedIds).toEqual(expected);
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("maintains messaging role hierarchy and policy-evidence target namespacing, applicability, and locale fallback", () => {
    fc.assert(
      fc.property(
        fc.oneof(fc.constantFrom(...ALL_ROLES), fc.string({ maxLength: 16 })),
        (role) => {
          if (isMessageSupervisor(role)) {
            expect(isMessageManager(role)).toBe(true);
          }
          expect(defaultMessageGroups(role)).toEqual(
            isMessageManager(role) ? ["ALL_USERS"] : ["MANAGEMENT"],
          );
          expect(messageDestination(role)).toBe(
            isMessageManager(role) ? "/admin/messages" : "/messages",
          );
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );

    fc.assert(
      fc.property(
        safeIdArb(1, 14),
        safeIdArb(1, 14),
        fc.option(safeIdArb(1, 10), { nil: null }),
        fc.option(safeIdArb(1, 10), { nil: null }),
        fc.boolean(),
        fc.constantFrom(undefined, null, false, true),
        (slug, revision, studentId, tutorId, tuteeMember, tutorAccessRevoked) => {
          // Collision-free policyActionTarget for colon-free revisions
          expect(policyActionTarget("tutee-policy", revision)).toBe(revision);
          expect(policyActionTarget("tutor-policy", revision)).toBe(
            `tutor-policy:${revision}`,
          );
          expect(policyActionTarget("tutor-policy", revision)).not.toBe(
            policyActionTarget("tutee-policy", revision),
          );
          if (slug !== "tutee-policy") {
            expect(policyActionTarget(slug, revision)).toBe(
              `${slug}:${revision}`,
            );
          }

          // applicablePolicySlugs (#1300: tutorAccessRevoked omits tutor-policy while preserving tutee-policy)
          const slugs = applicablePolicySlugs({
            studentId,
            tutorId,
            tuteeMember,
            tutorAccessRevoked,
          });
          expect(slugs.includes("tutee-policy")).toBe(
            Boolean(studentId) || tuteeMember,
          );
          expect(slugs.includes("tutor-policy")).toBe(
            Boolean(tutorId && !tutorAccessRevoked),
          );
          if (tutorAccessRevoked === true) {
            expect(slugs).not.toContain("tutor-policy");
          }
          expect(new Set(slugs).size).toBe(slugs.length);
          if (slugs.length === 2) {
            expect(slugs).toEqual(["tutee-policy", "tutor-policy"]);
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    fc.assert(
      fc.property(fc.anything(), (raw) => {
        const docs = policySnapshotDocuments(raw);
        expect(Array.isArray(docs)).toBe(true);
      }),
      { numRuns: PROP_RUNS.fast },
    );

    fc.assert(
      fc.property(
        fc.uniqueArray(fc.constantFrom("en", "zh", "fr", "es"), {
          minLength: 1,
          maxLength: 4,
        }),
        fc.constantFrom("en", "zh", "fr", "es", "de"),
        (locales, requestedLocale) => {
          const docs = locales.map((locale) => ({
            locale,
            title: `Title-${locale}`,
            body: `Body-${locale}`,
            version: "1",
          }));
          const chosen = localizedSnapshot(docs, requestedLocale);
          expect(chosen).toBeDefined();
          if ((locales as readonly string[]).includes(requestedLocale)) {
            expect(chosen?.locale).toBe(requestedLocale);
          } else if (locales.includes("en")) {
            expect(chosen?.locale).toBe("en");
          } else {
            expect(chosen?.locale).toBe(locales[0]);
          }
          expect(localizedSnapshot([], requestedLocale)).toBeUndefined();
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("enforces policySlugSchema allowlist and policyBodySchema bounds without mutating Markdown whitespace", () => {
    const allowedSlugs = new Set<string>(POLICY_SLUGS);

    fc.assert(
      fc.property(fc.constantFrom(...POLICY_SLUGS), (slug) => {
        expect(policySlugSchema.parse(slug)).toBe(slug);
      }),
      { numRuns: PROP_RUNS.fast },
    );

    fc.assert(
      fc.property(
        fc.oneof(
          fc.string({ maxLength: 40 }),
          fc.constantFrom(...POLICY_SLUGS).map((slug) => ` ${slug}`),
          fc.constantFrom(...POLICY_SLUGS).map((slug) => `${slug} `),
          fc.constantFrom(...POLICY_SLUGS).map((slug) => slug.toUpperCase()),
          fc
            .constantFrom(...POLICY_SLUGS)
            .map((slug) => slug.replace("-", "_")),
        ),
        (candidate) => {
          const parsed = policySlugSchema.safeParse(candidate);
          expect(parsed.success).toBe(allowedSlugs.has(candidate));
          if (parsed.success) {
            expect(parsed.data).toBe(candidate);
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    const whitespaceArb = fc
      .array(fc.constantFrom(" ", "\t", "\n", "\r", "\u00A0"), {
        minLength: 0,
        maxLength: 32,
      })
      .map((chars) => chars.join(""));

    fc.assert(
      fc.property(whitespaceArb, (blank) => {
        expect(policyBodySchema.safeParse(blank).success).toBe(false);
      }),
      { numRuns: PROP_RUNS.standard },
    );

    fc.assert(
      fc.property(
        whitespaceArb,
        fc.string({ minLength: 1, maxLength: 200 }).filter((s) => s.trim().length > 0),
        whitespaceArb,
        (prefix, core, suffix) => {
          const body = `${prefix}${core}${suffix}`;
          const parsed = policyBodySchema.safeParse(body);
          expect(parsed.success).toBe(true);
          if (parsed.success) {
            // Preserve intentional Markdown leading/trailing indentation and newlines verbatim.
            expect(parsed.data).toBe(body);
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    fc.assert(
      fc.property(fc.integer({ min: 1, max: 512 }), (excess) => {
        const oversized = "x".repeat(MAX_POLICY_BODY_LENGTH + excess);
        expect(policyBodySchema.safeParse(oversized).success).toBe(false);
      }),
      { numRuns: PROP_RUNS.fast },
    );
  });

  // Regression invariants (#1105, #1107): canonical participant/User lock planning
  // and already-INVALID disciplinary card appeal guards.
  it("#1105 planParticipantUserLocks produces strictly sorted unique lock sets where UPDATE dominates SHARE", () => {
    fc.assert(
      fc.property(
        safeIdArb(2, 10),
        fc.array(safeIdArb(2, 10), { maxLength: 8 }),
        fc.array(safeIdArb(2, 10), { maxLength: 8 }),
        fc.array(safeIdArb(2, 10), { maxLength: 8 }),
        (actorId, rawTuteeIds, executionTuteeIds, ownerIds) => {
          const plan = planParticipantUserLocks({
            actorId,
            rawTuteeIds,
            executionTuteeIds,
            ownerIds,
          });
          // Reversed input order produces identical canonical lock plan
          const reversedPlan = planParticipantUserLocks({
            actorId,
            rawTuteeIds: [...rawTuteeIds].reverse(),
            executionTuteeIds: [...executionTuteeIds].reverse(),
            ownerIds: [...ownerIds].reverse(),
          });
          expect(plan).toEqual(reversedPlan);

          // Sorted & deduplicated
          expect(plan.tuteeIds).toEqual([...new Set(plan.tuteeIds)].sort());
          expect(plan.profileLockUserIds).toEqual(
            [...new Set(plan.profileLockUserIds)].sort(),
          );
          const rowIds = plan.userRowLocks.map((r) => r.userId);
          expect(rowIds).toEqual([...new Set(rowIds)].sort());

          // Actor always locked exactly once; UPDATE dominates SHARE whenever actor is an owner
          const ownerSet = new Set(ownerIds);
          const actorLock = plan.userRowLocks.find((r) => r.userId === actorId);
          expect(actorLock).toEqual({
            userId: actorId,
            mode: ownerSet.has(actorId) ? "UPDATE" : "SHARE",
          });
          for (const row of plan.userRowLocks) {
            expect(row.mode).toBe(ownerSet.has(row.userId) ? "UPDATE" : "SHARE");
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("#1107 / #1426 planCardAppealDecision protects already-INVALID cards and stamps staff review only on unreviewed VALID rejections", () => {
    fc.assert(
      fc.property(
        fc.constantFrom<"PENDING" | "VALID" | "INVALID">(
          "PENDING",
          "VALID",
          "INVALID",
        ),
        fc.boolean(),
        fc.option(safeIdArb(2, 12), { nil: null }),
        (reviewStatus, overturn, reviewedById) => {
          const plan = planCardAppealDecision(
            reviewStatus,
            overturn,
            reviewedById,
          );
          if (reviewStatus === "INVALID") {
            if (!overturn) {
              expect(plan.allowed).toBe(false);
              if (!plan.allowed) expect(plan.code).toBe("CONFLICT");
            } else {
              expect(plan.allowed).toBe(true);
              if (plan.allowed) {
                expect(plan.nextAppealState).toBe("UPHELD");
                expect(plan.shouldInvalidateCard).toBe(false);
                expect(plan.shouldRecordStaffReview).toBe(false);
                expect(plan.cardAlreadyInvalid).toBe(true);
                expect(plan.noticeKind).toBe("already_invalid");
              }
            }
          } else {
            expect(plan.allowed).toBe(true);
            if (plan.allowed) {
              expect(plan.cardAlreadyInvalid).toBe(false);
              expect(plan.shouldInvalidateCard).toBe(overturn);
              expect(plan.shouldRecordStaffReview).toBe(
                !overturn &&
                  reviewStatus === "VALID" &&
                  reviewedById === null,
              );
              expect(plan.nextAppealState).toBe(
                overturn ? "UPHELD" : "REJECTED",
              );
              expect(plan.noticeKind).toBe(
                overturn ? "upheld_invalidated" : "rejected_active",
              );
            }
          }
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("#1283 / #1327 approval pre-lock classifications preserve period -> identity and setting -> User canonical DAG invariants", () => {
    // Every period-identity operation (including admin.decideSessionFlag and recovery.restoreCheckpoint)
    // must also be an identity operation so approval.decide never acquires program:period without
    // username-namespace or skips canonical ordering.
    expect(isPeriodIdentityApprovalOperation("admin.decideSessionFlag")).toBe(
      true,
    );
    expect(isPeriodIdentityApprovalOperation("recovery.restoreCheckpoint")).toBe(
      true,
    );

    const expectedSettings: Record<string, string> = {
      "program.setEmailNotifications": "email-notifications-setting",
      "program.setNotificationLocks": "email-notifications-setting",
      "program.setSecondaryEmailBinding": "secondary-email-binding-setting",
      "program.setTimingSettings": "program:timing-settings",
      "program.setCaptcha": "program:captcha",
      "program.setSignupField": "signup-fields",
      "program.setSignupContactOptions": "signup-fields",
    };

    fc.assert(
      fc.property(approvalOpArb, (op) => {
        if (isPeriodIdentityApprovalOperation(op)) {
          expect(isIdentityApprovalOperation(op)).toBe(true);
        }
        const settingKey = approvalSettingLockKey(op);
        if (Object.hasOwn(expectedSettings, op)) {
          expect(settingKey).toBe(expectedSettings[op]);
          expect(isIdentityApprovalOperation(op)).toBe(true);
        } else {
          expect(settingKey).toBeNull();
        }
      }),
      { numRuns: PROP_RUNS.standard },
    );

    // Prototype keys and unknown operation names always fail closed to false / null.
    fc.assert(
      fc.property(
        fc.oneof(
          prototypeKeyArb,
          fc
            .string({ minLength: 0, maxLength: 40 })
            .filter((s) => !Object.hasOwn(APPROVAL_OPERATIONS, s)),
        ),
        (unknownOp) => {
          expect(isPeriodIdentityApprovalOperation(unknownOp)).toBe(false);
          expect(isIdentityApprovalOperation(unknownOp)).toBe(false);
          expect(approvalSettingLockKey(unknownOp)).toBeNull();
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("#1305 planAttendanceSubmissionDisciplineLocks is permutation-invariant, gates cleanly, and prevents User lock upgrades and multi-tutee lock inversions", () => {
    const tutorStatusArb = fc.constantFrom<SessionTutorStatus>(
      "PRESENT",
      "RESCHEDULED",
      "EXTRA",
      "TUTOR_ABSENT",
    );
    const tuteeStatusArb = fc.constantFrom<TuteeAttendanceStatus>(
      "PRESENT",
      "EXCUSED_ABSENT",
      "UNEXCUSED_ABSENT",
    );
    fc.assert(
      fc.property(
        safeIdArb(2, 10),
        fc.boolean(),
        tutorStatusArb,
        fc.array(
          fc.record({
            tuteeId: safeIdArb(2, 10),
            status: tuteeStatusArb,
          }),
          { maxLength: 8 },
        ),
        fc.array(
          fc.tuple(safeIdArb(2, 10), safeIdArb(2, 10)),
          { maxLength: 8 },
        ),
        fc.array(safeIdArb(2, 10), { maxLength: 8 }),
        fc.array(safeIdArb(2, 10), { maxLength: 8 }),
        (
          actorUserId,
          disciplineEnabled,
          tutorStatus,
          tutees,
          consolidationPairs,
          activePairingCoTuteeIds,
          ownerUserIds,
        ) => {
          const executionMap = new Map(consolidationPairs);
          const plan = planAttendanceSubmissionDisciplineLocks({
            actorUserId,
            disciplineEnabled,
            tutorStatus,
            tutees,
            executionIdByRawTuteeId: executionMap,
            activePairingCoTuteeIds,
            ownerUserIds,
          });
          const reversed = planAttendanceSubmissionDisciplineLocks({
            actorUserId,
            disciplineEnabled,
            tutorStatus,
            tutees: [...tutees].reverse(),
            executionIdByRawTuteeId: executionMap,
            activePairingCoTuteeIds: [...activePairingCoTuteeIds].reverse(),
            ownerUserIds: [...ownerUserIds].reverse(),
          });
          expect(plan).toEqual(reversed);

          const hasUnexcused =
            disciplineEnabled &&
            tutorStatus !== "TUTOR_ABSENT" &&
            tutees.some((row) => row.status === "UNEXCUSED_ABSENT");

          expect(plan.needsDisciplinePrelock).toBe(hasUnexcused);
          if (!hasUnexcused) {
            expect(plan.candidateAutoRedTuteeIds).toEqual([]);
            expect(plan.syncExecutionTuteeIds).toEqual([]);
            expect(plan.scopeTuteeIds).toEqual([]);
            expect(plan.profileLockUserIds).toEqual([]);
            expect(plan.userRowLocks).toEqual([
              { userId: actorUserId, mode: "SHARE" },
            ]);
            return;
          }

          // Every lock set is strictly sorted and deduplicated
          expect(plan.candidateAutoRedTuteeIds).toEqual(
            [...new Set(plan.candidateAutoRedTuteeIds)].sort(),
          );
          expect(plan.syncExecutionTuteeIds).toEqual(
            [...new Set(plan.syncExecutionTuteeIds)].sort(),
          );
          expect(plan.scopeTuteeIds).toEqual(
            [...new Set(plan.scopeTuteeIds)].sort(),
          );
          expect(plan.profileLockUserIds).toEqual(
            [...new Set(plan.profileLockUserIds)].sort(),
          );
          const rowIds = plan.userRowLocks.map((r) => r.userId);
          expect(rowIds).toEqual([...new Set(rowIds)].sort());

          // Scope covers every raw candidate, consolidated execution tutee, and active-pairing co-tutee
          const scopeSet = new Set(plan.scopeTuteeIds);
          for (const id of plan.candidateAutoRedTuteeIds) {
            expect(scopeSet.has(id)).toBe(true);
            expect(scopeSet.has(executionMap.get(id) ?? id)).toBe(true);
          }
          for (const id of plan.syncExecutionTuteeIds) {
            expect(scopeSet.has(id)).toBe(true);
          }
          for (const id of activePairingCoTuteeIds) {
            expect(scopeSet.has(id)).toBe(true);
          }

          // Actor locked once; FOR UPDATE dominates FOR SHARE when actor owns a target pairing
          const ownerSet = new Set(ownerUserIds);
          const actorLock = plan.userRowLocks.find(
            (r) => r.userId === actorUserId,
          );
          expect(actorLock).toEqual({
            userId: actorUserId,
            mode: ownerSet.has(actorUserId) ? "UPDATE" : "SHARE",
          });
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("#1373 + #1388 + #1392 + #1426 stateful fast-check model of excuse auto red-card award, revocation, staff review, rejected appeals, and legacy baselines", () => {
    interface SimCard extends AutoExcuseCardSnapshot {
      reviewStatus: "VALID" | "INVALID";
      reviewedById: string | null;
      hasRejectedAppeal: boolean;
      reason: string;
    }

    interface SimState {
      legacyCount: number;
      threshold: number;
      disciplineEnabled: boolean;
      thresholdMutated: boolean;
      nextCardSeq: number;
      /** Cohort excuse state: absent = never submitted, EXCUSED = active effective, CANCELLED = cancelled, OVERRIDDEN = tutor PRESENT/TUTOR_ABSENT. */
      excuses: Map<string, "EXCUSED" | "CANCELLED" | "OVERRIDDEN">;
      cards: SimCard[];
      /** Immutable snapshot of staff-reviewed / appeal-rejected decisions to prove #1392/#1426 never alter them. */
      staffDecisions: Map<
        string,
        {
          reviewStatus: "VALID" | "INVALID";
          reviewedById: string | null;
          hasRejectedAppeal: boolean;
        }
      >;
    }

    const effectiveCountOf = (state: SimState): number => {
      const records: TuteeExcuseCountRecord[] = [];
      for (let i = 0; i < state.legacyCount; i++) {
        records.push({ key: `block:legacy-${i}`, kind: "EXCUSED" });
      }
      for (const [excuseId, status] of state.excuses) {
        if (status === "EXCUSED") {
          records.push({ key: `cohort:${excuseId}`, kind: "EXCUSED" });
        } else if (status === "OVERRIDDEN") {
          records.push({ key: `cohort:${excuseId}`, kind: "EXCUSED" });
          records.push({ key: `cohort:${excuseId}`, kind: "OVERRIDDEN" });
        }
      }
      return countEffectiveExcusedAbsenceKeys(records).size;
    };

    const assertInvariants = (state: SimState) => {
      const effectiveCount = effectiveCountOf(state);

      // 1. #1392 / #1426: Every staff-reviewed or appeal-rejected card keeps its exact
      //    reviewStatus, reviewedById, and hasRejectedAppeal forever.
      for (const [cardId, expected] of state.staffDecisions) {
        const card = state.cards.find((c) => c.id === cardId);
        expect(card).toBeDefined();
        expect(card?.reviewStatus).toBe(expected.reviewStatus);
        expect(card?.reviewedById).toBe(expected.reviewedById);
        expect(card?.hasRejectedAppeal).toBe(expected.hasRejectedAppeal);
      }

      // 2. Milestone uniqueness: never two non-system-invalidated cards for the same milestone count.
      const seenMilestones = new Set<number>();
      for (const card of state.cards) {
        if (
          card.reviewStatus === "INVALID" &&
          !isStaffReviewedAutoExcuseCard(card)
        ) {
          continue;
        }
        const parsed = parseExcuseAutoRedCardReason(card.reason);
        expect(parsed).not.toBeNull();
        expect(seenMilestones.has(parsed!.excusedCount)).toBe(false);
        seenMilestones.add(parsed!.excusedCount);
      }

      // 3. Under constant positive threshold: no unreviewed VALID card can outlive its milestone
      //    or exceed floor(effectiveCount / threshold), and valid cards at/below effectiveCount
      //    never exceed floor(effectiveCount / threshold).
      if (!state.thresholdMutated && state.threshold > 0) {
        const unreviewedValid = state.cards.filter(
          (c) =>
            c.reviewStatus === "VALID" && !isStaffReviewedAutoExcuseCard(c),
        );
        const cap = Math.floor(effectiveCount / state.threshold);
        expect(unreviewedValid.length).toBeLessThanOrEqual(cap);
        for (const card of unreviewedValid) {
          const parsed = parseExcuseAutoRedCardReason(card.reason);
          expect(parsed!.excusedCount).toBeLessThanOrEqual(effectiveCount);
        }

        const validAtOrBelow = state.cards.filter((c) => {
          if (c.reviewStatus !== "VALID") return false;
          const parsed = parseExcuseAutoRedCardReason(c.reason);
          return parsed !== null && parsed.excusedCount <= effectiveCount;
        });
        expect(validAtOrBelow.length).toBeLessThanOrEqual(cap);

        // Lower-bound & 1-to-1 milestone accounting invariant (Round-2 audit):
        // With no legacy baseline and discipline enabled, every reached milestone <= effectiveCount
        // is backed by either a VALID card or a staff-overturned card — a staff-upheld card above
        // effectiveCount can never be double-counted to evade an earlier milestone.
        if (state.legacyCount === 0 && state.disciplineEnabled) {
          const overturnedAtOrBelow = state.cards.filter((c) => {
            if (c.reviewStatus !== "INVALID" || c.reviewedById === null) {
              return false;
            }
            const parsed = parseExcuseAutoRedCardReason(c.reason);
            return parsed !== null && parsed.excusedCount <= effectiveCount;
          });
          const allValid = state.cards.filter((c) => c.reviewStatus === "VALID");
          expect(validAtOrBelow.length + overturnedAtOrBelow.length).toBe(cap);
          expect(allValid.length).toBeGreaterThanOrEqual(
            cap - overturnedAtOrBelow.length,
          );
        }
      }
    };

    const COHORT_IDS = [
      "E1",
      "E2",
      "E3",
      "E4",
      "E5",
      "E6",
      "E7",
      "E8",
      "E9",
      "E10",
    ] as const;

    const submitExcuse = (state: SimState, excuseId: string) => {
      const currentStatus = state.excuses.get(excuseId);
      if (currentStatus === "OVERRIDDEN") return;
      const alreadyEffective = currentStatus === "EXCUSED";
      const prev = alreadyEffective
        ? effectiveCountOf(state) - 1
        : effectiveCountOf(state);

      const nonSystemInvalidated = state.cards.filter(
        (c) => c.reviewStatus !== "INVALID" || c.reviewedById !== null,
      );
      const plan = planExcuseAutoRedCard({
        previousExcusedCount: prev,
        threshold: state.threshold,
        disciplineEnabled: state.disciplineEnabled,
        alreadyEffective,
        existingAutoExcuseCards: nonSystemInvalidated,
      });

      // Summary preview invariant: excusesUntilNextRedCard === 1 iff a non-edit submission awards.
      if (!state.disciplineEnabled || state.threshold <= 0) {
        expect(plan.shouldAwardRedCard).toBe(false);
        expect(plan.excusesUntilNextRedCard).toBeNull();
      } else if (alreadyEffective) {
        expect(plan.shouldAwardRedCard).toBe(false);
      } else {
        expect(plan.excusesUntilNextRedCard === 1).toBe(plan.shouldAwardRedCard);
      }

      // #1373 liveness invariant: crossing an uncovered milestone with room under cap MUST award,
      // even when re-submitting an excuseId that already holds a card from an earlier milestone.
      if (!alreadyEffective && state.disciplineEnabled && state.threshold > 0) {
        const next = prev + 1;
        const crossed =
          Math.floor(next / state.threshold) >
          Math.floor(prev / state.threshold);
        const activeSlotsAtNext = nonSystemInvalidated.filter((c) => {
          if (c.reviewStatus === "INVALID") return false;
          const parsedCount =
            parseExcuseAutoRedCardReason(c.reason)?.excusedCount ?? null;
          return (
            parsedCount === null ||
            parsedCount <= next ||
            parsedCount % state.threshold !== 0
          );
        }).length;
        const coveredAtNext = nonSystemInvalidated.some(
          (c) => parseExcuseAutoRedCardReason(c.reason)?.excusedCount === next,
        );
        const expectedAward =
          crossed &&
          !coveredAtNext &&
          activeSlotsAtNext < Math.floor(next / state.threshold);
        expect(plan.shouldAwardRedCard).toBe(expectedAward);
      }

      state.excuses.set(excuseId, "EXCUSED");
      if (plan.shouldAwardRedCard) {
        state.nextCardSeq += 1;
        state.cards.push({
          id: `card-${state.nextCardSeq}`,
          excuseId,
          reviewStatus: "VALID",
          reviewedById: null,
          hasRejectedAppeal: false,
          reason: formatExcuseAutoRedCardReason(
            plan.nextExcusedCount,
            state.threshold,
          ),
          createdAt: new Date(Date.UTC(2026, 9, 1, 0, state.nextCardSeq)),
        });
        // Awarding must never push active cards occupying slots <= next (or off-grid) above floor(next / threshold).
        const activeSlotsAfter = state.cards.filter((c) => {
          if (c.reviewStatus !== "VALID") return false;
          const parsedCount =
            parseExcuseAutoRedCardReason(c.reason)?.excusedCount ?? null;
          return (
            parsedCount === null ||
            parsedCount <= plan.nextExcusedCount ||
            parsedCount % state.threshold !== 0
          );
        }).length;
        expect(activeSlotsAfter).toBeLessThanOrEqual(
          Math.floor(plan.nextExcusedCount / state.threshold),
        );
      }
      assertInvariants(state);
    };

    const revokeExcuse = (
      state: SimState,
      excuseId: string,
      newStatus: "CANCELLED" | "OVERRIDDEN",
    ) => {
      if (state.excuses.get(excuseId) !== "EXCUSED") return;
      state.excuses.set(excuseId, newStatus);
      const remaining = effectiveCountOf(state);
      const unreviewedValid = state.cards.filter(
        (c) => c.reviewStatus === "VALID" && !isStaffReviewedAutoExcuseCard(c),
      );
      const staffReviewedValid = state.cards
        .filter(
          (c) => c.reviewStatus === "VALID" && isStaffReviewedAutoExcuseCard(c),
        )
        .map((c) => ({ reason: c.reason }));

      const toRevoke = selectAutoExcuseCardsToInvalidateOnRevocation({
        remainingExcusedCount: remaining,
        threshold: state.threshold,
        validAutoExcuseCards: unreviewedValid,
        staffReviewedValidCards: staffReviewedValid,
        revokedExcuseId: excuseId,
      });

      // Defense-in-depth check: passing mixed cards (including historical reviewedById === null
      // with hasRejectedAppeal === true) yields the exact same revocation IDs.
      const toRevokeFromMixed = selectAutoExcuseCardsToInvalidateOnRevocation({
        remainingExcusedCount: remaining,
        threshold: state.threshold,
        validAutoExcuseCards: state.cards,
        revokedExcuseId: excuseId,
      });
      expect([...toRevokeFromMixed].sort()).toEqual([...toRevoke].sort());

      const revokeSet = new Set(toRevoke);
      for (const card of state.cards) {
        if (!revokeSet.has(card.id)) continue;
        // #1392 / #1426: must NEVER select a staff-reviewed, appeal-rejected, or already-INVALID card.
        expect(card.reviewStatus).toBe("VALID");
        expect(card.reviewedById).toBeNull();
        expect(card.hasRejectedAppeal).toBe(false);
        card.reviewStatus = "INVALID";
      }
      assertInvariants(state);
    };

    type Cmd = fc.Command<SimState, SimState>;

    class SubmitCmd implements Cmd {
      constructor(readonly excuseId: string) {}
      check = (s: Readonly<SimState>) => s.excuses.get(this.excuseId) !== "OVERRIDDEN";
      run = (m: SimState) => submitExcuse(m, this.excuseId);
      toString = () => `Submit(${this.excuseId})`;
    }

    class EditCmd implements Cmd {
      constructor(readonly excuseId: string) {}
      check = (s: Readonly<SimState>) => s.excuses.get(this.excuseId) === "EXCUSED";
      run = (m: SimState) => submitExcuse(m, this.excuseId);
      toString = () => `Edit(${this.excuseId})`;
    }

    class CancelCmd implements Cmd {
      constructor(readonly excuseId: string) {}
      check = (s: Readonly<SimState>) => s.excuses.get(this.excuseId) === "EXCUSED";
      run = (m: SimState) => revokeExcuse(m, this.excuseId, "CANCELLED");
      toString = () => `Cancel(${this.excuseId})`;
    }

    class TutorOverrideCmd implements Cmd {
      constructor(readonly excuseId: string) {}
      check = (s: Readonly<SimState>) => s.excuses.get(this.excuseId) === "EXCUSED";
      run = (m: SimState) => revokeExcuse(m, this.excuseId, "OVERRIDDEN");
      toString = () => `TutorOverride(${this.excuseId})`;
    }

    class StaffReviewCmd implements Cmd {
      constructor(
        readonly cardIndex: number,
        readonly decision: "UPHOLD" | "OVERTURN",
      ) {}
      check = (s: Readonly<SimState>) =>
        s.cards.some(
          (c) =>
            c.reviewStatus === "VALID" && !isStaffReviewedAutoExcuseCard(c),
        );
      run = (m: SimState) => {
        const candidates = m.cards.filter(
          (c) =>
            c.reviewStatus === "VALID" && !isStaffReviewedAutoExcuseCard(c),
        );
        const target = candidates[this.cardIndex % candidates.length];
        if (!target) return;
        target.reviewedById = "admin-staff";
        target.reviewStatus = this.decision === "UPHOLD" ? "VALID" : "INVALID";
        m.staffDecisions.set(target.id, {
          reviewStatus: target.reviewStatus,
          reviewedById: "admin-staff",
          hasRejectedAppeal: target.hasRejectedAppeal,
        });
        assertInvariants(m);
      };
      toString = () => `StaffReview(${this.decision}#${this.cardIndex})`;
    }

    class AppealRejectCmd implements Cmd {
      constructor(
        readonly cardIndex: number,
        readonly historicalPreFix: boolean,
      ) {}
      check = (s: Readonly<SimState>) =>
        s.cards.some(
          (c) =>
            c.reviewStatus === "VALID" && !isStaffReviewedAutoExcuseCard(c),
        );
      run = (m: SimState) => {
        const candidates = m.cards.filter(
          (c) =>
            c.reviewStatus === "VALID" && !isStaffReviewedAutoExcuseCard(c),
        );
        const target = candidates[this.cardIndex % candidates.length];
        if (!target) return;
        const plan = planCardAppealDecision(
          target.reviewStatus,
          false,
          target.reviewedById,
        );
        expect(plan.allowed).toBe(true);
        if (!plan.allowed) return;
        expect(plan.shouldRecordStaffReview).toBe(true);
        target.hasRejectedAppeal = true;
        if (!this.historicalPreFix) {
          target.reviewedById = "admin-appeal-reviewer";
        }
        m.staffDecisions.set(target.id, {
          reviewStatus: target.reviewStatus,
          reviewedById: target.reviewedById,
          hasRejectedAppeal: true,
        });
        assertInvariants(m);
      };
      toString = () =>
        `AppealReject(${this.historicalPreFix ? "historical" : "stamped"}#${this.cardIndex})`;
    }

    class ChangeThresholdCmd implements Cmd {
      constructor(readonly nextThreshold: number) {}
      check = () => true;
      run = (m: SimState) => {
        if (m.threshold !== this.nextThreshold) {
          m.threshold = this.nextThreshold;
          m.thresholdMutated = true;
        }
        assertInvariants(m);
      };
      toString = () => `ChangeThreshold(${this.nextThreshold})`;
    }

    const excuseIdArb = fc.constantFrom(...COHORT_IDS);
    const baseCommandsArb = [
      excuseIdArb.map((id) => new SubmitCmd(id)),
      excuseIdArb.map((id) => new EditCmd(id)),
      excuseIdArb.map((id) => new CancelCmd(id)),
      excuseIdArb.map((id) => new TutorOverrideCmd(id)),
      fc
        .tuple(
          fc.integer({ min: 0, max: 10 }),
          fc.constantFrom<"UPHOLD" | "OVERTURN">("UPHOLD", "OVERTURN"),
        )
        .map(([idx, decision]) => new StaffReviewCmd(idx, decision)),
      fc
        .tuple(fc.integer({ min: 0, max: 10 }), fc.boolean())
        .map(([idx, historicalPreFix]) => new AppealRejectCmd(idx, historicalPreFix)),
    ];

    // Constant-threshold stateful runs (verifies full cap, 1-to-1 lower-bound milestone
    // accounting, milestone uniqueness, #1373 liveness, #1388 out-of-order revocation with
    // legacy/overturned baselines, and #1392 immutability).
    fc.assert(
      fc.property(
        fc.constantFrom(0, 0, 0, 1, 2, 3, 6),
        fc.integer({ min: 1, max: 4 }),
        fc.constantFrom(true, true, true, false),
        fc.commands(baseCommandsArb, { maxCommands: 35 }),
        (legacyCount, threshold, disciplineEnabled, cmds) => {
          const state: SimState = {
            legacyCount,
            threshold,
            disciplineEnabled,
            thresholdMutated: false,
            nextCardSeq: 0,
            excuses: new Map(),
            cards: [],
            staffDecisions: new Map(),
          };
          fc.modelRun(() => ({ model: state, real: state }), cmds);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    // Dynamic-threshold stateful runs (including disabling threshold=0 and raising/lowering).
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 5 }),
        fc.integer({ min: 0, max: 5 }),
        fc.commands(
          [
            ...baseCommandsArb,
            fc.integer({ min: 0, max: 5 }).map((t) => new ChangeThresholdCmd(t)),
          ],
          { maxCommands: 25 },
        ),
        (legacyCount, threshold, cmds) => {
          const state: SimState = {
            legacyCount,
            threshold,
            disciplineEnabled: true,
            thresholdMutated: false,
            nextCardSeq: 0,
            excuses: new Map(),
            cards: [],
            staffDecisions: new Map(),
          };
          fc.modelRun(() => ({ model: state, real: state }), cmds);
        },
      ),
      { numRuns: PROP_RUNS.fast },
    );
  });

  it("enforces canonical two-phase tutee lock ordering and sorted deduplicated execution targets (#1460, #1425)", () => {
    const idArb = safeIdArb(1, 14);
    const maybeEmptyIdArb = fc.oneof(idArb, fc.constant(""));
    const emailArb = fc
      .tuple(safeIdArb(1, 8), safeIdArb(1, 6))
      .map(([local, domain]) => `${local}@${domain}.test`);
    const surveyArb = fc.record({
      tuteeId: maybeEmptyIdArb,
      id: idArb,
      email: emailArb,
    });

    fc.assert(
      fc.property(
        fc.array(maybeEmptyIdArb, { maxLength: 16 }),
        fc.array(surveyArb, { maxLength: 16 }),
        (rawTuteeIds, rawSurveys) => {
          const plan = planTwoPhaseTuteeLocks(rawTuteeIds, rawSurveys);
          const expectedTuteeIds = [
            ...new Set(rawTuteeIds.filter((id) => id.length > 0)),
          ].sort();
          expect(plan.tuteeIds).toEqual(expectedTuteeIds);
          expect(plan.tuteeIds).not.toContain("");

          // Phase 2 tuteeIds are strictly ascending and unique.
          for (let i = 1; i < plan.tuteeIds.length; i++) {
            expect(plan.tuteeIds[i - 1]! < plan.tuteeIds[i]!).toBe(true);
          }

          // Phase 1 surveys belong exclusively to requested non-empty tutees, have unique survey IDs,
          // and are strictly ascending by (email, id, tuteeId) in UTF-16 code-unit order.
          const tuteeSet = new Set(plan.tuteeIds);
          const seenSurveyIds = new Set<string>();
          for (let i = 0; i < plan.surveys.length; i++) {
            const cur = plan.surveys[i]!;
            expect(cur.tuteeId.length).toBeGreaterThan(0);
            expect(tuteeSet.has(cur.tuteeId)).toBe(true);
            expect(seenSurveyIds.has(cur.id)).toBe(false);
            seenSurveyIds.add(cur.id);
            if (i > 0) {
              const prev = plan.surveys[i - 1]!;
              const ordered =
                prev.email < cur.email ||
                (prev.email === cur.email && prev.id < cur.id) ||
                (prev.email === cur.email &&
                  prev.id === cur.id &&
                  prev.tuteeId < cur.tuteeId);
              expect(ordered).toBe(true);
            }
          }

          // Permutation invariance: reversed input order produces the exact same lock plan.
          const reversedPlan = planTwoPhaseTuteeLocks(
            [...rawTuteeIds].reverse(),
            [...rawSurveys].reverse(),
          );
          expect(reversedPlan).toEqual(plan);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );

    // Explicit regression pin: empty tuteeId "" is filtered out and never locks a blank tutee/survey.
    expect(
      planTwoPhaseTuteeLocks(
        ["", "tutee-b", "", "tutee-a"],
        [
          { tuteeId: "", id: "survey-empty", email: "a@empty.test" },
          { tuteeId: "tutee-b", id: "survey-b", email: "b@example.test" },
        ],
      ),
    ).toEqual({
      surveys: [{ tuteeId: "tutee-b", id: "survey-b", email: "b@example.test" }],
      tuteeIds: ["tutee-a", "tutee-b"],
    });

    fc.assert(
      fc.property(
        fc.array(idArb, { maxLength: 16 }),
        fc.array(fc.tuple(idArb, idArb), { maxLength: 12 }),
        (rawTuteeIds, mappingPairs) => {
          const executionByRaw = new Map<string, string>(mappingPairs);
          const planned = planCanonicalExecutionTargets(
            rawTuteeIds,
            executionByRaw,
          );
          const expected = [
            ...new Set(
              rawTuteeIds.map((id) => executionByRaw.get(id) ?? id),
            ),
          ].sort();
          expect(planned).toEqual(expected);
          for (let i = 1; i < planned.length; i++) {
            expect(planned[i - 1]! < planned[i]!).toBe(true);
          }
          expect(
            planCanonicalExecutionTargets(
              [...rawTuteeIds].reverse(),
              executionByRaw,
            ),
          ).toEqual(planned);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });
});

// ============================================================================
// Initial tutor application reversal dependent-table reconciliation & lock DAG (#1444)
// ============================================================================
describe("Initial tutor application reversal reconciliation & lock-DAG invariants (#1444)", () => {
  const compareLex = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

  const isStrictlySortedUnique = (values: readonly string[]) => {
    for (let i = 1; i < values.length; i++) {
      if (compareLex(values[i - 1]!, values[i]!) >= 0) return false;
    }
    return true;
  };

  it("planApplicationReversalLocks deduplicates, excludes initialApplicationId, sorts canonically, and is idempotent", () => {
    const idListArb = fc.array(safeIdArb(1, 12), { maxLength: 10 });
    const surveyArb = fc.record({
      id: safeIdArb(1, 10),
      email: fc.constantFrom(
        "alpha@example.test",
        "beta@example.test",
        "gamma@example.test",
        "delta@example.test",
      ),
    });

    fc.assert(
      fc.property(
        safeIdArb(1, 12),
        idListArb,
        idListArb,
        fc.array(surveyArb, { maxLength: 10 }),
        idListArb,
        idListArb,
        idListArb,
        (
          initialApplicationId,
          rawQualIds,
          tutorIds,
          surveys,
          legacyReviewTuteeIds,
          tuteeIds,
          executionTuteeIds,
        ) => {
          // Inject initialApplicationId into qualificationApplicationIds to verify exclusion.
          const qualificationApplicationIds = [
            ...rawQualIds,
            initialApplicationId,
          ];
          const plan = planApplicationReversalLocks({
            initialApplicationId,
            qualificationApplicationIds,
            tutorIds,
            surveys,
            legacyReviewTuteeIds,
            tuteeIds,
            executionTuteeIds,
          });

          expect(plan.qualificationApplicationIds).not.toContain(
            initialApplicationId,
          );
          expect(isStrictlySortedUnique(plan.qualificationApplicationIds)).toBe(
            true,
          );
          expect(isStrictlySortedUnique(plan.tutorIds)).toBe(true);
          expect(isStrictlySortedUnique(plan.legacyReviewTuteeIds)).toBe(true);
          expect(isStrictlySortedUnique(plan.tuteeIds)).toBe(true);
          expect(isStrictlySortedUnique(plan.executionTuteeIds)).toBe(true);

          // Surveys must be deduplicated by id and ordered strictly by (email asc, id asc).
          const seenSurveyIds = new Set<string>();
          for (let i = 0; i < plan.surveys.length; i++) {
            const cur = plan.surveys[i]!;
            expect(seenSurveyIds.has(cur.id)).toBe(false);
            seenSurveyIds.add(cur.id);
            if (i > 0) {
              const prev = plan.surveys[i - 1]!;
              const cmp =
                compareLex(prev.email, cur.email) ||
                compareLex(prev.id, cur.id);
              expect(cmp).toBeLessThan(0);
            }
          }

          // Strict idempotence.
          const again = planApplicationReversalLocks({
            initialApplicationId,
            ...plan,
          });
          expect(again).toEqual(plan);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("reconciles all five dependent tables atomically in canonical lock-DAG order and is idempotent across arbitrary multi-tutor reversal graphs (#1444)", async () => {
    type PairingRow = {
      id: string;
      tutorId: string;
      activeTerm: boolean;
      groupId: string | null;
      scheduleConfirmed: boolean;
      roomId: string | null;
    };
    type LinkRow = { pairingId: string; tuteeId: string };
    type ExecRow = {
      surveyId: string;
      pairingId: string;
      tuteeId: string;
      sourceTuteeId: string;
      revision: number;
      releasedAt: Date | null;
    };
    type ContRow = {
      id: string;
      surveyId: string;
      tuteeId: string;
      targetPairingId: string | null;
      status: "ASSIGNED" | "UNASSIGNED" | "RELEASED";
      reason: string | null;
      releasedAt: Date | null;
    };
    type ReviewRow = {
      id: string;
      surveyId: string | null;
      legacyTuteeId: string | null;
      pairingId: string | null;
      kind: "SCHEDULE_CONFLICT" | "SUBJECT_DROP" | "STUDENT_ABORT";
      state: "PENDING" | "APPROVED" | "DENIED" | "RECALLED";
      resolvedAt: Date | null;
      resolvedByUserId: string | null;
    };
    type StatusReqRow = {
      id: string;
      tutorId: string;
      kind: "OPT_OUT" | "REENTRY";
      state: "PENDING" | "APPROVED" | "DENIED" | "RECALLED";
      resolvedAt: Date | null;
      resolvedById: string | null;
      resolvedByName: string | null;
    };
    type QualAppRow = {
      id: string;
      type: "INITIAL" | "ADDITIONAL_SUBJECT" | "HIGHER_LEVEL";
      requestedTutorId: string | null;
      status: "PENDING" | "INTERVIEW" | "ACCEPTED" | "REJECTED" | "RECALLED";
      decidedAt: Date | null;
      decisionComment: string | null;
      qualificationDecidedById: string | null;
      qualificationSnapshot: unknown;
    };

    const REVERSED_TUTORS = ["tutor-a", "tutor-b"] as const;
    const SURVIVING_TUTOR = "tutor-keep";
    const ALL_TUTORS = [...REVERSED_TUTORS, SURVIVING_TUTOR] as const;
    const ALL_TUTEES = ["tutee-a", "tutee-b", "tutee-c", "tutee-d"] as const;
    const SURVEYS = [
      { id: "survey-1", email: "c@example.test" },
      { id: "survey-2", email: "a@example.test" },
      { id: "survey-3", email: "b@example.test" },
    ] as const;

    const scenarioArb = fc.record({
      hasIssuer: fc.boolean(),
      reversedTutorMask: fc.constantFrom<readonly string[]>(
        ["tutor-a"],
        ["tutor-b"],
        ["tutor-b", "tutor-a"],
      ),
      // Active/inactive pairings across reversed & surviving tutors, plus optional transfer chain.
      pairings: fc.uniqueArray(
        fc.record({
          id: fc.constantFrom("p-1", "p-2", "p-3", "p-4", "p-5"),
          tutorId: fc.constantFrom(...ALL_TUTORS),
          activeTerm: fc.boolean(),
          scheduleConfirmed: fc.boolean(),
          hasRoom: fc.boolean(),
          tuteeIds: fc.uniqueArray(fc.constantFrom(...ALL_TUTEES), {
            minLength: 0,
            maxLength: 2,
          }),
        }),
        { selector: (row) => row.id, minLength: 1, maxLength: 5 },
      ),
      // Optional successor pair: index 0 -> index 1 when >= 2 pairings exist.
      hasSuccessorEdge: fc.boolean(),
      execSpecs: fc.uniqueArray(
        fc.record({
          surveyId: fc.constantFrom(...SURVEYS.map((s) => s.id)),
          pairingIdx: fc.integer({ min: 0, max: 4 }),
          tuteeId: fc.constantFrom(...ALL_TUTEES),
          sourceTuteeId: fc.constantFrom(...ALL_TUTEES),
          alreadyReleased: fc.boolean(),
        }),
        {
          selector: (row) => `${row.surveyId}:${row.pairingIdx}`,
          maxLength: 6,
        },
      ),
      contSpecs: fc.array(
        fc.record({
          surveyId: fc.constantFrom(...SURVEYS.map((s) => s.id)),
          tuteeId: fc.constantFrom(...ALL_TUTEES),
          pairingIdx: fc.option(fc.integer({ min: 0, max: 4 }), { nil: null }),
          status: fc.constantFrom<"ASSIGNED" | "UNASSIGNED" | "RELEASED">(
            "ASSIGNED",
            "UNASSIGNED",
            "RELEASED",
          ),
        }),
        { maxLength: 5 },
      ),
      reviewSpecs: fc.array(
        fc.record({
          backedBySurvey: fc.boolean(),
          surveyId: fc.constantFrom(...SURVEYS.map((s) => s.id)),
          legacyTuteeId: fc.constantFrom("legacy-z", "legacy-a"),
          pairingIdx: fc.option(fc.integer({ min: 0, max: 4 }), { nil: null }),
          kind: fc.constantFrom<
            "SCHEDULE_CONFLICT" | "SUBJECT_DROP" | "STUDENT_ABORT"
          >("SCHEDULE_CONFLICT", "SUBJECT_DROP", "STUDENT_ABORT"),
          state: fc.constantFrom<"PENDING" | "APPROVED" | "DENIED" | "RECALLED">(
            "PENDING",
            "APPROVED",
            "DENIED",
            "RECALLED",
          ),
        }),
        { maxLength: 6 },
      ),
      statusReqSpecs: fc.array(
        fc.record({
          tutorId: fc.constantFrom(...ALL_TUTORS),
          kind: fc.constantFrom<"OPT_OUT" | "REENTRY">("OPT_OUT", "REENTRY"),
          state: fc.constantFrom<"PENDING" | "APPROVED" | "DENIED" | "RECALLED">(
            "PENDING",
            "APPROVED",
            "DENIED",
            "RECALLED",
          ),
        }),
        { maxLength: 5 },
      ),
      qualAppSpecs: fc.array(
        fc.record({
          type: fc.constantFrom<
            "INITIAL" | "ADDITIONAL_SUBJECT" | "HIGHER_LEVEL"
          >("INITIAL", "ADDITIONAL_SUBJECT", "HIGHER_LEVEL"),
          requestedTutorId: fc.constantFrom(...ALL_TUTORS),
          status: fc.constantFrom<
            "PENDING" | "INTERVIEW" | "ACCEPTED" | "REJECTED" | "RECALLED"
          >("PENDING", "INTERVIEW", "ACCEPTED", "REJECTED", "RECALLED"),
        }),
        { maxLength: 6 },
      ),
    });

    await fc.assert(
      fc.asyncProperty(scenarioArb, async (scenario) => {
        const reversedTutorSet = new Set(scenario.reversedTutorMask);
        const initialAppId = "app-init-prop";
        const promotedTutorId = scenario.reversedTutorMask[0]!;
        const grantTutorIds = scenario.reversedTutorMask.slice(1);
        const issuer = scenario.hasIssuer
          ? { id: "admin-actor", name: "Admin Actor" }
          : undefined;

        const pairings: PairingRow[] = scenario.pairings.map((p) => ({
          id: p.id,
          tutorId: p.tutorId,
          activeTerm: p.activeTerm,
          groupId: null,
          scheduleConfirmed: p.scheduleConfirmed,
          roomId: p.hasRoom ? `room-${p.id}` : null,
        }));
        const links: LinkRow[] = scenario.pairings.flatMap((p) =>
          p.tuteeIds.map((tuteeId) => ({ pairingId: p.id, tuteeId })),
        );
        const successors: Array<{
          sourcePairingId: string;
          targetPairingId: string;
        }> =
          scenario.hasSuccessorEdge && pairings.length >= 2
            ? [
                {
                  sourcePairingId: pairings[0]!.id,
                  targetPairingId: pairings[1]!.id,
                },
              ]
            : [];
        const pairingByIdx = (idx: number) =>
          pairings[idx % pairings.length]!.id;

        const execRows: ExecRow[] = [];
        const execKeys = new Set<string>();
        for (const spec of scenario.execSpecs) {
          const pairingId = pairingByIdx(spec.pairingIdx);
          const key = `${spec.surveyId}:${pairingId}`;
          if (execKeys.has(key)) continue;
          execKeys.add(key);
          execRows.push({
            surveyId: spec.surveyId,
            pairingId,
            tuteeId: spec.tuteeId,
            sourceTuteeId: spec.sourceTuteeId,
            revision: 1,
            releasedAt: spec.alreadyReleased
              ? new Date("2026-01-01T00:00:00Z")
              : null,
          });
        }
        const contRows: ContRow[] = scenario.contSpecs.map((spec, idx) => ({
          id: `cont-${String(scenario.contSpecs.length - idx).padStart(2, "0")}`,
          surveyId: spec.surveyId,
          tuteeId: spec.tuteeId,
          targetPairingId:
            spec.pairingIdx === null ? null : pairingByIdx(spec.pairingIdx),
          status: spec.status,
          reason: spec.status === "RELEASED" ? "SOURCE_CHANGED" : null,
          releasedAt:
            spec.status === "RELEASED"
              ? new Date("2026-01-02T00:00:00Z")
              : null,
        }));
        const reviewRows: ReviewRow[] = scenario.reviewSpecs.map((spec, idx) => ({
          id: `rev-${String(scenario.reviewSpecs.length - idx).padStart(2, "0")}`,
          surveyId: spec.backedBySurvey ? spec.surveyId : null,
          legacyTuteeId: spec.backedBySurvey ? null : spec.legacyTuteeId,
          pairingId:
            spec.kind === "STUDENT_ABORT" || spec.pairingIdx === null
              ? null
              : pairingByIdx(spec.pairingIdx),
          kind: spec.kind,
          state: spec.state,
          resolvedAt:
            spec.state === "PENDING" ? null : new Date("2026-01-03T00:00:00Z"),
          resolvedByUserId: spec.state === "PENDING" ? null : "prior-reviewer",
        }));
        const statusReqRows: StatusReqRow[] = scenario.statusReqSpecs.map(
          (spec, idx) => ({
            id: `status-${idx}`,
            tutorId: spec.tutorId,
            kind: spec.kind,
            state: spec.state,
            resolvedAt:
              spec.state === "PENDING"
                ? null
                : new Date("2026-01-04T00:00:00Z"),
            resolvedById: spec.state === "PENDING" ? null : "prior-reviewer",
            resolvedByName: spec.state === "PENDING" ? null : "Prior Reviewer",
          }),
        );
        const qualAppRows: QualAppRow[] = scenario.qualAppSpecs.map(
          (spec, idx) => ({
            id: `qual-${String(scenario.qualAppSpecs.length - idx).padStart(2, "0")}`,
            type: spec.type,
            requestedTutorId: spec.requestedTutorId,
            status: spec.status,
            decidedAt:
              spec.status === "PENDING" || spec.status === "INTERVIEW"
                ? null
                : new Date("2026-01-05T00:00:00Z"),
            decisionComment:
              spec.status === "PENDING" || spec.status === "INTERVIEW"
                ? null
                : "Prior decision",
            qualificationDecidedById:
              spec.status === "PENDING" || spec.status === "INTERVIEW"
                ? null
                : "prior-reviewer",
            qualificationSnapshot:
              spec.status === "ACCEPTED" ? [{ id: "math", name: "Math" }] : null,
          }),
        );
        const tutorStatus = new Map<string, string>(
          ALL_TUTORS.map((id) => [id, "ACTIVE"]),
        );

        const events: string[] = [];
        const recordLock = (key: string) => events.push(`lock:${key}`);
        const recordWrite = (tag: string) => events.push(`write:${tag}`);

        const buildTx = () =>
          ({
            $executeRaw: async (
              strings: TemplateStringsArray,
              ...values: unknown[]
            ) => {
              const sql = strings.join("?");
              if (sql.includes("pg_advisory_xact_lock")) {
                recordLock(String(values[0]));
              }
              return 1;
            },
            $queryRaw: async () => [],
            importedRecordProvenance: {
              findFirst: async () => null,
              findMany: async () => [],
            },
            registrationCode: {
              findMany: async () =>
                grantTutorIds.map((tutorId) => ({ tutorId })),
              updateMany: async () => ({ count: 0 }),
            },
            tutorApplication: {
              findUniqueOrThrow: async () => ({
                id: initialAppId,
                type: "INITIAL",
                status: "REJECTED",
                email: "applicant@example.test",
                promotedTutorId,
                invalidatedAt: null,
              }),
              count: async () => 0,
              findMany: async (args: {
                where: {
                  requestedTutorId: { in: string[] };
                  type: { not: string };
                  status: { in: string[] };
                };
              }) => {
                const tutorIn = new Set(args.where.requestedTutorId.in);
                const statusIn = new Set(args.where.status.in);
                return qualAppRows
                  .filter(
                    (row) =>
                      row.requestedTutorId !== null &&
                      tutorIn.has(row.requestedTutorId) &&
                      row.type !== args.where.type.not &&
                      statusIn.has(row.status),
                  )
                  .map((row) => ({ id: row.id }))
                  .sort((a, b) => compareLex(a.id, b.id));
              },
              updateMany: async (args: {
                where: { id: { in: string[] }; status: { in: string[] } };
                data: {
                  status: QualAppRow["status"];
                  decidedAt: Date;
                  decisionComment: string;
                  qualificationDecidedById: string;
                  qualificationSnapshot: unknown;
                };
              }) => {
                recordWrite("tutorApplication.qual");
                const ids = new Set(args.where.id.in);
                const statuses = new Set(args.where.status.in);
                let count = 0;
                for (const row of qualAppRows) {
                  if (ids.has(row.id) && statuses.has(row.status)) {
                    row.status = args.data.status;
                    row.decidedAt = args.data.decidedAt;
                    row.decisionComment = args.data.decisionComment;
                    row.qualificationDecidedById =
                      args.data.qualificationDecidedById;
                    row.qualificationSnapshot = args.data.qualificationSnapshot;
                    count++;
                  }
                }
                return { count };
              },
            },
            tutor: {
              update: async (args: {
                where: { id: string };
                data: { status: string };
              }) => {
                recordWrite(`tutor:${args.where.id}`);
                tutorStatus.set(args.where.id, args.data.status);
                return { id: args.where.id, status: args.data.status };
              },
            },
            pairingExecutionSuccessor: {
              findMany: async (args?: {
                where?: {
                  sourcePairingId?: { in: string[] };
                  targetPairingId?: { in: string[] };
                };
              }) => {
                if (args?.where?.targetPairingId?.in) {
                  const targets = new Set(args.where.targetPairingId.in);
                  return successors
                    .filter((s) => targets.has(s.targetPairingId))
                    .map((s) => ({ sourcePairingId: s.sourcePairingId }));
                }
                if (args?.where?.sourcePairingId?.in) {
                  const sources = new Set(args.where.sourcePairingId.in);
                  return successors
                    .filter((s) => sources.has(s.sourcePairingId))
                    .map((s) => ({ sourcePairingId: s.sourcePairingId }));
                }
                return successors.map((s) => ({
                  sourcePairingId: s.sourcePairingId,
                }));
              },
            },
            pairingTutee: {
              findMany: async (args: {
                where: {
                  pairing: {
                    tutorId: string;
                    id?: { notIn: string[] };
                    term: { active: boolean };
                  };
                };
              }) => {
                const excluded = new Set(args.where.pairing.id?.notIn ?? []);
                return links.filter((link) => {
                  const pairing = pairings.find((p) => p.id === link.pairingId);
                  return (
                    pairing?.tutorId === args.where.pairing.tutorId &&
                    pairing.activeTerm === args.where.pairing.term.active &&
                    !excluded.has(pairing.id)
                  );
                });
              },
              deleteMany: async (args: {
                where: { pairingId: { in: string[] } };
              }) => {
                recordWrite("pairingTutee.deleteMany");
                const toRemove = new Set(args.where.pairingId.in);
                let count = 0;
                for (let i = links.length - 1; i >= 0; i--) {
                  if (toRemove.has(links[i]!.pairingId)) {
                    links.splice(i, 1);
                    count++;
                  }
                }
                return { count };
              },
            },
            studentRequestExecutionAssignment: {
              findMany: async (args: {
                where: { pairingId: { in: string[] }; releasedAt: null };
              }) => {
                const pairingIn = new Set(args.where.pairingId.in);
                return execRows
                  .filter(
                    (row) =>
                      pairingIn.has(row.pairingId) && row.releasedAt === null,
                  )
                  .map((row) => ({
                    surveyId: row.surveyId,
                    pairingId: row.pairingId,
                    tuteeId: row.tuteeId,
                    sourceTuteeId: row.sourceTuteeId,
                  }))
                  .sort(
                    (a, b) =>
                      compareLex(a.surveyId, b.surveyId) ||
                      compareLex(a.pairingId, b.pairingId),
                  );
              },
              updateMany: async (args: {
                where: { pairingId: { in: string[] }; releasedAt: null };
                data: { releasedAt: Date; revision: { increment: number } };
              }) => {
                recordWrite("studentRequestExecutionAssignment");
                const pairingIn = new Set(args.where.pairingId.in);
                let count = 0;
                for (const row of execRows) {
                  if (pairingIn.has(row.pairingId) && row.releasedAt === null) {
                    row.releasedAt = args.data.releasedAt;
                    row.revision += args.data.revision.increment;
                    count++;
                  }
                }
                return { count };
              },
            },
            studentContinuationAssignment: {
              findMany: async (args: {
                where: {
                  status: string;
                  targetPairingId: { in: string[] };
                };
              }) => {
                const pairingIn = new Set(args.where.targetPairingId.in);
                return contRows
                  .filter(
                    (row) =>
                      row.status === args.where.status &&
                      row.targetPairingId !== null &&
                      pairingIn.has(row.targetPairingId),
                  )
                  .map((row) => ({
                    id: row.id,
                    surveyId: row.surveyId,
                    tuteeId: row.tuteeId,
                  }))
                  .sort((a, b) => compareLex(a.id, b.id));
              },
              updateMany: async (args: {
                where: { id: { in: string[] }; status: string };
                data: {
                  status: ContRow["status"];
                  reason: string;
                  releasedAt: Date;
                };
              }) => {
                recordWrite("studentContinuationAssignment");
                const ids = new Set(args.where.id.in);
                let count = 0;
                for (const row of contRows) {
                  if (ids.has(row.id) && row.status === args.where.status) {
                    row.status = args.data.status;
                    row.reason = args.data.reason;
                    row.releasedAt = args.data.releasedAt;
                    count++;
                  }
                }
                return { count };
              },
            },
            studentRequestReview: {
              findMany: async (args: {
                where: {
                  pairingId: { in: string[] };
                  kind: { in: string[] };
                  state: string;
                };
              }) => {
                const pairingIn = new Set(args.where.pairingId.in);
                const kindIn = new Set(args.where.kind.in);
                return reviewRows
                  .filter(
                    (row) =>
                      row.pairingId !== null &&
                      pairingIn.has(row.pairingId) &&
                      kindIn.has(row.kind) &&
                      row.state === args.where.state,
                  )
                  .map((row) => ({
                    id: row.id,
                    surveyId: row.surveyId,
                    legacyTuteeId: row.legacyTuteeId,
                  }))
                  .sort((a, b) => compareLex(a.id, b.id));
              },
              updateMany: async (args: {
                where: {
                  pairingId: { in: string[] };
                  kind: { in: string[] };
                  state: string;
                };
                data: {
                  state: ReviewRow["state"];
                  resolvedAt: Date;
                  resolvedByUserId: string | null;
                };
              }) => {
                recordWrite("studentRequestReview");
                const pairingIn = new Set(args.where.pairingId.in);
                const kindIn = new Set(args.where.kind.in);
                let count = 0;
                for (const row of reviewRows) {
                  if (
                    row.pairingId !== null &&
                    pairingIn.has(row.pairingId) &&
                    kindIn.has(row.kind) &&
                    row.state === args.where.state
                  ) {
                    row.state = args.data.state;
                    row.resolvedAt = args.data.resolvedAt;
                    row.resolvedByUserId = args.data.resolvedByUserId;
                    count++;
                  }
                }
                return { count };
              },
            },
            studentSurvey: {
              findMany: async (args: { where: { id: { in: string[] } } }) => {
                const ids = new Set(args.where.id.in);
                return SURVEYS.filter((s) => ids.has(s.id))
                  .map((s) => ({ id: s.id, email: s.email }))
                  .sort(
                    (a, b) =>
                      compareLex(a.email, b.email) || compareLex(a.id, b.id),
                  );
              },
            },
            tutorStatusRequest: {
              updateMany: async (args: {
                where: { tutorId: { in: string[] }; state: string };
                data: {
                  state: StatusReqRow["state"];
                  resolvedAt: Date;
                  resolvedById: string | null;
                  resolvedByName: string;
                };
              }) => {
                recordWrite("tutorStatusRequest");
                const tutorIn = new Set(args.where.tutorId.in);
                let count = 0;
                for (const row of statusReqRows) {
                  if (
                    tutorIn.has(row.tutorId) &&
                    row.state === args.where.state
                  ) {
                    row.state = args.data.state;
                    row.resolvedAt = args.data.resolvedAt;
                    row.resolvedById = args.data.resolvedById;
                    row.resolvedByName = args.data.resolvedByName;
                    count++;
                  }
                }
                return { count };
              },
            },
            pairing: {
              findMany: async (args?: {
                where?: {
                  tutorId?: { in?: string[] };
                  id?: { notIn?: string[]; in?: string[] };
                  term?: { active?: boolean };
                };
              }) => {
                if (args?.where?.tutorId?.in) {
                  const tutorIn = new Set(args.where.tutorId.in);
                  const excluded = new Set(args.where.id?.notIn ?? []);
                  return pairings
                    .filter(
                      (p) =>
                        tutorIn.has(p.tutorId) &&
                        p.activeTerm === Boolean(args.where?.term?.active) &&
                        !excluded.has(p.id),
                    )
                    .map((p) => ({ id: p.id }))
                    .sort((a, b) => compareLex(a.id, b.id));
                }
                return [];
              },
              updateMany: async () => ({ count: 0 }),
            },
            pairingGroup: {
              deleteMany: async () => ({ count: 0 }),
            },
            sessionPlan: {
              findMany: async () => [],
            },
            sessionPlanExecution: {
              findMany: async () => [],
            },
            tutee: {
              updateMany: async (args: {
                where: { id: { in: string[] } };
              }) => {
                requeuedTuteeIds.push(...args.where.id.in);
                recordWrite("tutee.requeue");
                return { count: 0 };
              },
            },
          }) as unknown as DomainDb;

        // Compute oracle sets BEFORE mutation (including empty non-superseded active-term pairings).
        const requeuedTuteeIds: string[] = [];
        const supersededSet = new Set(successors.map((s) => s.sourcePairingId));
        const expectedAffectedPairings = new Set(
          pairings
            .filter(
              (pairing) =>
                reversedTutorSet.has(pairing.tutorId) &&
                pairing.activeTerm &&
                !supersededSet.has(pairing.id),
            )
            .map((pairing) => pairing.id),
        );
        const expectedEvidencePairings = new Set(expectedAffectedPairings);
        for (const s of successors) {
          if (expectedEvidencePairings.has(s.targetPairingId)) {
            expectedEvidencePairings.add(s.sourcePairingId);
          }
        }
        const expectedLockedTuteeIds = [
          ...new Set([
            ...links
              .filter((link) => expectedAffectedPairings.has(link.pairingId))
              .map((link) => link.tuteeId),
            ...execRows
              .filter(
                (row) =>
                  row.releasedAt === null &&
                  expectedAffectedPairings.has(row.pairingId),
              )
              .map((row) => row.tuteeId),
            ...contRows
              .filter(
                (row) =>
                  row.status === "ASSIGNED" &&
                  row.targetPairingId !== null &&
                  expectedEvidencePairings.has(row.targetPairingId),
              )
              .map((row) => row.tuteeId),
          ]),
        ].sort(compareLex);
        const execBefore = execRows.map((row) => ({ ...row }));
        const contBefore = contRows.map((row) => ({ ...row }));
        const reviewBefore = reviewRows.map((row) => ({ ...row }));
        const statusReqBefore = statusReqRows.map((row) => ({ ...row }));
        const qualAppBefore = qualAppRows.map((row) => ({ ...row }));

        await reconcileApplicationPrelocked(
          buildTx(),
          initialAppId,
          [],
          issuer,
        );

        // 1. Canonical lock-DAG monotonicity: every lock phase precedes the next,
        //    within each phase keys are strictly sorted, and all pre-write locks precede writes.
        const firstWriteIdx = events.findIndex((e) => e.startsWith("write:"));
        expect(firstWriteIdx).toBeGreaterThan(0);
        const preWriteLocks = events
          .slice(0, firstWriteIdx)
          .filter((e) => e.startsWith("lock:"))
          .map((e) => e.slice("lock:".length));
        const phaseOf = (key: string): number => {
          if (key === "identity:username-namespace") return 0;
          if (key === `interview:${initialAppId}`) return 1;
          if (key === `application:${initialAppId}`) return 2;
          if (key.startsWith("interview:")) return 3;
          if (key.startsWith("tutor:")) return 4;
          if (key.startsWith("student-survey:")) return 5;
          if (key.startsWith("legacy-student:")) return 6;
          if (key.startsWith("tutee:")) return 7;
          if (key.startsWith("student-request-execution:")) return 8;
          return 99;
        };
        let prevPhase = -1;
        let prevKeyInPhase = "";
        for (const key of preWriteLocks) {
          const phase = phaseOf(key);
          expect(phase).toBeLessThan(99);
          expect(phase).toBeGreaterThanOrEqual(prevPhase);
          if (phase === prevPhase && phase !== 5) {
            expect(compareLex(prevKeyInPhase, key)).toBeLessThan(0);
          }
          if (phase === prevPhase && phase === 5) {
            // Multiple surveys can share the same email; non-decreasing email order holds.
            expect(compareLex(prevKeyInPhase, key)).toBeLessThanOrEqual(0);
          }
          prevPhase = phase;
          prevKeyInPhase = key;
        }
        // Execution, continuation, and review writes must precede PairingTutee deletion.
        const deleteIdx = events.indexOf("write:pairingTutee.deleteMany");
        if (deleteIdx !== -1) {
          for (const tag of [
            "write:studentContinuationAssignment",
            "write:studentRequestExecutionAssignment",
            "write:studentRequestReview",
          ]) {
            const idx = events.indexOf(tag);
            if (idx !== -1) expect(idx).toBeLessThan(deleteIdx);
          }
        }

        // Every affected link, execution, and continuation tutee must be locked under tutee:*
        // and checked by requeueStrandedActiveTermTutees.
        const lockedTuteeKeys = preWriteLocks
          .filter((key) => key.startsWith("tutee:"))
          .map((key) => key.slice("tutee:".length));
        expect(lockedTuteeKeys).toEqual(expectedLockedTuteeIds);
        expect(requeuedTuteeIds).toEqual(expectedLockedTuteeIds);

        // 2. Oracle checks for all 5 dependent tables + Tutor status.
        for (const tutorId of ALL_TUTORS) {
          expect(tutorStatus.get(tutorId)).toBe(
            reversedTutorSet.has(tutorId) ? "ARCHIVED" : "ACTIVE",
          );
        }
        for (let i = 0; i < execRows.length; i++) {
          const before = execBefore[i]!;
          const after = execRows[i]!;
          const shouldRelease =
            before.releasedAt === null &&
            expectedAffectedPairings.has(before.pairingId);
          if (shouldRelease) {
            expect(after.releasedAt).toBeInstanceOf(Date);
            expect(after.revision).toBe(before.revision + 1);
          } else {
            expect(after.releasedAt).toEqual(before.releasedAt);
            expect(after.revision).toBe(before.revision);
          }
        }
        for (let i = 0; i < contRows.length; i++) {
          const before = contBefore[i]!;
          const after = contRows[i]!;
          const shouldRelease =
            before.status === "ASSIGNED" &&
            before.targetPairingId !== null &&
            expectedEvidencePairings.has(before.targetPairingId);
          if (shouldRelease) {
            expect(after.status).toBe("RELEASED");
            expect(after.reason).toBe("TUTOR_UNAVAILABLE");
            expect(after.releasedAt).toBeInstanceOf(Date);
          } else {
            expect(after.status).toBe(before.status);
            expect(after.reason).toBe(before.reason);
            expect(after.releasedAt).toEqual(before.releasedAt);
          }
        }
        for (let i = 0; i < reviewRows.length; i++) {
          const before = reviewBefore[i]!;
          const after = reviewRows[i]!;
          const shouldClose =
            before.state === "PENDING" &&
            (before.kind === "SCHEDULE_CONFLICT" ||
              before.kind === "SUBJECT_DROP") &&
            before.pairingId !== null &&
            expectedEvidencePairings.has(before.pairingId);
          if (shouldClose) {
            expect(after.state).toBe("DENIED");
            expect(after.resolvedAt).toBeInstanceOf(Date);
            expect(after.resolvedByUserId).toBe(issuer?.id ?? null);
          } else {
            expect(after.state).toBe(before.state);
            expect(after.resolvedAt).toEqual(before.resolvedAt);
            expect(after.resolvedByUserId).toBe(before.resolvedByUserId);
          }
        }
        for (let i = 0; i < statusReqRows.length; i++) {
          const before = statusReqBefore[i]!;
          const after = statusReqRows[i]!;
          const shouldClose =
            before.state === "PENDING" && reversedTutorSet.has(before.tutorId);
          if (shouldClose) {
            expect(after.state).toBe("DENIED");
            expect(after.resolvedAt).toBeInstanceOf(Date);
            expect(after.resolvedById).toBe(issuer?.id ?? null);
            expect(after.resolvedByName).toBe("Application reversal");
          } else {
            expect(after.state).toBe(before.state);
            expect(after.resolvedAt).toEqual(before.resolvedAt);
            expect(after.resolvedById).toBe(before.resolvedById);
            expect(after.resolvedByName).toBe(before.resolvedByName);
          }
        }
        for (let i = 0; i < qualAppRows.length; i++) {
          const before = qualAppBefore[i]!;
          const after = qualAppRows[i]!;
          const shouldClose =
            before.type !== "INITIAL" &&
            before.requestedTutorId !== null &&
            reversedTutorSet.has(before.requestedTutorId) &&
            (before.status === "PENDING" || before.status === "INTERVIEW");
          if (shouldClose) {
            expect(after.status).toBe("REJECTED");
            expect(after.decidedAt).toBeInstanceOf(Date);
            expect(after.decisionComment).toBe(
              "Closed due to initial application reversal.",
            );
            expect(after.qualificationDecidedById).toBe(
              issuer?.id ?? "system:application-reversal",
            );
            expect(after.qualificationSnapshot).toEqual([]);
          } else {
            expect(after.status).toBe(before.status);
            expect(after.decidedAt).toEqual(before.decidedAt);
            expect(after.decisionComment).toBe(before.decisionComment);
            expect(after.qualificationDecidedById).toBe(
              before.qualificationDecidedById,
            );
            expect(after.qualificationSnapshot).toEqual(
              before.qualificationSnapshot,
            );
          }
        }

        // 3. Idempotence: a second reconciliation call must not alter any dependent row.
        const snapshotAfterFirst = {
          execRows: execRows.map((row) => ({ ...row })),
          contRows: contRows.map((row) => ({ ...row })),
          reviewRows: reviewRows.map((row) => ({ ...row })),
          statusReqRows: statusReqRows.map((row) => ({ ...row })),
          qualAppRows: qualAppRows.map((row) => ({ ...row })),
        };
        await reconcileApplicationPrelocked(
          buildTx(),
          initialAppId,
          [],
          issuer,
        );
        expect(execRows).toEqual(snapshotAfterFirst.execRows);
        expect(contRows).toEqual(snapshotAfterFirst.contRows);
        expect(reviewRows).toEqual(snapshotAfterFirst.reviewRows);
        expect(statusReqRows).toEqual(snapshotAfterFirst.statusReqRows);
        expect(qualAppRows).toEqual(snapshotAfterFirst.qualAppRows);
      }),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("buildInterviewOptionsWhere excludes terminal no-interview qualifications (ACCEPTED & REJECTED) from OPEN while keeping them in ALL and preserving real rejected interviews (#1489)", () => {
    type Row = {
      type: "INITIAL" | "ADDITIONAL_SUBJECT" | "HIGHER_LEVEL";
      status: "PENDING" | "INTERVIEW" | "ACCEPTED" | "REJECTED" | "RECALLED";
      hasInterviewers: boolean;
      interviewAt: Date | null;
      hasVotes: boolean;
      decidedByTutorId: string | null;
      decisionComment: string | null;
      interviewCompletedAt: Date | null;
      invalidatedAt: Date | null;
    };
    const matchesWhere = (
      row: Row,
      where: ReturnType<typeof buildInterviewOptionsWhere>,
    ): boolean => {
      const andClauses = Array.isArray(where.AND)
        ? where.AND
        : where.AND
          ? [where.AND]
          : [];
      for (const clause of andClauses) {
        if (typeof clause.status === "string" && row.status !== clause.status) {
          return false;
        }
        if (clause.OR) {
          const anyOr = clause.OR.some((branch) => {
            if ("interviewers" in branch) return row.hasInterviewers;
            if (
              "status" in branch &&
              typeof branch.status === "object" &&
              branch.status &&
              "in" in branch.status
            ) {
              return (branch.status.in as string[]).includes(row.status);
            }
            if ("interviewCompletedAt" in branch)
              return row.interviewCompletedAt !== null;
            if ("interviewAt" in branch) return row.interviewAt !== null;
            if ("votes" in branch) return row.hasVotes;
            if ("decidedByTutorId" in branch)
              return row.decidedByTutorId !== null;
            if ("decisionComment" in branch)
              return row.decisionComment !== null;
            return false;
          });
          if (!anyOr) return false;
        }
      }
      if (where.interviewCompletedAt === null && row.interviewCompletedAt !== null)
        return false;
      if (
        typeof where.interviewCompletedAt === "object" &&
        where.interviewCompletedAt !== null &&
        "not" in where.interviewCompletedAt &&
        row.interviewCompletedAt === null
      )
        return false;
      if (
        typeof where.status === "object" &&
        where.status &&
        "not" in where.status &&
        row.status === where.status.not
      )
        return false;
      if (where.invalidatedAt === null && row.invalidatedAt !== null)
        return false;
      if (where.NOT && !Array.isArray(where.NOT)) {
        const notClause = where.NOT;
        const excludedStatuses =
          typeof notClause.status === "object" &&
          notClause.status &&
          "in" in notClause.status
            ? (notClause.status.in as string[])
            : typeof notClause.status === "string"
              ? [notClause.status]
              : [];
        const matchesNot =
          row.type !== "INITIAL" &&
          excludedStatuses.includes(row.status) &&
          !row.hasInterviewers &&
          row.interviewAt === null &&
          !row.hasVotes &&
          row.decidedByTutorId === null;
        if (matchesNot) return false;
      }
      return true;
    };

    const rowArb: fc.Arbitrary<Row> = fc.record({
      type: fc.constantFrom("INITIAL", "ADDITIONAL_SUBJECT", "HIGHER_LEVEL"),
      status: fc.constantFrom(
        "PENDING",
        "INTERVIEW",
        "ACCEPTED",
        "REJECTED",
        "RECALLED",
      ),
      hasInterviewers: fc.boolean(),
      interviewAt: fc.option(fc.constant(new Date("2026-09-10T08:00:00Z")), {
        nil: null,
      }),
      hasVotes: fc.boolean(),
      decidedByTutorId: fc.option(fc.constant("chair-1"), { nil: null }),
      decisionComment: fc.option(
        fc.constant("Closed due to initial application reversal."),
        { nil: null },
      ),
      interviewCompletedAt: fc.option(
        fc.constant(new Date("2026-09-11T08:00:00Z")),
        { nil: null },
      ),
      invalidatedAt: fc.option(fc.constant(new Date("2026-09-12T08:00:00Z")), {
        nil: null,
      }),
    });

    fc.assert(
      fc.property(
        rowArb,
        fc.constantFrom<"" | "PENDING" | "INTERVIEW" | "ACCEPTED" | "REJECTED" | "RECALLED">(
          "",
          "PENDING",
          "INTERVIEW",
          "ACCEPTED",
          "REJECTED",
          "RECALLED",
        ),
        (row, statusFilter) => {
          const inOpen = matchesWhere(
            row,
            buildInterviewOptionsWhere({
              completion: "OPEN",
              status: statusFilter,
              search: "",
            }),
          );
          const inAll = matchesWhere(
            row,
            buildInterviewOptionsWhere({
              completion: "ALL",
              status: statusFilter,
              search: "",
            }),
          );
          const hasInterviewEvidence =
            row.hasInterviewers ||
            row.interviewAt !== null ||
            row.hasVotes ||
            row.decidedByTutorId !== null;
          const isTerminalNoInterviewQual =
            row.type !== "INITIAL" &&
            (row.status === "ACCEPTED" || row.status === "REJECTED") &&
            !hasInterviewEvidence;

          // Any terminal qualification without interview evidence must NEVER appear in OPEN.
          if (isTerminalNoInterviewQual) {
            expect(inOpen).toBe(false);
            // If it carries a decision comment (and matches statusFilter), it stays in ALL history.
            if (
              row.decisionComment !== null &&
              (!statusFilter || statusFilter === row.status)
            ) {
              expect(inAll).toBe(true);
            }
          }

          // Real rejected interviews with interview evidence (uncompleted, valid) MUST remain in OPEN.
          if (
            row.status === "REJECTED" &&
            hasInterviewEvidence &&
            row.interviewCompletedAt === null &&
            row.invalidatedAt === null &&
            (!statusFilter || statusFilter === "REJECTED")
          ) {
            expect(inOpen).toBe(true);
          }
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });

  it("narrows direct, requester, and reviewer roles exclusively to HEAD for every HEAD-protected operation when targeting a HEAD account", () => {
    const ops = [...HEAD_TARGET_PROTECTED_OPERATIONS];
    fc.assert(
      fc.property(
        fc.constantFrom(...ops),
        fc.dictionary(fc.string({ maxLength: 16 }), fc.jsonValue(), {
          maxKeys: 6,
          noNullPrototype: true,
        }),
        (operation, input) => {
          const authority = classifyApproval(operation, input, {
            currentAccountRole: "HEAD",
          });
          expect(authority).not.toBeNull();
          expect(authority?.directRoles).toEqual(["HEAD"]);
          expect(authority?.requesterRoles).toEqual(["HEAD"]);
          expect(authority?.reviewerRoles).toEqual(["HEAD"]);
        },
      ),
      { numRuns: PROP_RUNS.standard },
    );
  });
});
