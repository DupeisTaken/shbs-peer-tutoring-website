import { cardReviewInput, reviewCard } from "~/server/corrections/card";
import { rateLimit } from "~/server/rate-limit";
import { assertCanMutateTargetUser } from "~/server/target-protection";
import { termDateKey } from "~/lib/period-end-date";
import { resolveActivePairingCoTuteeIds } from "~/server/request-review";
import { requestAccountSummary } from "~/server/request-account-summary";
import { bySignupPriority } from "~/lib/signup-request-groups";
import { formatSignupReportContact } from "~/lib/contact-preference";
import { missingPhoneForStoredContact } from "~/lib/signup-contact-config";
import { getSignupSettingsBundle } from "~/server/program/signup-fields";
import { invalidateHomeCache } from "~/server/home/cache";
import {
  consolidateSessionBlocks,
  summarizeBlockAttendance,
  summarizeTuteeBlockAttendance,
  summarizeTutorSessionBlocks,
} from "~/lib/session-blocks";
import {
  accountAppealDecisionInput,
  lockAccountAppealDecisionReview,
  parseAccountAppealDecisionReview,
} from "~/server/account-appeals";
import {
  activePairingRosterWhere,
  assertOperationalPairing,
  executionParticipantId,
  executionParticipantIdsBatch,
  releaseDisbandedPairingReservations,
  requeueStrandedActiveTermTutees,
  supersededPairingIds,
} from "~/server/participant-execution";
import { lockAccountProfilesWithActors } from "~/server/account-profile-lock";
import { checkTutorEmailClaim } from "~/server/auth/tutor-link";
import { requireParticipantSourceParticipation } from "~/server/participant-source-restrictions";
import {
  applyProgramRefresh,
  refreshProgramInput,
} from "~/server/program/refresh";
import {
  scheduleRefreshInput,
  cancelRefreshInput,
  scheduleProgramRefresh,
  cancelProgramRefresh,
  readRefreshSchedule,
} from "~/server/program/scheduled-refresh";
import {
  allocateAndPersistRoomUnit,
  roomUnitInclude,
} from "~/server/room-allocation";
import { reconcileTutorContinuations } from "~/server/student-continuation-assignment";
import {
  invalidateSessionPlansForPairings,
  lockSessionPlanning,
  materializePreCutoverPlansForPairings,
} from "~/server/session-planning";
import { nextRecurringEffectiveDate } from "~/lib/session-planning";
import {
  autoAssignUnassignedRooms,
  bulkRoomAllocationInput,
} from "~/server/bulk-room-allocation";
import {
  adminMeetingPeriods,
  meetingPeriodInput,
  meetingScope,
  resolveMeetingTermId,
} from "~/server/meeting-periods";
import { roomReference } from "~/lib/room-reference";
import {
  deleteAccount,
  deleteAccountInput,
  previewDeleteAccount,
} from "~/server/delete-account";
import {
  assertNoPublishedPairingDeletion,
  assertNoPublishedTuteeDeletion,
} from "~/server/session-planning/deletion-guards";
import { notificationInAppEvent } from "~/lib/notification-details";
import { programDateKey } from "~/lib/program-time";
import { getProgramTimeZone } from "~/server/program/time-zone";
import {
  assertRecordedInterviewService,
  clearInterviewHours,
  interviewServiceContext,
} from "~/server/interview-hours";
import { recordDomainAudit } from "~/server/audit/evidence";
import { SESSION_FLAG_FILTERS } from "~/lib/session-flag-state";
import { tutorWorkloads } from "~/server/tutor-workload";
import { optionalPersonNameFields, fullPersonName } from "~/lib/person-name";
import {
  lockProgramRooms,
  programRoomOrder,
  reorderProgramRooms,
  roomOrderInput,
} from "~/server/room-order";
import {
  configuredNewNames,
  configuredProfileNames,
  configuredLegacyIntakeName,
  ensureNameFallbackForRole,
} from "~/server/program/name-fields";
import {
  assertRequestProcessable,
  assertTuteeInvalidityCleared,
  emptyRequestInvalidity,
  requestInvalidity,
  requestInvalidityInput,
  setApplicationInvalidity,
  setSignupInvalidity,
  lockApplicationReview,
  lockLegacySignupReview,
  lockStudentRequestReview,
} from "~/server/request-invalidity";
import { synchronizeStudentSignupAnswers } from "~/server/student-signup-revisions";
import { assertHeadDiscretionarySignupChange } from "~/server/student-signup-management";
import {
  declineLegacySignup,
  legacySignupDeclineInput,
} from "~/server/legacy-signup-decline";
import { legacySignupDeclineView } from "~/lib/legacy-signup-decline";
import { hasReadyCredentials } from "~/lib/account-readiness";
import {
  accountDirectoryDetails,
  groupDirectoryRows,
  type TutorDirectorySource,
} from "~/server/account-directory";
import {
  changeSchoolDeparture,
  requireSchoolParticipation,
} from "~/server/school-departure";
import {
  currentAcademicInput,
  academicSummary,
  normalizeGrade,
} from "~/lib/academics";
import {
  accountAcademics,
  confirmCurrentAccountAcademics,
  initializeAccountAcademics,
  legacyAcademic,
} from "~/server/academics";
import {
  assertPrimaryName,
  assertOfferedGrade,
} from "~/server/program/profile-policy";
import { historicalOwners } from "~/server/tutee-history";
import { isHistoricalTutee } from "~/lib/tutee-history";
import {
  isHistoricalTutor,
  legacyAcademicRecordId,
} from "~/lib/historical-academics";
import { preserveHistoricalAcademics } from "~/server/historical-academics";
import { REGISTRATION_KINDS, isManagementCode } from "~/lib/registration-kind";
import { enforceAssignmentQualification } from "~/server/assignment-qualification";
import {
  accountUsernameSchema,
  updateAccountUsername,
} from "~/server/account-username";
import { accountMembership, membershipSchema } from "~/lib/account-membership";
import { databaseScope, approvalScope } from "~/server/db-scope";
import { courseChoices } from "~/server/course-choices";
import { courseImportInput } from "~/lib/course-import";
import { importCourseGroups } from "~/server/course-import";
import {
  courseGroupInput,
  saveCourseGroup,
  writeVariant,
  reorderCatalogue,
} from "~/server/course-catalogue";
import { lockCatalogue } from "~/server/qualifications";
import { updateAccountProfile } from "~/server/account-profile";
import { decideMembership } from "~/server/membership";
import { auditActors } from "~/lib/audit-actors";
import {
  announcementAudienceSchema,
  selectAnnouncementRecipients,
} from "~/lib/announcement-recipients";
import { announcementCandidates } from "~/server/announcement-recipients";
import { canReceiveAnnouncementNotice } from "~/server/email/notification-policy";
import { auditFilters, auditWhere } from "~/server/audit/filters";
import {
  assertStudentRequestAssignable,
  lockStudentRequestsInCanonicalOrder,
  planCanonicalExecutionTargets,
  stampStudentAssignment,
} from "~/server/student-request-state";
import { lockStudentRequestExecution } from "~/server/student-request-execution";
import { validatePanel } from "~/server/interviews";
import { reconcileMeetingHours } from "~/server/meeting-hours";
import { assertMutableProgramRecords } from "~/server/imported-records";
import {
  createRoomBlockSchema,
  updateRoomBlockSchema,
  removeRoomBlockSchema,
  batchCreateRoomBlocksSchema,
  batchUpdateRoomBlocksSchema,
  batchRemoveRoomBlocksSchema,
  updateRoomAvailabilitySchema,
} from "~/lib/room-blocks";
import type { Prisma } from "../../../../generated/prisma";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import {
  inTransaction,
  lockEntity,
  type DomainDb,
  type TransactionDb,
} from "~/server/transactions";

import {
  adminOnlyProcedure,
  adminProcedure,
  createTRPCRouter,
  headProcedure,
  viewerProcedure,
} from "~/server/api/trpc";
import {
  cleanServiceHoursSum,
  computeSessionHours,
  monthKey,
  roundToHalfHour,
} from "~/lib/service-hours";
import {
  aggregateSessionBlocksSql,
  serviceHoursSummary,
} from "~/server/service-hours-summary";
import {
  buildPeriodReportTruncation,
  foldCrewStats,
  loadCrewUsersWithMergeChains,
  PERIOD_REPORT_MAX_ROWS,
  sliceBoundedRows,
  type CrewUserNode,
} from "~/server/period-report-helpers";
import { lockAdjustmentDeletion } from "~/server/interview-adjustment-source";
import {
  assertPairingFallbackNoShowCredit,
  assertPreservedNoShowCredit,
  lockAttendanceSchedule,
  propagateSlotAttendance,
} from "~/server/attendance-schedule";
import { recruitmentStatus, recruitmentWindow } from "~/lib/recruitment";
import {
  defaultUsername,
  ensureUniqueUsername,
  canonicalUsername,
  lockUsernameNamespace,
  backfillStudentUsernames,
  ensureUserUsername,
  splitDisplayName,
} from "~/server/auth/username";
import { verifyPasswordConfirmationAsync } from "~/server/auth/password-confirmation";
import {
  issueAccountVerification,
  issueTutorSetupLink,
} from "~/server/auth/password-reset";
import {
  deliverRegistrationCodeEmail,
  issueRegistrationCode,
  MAX_CODE_ATTEMPTS,
} from "~/server/auth/registration";
import { applicationAccountSetup } from "~/server/application-account-setup";
import {
  applicationIdentityCorrectionInput,
  applicationIdentitySnapshot,
  applicationIdentitySummaries,
  correctApplicationIdentity,
} from "~/server/tutors/application-identity";
import { decideCrewApplication } from "~/server/crew/signup";
import {
  reconcileApplicationPrelocked,
  resolveApplicationReconcileProfileLockIds,
} from "~/server/tutors/application-status";
import { withRecoveryDeliverySource } from "~/server/recovery/delivery-effects";
import {
  beginAdmissionRecoveryCapture,
  finishAdmissionRecoveryCapture,
} from "~/server/recovery/capture";
import {
  notifyAdmins,
  notifyTutors,
  notifyUsers,
  reconcileManagementReviewNotifications,
} from "~/server/notifications/create";
import { standingFromCounts } from "~/lib/discipline";
import {
  autoAbsenceCardTuteeIds,
  holdsSubmissionCredit,
  resolvePlannedSessionDurationMin,
} from "~/lib/attendance-submission";
import { resolveMergedSurvivorId, syncSessionFlag } from "~/server/crew/flags";
import {
  finalizeDueOptOuts,
  syncPunishmentRemoval,
} from "~/server/discipline/removal";
import { participantOwnerIds } from "~/server/recovery/adapters/participant";
import { lockCheckpointActorAndProfiles } from "~/server/recovery/checkpoint-locks";
import {
  QUARTERS,
  type Quarter,
  crossesSemester,
  crossesYear,
  nextPeriod,
  periodLabel,
  quarterSemester,
  semesterQuarters,
} from "~/lib/period";
import {
  getActivePeriod,
  getActivePeriodOrNull,
  getActiveSemesterPatrolScope,
} from "~/server/period";
import { assertFeatureEnabled, getFeatures } from "~/server/program/features";
import {
  AUDIT_LOG_SUMMARY_SELECT,
  canViewSupervisionAudit,
  executeUndoAudit,
  isSupervisionAuditEntry,
  recordAudit,
  scopeAuditLogWhere,
} from "~/server/audit/log";
import { expectedUpdatedAt, staleConflict } from "~/server/concurrency";
import {
  lockPolicy,
  policyBodySchema,
  policySlugSchema,
} from "~/server/policy-acceptance";
import { requireTranslationLocale } from "~/server/translation-destination";
import {
  allocateRoom,
  allocationData,
  allocateSlotCohort,
  assertRoomVersion,
  notifyRoomShortage,
} from "~/server/room-allocation";
import {
  assertPairingGroupsRemainEligible,
  reconcilePairingGroupAfterMemberRemoval,
} from "~/server/tutor-scheduling";
import { pairingCreationReceipt } from "~/server/pairing-creation";
import {
  assertRoomAvailabilityChangeAllowed,
  assertRoomBlackoutAvailable,
  lockPlannedRoomSchedule,
  roomBlockForWrite,
} from "~/server/room-bookings";
import {
  getNavQueueCounts,
  getPendingSignupSummary,
} from "~/server/admin/queue-counts";

/** Lock actor and target accounts in canonical two-phase sorted order:
 * sorted account-profile:* advisory locks for write targets only, then sorted
 * User row locks (FOR UPDATE for write targets, FOR SHARE for read-only actors).
 * Matches lockCheckpointActorAndProfiles / approval.decide / setUserRole so
 * checkpoint/replay callers holding User(actor) FOR SHARE never invert into
 * account-profile:actor, and self-edits never upgrade FOR SHARE -> FOR UPDATE. */
async function lockManagementAccounts(
  tx: TransactionDb,
  actorId: string,
  targetUserIds: readonly string[],
) {
  const targetSet = new Set(targetUserIds);
  for (const id of [...targetSet].sort()) {
    await lockEntity(tx, `account-profile:${id}`);
  }
  const sortedIds = [...new Set([actorId, ...targetUserIds])].sort();
  for (const id of sortedIds) {
    if (targetSet.has(id)) {
      await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${id} FOR UPDATE`;
    } else {
      await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${id} FOR SHARE`;
    }
  }
}

type ManagementActorWithPasswordHash = Prisma.UserGetPayload<
  Record<string, never>
>;
type ManagementActor = Omit<ManagementActorWithPasswordHash, "passwordHash">;

/** Role writers acquire the namespace/leadership barriers first. Freeze the actor
 * afterwards so suspension, retirement or demotion cannot pass a waiting write.
 * Pass `{ prelocked: true }` when the caller already locked `User(userId)` via
 * `lockAccountProfilesWithActors` or `lockAccountAppealDecisionReview`. */
async function activeManagementActor(
  tx: TransactionDb,
  userId: string,
  headOnly: boolean,
  options: { prelocked?: boolean; includePasswordHash: true },
): Promise<ManagementActorWithPasswordHash>;
async function activeManagementActor(
  tx: TransactionDb,
  userId: string,
  headOnly?: boolean,
  options?: { prelocked?: boolean; includePasswordHash?: false },
): Promise<ManagementActor>;
async function activeManagementActor(
  tx: TransactionDb,
  userId: string,
  headOnly = false,
  options?: { prelocked?: boolean; includePasswordHash?: boolean },
): Promise<ManagementActor | ManagementActorWithPasswordHash> {
  if (!options?.prelocked) {
    await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${userId} FOR SHARE`;
  }
  const actor = options?.includePasswordHash
    ? await tx.user.findUnique({
        where: { id: userId },
        omit: { passwordHash: false },
      })
    : await tx.user.findUnique({ where: { id: userId } });
  if (
    !actor ||
    actor.suspendedAt ||
    actor.mergedIntoId ||
    actor.recoveryVoidedAt ||
    !(headOnly ? ["HEAD"] : ["ADMIN", "HEAD"]).includes(actor.role)
  )
    throw new TRPCError({
      code: "FORBIDDEN",
      message: headOnly
        ? "Head access required."
        : "Administrator access required.",
    });
  return actor;
}

const MAX_FULL_PERIOD_REPORT_CONCURRENCY = 2;
const FULL_PERIOD_REPORT_RATE_LIMIT = {
  max: 10,
  windowMs: 15 * 60_000,
} as const;
let fullPeriodReportInFlight = 0;

export function resetFullPeriodReportGuardForTest(): void {
  fullPeriodReportInFlight = 0;
}

/** Recheck the password against the locked current account, after any barrier wait. */
async function requireManagementPassword(
  actor: { id: string; passwordHash: string | null },
  password: string,
) {
  if (!actor.passwordHash)
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Set a password on your account before performing this action.",
    });
  if (
    !(await verifyPasswordConfirmationAsync(
      actor.id,
      password,
      actor.passwordHash,
    ))
  )
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "Password is incorrect.",
    });
}

interface TutorActiveTermRequeueScope {
  pairingIds: string[];
  tuteeIds: string[];
}

/**
 * Acquire scheduling and participant locks for detaching an inactive tutor's
 * active-term tutees in canonical DAG order:
 * `planned-room-schedule` -> `session-planning` -> `tutor:<id>` -> sorted `tutee:*`.
 * Callers that also update `Tutor` (e.g. `setUserCanTutor`) must invoke this helper
 * before taking a `"Tutor"` row write lock so they never invert into `session-planning`.
 * Excludes superseded transferred pairings so historical transfer evidence is untouched.
 */
async function lockTutorActiveTermRequeue(
  tx: TransactionDb,
  tutorId: string,
  options?: { prelockedTutor?: boolean },
): Promise<TutorActiveTermRequeueScope> {
  if (!options?.prelockedTutor) {
    // lockSessionPlanning acquires planned-room-schedule -> session-planning in canonical order.
    await lockSessionPlanning(tx);
    await lockEntity(tx, `tutor:${tutorId}`);
  }
  const term = await tx.term.findFirst({
    where: { active: true },
    select: { id: true },
  });
  if (!term) return { pairingIds: [], tuteeIds: [] };
  const superseded = await supersededPairingIds(tx);
  const pairings = await tx.pairing.findMany({
    where: {
      tutorId,
      termId: term.id,
      ...(superseded.length ? { id: { notIn: superseded } } : {}),
    },
    select: { id: true, tutees: { select: { tuteeId: true } } },
  });
  const tuteeIds = [
    ...new Set(pairings.flatMap((p) => p.tutees.map((t) => t.tuteeId))),
  ].sort();
  for (const tuteeId of tuteeIds) {
    await lockEntity(tx, `tutee:${tuteeId}`);
  }
  return {
    pairingIds: pairings.map((p) => p.id),
    tuteeIds,
  };
}

/** Execute active-term pairing detachment and stranded-tutee re-queueing for a pre-locked scope. */
async function executeTutorActiveTermRequeue(
  tx: TransactionDb,
  scope: TutorActiveTermRequeueScope,
): Promise<number> {
  if (scope.pairingIds.length === 0) return 0;
  if (scope.tuteeIds.length > 0) {
    await tx.pairingTutee.deleteMany({
      where: {
        pairingId: { in: scope.pairingIds },
        tuteeId: { in: scope.tuteeIds },
      },
    });
  }
  await releaseDisbandedPairingReservations(tx, scope.pairingIds);
  await invalidateSessionPlansForPairings(tx, scope.pairingIds, new Date(), {
    prelockedUsers: true,
  });
  if (scope.tuteeIds.length === 0) return 0;
  // Only demote ACTIVE tutees with no remaining non-superseded active-term pairing
  // served by an eligible active tutor, and return the exact demoted count.
  return requeueStrandedActiveTermTutees(tx, scope.tuteeIds);
}

/**
 * Detach an inactive tutor's active-term tutees from their pairings and re-queue them (set PENDING)
 * for reassignment on /admin/requests. This is the single inverse used whenever a tutor stops
 * serving — opt-out approval, can-tutor off, or a direct status change — so tutees are never
 * stranded on a tutor who can no longer act. Returns how many were re-queued. No-op without an
 * active term.
 */
async function requeueTutorActiveTermTutees(
  db: DomainDb,
  tutorId: string,
  options?: { prelockedTutor?: boolean },
): Promise<number> {
  return inTransaction(db, async (tx) => {
    const scope = await lockTutorActiveTermRequeue(tx, tutorId, options);
    return executeTutorActiveTermRequeue(tx, scope);
  });
}

const monthInput = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/);
const cuid = z.string().min(1);
const boundedTrimmed = (max: number) => z.string().max(max + 64).trim().max(max);
const optionalReason = z.string().trim().min(1).max(1000).optional();

function prismaErrorCode(error: unknown): string | null {
  if (!error || typeof error !== "object") return null;
  const record = error as { code?: unknown; cause?: unknown };
  if (typeof record.code === "string") return record.code;
  return prismaErrorCode(record.cause);
}

/** Default policy language — always present, shown as the fallback when a translation is missing. */
const DEFAULT_POLICY_LOCALE = "en";

/** Trim a string and collapse empty/whitespace-only values to null. */
function blankToNull(value?: string | null): string | null {
  const trimmed = value?.trim();
  if (!trimmed) return null;
  return trimmed;
}

/**
 * Look up a time slot and return its day/start/end. Pairings are scheduled by slot, so the
 * slot is the source of truth for the schedule — fail loudly if it's missing or retired
 * (unless an edit is explicitly preserving the pairing's already-assigned retired slot).
 */
async function resolveSlot(
  db: {
    timeSlot: {
      findUnique: (args: { where: { id: string } }) => Promise<{
        active: boolean;
        dayOfWeek: number;
        startMin: number;
        endMin: number;
      } | null>;
    };
  },
  timeSlotId: string,
  options?: { allowRetiredSlotId?: string | null },
) {
  const slot = await db.timeSlot.findUnique({ where: { id: timeSlotId } });
  if (!slot) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Pick a valid time slot.",
    });
  }
  if (!slot.active && options?.allowRetiredSlotId !== timeSlotId) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "That time slot is no longer active.",
    });
  }
  return slot;
}

const MEETING_STATUS = [
  "PRESENT",
  "EXCUSED_ABSENT",
  "UNEXCUSED_ABSENT",
  "EXEMPT",
] as const;
const ADJUSTMENT_TYPE = ["PUNISHMENT", "EXTRA"] as const;
/** Service hours docked per unexcused tutor-meeting absence (materialised as a PUNISHMENT adj). */

const TUTEE_STATUS = ["PENDING", "ACTIVE", "INACTIVE"] as const;
const TUTOR_STATUS = [
  "ACTIVE",
  "PENDING",
  "GRADUATED",
  "TRANSFERRED",
  "OPTED_OUT",
  "ARCHIVED",
] as const;
const TUTOR_APP_STATUS = [
  "PENDING",
  "INTERVIEW",
  "ACCEPTED",
  "REJECTED",
] as const;

export const adminRouter = createTRPCRouter({
  /**
   * Exact counts for the activity board's management-only queues. The summary is computed on the
   * server so paginated review screens cannot undercount their pending work. Modern survey-first
   * requests carry their linked tutee ids; the client excludes those ids from the legacy pending
   * roster and therefore never presents one student twice.
   */
  activitySummary: adminProcedure.query(async ({ ctx }) => {
    const canSeeApprovals = ["HEAD", "ADMIN"].includes(ctx.session.role);
    const [signup, counts] = await Promise.all([
      getPendingSignupSummary(ctx.db, { includeIntakeRows: true }),
      ctx.db.$queryRaw<
        {
          studentAppeals: number;
          accountAppeals: number;
          translationDrafts: number;
          approvalRequests: number;
        }[]
      >`
          SELECT
            (SELECT COUNT(*)::int FROM "StudentAppeal" WHERE state = 'PENDING') AS "studentAppeals",
            (SELECT COUNT(*)::int FROM "AccountAppeal" WHERE state = 'PENDING') AS "accountAppeals",
            (SELECT COUNT(*)::int FROM "TranslationDraft" WHERE state = 'PENDING') AS "translationDrafts",
            (CASE WHEN ${canSeeApprovals} THEN (SELECT COUNT(*)::int FROM "ApprovalRequest" WHERE state = 'PENDING') ELSE 0 END) AS "approvalRequests"
        `.then(([row]) => ({
        studentAppeals: row?.studentAppeals ?? 0,
        accountAppeals: row?.accountAppeals ?? 0,
        translationDrafts: row?.translationDrafts ?? 0,
        approvalRequests: canSeeApprovals ? (row?.approvalRequests ?? 0) : null,
      })),
    ]);

    return {
      linkedTuteeIds: signup.linkedTuteeIds,
      unverified: signup.unverifiedCount,
      matching: signup.matchingCount,
      studentReviews: signup.studentReviewsCount,
      studentAppeals: counts.studentAppeals,
      accountAppeals: counts.accountAppeals,
      translationDrafts: counts.translationDrafts,
      // Coordinators can track their proposals on /admin/approvals but cannot review the
      // collective approval queue, so the board omits that management-only count for them.
      approvalRequests: counts.approvalRequests,
      // Only verified signups awaiting matching appear in Activity's actionable queue;
      // unverified signups remain accessible via the Unverified / All filter on /admin/requests.
      intakeRows: bySignupPriority(signup.matching).map((row) => ({
        id: row.id,
        name: row.name,
        username: row.username,
        submittedAt: row.submittedAt,
        priorityAt: row.priorityAt,
        stage: "MATCHING" as const,
        subjects: row.subjects.map((subject) => subject.name),
      })),
    };
  }),

  /** Pending-count badges for the management sidebar "To Do" group (staff only). */
  navQueueCounts: adminProcedure.query(({ ctx }) =>
    getNavQueueCounts(ctx.db, ctx.session.role),
  ),

  /**
   * Aggregate pending-signup count using Activity's shared rule (excludes unverified signups,
   * flagged-invalid records, and survey-linked legacy tutees). Returns only the integer total
   * so both staff and read-only observers see the same Pending Signups figure across Dashboard
   * and Activity without exposing private intake details.
   */
  pendingSignupCount: viewerProcedure.query(async ({ ctx }) => ({
    count: (await getPendingSignupSummary(ctx.db)).pendingSignupsCount,
  })),

  // --------------------------------------------------------------------------
  // Reference lists
  // --------------------------------------------------------------------------
  /** Workload preferences are assignment context for staff, not an observer data grant. */
  assignmentWorkloads: adminProcedure.query(({ ctx }) =>
    tutorWorkloads(ctx.db),
  ),
  /** Scoped tutor subject willingness and active weekly slot IDs for authorized staff matching. */
  assignmentMatchingContext: adminProcedure.query(async ({ ctx }) => {
    // Match `isAssignableTutor` so the projection stays bounded to active,
    // assignable tutors instead of scanning historical/inactive tutor rows.
    const assignableTutorWhere = {
      status: "ACTIVE" as const,
      OR: [
        { user: { is: null } },
        {
          user: {
            is: {
              tutorAccessRevoked: false,
              role: { not: "VIEWER" as const },
              suspendedAt: null,
              mergedIntoId: null,
              recoveryVoidedAt: null,
              OR: [
                { schoolDeparture: { is: null } },
                { schoolDeparture: { is: { reason: null } } },
                { schoolDeparture: { is: { reason: "" } } },
              ],
            },
          },
        },
      ],
    };
    const [willingness, availabilities] = await Promise.all([
      ctx.db.tutorSubjectWillingness.findMany({
        where: {
          tutor: assignableTutorWhere,
          subject: { active: true },
        },
        select: { tutorId: true, subjectId: true, willing: true },
      }),
      ctx.db.tutorAvailability.findMany({
        where: {
          tutor: assignableTutorWhere,
          slot: { active: true },
        },
        select: { tutorId: true, slotId: true },
      }),
    ]);
    const slotIdsByTutor: Record<string, string[]> = {};
    for (const row of availabilities) {
      const list = (slotIdsByTutor[row.tutorId] ??= []);
      if (!list.includes(row.slotId)) list.push(row.slotId);
    }
    return { willingness, slotIdsByTutor };
  }),
  tutors: viewerProcedure.query(async ({ ctx }) => {
    const [term, tutors] = await Promise.all([
      ctx.db.term.findFirst({
        where: { active: true },
        select: { schoolYear: true },
      }),
      ctx.db.tutor.findMany({
        orderBy: { englishName: "asc" },
        // Login/account status so the roster can show who still needs to set up their account.
        include: {
          user: {
            select: {
              id: true,
              role: true,
              tutorAccessRevoked: true,
              suspendedAt: true,
              mergedIntoId: true,
              recoveryVoidedAt: true,
              schoolDeparture: { select: { reason: true } },
              name: true,
              alternativeNames: true,
              profileVersion: true,
              academicProfile: true,
              username: true,
              email: true,
              emailVerifiedAt: true,
              mustChangePassword: true,
              createdAt: true,
            },
          },
        },
      }),
    ]);
    const preservedAcademics = await ctx.db.historicalAcademicRecord.findMany({
      where: {
        id: {
          in: tutors.map((tutor) => legacyAcademicRecordId("TUTOR", tutor.id)),
        },
      },
      select: { tutorId: true },
    });
    const preservedTutorIds = new Set(
      preservedAcademics.map((record) => record.tutorId),
    );
    return tutors.map((tutor) => ({
      ...tutor,
      historicalGrade:
        isHistoricalTutor(tutor) || preservedTutorIds.has(tutor.id),
      academic: academicSummary(
        tutor.user?.academicProfile ??
          (!tutor.academicallyGraduated &&
          tutor.gradeSchoolYear &&
          tutor.gradeConfirmedAt
            ? {
                status: "REPORTED",
                gradeLevel: tutor.gradeLevel,
                rawGrade: null,
                schoolYear: tutor.gradeSchoolYear,
                confirmedAt: tutor.gradeConfirmedAt,
                reconfirmRequired: false,
              }
            : legacyAcademic(tutor.gradeLevel, tutor.academicallyGraduated)),
        term?.schoolYear,
      ),
    }));
  }),
  /**
   * Per-tutee stats for the admin tutees view: block-deduplicated session attendance +
   * discipline standing. Aggregated in Postgres so combined `mergeGroupId` sibling rows
   * never double-count a tutee's attendance and history stays server-side.
   */
  tuteeStats: viewerProcedure.query(async ({ ctx }) => {
    const [sessionGroups, cardGroups] = await Promise.all([
      typeof ctx.db.$queryRaw === "function"
        ? ctx.db.$queryRaw<
            { tuteeId: string; status: string; count: number }[]
          >`
            WITH dedup AS (
              SELECT DISTINCT ON (COALESCE(s."mergeGroupId", s.id), st."tuteeId")
                st."tuteeId",
                st.status::text AS status
              FROM "SessionTutee" st
              JOIN "Session" s ON s.id = st."sessionId"
              ORDER BY
                COALESCE(s."mergeGroupId", s.id),
                st."tuteeId",
                (s."mergeGroupId" IS NULL OR s."mergeGroupId" = s.id) DESC,
                s.id ASC
            )
            SELECT
              "tuteeId",
              status,
              COUNT(*)::int AS count
            FROM dedup
            GROUP BY "tuteeId", status
          `
        : ctx.db.sessionTutee
            .findMany({
              select: {
                tuteeId: true,
                status: true,
                session: { select: { id: true, mergeGroupId: true } },
              },
            })
            .then((rows) => {
              const groups: {
                tuteeId: string;
                status: string;
                count: number;
              }[] = [];
              for (const [tuteeId, counts] of summarizeTuteeBlockAttendance(
                rows,
              )) {
                for (const [status, count] of counts) {
                  groups.push({ tuteeId, status, count });
                }
              }
              return groups;
            }),
      ctx.db.disciplinaryCard.groupBy({
        by: ["tuteeId", "color", "reviewStatus"],
        _count: { _all: true },
      }),
    ]);

    type Agg = {
      sessions: number;
      present: number;
      excused: number;
      unexcused: number;
      validYellow: number;
      validRed: number;
      pendingYellow: number;
      pendingRed: number;
    };
    const byTutee = new Map<string, Agg>();
    const get = (id: string): Agg => {
      const existing = byTutee.get(id);
      if (existing) return existing;
      const fresh: Agg = {
        sessions: 0,
        present: 0,
        excused: 0,
        unexcused: 0,
        validYellow: 0,
        validRed: 0,
        pendingYellow: 0,
        pendingRed: 0,
      };
      byTutee.set(id, fresh);
      return fresh;
    };

    for (const g of sessionGroups) {
      const e = get(g.tuteeId);
      const n = Number(g.count);
      e.sessions += n;
      if (g.status === "PRESENT") e.present += n;
      else if (g.status === "EXCUSED_ABSENT") e.excused += n;
      else e.unexcused += n;
    }
    const cardExecution = await executionParticipantIdsBatch(
      ctx.db,
      "TUTEE",
      cardGroups.map((row) => row.tuteeId),
    );
    for (const g of cardGroups) {
      // Attendance stays with its original evidence actor. Current discipline
      // aggregates exact execution sources and retains the source's own display.
      const currentId = cardExecution.get(g.tuteeId)!;
      const recipients =
        currentId === g.tuteeId
          ? [get(g.tuteeId)]
          : [get(g.tuteeId), get(currentId)];
      for (const e of recipients) {
        const n = g._count._all;
        if (g.reviewStatus === "VALID") {
          if (g.color === "YELLOW") e.validYellow += n;
          else e.validRed += n;
        } else if (g.reviewStatus === "PENDING") {
          if (g.color === "YELLOW") e.pendingYellow += n;
          else e.pendingRed += n;
        }
        // INVALID cards are ignored (don't count toward standing).
      }
    }

    const result: Record<
      string,
      {
        sessions: number;
        present: number;
        excused: number;
        unexcused: number;
        validYellow: number;
        validRed: number;
        effectiveReds: number;
        removalPending: boolean;
      }
    > = {};
    for (const [id, e] of byTutee) {
      const s = standingFromCounts(e);
      result[id] = {
        sessions: e.sessions,
        present: e.present,
        excused: e.excused,
        unexcused: e.unexcused,
        validYellow: s.validYellow,
        validRed: s.validRed,
        effectiveReds: s.effectiveReds,
        removalPending: s.removalPending,
      };
    }
    return result;
  }),

  tutees: viewerProcedure.query(async ({ ctx }) => {
    const isViewer = ctx.portalAccess.maskManagementData;
    const active = await getActivePeriodOrNull(ctx.db);
    const periodKey = active ? `${active.schoolYear} ${active.quarter}` : null;
    const [tutees, removed, signupBundle] = await Promise.all([
      ctx.db.tutee.findMany({
        orderBy: [{ status: "asc" }, { englishName: "asc" }],
        include: {
          user: {
            select: {
              id: true,
              name: true,
              alternativeNames: true,
              profileVersion: true,
              academicProfile: true,
              username: true,
              email: true,
              emailVerifiedAt: true,
            },
          },
          firstChoice: { select: { id: true, name: true } },
          secondChoice: { select: { id: true, name: true } },
          availabilities: {
            include: {
              slot: {
                select: {
                  id: true,
                  label: true,
                  dayOfWeek: true,
                  startMin: true,
                  endMin: true,
                },
              },
            },
          },
        },
      }),
      // Identities punishment-removed in the current period (for the same-person re-signup flag).
      periodKey
        ? ctx.db.tuteeRemovalRequest.findMany({
            where: {
              kind: "PUNISHMENT",
              state: "APPROVED",
              removedPeriodKey: periodKey,
              tutee: { is: { status: "INACTIVE" } },
            },
            select: {
              tutee: {
                select: {
                  id: true,
                  englishName: true,
                  email: true,
                  phone: true,
                },
              },
            },
          })
        : Promise.resolve([]),
      isViewer ? Promise.resolve(null) : getSignupSettingsBundle(ctx.db),
    ]);

    const norm = (s: string | null | undefined) => {
      const v = s?.trim().toLowerCase();
      if (!v) return null;
      return v;
    };
    const bannedNames = new Set(
      removed.map((r) => norm(r.tutee.englishName)).filter(Boolean),
    );
    const bannedEmails = new Set(
      removed.map((r) => norm(r.tutee.email)).filter(Boolean),
    );
    const bannedPhones = new Set(
      removed.map((r) => norm(r.tutee.phone)).filter(Boolean),
    );

    // Resolve enrollment periods in one query; historical grades must never borrow today's year.
    const [retainedOwners, enrollmentTerms, correctedAcademics] =
      await Promise.all([
        historicalOwners(
          ctx.db,
          tutees.map((row) => row.id),
        ),
        ctx.db.term.findMany({
          where: {
            id: {
              in: [
                ...new Set(
                  tutees.flatMap((row) =>
                    row.intakeTermId ? [row.intakeTermId] : [],
                  ),
                ),
              ],
            },
          },
          select: { id: true, schoolYear: true, quarter: true },
        }),
        ctx.db.historicalAcademicRecord.findMany({
          where: {
            id: {
              in: tutees.map((row) => legacyAcademicRecordId("TUTEE", row.id)),
            },
          },
          select: {
            tuteeId: true,
            rawGrade: true,
            schoolYear: true,
            academicallyGraduated: true,
            corrections: {
              orderBy: { revision: "desc" },
              take: 1,
              select: { rawGrade: true, schoolYear: true },
            },
          },
        }),
      ]);
    const correctionsByTutee = new Map(
      correctedAcademics.map((row) => [
        row.tuteeId,
        row.corrections[0] ?? null,
      ]),
    );
    // Current-account synchronization can change roster mirrors after preservation.
    // Summaries must prefer the saved original, including deliberately unknown values.
    const originalsByTutee = new Map(
      correctedAcademics.map(
        ({ tuteeId, rawGrade, schoolYear, academicallyGraduated }) => [
          tuteeId,
          { rawGrade, schoolYear, academicallyGraduated },
        ],
      ),
    );
    const periods = new Map(
      enrollmentTerms.map(({ id, ...period }) => [id, period]),
    );
    // Legacy public signup review is not part of participant-facing roster scalars.
    const invalidities = await ctx.db.tuteeRequestInvalidity.findMany({
      where: { tuteeId: { in: tutees.map((row) => row.id) } },
    });
    const invaliditiesByTutee = new Map(
      invalidities.map((row) => [row.tuteeId, row]),
    );
    // Decision snapshots include private intake and ownership evidence. Observers
    // receive no property or query for this management-only retained lifecycle.
    const declines = isViewer
      ? []
      : await ctx.db.legacySignupDecline.findMany({
          where: { tuteeId: { in: tutees.map((row) => row.id) } },
        });
    const declinesByTutee = new Map(
      declines.map((row) => [row.tuteeId, legacySignupDeclineView(row)]),
    );
    // Only current flag generations can move a legacy signup into Needs review.
    // Observers receive no appeal evidence or pending-review signal.
    const flagged = invalidities.filter((row) => row.invalidatedAt);
    const pendingAppeals =
      !isViewer && flagged.length
        ? await ctx.db.requestInvalidityAppeal.findMany({
            where: {
              status: "PENDING",
              notice: {
                requestKind: "signup",
                OR: flagged.map((row) => ({
                  requestId: row.tuteeId,
                  requestVersion: row.invalidityVersion,
                })),
              },
            },
            select: { notice: { select: { requestId: true } } },
          })
        : [];
    const pendingAppealIds = new Set(
      pendingAppeals.map((row) => row.notice.requestId),
    );
    return tutees.map((t) => {
      // Flag a (still-pending) re-signup that matches a banned identity this quarter — by exact
      // name / email / phone — so an admin can vet it. Never auto-blocks; it just labels.
      const match =
        t.status === "PENDING"
          ? {
              name:
                !!norm(t.englishName) && bannedNames.has(norm(t.englishName)),
              email: !!norm(t.email) && bannedEmails.has(norm(t.email)),
              phone: !!norm(t.phone) && bannedPhones.has(norm(t.phone)),
            }
          : null;
      const bannedMatch =
        match && (match.name || match.email || match.phone) ? match : null;
      // Withhold staff free-text (notes) and the tutee's typed legal-name signature from VIEWER.
      const owner = t.user ?? retainedOwners.get(t.id) ?? null;
      const historical = isHistoricalTutee(t, active?.termId ?? null);
      const historicalGrade = historical || correctionsByTutee.has(t.id);
      const enrollmentPeriod = t.intakeTermId
        ? (periods.get(t.intakeTermId) ?? null)
        : null;
      const academic = academicSummary(
        owner?.academicProfile ??
          legacyAcademic(t.gradeLevel, t.academicallyGraduated),
        active?.schoolYear,
      );
      const enrollmentCorrection = correctionsByTutee.get(t.id) ?? null;
      const enrollmentOriginal = originalsByTutee.get(t.id) ?? null;
      return isViewer
        ? {
            ...t,
            hasPendingInvalidityAppeal: false,
            ...requestInvalidity(
              invaliditiesByTutee.get(t.id) ?? emptyRequestInvalidity,
              false,
            ),
            notes: null,
            signatureName: null,
            contactMissingPhone: null,
            bannedMatch,
            academic,
            owner,
            historical,
            historicalGrade,
            enrollmentPeriod,
            enrollmentCorrection,
            enrollmentOriginal,
          }
        : {
            ...t,
            signupDecline: declinesByTutee.get(t.id) ?? null,
            hasPendingInvalidityAppeal: pendingAppealIds.has(t.id),
            ...requestInvalidity(
              invaliditiesByTutee.get(t.id) ?? emptyRequestInvalidity,
            ),
            contactMissingPhone: signupBundle
              ? missingPhoneForStoredContact(
                  t.preferredContact,
                  t.phone,
                  signupBundle.contactConfig,
                )
              : false,
            bannedMatch,
            academic,
            owner,
            historical,
            historicalGrade,
            enrollmentPeriod,
            enrollmentCorrection,
            enrollmentOriginal,
          };
    });
  }),
  rooms: viewerProcedure.query(({ ctx }) =>
    ctx.db.room.findMany({
      orderBy: [...programRoomOrder],
      include: {
        allowedSlots: {
          select: { slotId: true },
          orderBy: { slotId: "asc" },
        },
        unavailabilities: {
          orderBy: [{ dayOfWeek: "asc" }, { startMin: "asc" }],
        },
      },
    }),
  ),
  terms: viewerProcedure.query(({ ctx }) =>
    ctx.db.term.findMany({ orderBy: { createdAt: "desc" } }),
  ),
  subjects: viewerProcedure.query(({ ctx }) => courseChoices(ctx.db)),

  /** Concrete approved eligibility; consumers must not infer it from application intents. */
  subjectEligibility: viewerProcedure.query(({ ctx }) =>
    ctx.db.qualificationGrant.findMany({
      where: { qualification: { status: "APPROVED" } },
      distinct: ["tutorId", "subjectId"],
      select: { tutorId: true, subjectId: true },
    }),
  ),
  courseGroups: viewerProcedure.query(({ ctx }) =>
    ctx.db.courseGroup.findMany({
      orderBy: [{ rank: "asc" }, { id: "asc" }],
      include: {
        subjects: {
          include: { level: true },
          orderBy: [
            { level: { rank: "asc" } },
            { level: { id: "asc" } },
            { id: "asc" },
          ],
        },
      },
    }),
  ),
  saveCourseGroup: adminProcedure
    .input(courseGroupInput)
    .mutation(({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        // Direct adminProcedure (trpc.ts) and approval.decide replay (approval.ts)
        // already hold username-namespace and User FOR SHARE before course-catalogue;
        // avoid double-bumping UsernameNamespaceGuard (#1186) while re-checking live authority.
        if (!ctx.catalogueActorPrelocked) {
          await lockUsernameNamespace(tx);
        }
        await activeManagementActor(tx, ctx.session.user.id, false, {
          prelocked: ctx.catalogueActorPrelocked,
        });
        return saveCourseGroup(tx, input);
      }),
    ),
  reorderCatalogue: adminProcedure
    .input(
      z.object({
        kind: z.enum(["levels", "groups"]),
        ids: z.array(cuid).max(500),
        expectedIds: z.array(cuid).max(500).optional(),
      }),
    )
    .mutation(({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        await lockUsernameNamespace(tx);
        await activeManagementActor(tx, ctx.session.user.id);
        return reorderCatalogue(tx, input.kind, input.ids, input.expectedIds);
      }),
    ),
  subjectLevels: viewerProcedure.query(({ ctx }) =>
    ctx.db.subjectLevel.findMany({
      orderBy: [{ rank: "asc" }, { id: "asc" }],
    }),
  ),
  createSubjectLevel: adminProcedure
    .input(
      z.object({
        name: z.string().trim().min(1).max(60),
        prefix: z.string().trim().max(60).optional(),
        rank: z.number().int().min(-100_000).max(100_000).default(0),
        apScored: z.boolean().default(false),
      }),
    )
    .mutation(({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        await lockUsernameNamespace(tx);
        await activeManagementActor(tx, ctx.session.user.id);
        await lockCatalogue(tx);
        return tx.subjectLevel.create({
          data: {
            ...input,
            prefix:
              input.prefix ??
              (input.name.toLowerCase() === "standard" ? "" : input.name),
          },
        });
      }),
    ),
  updateSubjectLevel: adminProcedure
    .input(
      z.object({
        id: cuid,
        name: z.string().trim().min(1).max(60).optional(),
        prefix: z.string().trim().max(60).optional(),
        rank: z.number().int().min(-100_000).max(100_000).optional(),
        apScored: z.boolean().optional(),
        active: z.boolean().optional(),
        expectedLevel: z
          .object({
            name: z.string(),
            prefix: z.string(),
            rank: z.number().int(),
            apScored: z.boolean(),
            active: z.boolean(),
          })
          .optional(),
      }),
    )
    .mutation(({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        // Direct adminProcedure (trpc.ts) and approval.decide replay (approval.ts)
        // already hold username-namespace and User FOR SHARE before course-catalogue.
        if (!ctx.catalogueActorPrelocked) {
          await lockUsernameNamespace(tx);
        }
        await activeManagementActor(tx, ctx.session.user.id, false, {
          prelocked: ctx.catalogueActorPrelocked,
        });
        await lockCatalogue(tx);
        const { id, expectedLevel, ...data } = input;
        if (expectedLevel) {
          const current = await tx.subjectLevel.findUnique({
            where: { id },
            select: {
              name: true,
              prefix: true,
              rank: true,
              apScored: true,
              active: true,
            },
          });
          if (!current) {
            staleConflict();
          }
          if (
            current.name !== expectedLevel.name ||
            current.prefix !== expectedLevel.prefix ||
            current.rank !== expectedLevel.rank ||
            current.apScored !== expectedLevel.apScored ||
            current.active !== expectedLevel.active
          ) {
            staleConflict();
          }
        }
        const level = await tx.subjectLevel.update({ where: { id }, data });
        if (input.prefix !== undefined) {
          const variants = await tx.subject.findMany({
            where: { levelId: id },
          });
          for (const variant of variants)
            await writeVariant(tx, {
              id: variant.id,
              baseName: variant.baseName || variant.name,
              levelId: id,
              active: variant.active,
            });
        }
        return level;
      }),
    ),
  deleteSubjectLevel: adminProcedure
    .input(z.object({ id: cuid }))
    .mutation(({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        await lockUsernameNamespace(tx);
        await activeManagementActor(tx, ctx.session.user.id);
        await lockCatalogue(tx);
        if (await tx.subject.count({ where: { levelId: input.id } }))
          throw new TRPCError({
            code: "BAD_REQUEST",
            message:
              "This level has subject variants. Retain it to preserve their meaning.",
          });
        return tx.subjectLevel.delete({ where: { id: input.id } });
      }),
    ),
  timeSlots: viewerProcedure.query(({ ctx }) =>
    ctx.db.timeSlot.findMany({
      orderBy: [{ dayOfWeek: "asc" }, { startMin: "asc" }],
    }),
  ),

  // --------------------------------------------------------------------------
  // Pairings (+ room grid)
  // --------------------------------------------------------------------------
  // "Current pairings" = those in the active term. A program refresh activates a new term, so
  // the board clears automatically; past terms' pairings remain for history but aren't shown here.
  pairings: viewerProcedure.query(async ({ ctx }) => {
    const isViewer = ctx.portalAccess.maskManagementData;
    const superseded = await supersededPairingIds(ctx.db);
    const pairings = await ctx.db.pairing.findMany({
      where: {
        id: { notIn: superseded },
        term: { active: true },
        ...activePairingRosterWhere(superseded),
      },
      orderBy: [{ dayOfWeek: "asc" }, { startMin: "asc" }],
      include: {
        tutor: true,
        room: true,
        term: true,
        timeSlot: true,
        group: { select: { primaryPairingId: true } },
        tutees: { include: { tutee: true } },
      },
    });
    if (!isViewer) return pairings;
    // Withhold staff free-text (notes) + the tutee's signature from VIEWER.
    return pairings.map((p) => ({
      ...p,
      tutees: p.tutees.map((pt) => ({
        ...pt,
        tutee: { ...pt.tutee, notes: null, signatureName: null },
      })),
    }));
  }),

  createPairing: adminProcedure
    .input(
      z.object({
        overrideTicket: z.string().optional(),
        clientKey: z.string().uuid().optional(),
        tutorId: cuid,
        roomId: roomReference.optional(),
        roomMode: z.enum(["AUTO", "FIXED", "NONE"]).optional(),
        // Pairings are scheduled by picking a published time slot — the slot is the single
        // source of truth for day/start/end (no free-form time entry).
        timeSlotId: cuid,
        subject: z.string().min(1),
        subjectId: cuid.optional(),
        tuteeIds: z.array(cuid).max(100).default([]),
        reason: optionalReason,
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const { tuteeIds, tutorId, roomId, timeSlotId, subject } = input;
      // Confirmation evidence and catalogue identity are never spread into Pairing columns.
      const data = { tutorId, roomId, timeSlotId, subject };
      return inTransaction(ctx.db, async (tx) => {
        await lockEntity(tx, "program:period");
        await lockUsernameNamespace(tx);
        await activeManagementActor(tx, ctx.session.user.id);
        await lockCatalogue(tx);
        const receipt = await pairingCreationReceipt(
          tx,
          ctx.session.user.id,
          input,
        );
        if (receipt?.replay) return receipt.replay;
        await enforceAssignmentQualification(
          tx,
          ctx.session.user.id,
          "admin.createPairing",
          input,
        );
        // Acquire planned-room-schedule -> session-planning before student-survey:* / tutee:*
        // so allocateRoom -> assertSessionPlanningWeeklyAvailable never inverts lock order.
        await lockSessionPlanning(tx);

        // New pairings always belong to the active program period.
        const [slot, period] = await Promise.all([
          resolveSlot(tx, input.timeSlotId),
          getActivePeriod(tx),
        ]);
        const allocation = await allocateRoom(
          tx,
          {
            termId: period.termId,
            tutorId,
            tuteeIds,
            timeSlotId: input.timeSlotId,
            scheduleConfirmed: true,
            dayOfWeek: slot.dayOfWeek,
            startMin: slot.startMin,
            endMin: slot.endMin,
          },
          input,
        );
        // Generic roster tools share the same request lock and first-assignment clock.
        // Pre-lock all tutees in canonical two-phase order (sorted student-survey:* -> sorted tutee:*)
        // before per-tutee assignability checks so mixed legacy+survey or email-vs-ID orders never invert.
        const uniqueSortedTuteeIds = [...new Set(tuteeIds)].sort();
        await lockStudentRequestsInCanonicalOrder(tx, uniqueSortedTuteeIds);
        for (const tuteeId of uniqueSortedTuteeIds)
          await assertStudentRequestAssignable(
            tx,
            tuteeId,
            {
              subject,
              ...(input.subjectId ? { subjectId: input.subjectId } : {}),
            },
            { prelocked: true },
          );
        const pairing = await tx.pairing.create({
          data: {
            ...data,
            ...allocationData(allocation),
            termId: period.termId,
            scheduleConfirmed: true,
            dayOfWeek: slot.dayOfWeek,
            startMin: slot.startMin,
            endMin: slot.endMin,
            tutees: { create: tuteeIds.map((tuteeId) => ({ tuteeId })) },
          },
        });
        for (const tuteeId of uniqueSortedTuteeIds)
          await stampStudentAssignment(tx, tuteeId);
        await notifyRoomShortage(tx, pairing.id, allocation);
        if (receipt)
          await tx.pairingCreationRequest.create({
            data: {
              actorId: receipt.actorId,
              clientKey: receipt.clientKey,
              payloadHash: receipt.payloadHash,
              pairingId: pairing.id,
            },
          });
        await recordAudit(
          {
            userId: ctx.session.user.id,
            userName: ctx.session.user.name,
            role: ctx.session.role,
            operation: "admin.createPairing",
            action: `Created pairing (${pairing.subject})`,
            entity: "Pairing",
            entityId: pairing.id,
            after: pairing,
            reason: input.reason,
          },
          tx,
        );
        // Nested roster writes advance the independent schedule snapshot in the database.
        return {
          ...(await tx.pairing.findUniqueOrThrow({
            where: { id: pairing.id },
          })),
          roomOutcome: allocation.roomOutcome,
        };
      });
    }),

  updatePairing: adminProcedure
    .input(
      z.object({
        overrideTicket: z.string().optional(),
        id: cuid,
        tutorId: cuid,
        roomId: roomReference.nullable().optional(),
        roomMode: z.enum(["AUTO", "FIXED", "NONE"]).optional(),
        releaseRoomToAuto: z.boolean().optional(),
        expectedRoomVersion: z.number().int().nonnegative().optional(),
        timeSlotId: cuid,
        subject: z.string().min(1),
        subjectId: cuid.optional(),
        tuteeIds: z.array(cuid).max(100),
        reason: optionalReason,
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const { id, tuteeIds, tutorId, timeSlotId, subject } = input;
      const data = { tutorId, timeSlotId, subject };
      // Replace roster atomically; day/start/end follow the chosen slot.
      return inTransaction(ctx.db, async (tx) => {
        await lockEntity(tx, "program:period");
        await lockUsernameNamespace(tx);
        await activeManagementActor(tx, ctx.session.user.id);
        await lockCatalogue(tx);
        await assertOperationalPairing(tx, input.id);
        await enforceAssignmentQualification(
          tx,
          ctx.session.user.id,
          "admin.updatePairing",
          input,
        );
        await assertHeadDiscretionarySignupChange(
          tx,
          ctx.session.user.id,
          "admin.updatePairing",
          input,
        );
        // Acquire planned-room-schedule -> session-planning upfront so retainGroup === true
        // (which calls allocateAndPersistRoomUnit -> allocateRoom -> lockSessionPlanning
        // after roster updates) never acquires session-planning after student-survey:* / tutee:*.
        await lockSessionPlanning(tx);
        const current = await tx.pairing.findUniqueOrThrow({
          where: { id },
          include: roomUnitInclude,
        });
        const slot = await resolveSlot(tx, input.timeSlotId, {
          allowRetiredSlotId: current.timeSlotId,
        });

        assertRoomVersion(current, input.expectedRoomVersion);
        // Retained roster/subject edits preserve an explicit group. Independent
        // tutor, schedule or room-intent edits keep the existing member-detach rule.
        const requestedMode =
          input.roomMode ??
          (input.roomId
            ? "FIXED"
            : input.roomId === null
              ? "NONE"
              : current.roomMode);
        const retainGroup =
          current.groupId &&
          tutorId === current.tutorId &&
          timeSlotId === current.timeSlotId &&
          requestedMode === current.roomMode &&
          (requestedMode !== "FIXED" ||
            input.roomId === undefined ||
            input.roomId === current.roomId);
        await assertPairingGroupsRemainEligible(tx, {
          replacement: { id, subject, tuteeIds, detach: !retainGroup },
        });
        const existingTuteeIds = [...current.tutees]
          .map((row) => row.tuteeId)
          .sort();
        const nextTuteeIds = [...tuteeIds].sort();
        const rosterChanged =
          existingTuteeIds.length !== nextTuteeIds.length ||
          existingTuteeIds.some((value, idx) => value !== nextTuteeIds[idx]);
        const identityChanged =
          tutorId !== current.tutorId ||
          subject !== current.subject ||
          rosterChanged ||
          Boolean(current.groupId && !retainGroup);
        const scheduleChanged =
          current.scheduleConfirmed &&
          (slot.dayOfWeek !== current.dayOfWeek ||
            slot.startMin !== current.startMin ||
            slot.endMin !== current.endMin);
        let scheduleEffectiveFrom = current.scheduleEffectiveFrom;
        if (identityChanged || !current.scheduleConfirmed) {
          scheduleEffectiveFrom = null;
        } else if (scheduleChanged) {
          const now = new Date();
          const [timeZone, calendarDays] = await Promise.all([
            getProgramTimeZone(tx),
            tx.schoolCalendarDay.findMany(),
          ]);
          const effectiveFrom = nextRecurringEffectiveDate(
            now,
            timeZone,
            calendarDays,
          );
          await materializePreCutoverPlansForPairings(
            tx,
            [id],
            effectiveFrom,
            now,
          );
          scheduleEffectiveFrom = effectiveFrom;
        }
        const allocation = retainGroup
          ? { ...current, roomOutcome: "RETAINED" as const }
          : await allocateRoom(
              tx,
              {
                id,
                tutorId,
                tuteeIds,
                timeSlotId,
                scheduleConfirmed: true,
                effectiveFrom: scheduleEffectiveFrom,
                termId: current.termId,
                dayOfWeek: slot.dayOfWeek,
                startMin: slot.startMin,
                endMin: slot.endMin,
              },
              input,
              current,
            );
        // Pre-lock both existing (removed/retained) and next tutees in canonical two-phase
        // order (sorted student-survey:* -> sorted tutee:*) before assignability checks and
        // roster writes. Only check assignability on next tutees so removed tutees that were
        // closed or withdrawn can still be cleanly detached.
        const uniqueNextTuteeIds = [...new Set(tuteeIds)].sort();
        await lockStudentRequestsInCanonicalOrder(tx, [
          ...existingTuteeIds,
          ...uniqueNextTuteeIds,
        ]);
        for (const tuteeId of uniqueNextTuteeIds)
          await assertStudentRequestAssignable(
            tx,
            tuteeId,
            {
              subject,
              ...(input.subjectId ? { subjectId: input.subjectId } : {}),
            },
            { prelocked: true },
          );
        await tx.pairingTutee.deleteMany({ where: { pairingId: id } });
        const pairing = await tx.pairing.update({
          where: { id },
          data: {
            ...data,
            ...allocationData(allocation),
            ...(current.groupId && !retainGroup ? { groupId: null } : {}),
            roomVersion: { increment: 1 },
            scheduleConfirmed: true,
            scheduleEffectiveFrom,
            dayOfWeek: slot.dayOfWeek,
            startMin: slot.startMin,
            endMin: slot.endMin,
            tutees: { create: tuteeIds.map((tuteeId) => ({ tuteeId })) },
          },
        });
        if (current.groupId && pairing.groupId !== current.groupId) {
          await reconcilePairingGroupAfterMemberRemoval(tx, current.groupId);
        }
        for (const tuteeId of uniqueNextTuteeIds)
          await stampStudentAssignment(tx, tuteeId);
        await recordAudit(
          {
            userId: ctx.session.user.id,
            userName: ctx.session.user.name,
            role: ctx.session.role,
            operation: "admin.updatePairing",
            action: `Updated pairing (${pairing.subject})`,
            entity: "Pairing",
            entityId: pairing.id,
            before: current,
            after: pairing,
            reason: input.reason,
          },
          tx,
        );
        if (retainGroup) {
          const selected = await tx.pairing.findUniqueOrThrow({
            where: { id },
            include: roomUnitInclude,
          });
          return allocateAndPersistRoomUnit(tx, selected, {
            ...input,
            expectedRoomVersion: undefined,
          });
        }
        await notifyRoomShortage(
          tx,
          pairing.id,
          allocation,
          current.roomShortageKey,
        );
        return {
          ...(await tx.pairing.findUniqueOrThrow({
            where: { id: pairing.id },
          })),
          roomOutcome: allocation.roomOutcome,
        };
      });
    }),

  /** Room intent is its own save scope: never replace a roster or consume an assignment ticket. */
  setPairingRoom: adminProcedure
    .input(
      z.object({
        id: cuid,
        expectedRoomVersion: z.number().int().nonnegative(),
        roomMode: z.enum(["AUTO", "FIXED", "NONE"]),
        roomId: roomReference.nullable().optional(),
        releaseRoomToAuto: z.boolean().optional(),
      }),
    )
    .mutation(({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        await lockEntity(tx, "program:period");
        await lockUsernameNamespace(tx);
        await activeManagementActor(tx, ctx.session.user.id);
        await lockPlannedRoomSchedule(tx);
        const pairing = await tx.pairing.findFirst({
          where: {
            id: input.id,
            AND: [{ id: { notIn: await supersededPairingIds(tx) } }],
            term: { active: true },
          },
          include: roomUnitInclude,
        });
        if (!pairing)
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Current pairing not found.",
          });
        return allocateAndPersistRoomUnit(tx, pairing, input);
      }),
    ),

  /** Room-only recovery deliberately leaves roster and qualification/ticket evidence alone. */
  retryRoomAllocation: adminProcedure
    .input(
      z.object({
        id: cuid,
        expectedRoomVersion: z.number().int().nonnegative(),
      }),
    )
    .mutation(({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        await lockEntity(tx, "program:period");
        await lockUsernameNamespace(tx);
        await activeManagementActor(tx, ctx.session.user.id);
        await lockPlannedRoomSchedule(tx);
        const pairing = await tx.pairing.findFirst({
          where: {
            id: input.id,
            AND: [{ id: { notIn: await supersededPairingIds(tx) } }],
            term: { active: true },
          },
          include: roomUnitInclude,
        });
        if (!pairing)
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Current pairing not found.",
          });
        assertRoomVersion(pairing, input.expectedRoomVersion);
        if (pairing.roomMode !== "AUTO" || !pairing.roomNeedsAssignment)
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "Only an automatic room shortage can be retried.",
          });
        return allocateAndPersistRoomUnit(tx, pairing, {
          expectedRoomVersion: input.expectedRoomVersion,
        });
      }),
    ),

  /** One reviewed batch owns complete reservation units; never move assigned rooms. */
  autoAssignUnassignedRooms: adminProcedure
    .input(bulkRoomAllocationInput)
    .mutation(({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        await lockEntity(tx, "program:period");
        await lockUsernameNamespace(tx);
        await activeManagementActor(tx, ctx.session.user.id);
        return autoAssignUnassignedRooms(tx, input);
      }),
    ),

  deletePairing: adminProcedure
    .input(z.object({ id: cuid, reason: optionalReason }))
    .mutation(async ({ ctx, input }) => {
      return inTransaction(ctx.db, async (tx) => {
        await lockEntity(tx, "program:period");
        await lockUsernameNamespace(tx);
        await activeManagementActor(tx, ctx.session.user.id);
        await assertOperationalPairing(tx, input.id);
        await lockCatalogue(tx);
        await assertHeadDiscretionarySignupChange(
          tx,
          ctx.session.user.id,
          "admin.deletePairing",
          input,
        );
        await lockSessionPlanning(tx);
        await assertPairingGroupsRemainEligible(tx, {
          pairingIds: [input.id],
          removePairingIds: [input.id],
        });
        const { staleRequestAssignments } =
          await assertNoPublishedPairingDeletion(tx, input.id);
        const sessions = await tx.session.count({
          where: { pairingId: input.id },
        });
        if (sessions > 0) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "Cannot delete a pairing that has attendance submissions.",
          });
        }
        if (staleRequestAssignments.length > 0) {
          await lockStudentRequestExecution(
            tx,
            staleRequestAssignments.flatMap((row) => [
              row.tuteeId,
              row.sourceTuteeId,
            ]),
          );
          await tx.studentRequestExecutionAssignment.updateMany({
            where: { pairingId: input.id, releasedAt: null },
            data: { releasedAt: new Date(), revision: { increment: 1 } },
          });
        }
        await tx.pairingTutee.deleteMany({ where: { pairingId: input.id } });
        const deleted = await tx.pairing.delete({ where: { id: input.id } });
        if (deleted.groupId) {
          await reconcilePairingGroupAfterMemberRemoval(tx, deleted.groupId);
        }
        await recordAudit(
          {
            userId: ctx.session.user.id,
            userName: ctx.session.user.name,
            role: ctx.session.role,
            operation: "admin.deletePairing",
            action: `Deleted pairing (${deleted.subject})`,
            entity: "Pairing",
            entityId: deleted.id,
            before: deleted,
            after: null,
            reason: input.reason,
          },
          tx,
        );
        return deleted;
      });
    }),

  // --------------------------------------------------------------------------
  // Submissions (all sessions)
  // --------------------------------------------------------------------------
  sessions: viewerProcedure
    .input(
      z
        .object({ tutorId: cuid.optional(), month: monthInput.optional() })
        .optional(),
    )
    .query(async ({ ctx, input }) => {
      // Default to the current month so this never loads the program's entire history.
      // The submissions page lets a coordinator pick any month; broader views get pagination later.
      const month = input?.month ?? monthKey(new Date());
      const rows = await ctx.db.session.findMany({
        where: {
          month,
          ...(input?.tutorId ? { tutorId: input.tutorId } : {}),
        },
        orderBy: [{ date: "desc" }, { createdAt: "desc" }, { id: "asc" }],
        include: {
          tutor: { select: { englishName: true } },
          pairing: { select: { subject: true } },
          tutees: { include: { tutee: { select: { englishName: true } } } },
        },
      });
      // Combined pairing blocks store one Session row per pairing linked by mergeGroupId;
      // collapse them here so attendance lists show one session with all tutees and subjects.
      return consolidateSessionBlocks(rows);
    }),

  // --------------------------------------------------------------------------
  // Program period (current quarter/semester) + history
  // --------------------------------------------------------------------------
  /** The active period plus a preview of what the next refresh would advance to. */
  currentPeriod: viewerProcedure.query(async ({ ctx }) => {
    const active = await getActivePeriodOrNull(ctx.db);
    if (!active) return null;
    // Quarter System off => semester mode. The current label uses the current effective mode; the
    // "next" preview uses the about-to-apply mode (a staged toggle activates at the next refresh).
    const qs = await ctx.db.programFeature.findUnique({
      where: { key: "QUARTER_SYSTEM" },
      select: { enabled: true, pendingEnabled: true },
    });
    const curSemester = !(qs?.enabled ?? true);
    const nextSemester = !(qs?.pendingEnabled ?? qs?.enabled ?? true);
    const from = { schoolYear: active.schoolYear, quarter: active.quarter };
    const np = nextPeriod(from, nextSemester);
    const yearCross = crossesYear(from, np);
    return {
      // These flags distinguish proposal access from direct application in Program & Refresh.
      canEdit: ["ADMIN", "HEAD"].includes(ctx.session.role),
      canApply: ctx.session.role === "HEAD",
      termId: active.termId,
      schoolYear: active.schoolYear,
      quarter: active.quarter,
      semester: active.semester,
      quarterSystemEnabled: !curSemester,
      startDate: termDateKey(active.startDate),
      endDate: termDateKey(active.endDate),
      name: curSemester ? periodLabel(from, true) : active.name,
      recruitment: {
        tutor: recruitmentWindow(active, "tutor"),
        tutee: recruitmentWindow(active, "tutee"),
      },
      signupOpensAt: active.signupOpensAt,
      signupPreviewUrl: active.signupPreviewUrl,
      signupIsOpen:
        recruitmentStatus(recruitmentWindow(active, "tutee")) === "open",
      next: {
        schoolYear: np.schoolYear,
        quarter: np.quarter,
        semester: quarterSemester(np.quarter),
        name: periodLabel(np, nextSemester),
        crossesSemester: crossesSemester(from, np),
        crossesYear: yearCross,
        // Quarter mode: G12 graduate entering Q4. Semester mode: at the year boundary (no Q4).
        graduates: nextSemester ? yearCross : np.quarter === "Q4",
      },
    };
  }),

  /** Every program period on record (one per quarter ever activated) — for history selectors. */
  periods: viewerProcedure.query(({ ctx }) =>
    ctx.db.term.findMany({
      orderBy: [{ schoolYear: "desc" }, { quarter: "desc" }],
      select: { schoolYear: true, quarter: true, active: true },
    }),
  ),

  /**
   * Per-tutor service hours + program attendance for a period. Scope resolution:
   *   quarter given -> that quarter; else semester given -> that semester's two quarters;
   *   else a schoolYear given (no semester/quarter) -> the whole year;
   *   else (no input) -> the active period's current semester (the live "this semester" view).
   */
  periodSummary: viewerProcedure
    .input(
      z
        .object({
          schoolYear: z.string().optional(),
          semester: z.enum(["S1", "S2"]).optional(),
          quarter: z.enum(QUARTERS).optional(),
          // Narrow to a single calendar month ("YYYY-MM"); overrides the period scope above.
          month: monthInput.optional(),
        })
        .optional(),
    )
    .query(async ({ ctx, input }) => {
      const active = await getActivePeriod(ctx.db);
      const schoolYear = input?.schoolYear ?? active.schoolYear;
      let quarters: Quarter[];
      let label: string;
      if (input?.quarter) {
        quarters = [input.quarter];
        label = `${schoolYear} ${input.quarter}`;
      } else if (input?.semester) {
        quarters = semesterQuarters(input.semester);
        label = `${schoolYear} ${input.semester}`;
      } else if (input?.schoolYear) {
        quarters = [...QUARTERS];
        label = schoolYear;
      } else {
        quarters = semesterQuarters(active.semester);
        label = `${schoolYear} ${active.semester}`;
      }
      // Service hours are month-stamped, so a month filter is exact; otherwise scope by the
      // quarter(s) of the chosen period.
      const periodWhere = input?.month
        ? { month: input.month }
        : { schoolYear, quarter: { in: quarters } };
      if (input?.month) label = input.month;

      const { rows, totals } = await serviceHoursSummary(ctx.db, periodWhere);

      return {
        scope: { schoolYear, quarters, label },
        rows,
        totals,
      };
    }),

  /**
   * Comprehensive program report for a period — general stats + detailed entries — backing the
   * Reports page and its print/CSV exports. Scope resolves like periodSummary (quarter / semester /
   * whole year / month). Service-hour data (sessions, adjustments) is scoped by its exact
   * schoolYear+quarter (or month) stamp; everything else (cards, meetings, applications, signups,
   * removals, requests) is scoped by a calendar window derived from the matching Term rows (a
   * term's createdAt marks its start, the next term's its end). `depth` controls how much is
   * gathered (summary → detailed → full). PII (emails/phone/contact) is masked for VIEWER or
   * whenever `maskPii` is set, so any admin can export an anonymized copy.
   */
  periodReport: viewerProcedure
    .input(
      z.object({
        schoolYear: z.string().optional(),
        semester: z.enum(["S1", "S2"]).optional(),
        quarter: z.enum(QUARTERS).optional(),
        month: monthInput.optional(),
        depth: z.enum(["summary", "detailed", "full"]).default("summary"),
        maskPii: z.boolean().default(false),
        limit: z
          .number()
          .int()
          .min(1)
          .max(PERIOD_REPORT_MAX_ROWS)
          .default(PERIOD_REPORT_MAX_ROWS),
      }),
    )
    .query(async ({ ctx, input }) => {
      let acquiredFullSlot = false;
      if (input.depth === "full") {
        if (fullPeriodReportInFlight >= MAX_FULL_PERIOD_REPORT_CONCURRENCY) {
          throw new TRPCError({
            code: "TOO_MANY_REQUESTS",
            message:
              "Another full period report is already running. Try again shortly.",
          });
        }
        const limit = rateLimit(
          `admin:periodReport:full:${ctx.session.user.id}`,
          FULL_PERIOD_REPORT_RATE_LIMIT,
        );
        if (!limit.ok) {
          throw new TRPCError({
            code: "TOO_MANY_REQUESTS",
            message:
              "Too many full period report exports. Please wait before trying again.",
          });
        }
        fullPeriodReportInFlight += 1;
        acquiredFullSlot = true;
      }
      try {
      const rowLimit = input.limit;
      const queryTake = rowLimit + 1;
      const active = await getActivePeriod(ctx.db);
      const schoolYear = input.schoolYear ?? active.schoolYear;
      let quarters: Quarter[];
      let label: string;
      if (input.quarter) {
        quarters = [input.quarter];
        label = `${schoolYear} ${input.quarter}`;
      } else if (input.semester) {
        quarters = semesterQuarters(input.semester);
        label = `${schoolYear} ${input.semester}`;
      } else if (input.schoolYear) {
        quarters = [...QUARTERS];
        label = schoolYear;
      } else {
        quarters = semesterQuarters(active.semester);
        label = `${schoolYear} ${active.semester}`;
      }
      if (input.month) label = input.month;

      const mask = input.maskPii || ctx.portalAccess.maskManagementData;
      const maskContact = (v: string | null | undefined): string | null =>
        mask ? null : (v ?? null);

      // Calendar window (for createdAt/date-scoped sections) derived from the matching Term rows.
      const allTerms = await ctx.db.term.findMany({
        orderBy: [{ schoolYear: "asc" }, { quarter: "asc" }, { id: "asc" }],
        select: { id: true, schoolYear: true, quarter: true, createdAt: true },
      });
      let windowStart: Date | null = null;
      let windowEnd: Date | null = null;
      let termIds: string[] = [];
      if (input.month) {
        const [y, m] = input.month.split("-").map(Number);
        windowStart = new Date(Date.UTC(y!, (m ?? 1) - 1, 1));
        windowEnd = new Date(Date.UTC(y!, m ?? 1, 1));
      } else {
        const selected = allTerms.filter(
          (tm) => tm.schoolYear === schoolYear && quarters.includes(tm.quarter),
        );
        termIds = selected.map((tm) => tm.id);
        if (selected.length > 0) {
          windowStart = selected.reduce((a, b) =>
            a.createdAt < b.createdAt ? a : b,
          ).createdAt;
          const latest = selected.reduce((a, b) =>
            a.createdAt > b.createdAt ? a : b,
          );
          const idx = allTerms.findIndex((tm) => tm.id === latest.id);
          windowEnd =
            idx >= 0 && idx + 1 < allTerms.length
              ? allTerms[idx + 1]!.createdAt
              : null;
        }
      }
      const wq = windowStart
        ? {
            createdAt: {
              gte: windowStart,
              ...(windowEnd ? { lt: windowEnd } : {}),
            },
          }
        : null;
      const periodWhere = input.month
        ? { month: input.month }
        : { schoolYear, quarter: { in: quarters } };

      const meetingWhere = input.month
        ? { date: { gte: windowStart!, lt: windowEnd! } }
        : { termId: { in: termIds } };
      const patrolWhere = input.month
        ? { createdAt: { gte: windowStart!, lt: windowEnd! } }
        : { termId: { in: termIds } };

      // ---- Always: per-tutor service hours + program attendance + headline counts ----
      let tutors: { id: string; englishName: string; status: string }[];
      let adjAgg: {
        tutorId: string;
        type: string;
        _sum: { amount: number | null };
      }[];
      let sessionSummary: Map<string, { sessions: number; earned: number }>;
      let attendanceCounts: Map<string, number>;
      let servedCount: number;

      if (typeof ctx.db.$queryRaw === "function") {
        const [tutorRows, adjRows, agg] = await Promise.all([
          ctx.db.tutor.findMany({
            orderBy: [{ englishName: "asc" }, { id: "asc" }],
            select: { id: true, englishName: true, status: true },
          }),
          ctx.db.serviceHourAdjustment.groupBy({
            by: ["tutorId", "type"],
            where: periodWhere,
            _sum: { amount: true },
          }),
          aggregateSessionBlocksSql(ctx.db, periodWhere),
        ]);
        tutors = tutorRows;
        adjAgg = adjRows;
        sessionSummary = agg.sessionSummary;
        attendanceCounts = agg.attendanceCounts;
        servedCount = agg.servedCount;
      } else {
        const [tutorRows, sessionRows, adjRows, attendanceRows] =
          await Promise.all([
            ctx.db.tutor.findMany({
              orderBy: [{ englishName: "asc" }, { id: "asc" }],
              select: { id: true, englishName: true, status: true },
            }),
            ctx.db.session.findMany({
              where: periodWhere,
              select: {
                id: true,
                tutorId: true,
                mergeGroupId: true,
                shCount: true,
              },
            }),
            ctx.db.serviceHourAdjustment.groupBy({
              by: ["tutorId", "type"],
              where: periodWhere,
              _sum: { amount: true },
            }),
            ctx.db.sessionTutee.findMany({
              where: { session: periodWhere },
              select: {
                tuteeId: true,
                status: true,
                session: { select: { id: true, mergeGroupId: true } },
              },
            }),
          ]);
        tutors = tutorRows;
        adjAgg = adjRows;
        sessionSummary = summarizeTutorSessionBlocks(sessionRows);
        attendanceCounts = summarizeBlockAttendance(attendanceRows);
        servedCount = new Set(attendanceRows.map((row) => row.tuteeId)).size;
      }

      const punishBy = new Map<string, number>();
      const extraBy = new Map<string, number>();
      for (const a of adjAgg) {
        const m = a.type === "PUNISHMENT" ? punishBy : extraBy;
        m.set(a.tutorId, (m.get(a.tutorId) ?? 0) + (a._sum.amount ?? 0));
      }
      const tutorRows = tutors
        .map((t) => {
          const stats = sessionSummary.get(t.id);
          const earned = cleanServiceHoursSum(stats?.earned ?? 0);
          const extras = cleanServiceHoursSum(extraBy.get(t.id) ?? 0);
          const punishments = cleanServiceHoursSum(punishBy.get(t.id) ?? 0);
          return {
            tutorId: t.id,
            englishName: t.englishName,
            active: t.status === "ACTIVE",
            sessions: stats?.sessions ?? 0,
            earned,
            extras,
            punishments,
            total: cleanServiceHoursSum(earned - punishments + extras),
          };
        })
        .filter(
          (r) =>
            r.sessions > 0 ||
            r.earned !== 0 ||
            r.extras !== 0 ||
            r.punishments !== 0,
        );

      const att = {
        present: attendanceCounts.get("PRESENT") ?? 0,
        excused: attendanceCounts.get("EXCUSED_ABSENT") ?? 0,
        unexcused: attendanceCounts.get("UNEXCUSED_ABSENT") ?? 0,
      };
      const rawHours = tutorRows.reduce(
        (acc, r) => ({
          earned: acc.earned + r.earned,
          extras: acc.extras + r.extras,
          punishments: acc.punishments + r.punishments,
          total: acc.total + r.total,
        }),
        { earned: 0, extras: 0, punishments: 0, total: 0 },
      );
      const hours = {
        earned: cleanServiceHoursSum(rawHours.earned),
        extras: cleanServiceHoursSum(rawHours.extras),
        punishments: cleanServiceHoursSum(rawHours.punishments),
        total: cleanServiceHoursSum(rawHours.total),
      };

      const [
        signupCount,
        cardCount,
        meetingCount,
        appCount,
        removalCount,
        statusReqCount,
        patrolCount,
        flagCount,
      ] = await Promise.all([
        wq ? ctx.db.tutee.count({ where: wq }) : Promise.resolve(0),
        wq ? ctx.db.disciplinaryCard.count({ where: wq }) : Promise.resolve(0),
        input.month || termIds.length
          ? ctx.db.tutorMeeting.count({ where: meetingWhere })
          : Promise.resolve(0),
        wq ? ctx.db.tutorApplication.count({ where: wq }) : Promise.resolve(0),
        wq
          ? ctx.db.tuteeRemovalRequest.count({ where: wq })
          : Promise.resolve(0),
        wq
          ? ctx.db.tutorStatusRequest.count({ where: wq })
          : Promise.resolve(0),
        input.month || termIds.length
          ? ctx.db.patrol.count({ where: patrolWhere })
          : Promise.resolve(0),
        ctx.db.sessionFlag.count({ where: { session: periodWhere } }),
      ]);

      const summary = {
        sessions: tutorRows.reduce((n, r) => n + r.sessions, 0),
        hours,
        attendance: att,
        counts: {
          tutorsServed: tutorRows.length,
          tuteesServed: servedCount,
          signups: signupCount,
          cards: cardCount,
          meetings: meetingCount,
          applications: appCount,
          removals: removalCount,
          statusRequests: statusReqCount,
          patrols: patrolCount,
          flags: flagCount,
        },
      };
      const base = {
        scope: {
          label,
          schoolYear,
          quarters,
          masked: mask,
          window: windowStart ? { start: windowStart, end: windowEnd } : null,
        },
        summary,
        tutors: tutorRows,
      };
      const empty = {
        meetingStats: [] as never[],
        crewStats: [] as never[],
        flags: [] as never[],
        sessions: [] as never[],
        cards: [] as never[],
        meetings: [] as never[],
        adjustments: [] as never[],
        applications: [] as never[],
        signups: [] as never[],
        removals: [] as never[],
        statusRequests: [] as never[],
      };
      if (input.depth === "summary") {
        return {
          ...base,
          ...empty,
          truncation: buildPeriodReportTruncation(rowLimit),
        };
      }

      // ---- Detailed: sessions, cards, meetings, adjustments, crew tallies, flags ----
      const sessionDetailSelect = {
        id: true,
        mergeGroupId: true,
        createdAt: true,
        date: true,
        tutorStatus: true,
        shCount: true,
        comments: true,
        tutor: { select: { englishName: true } },
        pairing: { select: { subject: true } },
        tutees: {
          select: {
            tuteeId: true,
            status: true,
            tutee: { select: { englishName: true } },
          },
        },
      } as const;
      const hasTermOrMonthScope = Boolean(input.month) || termIds.length > 0;
      const hasMeetingAttendanceGroupBy =
        typeof (ctx.db as { meetingAttendance?: { groupBy?: unknown } })
          .meetingAttendance?.groupBy === "function";

      type MeetingReportRow = {
        id: string;
        title: string;
        date: Date;
        attendances?: { status: string; tutorId: string }[];
      };
      const meetingsPromise: Promise<MeetingReportRow[]> = hasTermOrMonthScope
        ? hasMeetingAttendanceGroupBy
          ? ctx.db.tutorMeeting.findMany({
              where: meetingWhere,
              orderBy: [{ date: "desc" }, { id: "asc" }],
              take: queryTake,
              select: {
                id: true,
                title: true,
                date: true,
              },
            })
          : ctx.db.tutorMeeting.findMany({
              where: meetingWhere,
              orderBy: [{ date: "desc" }, { id: "asc" }],
              take: queryTake,
              select: {
                id: true,
                title: true,
                date: true,
                attendances: { select: { status: true, tutorId: true } },
              },
            })
        : Promise.resolve([]);

      const [
        rawSessions,
        rawCards,
        rawMeetings,
        meetingTutorAgg,
        rawAdjustments,
        patrolAgg,
        rawFlags,
      ] = await Promise.all([
        ctx.db.session.findMany({
          where: periodWhere,
          orderBy: [{ date: "desc" }, { createdAt: "desc" }, { id: "asc" }],
          take: queryTake,
          select: sessionDetailSelect,
        }),
        wq
          ? ctx.db.disciplinaryCard.findMany({
              where: wq,
              orderBy: [{ createdAt: "desc" }, { id: "asc" }],
              take: queryTake,
              select: {
                id: true,
                createdAt: true,
                color: true,
                source: true,
                reviewStatus: true,
                reason: true,
                tutee: { select: { englishName: true } },
                issuedByTutor: { select: { englishName: true } },
              },
            })
          : Promise.resolve([]),
        meetingsPromise,
        hasTermOrMonthScope && hasMeetingAttendanceGroupBy
          ? ctx.db.meetingAttendance.groupBy({
              by: ["tutorId", "status"],
              where: { meeting: meetingWhere },
              _count: { _all: true },
            })
          : Promise.resolve(null),
        ctx.db.serviceHourAdjustment.findMany({
          where: periodWhere,
          orderBy: [{ createdAt: "desc" }, { id: "asc" }],
          take: queryTake,
          select: {
            id: true,
            createdAt: true,
            type: true,
            amount: true,
            reason: true,
            tutor: { select: { englishName: true } },
          },
        }),
        hasTermOrMonthScope
          ? ctx.db.patrol.groupBy({
              by: ["crewUserId"],
              where: patrolWhere,
              _count: { _all: true },
              _sum: { hours: true },
            })
          : Promise.resolve(
              [] as {
                crewUserId: string;
                _count: { _all: number };
                _sum: { hours: number | null };
              }[],
            ),
        ctx.db.sessionFlag.findMany({
          where: { session: periodWhere },
          orderBy: [{ createdAt: "desc" }, { id: "asc" }],
          take: queryTake,
          select: {
            id: true,
            createdAt: true,
            expected: true,
            observed: true,
            state: true,
            tutor: { select: { englishName: true } },
            session: {
              select: { date: true, pairing: { select: { subject: true } } },
            },
          },
        }),
      ]);

      const boundedSessions = sliceBoundedRows(rawSessions, rowLimit);
      const boundedCards = sliceBoundedRows(rawCards, rowLimit);
      const boundedMeetings = sliceBoundedRows(rawMeetings, rowLimit);
      const boundedAdjustments = sliceBoundedRows(rawAdjustments, rowLimit);
      const boundedFlags = sliceBoundedRows(rawFlags, rowLimit);

      // If the session row cap truncated results, any combined mergeGroupId block on
      // the boundary date could have siblings beyond the cutoff (even if interleaved
      // by createdAt/id with another session on the same date). Complete only those
      // boundary-date groups using a scoped notIn list and an explicit take cap.
      const boundarySession =
        boundedSessions.truncated && boundedSessions.items.length > 0
          ? boundedSessions.items[boundedSessions.items.length - 1]
          : undefined;
      const boundaryDateMs = boundarySession?.date.getTime();
      const boundaryMergeGroupIds =
        boundaryDateMs !== undefined
          ? [
              ...new Set(
                boundedSessions.items
                  .filter(
                    (s): s is typeof s & { mergeGroupId: string } =>
                      s.mergeGroupId !== null &&
                      s.date.getTime() === boundaryDateMs,
                  )
                  .map((s) => s.mergeGroupId),
              ),
            ]
          : [];
      const boundaryCandidateGroupSet = new Set(boundaryMergeGroupIds);
      const loadedBoundarySiblingIds =
        boundaryCandidateGroupSet.size > 0
          ? boundedSessions.items
              .filter(
                (s) =>
                  s.mergeGroupId !== null &&
                  boundaryCandidateGroupSet.has(s.mergeGroupId),
              )
              .map((s) => s.id)
          : [];

      const [rawBoundarySiblings, meetingCountsAgg, crewUsersById] =
        await Promise.all([
          boundaryMergeGroupIds.length > 0
            ? ctx.db.session.findMany({
                where: {
                  ...periodWhere,
                  mergeGroupId: { in: boundaryMergeGroupIds },
                  id: { notIn: loadedBoundarySiblingIds },
                },
                orderBy: [{ id: "asc" }],
                take: queryTake,
                select: sessionDetailSelect,
              })
            : Promise.resolve([]),
          hasMeetingAttendanceGroupBy && boundedMeetings.items.length > 0
            ? ctx.db.meetingAttendance.groupBy({
                by: ["meetingId", "status"],
                where: {
                  meetingId: { in: boundedMeetings.items.map((m) => m.id) },
                },
                _count: { _all: true },
              })
            : Promise.resolve(null),
          patrolAgg.length > 0
            ? loadCrewUsersWithMergeChains(
                ctx.db,
                patrolAgg.map((p) => p.crewUserId),
              )
            : Promise.resolve(new Map<string, CrewUserNode>()),
        ]);

      const boundedBoundarySiblings = sliceBoundedRows(
        rawBoundarySiblings,
        rowLimit,
      );
      const consolidatedSessions = consolidateSessionBlocks(
        boundedBoundarySiblings.items.length > 0
          ? [...boundedSessions.items, ...boundedBoundarySiblings.items]
          : boundedSessions.items,
      );
      const sessionsTruncated =
        boundedBoundarySiblings.truncated ||
        (boundedSessions.truncated &&
          (summary.sessions === 0 ||
            consolidatedSessions.length < summary.sessions));

      // Per-tutor meeting attendance summary for the period (present / excused / unexcused).
      // Uses DB-side GROUP BY when available so period-wide totals stay exact even if
      // the detailed meetings list is capped.
      const mTally = new Map<
        string,
        { present: number; excused: number; unexcused: number }
      >();
      if (meetingTutorAgg !== null) {
        for (const row of meetingTutorAgg) {
          const e = mTally.get(row.tutorId) ?? {
            present: 0,
            excused: 0,
            unexcused: 0,
          };
          if (row.status === "PRESENT") e.present += row._count._all;
          else if (row.status === "EXCUSED_ABSENT")
            e.excused += row._count._all;
          else if (row.status === "UNEXCUSED_ABSENT")
            e.unexcused += row._count._all;
          mTally.set(row.tutorId, e);
        }
      } else {
        for (const m of boundedMeetings.items) {
          for (const r of m.attendances ?? []) {
            const e = mTally.get(r.tutorId) ?? {
              present: 0,
              excused: 0,
              unexcused: 0,
            };
            if (r.status === "PRESENT") e.present++;
            else if (r.status === "EXCUSED_ABSENT") e.excused++;
            else if (r.status === "UNEXCUSED_ABSENT") e.unexcused++;
            mTally.set(r.tutorId, e);
          }
        }
      }
      const tutorNameById = new Map(tutors.map((t) => [t.id, t.englishName]));
      const meetingStats = [...mTally.entries()]
        .map(([id, c]) => ({
          tutorId: id,
          tutor: tutorNameById.get(id) ?? "?",
          ...c,
        }))
        .filter((x) => x.present + x.excused + x.unexcused > 0)
        .sort(
          (a, b) =>
            b.unexcused - a.unexcused ||
            b.excused - a.excused ||
            a.tutor.localeCompare(b.tutor),
        );

      const meetingCountsById = new Map<
        string,
        { present: number; excused: number; unexcused: number }
      >();
      if (meetingCountsAgg !== null) {
        for (const row of meetingCountsAgg) {
          const counts = meetingCountsById.get(row.meetingId) ?? {
            present: 0,
            excused: 0,
            unexcused: 0,
          };
          if (row.status === "PRESENT") counts.present += row._count._all;
          else if (row.status === "EXCUSED_ABSENT")
            counts.excused += row._count._all;
          else if (row.status === "UNEXCUSED_ABSENT")
            counts.unexcused += row._count._all;
          meetingCountsById.set(row.meetingId, counts);
        }
      }

      // Fold multi-hop User.mergedIntoId chains so consolidated crew members appear
      // as a single aggregated row in crewStats and the exported Crew CSV.
      const crewStats = foldCrewStats(patrolAgg, crewUsersById);
      const flags = boundedFlags.items.map((f) => ({
        id: f.id,
        date: f.session.date,
        tutor: f.tutor.englishName,
        subject: f.session.pairing.subject,
        expected: f.expected,
        observed: f.observed,
        state: f.state,
      }));

      const detailedTruncation = {
        sessions: sessionsTruncated,
        cards: boundedCards.truncated,
        meetings: boundedMeetings.truncated,
        adjustments: boundedAdjustments.truncated,
        flags: boundedFlags.truncated,
      };

      const detailed = {
        ...base,
        meetingStats,
        crewStats,
        flags,
        sessions: consolidatedSessions.map((s) => ({
          id: s.id,
          date: s.date,
          tutor: s.tutor.englishName,
          subject: s.pairing.subject,
          tutorStatus: s.tutorStatus,
          shCount: s.shCount,
          // Free-text comments are withheld when the report is masked (incl. for VIEWER).
          comments: mask ? null : s.comments,
          tutees: s.tutees.map((tt) => ({
            name: tt.tutee.englishName,
            status: tt.status,
          })),
        })),
        cards: boundedCards.items.map((c) => ({
          id: c.id,
          date: c.createdAt,
          tutee: c.tutee.englishName,
          color: c.color,
          source: c.source,
          reviewStatus: c.reviewStatus,
          reason: mask ? null : c.reason,
          issuedBy: c.issuedByTutor?.englishName ?? null,
        })),
        meetings: boundedMeetings.items.map((m) => {
          if (meetingCountsAgg !== null) {
            const counts = meetingCountsById.get(m.id) ?? {
              present: 0,
              excused: 0,
              unexcused: 0,
            };
            return { id: m.id, title: m.title, date: m.date, ...counts };
          }
          const a = { present: 0, excused: 0, unexcused: 0 };
          for (const r of m.attendances ?? []) {
            if (r.status === "PRESENT") a.present++;
            else if (r.status === "EXCUSED_ABSENT") a.excused++;
            else if (r.status === "UNEXCUSED_ABSENT") a.unexcused++;
          }
          return { id: m.id, title: m.title, date: m.date, ...a };
        }),
        adjustments: boundedAdjustments.items.map((a) => ({
          id: a.id,
          date: a.createdAt,
          tutor: a.tutor.englishName,
          type: a.type,
          amount: a.amount,
          reason: mask ? null : a.reason,
        })),
      };
      if (input.depth === "detailed") {
        return {
          ...detailed,
          applications: [] as never[],
          signups: [] as never[],
          removals: [] as never[],
          statusRequests: [] as never[],
          truncation: buildPeriodReportTruncation(rowLimit, detailedTruncation),
        };
      }

      // ---- Full: recruitment + roster changes ----
      const [rawApplications, rawSignups, rawRemovals, rawStatusRequests] =
        await Promise.all([
          wq
            ? ctx.db.tutorApplication.findMany({
                where: wq,
                orderBy: [{ createdAt: "desc" }, { id: "asc" }],
                take: queryTake,
                select: {
                  id: true,
                  createdAt: true,
                  name: true,
                  status: true,
                  email: true,
                  preferredContact: true,
                },
              })
            : Promise.resolve([]),
          wq
            ? ctx.db.tutee.findMany({
                where: wq,
                orderBy: [{ createdAt: "desc" }, { id: "asc" }],
                take: queryTake,
                select: {
                  id: true,
                  createdAt: true,
                  englishName: true,
                  gradeLevel: true,
                  status: true,
                  email: true,
                  phone: true,
                  preferredContact: true,
                  firstChoice: { select: { name: true } },
                  secondChoice: { select: { name: true } },
                },
              })
            : Promise.resolve([]),
          wq
            ? ctx.db.tuteeRemovalRequest.findMany({
                where: wq,
                orderBy: [{ createdAt: "desc" }, { id: "asc" }],
                take: queryTake,
                select: {
                  id: true,
                  createdAt: true,
                  kind: true,
                  state: true,
                  tutee: { select: { englishName: true } },
                },
              })
            : Promise.resolve([]),
          wq
            ? ctx.db.tutorStatusRequest.findMany({
                where: wq,
                orderBy: [{ createdAt: "desc" }, { id: "asc" }],
                take: queryTake,
                select: {
                  id: true,
                  createdAt: true,
                  kind: true,
                  state: true,
                  tutor: { select: { englishName: true } },
                },
              })
            : Promise.resolve([]),
        ]);

      const boundedApplications = sliceBoundedRows(rawApplications, rowLimit);
      const boundedSignups = sliceBoundedRows(rawSignups, rowLimit);
      const boundedRemovals = sliceBoundedRows(rawRemovals, rowLimit);
      const boundedStatusRequests = sliceBoundedRows(
        rawStatusRequests,
        rowLimit,
      );

      // Reports project effective enrollment evidence without rewriting the archive
      // or borrowing a linked account's current grade. A preserved null is meaningful.
      const signupAcademics = boundedSignups.items.length
        ? await ctx.db.historicalAcademicRecord.findMany({
            where: {
              id: {
                in: boundedSignups.items.map((s) =>
                  legacyAcademicRecordId("TUTEE", s.id),
                ),
              },
            },
            select: {
              tuteeId: true,
              rawGrade: true,
              corrections: {
                orderBy: { revision: "desc" },
                take: 1,
                select: { rawGrade: true },
              },
            },
          })
        : [];
      const signupGrades = new Map(
        signupAcademics.map((record) => [
          record.tuteeId,
          record.corrections[0]
            ? record.corrections[0].rawGrade
            : record.rawGrade,
        ]),
      );

      return {
        ...detailed,
        applications: boundedApplications.items.map((a) => ({
          id: a.id,
          date: a.createdAt,
          name: a.name,
          status: a.status,
          contact: maskContact(a.preferredContact ?? a.email),
        })),
        signups: boundedSignups.items.map((s) => ({
          id: s.id,
          date: s.createdAt,
          name: s.englishName,
          grade: signupGrades.has(s.id)
            ? signupGrades.get(s.id)!
            : s.gradeLevel,
          status: s.status,
          firstChoice: s.firstChoice?.name ?? null,
          secondChoice: s.secondChoice?.name ?? null,
          contact: maskContact(formatSignupReportContact(s)),
        })),
        removals: boundedRemovals.items.map((r) => ({
          id: r.id,
          date: r.createdAt,
          tutee: r.tutee.englishName,
          kind: r.kind,
          state: r.state,
        })),
        statusRequests: boundedStatusRequests.items.map((r) => ({
          id: r.id,
          date: r.createdAt,
          tutor: r.tutor.englishName,
          kind: r.kind,
          state: r.state,
        })),
        truncation: buildPeriodReportTruncation(rowLimit, {
          ...detailedTruncation,
          applications: boundedApplications.truncated,
          signups: boundedSignups.truncated,
          removals: boundedRemovals.truncated,
          statusRequests: boundedStatusRequests.truncated,
        }),
      };
      } finally {
        if (acquiredFullSlot) {
          fullPeriodReportInFlight = Math.max(0, fullPeriodReportInFlight - 1);
        }
      }
    }),

  /** Head applies now; Admin submits the exact refresh for Head review. */
  refresh: adminOnlyProcedure
    .input(refreshProgramInput)
    .mutation(({ ctx, input }) =>
      applyProgramRefresh(ctx.db, input, ctx.session.user),
    ),

  refreshSchedule: adminProcedure
    .input(z.object({ id: z.string().min(1).optional() }).optional())
    .query(async ({ ctx, input }) => ({
      ...(await readRefreshSchedule(ctx.db, input?.id)),
      canEdit: ["ADMIN", "HEAD"].includes(ctx.session.role),
      canApply: ctx.session.role === "HEAD",
    })),
  scheduleRefresh: adminOnlyProcedure
    .input(scheduleRefreshInput)
    .mutation(({ ctx, input }) =>
      scheduleProgramRefresh(ctx.db, input, ctx.session.user),
    ),
  cancelRefresh: adminOnlyProcedure
    .input(cancelRefreshInput)
    .mutation(({ ctx, input }) =>
      cancelProgramRefresh(ctx.db, input, ctx.session.user),
    ),

  // --------------------------------------------------------------------------
  // Tutor / Tutee / Room management
  // --------------------------------------------------------------------------
  // Deliberate, auditable batches; verified students never acquire handles merely by reading a page.
  backfillStudentUsernames: adminOnlyProcedure
    .input(z.object({ userIds: z.array(cuid).min(1).max(100) }))
    .mutation(({ ctx, input }) =>
      backfillStudentUsernames(ctx.db, ctx.session.user.id, input.userIds),
    ),

  createTutor: adminProcedure
    .input(
      z
        .object({
          ...optionalPersonNameFields,
          firstName: optionalPersonNameFields.firstName.unwrap(),
          lastName: optionalPersonNameFields.lastName.unwrap(),
          // Optional name in another language; Unicode is preserved.
          alternativeNames: z.string().trim().max(200).optional(),
          email: z.string().email().optional(),
          gradeLevel: z.number().int().min(1).max(12).nullable().optional(),
          academicallyGraduated: z.boolean().optional(),
          status: z.enum(TUTOR_STATUS).default("ACTIVE"),
          reason: optionalReason,
        })
        .superRefine((v, ctx) => {
          if (v.academicallyGraduated && v.gradeLevel != null) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: ["gradeLevel"],
              message: "Graduated cannot have a current grade.",
            });
          }
        }),
    )
    .mutation(async ({ ctx, input }) => {
      if (input.academicallyGraduated && input.gradeLevel != null)
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Graduated cannot have a current grade.",
        });
      const tutor = await inTransaction(ctx.db, async (tx) => {
        await lockUsernameNamespace(tx);
        await activeManagementActor(tx, ctx.session.user.id);
        const configured = await configuredNewNames(tx, input, "TUTOR", true);
        input = {
          ...input,
          ...configured,
          preferredName: configured.preferredName ?? undefined,
          alternativeNames: configured.alternativeNames ?? undefined,
        };
        await assertPrimaryName(tx, `${input.firstName} ${input.lastName}`);

        await assertOfferedGrade(tx, input.gradeLevel);
        const username = await ensureUniqueUsername(
          defaultUsername(input.firstName, input.lastName),
          {},
          tx,
        );
        const created = await tx.tutor.create({
          data: {
            // Standalone roster identity has no login or ownership grant.
            personId: (await tx.person.create({ data: {} })).id,
            preferredName: input.preferredName,
            nameFieldsConfirmed: true,
            firstName: input.firstName,
            lastName: input.lastName,
            englishName: `${input.firstName} ${input.lastName}`,
            alternativeNames: input.alternativeNames?.trim()
              ? input.alternativeNames.trim()
              : null,
            username,
            status: input.status,
            gradeLevel: input.gradeLevel ?? null,
            academicallyGraduated: input.academicallyGraduated ?? false,
            email: input.email?.trim()
              ? input.email.trim().toLowerCase()
              : null,
          },
        });
        await recordAudit(
          {
            userId: ctx.session.user.id,
            userName: ctx.session.user.name,
            role: ctx.session.role,
            operation: "admin.createTutor",
            action: `Added tutor ${created.englishName}`,
            entity: "Tutor",
            entityId: created.id,
            after: created,
            reason: input.reason,
          },
          tx,
        );
        return created;
      });
      // Manually-added tutors have no login yet — remind the team to send a setup link.
      await notifyAdmins(
        {
          ...notificationInAppEvent("tutor_setup_needed", undefined, {
            en: `Tutor ${tutor.englishName} was added and needs an account setup link.`,
            zh: `已添加辅导伙伴 ${tutor.englishName}，请发送账号设置链接。`,
          }),
          title: "New tutor needs an account",
          body: `${tutor.englishName} was added — send them a setup link.`,
          link: "/admin/users",
        },
        { exclude: ctx.session.user.id },
      );
      return tutor;
    }),

  updateTutor: adminProcedure
    .input(
      z.object({
        id: cuid,
        expectedUpdatedAt: expectedUpdatedAt.optional(),
        ...optionalPersonNameFields,
        alternativeNames: z.string().trim().max(200).nullable().optional(),
        // Admin/Head can correct an unlinked handle; linked logins use the account editor.
        username: z.string().trim().optional(),
        email: z.string().email().nullable().optional(),
        gradeLevel: z.number().int().min(1).max(12).nullable().optional(),
        academicallyGraduated: z.boolean().optional(),
        status: z.enum(TUTOR_STATUS),
        reason: optionalReason,
      }),
    )
    .mutation(async ({ ctx, input }) => {
      if (input.academicallyGraduated && input.gradeLevel != null)
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Graduated cannot have a current grade.",
        });
      // Compatibility preflight for legacy roster drafts: reject intentional
      // grade changes on linked accounts before checkpoint capture while letting
      // concurrent canonical academic confirmations preserve their mirror under lock.
      const preAccount = await ctx.db.user.findUnique({
        where: { tutorId: input.id },
        select: { id: true },
      });
      const roster = await ctx.db.tutor.findUniqueOrThrow({
        where: { id: input.id },
        select: { gradeLevel: true, academicallyGraduated: true },
      });
      if (
        preAccount &&
        input.gradeLevel !== undefined &&
        input.gradeLevel !== roster.gradeLevel
      )
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "ACADEMIC_SHARED_EDITOR_REQUIRED",
        });
      if (
        preAccount &&
        input.academicallyGraduated !== undefined &&
        input.academicallyGraduated !== roster.academicallyGraduated
      )
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "ACADEMIC_SHARED_EDITOR_REQUIRED",
        });
      const updated = await inTransaction(ctx.db, async (tx) => {
        const { withParticipantLifecycleCheckpoint } =
          await import("~/server/recovery/checkpoint");
        return withParticipantLifecycleCheckpoint(
          tx,
          {
            adapter: "PARTICIPANT_TUTOR",
            sourceId: input.id,
            status: input.status,
          },
          ctx.session.user,
          async () => {
            await lockEntity(tx, "program:period");
            await lockUsernameNamespace(tx);
            const account = await tx.user.findUnique({
              where: { tutorId: input.id },
              select: { id: true, email: true, role: true },
            });
            if ((account?.id ?? null) !== (preAccount?.id ?? null))
              staleConflict();
            await lockAccountProfilesWithActors(
              tx,
              account ? [account.id] : [],
              [ctx.session.user.id],
            );
            const actor = await activeManagementActor(
              tx,
              ctx.session.user.id,
              false,
              { prelocked: true },
            );
            if (account) {
              assertCanMutateTargetUser({
                actorRole: actor.role,
                targetRole: account.role,
                action: "edit the tutor profile of",
              });
            }
            await lockCatalogue(tx);
            await lockSessionPlanning(tx);
            await lockEntity(tx, `tutor:${input.id}`);
            const before = await tx.tutor.findUniqueOrThrow({
              where: { id: input.id },
            });
            if (
              account &&
              input.email !== undefined &&
              input.email?.trim().toLowerCase() !== account.email
            ) {
              throw new TRPCError({
                code: "BAD_REQUEST",
                message:
                  "Change a linked account email through verified account settings.",
              });
            }
            if (
              account &&
              input.username !== undefined &&
              input.username.trim().toLowerCase() !== (before.username ?? "")
            )
              throw new TRPCError({
                code: "FORBIDDEN",
                message:
                  "Edit login usernames through Users & Roles as Admin or Head.",
              });
            // Setup and profile edits share the namespace lock. Recheck linkage before
            // writing so a concurrently created login cannot bypass verified email changes.
            const linkedNow = await tx.user.findUnique({
              where: { tutorId: input.id },
              select: { id: true },
            });
            if ((linkedNow?.id ?? null) !== (account?.id ?? null))
              staleConflict();
            let username = before.username;
            if (
              input.username !== undefined &&
              input.username.trim().toLowerCase() !== (before.username ?? "")
            ) {
              if (account || !["HEAD", "ADMIN"].includes(ctx.session.role))
                throw new TRPCError({
                  code: "FORBIDDEN",
                  message:
                    "Only Admin or Head may edit an unlinked tutor username.",
                });
              const parsed = accountUsernameSchema.safeParse(input.username);
              if (!parsed.success)
                throw new TRPCError({
                  code: "BAD_REQUEST",
                  message: "Use 1–64 letters or numbers for the username.",
                });
              username = parsed.data;
              const [userClash, tutorClash] = await Promise.all([
                tx.user.findFirst({
                  where: {
                    username: { equals: username, mode: "insensitive" },
                  },
                }),
                tx.tutor.findFirst({
                  where: {
                    username: { equals: username, mode: "insensitive" },
                    id: { not: input.id },
                  },
                }),
              ]);
              if (userClash || tutorClash)
                throw new TRPCError({
                  code: "CONFLICT",
                  message: "That username is already taken.",
                });
            }
            const email = input.email?.trim().toLowerCase();
            if (!account && email && email !== before.email?.toLowerCase()) {
              const [userClash, tutorClash, secondaryClash] = await Promise.all(
                [
                  tx.user.findFirst({
                    where: { email: { equals: email, mode: "insensitive" } },
                  }),
                  tx.tutor.findFirst({
                    where: {
                      email: { equals: email, mode: "insensitive" },
                      id: { not: input.id },
                    },
                  }),
                  tx.accountEmail.findFirst({
                    where: {
                      email: { equals: email, mode: "insensitive" },
                      verifiedAt: { not: null },
                    },
                  }),
                ],
              );
              if (userClash || tutorClash || secondaryClash)
                throw new TRPCError({
                  code: "CONFLICT",
                  message: "That email is already in use.",
                });
            }
            if (
              (input.academicallyGraduated ?? before.academicallyGraduated) &&
              (input.gradeLevel === undefined
                ? before.gradeLevel
                : input.gradeLevel) != null
            )
              throw new TRPCError({
                code: "BAD_REQUEST",
                message: "Graduated cannot have a current grade.",
              });
            // Omitted Latin fields preserve the locked legacy identity. Any explicit
            // edit is validated as a complete name, including partial API updates.
            const explicitNames =
              input.firstName !== undefined ||
              input.lastName !== undefined ||
              input.preferredName !== undefined
                ? await configuredProfileNames(
                    tx,
                    {
                      ...before,
                      ...input,
                      firstName: input.firstName ?? before.firstName ?? "",
                      lastName: input.lastName ?? before.lastName ?? "",
                    },
                    before,
                    account
                      ? (
                          await tx.user.findUniqueOrThrow({
                            where: { id: account.id },
                            select: { role: true },
                          })
                        ).role
                      : "TUTOR",
                    true,
                  )
                : null;
            // Native editors may post unchanged blank fields for an unsplit legacy
            // record. Validation still applies, but those blanks must not convert
            // original SQL nulls into a newly confirmed empty structured identity.
            const latinNameChanged =
              !!explicitNames &&
              (["firstName", "lastName", "preferredName"] as const).some(
                (key) =>
                  (explicitNames[key]?.trim() ?? "") !==
                  (before[key]?.trim() ?? ""),
              );

            const changedAcademicChoice =
              !account &&
              ((input.gradeLevel !== undefined &&
                input.gradeLevel !== before.gradeLevel) ||
                (input.academicallyGraduated !== undefined &&
                  input.academicallyGraduated !==
                    before.academicallyGraduated));
            const recordId = legacyAcademicRecordId("TUTOR", before.id);
            const historicalGrade =
              isHistoricalTutor(before) ||
              !!(await tx.historicalAcademicRecord.count({
                where: { id: recordId },
              }));
            if (changedAcademicChoice && historicalGrade)
              throw new TRPCError({
                code: "BAD_REQUEST",
                message: "HISTORICAL_EDITOR_REQUIRED",
              });
            if (!account && input.gradeLevel !== before.gradeLevel)
              await assertOfferedGrade(tx, input.gradeLevel);
            // Preserve a virtual original before a status-only reactivation can make it
            // look provisional again. This creates no correction or confirmation date.
            if (
              isHistoricalTutor(before) &&
              !isHistoricalTutor({ status: input.status })
            )
              await preserveHistoricalAcademics(tx, "TUTOR", before.id);
            // The middleware's routing decision is not authority for a later state transition.
            if (
              before.status !== input.status &&
              !["HEAD", "ADMIN"].includes(ctx.session.role)
            )
              throw new TRPCError({
                code: "CONFLICT",
                message:
                  "Tutor membership changed. Ask Admin or Head to review this status change.",
              });
            if (
              input.expectedUpdatedAt &&
              before.updatedAt.getTime() !== input.expectedUpdatedAt.getTime()
            )
              staleConflict();
            if (
              before.status !== input.status &&
              ["ACTIVE", "PENDING"].includes(input.status)
            )
              await requireParticipantSourceParticipation(
                tx,
                "TUTOR",
                input.id,
              );
            if (account && before.status !== input.status) {
              if (["ACTIVE", "PENDING"].includes(input.status))
                await requireSchoolParticipation(tx, account.id);
              if (
                input.status === "GRADUATED" ||
                input.status === "TRANSFERRED"
              ) {
                const departure = await tx.schoolDeparture.findUnique({
                  where: { userId: account.id },
                });
                await changeSchoolDeparture(
                  tx,
                  {
                    userId: account.id,
                    action: input.status,
                    expectedRevision: departure?.revision ?? 0,
                    explanation:
                      input.reason ??
                      "Management confirmed departure through tutor roster",
                  },
                  ctx.session.user.id,
                );
              }
            }
            const updated = await tx.tutor.update({
              where: { id: input.id },
              data: {
                ...(explicitNames && latinNameChanged
                  ? {
                      nameFieldsConfirmed: true,
                      preferredName: explicitNames.preferredName,
                      firstName: explicitNames.firstName,
                      lastName: explicitNames.lastName,
                      englishName: fullPersonName(explicitNames),
                    }
                  : {}),
                ...(input.alternativeNames === undefined
                  ? {}
                  : { alternativeNames: blankToNull(input.alternativeNames) }),
                username,
                status: input.status,
                // Linked academic mirrors are written only by the versioned academic workflow.
                ...(account
                  ? {}
                  : {
                      ...(input.gradeLevel === undefined
                        ? {}
                        : { gradeLevel: input.gradeLevel }),
                      ...(input.academicallyGraduated === undefined
                        ? {}
                        : {
                            academicallyGraduated: input.academicallyGraduated,
                          }),
                      ...(changedAcademicChoice
                        ? { gradeSchoolYear: null, gradeConfirmedAt: null }
                        : {}),
                    }),
                ...(input.email === undefined
                  ? {}
                  : { email: blankToNull(input.email)?.toLowerCase() ?? null }),
              },
            });
            if (account) {
              updated.username = await ensureUserUsername(account.id, tx);
              await updateAccountProfile(
                tx,
                account.id,
                {
                  firstName: input.firstName,
                  lastName: input.lastName,
                  preferredName: input.preferredName,
                  name:
                    explicitNames && latinNameChanged
                      ? fullPersonName(explicitNames)
                      : undefined,
                  alternativeNames: updated.alternativeNames,
                  expectedTutorId: input.id,
                },
                { management: true },
              );
            }
            // On an ACTIVE -> inactive transition, re-queue this tutor's tutees so none are stranded on
            // a tutor who can no longer serve them (mirrors opt-out / can-tutor-off). Only on the actual
            // transition, so re-saving an already-inactive tutor doesn't disturb anything.
            if (before.status === "ACTIVE" && input.status !== "ACTIVE") {
              await requeueTutorActiveTermTutees(tx, input.id);
            }
            // Re-read after updateAccountProfile / ensureUserUsername so the returned updatedAt
            // matches the committed row rather than the pre-sync timestamp.
            const finalTutor = account
              ? await tx.tutor.findUniqueOrThrow({ where: { id: input.id } })
              : updated;
            await recordAudit(
              {
                userId: ctx.session.user.id,
                userName: ctx.session.user.name,
                role: ctx.session.role,
                operation: "admin.updateTutor",
                action: `Updated tutor ${finalTutor.englishName}`,
                entity: "Tutor",
                entityId: input.id,
                before,
                after: finalTutor,
                reason: input.reason,
              },
              tx,
            );
            return finalTutor;
          },
        );
      });
      return updated;
    }),

  /**
   * Provision + invite a tutor to set up their login: ensures a `User` exists and emails a
   * "set your password" link (which also confirms their email). Only the recipient receives the
   * recovery secret; staff receive delivery status. Needs a tutor/account email.
   */
  sendTutorSetup: adminProcedure
    .input(z.object({ tutorId: cuid }))
    .mutation(async ({ ctx, input }) => {
      const result = await issueTutorSetupLink(
        input.tutorId,
        ctx.session.user.id,
      );
      if (!result.ok) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message:
            result.error === "no-email"
              ? "Add an email for this tutor before sending a setup link."
              : "Tutor not found.",
        });
      }
      const tutor = await ctx.db.tutor.findUnique({
        where: { id: input.tutorId },
        select: { englishName: true },
      });
      await recordAudit({
        userId: ctx.session.user.id,
        userName: ctx.session.user.name,
        action: `Requested account setup email for ${tutor?.englishName ?? "tutor"}`,
        entity: "Tutor",
        entityId: input.tutorId,
      });
      // Preserve the helper's mutable receipt until the audit owner settles SMTP.
      return result.delivery;
    }),

  createTutee: adminProcedure
    .input(
      z.object({
        ...optionalPersonNameFields,
        englishName: boundedTrimmed(200),
        email: z.string().max(254).email().nullable().optional(),
        phone: boundedTrimmed(40).nullable().optional(),
        gradeLevel: boundedTrimmed(40).nullable().optional(),
        academicallyGraduated: z.boolean().optional(),
        notes: boundedTrimmed(2000).nullable().optional(),
        status: z.enum(TUTEE_STATUS).default("ACTIVE"),
        firstChoiceId: cuid.nullable().optional(),
        secondChoiceId: cuid.nullable().optional(),
        reason: optionalReason,
      })
      .superRefine((value, ctx) => {
        if (value.academicallyGraduated && value.gradeLevel != null) {
          ctx.addIssue({
            code: "custom",
            path: ["gradeLevel"],
            message: "Graduated cannot have a current grade.",
          });
        }
      }),
    )
    .mutation(({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        await lockUsernameNamespace(tx);
        await activeManagementActor(tx, ctx.session.user.id);
        if (input.academicallyGraduated && input.gradeLevel != null)
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "Graduated cannot have a current grade.",
          });
        if (
          input.firstName !== undefined ||
          input.lastName !== undefined ||
          input.preferredName !== undefined
        ) {
          const names = await configuredNewNames(tx, input, "STUDENT", true);
          input = {
            ...input,
            ...names,
            preferredName: names.preferredName ?? undefined,
            alternativeNames: names.alternativeNames ?? undefined,
            englishName: fullPersonName(names),
          };
        } else
          input = {
            ...input,
            englishName: await configuredLegacyIntakeName(
              tx,
              input.englishName,
              "STUDENT",
            ),
          };
        await assertPrimaryName(tx, input.englishName);
        await assertOfferedGrade(
          tx,
          normalizeGrade(input.gradeLevel).gradeLevel,
        );
        const created = await tx.tutee.create({
          data: {
            personId: (await tx.person.create({ data: {} })).id,
            // Persist entry provenance at creation; subsequent edits/links retain it.
            signupSource: "STAFF",
            firstName: input.firstName,
            lastName: input.lastName,
            preferredName: input.preferredName,
            alternativeNames: input.alternativeNames,
            englishName: input.englishName,
            email: blankToNull(input.email)?.toLowerCase() ?? null,
            phone: blankToNull(input.phone),
            gradeLevel: blankToNull(input.gradeLevel),
            academicallyGraduated: input.academicallyGraduated ?? false,
            notes: blankToNull(input.notes),
            status: input.status,
            firstChoiceId: input.firstChoiceId ?? null,
            secondChoiceId: input.secondChoiceId ?? null,
          },
        });
        await recordAudit(
          {
            userId: ctx.session.user.id,
            userName: ctx.session.user.name,
            role: ctx.session.role,
            operation: "admin.createTutee",
            action: `Added tutee ${created.englishName}`,
            entity: "Tutee",
            entityId: created.id,
            after: created,
            reason: input.reason,
          },
          tx,
        );
        return created;
      }),
    ),

  updateTutee: adminProcedure
    .input(
      z.object({
        id: cuid,
        expectedUpdatedAt,
        preferredContact: z.string().trim().max(200).nullable().optional(),
        slotIds: z.array(cuid).max(200).optional(),
        ...optionalPersonNameFields,
        englishName: boundedTrimmed(200),
        alternativeNames: z.string().trim().max(200).nullable().optional(),
        email: z.string().max(254).email().nullable().optional(),
        phone: boundedTrimmed(40).nullable().optional(),
        gradeLevel: boundedTrimmed(40).nullable().optional(),
        academicallyGraduated: z.boolean().optional(),
        notes: boundedTrimmed(2000).nullable().optional(),
        status: z.enum(TUTEE_STATUS),
        firstChoiceId: cuid.nullable().optional(),
        secondChoiceId: cuid.nullable().optional(),
      }),
    )
    .mutation(async ({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        const { withParticipantLifecycleCheckpoint } =
          await import("~/server/recovery/checkpoint");
        return withParticipantLifecycleCheckpoint(
          tx,
          {
            adapter: "PARTICIPANT_TUTEE",
            sourceId: input.id,
            status: input.status,
          },
          ctx.session.user,
          async () => {
            if (input.academicallyGraduated && input.gradeLevel != null)
              throw new TRPCError({
                code: "BAD_REQUEST",
                message: "Graduated cannot have a current grade.",
              });
            // Serialize profile restoration with departure, including historically owned profiles.
            await lockEntity(tx, "program:period");
            await lockUsernameNamespace(tx);
            const linkedStudent = await tx.user.findUnique({
              where: { studentId: input.id },
              select: { id: true, email: true },
            });
            await lockManagementAccounts(
              tx,
              ctx.session.user.id,
              linkedStudent ? [linkedStudent.id] : [],
            );
            await activeManagementActor(tx, ctx.session.user.id, false, {
              prelocked: true,
            });
            await lockCatalogue(tx);
            // Take the scheduling fence before request/tutee row locks, as
            // assignment writers hold it while replacing a group's active roster.
            await lockSessionPlanning(tx);
            const signup = await tx.studentSurvey.findUnique({
              where: { tuteeId: input.id },
            });
            if (signup) await lockStudentRequestReview(tx, signup);
            await assertHeadDiscretionarySignupChange(
              tx,
              ctx.session.user.id,
              "admin.updateTutee",
              input,
            );
            if (input.status !== "INACTIVE") {
              await requireParticipantSourceParticipation(
                tx,
                "TUTEE",
                input.id,
              );
              if (
                (await executionParticipantId(tx, "TUTEE", input.id)) !==
                input.id
              ) {
                throw new TRPCError({
                  code: "CONFLICT",
                  message:
                    "This tutee profile was consolidated into another active profile. Review the current roster before assigning or reactivating it.",
                });
              }
            }
            await lockEntity(tx, `tutee:${input.id}`);
            const before = await tx.tutee.findUniqueOrThrow({
              where: { id: input.id },
              include: { availabilities: true },
            });
            if (
              input.firstName !== undefined ||
              input.lastName !== undefined ||
              input.preferredName !== undefined
            ) {
              const names = await configuredProfileNames(
                tx,
                { ...before, ...input },
                before,
                linkedStudent
                  ? (
                      await tx.user.findUniqueOrThrow({
                        where: { id: linkedStudent.id },
                        select: { role: true },
                      })
                    ).role
                  : "STUDENT",
                true,
              );
              const latinNameChanged = (
                ["firstName", "lastName", "preferredName"] as const
              ).some(
                (key) =>
                  (names[key]?.trim() ?? "") !== (before[key]?.trim() ?? ""),
              );
              input = {
                ...input,
                firstName: latinNameChanged ? names.firstName : undefined,
                lastName: latinNameChanged ? names.lastName : undefined,
                preferredName: latinNameChanged
                  ? (names.preferredName ?? undefined)
                  : undefined,
                alternativeNames:
                  input.alternativeNames === undefined
                    ? undefined
                    : (names.alternativeNames ?? null),
                englishName: latinNameChanged
                  ? fullPersonName(names)
                  : before.englishName,
              };
            }
            if (input.status !== "INACTIVE" && input.status !== before.status)
              await assertStudentRequestAssignable(tx, input.id);
            const historicalGradeChange =
              (input.gradeLevel !== undefined &&
                input.gradeLevel !== before.gradeLevel) ||
              (input.academicallyGraduated !== undefined &&
                input.academicallyGraduated !== before.academicallyGraduated);
            if (historicalGradeChange) {
              const activeTerm = await tx.term.findFirst({
                where: { active: true },
                select: { id: true },
              });
              if (
                isHistoricalTutee(before, activeTerm?.id ?? null) ||
                (await tx.historicalAcademicRecord.count({
                  where: { id: legacyAcademicRecordId("TUTEE", before.id) },
                }))
              )
                throw new TRPCError({
                  code: "BAD_REQUEST",
                  message: "HISTORICAL_EDITOR_REQUIRED",
                });
            }
            if (
              (input.academicallyGraduated ?? before.academicallyGraduated) &&
              (input.gradeLevel === undefined
                ? before.gradeLevel
                : input.gradeLevel) != null
            )
              throw new TRPCError({
                code: "BAD_REQUEST",
                message: "Graduated cannot have a current grade.",
              });
            if (input.englishName !== before.englishName)
              await assertPrimaryName(
                tx,
                input.englishName,
                before.firstName
                  ? before.englishName
                  : (before.legacyName ?? before.englishName),
              );

            if (!linkedStudent && input.gradeLevel !== before.gradeLevel)
              await assertOfferedGrade(
                tx,
                normalizeGrade(input.gradeLevel).gradeLevel,
              );
            if (
              before.updatedAt.getTime() !== input.expectedUpdatedAt.getTime()
            )
              staleConflict();
            if (
              linkedStudent &&
              input.email !== undefined &&
              (input.email?.trim().toLowerCase() ?? null) !==
                linkedStudent.email
            )
              throw new TRPCError({
                code: "BAD_REQUEST",
                message:
                  "Tutee login emails must be changed through verified account settings.",
              });
            if (
              linkedStudent &&
              input.gradeLevel !== undefined &&
              input.gradeLevel !== before.gradeLevel
            )
              throw new TRPCError({
                code: "BAD_REQUEST",
                message: "ACADEMIC_SHARED_EDITOR_REQUIRED",
              });
            if (
              linkedStudent &&
              input.academicallyGraduated !== undefined &&
              input.academicallyGraduated !== before.academicallyGraduated
            )
              throw new TRPCError({
                code: "BAD_REQUEST",
                message: "ACADEMIC_SHARED_EDITOR_REQUIRED",
              });
            const {
              id,
              expectedUpdatedAt: _version,
              slotIds,
              ...fields
            } = input;
            void _version;
            if (
              fields.firstChoiceId &&
              fields.firstChoiceId === fields.secondChoiceId
            )
              throw new TRPCError({
                code: "BAD_REQUEST",
                message: "Choose two different subjects.",
              });
            if (
              slotIds &&
              (await tx.timeSlot.count({
                where: { id: { in: [...new Set(slotIds)] }, active: true },
              })) !== new Set(slotIds).size
            )
              throw new TRPCError({
                code: "BAD_REQUEST",
                message: "Choose active time slots.",
              });
            if (input.status !== "INACTIVE" && before.status !== input.status)
              await preserveHistoricalAcademics(tx, "TUTEE", id);
            if (fields.status === "INACTIVE" && before.status !== "INACTIVE")
              await assertPairingGroupsRemainEligible(tx, {
                tuteeIds: [id],
                removeTuteeIds: [id],
              });
            if (fields.status !== "INACTIVE" && before.status === "INACTIVE")
              await assertPairingGroupsRemainEligible(tx, {
                activateTuteeIds: [id],
              });
            const updated = await tx.tutee.update({
              where: { id },
              data: {
                ...fields,
                ...(fields.email === undefined
                  ? {}
                  : {
                      email: blankToNull(fields.email)?.toLowerCase() ?? null,
                    }),
                ...(slotIds
                  ? {
                      availabilities: {
                        deleteMany: {},
                        create: [...new Set(slotIds)].map((slotId) => ({
                          slotId,
                        })),
                      },
                    }
                  : {}),
              },
            });
            if (signup) {
              const currentSignup = await tx.studentSurvey.findUniqueOrThrow({
                where: { id: signup.id },
              });
              await synchronizeStudentSignupAnswers(
                tx,
                currentSignup,
                ctx.session.user.id,
                {
                  ...(fields.phone !== undefined
                    ? { phone: fields.phone ?? undefined }
                    : {}),
                  ...(fields.preferredContact !== undefined
                    ? { preferredContact: fields.preferredContact ?? "" }
                    : {}),
                  ...(fields.firstChoiceId !== undefined
                    ? { firstChoiceId: fields.firstChoiceId }
                    : {}),
                  ...(fields.secondChoiceId !== undefined
                    ? { secondChoiceId: fields.secondChoiceId ?? undefined }
                    : {}),
                  ...(slotIds ? { slotIds: [...new Set(slotIds)] } : {}),
                },
              );
            }
            if (linkedStudent)
              await updateAccountProfile(
                tx,
                linkedStudent.id,
                {
                  firstName: fields.firstName,
                  lastName: fields.lastName,
                  preferredName: fields.preferredName,
                  name: fields.englishName,
                  alternativeNames: fields.alternativeNames,
                  expectedStudentId: input.id,
                },
                { management: true },
              );
            if (fields.status === "INACTIVE") {
              const superseded = await supersededPairingIds(tx);
              const affected = await tx.pairingTutee.findMany({
                where: {
                  tuteeId: id,
                  pairing: {
                    ...(superseded.length ? { id: { notIn: superseded } } : {}),
                    term: { active: true },
                  },
                },
                select: { pairingId: true },
              });
              const affectedPairingIds = affected.map((row) => row.pairingId);
              if (affectedPairingIds.length > 0) {
                await tx.pairingTutee.deleteMany({
                  where: { tuteeId: id, pairingId: { in: affectedPairingIds } },
                });
                await releaseDisbandedPairingReservations(
                  tx,
                  affectedPairingIds,
                );
                await invalidateSessionPlansForPairings(
                  tx,
                  affectedPairingIds,
                  new Date(),
                  { prelockedUsers: true },
                );
              }
            }
            // Re-read after updateAccountProfile so returned updatedAt and audit reflect
            // the committed row rather than the pre-sync timestamp.
            const freshUpdated = linkedStudent
              ? await tx.tutee.findUniqueOrThrow({ where: { id } })
              : updated;
            await recordAudit(
              {
                userId: ctx.session.user.id,
                userName: ctx.session.user.name,
                role: ctx.session.role,
                operation: "admin.updateTutee",
                action: "Updated tutee profile",
                entity: "Tutee",
                entityId: id,
                before,
                after: freshUpdated,
              },
              tx,
            );
            return freshUpdated;
          },
        );
      }),
    ),

  /**
   * Review action: assign a tutee to a tutor. Creates a pairing (subject defaults to the
   * tutee's first-choice subject) in the given term and marks the tutee ACTIVE. The tutor
   * then picks the default time slot from their own dashboard.
   */
  assignTuteeToTutor: adminProcedure
    .input(
      z.object({
        overrideTicket: z.string().optional(),
        tuteeId: cuid,
        tutorId: cuid,
        termId: cuid,
        subject: z.string().trim().min(1).optional(),
        expectedUpdatedAt: expectedUpdatedAt.optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      return inTransaction(ctx.db, async (tx) => {
        await lockEntity(tx, "program:period");
        await lockUsernameNamespace(tx);
        await activeManagementActor(tx, ctx.session.user.id);
        await lockCatalogue(tx);
        const initialTutee = await tx.tutee.findUnique({
          where: { id: input.tuteeId },
          select: { id: true, firstChoice: { select: { name: true } } },
        });
        if (!initialTutee) {
          if (input.expectedUpdatedAt !== undefined) staleConflict();
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Tutee not found.",
          });
        }
        const subject = input.subject ?? initialTutee.firstChoice?.name;
        if (!subject) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message:
              "No subject: pick a subject for this tutee or pass a subject.",
          });
        }
        await enforceAssignmentQualification(
          tx,
          ctx.session.user.id,
          "admin.assignTuteeToTutor",
          input,
        );
        await assertStudentRequestAssignable(tx, input.tuteeId, { subject });
        await preserveHistoricalAcademics(tx, "TUTEE", input.tuteeId);
        if (input.expectedUpdatedAt !== undefined) {
          const currentTutee = await tx.tutee.findUnique({
            where: { id: input.tuteeId },
            select: { updatedAt: true },
          });
          if (
            currentTutee?.updatedAt.getTime() !==
            input.expectedUpdatedAt.getTime()
          ) {
            staleConflict();
          }
        }

        const pairing = await tx.pairing.create({
          data: {
            tutorId: input.tutorId,
            termId: input.termId,
            subject,
            // Placeholder schedule — the tutor sets the real time when they pick a slot.
            scheduleConfirmed: false,
            dayOfWeek: 1,
            startMin: 15 * 60 + 30,
            endMin: 16 * 60 + 30,
            tutees: { create: [{ tuteeId: input.tuteeId }] },
          },
          select: { id: true },
        });
        await tx.tutee.update({
          where: { id: input.tuteeId },
          data: { status: "ACTIVE" },
        });
        await stampStudentAssignment(tx, input.tuteeId);
        return pairing;
      });
    }),

  /**
   * Assign a pending signup's subject choices to tutors in one go — e.g. their first choice
   * (Chemistry) to tutor A and second choice (Biology) to tutor B. Creates a pairing per
   * assignment and flips the tutee ACTIVE. Each tutor then picks the real time slot.
   */
  assignSignup: adminProcedure
    .input(
      z.object({
        overrideTicket: z.string().optional(),
        tuteeId: cuid,
        expectedUpdatedAt,
        assignments: z
          .array(
            z.object({
              subject: z.string().trim().min(1),
              subjectId: cuid.optional(),
              tutorId: cuid,
            }),
          )
          .min(1, "Pick a tutor for at least one subject")
          .max(50),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      return inTransaction(ctx.db, async (tx) => {
        // Canonical lock order: program:period -> username-namespace -> User(actor) FOR SHARE
        // -> course-catalogue -> signup review lock (inside assertStudentRequestAssignable) -> tutee:<id>.
        // Active period is resolved inside the transaction after program:period so a
        // concurrent period rollover cannot pair into a stale term.
        await lockEntity(tx, "program:period");
        await lockUsernameNamespace(tx);
        await activeManagementActor(tx, ctx.session.user.id);
        await lockCatalogue(tx);
        await enforceAssignmentQualification(
          tx,
          ctx.session.user.id,
          "admin.assignSignup",
          input,
        );
        await assertStudentRequestAssignable(tx, input.tuteeId, {
          subjects: input.assignments.map((a) => a.subject),
          subjectIds: input.assignments.flatMap((a) =>
            a.subjectId ? [a.subjectId] : [],
          ),
        });
        await lockEntity(tx, `tutee:${input.tuteeId}`);
        const period = await getActivePeriod(tx);
        const tutee = await tx.tutee.findUnique({
          where: { id: input.tuteeId },
          select: {
            status: true,
            englishName: true,
            firstChoice: { select: { name: true } },
            secondChoice: { select: { name: true } },
          },
        });
        if (tutee?.status !== "PENDING") staleConflict();
        await preserveHistoricalAcademics(tx, "TUTEE", input.tuteeId);

        // Subjects this tutee already has a current tutor for — re-assigns of the same
        // subject are skipped so a partially-processed request can be finished without
        // duplicating pairings, while superseded transferred pairings do not block reassignment.
        const superseded = await supersededPairingIds(tx);
        const existing = await tx.pairingTutee.findMany({
          where: {
            tuteeId: input.tuteeId,
            ...(superseded.length ? { pairingId: { notIn: superseded } } : {}),
            pairing: { termId: period.termId },
          },
          select: { pairing: { select: { subject: true } } },
        });
        const assignedSubjects = new Set(
          existing.map((e) => e.pairing.subject),
        );

        const addedAssignments: { tutorName: string; subject: string }[] = [];
        for (const a of input.assignments) {
          const choices = [tutee.firstChoice?.name, tutee.secondChoice?.name];
          if (
            !choices.includes(a.subject) ||
            !(await tx.tutor.count({
              where: { id: a.tutorId, status: "ACTIVE" },
            }))
          ) {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: "Choose a requested subject and an active tutor.",
            });
          }
          if (assignedSubjects.has(a.subject)) continue;

          await tx.pairing.create({
            data: {
              tutorId: a.tutorId,
              termId: period.termId,
              subject: a.subject,
              // Placeholder schedule — the tutor sets the real time when they pick a slot.
              scheduleConfirmed: false,
              dayOfWeek: 1,
              startMin: 15 * 60 + 30,
              endMin: 16 * 60 + 30,
              tutees: { create: [{ tuteeId: input.tuteeId }] },
            },
          });
          assignedSubjects.add(a.subject);
          const assignedTutor = await tx.tutor.findUniqueOrThrow({
            where: { id: a.tutorId },
            select: { englishName: true },
          });
          addedAssignments.push({
            tutorName: assignedTutor.englishName,
            subject: a.subject,
          });
        }

        // A request is "fulfilled" once every subject choice the tutee actually provided has
        // a tutor. Only then does it leave the queue (→ ACTIVE); partial assignments keep it
        // PENDING so the remaining choice can still be processed.
        const provided = [
          tutee.firstChoice?.name,
          tutee.secondChoice?.name,
        ].filter((n): n is string => !!n);
        const fulfilled =
          provided.length > 0 && provided.every((c) => assignedSubjects.has(c));

        // Concurrency guard: the version match + still-PENDING status both must hold, or another
        // coordinator got there first. The status flip (or no-op touch) bumps updatedAt.
        const flip = await tx.tutee.updateMany({
          where: {
            id: input.tuteeId,
            status: "PENDING",
            updatedAt: input.expectedUpdatedAt,
          },
          data: { status: fulfilled ? "ACTIVE" : "PENDING" },
        });
        if (flip.count === 0) staleConflict();

        // Notify live direct and retained profile owners (deduplicated), excluding
        // suspended, merged, or recovery-voided accounts.
        const retainedOwner =
          typeof tx.studentProfileOwnership?.findUnique === "function"
            ? await tx.studentProfileOwnership.findUnique({
                where: { tuteeId: input.tuteeId },
                select: { userId: true },
              })
            : null;
        const recipientUsers = await tx.user.findMany({
          where: {
            suspendedAt: null,
            mergedIntoId: null,
            recoveryVoidedAt: null,
            OR: [
              { studentId: input.tuteeId },
              ...(retainedOwner ? [{ id: retainedOwner.userId }] : []),
            ],
          },
          select: { id: true },
        });
        const recipientIds = [...new Set(recipientUsers.map((u) => u.id))];
        if (recipientIds.length > 0)
          await withRecoveryDeliverySource(
            tx,
            { entity: "Tutee", recordId: input.tuteeId },
            () =>
              notifyUsers(
                recipientIds,
                {
                  ...notificationInAppEvent(
                    "student_assignment_updated",
                    undefined,
                    {
                      en: addedAssignments.length
                        ? `You were matched with ${addedAssignments.map((a) => `${a.tutorName} (${a.subject})`).join("; ")}. Your tutor will confirm the weekly time.`
                        : "Your assignment review is complete.",
                      zh: addedAssignments.length
                        ? `你已匹配到 ${addedAssignments.map((a) => `${a.tutorName}（${a.subject}）`).join("；")}，辅导伙伴将确认每周辅导时间。`
                        : "你的分配审核已完成。",
                    },
                  ),
                  title: "Your tutoring assignment was updated",
                  link: "/student",
                },
                tx,
              ),
          );
        await stampStudentAssignment(tx, input.tuteeId);
        return { ok: true, fulfilled };
      });
    }),

  /** Quick status change (e.g. approve a PENDING signup → ACTIVE). */
  setTuteeStatus: adminProcedure
    .input(
      z.object({ id: cuid, status: z.enum(TUTEE_STATUS), expectedUpdatedAt }),
    )
    .mutation(async ({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        const { withParticipantLifecycleCheckpoint } =
          await import("~/server/recovery/checkpoint");
        return withParticipantLifecycleCheckpoint(
          tx,
          {
            adapter: "PARTICIPANT_TUTEE",
            sourceId: input.id,
            status: input.status,
          },
          ctx.session.user,
          async () => {
            // Keep status, current roster removal and audit atomic; historical assignments survive.
            await lockEntity(tx, "program:period");
            const actor = await activeManagementActor(
              tx,
              ctx.session.user.id,
              false,
              { prelocked: true },
            );
            await lockCatalogue(tx);
            await lockSessionPlanning(tx);
            // Acquire student-survey:* -> tutee:* / Tutee FOR UPDATE in canonical order even
            // on same-status saves where withParticipantLifecycleCheckpoint skips lockParticipantDomain.
            await lockStudentRequestsInCanonicalOrder(tx, [input.id]);
            await assertHeadDiscretionarySignupChange(
              tx,
              ctx.session.user.id,
              "admin.setTuteeStatus",
              input,
            );
            if (input.status !== "INACTIVE")
              await assertStudentRequestAssignable(tx, input.id, undefined, {
                prelocked: true,
              });
            const prev = await tx.tutee.findUniqueOrThrow({
              where: { id: input.id },
              select: { status: true, englishName: true },
            });
            if (input.status !== "INACTIVE" && prev.status !== input.status)
              await preserveHistoricalAcademics(tx, "TUTEE", input.id);
            const updated = await tx.tutee.updateMany({
              where: { id: input.id, updatedAt: input.expectedUpdatedAt },
              data: { status: input.status },
            });
            if (updated.count === 0) staleConflict();
            // Removing a tutee (→ INACTIVE) detaches them from current (non-superseded)
            // active-term pairings so they drop off tutors' rosters/attendance immediately
            // while preserving historical and superseded transfer evidence.
            if (input.status === "INACTIVE" && prev.status !== "INACTIVE") {
              const superseded = await supersededPairingIds(tx);
              const affected = await tx.pairingTutee.findMany({
                where: {
                  tuteeId: input.id,
                  pairing: {
                    ...(superseded.length ? { id: { notIn: superseded } } : {}),
                    term: { active: true },
                  },
                },
                select: { pairingId: true },
              });
              const affectedPairingIds = affected.map((row) => row.pairingId);
              if (affectedPairingIds.length > 0) {
                await tx.pairingTutee.deleteMany({
                  where: {
                    tuteeId: input.id,
                    pairingId: { in: affectedPairingIds },
                  },
                });
                await releaseDisbandedPairingReservations(
                  tx,
                  affectedPairingIds,
                );
                await invalidateSessionPlansForPairings(
                  tx,
                  affectedPairingIds,
                  new Date(),
                  { prelockedUsers: true },
                );
              }
            }
            if (prev.status !== input.status) {
              const after = await tx.tutee.findUniqueOrThrow({
                where: { id: input.id },
                select: { updatedAt: true },
              });
              await recordAudit(
                {
                  userId: actor.id,
                  userName:
                    actor.name ?? actor.username ?? ctx.session.user.name,
                  role: actor.role,
                  action: `Set ${prev.englishName} to ${input.status.toLowerCase()}`,
                  entity: "Tutee",
                  entityId: input.id,
                  undo: {
                    kind: "tutee.status",
                    payload: {
                      id: input.id,
                      status: prev.status,
                      expectedUpdatedAt: after.updatedAt.toISOString(),
                    },
                  },
                },
                tx,
              );
            }
            return { ok: true };
          },
        );
      }),
    ),

  declineSignup: adminProcedure
    .input(legacySignupDeclineInput)
    .mutation(({ ctx, input }) =>
      declineLegacySignup(ctx.db, ctx.session.user.id, input),
    ),

  deleteTutee: adminProcedure
    .input(z.object({ id: cuid, reason: optionalReason }))
    .mutation(({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        await lockEntity(tx, "program:period");
        await lockUsernameNamespace(tx);
        await activeManagementActor(tx, ctx.session.user.id);
        await lockCatalogue(tx);
        await lockSessionPlanning(tx);
        await assertTuteeInvalidityCleared(tx, input.id);
        await lockEntity(tx, `tutee:${input.id}`);
        await assertHeadDiscretionarySignupChange(
          tx,
          ctx.session.user.id,
          "admin.deleteTutee",
          input,
        );
        if (
          await tx.legacySignupDecline.findUnique({
            where: { tuteeId: input.id },
          })
        )
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message:
              "This signup has a retained decline decision and cannot be deleted.",
          });
        if (
          await tx.participantConsolidation.count({
            where: {
              kind: "TUTEE",
              OR: [{ sourceId: input.id }, { targetId: input.id }],
            },
          })
        ) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message:
              "Cannot delete a tutee with participation consolidation history. Set them inactive instead.",
          });
        }
        if (
          await tx.studentRequestExecutionAssignment.count({
            where: {
              OR: [{ tuteeId: input.id }, { sourceTuteeId: input.id }],
            },
          })
        ) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message:
              "Cannot delete a tutee with student signup assignment provenance. Set them inactive instead.",
          });
        }
        if (
          await tx.studentContinuationAssignment.count({
            where: {
              OR: [{ tuteeId: input.id }, { sourceTuteeId: input.id }],
            },
          })
        ) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message:
              "Cannot delete a tutee with continuation assignment history. Set them inactive instead.",
          });
        }
        if (
          await tx.historicalAcademicRecord.count({
            where: { tuteeId: input.id },
          })
        ) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message:
              "Cannot delete a tutee with historical academic records. Set them inactive instead.",
          });
        }
        await assertNoPublishedTuteeDeletion(tx, input.id);
        const sessions = await tx.sessionTutee.count({
          where: { tuteeId: input.id },
        });
        if (sessions > 0) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message:
              "Cannot delete a tutee with attendance history. Set them inactive instead.",
          });
        }
        const superseded = await supersededPairingIds(tx);
        const retainedPairings = await tx.pairingTutee.count({
          where: {
            tuteeId: input.id,
            OR: [
              { pairing: { term: { active: false } } },
              ...(superseded.length ? [{ pairingId: { in: superseded } }] : []),
            ],
          },
        });
        if (retainedPairings > 0) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message:
              "Cannot delete a tutee with historical or superseded pairing records. Set them inactive instead.",
          });
        }
        const affected = await tx.pairingTutee.findMany({
          where: {
            tuteeId: input.id,
            pairing: {
              term: { active: true },
              ...(superseded.length ? { id: { notIn: superseded } } : {}),
            },
          },
          select: { pairingId: true },
        });
        const affectedPairingIds = [
          ...new Set(affected.map((row) => row.pairingId)),
        ];
        if (affectedPairingIds.length > 0) {
          await tx.pairingTutee.deleteMany({
            where: {
              tuteeId: input.id,
              pairingId: { in: affectedPairingIds },
            },
          });
          await releaseDisbandedPairingReservations(tx, affectedPairingIds);
        }
        const deleted = await tx.tutee.delete({ where: { id: input.id } });
        await recordAudit(
          {
            userId: ctx.session.user.id,
            userName: ctx.session.user.name,
            role: ctx.session.role,
            operation: "admin.deleteTutee",
            action: `Deleted tutee ${deleted.englishName}`,
            entity: "Tutee",
            entityId: deleted.id,
            before: deleted,
            after: null,
            reason: input.reason,
          },
          tx,
        );
        return deleted;
      }),
    ),

  // --------------------------------------------------------------------------
  // Subject catalog (subjects offered; tutees pick first/second choice at signup)
  // --------------------------------------------------------------------------
  // Compatibility endpoints keep base-name semantics and the same transactional invariants.
  createSubject: adminProcedure
    .input(
      z.object({
        name: z.string().trim().min(1).max(120),
        levelId: cuid.nullable().optional(),
      }),
    )
    .mutation(({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        await lockUsernameNamespace(tx);
        await activeManagementActor(tx, ctx.session.user.id);
        const group = await saveCourseGroup(tx, {
          name: input.name,
          offerings: [{ baseName: input.name, levelId: input.levelId ?? null }],
        });
        return tx.subject.findFirstOrThrow({ where: { groupId: group.id } });
      }),
    ),
  updateSubject: adminProcedure
    .input(
      z.object({
        id: cuid,
        name: z.string().trim().min(1).max(160),
        levelId: cuid.nullable().optional(),
        active: z.boolean(),
        expectedSubject: z
          .object({
            name: z.string(),
            levelId: z.string().nullable(),
            active: z.boolean(),
          })
          .optional(),
      }),
    )
    .mutation(({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        // Direct adminProcedure (trpc.ts) and approval.decide replay (approval.ts)
        // already hold username-namespace and User FOR SHARE before course-catalogue.
        if (!ctx.catalogueActorPrelocked) {
          await lockUsernameNamespace(tx);
        }
        await activeManagementActor(tx, ctx.session.user.id, false, {
          prelocked: ctx.catalogueActorPrelocked,
        });
        await lockCatalogue(tx);
        const before = input.expectedSubject
          ? await tx.subject.findUnique({ where: { id: input.id } })
          : await tx.subject.findUniqueOrThrow({ where: { id: input.id } });
        if (input.expectedSubject) {
          if (!before) {
            staleConflict();
          }
          if (
            before.name !== input.expectedSubject.name ||
            before.levelId !== input.expectedSubject.levelId ||
            before.active !== input.expectedSubject.active
          ) {
            staleConflict();
          }
        }
        return writeVariant(tx, {
          id: input.id,
          baseName: input.name,
          levelId:
            input.levelId === undefined ? before!.levelId : input.levelId,
          active: input.active,
        });
      }),
    ),
  // Archive instead of deleting: surveys and historical scalar references must remain resolvable.
  deleteSubject: adminProcedure
    .input(z.object({ id: cuid }))
    .mutation(({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        await lockUsernameNamespace(tx);
        await activeManagementActor(tx, ctx.session.user.id);
        await lockCatalogue(tx);
        return tx.subject.update({
          where: { id: input.id },
          data: { active: false },
        });
      }),
    ),
  batchUpdateSubjects: adminProcedure
    .input(
      z.object({
        ids: z.array(cuid).min(1).max(500),
        levelId: cuid.nullable().optional(),
        active: z.boolean().optional(),
        expectedSubjects: z
          .array(
            z.object({
              id: z.string().min(1),
              levelId: z.string().nullable(),
              active: z.boolean(),
            }),
          )
          .max(500)
          .optional(),
      }),
    )
    .mutation(({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        // Direct adminProcedure (trpc.ts) and approval.decide replay (approval.ts)
        // already hold username-namespace and User FOR SHARE before course-catalogue.
        if (!ctx.catalogueActorPrelocked) {
          await lockUsernameNamespace(tx);
        }
        await activeManagementActor(tx, ctx.session.user.id, false, {
          prelocked: ctx.catalogueActorPrelocked,
        });
        await lockCatalogue(tx);
        const uniqueIds = [...new Set(input.ids)];
        const variants = await tx.subject.findMany({
          where: { id: { in: uniqueIds } },
        });
        if (input.expectedSubjects) {
          const expectedById = new Map(
            input.expectedSubjects.map((row) => [row.id, row]),
          );
          if (
            expectedById.size !== input.expectedSubjects.length ||
            expectedById.size !== uniqueIds.length ||
            uniqueIds.some((id) => !expectedById.has(id)) ||
            variants.length !== uniqueIds.length
          ) {
            staleConflict();
          }
          for (const variant of variants) {
            const expected = expectedById.get(variant.id);
            if (!expected) {
              staleConflict();
            }
            if (
              variant.levelId !== expected.levelId ||
              variant.active !== expected.active
            ) {
              staleConflict();
            }
          }
        }
        for (const variant of variants)
          await writeVariant(tx, {
            id: variant.id,
            baseName: variant.baseName || variant.name,
            levelId:
              input.levelId === undefined ? variant.levelId : input.levelId,
            active: input.active ?? variant.active,
          });
        return { count: variants.length };
      }),
    ),
  importCourseGroups: adminProcedure
    .input(courseImportInput)
    .mutation(({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        await lockUsernameNamespace(tx);
        await activeManagementActor(tx, ctx.session.user.id);
        return importCourseGroups(tx, input);
      }),
    ),
  importSubjects: adminProcedure
    .input(
      z.object({
        subjects: z
          .array(
            z.object({
              name: z.string().trim().min(1).max(120),
              level: z.string().trim().max(60).optional(),
            }),
          )
          .min(1)
          .max(500),
      }),
    )
    .mutation(({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        await lockUsernameNamespace(tx);
        await activeManagementActor(tx, ctx.session.user.id);
        await lockCatalogue(tx);
        const levels = await tx.subjectLevel.findMany();
        let created = 0;
        for (const row of input.subjects) {
          const level = row.level
            ? levels.find(
                (l) => l.name.toLowerCase() === row.level!.toLowerCase(),
              )
            : null;
          if (row.level && !level)
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: `Unknown level: ${row.level}`,
            });
          const name = [level?.prefix, row.name].filter(Boolean).join(" ");
          if (await tx.subject.count({ where: { name } })) continue;
          await saveCourseGroup(tx, {
            name: row.name,
            offerings: [{ baseName: row.name, levelId: level?.id ?? null }],
          });
          created++;
        }
        return { created, received: input.subjects.length };
      }),
    ),

  // --------------------------------------------------------------------------
  // Time-slot catalog (reference scheduling; tutors/tutees mark availability)
  // --------------------------------------------------------------------------
  createTimeSlot: adminProcedure
    .input(
      z
        .object({
          label: z.string().trim().min(1),
          dayOfWeek: z.number().int().min(1).max(7),
          startMin: z.number().int().min(0).max(1439),
          endMin: z.number().int().min(1).max(1440),
        })
        .superRefine((v, ctx) => {
          if (v.endMin <= v.startMin) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: ["endMin"],
              message: "End must be after start.",
            });
          }
        }),
    )
    .mutation(({ ctx, input }) => {
      if (input.endMin <= input.startMin) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "End must be after start.",
        });
      }
      return inTransaction(ctx.db, async (tx) => {
        await lockUsernameNamespace(tx);
        await activeManagementActor(tx, ctx.session.user.id);
        await lockCatalogue(tx);
        return tx.timeSlot.create({ data: input });
      });
    }),

  updateTimeSlot: adminProcedure
    .input(
      z
        .object({
          id: cuid,
          label: z.string().trim().min(1),
          dayOfWeek: z.number().int().min(1).max(7),
          startMin: z.number().int().min(0).max(1439),
          endMin: z.number().int().min(1).max(1440),
          active: z.boolean(),
          preserveHistory: z.boolean().optional(),
          expectedSlot: z
            .object({
              label: z.string(),
              dayOfWeek: z.number().int().min(1).max(7),
              startMin: z.number().int().min(0).max(1439),
              endMin: z.number().int().min(1).max(1440),
              active: z.boolean(),
            })
            .optional(),
        })
        .superRefine((v, ctx) => {
          if (v.endMin <= v.startMin) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: ["endMin"],
              message: "End must be after start.",
            });
          }
        }),
    )
    .mutation(async ({ ctx, input }) => {
      if (input.endMin <= input.startMin) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "End must be after start.",
        });
      }
      const { id, preserveHistory = false, expectedSlot, ...data } = input;

      // One transaction keeps the catalog, copied pairing schedule, attendance history, and
      // derived service-hour totals from ever exposing a partially updated timetable.
      return inTransaction(ctx.db, async (tx) => {
        await lockAttendanceSchedule(tx, true);
        await lockEntity(tx, "program:period");
        await lockUsernameNamespace(tx);
        await activeManagementActor(tx, ctx.session.user.id);
        await lockCatalogue(tx);
        await lockSessionPlanning(tx);
        const current = expectedSlot
          ? await tx.timeSlot.findUnique({
              where: { id },
              select: {
                label: true,
                dayOfWeek: true,
                startMin: true,
                endMin: true,
                active: true,
              },
            })
          : await tx.timeSlot.findUniqueOrThrow({
              where: { id },
              select: {
                label: true,
                dayOfWeek: true,
                startMin: true,
                endMin: true,
                active: true,
              },
            });
        if (!current) {
          throw new TRPCError({ code: "NOT_FOUND" });
        }
        if (
          expectedSlot &&
          (current.label !== expectedSlot.label ||
            current.dayOfWeek !== expectedSlot.dayOfWeek ||
            current.startMin !== expectedSlot.startMin ||
            current.endMin !== expectedSlot.endMin ||
            current.active !== expectedSlot.active)
        ) {
          staleConflict();
        }
        const scheduleChanged =
          current.dayOfWeek !== data.dayOfWeek ||
          current.startMin !== data.startMin ||
          current.endMin !== data.endMin;
        const timeChanged =
          current.startMin !== data.startMin || current.endMin !== data.endMin;
        const baselineChanged =
          roundToHalfHour(current.endMin - current.startMin) !==
          roundToHalfHour(data.endMin - data.startMin);
        if (preserveHistory && baselineChanged)
          await assertPreservedNoShowCredit(tx, id);

        const slot = await tx.timeSlot.update({ where: { id }, data });
        // Catalogue edits change tutor availability too. Release only the commitments
        // this feature owns before the ordinary timetable propagation runs.
        const tutors = await tx.tutorAvailability.findMany({
          where: { slotId: id },
          select: { tutorId: true },
        });
        if (preserveHistory) {
          if (!scheduleChanged) {
            // Deactivating a slot still withdraws tutor availability for active
            // continuations even when past attendance is preserved.
            if (current.active && !data.active) {
              for (const tutor of tutors)
                await reconcileTutorContinuations(tx, tutor.tutorId);
            }
            return { ...slot, updatedPairings: 0, updatedSessions: 0 };
          }
          // An operational timetable change owns active copied schedules, not
          // recorded attendance or completed periods. Move current assignments
          // before ending old continuation ownership: reconciling their signed
          // old interval first would remove learners from the live roster.
          // Guard pending zero-window no-shows on active confirmed pairing units
          // whose fallback planned credit would change under this slot edit.
          await assertPairingFallbackNoShowCredit(
            tx,
            id,
            data.endMin - data.startMin,
            { activeOnly: true },
          );
          const pairingCount = await allocateSlotCohort(
            tx,
            { id, ...data },
            { activeOnly: true },
          );
          // Persisted units include every group sibling. Scope old shortcut
          // ownership to these actual moves: a tutor's unrelated explicit
          // commitments do not depend on this catalog edit's availability.
          const moved = await tx.pairing.findMany({
            where: {
              AND: [{ id: { notIn: await supersededPairingIds(tx) } }],
              timeSlotId: id,
              scheduleConfirmed: true,
              term: { active: true },
            },
            select: { id: true, tutorId: true },
          });
          for (const tutorId of new Set(
            moved.map((pairing) => pairing.tutorId),
          ))
            await reconcileTutorContinuations(tx, tutorId, new Date(), {
              targetPairingIds: moved
                .filter((pairing) => pairing.tutorId === tutorId)
                .map((pairing) => pairing.id),
            });
          return { ...slot, updatedPairings: pairingCount, updatedSessions: 0 };
        }
        for (const tutor of tutors)
          await reconcileTutorContinuations(tx, tutor.tutorId);
        if (!scheduleChanged) {
          return { ...slot, updatedPairings: 0, updatedSessions: 0 };
        }

        // Widening an available slot does not authorize rescheduling signed prior
        // commitments. Preserve their tuple while ordinary catalogue pairings follow.
        const linked = await tx.pairing.findMany({
          where: {
            timeSlotId: id,
            term: { active: true },
            scheduleConfirmed: true,
          },
          select: { id: true },
        });
        const continued = await tx.studentContinuationAssignment.findMany({
          where: {
            status: "ASSIGNED",
            targetPairingId: { in: linked.map((pairing) => pairing.id) },
          },
          select: { targetPairingId: true, tuteeId: true, snapshot: true },
        });
        const commitment = z.object({
          tutorId: z.string(),
          subject: z.string(),
          dayOfWeek: z.number(),
          startMin: z.number(),
          endMin: z.number(),
        });
        for (const row of continued) {
          if (!row.targetPairingId) continue;
          const snapshot = commitment.safeParse(row.snapshot);
          if (snapshot.success)
            await tx.pairing.updateMany({
              where: {
                id: row.targetPairingId,
                timeSlotId: id,
                term: { active: true },
                scheduleConfirmed: true,
                ...snapshot.data,
                tutees: { some: { tuteeId: row.tuteeId } },
              },
              data: { timeSlotId: null },
            });
        }

        await assertPairingFallbackNoShowCredit(
          tx,
          id,
          data.endMin - data.startMin,
          { activeOnly: false },
        );
        const pairingCount = await allocateSlotCohort(tx, { id, ...data });

        // A weekday-only change does not alter a submitted session's actual calendar date. Clock
        // edits do flow to every session stamped with this slot, including sessions from pairings
        // that have since moved elsewhere.
        if (!timeChanged) {
          return {
            ...slot,
            updatedPairings: pairingCount,
            updatedSessions: 0,
          };
        }

        const updatedSessions = await propagateSlotAttendance(
          tx,
          id,
          { startMin: data.startMin, endMin: data.endMin },
          ctx.session.user,
          baselineChanged,
        );

        return {
          ...slot,
          updatedPairings: pairingCount,
          updatedSessions,
        };
      });
    }),

  deleteTimeSlot: adminProcedure
    .input(z.object({ id: cuid }))
    .mutation(async ({ ctx, input }) => {
      return inTransaction(ctx.db, async (tx) => {
        await lockEntity(tx, "program:period");
        await lockUsernameNamespace(tx);
        await activeManagementActor(tx, ctx.session.user.id);
        await lockCatalogue(tx);
        await lockSessionPlanning(tx);
        const used = await tx.pairing.count({
          where: { timeSlotId: input.id },
        });
        if (used > 0) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message:
              "Slot is referenced by a pairing. Mark it inactive instead.",
          });
        }
        // Tutor/tutee availability rows cascade-delete with the slot.
        const tutors = await tx.tutorAvailability.findMany({
          where: { slotId: input.id },
          select: { tutorId: true },
        });
        const deleted = await tx.timeSlot.delete({ where: { id: input.id } });
        for (const tutor of tutors)
          await reconcileTutorContinuations(tx, tutor.tutorId);
        return deleted;
      });
    }),

  createRoom: adminProcedure
    .input(z.object({ name: z.string().trim().min(1).max(120) }))
    .mutation(({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        await lockUsernameNamespace(tx);
        await activeManagementActor(tx, ctx.session.user.id);
        await lockProgramRooms(tx);
        // Keep catalog membership stable for the complete allocation transaction,
        // using the same catalog-before-schedule order as room deletion.
        await lockPlannedRoomSchedule(tx);
        const last = await tx.room.aggregate({ _max: { programOrder: true } });
        try {
          return await tx.room.create({
            data: {
              ...input,
              programOrder: (last._max.programOrder ?? -1) + 1,
            },
          });
        } catch (error) {
          if (prismaErrorCode(error) === "P2002") {
            throw new TRPCError({
              code: "CONFLICT",
              message: "A room with that name already exists.",
            });
          }
          throw error;
        }
      }),
    ),

  reorderRooms: adminProcedure
    .input(roomOrderInput)
    .mutation(({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        await lockUsernameNamespace(tx);
        await activeManagementActor(tx, ctx.session.user.id);
        return reorderProgramRooms(tx, input);
      }),
    ),

  updateRoom: adminProcedure
    .input(
      z.object({
        id: cuid,
        name: z.string().trim().min(1).max(120),
        expectedName: z.string().optional(),
      }),
    )
    .mutation(({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        await lockUsernameNamespace(tx);
        await activeManagementActor(tx, ctx.session.user.id);
        await lockProgramRooms(tx);
        const existing = await tx.room.findUnique({
          where: { id: input.id },
          select: { name: true },
        });
        if (!existing) {
          if (input.expectedName !== undefined) staleConflict();
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Room not found.",
          });
        }
        if (
          input.expectedName !== undefined &&
          existing.name !== input.expectedName
        ) {
          staleConflict();
        }
        try {
          return await tx.room.update({
            where: { id: input.id },
            data: { name: input.name },
          });
        } catch (error) {
          if (prismaErrorCode(error) === "P2002") {
            throw new TRPCError({
              code: "CONFLICT",
              message: "A room with that name already exists.",
            });
          }
          if (prismaErrorCode(error) === "P2025") {
            throw new TRPCError({
              code: "NOT_FOUND",
              message: "Room not found.",
            });
          }
          throw error;
        }
      }),
    ),

  deleteRoom: adminProcedure
    .input(z.object({ id: cuid }))
    .mutation(({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        await lockUsernameNamespace(tx);
        await activeManagementActor(tx, ctx.session.user.id);
        // Serialize catalog membership with room reorder drafts before reservation checks.
        await lockProgramRooms(tx);
        // Do not race an allocator, dated-session planner, or retained attendance/patrol evidence.
        await lockSessionPlanning(tx);
        // Attendance and patrol writers acquire this row's FK key-share lock without the
        // planned-room advisory lock. Wait for them before counting references;
        // otherwise ON DELETE SET NULL could erase a concurrently committed room
        // or a patrol observation FK constraint could fail with P2003.
        const lockedRooms = await tx.$queryRaw<{ id: string }[]>`
          SELECT id FROM "Room" WHERE id = ${input.id} FOR UPDATE
        `;
        if (lockedRooms.length === 0) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Room not found.",
          });
        }
        const [
          used,
          actual,
          patrolObservations,
          plannedCohorts,
          planningOffers,
          planningSuggestions,
        ] = await Promise.all([
          tx.pairing.count({ where: { roomId: input.id } }),
          tx.session.count({ where: { actualRoomId: input.id } }),
          tx.patrolObservation.count({ where: { roomId: input.id } }),
          tx.sessionPlanCohort.count({ where: { roomId: input.id } }),
          tx.sessionPlanningOffer.count({ where: { roomId: input.id } }),
          tx.sessionPlanningSuggestion.count({ where: { roomId: input.id } }),
        ]);
        if (
          used > 0 ||
          actual > 0 ||
          patrolObservations > 0 ||
          plannedCohorts > 0 ||
          planningOffers > 0 ||
          planningSuggestions > 0
        ) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message:
              "Room is in use by a pairing, dated session plan, patrol observation, or retained attendance record.",
          });
        }
        try {
          return await tx.room.delete({ where: { id: input.id } });
        } catch (error) {
          if (prismaErrorCode(error) === "P2025") {
            throw new TRPCError({
              code: "NOT_FOUND",
              message: "Room not found.",
            });
          }
          throw error;
        }
      }),
    ),

  // --------------------------------------------------------------------------
  // Room availability (catalog time-slot allowlist + recurring weekly blackouts)
  // --------------------------------------------------------------------------
  updateRoomAvailability: adminProcedure
    .input(updateRoomAvailabilitySchema)
    .mutation(({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        await lockUsernameNamespace(tx);
        await activeManagementActor(tx, ctx.session.user.id);
        const { allowedSlotIds } = await assertRoomAvailabilityChangeAllowed(
          tx,
          input,
        );
        const existing = await tx.roomAllowedSlot.findMany({
          where: { roomId: input.roomId },
          select: { slotId: true },
        });
        const existingSet = new Set(existing.map((row) => row.slotId));
        const desiredSet = new Set(allowedSlotIds);
        const toAdd = allowedSlotIds.filter(
          (slotId) => !existingSet.has(slotId),
        );
        const toRemove = existing
          .map((row) => row.slotId)
          .filter((slotId) => !desiredSet.has(slotId));
        // Insert new allowed slots before enabling restriction or deleting old slots
        // so DB triggers never observe an intermediate disallowed state.
        if (toAdd.length) {
          await tx.roomAllowedSlot.createMany({
            data: toAdd.map((slotId) => ({ roomId: input.roomId, slotId })),
            skipDuplicates: true,
          });
        }
        await tx.room.update({
          where: { id: input.roomId },
          data: { restrictToAllowedSlots: input.restrictToAllowedSlots },
        });
        if (toRemove.length) {
          await tx.roomAllowedSlot.deleteMany({
            where: { roomId: input.roomId, slotId: { in: toRemove } },
          });
        }
        return tx.room.findUniqueOrThrow({
          where: { id: input.roomId },
          include: {
            allowedSlots: {
              select: { slotId: true },
              orderBy: { slotId: "asc" },
            },
            unavailabilities: {
              orderBy: [{ dayOfWeek: "asc" }, { startMin: "asc" }],
            },
          },
        });
      }),
    ),

  createRoomUnavailability: adminProcedure
    .input(createRoomBlockSchema)
    .mutation(({ ctx, input }) => {
      return inTransaction(ctx.db, async (tx) => {
        await lockUsernameNamespace(tx);
        await activeManagementActor(tx, ctx.session.user.id);
        await assertRoomBlackoutAvailable(tx, input);
        return tx.roomUnavailability.create({
          data: {
            roomId: input.roomId,
            dayOfWeek: input.dayOfWeek,
            startMin: input.startMin,
            endMin: input.endMin,
            reason: blankToNull(input.reason),
          },
        });
      });
    }),

  updateRoomUnavailability: adminProcedure
    .input(updateRoomBlockSchema)
    .mutation(({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        await lockUsernameNamespace(tx);
        await activeManagementActor(tx, ctx.session.user.id);
        if (input.expectedBlock) {
          await lockPlannedRoomSchedule(tx);
          const current = await tx.roomUnavailability.findUnique({
            where: { id: input.id },
            select: {
              dayOfWeek: true,
              startMin: true,
              endMin: true,
              reason: true,
            },
          });
          if (!current) {
            staleConflict();
          }
          if (
            current.dayOfWeek !== input.expectedBlock.dayOfWeek ||
            current.startMin !== input.expectedBlock.startMin ||
            current.endMin !== input.expectedBlock.endMin ||
            (current.reason ?? null) !== (input.expectedBlock.reason ?? null)
          ) {
            staleConflict();
          }
        }
        // Resolve the room from the persisted block; an edit cannot move it to an
        // unrelated room. Approval replay reuses this transaction and validation.
        const block = await roomBlockForWrite(tx, input.id);
        await assertRoomBlackoutAvailable(tx, {
          ...input,
          roomId: block.roomId,
          excludeBlockId: block.id,
        });
        return tx.roomUnavailability.update({
          where: { id: block.id },
          data: {
            dayOfWeek: input.dayOfWeek,
            startMin: input.startMin,
            endMin: input.endMin,
            reason: blankToNull(input.reason),
          },
        });
      }),
    ),

  deleteRoomUnavailability: adminProcedure
    .input(removeRoomBlockSchema)
    .mutation(({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        await lockUsernameNamespace(tx);
        await activeManagementActor(tx, ctx.session.user.id);
        await roomBlockForWrite(tx, input.id);
        return tx.roomUnavailability.delete({ where: { id: input.id } });
      }),
    ),

  batchCreateRoomUnavailabilities: adminProcedure
    .input(batchCreateRoomBlocksSchema)
    .mutation(({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        await lockUsernameNamespace(tx);
        await activeManagementActor(tx, ctx.session.user.id);
        const reason = blankToNull(input.reason);
        const rows: {
          roomId: string;
          dayOfWeek: number;
          startMin: number;
          endMin: number;
          reason: string | null;
        }[] = [];
        for (const roomId of input.roomIds) {
          for (const dayOfWeek of input.daysOfWeek) {
            await assertRoomBlackoutAvailable(tx, {
              roomId,
              dayOfWeek,
              startMin: input.startMin,
              endMin: input.endMin,
            });
            rows.push({
              roomId,
              dayOfWeek,
              startMin: input.startMin,
              endMin: input.endMin,
              reason,
            });
          }
        }
        await tx.roomUnavailability.createMany({ data: rows });
        return { createdCount: rows.length };
      }),
    ),

  batchUpdateRoomUnavailabilities: adminProcedure
    .input(batchUpdateRoomBlocksSchema)
    .mutation(({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        await lockUsernameNamespace(tx);
        await activeManagementActor(tx, ctx.session.user.id);
        for (const id of input.ids) {
          await roomBlockForWrite(tx, id);
        }
        const reason = blankToNull(input.reason);
        const rows: {
          roomId: string;
          dayOfWeek: number;
          startMin: number;
          endMin: number;
          reason: string | null;
        }[] = [];
        for (const roomId of input.roomIds) {
          for (const dayOfWeek of input.daysOfWeek) {
            await assertRoomBlackoutAvailable(tx, {
              roomId,
              dayOfWeek,
              startMin: input.startMin,
              endMin: input.endMin,
              excludeBlockIds: input.ids,
            });
            rows.push({
              roomId,
              dayOfWeek,
              startMin: input.startMin,
              endMin: input.endMin,
              reason,
            });
          }
        }
        await tx.roomUnavailability.deleteMany({
          where: { id: { in: input.ids } },
        });
        await tx.roomUnavailability.createMany({ data: rows });
        return { updatedCount: rows.length };
      }),
    ),

  batchDeleteRoomUnavailabilities: adminProcedure
    .input(batchRemoveRoomBlocksSchema)
    .mutation(({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        await lockUsernameNamespace(tx);
        await activeManagementActor(tx, ctx.session.user.id);
        for (const id of input.ids) {
          await roomBlockForWrite(tx, id);
        }
        const deleted = await tx.roomUnavailability.deleteMany({
          where: { id: { in: input.ids } },
        });
        return { deletedCount: deleted.count };
      }),
    ),

  // --------------------------------------------------------------------------
  // Tutor meetings + attendance (P / EA / UA / X)
  // --------------------------------------------------------------------------
  meetingPeriods: viewerProcedure.query(({ ctx }) =>
    adminMeetingPeriods(ctx.db),
  ),

  // The optional scope preserves existing all-record readers; the workspace
  // always supplies a recorded period and loads older groups on demand.
  meetings: viewerProcedure
    .input(meetingPeriodInput.optional())
    .query(async ({ ctx, input }) =>
      ctx.db.tutorMeeting.findMany({
        where: input
          ? await meetingScope(
              ctx.db,
              input.period,
              new Date(),
              input.outsideCurrent,
            )
          : undefined,
        orderBy: { date: "desc" },
        include: {
          attendances: {
            include: { tutor: { select: { englishName: true } } },
          },
        },
      }),
    ),

  createMeeting: adminProcedure
    .input(
      z.object({
        title: z.string().min(1),
        date: z.coerce.date(),
        termId: cuid.optional(),
      }),
    )
    .mutation(({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        await lockEntity(tx, "program:period");
        await lockUsernameNamespace(tx);
        await activeManagementActor(tx, ctx.session.user.id);
        await assertFeatureEnabled(tx, "MEETINGS");
        const resolvedTermId =
          input.termId ??
          (await resolveMeetingTermId(
            tx,
            input.date,
            await getProgramTimeZone(tx),
          ));
        return tx.tutorMeeting.create({
          data: {
            title: input.title,
            date: input.date,
            termId: resolvedTermId,
          },
          include: {
            term: {
              select: {
                id: true,
                schoolYear: true,
                quarter: true,
                name: true,
              },
            },
          },
        });
      }),
    ),

  deleteMeeting: adminProcedure
    .input(z.object({ id: cuid, reason: optionalReason }))
    .mutation(({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        await lockEntity(tx, "program:period");
        await lockUsernameNamespace(tx);
        await activeManagementActor(tx, ctx.session.user.id);
        await assertFeatureEnabled(tx, "MEETINGS");
        await lockEntity(tx, `meeting-record:${input.id}`);
        const participants = await tx.meetingAttendance.findMany({
          where: { meetingId: input.id },
          select: { id: true, tutorId: true },
        });
        await assertMutableProgramRecords(tx, [
          { entity: "TutorMeeting", recordId: input.id },
          ...participants.map((row) => ({
            entity: "MeetingAttendance",
            recordId: row.id,
          })),
        ]);
        const tutorIds = [
          ...new Set(participants.map((p) => p.tutorId)),
        ].sort();
        for (const id of tutorIds) await lockEntity(tx, `meeting-hours:${id}`);
        await tx.$queryRaw`SELECT id FROM "TutorMeeting" WHERE id=${input.id} FOR SHARE`;
        const removed = await tx.tutorMeeting.delete({
          where: { id: input.id },
        });
        for (const id of tutorIds) await reconcileMeetingHours(tx, id);
        await recordAudit(
          {
            userId: ctx.session.user.id,
            userName: ctx.session.user.name,
            role: ctx.session.role,
            operation: "admin.deleteMeeting",
            action: `Deleted meeting "${removed.title}"`,
            entity: "TutorMeeting",
            entityId: removed.id,
            before: removed,
            after: null,
            reason: input.reason,
          },
          tx,
        );
        return removed;
      }),
    ),

  recordMeetingAttendance: adminProcedure
    .input(
      z.object({
        meetingId: cuid,
        entries: z
          .array(z.object({ tutorId: cuid, status: z.enum(MEETING_STATUS) }))
          .max(500),
        reason: optionalReason,
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await inTransaction(ctx.db, async (tx) => {
        await lockEntity(tx, "program:period");
        await lockUsernameNamespace(tx);
        await activeManagementActor(tx, ctx.session.user.id);
        await assertFeatureEnabled(tx, "MEETINGS");
        await lockEntity(tx, `meeting-record:${input.meetingId}`);
        const tutorIds = [
          ...new Set(input.entries.map((e) => e.tutorId)),
        ].sort();
        for (const id of tutorIds) await lockEntity(tx, `meeting-hours:${id}`);
        await tx.$queryRaw`SELECT id FROM "TutorMeeting" WHERE id=${input.meetingId} FOR SHARE`;
        const meeting = await tx.tutorMeeting.findUnique({
          where: { id: input.meetingId },
          select: { id: true },
        });
        if (!meeting)
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Meeting not found.",
          });
        const recorded = await tx.meetingAttendance.findMany({
          where: {
            meetingId: input.meetingId,
            tutorId: { in: tutorIds },
          },
          select: { id: true, tutorId: true, excusedAt: true },
        });
        await assertMutableProgramRecords(tx, [
          { entity: "TutorMeeting", recordId: input.meetingId },
          ...recorded.map((row) => ({
            entity: "MeetingAttendance",
            recordId: row.id,
          })),
        ]);
        const recordedByTutor = new Map(
          recorded.map((row) => [row.tutorId, row]),
        );
        for (const e of input.entries) {
          const previous = recordedByTutor.get(e.tutorId);
          await tx.meetingAttendance.upsert({
            where: {
              meetingId_tutorId: {
                meetingId: input.meetingId,
                tutorId: e.tutorId,
              },
            },
            // A staff save adopts the row even when its status did not change.
            // Superseded self-service text must not become a staff audit note.
            update: {
              status: e.status,
              excusedAt: null,
              ...(previous?.excusedAt ? { reason: null } : {}),
            },
            create: {
              meetingId: input.meetingId,
              tutorId: e.tutorId,
              status: e.status,
              excusedAt: null,
            },
          });
          if (previous) {
            recordedByTutor.set(e.tutorId, { ...previous, excusedAt: null });
          }
        }
        for (const id of tutorIds) await reconcileMeetingHours(tx, id);
        await recordAudit(
          {
            userId: ctx.session.user.id,
            userName: ctx.session.user.name,
            role: ctx.session.role,
            operation: "admin.recordMeetingAttendance",
            action: "Recorded tutor meeting attendance",
            entity: "TutorMeeting",
            entityId: input.meetingId,
            reason: input.reason,
            effects: { entryCount: input.entries.length },
          },
          tx,
        );
      });
      return { ok: true };
    }),

  // --------------------------------------------------------------------------
  // Service-hour adjustments (per tutor, per month). Tutor "punishments" are PUNISHMENT-type
  // adjustments (they deduct hours); tutee discipline lives in the card system instead.
  // --------------------------------------------------------------------------
  adjustments: viewerProcedure
    .input(z.object({ month: monthInput.optional() }).optional())
    .query(async ({ ctx, input }) => {
      const isViewer = ctx.portalAccess.maskManagementData;
      const rows = await ctx.db.serviceHourAdjustment.findMany({
        where: input?.month ? { month: input.month } : {},
        orderBy: { createdAt: "desc" },
        include: { tutor: { select: { englishName: true } } },
      });
      const { inspectInterviewAdjustmentSources } =
        await import("~/server/interview-adjustment-source");
      const sources = await inspectInterviewAdjustmentSources(ctx.db, rows);
      // A shared source classifier owns deletion support. Observer summaries
      // receive only a coarse label, never source IDs, evidence or editor links.
      return rows.map((row) => {
        const source = sources.get(row.id);
        if (!source) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });
        const correctionId = source.correctionApplicationId;
        const linkableCorrection =
          typeof correctionId === "string" &&
          correctionId.trim().length > 0 &&
          correctionId.length <= 200 &&
          [...correctionId].every(
            (character) =>
              character.charCodeAt(0) >= 32 && character.charCodeAt(0) !== 127,
          );
        return {
          ...row,
          reason: isViewer ? null : row.reason,
          source: {
            kind: isViewer
              ? source.kind === "INDEPENDENT"
                ? ("INDEPENDENT" as const)
                : ("INTERVIEW" as const)
              : source.kind,
            canDelete: !isViewer && source.canDelete,
            correctionHref:
              !isViewer && linkableCorrection
                ? `/admin/applications#interview-completion-${encodeURIComponent(correctionId)}`
                : null,
          },
        };
      });
    }),

  createAdjustment: adminProcedure
    .input(
      z.object({
        tutorId: cuid,
        month: monthInput,
        type: z.enum(ADJUSTMENT_TYPE),
        amount: z.number().finite().positive().max(200),
        reason: z.string().trim().max(1000).optional(),
      }),
    )
    .mutation(({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        await lockEntity(tx, "program:period");
        await lockUsernameNamespace(tx);
        await activeManagementActor(tx, ctx.session.user.id);
        await assertFeatureEnabled(tx, "SERVICE_HOURS");
        const tutor = await tx.tutor.findUnique({
          where: { id: input.tutorId },
          select: { id: true },
        });
        if (!tutor) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Tutor not found.",
          });
        }
        // Stamp the active program period so the adjustment counts toward the right semester.
        const period = await getActivePeriod(tx);
        const trimmedReason =
          input.reason && input.reason.length > 0 ? input.reason : undefined;
        const adjustment = await tx.serviceHourAdjustment.create({
          data: {
            ...input,
            reason: trimmedReason,
            schoolYear: period.schoolYear,
            quarter: period.quarter,
          },
        });
        await recordAudit(
          {
            userId: ctx.session.user.id,
            userName: ctx.session.user.name,
            role: ctx.session.role,
            operation: "admin.createAdjustment",
            action: `Created ${input.type.toLowerCase()} service-hour adjustment (${input.amount}h)`,
            entity: "ServiceHourAdjustment",
            entityId: adjustment.id,
            after: adjustment,
            reason: trimmedReason,
          },
          tx,
        );
        return adjustment;
      }),
    ),

  deleteAdjustment: adminProcedure
    .input(z.object({ id: cuid, reason: optionalReason }))
    .mutation(({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        await lockEntity(tx, "program:period");
        const row = await lockAdjustmentDeletion(tx, input.id, async () => {
          // Freeze the applying reviewer after the namespace wait, before any
          // private source read. Approval replay uses that reviewer's context.
          const actor = await activeManagementActor(tx, ctx.session.user.id);
          if (actor.recoveryVoidedAt || actor.role !== ctx.session.role)
            throw new TRPCError({
              code: "FORBIDDEN",
              message:
                "Your current management authority changed. Reload before deleting an adjustment.",
            });
          await assertFeatureEnabled(tx, "SERVICE_HOURS");
        });
        const deleted = await tx.serviceHourAdjustment.delete({
          where: { id: row.id },
        });
        await recordAudit(
          {
            userId: ctx.session.user.id,
            userName: ctx.session.user.name,
            role: ctx.session.role,
            operation: "admin.deleteAdjustment",
            action: `Deleted service-hour adjustment (${deleted.amount}h)`,
            entity: "ServiceHourAdjustment",
            entityId: deleted.id,
            before: deleted,
            after: null,
            reason: input.reason,
          },
          tx,
        );
        return deleted;
      }),
    ),

  // --------------------------------------------------------------------------
  // Tutor applications + interview assignment
  // --------------------------------------------------------------------------
  setApplicationInvalidity: adminProcedure
    .input(requestInvalidityInput)
    .mutation(({ ctx, input }) =>
      setApplicationInvalidity(ctx.db, input, ctx.session.user),
    ),

  setSignupInvalidity: adminProcedure
    .input(requestInvalidityInput)
    .mutation(({ ctx, input }) =>
      setSignupInvalidity(ctx.db, input, ctx.session.user),
    ),

  /** Application-specific credentials are loaded only by an authorized open action. */
  applicationAccountSetup: adminProcedure
    .input(z.object({ applicationId: cuid }))
    .query(({ ctx, input }) =>
      applicationAccountSetup(ctx.db, input.applicationId),
    ),

  /** Read submitted evidence and the effective promotion identity without changing either. */
  applicationIdentity: adminProcedure
    .input(z.object({ applicationId: cuid }))
    .query(({ ctx, input }) =>
      applicationIdentitySnapshot(ctx.db, input.applicationId),
    ),

  // Coordinator proposals are intercepted before the Admin/Head application gate.
  // The domain helper rechecks live authority under promotion and review replay locks.
  correctApplicationIdentity: adminOnlyProcedure
    .input(applicationIdentityCorrectionInput)
    .mutation(({ ctx, input }) =>
      correctApplicationIdentity(ctx.db, input, { id: ctx.session.user.id }),
    ),

  tutorApplications: viewerProcedure.query(async ({ ctx }) => {
    const isViewer = ctx.portalAccess.maskManagementData;
    const apps = await ctx.db.tutorApplication.findMany({
      orderBy: [{ status: "asc" }, { createdAt: "desc" }],
      include: {
        subjectIntents: {
          include: {
            subject: {
              select: { name: true, level: { select: { name: true } } },
            },
          },
        },
        interviewers: {
          include: { tutor: { select: { id: true, englishName: true } } },
        },
        votes: {
          select: {
            accept: true,
            comment: true,
            tutor: { select: { englishName: true } },
          },
        },
        decidedByTutor: { select: { englishName: true } },
      },
    });
    if (!isViewer) {
      const identitySummaries = await applicationIdentitySummaries(
        ctx.db,
        apps.filter(
          (app) =>
            app.type === "INITIAL" &&
            ["PENDING", "INTERVIEW"].includes(app.status),
        ),
      );
      const appIds = apps.map((app) => app.id);
      const protectedCodes = appIds.length
        ? await ctx.db.registrationCode.findMany({
            where: {
              applicationId: { in: appIds },
              OR: [{ tutorId: { not: null } }, { usedAt: { not: null } }],
            },
            select: {
              applicationId: true,
              kind: true,
              tutorId: true,
              usedAt: true,
            },
          })
        : [];
      const legacyTutors = new Map<string, Set<string>>();
      const nonDeletableCodeApps = new Set<string>();
      for (const code of protectedCodes) {
        if (!code.applicationId) continue;
        if (code.tutorId != null || code.usedAt != null) {
          nonDeletableCodeApps.add(code.applicationId);
        }
        if (code.kind === "TUTOR" && code.tutorId) {
          const targets =
            legacyTutors.get(code.applicationId) ?? new Set<string>();
          targets.add(code.tutorId);
          legacyTutors.set(code.applicationId, targets);
        }
      }
      return apps.map((app) => {
        const targets =
          app.type === "INITIAL" &&
          app.status === "ACCEPTED" &&
          !app.promotedTutorId
            ? legacyTutors.get(app.id)
            : undefined;
        // Reissued codes may share one tutor; conflicting bindings must not guess.
        const legacyTutorId =
          targets?.size === 1 ? ([...targets][0] ?? null) : null;
        const invalidity = requestInvalidity(app);
        const canDelete =
          !invalidity.isInvalid &&
          app.type === "INITIAL" &&
          app.status !== "RECALLED" &&
          app.status !== "INTERVIEW" &&
          app.promotedTutorId == null &&
          app.interviewCompletedAt == null &&
          app.decidedByTutorId == null &&
          !nonDeletableCodeApps.has(app.id);
        return {
          ...app,
          ...invalidity,
          canDelete,
          setupTutorId: app.promotedTutorId ?? legacyTutorId,
          identityNeedsReview:
            identitySummaries.get(app.id)?.needsReview ?? false,
        };
      });
    }
    // Withhold panelist deliberation free-text (vote comments) from VIEWER.
    return apps.map((a) => ({
      ...a,
      ...requestInvalidity(a, false),
      canDelete: false,
      setupTutorId: null,
      identityNeedsReview: false,
      votes: a.votes.map((v) => ({ ...v, comment: null })),
    }));
  }),

  /** Assign three to eight panelists; open qualification reviews support audited repair. */
  assignInterviewers: adminProcedure
    .input(
      z.object({
        applicationId: cuid,
        tutorIds: z
          .array(cuid)
          .min(3, "Pick at least three interviewers")
          .max(8),
        headTutorId: cuid,
        expectedUpdatedAt,
        repairReason: z.string().trim().min(1).max(1000).optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      await assertFeatureEnabled(ctx.db, "INTERVIEWS");
      const tutorIds = [...new Set(input.tutorIds)];
      if (!tutorIds.includes(input.headTutorId)) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "The head must be one of the assigned interviewers.",
        });
      }
      const app = await ctx.db.tutorApplication.findUnique({
        where: { id: input.applicationId },
        select: { name: true, status: true },
      });
      if (!app)
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Application not found.",
        });
      if (
        app.status === "ACCEPTED" &&
        !["HEAD", "ADMIN"].includes(ctx.session.role)
      )
        throw new TRPCError({
          code: "FORBIDDEN",
          message:
            "Only Admin or Head can replace the panel of an accepted applicant and revoke its tutor grant.",
        });
      const found = await ctx.db.tutor.count({
        where: { id: { in: tutorIds }, status: "ACTIVE" },
      });
      if (found !== tutorIds.length) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Unknown tutor selected.",
        });
      }

      await inTransaction(ctx.db, async (tx) => {
        await lockEntity(tx, "program:period");
        await lockUsernameNamespace(tx);
        const prelockedProfileIds =
          await resolveApplicationReconcileProfileLockIds(
            tx,
            input.applicationId,
          );
        await lockAccountProfilesWithActors(tx, prelockedProfileIds, [
          ctx.session.user.id,
        ]);
        const actor = await activeManagementActor(
          tx,
          ctx.session.user.id,
          false,
          { prelocked: true },
        );
        await lockCatalogue(tx);
        await lockSessionPlanning(tx);
        await lockApplicationReview(tx, input.applicationId);
        const lockedApplication = await tx.tutorApplication.findUniqueOrThrow({
          where: { id: input.applicationId },
          include: { interviewers: true, votes: true },
        });
        assertRequestProcessable(lockedApplication);
        const qualificationPanel = lockedApplication.type !== "INITIAL";
        const repairingPanel =
          qualificationPanel && lockedApplication.status === "INTERVIEW";
        if (qualificationPanel) {
          if (
            ctx.session.tutorId === lockedApplication.requestedTutorId ||
            actor.tutorId === lockedApplication.requestedTutorId
          )
            throw new TRPCError({
              code: "FORBIDDEN",
              message: "Another Admin or Head must choose your review panel.",
            });
          if (
            !["PENDING", "INTERVIEW"].includes(lockedApplication.status) ||
            lockedApplication.decidedAt ||
            lockedApplication.decidedByTutorId ||
            lockedApplication.qualificationDecidedById ||
            lockedApplication.qualificationSnapshot !== null ||
            lockedApplication.decisionComment !== null
          )
            throw new TRPCError({
              code: "CONFLICT",
              message:
                "Keep the existing qualification review and panel history.",
            });
          if (repairingPanel && !input.repairReason)
            throw new TRPCError({
              code: "BAD_REQUEST",
              message:
                "Explain why this open qualification panel needs repair.",
            });
          if (
            !lockedApplication.requestedTutorId ||
            !lockedApplication.requestedSubjectId
          )
            throw new TRPCError({
              code: "BAD_REQUEST",
              message:
                "This qualification request has no recorded applicant or subject.",
            });
          if (
            lockedApplication.requestedTutorId &&
            tutorIds.includes(lockedApplication.requestedTutorId)
          )
            throw new TRPCError({
              code: "BAD_REQUEST",
              message:
                "An applicant cannot review their own qualification request.",
            });
          const chair = await tx.user.findUnique({
            where: { tutorId: input.headTutorId },
            select: { role: true, tutorAccessRevoked: true },
          });
          if (
            !chair ||
            chair.tutorAccessRevoked ||
            !["ADMIN", "HEAD"].includes(chair.role)
          )
            throw new TRPCError({
              code: "BAD_REQUEST",
              message:
                "Choose an Admin or Head tutor as chair for additional qualifications.",
            });
        }
        if (
          lockedApplication.status === "ACCEPTED" &&
          !["HEAD", "ADMIN"].includes(actor.role)
        )
          throw new TRPCError({
            code: "CONFLICT",
            message:
              "Applicant membership changed. Admin or Head must review replacement of this panel.",
          });
        await validatePanel(
          tx,
          input.applicationId,
          tutorIds,
          input.headTutorId,
        );
        const oldPanel = lockedApplication.interviewers;
        const previousService = repairingPanel
          ? await interviewServiceContext(
              tx,
              input.applicationId,
              lockedApplication,
            )
          : null;
        const retainedCredits = previousService?.credits ?? [];
        if (repairingPanel && lockedApplication.interviewCompletedAt)
          await assertRecordedInterviewService(
            tx,
            input.applicationId,
            lockedApplication,
            {
              completedAt: lockedApplication.interviewCompletedAt,
              durationMin: lockedApplication.interviewDurationMin ?? 0,
              attendedTutorIds: oldPanel
                .filter((row) => row.attended)
                .map((row) => row.tutorId),
            },
          );
        else if (repairingPanel && retainedCredits.length)
          throw new TRPCError({
            code: "CONFLICT",
            message:
              "Interview credits have no recorded completion. Review the service evidence before repairing this panel.",
          });
        const retainedAttendees = new Set(
          retainedCredits.map((row) => row.tutorId),
        );
        // Concurrency guard on the application — rolls back the panel edit on a stale write.
        const upd = await tx.tutorApplication.updateMany({
          where: {
            id: input.applicationId,
            updatedAt: input.expectedUpdatedAt,
          },
          data: {
            status: "INTERVIEW",
            // Panel repair changes the voting body, never who earned service.
            // Completed service and exact source credits remain historical evidence.
            ...(!repairingPanel && {
              interviewCompletedAt: null,
              interviewDurationMin: null,
              decidedAt: null,
              decidedByTutorId: null,
              decisionComment: null,
            }),
          },
        });
        if (upd.count === 0) staleConflict();
        await reconcileApplicationPrelocked(
          tx,
          input.applicationId,
          prelockedProfileIds,
        );
        if (!repairingPanel)
          await clearInterviewHours(
            tx,
            input.applicationId,
            oldPanel.map((row) => row.tutorId),
          );
        // Replacing a panel starts a fresh review; votes from its previous panel cannot decide it.
        await tx.interviewVote.deleteMany({
          where: { applicationId: input.applicationId },
        });
        await tx.interviewAssignment.deleteMany({
          where: { applicationId: input.applicationId },
        });
        await tx.interviewAssignment.createMany({
          data: tutorIds.map((tutorId) => ({
            applicationId: input.applicationId,
            tutorId,
            isHead: tutorId === input.headTutorId,
            attended:
              repairingPanel && !!lockedApplication.interviewCompletedAt
                ? retainedAttendees.has(tutorId)
                : false,
          })),
        });
        if (repairingPanel)
          // Explicit feature evidence retains superseded deliberations/attendance;
          // the generic scalar audit intentionally omits these private fields.
          await recordDomainAudit(tx, {
            operation: "admin.assignInterviewers",
            entity: "TutorApplication",
            entityId: input.applicationId,
            action: "Repaired open qualification interview panel",
            reason: input.repairReason,
            before: lockedApplication,
            after: { status: "INTERVIEW" },
            effects: {
              panelRepairVersion: 1,
              expectedUpdatedAt: input.expectedUpdatedAt.toISOString(),
              previousPanel: oldPanel.map((row) => ({
                tutorId: row.tutorId,
                isHead: row.isHead,
                attended: row.attended,
                assignedAt: row.createdAt.toISOString(),
              })),
              replacementPanel: tutorIds.map((tutorId) => ({
                tutorId,
                isHead: tutorId === input.headTutorId,
                attended:
                  !!lockedApplication.interviewCompletedAt &&
                  retainedAttendees.has(tutorId),
              })),
              supersededVotes: lockedApplication.votes.map((vote) => ({
                tutorId: vote.tutorId,
                accept: vote.accept,
                comment: vote.comment,
                createdAt: vote.createdAt.toISOString(),
              })),
              retainedService: {
                sourceRevision: previousService?.sourceRevision ?? 0,
                eligibleTutorIds:
                  previousService?.eligibleTutorIds ??
                  oldPanel.map((row) => row.tutorId),
                completedAt:
                  lockedApplication.interviewCompletedAt?.toISOString() ?? null,
                durationMin: lockedApplication.interviewDurationMin,
                schoolYear: lockedApplication.interviewSchoolYear,
                quarter: lockedApplication.interviewQuarter,
                scheduledAt:
                  lockedApplication.interviewAt?.toISOString() ?? null,
                credits: retainedCredits.map((row) => ({
                  id: row.id,
                  tutorId: row.tutorId,
                  type: row.type,
                  amount: row.amount,
                  month: row.month,
                  schoolYear: row.schoolYear,
                  quarter: row.quarter,
                  reason: row.reason,
                })),
              },
            },
          });
      });
      // Notify the assigned panelists.
      await notifyTutors(tutorIds, {
        ...notificationInAppEvent("interview_panel_assigned", undefined, {
          en: `You were assigned to the interview panel for ${app.name}.`,
          zh: `你已被分配至 ${app.name} 的面试小组。`,
        }),
        title: "You're on an interview panel",
        body: `Applicant: ${app.name}`,
        link: "/schedule#tutor-interviews",
      });
      return { ok: true };
    }),

  setApplicationStatus: adminProcedure
    .input(
      z.object({
        id: cuid,
        status: z.enum(TUTOR_APP_STATUS),
        expectedUpdatedAt,
        reason: optionalReason,
      }),
    )
    .mutation(async ({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        await lockEntity(tx, "program:period");
        await lockUsernameNamespace(tx);
        const prelockedProfileIds =
          await resolveApplicationReconcileProfileLockIds(tx, input.id);
        await lockAccountProfilesWithActors(tx, prelockedProfileIds, [
          ctx.session.user.id,
        ]);
        await activeManagementActor(tx, ctx.session.user.id, false, {
          prelocked: true,
        });
        await lockCatalogue(tx);
        await lockSessionPlanning(tx);
        await lockApplicationReview(tx, input.id);
        const prev = await tx.tutorApplication.findUnique({
          where: { id: input.id },
          select: {
            type: true,
            status: true,
            invalidatedAt: true,
            decidedAt: true,
            interviewers: { select: { tutorId: true } },
          },
        });
        if (!prev)
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Application not found.",
          });
        if (prev.type !== "INITIAL")
          throw new TRPCError({
            code: "BAD_REQUEST",
            message:
              "Qualification applications must be reviewed through the qualification workflow.",
          });

        assertRequestProcessable(prev);
        // Recalled qualification requests cannot enter the legacy status/undo workflow.
        if (prev.status === "RECALLED")
          throw new TRPCError({
            code: "CONFLICT",
            message: "This qualification request was recalled.",
          });
        const interviewsEnabled = (await getFeatures(tx)).INTERVIEWS;
        const hasInterviewHistory =
          prev.status === "INTERVIEW" ||
          prev.decidedAt != null ||
          prev.interviewers.length > 0;
        /**
         * Once a panel owns an application, only the assigned chair may record its outcome through
         * tutor.decideInterview. Blocking every alternate status transition also preserves the
         * chair identity, votes and decision note after completion. Before panel assignment,
         * management may still reject an applicant during ordinary screening. When the interview
         * module is disabled, direct acceptance remains available for panel-free applications.
         */
        if (
          input.status !== prev.status &&
          (hasInterviewHistory ||
            input.status === "INTERVIEW" ||
            (interviewsEnabled && input.status === "ACCEPTED"))
        )
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message:
              "Interview panels and outcomes must use the assigned interview workflow.",
          });
        const recoveryActionId =
          input.status === "ACCEPTED" && prev.status !== "ACCEPTED"
            ? await beginAdmissionRecoveryCapture(tx, input.id)
            : null;
        const updated = await tx.tutorApplication.updateMany({
          where: { id: input.id, updatedAt: input.expectedUpdatedAt },
          data: { status: input.status },
        });
        if (updated.count === 0) staleConflict();
        // On the transition to ACCEPTED, add the applicant to the tutors list.
        await reconcileApplicationPrelocked(tx, input.id, prelockedProfileIds, {
          id: ctx.session.user.id,
          name: ctx.session.user.name ?? null,
        });
        await finishAdmissionRecoveryCapture(tx, recoveryActionId);
        const after = await tx.tutorApplication.findUniqueOrThrow({
          where: { id: input.id },
          select: { updatedAt: true },
        });
        if (prev && prev.status !== input.status) {
          await recordAudit(
            {
              userId: ctx.session.user.id,
              userName: ctx.session.user.name,
              action: `Set application status to ${input.status.toLowerCase()}`,
              entity: "TutorApplication",
              entityId: input.id,
              reason: input.reason,
              undo: {
                kind: "application.status",
                payload: {
                  id: input.id,
                  status: prev.status,
                  expectedUpdatedAt: after.updatedAt.toISOString(),
                },
              },
            },
            tx,
          );
        }
        return { ok: true };
      }),
    ),

  deleteApplication: adminProcedure
    .input(z.object({ id: cuid, reason: optionalReason }))
    .mutation(({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        await lockUsernameNamespace(tx);
        await activeManagementActor(tx, ctx.session.user.id);
        await lockApplicationReview(tx, input.id);
        await assertMutableProgramRecords(tx, [
          { entity: "TutorApplication", recordId: input.id },
        ]);
        const row = await tx.tutorApplication.findUniqueOrThrow({
          where: { id: input.id },
        });
        assertRequestProcessable(row);
        // Protect in-flight/completed interviews, recalled records, qualification requests,
        // promoted tutor provenance, and redeemed registration codes. Only unpromoted
        // initial applications without a completed interview or redeemed code may be deleted.
        if (row.status === "RECALLED" || row.status === "INTERVIEW")
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message:
              row.status === "RECALLED"
                ? "Recalled applications must be retained for history."
                : "Applications with an active interview cannot be deleted.",
          });
        if (row.type !== "INITIAL")
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: "Qualification applications must be retained for history.",
          });
        if (
          row.promotedTutorId != null ||
          (await tx.registrationCode.count({
            where: { applicationId: input.id, tutorId: { not: null } },
          })) > 0
        )
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message:
              "Applications that promoted a tutor must be retained for history.",
          });
        if (row.interviewCompletedAt != null || row.decidedByTutorId != null)
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message:
              "Applications with a completed interview must be retained for history.",
          });
        const usedCodes = await tx.registrationCode.count({
          where: { applicationId: input.id, usedAt: { not: null } },
        });
        if (usedCodes > 0)
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message:
              "Applications with redeemed registration codes cannot be deleted.",
          });
        await tx.registrationCode.updateMany({
          where: { applicationId: input.id, usedAt: null },
          data: {
            expiresAt: new Date(0),
            emailVerifiedAt: null,
            emailCodeHash: null,
            emailCodeExpiresAt: null,
          },
        });
        const deleted = await tx.tutorApplication.delete({
          where: { id: input.id },
        });
        await recordAudit(
          {
            userId: ctx.session.user.id,
            userName: ctx.session.user.name,
            role: ctx.session.role,
            operation: "admin.deleteApplication",
            action: `Deleted tutor application for ${deleted.name}`,
            entity: "TutorApplication",
            entityId: deleted.id,
            before: row,
            after: null,
            reason: input.reason,
          },
          tx,
        );
        return deleted;
      }),
    ),

  // --------------------------------------------------------------------------
  // Tutor lifecycle requests (opt-out / reentry) — admin review
  // --------------------------------------------------------------------------
  /** All open (PENDING) tutor lifecycle requests, with eligibility and affected-tutee counts. */
  tutorRequests: viewerProcedure.query(async ({ ctx }) => {
    const isViewer = ctx.portalAccess.maskManagementData;
    const now = new Date();
    const active = await getActivePeriodOrNull(ctx.db);
    const requests = await ctx.db.tutorStatusRequest.findMany({
      where: { state: "PENDING" },
      orderBy: { createdAt: "asc" }, // earliest-first queue
      select: {
        id: true,
        kind: true,
        reason: true,
        eligibleAt: true,
        createdAt: true,
        tutor: {
          select: { id: true, englishName: true, status: true, email: true },
        },
      },
    });

    // Affected tutees for each opting-out tutor = tutees they serve in the active term.
    const optOutTutorIds = requests
      .filter((r) => r.kind === "OPT_OUT")
      .map((r) => r.tutor.id);
    const tuteeCounts = new Map<string, number>();
    if (optOutTutorIds.length > 0 && active) {
      const pairings = await ctx.db.pairing.findMany({
        where: { tutorId: { in: optOutTutorIds }, termId: active.termId },
        select: { tutorId: true, tutees: { select: { tuteeId: true } } },
      });
      for (const p of pairings) {
        const set = tuteeCounts.get(p.tutorId) ?? 0;
        tuteeCounts.set(p.tutorId, set + p.tutees.length);
      }
    }

    return requests.map((r) => ({
      id: r.id,
      kind: r.kind,
      // Withhold the member-entered request reason from VIEWER.
      reason: isViewer ? null : r.reason,
      createdAt: r.createdAt,
      eligibleAt: r.eligibleAt,
      // Opt-out can only be approved once the cooldown has elapsed.
      approvable:
        r.kind === "REENTRY" || (r.eligibleAt != null && r.eligibleAt <= now),
      tutor: r.tutor,
      affectedTutees: tuteeCounts.get(r.tutor.id) ?? 0,
    }));
  }),

  /**
   * Approve or deny a tutor lifecycle request. Approving an OPT_OUT (only after its cooldown)
   * flips the tutor to OPTED_OUT; approving a REENTRY flips them back to ACTIVE. Denying just
   * closes the request. Opting-out leaves the tutor's tutees in place — use `requeueTutorTutees`
   * to send them back to the signup queue.
   */
  decideTutorRequest: adminProcedure
    .input(z.object({ requestId: cuid, approve: z.boolean() }))
    .mutation(({ ctx, input }) =>
      decideMembership(
        ctx.db,
        "tutor",
        input.requestId,
        input.approve,
        ctx.session.user,
      ),
    ),

  /**
   * Re-queue an (opted-out) tutor's tutees back onto the signup queue: set them PENDING and
   * detach them from this tutor's active-term pairings, so a coordinator can reassign them on
   * /admin/requests. Leaves session/attendance history intact.
   */
  requeueTutorTutees: adminProcedure
    .input(z.object({ tutorId: cuid, reason: optionalReason }))
    .mutation(({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        // Canonical order: program:period -> username-namespace -> actor FOR SHARE
        // -> planned-room-schedule -> session-planning -> tutor:<id> -> sorted tutee:*.
        await lockEntity(tx, "program:period");
        await lockUsernameNamespace(tx);
        await activeManagementActor(tx, ctx.session.user.id);
        await lockSessionPlanning(tx);
        await lockEntity(tx, `tutor:${input.tutorId}`);
        const tutor = await tx.tutor.findUnique({
          where: { id: input.tutorId },
          select: { id: true, status: true, englishName: true },
        });
        if (!tutor) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Tutor not found.",
          });
        }
        if (tutor.status === "ACTIVE") {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message:
              "Only an inactive or opted-out tutor's tutees can be re-queued.",
          });
        }
        const requeued = await requeueTutorActiveTermTutees(tx, input.tutorId, {
          prelockedTutor: true,
        });
        if (requeued > 0) {
          await recordAudit(
            {
              userId: ctx.session.user.id,
              userName: ctx.session.user.name,
              role: ctx.session.role,
              operation: "admin.requeueTutorTutees",
              action: `Re-queued ${requeued} tutee(s) from ${tutor.englishName}`,
              entity: "Tutor",
              entityId: input.tutorId,
              reason: input.reason,
              effects: { requeued },
            },
            tx,
          );
        }
        return { ok: true, requeued };
      }),
    ),

  // --------------------------------------------------------------------------
  // Tutee opt-outs & removals — the combined "/admin/tutee-requests" surface
  // --------------------------------------------------------------------------
  /**
   * Two lists for the combined page: `pendingOptOuts` (relayed opt-outs still in their recall
   * window — an admin can cancel them, or they auto-approve) and `finalized` (tutees currently
   * removed: opted-out or discipline-removed, each reinstatable). Finalizes any due opt-outs first
   * so the page reflects auto-approvals lazily (no scheduler).
   */
  tuteeRemovalRequests: viewerProcedure.query(async ({ ctx }) => {
    const isViewer = ctx.portalAccess.maskManagementData;
    await finalizeDueOptOuts(ctx.db);
    const [pending, finalized] = await Promise.all([
      ctx.db.tuteeRemovalRequest.findMany({
        where: { kind: "VOLUNTARY", state: "PENDING" },
        orderBy: { createdAt: "asc" },
        select: {
          id: true,
          reason: true,
          createdAt: true,
          eligibleAt: true,
          pairingId: true,
          requestedByTutorId: true,
          tutee: { select: { id: true, englishName: true } },
        },
      }),
      ctx.db.tuteeRemovalRequest.findMany({
        where: { state: "APPROVED", tutee: { is: { status: "INACTIVE" } } },
        orderBy: { resolvedAt: "desc" },
        select: {
          id: true,
          kind: true,
          reason: true,
          resolvedAt: true,
          removedPeriodKey: true,
          requestedByTutorId: true,
          tutee: { select: { id: true, englishName: true } },
        },
      }),
    ]);

    // Resolve tutor names + pairing subjects in batch (requests store scalar ids).
    const tutorIds = [
      ...new Set(
        [...pending, ...finalized]
          .map((r) => r.requestedByTutorId)
          .filter(Boolean) as string[],
      ),
    ];
    const pairingIds = [
      ...new Set(pending.map((r) => r.pairingId).filter(Boolean) as string[]),
    ];
    const [tutors, pairings] = await Promise.all([
      tutorIds.length
        ? ctx.db.tutor.findMany({
            where: { id: { in: tutorIds } },
            select: { id: true, englishName: true },
          })
        : Promise.resolve([]),
      pairingIds.length
        ? ctx.db.pairing.findMany({
            where: { id: { in: pairingIds } },
            select: { id: true, subject: true },
          })
        : Promise.resolve([]),
    ]);
    const tutorName = new Map(tutors.map((t) => [t.id, t.englishName]));
    const subject = new Map(pairings.map((p) => [p.id, p.subject]));

    return {
      pendingOptOuts: pending.map((r) => ({
        id: r.id,
        // Withhold the removal reason free-text from VIEWER.
        reason: isViewer ? null : r.reason,
        createdAt: r.createdAt,
        eligibleAt: r.eligibleAt,
        tutee: r.tutee,
        tutorName: r.requestedByTutorId
          ? (tutorName.get(r.requestedByTutorId) ?? null)
          : null,
        subject: r.pairingId ? (subject.get(r.pairingId) ?? null) : null,
      })),
      finalized: finalized.map((r) => ({
        id: r.id,
        kind: r.kind,
        reason: isViewer ? null : r.reason,
        resolvedAt: r.resolvedAt,
        period: r.removedPeriodKey,
        tutee: r.tutee,
        tutorName: r.requestedByTutorId
          ? (tutorName.get(r.requestedByTutorId) ?? null)
          : null,
      })),
    };
  }),

  /**
   * Cancel an in-flight opt-out during its recall window (admin override; the tutor can also
   * recall). Closes the request as DENIED — the tutee stays active. Notifies the relaying tutor.
   */
  cancelTuteeOptOut: adminProcedure
    .input(z.object({ requestId: cuid, reason: optionalReason }))
    .mutation(async ({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        // Canonical order: program:period -> username-namespace -> actor FOR SHARE -> tutee:<id>.
        // Recheck actor authority before reading domain rows to prevent revoked-actor writes and existence oracles.
        await lockEntity(tx, "program:period");
        await lockUsernameNamespace(tx);
        await activeManagementActor(tx, ctx.session.user.id);
        const initial = await tx.tuteeRemovalRequest.findUniqueOrThrow({
          where: { id: input.requestId },
          select: { id: true, tuteeId: true },
        });
        await lockEntity(tx, `tutee:${initial.tuteeId}`);
        const req = await tx.tuteeRemovalRequest.findUniqueOrThrow({
          where: { id: input.requestId },
          select: {
            id: true,
            state: true,
            kind: true,
            requestedByTutorId: true,
            tutee: { select: { englishName: true } },
          },
        });
        if (req.state !== "PENDING" || req.kind !== "VOLUNTARY") {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "There is no active withdrawal request to cancel.",
          });
        }
        const cancelled = await tx.tuteeRemovalRequest.updateMany({
          where: { id: req.id, kind: "VOLUNTARY", state: "PENDING" },
          data: {
            state: "DENIED",
            resolvedAt: new Date(),
            resolvedById: ctx.session.user.id,
            resolvedByName: ctx.session.user.name,
          },
        });
        if (cancelled.count !== 1) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "There is no active withdrawal request to cancel.",
          });
        }
        if (req.requestedByTutorId) {
          const tutor = await tx.tutor.findUnique({
            where: { id: req.requestedByTutorId },
            select: { user: { select: { id: true } } },
          });
          if (tutor?.user?.id) {
            await notifyUsers(
              [tutor.user.id],
              {
                ...notificationInAppEvent("tutee_optout_cancelled", undefined, {
                  en: `Management cancelled the withdrawal request for tutee ${req.tutee.englishName}.`,
                  zh: `管理人员已取消学习伙伴 ${req.tutee.englishName} 的退出申请。`,
                }),
                title: "Tutee withdrawal cancelled",
                body: `An admin cancelled the withdrawal for ${req.tutee.englishName}.`,
                link: "/dashboard",
              },
              tx,
            );
          }
        }
        await recordAudit(
          {
            userId: ctx.session.user.id,
            userName: ctx.session.user.name,
            action: `Cancelled opt-out for ${req.tutee.englishName}`,
            entity: "TuteeRemovalRequest",
            entityId: req.id,
            reason: input.reason,
          },
          tx,
        );
        return { ok: true };
      }),
    ),

  /**
   * Reinstate a removed tutee (opted-out or discipline-removed): set them ACTIVE again and mark
   * the removal REINSTATED, which lifts any same-quarter re-signup flag. Pairings are NOT
   * restored automatically — reassign on /admin/requests.
   */
  reinstateTutee: adminProcedure
    .input(z.object({ requestId: cuid, reason: optionalReason }))
    .mutation(async ({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        // Canonical order: program:period -> username-namespace -> actor FOR SHARE
        // -> signup review lock (student-survey:<email> / legacy tutee:<id>) -> tutee:<id>.
        await lockEntity(tx, "program:period");
        await lockUsernameNamespace(tx);
        await activeManagementActor(tx, ctx.session.user.id);
        const initial = await tx.tuteeRemovalRequest.findUniqueOrThrow({
          where: { id: input.requestId },
          select: { id: true, tuteeId: true },
        });
        const survey = await tx.studentSurvey.findUnique({
          where: { tuteeId: initial.tuteeId },
          select: { id: true, email: true },
        });
        if (survey) await lockStudentRequestReview(tx, survey);
        else await lockLegacySignupReview(tx, initial.tuteeId);
        await lockEntity(tx, `tutee:${initial.tuteeId}`);
        const req = await tx.tuteeRemovalRequest.findUniqueOrThrow({
          where: { id: input.requestId },
          select: {
            id: true,
            state: true,
            tuteeId: true,
            tutee: { select: { englishName: true, status: true } },
          },
        });
        if (req.state !== "APPROVED") {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "This removal isn't in effect.",
          });
        }
        if (req.tutee.status !== "INACTIVE") {
          throw new TRPCError({
            code: "CONFLICT",
            message: "This tutee is not inactive and cannot be reinstated.",
          });
        }
        await assertStudentRequestAssignable(tx, req.tuteeId);
        await preserveHistoricalAcademics(tx, "TUTEE", req.tuteeId);
        const transitioned = await tx.tuteeRemovalRequest.updateMany({
          where: { id: req.id, state: "APPROVED" },
          data: {
            state: "REINSTATED",
            resolvedAt: new Date(),
            resolvedById: ctx.session.user.id,
            resolvedByName: ctx.session.user.name,
          },
        });
        if (transitioned.count !== 1) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "This removal isn't in effect.",
          });
        }
        const reactivated = await tx.tutee.updateMany({
          where: { id: req.tuteeId, status: "INACTIVE" },
          data: { status: "PENDING" },
        });
        if (reactivated.count !== 1) {
          throw new TRPCError({
            code: "CONFLICT",
            message: "This tutee is not inactive and cannot be reinstated.",
          });
        }
        await recordAudit(
          {
            userId: ctx.session.user.id,
            userName: ctx.session.user.name,
            action: `Reinstated ${req.tutee.englishName}`,
            entity: "TuteeRemovalRequest",
            entityId: req.id,
            reason: input.reason,
          },
          tx,
        );
        return { ok: true };
      }),
    ),

  // --------------------------------------------------------------------------
  // Crew patrols — membership + patrol order config, and the attendance-flag review queue
  // --------------------------------------------------------------------------
  /** Set a crew member's lifecycle status: ACTIVE (enable/re-enable), INACTIVE (soft-remove,
   *  revertible), or OPTED_OUT. Use a crew registration code to add a brand-new crew member. */
  setCrewStatus: adminProcedure
    .input(
      z.object({
        userId: cuid,
        status: z.enum(["ACTIVE", "INACTIVE", "OPTED_OUT"]),
        expectedProfileVersion: z.number().int().nonnegative().optional(),
        expectedStatus: z
          .enum(["ACTIVE", "INACTIVE", "OPTED_OUT"])
          .nullable()
          .optional(),
      }),
    )
    .mutation(({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        await lockAccountProfilesWithActors(
          tx,
          [input.userId],
          [ctx.session.user.id],
        );
        const actor = await activeManagementActor(
          tx,
          ctx.session.user.id,
          false,
          { prelocked: true },
        );
        const target = await tx.user.findUnique({
          where: { id: input.userId },
          select: {
            id: true,
            role: true,
            crewStatus: true,
            profileVersion: true,
            mergedIntoId: true,
            recoveryVoidedAt: true,
            suspendedAt: true,
          },
        });
        if (!target) {
          if (
            input.expectedProfileVersion !== undefined ||
            input.expectedStatus !== undefined
          ) {
            staleConflict();
          }
          throw new TRPCError({ code: "NOT_FOUND" });
        }
        assertCanMutateTargetUser({
          actorRole: actor.role,
          targetRole: target.role,
          action: "modify crew status for",
        });
        if (target.mergedIntoId || target.recoveryVoidedAt) {
          throw new TRPCError({
            code: "CONFLICT",
            message: "Retired or voided accounts cannot be modified.",
          });
        }
        if (target.suspendedAt) {
          throw new TRPCError({
            code: "CONFLICT",
            message: "Suspended accounts cannot change crew status.",
          });
        }
        if (target.role === "VIEWER") {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "Viewer cannot be a Crew member.",
          });
        }
        if (
          (input.expectedProfileVersion !== undefined &&
            target.profileVersion !== input.expectedProfileVersion) ||
          (input.expectedStatus !== undefined &&
            target.crewStatus !== input.expectedStatus)
        ) {
          staleConflict();
        }
        if (input.status === "ACTIVE") {
          await assertFeatureEnabled(tx, "CREW");
          await requireSchoolParticipation(tx, input.userId);
        }
        await tx.user.update({
          where: { id: input.userId },
          data: { crewStatus: input.status },
        });
        await recordAudit(
          {
            userId: ctx.session.user.id,
            userName: actor.name ?? actor.username ?? ctx.session.user.name,
            role: actor.role,
            operation: "admin.setCrewStatus",
            action: `Set crew status to ${input.status}`,
            entity: "User",
            entityId: input.userId,
          },
          tx,
        );
        return { ok: true };
      }),
    ),

  /** Hard-delete a crew-only login (role CREW). Soft-remove (INACTIVE) is preferred + revertible;
   *  this is the explicit, irreversible option. Guarded to crew-only accounts so it can never nuke
   *  a tutor/admin login. Shares the hardened deleteAccount password, fingerprint, lock-order, and
   *  retention-blocker contract. */
  deleteCrewMember: adminOnlyProcedure
    .input(deleteAccountInput)
    .mutation(({ ctx, input }) =>
      deleteAccount(ctx.db, ctx.session.user.id, input, {
        crewOnly: true,
        operation: "admin.deleteCrewMember",
      }),
    ),

  /** Rooms in their current patrol order, for the order editor. */
  patrolOrder: viewerProcedure.query(({ ctx }) =>
    ctx.db.room.findMany({
      orderBy: [{ patrolOrder: "asc" }, { name: "asc" }],
      select: { id: true, name: true, patrolOrder: true },
    }),
  ),

  /** Crew members (anyone with a crewStatus) + their patrol tally. Crew hours are separate from
   *  tutoring. Crew-only logins (role CREW) can be hard-deleted; tutor-crew are managed via status. */
  crewRoster: viewerProcedure.query(async ({ ctx }) => {
    const isViewer = ctx.portalAccess.maskManagementData;
    const scope = await getActiveSemesterPatrolScope(ctx.db);
    const [users, agg, retired] = await Promise.all([
      ctx.db.user.findMany({
        where: {
          crewStatus: { not: null },
          mergedIntoId: null,
          recoveryVoidedAt: null,
        },
        orderBy: { name: "asc" },
        // Fall back to username (never email) for the label — emails are PII masked from VIEWER, and
        // the unmasked `name` key must never carry one.
        select: {
          id: true,
          name: true,
          username: true,
          role: true,
          crewStatus: true,
          profileVersion: true,
          tutor: { select: { englishName: true } },
        },
      }),
      scope
        ? ctx.db.patrol.groupBy({
            by: ["crewUserId"],
            where: { termId: { in: scope.termIds } },
            _sum: { hours: true },
            _count: { _all: true },
          })
        : Promise.resolve(
            [] as {
              crewUserId: string;
              _sum: { hours: number | null };
              _count: { _all: number };
            }[],
          ),
      ctx.db.user.findMany({
        where: { mergedIntoId: { not: null } },
        select: { id: true, mergedIntoId: true },
      }),
    ]);
    // Attribute current totals through the explicit merge map; patrol evidence keeps
    // its original author, while each live crew member appears only once.
    const survivorById = new Map(
      retired.map((user) => [user.id, user.mergedIntoId!]),
    );
    const byUser = new Map<string, { hours: number; count: number }>();
    for (const patrol of agg) {
      const id = resolveMergedSurvivorId(patrol.crewUserId, survivorById);
      if (!id) continue;
      const previous = byUser.get(id) ?? { hours: 0, count: 0 };
      byUser.set(id, {
        hours: previous.hours + (patrol._sum.hours ?? 0),
        count: previous.count + patrol._count._all,
      });
    }
    const rank = { ACTIVE: 0, OPTED_OUT: 1, INACTIVE: 2 } as Record<
      string,
      number
    >;
    return (
      users
        .map((u) => ({
          id: u.id,
          name: u.name ?? u.username ?? "—",
          // Keep the legacy name/sort projection; expose its current source for display-only fallbacks.
          canonicalName: u.name,
          username: u.username,
          tutor: u.tutor?.englishName ?? null,
          crewOnly: u.role === "CREW",
          status: u.crewStatus ?? "INACTIVE",
          patrols: byUser.get(u.id)?.count ?? 0,
          hours: byUser.get(u.id)?.hours ?? 0,
          // Keep concurrency metadata off read-only observer responses (paired with management-read-models).
          ...(isViewer ? {} : { profileVersion: u.profileVersion }),
        }))
        // Active first, then by patrol count.
        .sort(
          (a, b) =>
            (rank[a.status] ?? 9) - (rank[b.status] ?? 9) ||
            b.patrols - a.patrols ||
            a.name.localeCompare(b.name),
        )
    );
  }),

  /** Save the crew's room patrol order (roomIds in the order they should be visited). */
  setPatrolOrder: adminProcedure
    .input(
      z.object({
        roomIds: z.array(cuid).min(1).max(500),
        expectedRoomIds: z.array(cuid).max(500).optional(),
      }),
    )
    .mutation(({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        await lockUsernameNamespace(tx);
        await activeManagementActor(tx, ctx.session.user.id);
        await lockProgramRooms(tx);
        if (input.expectedRoomIds !== undefined) {
          const rooms = await tx.room.findMany({
            orderBy: [{ patrolOrder: "asc" }, { name: "asc" }],
            select: { id: true },
          });
          const currentIds = rooms.map((room) => room.id);
          if (
            JSON.stringify(currentIds) !== JSON.stringify(input.expectedRoomIds)
          ) {
            throw new TRPCError({
              code: "CONFLICT",
              message:
                "The room patrol order changed. Reload the current rooms before saving.",
            });
          }
          const uniqueIds = new Set(input.roomIds);
          if (
            uniqueIds.size !== input.roomIds.length ||
            uniqueIds.size !== rooms.length ||
            rooms.some((room) => !uniqueIds.has(room.id))
          ) {
            throw new TRPCError({
              code: "CONFLICT",
              message:
                "Room catalog changed. Reload the current rooms before saving patrol order.",
            });
          }
        }
        for (let i = 0; i < input.roomIds.length; i++) {
          await tx.room.update({
            where: { id: input.roomIds[i]! },
            data: { patrolOrder: i },
          });
        }
        return { ok: true };
      }),
    ),

  /** Headline current-semester crew totals for the dashboard + activity: patrols, crew hours,
   *  open discrepancy flags, active members, and pending application / opt-out request counts. */
  crewSummary: viewerProcedure.query(async ({ ctx }) => {
    const scope = await getActiveSemesterPatrolScope(ctx.db);
    const [patrolAgg, flagCount, crewCount, appCount, reqCount] =
      await Promise.all([
        scope
          ? ctx.db.patrol.aggregate({
              where: { termId: { in: scope.termIds } },
              _sum: { hours: true },
              _count: { _all: true },
            })
          : Promise.resolve({
              _sum: { hours: 0 },
              _count: { _all: 0 },
            }),
        ctx.db.sessionFlag.count({ where: { state: "PENDING" } }),
        ctx.db.user.count({
          where: {
            crewStatus: "ACTIVE",
            mergedIntoId: null,
            recoveryVoidedAt: null,
          },
        }),
        ctx.db.crewApplication.count({ where: { status: "PENDING" } }),
        ctx.db.crewStatusRequest.count({ where: { state: "PENDING" } }),
      ]);
    return {
      patrols: patrolAgg._count._all,
      hours: patrolAgg._sum.hours ?? 0,
      openFlags: flagCount,
      members: crewCount,
      openApplications: appCount,
      openRequests: reqCount,
    };
  }),

  /** Pending crew applications (public "apply to be crew" submissions), earliest-first. */
  crewApplications: viewerProcedure.query(async ({ ctx }) => {
    const isViewer = ctx.portalAccess.maskManagementData;
    const apps = await ctx.db.crewApplication.findMany({
      where: { status: "PENDING" },
      orderBy: { createdAt: "asc" },
      select: {
        id: true,
        name: true,
        email: true,
        gradeLevel: true,
        preferredContact: true,
        message: true,
        createdAt: true,
      },
    });
    // Withhold the applicant's free-text message from VIEWER.
    return isViewer ? apps.map((a) => ({ ...a, message: null })) : apps;
  }),

  /** Accepted crew applications with an outstanding (unused, unexpired) code — so the issued code
   *  stays visible on /admin/crew where it was issued. The code is withheld from the VIEWER.
   *  Revoking the code on /admin/registration-codes reverts the application to PENDING. */
  crewIssuedCodes: viewerProcedure.query(async ({ ctx }) => {
    const canSee = !ctx.portalAccess.maskManagementData;
    const codes = await ctx.db.registrationCode.findMany({
      where: {
        crewApplicationId: { not: null },
        usedAt: null,
        expiresAt: { gt: new Date() },
      },
      orderBy: { createdAt: "desc" },
      select: {
        id: true,
        code: true,
        label: true,
        expiresAt: true,
        crewApplicationId: true,
      },
    });
    const appIds = codes
      .map((c) => c.crewApplicationId)
      .filter((x): x is string => !!x);
    const apps = appIds.length
      ? await ctx.db.crewApplication.findMany({
          where: { id: { in: appIds } },
          select: { id: true, name: true },
        })
      : [];
    const nameById = new Map(apps.map((a) => [a.id, a.name]));
    return codes.map((c) => ({
      id: c.id,
      code: canSee ? c.code : null,
      name:
        (c.crewApplicationId ? nameById.get(c.crewApplicationId) : null) ??
        (canSee ? c.label : null) ??
        "—",
      expiresAt: c.expiresAt,
    }));
  }),

  /** Decide a crew application: ACCEPT issues a CREW registration code bound to the applicant's
   *  email (shown on /admin/registration-codes to hand over); REJECT closes it. */
  decideCrewApplication: adminProcedure
    .input(
      z.object({
        applicationId: cuid,
        action: z.enum(["ACCEPT", "REJECT"]),
        comment: z.string().trim().max(500).optional(),
      }),
    )
    .mutation(({ ctx, input }) =>
      decideCrewApplication(ctx.db, input, {
        id: ctx.session.user.id,
        name: ctx.session.user.name ?? null,
      }),
    ),

  /** Pending crew opt-out/reentry requests (member-initiated), earliest-first. Opt-out becomes
   *  approvable only after its recall cooldown elapses. */
  crewRequests: viewerProcedure.query(async ({ ctx }) => {
    const isViewer = ctx.portalAccess.maskManagementData;
    const now = new Date();
    const reqs = await ctx.db.crewStatusRequest.findMany({
      where: { state: "PENDING" },
      orderBy: { createdAt: "asc" },
      select: {
        id: true,
        kind: true,
        eligibleAt: true,
        reason: true,
        createdAt: true,
        user: { select: { id: true, name: true, username: true } },
      },
    });
    return reqs.map((r) => ({
      id: r.id,
      kind: r.kind,
      member: r.user.name ?? r.user.username ?? "—",
      canonicalName: r.user.name,
      username: r.user.username,
      // Withhold the member-entered request reason from VIEWER.
      reason: isViewer ? null : r.reason,
      eligibleAt: r.eligibleAt,
      approvable: r.kind === "REENTRY" || !r.eligibleAt || r.eligibleAt <= now,
      createdAt: r.createdAt,
    }));
  }),

  /** Approve or deny a crew opt-out/reentry request. Approving OPT_OUT sets crewStatus OPTED_OUT
   *  (only after the cooldown); approving REENTRY sets ACTIVE. The member is notified. */
  decideCrewRequest: adminProcedure
    .input(z.object({ requestId: cuid, action: z.enum(["APPROVE", "DENY"]) }))
    .mutation(({ ctx, input }) =>
      decideMembership(
        ctx.db,
        "crew",
        input.requestId,
        input.action === "APPROVE",
        ctx.session.user,
      ),
    ),

  /** Recorded attendance-discrepancy decisions. Default stays Pending; broader states
   * only extend this authorized read, never reopen a settled decision. */
  sessionFlags: viewerProcedure
    .input(
      z
        .object({ state: z.enum(SESSION_FLAG_FILTERS).default("PENDING") })
        .optional(),
    )
    .query(async ({ ctx, input }) => {
      const flags = await ctx.db.sessionFlag.findMany({
        where:
          !input || input.state === "PENDING"
            ? { state: "PENDING" }
            : input.state === "ALL"
              ? {}
              : { state: input.state },
        orderBy: { createdAt: "asc" },
        select: {
          id: true,
          state: true,
          decisionNote: true,
          resolvedAt: true,
          resolvedByName: true,
          expected: true,
          observed: true,
          createdAt: true,
          tutor: { select: { englishName: true } },
          session: {
            select: {
              id: true,
              date: true,
              startMin: true,
              endMin: true,
              pairing: { select: { subject: true } },
              actualRoom: { select: { name: true } },
            },
          },
        },
      });
      return flags.map((f) => ({
        id: f.id,
        state: f.state,
        decisionNote: ctx.portalAccess.maskManagementData
          ? null
          : f.decisionNote,
        resolvedAt: f.resolvedAt,
        resolvedByName: ctx.portalAccess.maskManagementData
          ? null
          : f.resolvedByName,
        expected: f.expected,
        observed: f.observed,
        createdAt: f.createdAt,
        tutor: f.tutor.englishName,
        subject: f.session.pairing.subject,
        room: f.session.actualRoom?.name ?? null,
        date: f.session.date,
        startMin: f.session.startMin,
        endMin: f.session.endMin,
      }));
    }),

  /**
   * Decide a flagged session: dismiss as valid, record a warning, apply a service-hour penalty
   * (a PUNISHMENT adjustment for the session's period), or escalate for removal review. Notifies
   * the tutor (except a silent dismissal).
   */
  decideSessionFlag: adminProcedure
    .input(
      z.object({
        flagId: cuid,
        action: z.enum(["DISMISS", "WARN", "PENALIZE", "ESCALATE"]),
        note: z.string().trim().max(500).optional(),
        penaltyHours: z.number().min(0).max(24).optional(),
      }),
    )
    .mutation(async ({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        // Acquire canonical global fences before inspecting or mutating any flag so
        // revoked actors and concurrent period/identity transitions cannot race.
        await lockEntity(tx, "program:period");
        await lockUsernameNamespace(tx);
        // A DISMISSED submission warning can be replaced by a fresh crew flag row, so a
        // retried decision on the old id resolves to a clean "already resolved" error.
        const reference = await tx.sessionFlag.findUnique({
          where: { id: input.flagId },
          select: {
            sessionId: true,
            expected: true,
            observed: true,
            session: {
              select: {
                id: true,
                mergeGroupId: true,
              },
            },
          },
        });
        if (!reference) {
          await activeManagementActor(tx, ctx.session.user.id);
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "This flag is already resolved.",
          });
        }
        if (
          (reference.expected < 0 || reference.observed < 0) &&
          input.action === "DISMISS"
        ) {
          // Approving a submission-warning flag can issue withheld AUTO RED cards
          // and trigger punishment removal, so acquire the full canonical lock DAG
          // before locking session-flag:* and calling syncPunishmentRemoval.
          const refPrimaryId =
            reference.session.mergeGroupId ?? reference.session.id;
          const refBlockWhere = {
            OR: [{ id: refPrimaryId }, { mergeGroupId: refPrimaryId }],
          };
          const refBlockSessions =
            typeof tx.session?.findMany === "function"
              ? await tx.session.findMany({
                  where: refBlockWhere,
                  select: { id: true },
                })
              : [];
          // Pre-lock all UNEXCUSED_ABSENT tutees regardless of pre-lock tutorStatus
          // so a concurrent TUTOR_ABSENT -> PRESENT correction cannot bypass pre-locking.
          const refBlockTutees = await tx.sessionTutee.findMany({
            where: { session: refBlockWhere },
            select: { tuteeId: true, status: true },
          });
          const candidateAbsentIds = autoAbsenceCardTuteeIds({
            tutorStatus: "PRESENT",
            tutees: refBlockTutees,
            overlappingReviewHold: false,
          }).sort();
          const executionByRaw =
            candidateAbsentIds.length > 0 &&
            typeof tx.participantConsolidation?.findMany === "function"
              ? await executionParticipantIdsBatch(
                  tx,
                  "TUTEE",
                  candidateAbsentIds,
                )
              : null;
          const resolvedExecutionByRaw = new Map<string, string>();
          if (executionByRaw) {
            for (const [rawId, targetId] of executionByRaw) {
              resolvedExecutionByRaw.set(rawId, targetId);
            }
          } else if (
            candidateAbsentIds.length > 0 &&
            typeof tx.participantConsolidation?.findUnique === "function"
          ) {
            for (const tuteeId of candidateAbsentIds) {
              resolvedExecutionByRaw.set(
                tuteeId,
                await executionParticipantId(tx, "TUTEE", tuteeId),
              );
            }
          }
          const baseLockTuteeIds = [
            ...new Set([
              ...candidateAbsentIds,
              ...planCanonicalExecutionTargets(
                candidateAbsentIds,
                resolvedExecutionByRaw,
              ),
            ]),
          ].sort();
          const ownerIds = new Set<string>();
          if (
            typeof tx.term?.findFirst === "function" &&
            typeof tx.studentProfileOwnership?.findUnique === "function"
          ) {
            for (const tuteeId of baseLockTuteeIds) {
              for (const ownerId of await participantOwnerIds(
                tx,
                "TUTEE",
                tuteeId,
              )) {
                ownerIds.add(ownerId);
              }
            }
          }
          await lockCheckpointActorAndProfiles(tx, ctx.session.user.id, [
            ...ownerIds,
          ]);
          await activeManagementActor(tx, ctx.session.user.id, false, {
            prelocked: true,
          });
          await lockCatalogue(tx);
          await lockSessionPlanning(tx);
          // Expand the tutee lock scope after catalogue/planning fences with active-term
          // pairing co-tutees so syncPunishmentRemoval -> captureCheckpoint(PARTICIPANT_TUTEE)
          // -> lockParticipantDomain never acquires a new survey or tutee lock after session-flag:*.
          const coTuteeIds = await resolveActivePairingCoTuteeIds(
            tx,
            baseLockTuteeIds,
          );
          const lockTuteeIds = [
            ...new Set([...baseLockTuteeIds, ...coTuteeIds]),
          ].sort();
          await lockStudentRequestsInCanonicalOrder(tx, lockTuteeIds);
          for (const sessionId of [
            ...new Set([
              reference.sessionId,
              refPrimaryId,
              ...refBlockSessions.map((row) => row.id),
            ]),
          ].sort()) {
            await lockEntity(tx, `session-flag:${sessionId}`);
          }
        } else {
          await activeManagementActor(tx, ctx.session.user.id);
          await lockEntity(tx, `session-flag:${reference.sessionId}`);
        }
        const flag = await tx.sessionFlag.findUnique({
          where: { id: input.flagId },
          select: {
            id: true,
            state: true,
            expected: true,
            observed: true,
            decisionNote: true,
            tutorId: true,
            tutor: {
              select: { englishName: true, user: { select: { id: true } } },
            },
            session: {
              select: {
                id: true,
                mergeGroupId: true,
                tutorStatus: true,
                startMin: true,
                endMin: true,
                schoolYear: true,
                quarter: true,
                month: true,
                date: true,
                pairing: {
                  select: { subject: true, startMin: true, endMin: true },
                },
                timeSlot: { select: { startMin: true, endMin: true } },
                planningCohort: { select: { startMin: true, endMin: true } },
              },
            },
          },
        });
        if (flag?.state !== "PENDING") {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "This flag is already resolved.",
          });
        }
        const isSubmissionWarning = flag.expected < 0 || flag.observed < 0;
        const stateByAction = {
          DISMISS: "DISMISSED",
          WARN: "WARNED",
          PENALIZE: "PENALIZED",
          ESCALATE: "ESCALATED",
        } as const;
        const note = input.note?.trim()
          ? input.note.trim()
          : isSubmissionWarning
            ? flag.decisionNote
            : null;

        const changed = await tx.sessionFlag.updateMany({
          where: { id: flag.id, state: "PENDING" },
          data: {
            state: stateByAction[input.action],
            decisionNote: note,
            resolvedAt: new Date(),
            resolvedById: ctx.session.user.id,
            resolvedByName: ctx.session.user.name,
          },
        });

        if (changed.count !== 1) staleConflict();

        // When an admin dismisses (approves) a submission-warning flag whose hours were
        // auto-marked null, restore the session's computed service hours on the primary row,
        // issue any withheld AUTO RED absence cards under canonical locks, and run crew
        // patrol reconciliation so the approved entry is checked against patrol headcounts.
        let restoredHours: number | null = null;
        let remainingBlockHold = false;
        if (isSubmissionWarning && input.action === "DISMISS") {
          const primaryId = flag.session.mergeGroupId ?? flag.session.id;
          const blockSessionWhere = {
            OR: [{ id: primaryId }, { mergeGroupId: primaryId }],
          };
          remainingBlockHold =
            typeof tx.sessionFlag?.findMany === "function"
              ? (
                  await tx.sessionFlag.findMany({
                    where: {
                      id: { not: flag.id },
                      session: blockSessionWhere,
                    },
                    select: {
                      state: true,
                      expected: true,
                      observed: true,
                    },
                  })
                ).some(holdsSubmissionCredit)
              : false;
          if (!remainingBlockHold) {
            const blockTutees = await tx.sessionTutee.findMany({
              where: { session: blockSessionWhere },
              select: { tuteeId: true, status: true },
            });
            const statusByTutee = new Map(
              blockTutees.map((row) => [row.tuteeId, row.status]),
            );
            const restored = computeSessionHours({
              tutorStatus: flag.session.tutorStatus,
              tuteeStatuses: [...statusByTutee.values()],
              startMin: flag.session.startMin,
              endMin: flag.session.endMin,
              date: flag.session.date,
              plannedDurationMin: resolvePlannedSessionDurationMin({
                planningCohort: flag.session.planningCohort,
                timeSlot: flag.session.timeSlot,
                pairing: flag.session.pairing,
              }),
            });
            await tx.session.update({
              where: { id: primaryId },
              data: {
                shFactor: restored.shFactor,
                shCount: restored.shCount,
              },
            });
            restoredHours = restored.shCount;

            const features = await getFeatures(tx);
            const autoRed = autoAbsenceCardTuteeIds({
              tutorStatus: flag.session.tutorStatus,
              tutees: blockTutees,
              overlappingReviewHold: false,
            }).sort();
            if (features.DISCIPLINE && autoRed.length > 0) {
              const existingAuto = await tx.disciplinaryCard.findMany({
                where: {
                  session: blockSessionWhere,
                  source: "AUTO",
                  tuteeId: { in: autoRed },
                },
                select: { tuteeId: true },
              });
              const alreadyIssued = new Set(
                existingAuto.map((row) => row.tuteeId),
              );
              const missingAutoRed = autoRed.filter(
                (tuteeId) => !alreadyIssued.has(tuteeId),
              );
              if (missingAutoRed.length > 0) {
                await tx.disciplinaryCard.createMany({
                  data: missingAutoRed.map((tuteeId) => ({
                    tuteeId,
                    color: "RED" as const,
                    source: "AUTO" as const,
                    reason: "Unexcused absence (auto-issued).",
                    reviewStatus: "VALID" as const,
                    issuedByTutorId: flag.tutorId,
                    sessionId: primaryId,
                  })),
                });
                // Deduplicate and sort by canonical execution tuteeId before invoking
                // syncPunishmentRemoval so consolidated multi-tutee blocks never lock
                // consolidated Tutee rows in descending execution-ID order (#1425).
                const syncExecutionByRaw =
                  typeof tx.participantConsolidation?.findMany === "function"
                    ? await executionParticipantIdsBatch(
                        tx,
                        "TUTEE",
                        missingAutoRed,
                      )
                    : null;
                const resolvedSyncByRaw = new Map<string, string>();
                if (syncExecutionByRaw) {
                  for (const [rawId, targetId] of syncExecutionByRaw) {
                    resolvedSyncByRaw.set(rawId, targetId);
                  }
                } else if (
                  typeof tx.participantConsolidation?.findUnique === "function"
                ) {
                  for (const tuteeId of missingAutoRed) {
                    resolvedSyncByRaw.set(
                      tuteeId,
                      await executionParticipantId(tx, "TUTEE", tuteeId),
                    );
                  }
                }
                for (const tuteeId of planCanonicalExecutionTargets(
                  missingAutoRed,
                  resolvedSyncByRaw,
                )) {
                  await syncPunishmentRemoval(tx, tuteeId, {
                    prelockedProfiles: true,
                  });
                }
              }
            }

            await syncSessionFlag(tx, primaryId);
          }
        }

        if (input.action === "PENALIZE") {
          await tx.serviceHourAdjustment.create({
            data: {
              id: `flag:${flag.id}`,
              tutorId: flag.tutorId,
              month: flag.session.month,
              schoolYear: flag.session.schoolYear,
              quarter: flag.session.quarter,
              type: "PUNISHMENT",
              amount: input.penaltyHours ?? 0.5,
              reason: `${isSubmissionWarning ? "Attendance warning review" : "Attendance discrepancy (crew check)"}${note ? ` — ${note}` : ""}.`,
            },
          });
        }

        if (
          (input.action !== "DISMISS" || isSubmissionWarning) &&
          flag.tutor.user?.id
        ) {
          const sourceLabel = isSubmissionWarning
            ? "an attendance submission warning"
            : "a crew check";
          const body =
            input.action === "DISMISS"
              ? remainingBlockHold
                ? "This attendance warning was approved, while service hours remain held by another warning on the combined block."
                : `Your flagged attendance entry was approved — ${restoredHours ?? 0} service hours were restored.`
              : input.action === "WARN"
                ? `An attendance entry was flagged after ${sourceLabel} — a warning was recorded.`
                : input.action === "PENALIZE"
                  ? `An attendance entry was flagged after ${sourceLabel} — a service-hour penalty was applied.`
                  : `An attendance entry was flagged after ${sourceLabel} and escalated for review.`;
          await notifyUsers(
            [flag.tutor.user.id],
            {
              title: "Attendance review",
              body,
              link: "/dashboard",
              ...notificationInAppEvent(
                input.action === "PENALIZE"
                  ? "attendance_review_penalty"
                  : input.action === "ESCALATE"
                    ? "attendance_review_escalated"
                    : "attendance_review_warning",
                undefined,
                {
                  en: `Your ${flag.session.pairing.subject} session on ${flag.session.date.toISOString().slice(0, 10)}: ${input.action === "DISMISS" ? (remainingBlockHold ? "warning approved (service hours remain held by another warning on this combined block)" : `approved after review (${restoredHours ?? 0} service hours restored)`) : input.action === "WARN" ? "a warning was recorded" : input.action === "PENALIZE" ? `${input.penaltyHours ?? 0.5} service hours were deducted` : "flagged for further review"}.`,
                  zh: `你 ${flag.session.date.toISOString().slice(0, 10)} 的 ${flag.session.pairing.subject} 辅导：${input.action === "DISMISS" ? (remainingBlockHold ? "该提示已通过审核（该合并时段仍有其他标记暂扣服务时数）" : `审核已通过（已恢复 ${restoredHours ?? 0} 服务时数）`) : input.action === "WARN" ? "已记录警告" : input.action === "PENALIZE" ? `已扣减 ${input.penaltyHours ?? 0.5} 服务时数` : "已提交进一步审核"}。`,
                },
              ),
            },
            tx,
          );
        }
        await recordAudit(
          {
            userId: ctx.session.user.id,
            userName: ctx.session.user.name,
            action: `${input.action} attendance flag for ${flag.tutor.englishName}`,
            entity: "SessionFlag",
            entityId: flag.id,
          },
          tx,
        );
        return { ok: true };
      }),
    ),

  // --------------------------------------------------------------------------
  // Registration codes (admins + coordinators) — the security keys handed to new tutors
  // --------------------------------------------------------------------------
  /**
   * Every registration code with its status. The plaintext code + issuer email are withheld from
   * the read-only VIEWER. `issuedByEmail` is the issuing admin/coordinator's email (resolved from
   * `issuedById`; null for system-issued codes, e.g. from an accepted application). Newest-first.
   */
  registrationCodes: viewerProcedure.query(async ({ ctx }) => {
    const now = new Date();
    // The code + issuer email are withheld from the read-only VIEWER.
    const canSee = !ctx.portalAccess.maskManagementData;
    const codes = await ctx.db.registrationCode.findMany({
      where: ["HEAD", "ADMIN"].includes(ctx.session.role)
        ? {}
        : { kind: { in: ["TUTOR", "CREW"] } },
      orderBy: { createdAt: "desc" },
      select: {
        id: true,
        code: true,
        kind: true,
        email: true,
        label: true,
        issuedById: true,
        issuedByName: true,
        tutorId: true,
        applicationId: true,
        crewApplicationId: true,
        attempts: true,
        expiresAt: true,
        usedAt: true,
        createdAt: true,
        tutor: { select: { englishName: true } },
      },
    });
    // Resolve the issuer's email (the admin/coordinator who issued the code)
    // and live source-application state so staff never share blocked codes.
    const issuerIds = [
      ...new Set(codes.map((c) => c.issuedById).filter(Boolean) as string[]),
    ];
    const tutorAppIds = [
      ...new Set(codes.map((c) => c.applicationId).filter(Boolean) as string[]),
    ];
    const crewAppIds = [
      ...new Set(
        codes.map((c) => c.crewApplicationId).filter(Boolean) as string[],
      ),
    ];
    const [issuers, tutorApps, crewApps] = await Promise.all([
      issuerIds.length
        ? ctx.db.user.findMany({
            where: { id: { in: issuerIds } },
            select: { id: true, email: true },
          })
        : [],
      tutorAppIds.length
        ? ctx.db.tutorApplication.findMany({
            where: { id: { in: tutorAppIds } },
            select: {
              id: true,
              status: true,
              invalidatedAt: true,
              interviewCompletedAt: true,
              decidedByTutorId: true,
              _count: { select: { interviewers: true } },
            },
          })
        : [],
      crewAppIds.length
        ? ctx.db.crewApplication.findMany({
            where: { id: { in: crewAppIds } },
            select: { id: true, status: true },
          })
        : [],
    ]);
    const issuerEmail = new Map(issuers.map((u) => [u.id, u.email]));
    const tutorAppById = new Map(tutorApps.map((app) => [app.id, app]));
    const crewAppById = new Map(crewApps.map((app) => [app.id, app]));
    return codes.map((c) => {
      const tutorApp = c.applicationId
        ? (tutorAppById.get(c.applicationId) ?? null)
        : null;
      const crewApp = c.crewApplicationId
        ? (crewAppById.get(c.crewApplicationId) ?? null)
        : null;
      const source: "interview" | "application" | "crewApplication" | "manual" =
        c.applicationId
          ? tutorApp &&
            (tutorApp.interviewCompletedAt ||
              tutorApp.decidedByTutorId ||
              tutorApp._count.interviewers > 0)
            ? "interview"
            : "application"
          : c.crewApplicationId
            ? "crewApplication"
            : "manual";
      let status: "active" | "used" | "expired" | "unavailable" = "active";
      let statusReason:
        | "attemptsExhausted"
        | "applicationInvalid"
        | "applicationInactive"
        | "codeMissing"
        | null = null;
      if (c.usedAt) {
        status = "used";
      } else if (c.expiresAt <= now) {
        status = "expired";
      } else if (!c.code?.trim()) {
        status = "unavailable";
        statusReason = "codeMissing";
      } else if ((c.attempts ?? 0) >= MAX_CODE_ATTEMPTS) {
        status = "unavailable";
        statusReason = "attemptsExhausted";
      } else if (c.applicationId) {
        if (tutorApp?.status !== "ACCEPTED") {
          status = "unavailable";
          statusReason = "applicationInactive";
        } else if (tutorApp.invalidatedAt) {
          status = "unavailable";
          statusReason = "applicationInvalid";
        }
      } else if (c.crewApplicationId) {
        if (crewApp?.status !== "ACCEPTED") {
          status = "unavailable";
          statusReason = "applicationInactive";
        }
      }
      return {
        id: c.id,
        code: canSee ? c.code : null,
        kind: c.kind,
        email: c.email,
        label: c.label,
        issuedByName: c.issuedByName,
        issuedByEmail:
          canSee && c.issuedById
            ? (issuerEmail.get(c.issuedById) ?? null)
            : null,
        tutorName: c.tutor?.englishName ?? null,
        fromApplication: !!c.applicationId,
        source,
        applicationId: canSee && tutorApp ? tutorApp.id : null,
        createdAt: c.createdAt,
        expiresAt: c.expiresAt,
        usedAt: c.usedAt,
        serverNow: now,
        status,
        statusReason,
      };
    });
  }),

  /**
   * Issue a five-character registration code for authorized staff to share.
   * Active codes remain viewable by their permitted staff audience. Optionally bind to an email and/or an existing
   * roster Tutor (so registration links to that record instead of creating a new one).
   */
  issueRegistrationCode: adminProcedure
    .input(
      z.object({
        email: z.string().email().optional(),
        tutorId: cuid.optional(),
        label: z.string().trim().max(120).optional(),
        kind: z.enum(REGISTRATION_KINDS).optional(),
        reason: optionalReason,
      }),
    )
    .mutation(async ({ ctx, input }) => {
      // If bound to a tutor, default the label/email from that tutor for the menu.
      const kind = input.kind ?? "TUTOR";
      const issued = await inTransaction(ctx.db, async (tx) => {
        await lockUsernameNamespace(tx);
        const actor = await activeManagementActor(tx, ctx.session.user.id);
        if (isManagementCode(kind) && input.tutorId)
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "Management invitations cannot link a tutor.",
          });
        let label = input.label?.trim() ? input.label.trim() : null;
        let email = input.email?.trim()
          ? input.email.trim().toLowerCase()
          : null;
        if (kind === "TUTOR" && input.tutorId) {
          const tutor = await tx.tutor.findUnique({
            where: { id: input.tutorId },
            select: { englishName: true, email: true },
          });
          if (!tutor)
            throw new TRPCError({
              code: "NOT_FOUND",
              message: "Tutor not found.",
            });
          label ??= tutor.englishName;
          email ??= tutor.email?.toLowerCase() ?? null;
        }
        const liveActorName =
          actor.name ?? actor.username ?? ctx.session.user.name;
        const result = await issueRegistrationCode(
          {
            email,
            tutorId: kind === "TUTOR" ? (input.tutorId ?? null) : null,
            kind,
            label,
            issuedById: actor.id,
            issuedByName: liveActorName,
            skipLock: true,
          },
          tx,
        );
        await recordAudit(
          {
            userId: actor.id,
            userName: liveActorName,
            role: actor.role,
            action: `Issued a registration code${label ? ` for ${label}` : ""}`,
            entity: "RegistrationCode",
            entityId: result.id,
            reason: input.reason,
          },
          tx,
        );
        return { ...result, email };
      });
      // Send SMTP invitation email best-effort after commit so mail I/O never holds DB locks.
      const emailed = issued.email
        ? await deliverRegistrationCodeEmail(
            {
              email: issued.email,
              code: issued.code,
              kind,
              expiresAt: issued.expiresAt,
            },
            ctx.db,
          )
        : false;
      return {
        id: issued.id,
        code: issued.code,
        expiresAt: issued.expiresAt,
        serverNow: new Date(),
        kind,
        emailed,
      };
    }),

  /** Revoke an unused registration code (deletes it). Used codes stay for the record. */
  revokeRegistrationCode: adminProcedure
    .input(z.object({ id: cuid, reason: optionalReason }))
    .mutation(async ({ ctx, input }) => {
      return inTransaction(ctx.db, async (tx) => {
        // Canonical lock order: username-namespace -> User FOR SHARE (live actor check)
        // -> RegistrationCode FOR UPDATE so revoked actors get FORBIDDEN without an existence oracle.
        await lockUsernameNamespace(tx);
        const actor = await activeManagementActor(tx, ctx.session.user.id);
        await tx.$queryRaw`SELECT id FROM "RegistrationCode" WHERE id = ${input.id} FOR UPDATE`;
        const code = await tx.registrationCode.findUniqueOrThrow({
          where: { id: input.id },
        });
        if (code.usedAt)
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "This code has already been used.",
          });
        await tx.registrationCode.delete({ where: { id: input.id } });
        if (code.crewApplicationId) {
          await tx.crewApplication.updateMany({
            where: { id: code.crewApplicationId, status: "ACCEPTED" },
            data: {
              status: "PENDING",
              decidedByName: null,
              decidedAt: null,
              decisionComment: null,
            },
          });
        }
        const issuance = await tx.auditLog.findFirst({
          where: {
            entity: "RegistrationCode",
            entityId: code.id,
            operation: "registration.issue",
          },
          orderBy: { createdAt: "asc" },
          select: { id: true },
        });
        await tx.auditLog.create({
          data: {
            userId: actor.id,
            userName: actor.name ?? actor.username ?? ctx.session.user.name,
            entity: "RegistrationCode",
            entityId: code.id,
            operation: "admin.revokeRegistrationCode",
            action: "Revoked unused registration invitation",
            approvalId: approvalScope.getStore(),
            details: {
              actorRole: actor.role,
              outcome: "APPLIED",
              kind: code.kind,
              issuedById: code.issuedById,
              before: { active: true },
              after: { active: false },
              crewApplicationId: code.crewApplicationId,
              originalActionId: issuance?.id ?? null,
              originalEvidence: issuance ? "RECORDED" : "LEGACY_UNAVAILABLE",
              ...(input.reason ? { reason: input.reason } : {}),
            },
          },
        });
        return { ok: true };
      });
    }),

  // --------------------------------------------------------------------------
  // User / role management (ADMIN only)
  // --------------------------------------------------------------------------
  /**
   * Unified account list for the Users & Roles page: every login plus any admin-created tutor
   * that doesn't have a login yet (so they can be invited from here). Each row carries the
   * tutor's account/setup status and a `isSelf` flag; `caller` lets the client gate controls
   * (coordinators may only send links + toggle their own "can tutor"). ADMIN or COORDINATOR only.
   */
  accountAcademics: adminProcedure
    .input(z.object({ userId: cuid }))
    .query(async ({ ctx, input }) => ({
      ...(await accountAcademics(ctx.db, input.userId)),
      history: await ctx.db.academicConfirmation.findMany({
        where: {
          userId: { in: await accountHistoryIds(ctx.db, input.userId) },
        },
        orderBy: { confirmedAt: "desc" },
        take: 50,
      }),
    })),
  updateAccountAcademics: adminProcedure
    .input(currentAcademicInput.extend({ userId: cuid }))
    .mutation(({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        await lockEntity(tx, "program:period");
        await lockAccountProfilesWithActors(
          tx,
          [input.userId],
          [ctx.session.user.id],
        );
        const actor = await activeManagementActor(
          tx,
          ctx.session.user.id,
          false,
          { prelocked: true },
        );
        const target = await tx.user.findUnique({
          where: { id: input.userId },
          select: { role: true },
        });
        if (target) {
          assertCanMutateTargetUser({
            actorRole: actor.role,
            targetRole: target.role,
            action: "edit academics for",
          });
        }
        return confirmCurrentAccountAcademics(tx, input.userId, input, {
          actorId: ctx.session.user.id,
          source: "STAFF",
          skipLock: true,
          skipProgramPeriodLock: true,
        });
      }),
    ),

  updateAccountUsername: adminOnlyProcedure
    .input(
      z.object({
        userId: cuid,
        username: accountUsernameSchema,
        expectedProfileVersion: z.number().int().nonnegative(),
        reason: optionalReason,
      }),
    )
    .mutation(({ ctx, input }) =>
      updateAccountUsername(ctx.db, ctx.session.user.id, input),
    ),

  updateAccountProfile: adminProcedure
    .input(
      z.object({
        userId: cuid,
        ...optionalPersonNameFields,
        name: z.string().trim().max(200),
        alternativeNames: z.string().trim().max(200).nullable(),
        expectedProfileVersion: z.number().int().nonnegative(),
        reason: optionalReason,
      }),
    )
    .mutation(async ({ ctx, input }) => {
      return inTransaction(ctx.db, async (tx) => {
        await lockAccountProfilesWithActors(
          tx,
          [input.userId],
          [ctx.session.user.id],
        );
        const actor = await activeManagementActor(
          tx,
          ctx.session.user.id,
          false,
          { prelocked: true },
        );
        const target = await tx.user.findUnique({
          where: { id: input.userId },
          select: { role: true },
        });
        if (target) {
          assertCanMutateTargetUser({
            actorRole: actor.role,
            targetRole: target.role,
            action: "edit the profile of",
          });
        }
        const { reason, ...profileInput } = input;
        const updated = await updateAccountProfile(
          tx,
          input.userId,
          profileInput,
          { management: true, skipLock: true },
        );
        await recordAudit(
          {
            userId: ctx.session.user.id,
            userName: actor.name ?? actor.username ?? ctx.session.user.name,
            role: actor.role,
            operation: "admin.updateAccountProfile",
            action: "Updated account profile",
            entity: "User",
            entityId: input.userId,
            after: updated,
            reason,
          },
          tx,
        );
        return { profileVersion: updated.profileVersion };
      });
    }),

  sendAccountVerification: adminProcedure
    .input(z.object({ userId: cuid }))
    .mutation(({ ctx, input }) =>
      issueAccountVerification(input.userId, ctx.session.user.id, ctx.db),
    ),

  accountDetails: adminProcedure
    .input(
      z.union([
        z.object({ userId: cuid }),
        z.object({ tutorId: cuid }),
        z.object({ tuteeId: cuid }),
      ]),
    )
    .query(({ ctx, input }) => accountDirectoryDetails(ctx.db, input)),

  requestAccountSummary: adminProcedure
    .input(
      z
        .object({
          surveyId: cuid.optional(),
          tuteeId: cuid.optional(),
        })
        .refine((value) => Boolean(value.surveyId ?? value.tuteeId), {
          message: "Either surveyId or tuteeId is required.",
        }),
    )
    .query(({ ctx, input }) => requestAccountSummary(ctx.db, input)),

  // A grouped live login can be edited independently of the directory's chosen
  // representative. Returning its exact version keeps conflict reload explicit.
  accountProfile: adminProcedure
    .input(z.object({ userId: cuid }))
    .query(async ({ ctx, input }) => {
      const row = await ctx.db.user.findUnique({
        where: { id: input.userId, mergedIntoId: null, recoveryVoidedAt: null },
        select: {
          id: true,
          name: true,
          email: true,
          username: true,
          firstName: true,
          lastName: true,
          preferredName: true,
          legacyName: true,
          alternativeNames: true,
          profileVersion: true,
        },
      });
      if (!row) throw new TRPCError({ code: "NOT_FOUND" });
      return { ...row, userId: row.id, name: row.name ?? row.email };
    }),

  accounts: adminProcedure.query(async ({ ctx }) => {
    const now = new Date();
    const [term, users, tutorSources, openCodes, historyOwners] =
      await Promise.all([
        ctx.db.term.findFirst({
          where: { active: true },
          select: { id: true, schoolYear: true },
        }),
        ctx.db.user.findMany({
          where: { mergedIntoId: null, recoveryVoidedAt: null },
          orderBy: { email: "asc" },
          select: {
            id: true,
            name: true,
            firstName: true,
            lastName: true,
            preferredName: true,
            legacyName: true,
            alternativeNames: true,
            profileVersion: true,
            academicProfile: true,
            personId: true,
            email: true,
            username: true,
            role: true,
            canTranslate: true,
            tuteeMember: true,
            tutorAccessRevoked: true,
            crewStatus: true,
            affiliation: true,
            suspendedAt: true,
            emailVerifiedAt: true,
            passwordHash: true,
            mustChangePassword: true,
            student: { select: { status: true, intakeTermId: true } },
            retainedTutorProfiles: { select: { tutorId: true } },
            combinedAccounts: {
              select: {
                id: true,
                retainedTutorProfiles: { select: { tutorId: true } },
              },
            },
            tutorId: true,
            tutor: {
              select: {
                englishName: true,
                status: true,
                username: true,
                gradeLevel: true,
                academicallyGraduated: true,
                email: true,
              },
            },
          },
        }),
        ctx.db.tutor.findMany({
          // Read exact destinations alongside accountless rows. Retained and
          // grouped sources must stay addressable without becoming login rows.
          orderBy: { englishName: "asc" },
          select: {
            id: true,
            englishName: true,
            status: true,
            username: true,
            gradeLevel: true,
            gradeSchoolYear: true,
            academicallyGraduated: true,
            email: true,
            personId: true,
            user: {
              select: {
                id: true,
                email: true,
                passwordHash: true,
                emailVerifiedAt: true,
                mustChangePassword: true,
                suspendedAt: true,
              },
            },
            retainedOwner: {
              select: {
                userId: true,
                user: { select: { name: true, username: true } },
              },
            },
          },
        }),
        // Outstanding (unused, unexpired) registration codes — used to flag "invited" accounts.
        ctx.db.registrationCode.findMany({
          where: { usedAt: null, expiresAt: { gt: now } },
          select: { tutorId: true, email: true },
        }),
        ctx.db.studentProfileOwnership.findMany({
          select: { userId: true, tuteeId: true },
        }),
      ]);

    // Uphold the "every account has a username" invariant: backfill any login that predates the
    // field (e.g. a bootstrap admin who never had a tutor record), then reflect the new handles.
    const missingUsername = users.filter(
      (u) =>
        !u.username &&
        (u.tutorId !== null || !["STUDENT", "VIEWER"].includes(u.role)),
    );
    if (missingUsername.length > 0) {
      await Promise.all(
        missingUsername.map((u) =>
          ensureUserUsername(u.id, ctx.db, { preserveProfileVersion: true }),
        ),
      );
      const filled = await ctx.db.user.findMany({
        where: { id: { in: missingUsername.map((u) => u.id) } },
        select: { id: true, username: true, profileVersion: true },
      });
      const byId = new Map(filled.map((f) => [f.id, f]));
      for (const u of missingUsername) {
        const current = byId.get(u.id);
        if (current) {
          u.username = current.username;
          u.profileVersion = current.profileVersion;
        }
      }
    }

    const codedTutorIds = new Set(
      openCodes.map((c) => c.tutorId).filter(Boolean) as string[],
    );
    const codedEmails = new Set(
      openCodes.map((c) => c.email?.toLowerCase()).filter(Boolean) as string[],
    );
    const hasOpenCode = (
      tutorId: string | null,
      email: string | null | undefined,
    ) =>
      (tutorId != null && codedTutorIds.has(tutorId)) ||
      (!!email && codedEmails.has(email.toLowerCase()));

    const historicalOwnerIds = new Set(
      historyOwners.map((owner) => owner.userId),
    );
    const userRows = users.map((u) => ({
      userId: u.id,
      personId: u.personId,
      tuteeId: null as string | null,
      name: u.name ?? u.email,
      firstName: u.firstName,
      lastName: u.lastName,
      preferredName: u.preferredName,
      legacyName: u.legacyName,
      alternativeNames: u.alternativeNames,
      profileVersion: u.profileVersion,
      emailVerifiedAt: u.emailVerifiedAt,
      email: u.email,
      username: u.username ?? u.tutor?.username ?? null,
      role: u.role,
      isSelf: u.id === ctx.session.user.id,
      tutorId: u.tutorId,
      tutor: u.tutor,
      tutorStatus: u.tutor?.status ?? null,
      classOf: academicSummary(u.academicProfile, term?.schoolYear)
        .expectedGraduationYear,
      academic: academicSummary(u.academicProfile, term?.schoolYear),
      canTranslate: u.canTranslate,
      tuteeMember: u.tuteeMember,
      hasTuteeHistory:
        historicalOwnerIds.has(u.id) ||
        u.combinedAccounts.some((account) =>
          historicalOwnerIds.has(account.id),
        ) ||
        (!!u.student && isHistoricalTutee(u.student, term?.id ?? null)),
      hasTutorHistory:
        u.retainedTutorProfiles.length > 0 ||
        u.combinedAccounts.some(
          (account) => account.retainedTutorProfiles.length > 0,
        ),
      currentTutee:
        u.tuteeMember &&
        !!u.student &&
        !isHistoricalTutee(u.student, term?.id ?? null),
      tutorAccessRevoked: u.tutorAccessRevoked,
      crewStatus: u.crewStatus,
      tutorHasEmail: !!u.tutor?.email,
      // Viewer (VIEWER) identity + suspension state, for the suspend/reinstate controls.
      affiliation: u.affiliation,
      suspended: !!u.suspendedAt,
      // registered = finished setup; setup = login exists but not finished; (no "none"/"invited"
      // here — those only apply to login-less tutors below).
      account: hasReadyCredentials(u) ? "registered" : "setup",
    }));

    const tutorRows = tutorSources
      .filter((tu) => !tu.user && !tu.retainedOwner)
      .map((tu) => ({
        userId: null,
        personId: tu.personId,
        tuteeId: null as string | null,
        name: tu.englishName,
        firstName: null,
        lastName: null,
        preferredName: null,
        legacyName: tu.englishName,
        alternativeNames: null,
        profileVersion: null,
        emailVerifiedAt: null,
        email: tu.email,
        username: tu.username,
        role: null,
        isSelf: false,
        tutorId: tu.id,
        tutor: {
          englishName: tu.englishName,
          status: tu.status,
          username: tu.username,
          gradeLevel: tu.gradeLevel,
          email: tu.email,
        },
        tutorStatus: tu.status,
        classOf: null,
        academic: academicSummary(
          {
            ...legacyAcademic(tu.gradeLevel, tu.academicallyGraduated),
            schoolYear: tu.gradeSchoolYear,
          },
          tu.gradeSchoolYear,
        ),
        canTranslate: false,
        tuteeMember: false,
        currentTutee: false,
        hasTuteeHistory: false,
        hasTutorHistory: false,
        tutorAccessRevoked: false,
        crewStatus: null,
        tutorHasEmail: !!tu.email,
        affiliation: null,
        suspended: false,
        // invited = a registration code is outstanding; none = no login and no code.
        account: hasOpenCode(tu.id, tu.email) ? "invited" : "none",
      }));

    // Accountless tutees are real participant records too. A retained or current
    // owner already represents them; names and email addresses never hide a row.
    const unlinkedTutees = await ctx.db.tutee.findMany({
      where: {
        user: { is: null },
        id: { notIn: historyOwners.map((owner) => owner.tuteeId) },
      },
      orderBy: [{ englishName: "asc" }, { id: "asc" }],
    });
    const tuteePeriods = new Map(
      (
        await ctx.db.term.findMany({
          where: {
            id: {
              in: unlinkedTutees.flatMap((row) =>
                row.intakeTermId ? [row.intakeTermId] : [],
              ),
            },
          },
          select: { id: true, schoolYear: true },
        })
      ).map((period) => [period.id, period.schoolYear]),
    );
    const tuteeRows = unlinkedTutees.map((student) => ({
      userId: null,
      personId: student.personId,
      tuteeId: student.id,
      name: student.englishName,
      firstName: null,
      lastName: null,
      preferredName: null,
      legacyName: student.englishName,
      alternativeNames: null,
      profileVersion: null,
      emailVerifiedAt: null,
      email: student.email,
      username: null,
      role: null,
      isSelf: false,
      tutorId: null,
      tutor: null,
      tutorStatus: null,
      classOf: null,
      academic: academicSummary(
        {
          ...legacyAcademic(student.gradeLevel, student.academicallyGraduated),
          schoolYear: tuteePeriods.get(student.intakeTermId ?? "") ?? null,
        },
        tuteePeriods.get(student.intakeTermId ?? ""),
      ),
      canTranslate: false,
      tuteeMember: false,
      currentTutee: !isHistoricalTutee(student, term?.id ?? null),
      hasTuteeHistory: isHistoricalTutee(student, term?.id ?? null),
      hasTutorHistory: false,
      tutorAccessRevoked: false,
      crewStatus: null,
      tutorHasEmail: false,
      affiliation: null,
      suspended: false,
      account: "none",
    }));

    return {
      caller: { id: ctx.session.user.id, role: ctx.session.role },
      rows: await groupDirectoryRows(
        ctx.db,
        [...userRows, ...tutorRows, ...tuteeRows],
        tutorSources.map((source): TutorDirectorySource => ({
          personId: source.personId,
          userId: source.user?.id ?? null,
          retainedOwnerId: source.retainedOwner?.userId ?? null,
          destination: {
            tutorId: source.id,
            name: source.englishName,
            username: source.username,
            status: source.status,
            // Readiness belongs to this direct login only. An invitation requires
            // the exact source ID; an email match never supplies destination state.
            account: source.user
              ? hasReadyCredentials(source.user)
                ? "registered"
                : "setup"
              : source.retainedOwner
                ? null
                : codedTutorIds.has(source.id)
                  ? "invited"
                  : "none",
            hasEmail: !!(source.user?.email ?? source.email),
            suspended: !!source.user?.suspendedAt,
            retainedOwnerName: source.retainedOwner
              ? (source.retainedOwner.user.name ??
                source.retainedOwner.user.username ??
                "")
              : null,
          },
        })),
      ),
    };
  }),

  /** Admin and Head apply non-Head role changes directly.
   * Leadership transfer stays separate and credentials never enter saved proposals. */
  setUserRole: adminOnlyProcedure
    .input(
      z.object({
        userId: cuid,
        role: z.enum(["STUDENT", "VIEWER", "TUTOR", "COORDINATOR", "ADMIN"]),
        confirmPassword: z.string().min(1).max(1024),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      return inTransaction(ctx.db, async (tx) => {
        // Canonical two-phase lock order: username-namespace -> program:leadership ->
        // account-profile:* -> sorted User row locks (FOR UPDATE target, FOR SHARE distinct actor).
        await lockUsernameNamespace(tx);
        await lockEntity(tx, "program:leadership");
        await lockAccountProfilesWithActors(
          tx,
          [input.userId],
          [ctx.session.user.id],
        );
        const actor = await activeManagementActor(
          tx,
          ctx.session.user.id,
          false,
          { prelocked: true, includePasswordHash: true },
        );
        await requireManagementPassword(actor, input.confirmPassword);
        const target = await tx.user.findUniqueOrThrow({
          where: { id: input.userId },
          select: {
            id: true,
            role: true,
            mergedIntoId: true,
            recoveryVoidedAt: true,
            suspendedAt: true,
            tutorId: true,
            tutorAccessRevoked: true,
            tuteeMember: true,
            canTranslate: true,
            crewStatus: true,
          },
        });
        if (target.role === "HEAD")
          throw new TRPCError({
            code: "FORBIDDEN",
            message: "Use leadership transfer to change the Head.",
          });
        if (target.mergedIntoId || target.recoveryVoidedAt)
          throw new TRPCError({
            code: "CONFLICT",
            message: "Cannot modify a retired or recovery-voided account.",
          });
        if (target.suspendedAt)
          throw new TRPCError({
            code: "CONFLICT",
            message:
              "Suspended accounts cannot change role. Reinstate the account first.",
          });
        if (
          input.role === "VIEWER" &&
          ((target.tutorId && !target.tutorAccessRevoked) ||
            target.tuteeMember ||
            target.canTranslate ||
            target.crewStatus)
        )
          throw new TRPCError({
            code: "BAD_REQUEST",
            message:
              "Viewer cannot be combined with any other badge or participant identity.",
          });
        if (input.role === "TUTOR" && !target.tutorId)
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "Assign tutor membership in Edit Profile.",
          });
        await ensureNameFallbackForRole(tx, target.id, input.role, {
          skipLock: true,
        });
        const updated = await tx.user.update({
          where: { id: input.userId },
          data: { role: input.role },
          select: { id: true, role: true },
        });
        if (target.role !== input.role)
          await reconcileManagementReviewNotifications(tx);
        return updated;
      });
    }),

  /** Apply a complete badge set atomically. Approval replays use the reviewer's fresh identity;
   * password values are never stored inside proposal evidence. Links/history survive removal. */
  setMemberships: adminOnlyProcedure
    .input(
      z.object({
        userId: cuid,
        membership: membershipSchema,
        confirmPassword: z.string().min(1).max(1024).optional(),
        reason: optionalReason,
        expectedProfileVersion: z.number().int().nonnegative().optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      return inTransaction(ctx.db, (tx) =>
        databaseScope.run(databaseScope.getStore() ?? tx, async () => {
          // Canonical order: program:period (disabling tutoring requeues active-term tutees)
          // -> username-namespace -> program:leadership -> account-profile:* -> sorted User rows.
          await lockEntity(tx, "program:period");
          await lockUsernameNamespace(tx);
          await lockEntity(tx, "program:leadership");
          await lockAccountProfilesWithActors(
            tx,
            [input.userId],
            [ctx.session.user.id],
          );
          const actor = await activeManagementActor(
            tx,
            ctx.session.user.id,
            false,
            { prelocked: true, includePasswordHash: true },
          );
          await requireManagementPassword(actor, input.confirmPassword ?? "");
          const target =
            input.expectedProfileVersion !== undefined
              ? await tx.user.findUnique({
                  where: { id: input.userId },
                  include: { tutor: true },
                })
              : await tx.user.findUniqueOrThrow({
                  where: { id: input.userId },
                  include: { tutor: true },
                });
          if (!target) {
            if (input.expectedProfileVersion !== undefined) staleConflict();
            throw new TRPCError({ code: "NOT_FOUND" });
          }
          assertCanMutateTargetUser({
            actorRole: actor.role,
            targetRole: target.role,
            action: "modify memberships for",
          });
          if (target.mergedIntoId || target.recoveryVoidedAt) {
            throw new TRPCError({
              code: "CONFLICT",
              message: "Retired or voided accounts cannot be modified.",
            });
          }
          if (target.suspendedAt) {
            throw new TRPCError({
              code: "CONFLICT",
              message:
                "Suspended accounts cannot change memberships. Reinstate the account first.",
            });
          }
          if (
            input.expectedProfileVersion !== undefined &&
            target.profileVersion !== input.expectedProfileVersion
          ) {
            staleConflict();
          }
          const value = input.membership;
          if ((target.role === "HEAD") !== (value.rank === "HEAD"))
            throw new TRPCError({
              code: "FORBIDDEN",
              message: "Use leadership transfer to change the Head.",
            });
          const role = value.viewer
            ? "VIEWER"
            : value.rank !== "NONE"
              ? value.rank
              : value.tutor
                ? "TUTOR"
                : value.crew
                  ? "CREW"
                  : "STUDENT";
          // Leave Viewer before assigning any capability; the database enforces exclusivity too.
          await ensureNameFallbackForRole(tx, target.id, role, {
            skipLock: true,
          });
          if (value.crew && target.crewStatus == null) {
            await assertFeatureEnabled(tx, "CREW");
            await requireSchoolParticipation(tx, target.id);
          }
          if (
            (value.tutee && !target.tuteeMember) ||
            (value.translator && !target.canTranslate)
          ) {
            await requireSchoolParticipation(tx, target.id);
          }
          const tutorChanged = accountMembership(target).tutor !== value.tutor;
          const deferSelfDemotion =
            target.id === actor.id && !["ADMIN", "HEAD"].includes(role);
          const changeTutorAccess = async () => {
            const { createCaller } = await import("../root");
            await createCaller({ ...ctx, db: ctx.db }).admin.setUserCanTutor({
              userId: target.id,
              canTutor: value.tutor,
            });
          };
          // Finish dependent writes while the self-editing Admin still has authority.
          // The final rank and badge changes remain one atomic transaction.
          if (deferSelfDemotion && tutorChanged) await changeTutorAccess();
          await tx.user.update({
            where: { id: target.id },
            data: {
              role,
              tuteeMember: value.tutee,
              tutorAccessRevoked: !value.tutor,
              canTranslate: value.translator,
              crewStatus: value.crew ? (target.crewStatus ?? "ACTIVE") : null,
            },
          });
          if (!deferSelfDemotion && tutorChanged) await changeTutorAccess();
          if (target.role !== role)
            await reconcileManagementReviewNotifications(tx);
          await recordAudit(
            {
              userId: ctx.session.user.id,
              userName: actor.name ?? actor.username ?? ctx.session.user.name,
              role: actor.role,
              operation: "admin.setMemberships",
              action: `Updated memberships for ${target.name ?? target.email}`,
              entity: "User",
              entityId: target.id,
              before: target,
              after: {
                id: target.id,
                role,
                tuteeMember: value.tutee,
                tutorAccessRevoked: !value.tutor,
                canTranslate: value.translator,
                crewStatus: value.crew ? (target.crewStatus ?? "ACTIVE") : null,
              },
              reason: input.reason,
            },
            tx,
          );
          return { ok: true };
        }),
      );
    }),

  /**
   * Transfer leadership (HEAD only). Demotes the current head to ADMIN and promotes the target
   * (an ADMIN or COORDINATOR) to HEAD, in one transaction — so there is always exactly one head
   * and the head can't accidentally leave the program leaderless.
   */
  transferHead: headProcedure
    .input(
      z.object({ userId: cuid, confirmPassword: z.string().min(1).max(1024) }),
    )
    .mutation(async ({ ctx, input }) => {
      if (input.userId === ctx.session.user.id) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "You are already the head.",
        });
      }
      const target = await ctx.db.user.findUniqueOrThrow({
        where: { id: input.userId },
        select: { id: true, role: true, name: true, email: true },
      });
      if (target.role !== "ADMIN" && target.role !== "COORDINATOR") {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Leadership can only pass to an admin or coordinator.",
        });
      }
      await inTransaction(ctx.db, async (tx) => {
        await lockUsernameNamespace(tx);
        await lockEntity(tx, "program:leadership");
        await lockAccountProfilesWithActors(tx, [
          ctx.session.user.id,
          target.id,
        ]);
        const actor = await activeManagementActor(
          tx,
          ctx.session.user.id,
          true,
          { prelocked: true, includePasswordHash: true },
        );
        await requireManagementPassword(actor, input.confirmPassword);
        const liveTarget = await tx.user.findUniqueOrThrow({
          where: { id: target.id },
        });
        if (
          !["ADMIN", "COORDINATOR"].includes(liveTarget.role) ||
          liveTarget.suspendedAt ||
          liveTarget.mergedIntoId ||
          liveTarget.recoveryVoidedAt
        )
          throw new TRPCError({
            code: "CONFLICT",
            message: "Leadership target changed. Review the current profile.",
          });
        await ensureNameFallbackForRole(tx, ctx.session.user.id, "ADMIN", {
          skipLock: true,
        });
        await ensureNameFallbackForRole(tx, target.id, "HEAD", {
          skipLock: true,
        });
        const demoted = await tx.user.updateMany({
          where: { id: ctx.session.user.id, role: "HEAD" },
          data: { role: "ADMIN" },
        });
        if (demoted.count !== 1) staleConflict();
        await tx.user.update({
          where: { id: target.id },
          data: { role: "HEAD" },
        });
        await reconcileManagementReviewNotifications(tx);
      });
      invalidateHomeCache();
      await recordAudit({
        userId: ctx.session.user.id,
        userName: ctx.session.user.name,
        action: `Transferred head leadership to ${target.name ?? target.email}`,
        entity: "User",
        entityId: target.id,
      });
      return { ok: true };
    }),

  /**
   * Delete a login account (Admin/Head, identity-confirmed). The linked Tutor record is NOT
   * deleted — the user's tutor link is dropped first so its username/class/history stay on the
   * roster. A fresh invitation is a separate account-creation decision, not deletion undo. The login's personal rows
   * (notifications, acks, verification codes, reset tokens) cascade away; authored content
   * (announcements, card reviews, policy edits) is detached (set-null), not lost. You cannot
   * delete yourself or another head — transfer leadership first.
   */
  previewDeleteUser: adminOnlyProcedure
    .input(z.object({ userId: cuid }))
    .query(({ ctx, input }) =>
      previewDeleteAccount(ctx.db, ctx.session.user.id, input.userId),
    ),

  deleteUser: adminOnlyProcedure
    .input(deleteAccountInput)
    .mutation(({ ctx, input }) =>
      deleteAccount(ctx.db, ctx.session.user.id, input),
    ),
  /** Assign (or unassign) a user as a translator — grants access to the /localization editor. */
  setUserCanTranslate: adminOnlyProcedure
    .input(
      z.object({
        userId: cuid,
        canTranslate: z.boolean(),
        expectedProfileVersion: z.number().int().nonnegative().optional(),
      }),
    )
    .mutation(async ({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        // Canonical two-phase lock order matching setUserRole/approval.decide so neither
        // leadership transfers nor self-modification can race or deadlock on User rows.
        await lockUsernameNamespace(tx);
        await lockEntity(tx, "program:leadership");
        await lockAccountProfilesWithActors(
          tx,
          [input.userId],
          [ctx.session.user.id],
        );
        const actor = await activeManagementActor(
          tx,
          ctx.session.user.id,
          false,
          { prelocked: true },
        );
        const target =
          input.expectedProfileVersion !== undefined
            ? await tx.user.findUnique({
                where: { id: input.userId },
                select: {
                  id: true,
                  role: true,
                  canTranslate: true,
                  profileVersion: true,
                  mergedIntoId: true,
                  recoveryVoidedAt: true,
                  suspendedAt: true,
                },
              })
            : await tx.user.findUniqueOrThrow({
                where: { id: input.userId },
                select: {
                  id: true,
                  role: true,
                  canTranslate: true,
                  profileVersion: true,
                  mergedIntoId: true,
                  recoveryVoidedAt: true,
                  suspendedAt: true,
                },
              });
        if (
          input.expectedProfileVersion !== undefined &&
          target?.profileVersion !== input.expectedProfileVersion
        ) {
          staleConflict();
        }
        if (!target) {
          throw new TRPCError({ code: "NOT_FOUND" });
        }
        assertCanMutateTargetUser({
          actorRole: actor.role,
          targetRole: target.role,
          action: "modify translator access for",
        });
        if (target.mergedIntoId || target.recoveryVoidedAt) {
          throw new TRPCError({
            code: "CONFLICT",
            message: "Retired or voided accounts cannot be modified.",
          });
        }
        if (target.suspendedAt) {
          throw new TRPCError({
            code: "CONFLICT",
            message:
              "Suspended accounts cannot change translator access. Reinstate the account first.",
          });
        }
        if (target.role === "VIEWER" && input.canTranslate)
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "Viewer cannot be a Translator.",
          });
        if (input.canTranslate && !target.canTranslate) {
          await requireSchoolParticipation(tx, target.id);
        }
        return tx.user.update({
          where: { id: input.userId },
          data: { canTranslate: input.canTranslate },
          select: { id: true, canTranslate: true },
        });
      }),
    ),

  /** Suspend a suspicious viewer (VIEWER) account: blocks access until reinstated; the user is
   *  notified and can appeal. Scoped to viewer accounts so it can't lock out staff. */
  suspendUser: adminProcedure
    .input(
      z.object({
        userId: cuid,
        reason: z.string().trim().max(1000).optional(),
        expectedProfileVersion: z.number().int().nonnegative().optional(),
      }),
    )
    .mutation(({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        await lockUsernameNamespace(tx);
        await lockEntity(tx, "program:leadership");
        await lockAccountProfilesWithActors(
          tx,
          [input.userId],
          [ctx.session.user.id],
        );
        const actor = await activeManagementActor(
          tx,
          ctx.session.user.id,
          false,
          { prelocked: true },
        );
        const target =
          input.expectedProfileVersion !== undefined
            ? await tx.user.findUnique({
                where: { id: input.userId },
                select: {
                  id: true,
                  role: true,
                  name: true,
                  profileVersion: true,
                  mergedIntoId: true,
                  recoveryVoidedAt: true,
                },
              })
            : await tx.user.findUniqueOrThrow({
                where: { id: input.userId },
                select: {
                  id: true,
                  role: true,
                  name: true,
                  profileVersion: true,
                  mergedIntoId: true,
                  recoveryVoidedAt: true,
                },
              });
        if (target?.mergedIntoId || target?.recoveryVoidedAt) {
          throw new TRPCError({
            code: "CONFLICT",
            message: "Cannot suspend a retired or recovery-voided account.",
          });
        }
        if (
          input.expectedProfileVersion !== undefined &&
          target?.profileVersion !== input.expectedProfileVersion
        ) {
          staleConflict();
        }
        if (!target) {
          throw new TRPCError({ code: "NOT_FOUND" });
        }
        if (target.role !== "VIEWER") {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "Only Viewer accounts can be suspended.",
          });
        }
        await tx.user.update({
          where: { id: target.id },
          data: {
            suspendedAt: new Date(),
            suspendedReason: input.reason?.trim() ? input.reason.trim() : null,
            // The DB trigger assigns OLD + 1 when the timestamp changes; the
            // explicit increment also fences a same-millisecond reason edit.
            refreshAuthorityRevision: { increment: 1 },
          },
        });
        await notifyUsers(
          [target.id],
          {
            ...notificationInAppEvent("account_suspended", undefined, {
              en: "Your viewer access is suspended. You can submit an appeal.",
              zh: "你的观察员权限已暂停，你可以提交申诉。",
            }),
            title: "Account suspended",
            body: "Your account access was suspended pending review. You can submit an appeal.",
            link: "/suspended",
          },
          tx,
        );
        await recordAudit(
          {
            userId: ctx.session.user.id,
            userName: actor.name ?? actor.username ?? ctx.session.user.name,
            role: actor.role,
            action: `Suspended viewer ${target.name ?? target.id}`,
            entity: "User",
            entityId: target.id,
            reason: input.reason?.trim() ? input.reason.trim() : undefined,
          },
          tx,
        );
        return { ok: true };
      }),
    ),

  /** Reinstate a suspended account (clears suspension, approves any pending appeal). */
  reinstateUser: adminProcedure
    .input(
      z.object({
        userId: cuid,
        reason: optionalReason,
        expectedProfileVersion: z.number().int().nonnegative().optional(),
      }),
    )
    .mutation(({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        await lockUsernameNamespace(tx);
        await lockEntity(tx, "program:leadership");
        await lockAccountProfilesWithActors(
          tx,
          [input.userId],
          [ctx.session.user.id],
        );
        const actor = await activeManagementActor(
          tx,
          ctx.session.user.id,
          false,
          { prelocked: true },
        );
        const target =
          input.expectedProfileVersion !== undefined
            ? await tx.user.findUnique({
                where: { id: input.userId },
                select: {
                  id: true,
                  profileVersion: true,
                  mergedIntoId: true,
                  recoveryVoidedAt: true,
                },
              })
            : await tx.user.findUniqueOrThrow({
                where: { id: input.userId },
                select: {
                  id: true,
                  profileVersion: true,
                  mergedIntoId: true,
                  recoveryVoidedAt: true,
                },
              });
        if (target?.mergedIntoId || target?.recoveryVoidedAt) {
          throw new TRPCError({
            code: "CONFLICT",
            message: "Cannot reinstate a retired or recovery-voided account.",
          });
        }
        if (
          input.expectedProfileVersion !== undefined &&
          target?.profileVersion !== input.expectedProfileVersion
        ) {
          staleConflict();
        }
        if (!target) {
          throw new TRPCError({ code: "NOT_FOUND" });
        }
        await tx.user.update({
          where: { id: input.userId },
          data: { suspendedAt: null, suspendedReason: null },
        });
        await tx.accountAppeal.updateMany({
          where: { userId: input.userId, state: "PENDING" },
          data: {
            state: "APPROVED",
            decidedByName:
              actor.name ?? actor.username ?? ctx.session.user.name,
            decidedAt: new Date(),
          },
        });
        await notifyUsers(
          [input.userId],
          {
            ...notificationInAppEvent("account_reinstated", undefined, {
              en: "Your account is active again.",
              zh: "你的账号已恢复使用。",
            }),
            title: "Account reinstated",
            body: "Your account access has been restored.",
            link: "/",
          },
          tx,
        );
        await recordAudit(
          {
            userId: ctx.session.user.id,
            userName: actor.name ?? actor.username ?? ctx.session.user.name,
            role: actor.role,
            action: "Reinstated a suspended account",
            entity: "User",
            entityId: input.userId,
            reason: input.reason,
          },
          tx,
        );
        return { ok: true };
      }),
    ),

  /** Pending reinstatement appeals from suspended users. */
  appeals: adminProcedure.query(({ ctx }) =>
    ctx.db.accountAppeal
      .findMany({
        where: { state: "PENDING" },
        orderBy: { createdAt: "asc" },
        select: {
          id: true,
          message: true,
          createdAt: true,
          user: {
            select: {
              id: true,
              name: true,
              username: true,
              affiliation: true,
              suspendedAt: true,
              suspendedReason: true,
              refreshAuthorityRevision: true,
            },
          },
        },
      })
      .then((rows) =>
        rows.map((r) => ({
          id: r.id,
          message: r.message,
          createdAt: r.createdAt,
          userId: r.user.id,
          name: r.user.name ?? r.user.username ?? "—",
          affiliation: r.user.affiliation,
          restriction: {
            suspendedAt: r.user.suspendedAt,
            reason: r.user.suspendedReason,
            authorityRevision: r.user.refreshAuthorityRevision,
          },
        })),
      ),
  ),

  /** Decide an appeal: APPROVE reinstates the account; DENY keeps it suspended. User notified. */
  decideAppeal: adminProcedure
    .input(accountAppealDecisionInput)
    .mutation(async ({ ctx, input }) => {
      const review = parseAccountAppealDecisionReview(input);
      return inTransaction(ctx.db, async (tx) => {
        // Canonical lock sequence inside lockAccountAppealDecisionReview:
        // username-namespace -> program:leadership -> account-profile:${target.userId}
        // -> sorted [target.userId, actorId] User locks -> AccountAppeal FOR UPDATE.
        const { appeal, account } = await lockAccountAppealDecisionReview(
          tx,
          review,
          ctx.session.user.id,
        );
        await activeManagementActor(tx, ctx.session.user.id, false, {
          prelocked: true,
        });
        // Approval reconciles legacy duplicate requests at the account boundary,
        // preserving each original and every already-terminal historical decision.
        const coResolvedAppealIds =
          input.action === "APPROVE"
            ? (
                await tx.accountAppeal.findMany({
                  where: { userId: appeal.userId, state: "PENDING" },
                  orderBy: { id: "asc" },
                  select: { id: true },
                })
              ).map((row) => row.id)
            : [appeal.id];
        if (!coResolvedAppealIds.includes(appeal.id))
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "This appeal is already decided.",
          });
        const accessRestored =
          input.action === "APPROVE" && !!account.suspendedAt;
        const decided = await tx.accountAppeal.updateMany({
          where: {
            id: { in: coResolvedAppealIds },
            userId: appeal.userId,
            state: "PENDING",
          },
          data: {
            state: input.action === "APPROVE" ? "APPROVED" : "DENIED",
            decidedByName: ctx.session.user.name,
            decidedAt: new Date(),
          },
        });
        if (decided.count !== coResolvedAppealIds.length)
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "This appeal is already decided.",
          });
        if (accessRestored) {
          await tx.user.update({
            where: { id: appeal.userId },
            data: { suspendedAt: null, suspendedReason: null },
          });
        }
        const submittedOn = programDateKey(
          appeal.createdAt,
          await getProgramTimeZone(tx),
        );
        const detail =
          input.action === "DENY"
            ? {
                en: `Your appeal from ${submittedOn} was declined. Your account stays suspended.`,
                zh: `你 ${submittedOn} 提交的申诉未通过，账号仍处于暂停状态。`,
              }
            : accessRestored
              ? {
                  en: `Your appeal from ${submittedOn} was approved with all pending account appeals. Your account is active again.`,
                  zh: `你 ${submittedOn} 提交的申诉及其他待处理账号申诉均已通过，账号已恢复使用。`,
                }
              : {
                  en: `Your appeal from ${submittedOn} was approved with all pending account appeals. Your account was already active and access did not change.`,
                  zh: `你 ${submittedOn} 提交的申诉及其他待处理账号申诉均已通过；你的账号原本已正常，权限未更改。`,
                };
        await notifyUsers(
          [appeal.userId],
          {
            title:
              input.action === "APPROVE"
                ? "Appeal approved"
                : "Appeal declined",
            ...notificationInAppEvent(
              input.action === "APPROVE"
                ? "account_appeal_approved"
                : "account_appeal_declined",
              undefined,
              detail,
            ),
            body:
              input.action === "APPROVE"
                ? accessRestored
                  ? "All pending account appeals were approved and account access was restored."
                  : "All pending account appeals were approved. Your account was already active; access was unchanged."
                : "Your appeal was declined; your account stays suspended.",
            link: input.action === "APPROVE" ? "/" : "/suspended",
          },
          tx,
        );
        await recordAudit(
          {
            userId: ctx.session.user.id,
            userName: ctx.session.user.name,
            action: `${input.action === "APPROVE" ? "Approved" : "Denied"} an account appeal`,
            entity: "AccountAppeal",
            entityId: appeal.id,
            effects: { coResolvedAppealIds, accessRestored },
          },
          tx,
        );
        return { ok: true, coResolvedAppealIds, accessRestored };
      });
    }),

  /**
   * Let an admin/coordinator also tutor: link the user to an (active) Tutor record so they get
   * a tutor area. Re-enables an existing linked/email-matched tutor, or creates one from their
   * name. Disabling revokes tutor access and archives the tutor, retaining the linked identity
   * and history. Re-enabling reactivates the same linked record.
   */
  setUserCanTutor: adminOnlyProcedure
    .input(
      z.object({
        userId: cuid,
        canTutor: z.boolean(),
        expectedProfileVersion: z.number().int().nonnegative().optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      return inTransaction(ctx.db, async (tx) => {
        // Canonical order: program:period (disabling tutoring requeues active-term tutees)
        // -> username-namespace -> account-profile:${targetId} -> sorted User rows.
        await lockEntity(tx, "program:period");
        await lockAccountProfilesWithActors(
          tx,
          [input.userId],
          [ctx.session.user.id],
        );
        const actor = await activeManagementActor(
          tx,
          ctx.session.user.id,
          false,
          { prelocked: true },
        );
        const user =
          input.expectedProfileVersion !== undefined
            ? await tx.user.findUnique({
                where: { id: input.userId },
                select: {
                  id: true,
                  name: true,
                  firstName: true,
                  lastName: true,
                  legacyName: true,
                  email: true,
                  tutorId: true,
                  role: true,
                  username: true,
                  profileVersion: true,
                  mergedIntoId: true,
                  recoveryVoidedAt: true,
                  suspendedAt: true,
                },
              })
            : await tx.user.findUniqueOrThrow({
                where: { id: input.userId },
                select: {
                  id: true,
                  name: true,
                  firstName: true,
                  lastName: true,
                  legacyName: true,
                  email: true,
                  tutorId: true,
                  role: true,
                  username: true,
                  profileVersion: true,
                  mergedIntoId: true,
                  recoveryVoidedAt: true,
                  suspendedAt: true,
                },
              });
        if (
          input.expectedProfileVersion !== undefined &&
          user?.profileVersion !== input.expectedProfileVersion
        ) {
          staleConflict();
        }
        if (!user) {
          throw new TRPCError({ code: "NOT_FOUND" });
        }
        assertCanMutateTargetUser({
          actorRole: actor.role,
          targetRole: user.role,
          action: "modify tutor access for",
        });
        if (user.mergedIntoId || user.recoveryVoidedAt) {
          throw new TRPCError({
            code: "CONFLICT",
            message: "Retired or voided accounts cannot be modified.",
          });
        }
        if (user.suspendedAt) {
          throw new TRPCError({
            code: "CONFLICT",
            message:
              "Suspended accounts cannot change tutor access. Reinstate the account first.",
          });
        }

        if (input.canTutor) await requireSchoolParticipation(tx, user.id);
        if (user.role === "VIEWER" && input.canTutor)
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "Viewer cannot be a Tutor.",
          });
        if (!input.canTutor) {
          // Acquire scheduling/participant locks in canonical DAG order
          // (planned-room-schedule -> session-planning -> tutor:<id> -> sorted tutee:*)
          // BEFORE updating Tutor so we never invert Tutor UPDATE -> session-planning.
          const requeueScope = user.tutorId
            ? await lockTutorActiveTermRequeue(tx, user.tutorId)
            : null;
          await tx.user.update({
            where: { id: user.id },
            data: { tutorAccessRevoked: true },
          });
          // Archive the tutor but KEEP the link, so the account keeps its other attributes
          // (username, class, history) and the toggle is cleanly reversible. Re-enabling
          // reactivates the same record. (Tutor-area access is denied while ARCHIVED — see the
          // gate in (tutor)/layout.tsx.)
          if (user.tutorId && requeueScope) {
            await tx.tutor.update({
              where: { id: user.tutorId },
              data: { status: "ARCHIVED" },
            });
            // Don't strand their tutees — re-queue them for reassignment (the chain's inverse).
            await executeTutorActiveTermRequeue(tx, requeueScope);
          }
          return { ok: true, linked: false };
        }

        // Enabling: reuse the already-linked tutor, else an unowned/same-owner email-matched
        // tutor (enforcing the same ownership & consolidation boundaries as resolveTutorLink),
        // else create a fresh one from the user's display name.
        const normalizedEmail =
          typeof user.email === "string" && user.email.trim().length > 0
            ? user.email.trim().toLowerCase()
            : null;
        let existing: { id: string } | null = user.tutorId
          ? await tx.tutor.findUnique({
              where: { id: user.tutorId },
              select: { id: true },
            })
          : null;
        if (!existing && normalizedEmail) {
          const emailMatches = await tx.tutor.findMany({
            where: {
              email: { equals: normalizedEmail, mode: "insensitive" },
            },
            select: {
              id: true,
              user: { select: { id: true } },
              retainedOwner: { select: { userId: true } },
            },
          });
          if (emailMatches.length > 1) {
            throw new TRPCError({
              code: "CONFLICT",
              message:
                "Multiple tutor records match this email. Review or combine records before enabling tutoring.",
            });
          }
          const emailMatched = emailMatches[0];
          if (emailMatched) {
            const blocker = await checkTutorEmailClaim(
              tx,
              user.id,
              emailMatched,
            );
            if (blocker === "SCHOOL_HOURS_ACCOUNT_KEY_CONFLICT") {
              throw new TRPCError({
                code: "CONFLICT",
                message:
                  "This account and tutor record have different school service-hours identifiers. Resolve their school-hours account mapping before enabling tutoring.",
              });
            }
            if (blocker) {
              throw new TRPCError({
                code: "CONFLICT",
                message:
                  "An existing tutor record with this email belongs to another owner or an active consolidation. Review or combine records before enabling tutoring.",
              });
            }
            existing = { id: emailMatched.id };
          }
        }

        let tutorId: string;
        if (existing) {
          await requireParticipantSourceParticipation(tx, "TUTOR", existing.id);
          await preserveHistoricalAcademics(tx, "TUTOR", existing.id);
          await tx.tutor.update({
            where: { id: existing.id },
            data: { status: "ACTIVE" },
          });
          tutorId = existing.id;
        } else {
          // Split only a legacy string for a username suggestion. Explicit identity
          // fields are mirrored by updateAccountProfile below.
          const { firstName, lastName } = user.firstName
            ? { firstName: user.firstName, lastName: user.lastName ?? "" }
            : splitDisplayName(user.legacyName ?? user.name ?? user.email);
          const englishName = user.name ?? user.email;
          const usernameBase = lastName
            ? defaultUsername(firstName, lastName)
            : firstName;
          const username = await canonicalUsername(tx, usernameBase, {
            excludeUserId: user.id,
            userUsername: user.username,
          });
          const created = await tx.tutor.create({
            data: {
              firstName: user.firstName,
              lastName: user.lastName,
              englishName,
              username,
              email: normalizedEmail,
              status: "ACTIVE",
            },
            select: { id: true },
          });
          tutorId = created.id;
        }
        await tx.user.update({
          where: { id: user.id },
          data: { tutorId, tutorAccessRevoked: false },
        });
        await initializeAccountAcademics(tx, user.id, { skipLock: true });
        await updateAccountProfile(tx, user.id, {}, { skipLock: true });
        // Guarantee the account carries a username (mirrors the linked tutor if it had none).
        await ensureUserUsername(user.id, tx, { skipLock: true });
        return { ok: true, linked: true };
      });
    }),

  // --------------------------------------------------------------------------
  // Policy documents (editable handbooks)
  // --------------------------------------------------------------------------
  // Every stored policy version (one row per slug + locale); the page groups them by slug
  // and offers a per-language tab (the default `en` copy is the fallback).
  policies: viewerProcedure.query(({ ctx }) =>
    ctx.db.policyDocument.findMany({
      orderBy: [{ slug: "asc" }, { locale: "asc" }],
      select: {
        id: true,
        slug: true,
        locale: true,
        title: true,
        body: true,
        version: true,
        updatedAt: true,
        updatedBy: { select: { name: true, email: true } },
      },
    }),
  ),

  // Save a policy version for a (slug, locale) — creating the language version if it's the
  // first time that translation is edited.
  upsertPolicy: adminProcedure
    .input(
      z.object({
        slug: policySlugSchema,
        locale: z.string().trim().min(1).max(10),
        title: z.string().trim().min(1).max(200),
        version: z.string().trim().max(40).nullable().optional(),
        body: policyBodySchema,
        expectedUpdatedAt: expectedUpdatedAt.nullable().optional(),
      }),
    )
    .mutation(async ({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        // Canonical lock order: username-namespace -> User FOR SHARE -> policy:<slug>.
        await lockUsernameNamespace(tx);
        const actor = await activeManagementActor(tx, ctx.session.user.id);
        await lockPolicy(tx, input.slug);
        const locale = await requireTranslationLocale(tx, input.locale);
        const version = input.version?.trim() ? input.version.trim() : null;
        // Snapshot the outgoing version into the archive before overwriting it (only when it
        // actually changes), so admins can review earlier copies.
        const existing = await tx.policyDocument.findUnique({
          where: { slug_locale: { slug: input.slug, locale } },
          select: { title: true, body: true, version: true, updatedAt: true },
        });
        if (input.expectedUpdatedAt !== undefined) {
          const liveTime = existing ? existing.updatedAt.getTime() : null;
          const expectedTime = input.expectedUpdatedAt
            ? input.expectedUpdatedAt.getTime()
            : null;
          if (liveTime !== expectedTime) staleConflict();
        }
        if (
          existing &&
          (existing.body !== input.body ||
            existing.title !== input.title ||
            (existing.version ?? null) !== version)
        ) {
          await tx.policyArchive.create({
            data: {
              slug: input.slug,
              locale,
              title: existing.title,
              body: existing.body,
              version: existing.version,
              archivedByName: actor.name ?? actor.username ?? null,
            },
          });
        }
        return tx.policyDocument.upsert({
          where: { slug_locale: { slug: input.slug, locale } },
          update: {
            title: input.title,
            version,
            body: input.body,
            updatedById: actor.id,
          },
          create: {
            slug: input.slug,
            locale,
            title: input.title,
            version,
            body: input.body,
            updatedById: actor.id,
          },
        });
      }),
    ),

  /**
   * Remove one language version of a policy (cannot remove the default `en` copy, which is the
   * fallback shown when a translation is missing). Snapshots into the archive first, so it's
   * recoverable from version history.
   */
  deletePolicyLocale: adminProcedure
    .input(
      z.object({
        slug: policySlugSchema,
        locale: z.string().trim().min(1).max(10),
        expectedUpdatedAt: expectedUpdatedAt.nullable().optional(),
      }),
    )
    .mutation(({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        // Canonical lock order: username-namespace -> User FOR SHARE -> policy:<slug>.
        await lockUsernameNamespace(tx);
        const actor = await activeManagementActor(tx, ctx.session.user.id);
        // Consent snapshots and edits share a lock across locales.
        await lockPolicy(tx, input.slug);
        if (input.locale === DEFAULT_POLICY_LOCALE) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "The default language can't be removed.",
          });
        }
        const existing = await tx.policyDocument.findUnique({
          where: { slug_locale: { slug: input.slug, locale: input.locale } },
          select: { title: true, body: true, version: true, updatedAt: true },
        });
        if (input.expectedUpdatedAt !== undefined) {
          const liveTime = existing ? existing.updatedAt.getTime() : null;
          const expectedTime = input.expectedUpdatedAt
            ? input.expectedUpdatedAt.getTime()
            : null;
          if (liveTime !== expectedTime) staleConflict();
        }
        if (!existing) return { ok: true };
        await tx.policyArchive.create({
          data: {
            slug: input.slug,
            locale: input.locale,
            title: existing.title,
            body: existing.body,
            version: existing.version,
            archivedByName: actor.name ?? actor.username ?? null,
          },
        });
        await tx.policyDocument.delete({
          where: { slug_locale: { slug: input.slug, locale: input.locale } },
        });
        return { ok: true };
      }),
    ),

  /** Archived (superseded) policy versions, newest first — for the version-history viewer. */
  policyArchives: viewerProcedure.query(({ ctx }) =>
    ctx.db.policyArchive.findMany({
      orderBy: { archivedAt: "desc" },
      select: {
        id: true,
        slug: true,
        locale: true,
        title: true,
        body: true,
        version: true,
        archivedByName: true,
        archivedAt: true,
      },
    }),
  ),

  // --------------------------------------------------------------------------
  // Announcements (broadcast to tutors)
  // --------------------------------------------------------------------------
  announcements: viewerProcedure.query(({ ctx }) =>
    ctx.db.announcement.findMany({
      orderBy: [{ active: "desc" }, { pinned: "desc" }, { createdAt: "desc" }],
      select: {
        id: true,
        title: true,
        body: true,
        pinned: true,
        active: true,
        createdAt: true,
        createdBy: { select: { name: true } },
        audienceRestricted: true,
        recipientTutorIds: true,
        _count: { select: { acks: true } },
      },
    }),
  ),

  announcementCandidates: viewerProcedure.query(({ ctx }) =>
    announcementCandidates(ctx.db),
  ),

  createAnnouncement: adminProcedure
    .input(
      z.object({
        title: z.string().trim().min(1).max(200),
        body: z.string().trim().min(1).max(5000),
        pinned: z.boolean().default(false),
        // Parse an omitted audience through its nested defaults; Zod 4's
        // default({}) would return the unparsed empty object immediately.
        audience: announcementAudienceSchema.prefault({}),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      // Resolve once at publication (or approval execution). Subsequent roster changes never
      // broaden readership. Tutor identities never match by mutable names or email addresses.
      return inTransaction(ctx.db, async (tx) => {
        await lockEntity(tx, "program:period");
        await lockUsernameNamespace(tx);
        const actor = await activeManagementActor(tx, ctx.session.user.id);
        await lockEntity(tx, "announcements");
        const candidates = await announcementCandidates(tx);
        const knownIds = new Set(candidates.map((candidate) => candidate.id));
        if (
          [
            ...input.audience.includeTutorIds,
            ...input.audience.excludeTutorIds,
          ].some((id) => !knownIds.has(id))
        ) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message:
              "A selected tutor no longer exists. Refresh the recipients.",
          });
        }
        if (
          input.audience.mode === "filtered" &&
          input.audience.assignment !== "any" &&
          !(await tx.term.findFirst({
            where: { active: true },
            select: { id: true },
          }))
        ) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: "Set an active term before filtering tutor assignments.",
          });
        }
        const recipientTutorIds = selectAnnouncementRecipients(
          candidates,
          input.audience,
        ).map((candidate) => candidate.id);
        if (!recipientTutorIds.length)
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "Select at least one announcement recipient.",
          });
        const announcement = await tx.announcement.create({
          data: {
            title: input.title,
            body: input.body,
            pinned: input.pinned,
            createdById: actor.id,
            audienceRestricted: true,
            recipientTutorIds,
          },
        });
        // Notification bodies are private too. Management retains oversight; unrelated,
        // suspended, merged, voided, departed, revoked, or inactive accounts never receive
        // the announcement body or an inaccessible link.
        const notDeparted = {
          OR: [{ schoolDeparture: null }, { schoolDeparture: { reason: null } }],
        };
        const users = await tx.user.findMany({
          where: {
            id: { not: actor.id },
            suspendedAt: null,
            mergedIntoId: null,
            recoveryVoidedAt: null,
            AND: [
              notDeparted,
              {
                OR: [
                  {
                    tutorId: { in: recipientTutorIds },
                    role: { not: "VIEWER" },
                    tutorAccessRevoked: false,
                    tutor: { status: "ACTIVE" },
                  },
                  {
                    role: { in: ["HEAD", "ADMIN", "COORDINATOR", "VIEWER"] },
                  },
                ],
              },
            ],
          },
          select: {
            id: true,
            role: true,
            tutorId: true,
            tutorAccessRevoked: true,
            suspendedAt: true,
            mergedIntoId: true,
            recoveryVoidedAt: true,
            schoolDeparture: { select: { reason: true } },
            tutor: { select: { status: true } },
          },
        });
        const recipientSet = new Set(recipientTutorIds);
        const tutorRecipientIds: string[] = [];
        const managementRecipientIds: string[] = [];
        for (const u of users) {
          if (
            u.tutorId &&
            recipientSet.has(u.tutorId) &&
            canReceiveAnnouncementNotice(u, "/dashboard")
          ) {
            tutorRecipientIds.push(u.id);
          } else if (canReceiveAnnouncementNotice(u, "/admin/announcements")) {
            managementRecipientIds.push(u.id);
          }
        }
        const body = input.body;
        const title = `📣 ${input.title}`;
        await Promise.all([
          notifyUsers(
            tutorRecipientIds,
            {
              title,
              body,
              link: "/dashboard",
              ...notificationInAppEvent(
                "announcement_published",
                {
                  announcementTitle: input.title,
                  announcementAction: "published",
                },
                {
                  en: `New announcement: “${input.title}”.`,
                  zh: `新公告：“${input.title}”。`,
                },
              ),
            },
            tx,
          ),
          notifyUsers(
            managementRecipientIds,
            {
              title,
              body,
              link: "/admin/announcements",
              ...notificationInAppEvent(
                "announcement_published",
                {
                  announcementTitle: input.title,
                  announcementAction: "published",
                },
                {
                  en: `New announcement: “${input.title}”.`,
                  zh: `新公告：“${input.title}”。`,
                },
              ),
            },
            tx,
          ),
        ]);
        return announcement;
      });
    }),

  updateAnnouncement: adminProcedure
    .input(
      z.object({
        id: cuid,
        title: z.string().trim().min(1).max(200).optional(),
        body: z.string().trim().min(1).max(5000).optional(),
        pinned: z.boolean().optional(),
        active: z.boolean().optional(),
        expectedAnnouncement: z
          .object({
            title: z.string(),
            body: z.string(),
            pinned: z.boolean(),
            active: z.boolean(),
          })
          .optional(),
      }),
    )
    .mutation(({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        await lockUsernameNamespace(tx);
        await activeManagementActor(tx, ctx.session.user.id);
        await lockEntity(tx, "announcements");
        const { id, expectedAnnouncement, ...rest } = input;
        if (expectedAnnouncement) {
          const existing = await tx.announcement.findUnique({
            where: { id },
            select: { title: true, body: true, pinned: true, active: true },
          });
          if (!existing) {
            throw new TRPCError({ code: "NOT_FOUND" });
          }
          if (
            existing.title !== expectedAnnouncement.title ||
            existing.body !== expectedAnnouncement.body ||
            existing.pinned !== expectedAnnouncement.pinned ||
            existing.active !== expectedAnnouncement.active
          ) {
            throw new TRPCError({
              code: "CONFLICT",
              message: "This announcement changed. Reload before saving.",
            });
          }
        }
        return tx.announcement.update({ where: { id }, data: rest });
      }),
    ),

  deleteAnnouncement: adminProcedure
    .input(z.object({ id: cuid }))
    .mutation(async ({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        await lockUsernameNamespace(tx);
        const actor = await activeManagementActor(tx, ctx.session.user.id);
        await lockEntity(tx, "announcements");
        const a = await tx.announcement.findUniqueOrThrow({
          where: { id: input.id },
          select: {
            id: true,
            title: true,
            body: true,
            pinned: true,
            active: true,
            createdById: true,
            createdAt: true,
            acks: { select: { userId: true, ackedAt: true } },
            audienceRestricted: true,
            recipientTutorIds: true,
          },
        });
        const deleted = await tx.announcement.delete({
          where: { id: input.id },
        });
        await recordAudit(
          {
            userId: actor.id,
            userName: actor.name ?? actor.username ?? ctx.session.user.name,
            role: actor.role,
            action: `Deleted announcement "${a.title}"`,
            entity: "Announcement",
            entityId: a.id,
            undo: {
              kind: "announcement.restore",
              payload: {
                ...a,
                createdAt: a.createdAt.toISOString(),
                acks: a.acks.map((r) => ({
                  ...r,
                  ackedAt: r.ackedAt.toISOString(),
                })),
              },
            },
          },
          tx,
        );
        return deleted;
      }),
    ),

  // --------------------------------------------------------------------------
  // Disciplinary cards (team recheck of yellow/red cards)
  // --------------------------------------------------------------------------
  disciplinaryCards: viewerProcedure.query(async ({ ctx }) => {
    const isViewer = ctx.portalAccess.maskManagementData;
    const cards = await ctx.db.disciplinaryCard.findMany({
      orderBy: [{ reviewStatus: "asc" }, { createdAt: "desc" }],
      select: {
        id: true,
        color: true,
        source: true,
        reason: true,
        reviewStatus: true,
        reviewNote: true,
        createdAt: true,
        updatedAt: true,
        tutee: { select: { id: true, englishName: true } },
        issuedByTutor: { select: { englishName: true } },
        session: { select: { date: true } },
      },
    });
    // Withhold the card reason + staff review note free-text from VIEWER.
    return isViewer
      ? cards.map((c) => ({ ...c, reason: null, reviewNote: null }))
      : cards;
  }),

  reviewCard: adminProcedure
    .input(cardReviewInput)
    .mutation(({ ctx, input }) => reviewCard(ctx.db, input, ctx.session.user)),

  // --------------------------------------------------------------------------
  // Audit log + undo
  // --------------------------------------------------------------------------
  auditLog: viewerProcedure
    .input(auditFilters.optional())
    .query(async ({ ctx, input }) => {
      const allowSupervision =
        canViewSupervisionAudit(ctx.session.role) &&
        !ctx.portalAccess.maskManagementData;
      const rows = await ctx.db.auditLog.findMany({
        where: scopeAuditLogWhere(
          auditWhere(input, ctx.portalAccess.maskManagementData),
          allowSupervision,
        ),
        select: AUDIT_LOG_SUMMARY_SELECT,
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: 100,
        ...(input?.cursor ? { cursor: { id: input.cursor }, skip: 1 } : {}),
      });
      return allowSupervision
        ? rows
        : rows.filter((row) => !isSupervisionAuditEntry(row));
    }),

  auditLogPage: viewerProcedure
    .input(auditFilters.optional())
    .query(async ({ ctx, input }) => {
      const allowSupervision =
        canViewSupervisionAudit(ctx.session.role) &&
        !ctx.portalAccess.maskManagementData;
      const rows = await ctx.db.auditLog.findMany({
        where: scopeAuditLogWhere(
          auditWhere(input, ctx.portalAccess.maskManagementData),
          allowSupervision,
        ),
        select: AUDIT_LOG_SUMMARY_SELECT,
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: 101,
        ...(input?.cursor ? { cursor: { id: input.cursor }, skip: 1 } : {}),
      });
      const visible = allowSupervision
        ? rows
        : rows.filter((row) => !isSupervisionAuditEntry(row));
      return {
        entries: visible.slice(0, 100),
        hasMore: visible.length > 100,
      };
    }),

  auditLogDetail: adminProcedure
    .input(z.object({ id: cuid }))
    .query(async ({ ctx, input }) => {
      // Read immutable event evidence on demand. Executable undo instructions and
      // current entity/account joins are intentionally outside this read contract.
      const entry = await ctx.db.auditLog.findUnique({
        where: { id: input.id },
        select: {
          ...AUDIT_LOG_SUMMARY_SELECT,
          details: true,
        },
      });
      if (!entry)
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Audit entry not found.",
        });
      if (
        isSupervisionAuditEntry(entry) &&
        !canViewSupervisionAudit(ctx.session.role)
      ) {
        throw new TRPCError({
          code: "FORBIDDEN",
          message:
            "Message supervision audit evidence is restricted to Admin and Head.",
        });
      }
      return entry;
    }),

  auditFilterOptions: viewerProcedure.query(async ({ ctx }) => {
    const allowSupervision =
      canViewSupervisionAudit(ctx.session.role) &&
      !ctx.portalAccess.maskManagementData;
    const baseScope = scopeAuditLogWhere({}, allowSupervision);
    const [historical, operations, entities] = await Promise.all([
      ctx.db.auditLog.findMany({
        ...(allowSupervision ? {} : { where: baseScope }),
        distinct: ["userId"],
        select: { userId: true, userName: true },
        orderBy: { createdAt: "desc" },
      }),
      ctx.db.auditLog.findMany({
        distinct: ["operation"],
        select: { operation: true },
        where: scopeAuditLogWhere(
          { operation: { not: null } },
          allowSupervision,
        ),
        orderBy: { operation: "asc" },
      }),
      ctx.db.auditLog.findMany({
        ...(allowSupervision ? {} : { where: baseScope }),
        distinct: ["entity"],
        select: { entity: true },
        orderBy: { entity: "asc" },
      }),
    ]);
    let users: { id: string; name: string | null; username: string | null }[];
    if (ctx.portalAccess.maskManagementData) {
      // Masked observers must not enumerate the full User table; only resolve
      // accounts actually referenced in visible AuditLog entries.
      const actorIds = [
        ...new Set(
          historical.flatMap((entry) => (entry.userId ? [entry.userId] : [])),
        ),
      ];
      users = actorIds.length
        ? await ctx.db.user.findMany({
            where: { id: { in: actorIds } },
            select: { id: true, name: true, username: true },
            orderBy: { name: "asc" },
          })
        : [];
    } else {
      users = await ctx.db.user.findMany({
        select: { id: true, name: true, username: true },
        orderBy: { name: "asc" },
      });
    }
    return {
      users: auditActors(users, historical),
      operations: operations.flatMap((o) =>
        o.operation &&
        (allowSupervision ||
          !isSupervisionAuditEntry({ operation: o.operation }))
          ? [o.operation]
          : [],
      ),
      entities: entities
        .map((e) => e.entity)
        .filter(
          (entity) => allowSupervision || !isSupervisionAuditEntry({ entity }),
        ),
    };
  }),

  undoAudit: adminProcedure
    .input(z.object({ id: cuid }))
    .mutation(({ ctx, input }) =>
      executeUndoAudit(ctx.db, input.id, {
        id: ctx.session.user.id,
        name: ctx.session.user.name,
        role: ctx.session.role,
      }),
    ),
});
import { accountHistoryIds } from "~/server/account-history";
