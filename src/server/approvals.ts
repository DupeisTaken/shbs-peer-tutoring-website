import { enforceAssignmentQualification } from "./assignment-qualification";
import { slotEditChangesRecordedAttendance } from "~/lib/attendance-submission";
import { approvalNotificationDetail } from "~/lib/approval-notification-detail";
import { notificationInAppEvent } from "~/lib/notification-details";
import { discretionarySignupChange } from "./student-signup-management";
import { createHash } from "node:crypto";
import { TRPCError, type AnyTRPCProcedure } from "@trpc/server";
import type { Session } from "next-auth";
import superjson from "superjson";
import { z } from "zod";
import { Prisma, ProgramFeatureKey } from "../../generated/prisma";
import { accountMembership } from "~/lib/account-membership";
import {
  APPROVAL_OPERATIONS,
  APPROVAL_POLICY_VERSION,
  classifyApproval,
  type ApprovalAuthority,
  humanizeOperation,
  proposalConfirmation,
} from "~/lib/approval-policy";
import { validateInterviewDecision } from "./interviews";
import {
  inspectInterviewCompletionReview,
  interviewCompletionInput,
  reviewInterviewCompletion,
} from "./interview-hours";
import {
  assertAdjustmentDeletionAllowed,
  lockAdjustmentDeletion,
} from "./interview-adjustment-source";
import { validateRoomBlockProposal } from "./room-block-proposals";
import {
  historicalApplyInput,
  lockHistoricalCorrections,
  previewHistoricalCorrectionsInTransaction,
  verifyHistoricalPreview,
} from "./historical-academics";
import { db } from "./db";
import { databaseScope } from "./db-scope";
import { ABOUT_CUSTOM_MODE_KEY, ABOUT_PAGE_SLUG } from "~/lib/about-content";
import { pageOwnerKey } from "./home/pages";
import { managementReviewers } from "./notifications/create";
import { checkpointAdapterRequiresHead } from "./recovery/checkpoint-contract";
import {
  hasActiveTransactionScope,
  inTransaction,
  lockEntity,
  type DomainDb,
  type TransactionDb,
} from "./transactions";
import { announcementCandidates } from "./announcement-recipients";
import { lockUsernameNamespace } from "./auth/username-namespace";
import { retryUsernameSnapshot } from "./auth/username-snapshot";
import { DEFAULT_FEATURES } from "./program/features";
import {
  PERIOD_END_DATE_BEFORE_START_MESSAGE,
  PERIOD_END_DATE_CONFLICT_MESSAGE,
  termDateKey,
} from "~/lib/period-end-date";
import { getProgramTimeZone } from "./program/time-zone";
import {
  schoolCalendarWrite,
  schoolCalendarHoliday,
  schoolCalendarHolidayUpdate,
  schoolCalendarHolidayReset,
  schoolCalendarHolidayUnionDates,
  schoolCalendarReset,
} from "~/lib/school-calendar";
import { schoolHoursLock, validateSchoolHoursSettings } from "./school-hours";
import { schoolHoursSettingsInput } from "./school-hours-input";
import { captureReviewReferences } from "./approval-reference-capture";
import {
  applicationIdentityCorrectionInput,
  validateApplicationIdentityCorrection,
} from "./tutors/application-identity";
import {
  announcementAudienceSchema,
  selectAnnouncementRecipients,
} from "~/lib/announcement-recipients";
import {
  nextRecruitmentRefreshEvidenceSchema,
  prepareNextRecruitmentSchema,
} from "~/lib/next-recruitment";
import { DEFAULT_TIME_ZONE } from "~/i18n/config";
import { ALL_GRADES, profilePolicySchema } from "~/lib/profile-policy";
import { canonicalOfferedGrades } from "./program/profile-policy";
import {
  SIGNUP_FIELDS,
  signupFormSchema,
  signupSettings,
} from "~/lib/signup-fields";
import { tuteeContactConfig } from "~/lib/signup-contact-config";
import { staleConflict } from "./concurrency";
import {
  assertNextRecruitmentActor,
  lockNextRecruitment,
  validateNextRecruitmentRefresh,
  validateNextRecruitmentWrite,
} from "./program/next-recruitment";
import {
  scheduleRefreshInput,
  cancelRefreshInput,
  validateScheduleRefresh,
  validateCancelRefresh,
} from "./program/scheduled-refresh";

export class ApprovalQueued extends Error {
  constructor(public readonly approvalId: string) {
    super("Submitted for admin approval. No live changes have been applied.");
  }
}

/** Wrapper that shields deliberate domain TRPCErrors (e.g., CONFLICT from
 * interviewManagement.complete) from retryUsernameSnapshot's cause walk. */
class NonRetryableProposalError extends Error {
  constructor(readonly error: TRPCError) {
    super(error.message);
    this.name = "NonRetryableProposalError";
  }
}

/** Acquire canonical two-phase tutee review and entity locks across
 * `[tuteeId, executionId, ...activeCoTuteeIds]` (Phase 1 ascending `(email, id, tuteeId)`
 * `student-survey:*` + `StudentSurvey FOR UPDATE`; Phase 2 ascending `tuteeId` uniform
 * `tutee:*` + `Tutee FOR UPDATE`), matching `lockParticipantDomain`, `correctCardReview`,
 * and `student.decideAppeal` so neither queue capture nor approval replay inverts the DAG. */
async function lockTuteeScopeInCanonicalOrder(
  client: TransactionDb,
  tuteeId: string,
) {
  const { lockTuteeReviewsInOrder, resolveActivePairingCoTuteeIds } =
    await import("./request-review");
  const scopeIds = new Set<string>([tuteeId]);
  if (typeof client.participantConsolidation?.findUnique === "function") {
    const { executionParticipantId } = await import("./participant-execution");
    scopeIds.add(await executionParticipantId(client, "TUTEE", tuteeId));
  }
  for (const coId of await resolveActivePairingCoTuteeIds(client, [
    ...scopeIds,
  ])) {
    scopeIds.add(coId);
  }
  await lockTuteeReviewsInOrder(client, [...scopeIds]);
}

/** A slot's submitted attendance can include merged siblings now linked elsewhere. */
async function slotAttendance(client: TransactionDb, slotId: string) {
  const linked = await client.session.findMany({
    where: { timeSlotId: slotId },
    select: { id: true, mergeGroupId: true },
  });
  const blockIds = [
    ...new Set(linked.map((session) => session.mergeGroupId ?? session.id)),
  ];
  return blockIds.length
    ? client.session.findMany({
        where: {
          OR: [{ id: { in: blockIds } }, { mergeGroupId: { in: blockIds } }],
        },
        select: {
          id: true,
          mergeGroupId: true,
          tutorId: true,
          startMin: true,
          endMin: true,
          shFactor: true,
          shCount: true,
          flags: {
            select: {
              state: true,
              expected: true,
              observed: true,
            },
          },
        },
        orderBy: { id: "asc" },
      })
    : [];
}

const PRISMA_TX_SCOPE_SYMBOL = Symbol.for(
  "prisma.client.transaction.scope_context",
);

/** Catalogue mutations whose approval authority depends on whether archived records are restored. */
export const CATALOGUE_AUTHORITY_OPERATIONS = new Set([
  "admin.updateSubject",
  "admin.batchUpdateSubjects",
  "admin.updateSubjectLevel",
  "admin.saveCourseGroup",
]);

export async function proposalAuthority(
  client: DomainDb,
  operation: string,
  value: unknown,
  options?: { lock?: boolean; prelockedNamespace?: boolean },
) {
  const input =
    value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  if (operation === "recovery.restoreCheckpoint") {
    const parsedCheckpointId = z
      .string()
      .min(1)
      .max(200)
      .safeParse(input.checkpointId);
    if (!parsedCheckpointId.success) {
      // Fail closed before RBAC/Zod: non-admins get FORBIDDEN, ADMIN/HEAD reach
      // Zod validation without a pre-RBAC 500 ZodError.
      return classifyApproval(operation, value, {
        checkpointRequiresHead: true,
      });
    }
    const checkpoint =
      typeof client.recoveryCheckpoint.findUnique === "function"
        ? await client.recoveryCheckpoint.findUnique({
            where: { id: parsedCheckpointId.data },
            select: { adapter: true },
          })
        : await client.recoveryCheckpoint
            .findUniqueOrThrow({
              where: { id: parsedCheckpointId.data },
              select: { adapter: true },
            })
            .catch(() => null);
    return classifyApproval(operation, value, {
      // Missing, PROGRAM_REFRESH, or unknown checkpoint adapters fail closed to
      // Head-only authority so non-admins get FORBIDDEN (no existence oracle),
      // ADMIN/HEAD reach validation/NOT_FOUND, and approval.decide never
      // downgrades a deleted or unrecognized checkpoint adapter.
      checkpointRequiresHead: checkpointAdapterRequiresHead(
        checkpoint?.adapter,
      ),
    });
  }
  // A generic reversal cannot sever a live interview's source ledger. Keep this
  // inspection read-only; queue admission and application retain their own locks.
  if (operation === "admin.deleteAdjustment" && typeof input.id === "string")
    await assertAdjustmentDeletionAllowed(client, input.id);
  // Reading an exact completion receipt makes no live change. Admin lost-response
  // retries and Coordinator retries after review must not create correction proposals.
  // The API rechecks this classification under the application's review lock.
  if (
    operation === "interviewManagement.complete" &&
    (await inspectInterviewCompletionReview(client, value)) === "EXACT_RECEIPT"
  )
    return {
      category: "DAILY_OPERATION",
      directRoles: ["COORDINATOR", "ADMIN", "HEAD"],
      requesterRoles: ["COORDINATOR", "ADMIN", "HEAD"],
      reviewerRoles: ["ADMIN", "HEAD"],
    } satisfies ApprovalAuthority;
  // Catalogue restoration includes implicit archived offerings retained by group/level.
  // Acquire locks only inside an active transaction (never in autocommit pre-classification),
  // locking username-namespace before course-catalogue to maintain the canonical lock DAG.
  // Note: Prisma 7 supports savepoint nested transactions, so interactive transaction clients
  // keep `typeof tx.$transaction === "function"` and carry `PRISMA_TX_SCOPE_SYMBOL`;
  // `inTransaction` also sets `isolationScope` (`hasActiveTransactionScope()`).
  const inActiveTransaction =
    Boolean(databaseScope.getStore()) ||
    hasActiveTransactionScope() ||
    typeof (client as { $transaction?: unknown }).$transaction !== "function" ||
    (client as unknown as Record<symbol, unknown>)[PRISMA_TX_SCOPE_SYMBOL] !==
      undefined;
  if (
    CATALOGUE_AUTHORITY_OPERATIONS.has(operation) &&
    options?.lock !== false &&
    inActiveTransaction
  ) {
    if (!options?.prelockedNamespace) {
      await lockUsernameNamespace(client);
    }
    const { lockCatalogue } = await import("./qualifications");
    await lockCatalogue(client);
  }
  let restoresArchivedRecord = false;
  if (
    operation === "admin.updateSubject" &&
    input.active === true &&
    typeof input.id === "string"
  )
    restoresArchivedRecord =
      (
        await client.subject.findUnique({
          where: { id: input.id },
          select: { active: true },
        })
      )?.active === false;
  if (
    operation === "admin.batchUpdateSubjects" &&
    input.active === true &&
    Array.isArray(input.ids)
  ) {
    const validIds =
      input.ids.length > 0 &&
      input.ids.every(
        (id): id is string => typeof id === "string" && id.length > 0,
      );
    if (validIds) {
      restoresArchivedRecord =
        (await client.subject.count({
          where: { id: { in: input.ids }, active: false },
        })) > 0;
    }
  }
  if (
    operation === "admin.updateSubjectLevel" &&
    input.active === true &&
    typeof input.id === "string"
  )
    restoresArchivedRecord =
      (
        await client.subjectLevel.findUnique({
          where: { id: input.id },
          select: { active: true },
        })
      )?.active === false;
  if (operation === "admin.saveCourseGroup" && Array.isArray(input.offerings)) {
    const rawOfferings: unknown[] = input.offerings;
    const offerings: Array<{ subjectId?: string; levelId?: string | null }> =
      [];
    let validOfferings = true;
    for (const item of rawOfferings) {
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        validOfferings = false;
        break;
      }
      const record = item as Record<string, unknown>;
      const subjectId = record.subjectId;
      const levelId = record.levelId;
      if (
        (subjectId !== undefined &&
          (typeof subjectId !== "string" || subjectId.length === 0)) ||
        (levelId !== undefined &&
          levelId !== null &&
          typeof levelId !== "string")
      ) {
        validOfferings = false;
        break;
      }
      offerings.push({ subjectId, levelId });
    }
    if (validOfferings) {
      const previous =
        typeof input.id === "string" && input.id.length > 0
          ? await client.subject.findMany({ where: { groupId: input.id } })
          : [];
      const restoredIds = offerings.flatMap((offering) => {
        const id =
          offering.subjectId ??
          previous.find((subject) => subject.levelId === offering.levelId)?.id;
        return typeof id === "string" && id.length > 0 ? [id] : [];
      });
      restoresArchivedRecord =
        restoredIds.length > 0 &&
        (await client.subject.count({
          where: { id: { in: restoredIds }, active: false },
        })) > 0;
    }
  }
  const card =
    operation === "admin.reviewCard" && typeof input.id === "string"
      ? await client.disciplinaryCard.findUnique({
          where: { id: input.id },
          select: { reviewStatus: true },
        })
      : null;
  const tuteeId =
    operation === "admin.assignTuteeToTutor"
      ? input.tuteeId
      : operation === "admin.setTuteeStatus"
        ? input.id
        : undefined;
  const tutee =
    typeof tuteeId === "string"
      ? await client.tutee.findUnique({
          where: { id: tuteeId },
          select: { status: true },
        })
      : null;
  const news =
    operation === "home.updateNews" && typeof input.id === "string"
      ? await client.newsPost.findUnique({
          where: { id: input.id },
          select: { status: true },
        })
      : null;
  const announcement =
    operation === "admin.updateAnnouncement" && typeof input.id === "string"
      ? await client.announcement.findUnique({
          where: { id: input.id },
          select: { active: true },
        })
      : null;
  const interview =
    operation === "interviewManagement.complete" &&
    typeof input.applicationId === "string"
      ? await client.tutorApplication.findUnique({
          where: { id: input.applicationId },
          select: { interviewCompletedAt: true },
        })
      : null;
  const meetingId =
    operation === "admin.recordMeetingAttendance"
      ? input.meetingId
      : operation === "admin.deleteMeeting"
        ? input.id
        : undefined;
  const attendance =
    typeof meetingId === "string"
      ? await client.meetingAttendance.findMany({
          where: { meetingId },
          select: { tutorId: true, status: true },
        })
      : [];
  const entries = Array.isArray(input.entries)
    ? input.entries.filter(
        (entry): entry is { tutorId?: unknown; status?: unknown } =>
          !!entry && typeof entry === "object" && !Array.isArray(entry),
      )
    : [];
  const changesRecordedMeetingAttendance = entries.some((entry) =>
    attendance.some(
      (record) =>
        record.tutorId === entry.tutorId && record.status !== entry.status,
    ),
  );
  const slot =
    operation === "admin.updateTimeSlot" && typeof input.id === "string"
      ? await client.timeSlot.findUnique({
          where: { id: input.id },
          select: { startMin: true, endMin: true, active: true },
        })
      : null;
  if (slot?.active === false && input.active === true)
    restoresArchivedRecord = true;
  const nextSlotStart =
    typeof input.startMin === "number" ? input.startMin : null;
  const nextSlotEnd = typeof input.endMin === "number" ? input.endMin : null;
  const changesRecordedSlotAttendance =
    input.preserveHistory !== true &&
    !!slot &&
    (slot.startMin !== input.startMin || slot.endMin !== input.endMin) &&
    slotEditChangesRecordedAttendance({
      sessions: (await slotAttendance(client, String(input.id))).map(
        (session) => ({
          ...session,
          flags: session.flags ?? [],
        }),
      ),
      startMin: nextSlotStart,
      endMin: nextSlotEnd,
    });
  const code =
    operation === "admin.revokeRegistrationCode" && typeof input.id === "string"
      ? await client.registrationCode.findUnique({
          where: { id: input.id },
          select: { kind: true },
        })
      : null;
  return classifyApproval(operation, value, {
    currentAccountRole:
      operation === "admin.setMemberships" && typeof input.userId === "string"
        ? (
            await client.user.findUnique({
              where: { id: input.userId },
              select: { role: true },
            })
          )?.role
        : undefined,
    currentCardReviewStatus: card?.reviewStatus,
    currentTuteeStatus: tutee?.status,
    currentNewsStatus: news?.status,
    currentAnnouncementActive: announcement?.active,
    interviewCompleted: !!interview?.interviewCompletedAt,
    changesRecordedMeetingAttendance,
    meetingHasAttendance: attendance.length > 0,
    changesRecordedSlotAttendance,
    currentRegistrationKind: code?.kind,
    restoresArchivedRecord,
    discretionarySignupChange: await discretionarySignupChange(
      client,
      operation,
      value,
    ),
  });
}

/** Submission and replay both use current authority. An own factual school-departure
 * request is a separate participant workflow, never permission to edit another account. */
export function canRequestProposal(
  authority: ApprovalAuthority,
  role: string,
  userId: string,
  operation: string,
  value: unknown,
  participantSelfService = false,
) {
  const input =
    value && typeof value === "object"
      ? (value as Record<string, unknown>)
      : {};
  // Coordinators may only request tutoring-access changes for their own account.
  if (operation === "admin.setUserCanTutor" && role === "COORDINATOR") {
    return input.userId === userId;
  }
  if (authority.requesterRoles.includes(role)) return true;
  if (
    operation === "departure.setState" &&
    role !== "VIEWER" &&
    input.userId === userId &&
    ["GRADUATED", "TRANSFERRED", "RETURN"].includes(String(input.action))
  )
    return true;
  const membership = input.membership as { rank?: unknown } | undefined;
  return (
    participantSelfService &&
    operation === "admin.setMemberships" &&
    !["COORDINATOR", "ADMIN", "HEAD"].includes(role) &&
    input.userId === userId &&
    membership?.rank === "NONE"
  );
}

/** Only registered management mutations may be replayed. Reuse their Zod parsers so
 * invalid input cannot enter the queue and dates/defaults have exactly the usual meaning. */
export async function parseProposal(operation: string, input: unknown) {
  if (
    [
      "monthlyHours.save",
      "monthlyHours.generate",
      "monthlyHours.retry",
    ].includes(operation)
  )
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: "Monthly overviews have been retired. Use School Month Reports.",
    });
  if (!Object.hasOwn(APPROVAL_OPERATIONS, operation))
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "This action requires an administrator.",
    });
  const { appRouter } = await import("./api/root");
  const procedure = (
    appRouter._def.procedures as unknown as Record<string, AnyTRPCProcedure>
  )[operation];
  if (procedure?._def.type !== "mutation")
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Unknown approval operation.",
    });
  let parsed: unknown = input;
  try {
    for (const parser of procedure._def.inputs) {
      // The reviewer reauthenticates role/membership changes at application. Reuse the actual
      // router schema while excluding its credential field from durable requester evidence.
      const schema =
        (operation === "admin.setUserRole" ||
          operation === "admin.setMemberships") &&
        parser instanceof z.ZodObject
          ? parser.omit({ confirmPassword: true })
          : (parser as z.ZodTypeAny);
      parsed = await schema.parseAsync(parsed);
    }
  } catch (cause) {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Please check the proposed change.",
      cause,
    });
  }
  const serialized = superjson.serialize(parsed);
  if (JSON.stringify(serialized).length > 128_000)
    throw new TRPCError({
      code: "PAYLOAD_TOO_LARGE",
      message: "Split this proposal into smaller changes.",
    });
  return serialized as unknown as Prisma.InputJsonValue;
}

const idTables: Record<string, string> = {
  tutorId: "Tutor",
  tuteeId: "Tutee",
  userId: "User",
  roomId: "Room",
  timeSlotId: "TimeSlot",
  pairingId: "Pairing",
  sessionId: "Session",
  patrolId: "Patrol",
  applicationId: "TutorApplication",
  meetingId: "TutorMeeting",
  groupId: "CourseGroup",
  levelId: "SubjectLevel",
  subjectId: "Subject",
  postId: "NewsPost",
  sectionId: "LandingSection",
  pageId: "CustomPage",
  cardId: "DisciplinaryCard",
  appealId: "AccountAppeal",
  flagId: "SessionFlag",
  attendedTutorId: "Tutor",
};

/** Read global authority inputs in the same transaction as the proposed records. */
async function authoritySnapshot(client: TransactionDb) {
  return {
    version: 1,
    programSettings: await client.programSettings.findUnique({
      where: { id: "program" },
    }),
    programFeatures: await client.programFeature.findMany({
      orderBy: { key: "asc" },
      // Exact next-period evidence owns this additive revision. Keep unrelated
      // immutable pre-migration requests on their original snapshot shape.
      omit: { revision: true },
    }),
    term: await client.term.findFirst({
      where: { active: true },
      orderBy: { createdAt: "desc" },
      omit: {
        nextRecruitmentRevision: true,
        signupOpeningStateSince: true,
        signupFirstOpenedAt: true,
        continuationSourceTermId: true,
        continuationQuarterTransition: true,
      },
    }),
  };
}

function toTimestampMs(value: unknown): number | null {
  if (value instanceof Date) return value.getTime();
  if (typeof value === "string" || typeof value === "number") {
    const parsed = new Date(value).getTime();
    return Number.isNaN(parsed) ? null : parsed;
  }
  return null;
}

/** Read the proposed targets and their related rosters as review evidence. Comparing this
 * snapshot at approval prevents silently applying a proposal after those records change.
 * Table names come exclusively from our fixed policy, never request input. */
export async function proposalTargets(
  client: TransactionDb,
  operation: string,
  payload: unknown,
  includeRoomBlockContext = false,
  includeAuthorityContext = false,
  actorId?: string,
  includeReviewPresentation = false,
  includeReviewReferences = false,
  options?: { prelockedScope?: boolean },
) {
  const input: unknown = superjson.deserialize(
    payload as Parameters<typeof superjson.deserialize>[0],
  );
  const fields = z.record(z.string(), z.unknown()).parse(input);
  if (operation === "recovery.restoreCheckpoint") {
    const { inspectRecoveryCheckpoint, restoreCheckpointInput } =
      await import("./recovery/checkpoint");
    const submitted = restoreCheckpointInput.parse(input);
    const plan = await inspectRecoveryCheckpoint(client, {
      checkpointId: submitted.checkpointId,
    });
    if (
      !plan.websiteEligible ||
      plan.fingerprint !== submitted.expectedFingerprint
    )
      throw new TRPCError({
        code: "CONFLICT",
        message:
          "Checkpoint evidence changed or requires the operator CLI. Inspect it again.",
      });
    return JSON.parse(JSON.stringify(plan)) as Record<
      string,
      Prisma.InputJsonValue
    >;
  }
  if (operation === "recovery.voidAdmission") {
    // The complete causal graph is review evidence, not a requester assertion.
    // Rebuilding it at approval detects changed-away-and-back descendant writes.
    const { inspectAdmissionRecovery } = await import("./recovery/admission");
    const plan = await inspectAdmissionRecovery(client, {
      actionId: z.string().parse(fields.actionId),
    });
    if (
      !plan.websiteEligible ||
      plan.fingerprint !== fields.expectedFingerprint
    )
      throw new TRPCError({
        code: "CONFLICT",
        message:
          "Recovery evidence changed or requires the operator CLI. Inspect it again.",
      });
    return JSON.parse(JSON.stringify(plan)) as Record<
      string,
      Prisma.InputJsonValue
    >;
  }
  // Reference labels have their own version. Keep every existing v1 display/
  // authority projection byte-for-byte stable when this separate marker is absent.
  const capturedTargets = async (targets: Record<string, unknown>) => {
    const captured = JSON.parse(JSON.stringify(targets)) as Record<
      string,
      Prisma.InputJsonValue
    >;
    if (includeReviewReferences)
      captured.reviewReferences = await captureReviewReferences(
        client,
        operation,
        fields,
        captured,
      );
    return captured;
  };
  if (operation === "schoolHours.save") {
    const proposed = schoolHoursSettingsInput.parse(input);
    await lockEntity(client, schoolHoursLock);
    await validateSchoolHoursSettings(client, proposed);
    const config = await client.schoolHoursSchedule.findUnique({
      where: { id: "program" },
      select: {
        id: true,
        enabled: true,
        recipientEmails: true,
        // Older queued proposals have no metadata field in their captured target.
        ...(proposed.recipientLabels !== undefined
          ? { recipientLabels: true }
          : {}),
        timeZone: true,
        includeStatistics: true,
        dateOverrides: true,
        version: true,
        baselineVersion: true,
        openingReviewedAt: true,
        headReportId: true,
      },
    });
    if ((config?.version ?? 0) !== proposed.expectedVersion)
      throw new TRPCError({
        code: "CONFLICT",
        message:
          "The school report settings changed. Reload before proposing this change.",
      });
    return capturedTargets({
      schoolHoursSchedule: config,
      ...(includeAuthorityContext
        ? { authorityContext: await authoritySnapshot(client) }
        : {}),
    });
  }
  if (operation === "admin.correctApplicationIdentity") {
    // Queue interception happens before the resolver. Capture only a validated,
    // locked correction; replay repeats the same validation before fingerprinting.
    if (!actorId) throw new TRPCError({ code: "FORBIDDEN" });
    let identity;
    if (options?.prelockedScope) {
      identity = await validateApplicationIdentityCorrection(
        client,
        applicationIdentityCorrectionInput.parse(input),
        { id: actorId },
        { prelockedActor: true },
      );
    } else {
      identity = await validateApplicationIdentityCorrection(
        client,
        applicationIdentityCorrectionInput.parse(input),
        { id: actorId },
      );
    }
    // Names do not replace review evidence. Hold the application lock while
    // capturing the exact panel, votes and qualification evidence the reviewer sees.
    const application = await client.tutorApplication.findUniqueOrThrow({
      where: { id: identity.id },
      include: {
        interviewers: { orderBy: { tutorId: "asc" } },
        votes: { orderBy: { tutorId: "asc" } },
        subjectIntents: { orderBy: { id: "asc" } },
      },
    });
    return capturedTargets({
      TutorApplication: [{ record: application }],
      applicationIdentity: {
        original: identity.original,
        current: identity.current,
        next: identity.next,
        revision: identity.revision,
        policy: identity.policy,
        readiness: identity.readiness,
        provisioning: identity.provisioning,
      },
      ...(includeAuthorityContext
        ? { authorityContext: await authoritySnapshot(client) }
        : {}),
    });
  }
  if (operation === "program.prepareNextRecruitment") {
    const proposal = prepareNextRecruitmentSchema.parse(input);
    const evidence = await validateNextRecruitmentWrite(client, proposal);
    // The shared target and this audience's version/closing bound own the review.
    // A separate Tutor/Tutee proposal or current-window edit must not invalidate it.
    // The marker distinguishes exact modern evidence from legacy review payloads;
    // live requester/reviewer authority is rechecked by the approval transaction.
    return capturedTargets({
      nextRecruitment: { audience: proposal.audience, ...evidence },
      ...(includeAuthorityContext ? { authorityContext: { version: 2 } } : {}),
    });
  }
  if (operation === "admin.scheduleRefresh") {
    const input = scheduleRefreshInput.parse(fields);
    const { snapshot, row } = await validateScheduleRefresh(client, input);
    return capturedTargets({
      nextRecruitment: snapshot,
      schedule: row,
      ...(includeAuthorityContext ? { authorityContext: { version: 1 } } : {}),
    });
  }
  if (operation === "admin.cancelRefresh") {
    const row = await validateCancelRefresh(
      client,
      cancelRefreshInput.parse(fields),
    );
    return capturedTargets({
      schedule: row,
      ...(includeAuthorityContext ? { authorityContext: { version: 1 } } : {}),
    });
  }
  if (operation === "admin.refresh") {
    const expected = nextRecruitmentRefreshEvidenceSchema.parse(
      fields.expectedPreparation,
    );
    if (fields.expectedTermId !== expected.target.sourceTermId)
      throw new TRPCError({
        code: "CONFLICT",
        message: "NEXT_RECRUITMENT_TARGET_CHANGED",
      });
    // Validate while capturing, not only while replaying: queue middleware runs
    // before the resolver. An already stale/invalid refresh never enters review.
    const evidence = await validateNextRecruitmentRefresh(client, expected);
    return capturedTargets({
      nextRecruitment: evidence,
      ...(includeAuthorityContext
        ? { authorityContext: await authoritySnapshot(client) }
        : {}),
    });
  }
  // An automatic proposal approves the scheduling intent, not a previewed candidate room.
  // The slot itself and the edited pairing remain immutable review evidence.
  const automaticRoomIntent =
    [
      "admin.createPairing",
      "admin.updatePairing",
      "admin.setPairingRoom",
    ].includes(operation) && fields.roomMode === "AUTO";
  if (operation === "admin.reorderRooms") {
    const { assertProgramRoomOrder, roomOrderInput } =
      await import("./room-order");
    await assertProgramRoomOrder(client, roomOrderInput.parse(input));
  }
  if (operation === "admin.reorderCatalogue") {
    const { lockCatalogue } = await import("./qualifications");
    await lockCatalogue(client);
    const kind = z.enum(["levels", "groups"]).parse(fields.kind);
    const rows =
      kind === "levels"
        ? await client.subjectLevel.findMany({
            orderBy: [{ rank: "asc" }, { id: "asc" }],
            select: { id: true },
          })
        : await client.courseGroup.findMany({
            orderBy: [{ rank: "asc" }, { id: "asc" }],
            select: { id: true },
          });
    const currentIds = rows.map((row) => row.id);
    if (
      Array.isArray(fields.expectedIds) &&
      JSON.stringify(currentIds) !== JSON.stringify(fields.expectedIds)
    ) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "The catalogue changed. Refresh before reordering.",
      });
    }
    const submittedIds = Array.isArray(fields.ids)
      ? fields.ids.filter((id): id is string => typeof id === "string")
      : [];
    if (
      submittedIds.length !== currentIds.length ||
      new Set(submittedIds).size !== currentIds.length ||
      currentIds.some((id) => !submittedIds.includes(id))
    ) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "The catalogue changed. Refresh before reordering.",
      });
    }
  }
  if (
    operation === "admin.updateSubjectLevel" &&
    typeof fields.id === "string" &&
    fields.expectedLevel &&
    typeof fields.expectedLevel === "object"
  ) {
    const { lockCatalogue } = await import("./qualifications");
    await lockCatalogue(client);
    const expectedLevel = z
      .object({
        name: z.string(),
        prefix: z.string(),
        rank: z.number().int(),
        apScored: z.boolean(),
        active: z.boolean(),
      })
      .parse(fields.expectedLevel);
    const current = await client.subjectLevel.findUnique({
      where: { id: fields.id },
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
  if (
    operation === "admin.updateSubject" &&
    typeof fields.id === "string" &&
    fields.expectedSubject &&
    typeof fields.expectedSubject === "object"
  ) {
    const { lockCatalogue } = await import("./qualifications");
    await lockCatalogue(client);
    const expectedSubject = z
      .object({
        name: z.string(),
        levelId: z.string().nullable(),
        active: z.boolean(),
      })
      .parse(fields.expectedSubject);
    const current = await client.subject.findUnique({
      where: { id: fields.id },
      select: { name: true, levelId: true, active: true },
    });
    if (!current) {
      staleConflict();
    }
    if (
      current.name !== expectedSubject.name ||
      current.levelId !== expectedSubject.levelId ||
      current.active !== expectedSubject.active
    ) {
      staleConflict();
    }
  }
  if (
    operation === "admin.batchUpdateSubjects" &&
    Array.isArray(fields.ids) &&
    Array.isArray(fields.expectedSubjects)
  ) {
    const { lockCatalogue } = await import("./qualifications");
    await lockCatalogue(client);
    const submittedIds = z.array(z.string().min(1)).parse(fields.ids);
    const expectedSubjects = z
      .array(
        z.object({
          id: z.string().min(1),
          levelId: z.string().nullable(),
          active: z.boolean(),
        }),
      )
      .parse(fields.expectedSubjects);
    const uniqueIds = [...new Set(submittedIds)];
    const expectedById = new Map(expectedSubjects.map((row) => [row.id, row]));
    if (
      expectedById.size !== expectedSubjects.length ||
      expectedById.size !== uniqueIds.length ||
      uniqueIds.some((id) => !expectedById.has(id))
    ) {
      staleConflict();
    }
    const variants = await client.subject.findMany({
      where: { id: { in: uniqueIds } },
      select: { id: true, levelId: true, active: true },
    });
    if (variants.length !== uniqueIds.length) {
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
  if (operation === "admin.saveCourseGroup") {
    const { lockCatalogue } = await import("./qualifications");
    const { assertCourseGroupCas, expectedCourseGroupSchema } =
      await import("./course-catalogue");
    const rawOfferings = Array.isArray(fields.offerings)
      ? (fields.offerings as Array<{ subjectId?: unknown }>)
      : [];
    const submittedSubjectIds = rawOfferings.flatMap((offering) =>
      offering &&
      typeof offering === "object" &&
      typeof offering.subjectId === "string" &&
      offering.subjectId.length > 0
        ? [offering.subjectId]
        : [],
    );
    if (typeof fields.id === "string" && fields.id.length > 0) {
      if (fields.expectedGroup !== undefined) {
        await lockCatalogue(client);
        const parsedExpected = expectedCourseGroupSchema.safeParse(
          fields.expectedGroup,
        );
        if (!parsedExpected.success) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message:
              "This course group changed before review. Reload and try again.",
          });
        }
        await assertCourseGroupCas(client, fields.id, parsedExpected.data);
      }
    } else if (submittedSubjectIds.length > 0) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message:
          "Cannot reference an existing subject when creating a new course group.",
      });
    }
  }
  if (
    operation === "home.setImageAlt" &&
    typeof fields.id === "string" &&
    fields.expectedAlt !== undefined
  ) {
    await lockUsernameNamespace(client);
    await lockEntity(client, "home:images");
    const expectedAlt = z.string().nullable().parse(fields.expectedAlt);
    const current = await client.homeImage.findUnique({
      where: { id: fields.id },
      select: { alt: true },
    });
    if (!current || (current.alt ?? null) !== expectedAlt) {
      staleConflict();
    }
  }
  if (operation === "home.reorderSections") {
    await lockEntity(client, "home:sections");
    const rows = await client.landingSection.findMany({
      orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
      select: { id: true },
    });
    const currentIds = rows.map((row) => row.id);
    if (
      Array.isArray(fields.expectedIds) &&
      JSON.stringify(currentIds) !== JSON.stringify(fields.expectedIds)
    ) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "Landing sections changed. Reload before reordering.",
      });
    }
    const submittedIds = Array.isArray(fields.ids)
      ? fields.ids.filter((id): id is string => typeof id === "string")
      : [];
    if (
      submittedIds.length !== currentIds.length ||
      new Set(submittedIds).size !== currentIds.length ||
      currentIds.some((id) => !submittedIds.includes(id))
    ) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "Landing sections changed. Reload before reordering.",
      });
    }
  }
  if (operation === "home.reorderPages") {
    await lockUsernameNamespace(client);
    await lockEntity(client, "home:page-slugs");
    const rows = await client.customPage.findMany({
      orderBy: [{ navOrder: "asc" }, { createdAt: "asc" }],
      select: { id: true },
    });
    const currentIds = rows.map((row) => row.id);
    if (
      Array.isArray(fields.expectedIds) &&
      JSON.stringify(currentIds) !== JSON.stringify(fields.expectedIds)
    ) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "Custom pages changed. Reload before reordering.",
      });
    }
    const submittedIds = Array.isArray(fields.ids)
      ? fields.ids.filter((id): id is string => typeof id === "string")
      : [];
    if (
      submittedIds.length !== currentIds.length ||
      new Set(submittedIds).size !== currentIds.length ||
      currentIds.some((id) => !submittedIds.includes(id))
    ) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "Custom pages changed. Reload before reordering.",
      });
    }
  }
  if (operation === "home.updateNews") {
    const id = z.string().parse(fields.id);
    await lockUsernameNamespace(client);
    await lockEntity(client, `home:news:${id}`);
    const existing = await client.newsPost.findUnique({
      where: { id },
      select: { updatedAt: true },
    });
    if (!existing) {
      throw new TRPCError({ code: "NOT_FOUND" });
    }
    if (fields.expectedUpdatedAt !== undefined) {
      const expectedTime = z.coerce
        .date()
        .parse(fields.expectedUpdatedAt)
        .getTime();
      if (toTimestampMs(existing.updatedAt) !== expectedTime) {
        throw new TRPCError({
          code: "CONFLICT",
          message: "This news post changed. Reload before saving.",
        });
      }
    }
  }
  if (operation === "home.updateSection") {
    const id = z.string().parse(fields.id);
    await lockUsernameNamespace(client);
    await lockEntity(client, "home:page-slugs");
    const existing = await client.landingSection.findUnique({
      where: { id },
      select: { updatedAt: true },
    });
    if (!existing) {
      throw new TRPCError({ code: "NOT_FOUND" });
    }
    if (fields.expectedUpdatedAt !== undefined) {
      const expectedTime = z.coerce
        .date()
        .parse(fields.expectedUpdatedAt)
        .getTime();
      if (toTimestampMs(existing.updatedAt) !== expectedTime) {
        throw new TRPCError({
          code: "CONFLICT",
          message: "This landing section changed. Reload before saving.",
        });
      }
    }
    if (typeof fields.slug === "string" && fields.slug.trim()) {
      const { isReservedPageSlug, reservedPageSlugMessage } = await import(
        "./home/slugs"
      );
      if (isReservedPageSlug(fields.slug)) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: reservedPageSlugMessage(fields.slug),
        });
      }
    }
  }
  if (operation === "home.updatePage") {
    const id = z.string().parse(fields.id);
    await lockUsernameNamespace(client);
    await lockEntity(client, "home:page-slugs");
    const existing = await client.customPage.findUnique({
      where: { id },
      select: { slug: true, updatedAt: true },
    });
    if (!existing) {
      throw new TRPCError({ code: "NOT_FOUND" });
    }
    if (fields.expectedUpdatedAt !== undefined) {
      const expectedTime = z.coerce
        .date()
        .parse(fields.expectedUpdatedAt)
        .getTime();
      if (toTimestampMs(existing.updatedAt) !== expectedTime) {
        throw new TRPCError({
          code: "CONFLICT",
          message: "This custom page changed. Reload before saving.",
        });
      }
    }
    if (typeof fields.slug === "string" && fields.slug.trim()) {
      const { ABOUT_PAGE_SLUG } = await import("~/lib/about-content");
      const { isReservedPageSlug, reservedPageSlugMessage } = await import(
        "./home/slugs"
      );
      if (
        isReservedPageSlug(fields.slug, {
          allowAboutSlug: existing.slug === ABOUT_PAGE_SLUG,
        })
      ) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: reservedPageSlugMessage(fields.slug),
        });
      }
    }
  }
  if (operation === "home.setAboutMode") {
    await lockUsernameNamespace(client);
    await lockEntity(client, "home:page-slugs");
    if (typeof fields.expectedUseCustom === "boolean") {
      const { ABOUT_CUSTOM_MODE_KEY, ABOUT_PAGE_SLUG } =
        await import("~/lib/about-content");
      const { GLOBAL_LOCALE } = await import("./home/content");
      const [toggleRow, existingPage] = await Promise.all([
        client.homeContent.findUnique({
          where: {
            key_locale: { key: ABOUT_CUSTOM_MODE_KEY, locale: GLOBAL_LOCALE },
          },
          select: { value: true },
        }),
        client.customPage.findUnique({
          where: { slug: ABOUT_PAGE_SLUG },
          select: { id: true },
        }),
      ]);
      const currentUseCustom = toggleRow?.value === "true" && !!existingPage;
      if (currentUseCustom !== fields.expectedUseCustom) {
        throw new TRPCError({
          code: "CONFLICT",
          message: "The About page mode changed. Reload before saving.",
        });
      }
    }
  }
  if (operation === "admin.updateAnnouncement") {
    const id = z.string().parse(fields.id);
    await lockUsernameNamespace(client);
    await lockEntity(client, "announcements");
    const existing = await client.announcement.findUnique({
      where: { id },
      select: { title: true, body: true, pinned: true, active: true },
    });
    if (!existing) {
      throw new TRPCError({ code: "NOT_FOUND" });
    }
    if (
      fields.expectedAnnouncement &&
      typeof fields.expectedAnnouncement === "object" &&
      !Array.isArray(fields.expectedAnnouncement)
    ) {
      const exp = fields.expectedAnnouncement as {
        title?: unknown;
        body?: unknown;
        pinned?: unknown;
        active?: unknown;
      };
      if (
        existing.title !== exp.title ||
        existing.body !== exp.body ||
        existing.pinned !== exp.pinned ||
        existing.active !== exp.active
      ) {
        throw new TRPCError({
          code: "CONFLICT",
          message: "This announcement changed. Reload before saving.",
        });
      }
    }
  }
  if (operation === "admin.updateTimeSlot") {
    const id = z.string().parse(fields.id);
    const existing = await client.timeSlot.findUnique({
      where: { id },
      select: {
        label: true,
        dayOfWeek: true,
        startMin: true,
        endMin: true,
        active: true,
      },
    });
    if (!existing) {
      throw new TRPCError({ code: "NOT_FOUND" });
    }
    if (
      fields.expectedSlot &&
      typeof fields.expectedSlot === "object" &&
      !Array.isArray(fields.expectedSlot)
    ) {
      const exp = fields.expectedSlot as {
        label?: unknown;
        dayOfWeek?: unknown;
        startMin?: unknown;
        endMin?: unknown;
        active?: unknown;
      };
      if (
        existing.label !== exp.label ||
        existing.dayOfWeek !== exp.dayOfWeek ||
        existing.startMin !== exp.startMin ||
        existing.endMin !== exp.endMin ||
        existing.active !== exp.active
      ) {
        staleConflict();
      }
    }
  }
  if (operation === "i18n.setLanguageEnabled") {
    const code = z.string().parse(fields.code);
    const {
      DEFAULT_LOCALE,
      isDefaultEnabledLocale,
      isLocale,
      isValidIntlLocale,
    } = await import("~/i18n/config");
    if (code === DEFAULT_LOCALE && fields.enabled === false) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "English is the required fallback and can't be hidden.",
      });
    }
    if (fields.enabled === true && !isValidIntlLocale(code)) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message:
          "This language code is not a valid locale and can't be enabled.",
      });
    }
    if (!options?.prelockedScope) {
      await lockUsernameNamespace(client);
      await lockEntity(client, "translation:destinations");
    }
    await lockEntity(client, "i18n:languages");
    const existing = await client.language.findUnique({ where: { code } });
    if (!existing && !isLocale(code)) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: "Language not found.",
      });
    }
    if (typeof fields.expectedEnabled === "boolean") {
      const currentEnabled = existing?.enabled ?? isDefaultEnabledLocale(code);
      if (currentEnabled !== fields.expectedEnabled) {
        throw new TRPCError({
          code: "CONFLICT",
          message: "Language visibility changed. Reload and try again.",
        });
      }
    }
  }
  if (operation === "i18n.deleteLanguage") {
    if (!options?.prelockedScope) {
      await lockUsernameNamespace(client);
      await lockEntity(client, "translation:destinations");
    }
    await lockEntity(client, "i18n:languages");
    const code = z.string().parse(fields.code);
    const { isLocale } = await import("~/i18n/config");
    if (isLocale(code)) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "Built-in languages can't be removed.",
      });
    }
    const existing = await client.language.findUnique({ where: { code } });
    if (!existing) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: "Language not found.",
      });
    }
  }
  if (operation === "i18n.reorderLanguages") {
    if (!options?.prelockedScope) {
      await lockUsernameNamespace(client);
      await lockEntity(client, "translation:destinations");
    }
    await lockEntity(client, "i18n:languages");
    const { mergeLanguages } = await import("./i18n/languages");
    const storedRows = await client.language.findMany({
      orderBy: [{ sortOrder: "asc" }, { code: "asc" }],
    });
    const currentCodes = mergeLanguages(storedRows, {
      includeDisabled: true,
    }).map((row) => row.code);
    if (
      Array.isArray(fields.expectedCodes) &&
      JSON.stringify(currentCodes) !== JSON.stringify(fields.expectedCodes)
    ) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "Languages changed. Reload before reordering.",
      });
    }
    const submittedCodes = Array.isArray(fields.codes)
      ? fields.codes.filter((code): code is string => typeof code === "string")
      : [];
    if (
      submittedCodes.length !== currentCodes.length ||
      new Set(submittedCodes).size !== currentCodes.length ||
      currentCodes.some((code) => !submittedCodes.includes(code))
    ) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "Languages changed. Reload before reordering.",
      });
    }
  }
  if (operation === "admin.setPatrolOrder") {
    const { lockProgramRooms } = await import("./room-order");
    await lockProgramRooms(client);
    const rooms = await client.room.findMany({
      orderBy: [{ patrolOrder: "asc" }, { name: "asc" }],
      select: { id: true },
    });
    const currentIds = rooms.map((room) => room.id);
    if (
      Array.isArray(fields.expectedRoomIds) &&
      JSON.stringify(currentIds) !== JSON.stringify(fields.expectedRoomIds)
    ) {
      throw new TRPCError({
        code: "CONFLICT",
        message:
          "The room patrol order changed. Reload the current rooms before saving.",
      });
    }
    const submittedRoomIds = Array.isArray(fields.roomIds)
      ? fields.roomIds.filter((id): id is string => typeof id === "string")
      : [];
    const uniqueIds = new Set(submittedRoomIds);
    if (
      uniqueIds.size !== submittedRoomIds.length ||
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
  if (
    ["program.setCalendarDay", "program.removeCalendarDay"].includes(operation)
  ) {
    const { lockPlanningEntry } = await import("./session-planning");
    await lockPlanningEntry(client);
    await lockEntity(
      client,
      `program-calendar:${z.string().parse(fields.date)}`,
    );
    const notice = await client.programCalendarDay.findUnique({
      where: { date: z.string().parse(fields.date) },
    });
    if (
      (notice?.version ?? 0) !== fields.expectedVersion ||
      (operation === "program.removeCalendarDay" && !notice?.active)
    )
      throw new TRPCError({
        code: "CONFLICT",
        message:
          "The tutoring notice changed. Reload before requesting review.",
      });
  }
  if (
    ["student.setCalendarDay", "student.resetCalendarDay"].includes(operation)
  ) {
    const calendarInput =
      operation === "student.setCalendarDay"
        ? schoolCalendarWrite.parse(input)
        : schoolCalendarReset.parse(input);
    // Replay retains these locks while the writer reconciles dated plans. Match
    // direct calendar writes before taking the date lock to avoid date → period
    // or session-planning → User lock-order inversion.
    const { lockPlanningEntry } = await import("./session-planning");
    await lockPlanningEntry(client);
    await lockEntity(client, `school-calendar:${calendarInput.date}`);
    const day = await client.schoolCalendarDay.findUnique({
      where: { date: calendarInput.date },
    });
    if ((day?.version ?? 0) !== calendarInput.expectedVersion)
      throw new TRPCError({
        code: "CONFLICT",
        message:
          "The school calendar changed. Reload before requesting review.",
      });
  }
  if (operation === "student.setCalendarHoliday") {
    const { lockSchoolCalendarHoliday } =
      await import("./program/school-calendar");
    await lockSchoolCalendarHoliday(client, schoolCalendarHoliday.parse(input));
  }
  if (operation === "student.updateCalendarHoliday") {
    const { lockSchoolCalendarHolidayUpdate } =
      await import("./program/school-calendar");
    await lockSchoolCalendarHolidayUpdate(
      client,
      schoolCalendarHolidayUpdate.parse(input),
    );
  }
  if (operation === "student.resetCalendarHoliday") {
    const { lockSchoolCalendarHolidayReset } =
      await import("./program/school-calendar");
    await lockSchoolCalendarHolidayReset(
      client,
      schoolCalendarHolidayReset.parse(input),
    );
  }
  if (operation === "program.setNameFields") {
    await lockUsernameNamespace(client);
    const settings = await client.programSettings.findUnique({
      where: { id: "program" },
      select: { nameFieldsVersion: true },
    });
    if ((settings?.nameFieldsVersion ?? 0) !== fields.expectedVersion)
      throw new TRPCError({
        code: "CONFLICT",
        message: "NAME_FIELD_POLICY_CHANGED",
      });
  }
  if (operation === "program.setCaptcha" && !options?.prelockedScope) {
    await lockEntity(client, "program:captcha");
  }
  if (operation === "program.setProfilePolicy") {
    await lockUsernameNamespace(client);
    await lockEntity(client, "program:profile-policy");
  }
  if (operation === "program.setSignupField") {
    const form = signupFormSchema.parse(fields.form);
    const fieldKey = z.string().parse(fields.field);
    const fieldDef = SIGNUP_FIELDS[form].find(
      (entry) => entry.key === fieldKey,
    );
    if (!fieldDef || fieldDef.locked)
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "This field is locked or does not exist.",
      });
    if (!options?.prelockedScope) {
      await lockEntity(client, "signup-fields");
    }
  }
  if (
    operation === "program.setSignupContactOptions" &&
    !options?.prelockedScope
  ) {
    await lockEntity(client, "signup-fields");
  }
  if (operation === "program.setEmailNotifications") {
    await lockUsernameNamespace(client);
    await lockEntity(client, "email-notifications-setting");
  }
  if (
    operation === "program.setSecondaryEmailBinding" &&
    !options?.prelockedScope
  ) {
    await lockUsernameNamespace(client);
    await lockEntity(client, "secondary-email-binding-setting");
  }
  if (operation === "program.setTimeZone" && !options?.prelockedScope) {
    await lockNextRecruitment(client);
  }
  if (operation === "program.setTimingSettings" && !options?.prelockedScope) {
    await lockUsernameNamespace(client);
    await lockEntity(client, "program:timing-settings");
  }
  if (operation === "program.setFeaturePending" && !options?.prelockedScope) {
    const featureKey = z.nativeEnum(ProgramFeatureKey).parse(fields.key);
    if (featureKey === "QUARTER_SYSTEM") await lockNextRecruitment(client);
    else await lockEntity(client, "program:period");
  }
  if (
    (operation === "program.setSignupWindow" ||
      operation === "program.setPeriodEndDate") &&
    !options?.prelockedScope
  ) {
    await lockEntity(client, "program:period");
  }
  if (operation === "student.decideAppeal") {
    if (!options?.prelockedScope) {
      await lockEntity(client, "program:period");
      await lockUsernameNamespace(client);
    }
    const { lockCorrectionAssignments } =
      await import("./recovery/adapters/correction-state");
    await lockCorrectionAssignments(client);
  }
  if (
    [
      "admin.updateAccountProfile",
      "admin.updateAccountUsername",
      "admin.updateAccountAcademics",
      "admin.setUserCanTutor",
      "admin.setUserCanTranslate",
      "admin.setMemberships",
      "admin.setCrewStatus",
      "admin.suspendUser",
      "admin.reinstateUser",
      "departure.setState",
    ].includes(operation) &&
    typeof fields.userId === "string"
  ) {
    if (!options?.prelockedScope) {
      if (
        operation === "admin.updateAccountAcademics" ||
        operation === "admin.setUserCanTutor" ||
        operation === "admin.setMemberships" ||
        operation === "departure.setState"
      ) {
        await lockEntity(client, "program:period");
      }
      await lockUsernameNamespace(client);
      if (operation === "admin.setMemberships")
        await lockEntity(client, "program:leadership");
      await lockEntity(client, `account-profile:${fields.userId}`);
      await client.$queryRaw`SELECT id FROM "User" WHERE id = ${fields.userId} FOR UPDATE`;
    }
    if (operation === "admin.updateAccountAcademics") {
      const term = await client.term.findFirst({
        where: { active: true },
        select: { schoolYear: true },
      });
      if (fields.status === "REPORTED" && !term) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: "PROFILE_NO_CURRENT_YEAR",
        });
      }
      if (
        fields.expectedSchoolYear !== undefined &&
        fields.expectedSchoolYear !== (term?.schoolYear ?? null)
      ) {
        throw new TRPCError({
          code: "CONFLICT",
          message: "PROFILE_PROGRAM_YEAR_CHANGED",
        });
      }
      const currentUser = await client.user.findUnique({
        where: { id: fields.userId },
        select: {
          profileVersion: true,
          mergedIntoId: true,
          recoveryVoidedAt: true,
        },
      });
      if (currentUser?.mergedIntoId || currentUser?.recoveryVoidedAt) {
        throw new TRPCError({
          code: "CONFLICT",
          message:
            "Cannot update academics for a retired or recovery-voided account.",
        });
      }
      if (
        typeof fields.expectedProfileVersion === "number" &&
        currentUser?.profileVersion !== fields.expectedProfileVersion
      ) {
        staleConflict();
      }
    } else if (operation === "admin.setCrewStatus") {
      const currentUser = await client.user.findUnique({
        where: { id: fields.userId },
        select: {
          role: true,
          crewStatus: true,
          profileVersion: true,
          mergedIntoId: true,
          recoveryVoidedAt: true,
          suspendedAt: true,
        },
      });
      if (currentUser?.mergedIntoId || currentUser?.recoveryVoidedAt) {
        throw new TRPCError({
          code: "CONFLICT",
          message: "Retired or voided accounts cannot be modified.",
        });
      }
      if (currentUser?.suspendedAt) {
        throw new TRPCError({
          code: "CONFLICT",
          message: "Suspended accounts cannot change crew status.",
        });
      }
      if (currentUser?.role === "VIEWER") {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Viewer cannot be a Crew member.",
        });
      }
      if (
        (typeof fields.expectedProfileVersion === "number" &&
          currentUser?.profileVersion !== fields.expectedProfileVersion) ||
        (fields.expectedStatus !== undefined &&
          currentUser?.crewStatus !== fields.expectedStatus)
      ) {
        staleConflict();
      }
      if (currentUser && fields.status === "ACTIVE") {
        const { assertFeatureEnabled } = await import("./program/features");
        await assertFeatureEnabled(client, "CREW");
        const { requireSchoolParticipation } =
          await import("./school-departure");
        await requireSchoolParticipation(client, fields.userId);
      }
    } else if (
      operation === "admin.suspendUser" ||
      operation === "admin.reinstateUser"
    ) {
      const currentUser = await client.user.findUnique({
        where: { id: fields.userId },
        select: {
          profileVersion: true,
          mergedIntoId: true,
          recoveryVoidedAt: true,
          role: true,
        },
      });
      if (currentUser?.mergedIntoId || currentUser?.recoveryVoidedAt) {
        throw new TRPCError({
          code: "CONFLICT",
          message:
            operation === "admin.suspendUser"
              ? "Cannot suspend a retired or recovery-voided account."
              : "Cannot reinstate a retired or recovery-voided account.",
        });
      }
      if (
        typeof fields.expectedProfileVersion === "number" &&
        currentUser?.profileVersion !== fields.expectedProfileVersion
      ) {
        staleConflict();
      }
      if (
        operation === "admin.suspendUser" &&
        currentUser &&
        currentUser.role !== "VIEWER"
      ) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "Only Viewer accounts can be suspended.",
        });
      }
    } else if (operation === "admin.setMemberships") {
      const currentUser = await client.user.findUnique({
        where: { id: fields.userId },
        select: {
          role: true,
          profileVersion: true,
          mergedIntoId: true,
          recoveryVoidedAt: true,
          suspendedAt: true,
          tuteeMember: true,
          canTranslate: true,
          crewStatus: true,
          tutorId: true,
          tutorAccessRevoked: true,
          tutor: { select: { status: true } },
        },
      });
      if (
        currentUser?.mergedIntoId ||
        currentUser?.recoveryVoidedAt ||
        currentUser?.suspendedAt
      ) {
        throw new TRPCError({
          code: "CONFLICT",
          message:
            "Retired, recovery-voided, or suspended accounts cannot change memberships.",
        });
      }
      if (
        typeof fields.expectedProfileVersion === "number" &&
        currentUser?.profileVersion !== fields.expectedProfileVersion
      ) {
        staleConflict();
      }
      const requestedMembership =
        fields.membership && typeof fields.membership === "object"
          ? (fields.membership as Record<string, unknown>)
          : null;
      const currentMembership = currentUser
        ? accountMembership(currentUser)
        : null;
      if (
        currentMembership &&
        requestedMembership &&
        ((requestedMembership.tutee === true && !currentMembership.tutee) ||
          (requestedMembership.translator === true &&
            !currentMembership.translator) ||
          (requestedMembership.crew === true && !currentMembership.crew) ||
          (requestedMembership.tutor === true && !currentMembership.tutor))
      ) {
        const { requireSchoolParticipation } =
          await import("./school-departure");
        await requireSchoolParticipation(client, fields.userId);
      }
    } else if (typeof fields.expectedProfileVersion === "number") {
      const currentUser = await client.user.findUnique({
        where: { id: fields.userId },
        select: { profileVersion: true },
      });
      if (currentUser?.profileVersion !== fields.expectedProfileVersion) {
        staleConflict();
      }
    }
  }
  if (
    operation === "admin.decideAppeal" &&
    typeof fields.expectedAuthorityRevision === "number"
  ) {
    const {
      lockAccountAppealDecisionReview,
      parseAccountAppealDecisionReview,
    } = await import("./account-appeals");
    if (options?.prelockedScope) {
      await lockAccountAppealDecisionReview(
        client,
        parseAccountAppealDecisionReview(input),
        actorId,
        { prelockedProfiles: true },
      );
    } else {
      await lockAccountAppealDecisionReview(
        client,
        parseAccountAppealDecisionReview(input),
      );
    }
  }
  if (
    operation === "admin.setApplicationInvalidity" &&
    typeof fields.id === "string"
  ) {
    await lockUsernameNamespace(client);
    const { lockApplicationReview } = await import("./request-invalidity");
    await lockApplicationReview(client, fields.id);
    const app = await client.tutorApplication.findUnique({
      where: { id: fields.id },
      select: { invalidityVersion: true },
    });
    if (!app) throw new TRPCError({ code: "NOT_FOUND" });
    if (
      typeof fields.expectedInvalidityVersion === "number" &&
      app.invalidityVersion !== fields.expectedInvalidityVersion
    ) {
      staleConflict();
    }
  }
  if (
    operation === "admin.setSignupInvalidity" &&
    typeof fields.id === "string"
  ) {
    await lockUsernameNamespace(client);
    const { lockLegacySignupReview } = await import("./request-invalidity");
    await lockLegacySignupReview(client, fields.id);
    const tutee = await client.tutee.findUnique({
      where: { id: fields.id },
      select: { id: true },
    });
    if (!tutee) throw new TRPCError({ code: "NOT_FOUND" });
    const review = await client.tuteeRequestInvalidity.findUnique({
      where: { tuteeId: fields.id },
      select: { invalidityVersion: true },
    });
    if (
      typeof fields.expectedInvalidityVersion === "number" &&
      (review?.invalidityVersion ?? 0) !== fields.expectedInvalidityVersion
    ) {
      staleConflict();
    }
  }
  if (
    operation === "studentWorkflow.setRequestInvalidity" &&
    typeof fields.id === "string"
  ) {
    if (!options?.prelockedScope) {
      await lockEntity(client, "program:period");
      await lockUsernameNamespace(client);
    }
    const { lockCatalogue } = await import("./qualifications");
    await lockCatalogue(client);
    const initial = await client.studentSurvey.findUnique({
      where: { id: fields.id },
      select: { id: true, email: true },
    });
    if (!initial) throw new TRPCError({ code: "NOT_FOUND" });
    const { lockStudentRequestReview } = await import("./request-invalidity");
    await lockStudentRequestReview(client, initial);
    const survey = await client.studentSurvey.findUnique({
      where: { id: fields.id },
      select: { invalidityVersion: true },
    });
    if (!survey) throw new TRPCError({ code: "NOT_FOUND" });
    if (
      typeof fields.expectedInvalidityVersion === "number" &&
      survey.invalidityVersion !== fields.expectedInvalidityVersion
    ) {
      staleConflict();
    }
  }
  if (
    operation === "studentWorkflow.resolveSignupAppeal" &&
    typeof fields.id === "string"
  ) {
    if (!options?.prelockedScope) {
      await lockEntity(client, "program:period");
      await lockUsernameNamespace(client);
    }
    const { lockCatalogue } = await import("./qualifications");
    await lockCatalogue(client);
    const first = await client.studentSignupAppeal.findUnique({
      where: { id: fields.id },
      select: { id: true, surveyId: true },
    });
    if (!first) throw new TRPCError({ code: "NOT_FOUND" });
    const initialSurvey = await client.studentSurvey.findUnique({
      where: { id: first.surveyId },
      select: { id: true, email: true },
    });
    if (initialSurvey) {
      const { lockStudentRequestReview } = await import("./request-invalidity");
      await lockStudentRequestReview(client, initialSurvey);
    }
    if (typeof fields.expectedInvalidityVersion === "number") {
      const [appeal, survey] = await Promise.all([
        client.studentSignupAppeal.findUnique({
          where: { id: fields.id },
          select: { state: true, invalidityVersion: true },
        }),
        client.studentSurvey.findUnique({
          where: { id: first.surveyId },
          select: { invalidatedAt: true, invalidityVersion: true },
        }),
      ]);
      if (
        !appeal ||
        !survey ||
        appeal.state !== "PENDING" ||
        !survey.invalidatedAt ||
        survey.invalidityVersion !== fields.expectedInvalidityVersion ||
        appeal.invalidityVersion !== survey.invalidityVersion
      ) {
        throw new TRPCError({
          code: "CONFLICT",
          message: "This request's status changed. Reload and try again.",
        });
      }
    }
  }
  if (
    (operation === "studentWorkflow.headEditSignup" ||
      operation === "studentWorkflow.headUnassign") &&
    typeof fields.id === "string"
  ) {
    if (!options?.prelockedScope) {
      await lockEntity(client, "program:period");
      await lockUsernameNamespace(client);
    }
    const { lockCatalogue } = await import("./qualifications");
    await lockCatalogue(client);
    const initial = await client.studentSurvey.findUnique({
      where: { id: fields.id },
      select: { id: true, email: true },
    });
    if (!initial) throw new TRPCError({ code: "NOT_FOUND" });
    const { lockStudentRequestReview } = await import("./request-invalidity");
    await lockStudentRequestReview(client, initial);
    const survey = await client.studentSurvey.findUnique({
      where: { id: fields.id },
      select: { currentVersion: true, intakeTermId: true },
    });
    if (!survey) throw new TRPCError({ code: "NOT_FOUND" });
    if (
      typeof fields.expectedVersion === "number" &&
      survey.currentVersion !== fields.expectedVersion
    ) {
      staleConflict();
    }
    if (operation === "studentWorkflow.headEditSignup") {
      const answers =
        fields.answers &&
        typeof fields.answers === "object" &&
        !Array.isArray(fields.answers)
          ? (fields.answers as Record<string, unknown>)
          : null;
      if (
        typeof answers?.expectedTermId === "string" &&
        answers.expectedTermId.length > 0 &&
        survey.intakeTermId !== answers.expectedTermId
      ) {
        staleConflict();
      }
    }
  }
  if (operation === "admin.updatePairing" && typeof fields.id === "string") {
    if (!options?.prelockedScope) {
      await lockEntity(client, "program:period");
      await lockUsernameNamespace(client);
    }
    const { lockCatalogue } = await import("./qualifications");
    await lockCatalogue(client);
    const { lockPlannedRoomSchedule } = await import("./room-bookings");
    await lockPlannedRoomSchedule(client);
    if (typeof fields.expectedRoomVersion === "number") {
      const pairing = await client.pairing.findUnique({
        where: { id: fields.id },
        select: { roomVersion: true },
      });
      if (pairing?.roomVersion !== fields.expectedRoomVersion) {
        throw new TRPCError({
          code: "CONFLICT",
          message:
            "This pairing changed. Reload it before saving your schedule or room choice.",
        });
      }
    }
  }
  if (
    operation === "corrections.correctAttendance" &&
    typeof fields.id === "string"
  ) {
    if (!options?.prelockedScope) {
      const { lockAttendanceSchedule } = await import("./attendance-schedule");
      await lockAttendanceSchedule(client);
    }
    const selected = await client.session.findUnique({
      where: { id: fields.id },
      select: { id: true, mergeGroupId: true },
    });
    const primaryId = selected?.mergeGroupId ?? fields.id;
    await lockEntity(client, `attendance-correction:${primaryId}`);
    if (fields.expectedUpdatedAt !== undefined) {
      const expectedTime = z.coerce
        .date()
        .parse(fields.expectedUpdatedAt)
        .getTime();
      const primary = await client.session.findUnique({
        where: { id: primaryId },
        select: { updatedAt: true },
      });
      if (!primary || toTimestampMs(primary.updatedAt) !== expectedTime) {
        throw new TRPCError({
          code: "CONFLICT",
          message: "Attendance changed. Reload before correcting it.",
        });
      }
    }
  }
  if (
    operation === "corrections.correctPatrol" &&
    typeof fields.id === "string"
  ) {
    if (!options?.prelockedScope) {
      const { lockAttendanceSchedule } = await import("./attendance-schedule");
      await lockAttendanceSchedule(client);
    }
    const author = await client.patrol.findUnique({
      where: { id: fields.id },
      select: { crewUserId: true },
    });
    if (author && !options?.prelockedScope) {
      const { lockPatrolCreditOwner } = await import("./crew/patrol-credit");
      await lockPatrolCreditOwner(client, author.crewUserId, true);
    }
    await lockEntity(client, `patrol:${fields.id}`);
    if (fields.expectedUpdatedAt !== undefined) {
      const expectedTime = z.coerce
        .date()
        .parse(fields.expectedUpdatedAt)
        .getTime();
      const patrol = await client.patrol.findUnique({
        where: { id: fields.id },
        select: { updatedAt: true },
      });
      if (!patrol || toTimestampMs(patrol.updatedAt) !== expectedTime) {
        throw new TRPCError({
          code: "CONFLICT",
          message: "Patrol changed. Reload before correcting it.",
        });
      }
    }
  }
  if (operation === "admin.reviewCard" && typeof fields.id === "string") {
    if (!options?.prelockedScope) {
      await lockEntity(client, "program:period");
      await lockUsernameNamespace(client);
    }
    const { lockCorrectionAssignments } =
      await import("./recovery/adapters/correction-state");
    await lockCorrectionAssignments(client);
    const cardMeta = await client.disciplinaryCard.findUnique({
      where: { id: fields.id },
      select: { tuteeId: true },
    });
    if (cardMeta)
      await lockTuteeScopeInCanonicalOrder(client, cardMeta.tuteeId);
    if (fields.expectedUpdatedAt !== undefined) {
      const expectedTime = z.coerce
        .date()
        .parse(fields.expectedUpdatedAt)
        .getTime();
      const card = await client.disciplinaryCard.findUnique({
        where: { id: fields.id },
        select: { updatedAt: true },
      });
      if (!card || toTimestampMs(card.updatedAt) !== expectedTime) {
        staleConflict();
      }
    }
  }
  if (operation === "admin.updateTutor" && typeof fields.id === "string") {
    if (!options?.prelockedScope) {
      await lockEntity(client, "program:period");
      await lockUsernameNamespace(client);
      const linked =
        typeof client.user?.findFirst === "function"
          ? await client.user.findFirst({
              where: {
                tutorId: fields.id,
                mergedIntoId: null,
                recoveryVoidedAt: null,
              },
              select: { id: true },
            })
          : null;
      if (linked) {
        const { lockAccountProfile } = await import("./account-profile-lock");
        await lockAccountProfile(client, linked.id);
      }
    }
    const { lockCorrectionAssignments } =
      await import("./recovery/adapters/correction-state");
    await lockCorrectionAssignments(client);
    await lockEntity(client, `tutor:${fields.id}`);
    if (fields.expectedUpdatedAt !== undefined) {
      const expectedTime = z.coerce
        .date()
        .parse(fields.expectedUpdatedAt)
        .getTime();
      const tutor = await client.tutor.findUnique({
        where: { id: fields.id },
        select: { updatedAt: true },
      });
      if (!tutor || toTimestampMs(tutor.updatedAt) !== expectedTime) {
        staleConflict();
      }
    }
  }
  if (operation === "admin.updateTutee" && typeof fields.id === "string") {
    if (!options?.prelockedScope) {
      await lockEntity(client, "program:period");
      await lockUsernameNamespace(client);
      const linked =
        typeof client.user?.findFirst === "function"
          ? await client.user.findFirst({
              where: {
                studentId: fields.id,
                mergedIntoId: null,
                recoveryVoidedAt: null,
              },
              select: { id: true },
            })
          : null;
      if (linked) {
        const { lockAccountProfile } = await import("./account-profile-lock");
        await lockAccountProfile(client, linked.id);
      }
    }
    const { lockCatalogue } = await import("./qualifications");
    await lockCatalogue(client);
    const { lockSessionPlanning } = await import("./session-planning");
    await lockSessionPlanning(client);
    const signup =
      typeof client.studentSurvey?.findUnique === "function"
        ? await client.studentSurvey.findUnique({
            where: { tuteeId: fields.id },
            select: { id: true, email: true },
          })
        : null;
    if (signup) {
      const { lockStudentRequestReview } = await import("./request-invalidity");
      await lockStudentRequestReview(client, signup);
    }
    await lockEntity(client, `tutee:${fields.id}`);
    if (fields.expectedUpdatedAt !== undefined) {
      const expectedTime = z.coerce
        .date()
        .parse(fields.expectedUpdatedAt)
        .getTime();
      const tutee = await client.tutee.findUnique({
        where: { id: fields.id },
        select: { updatedAt: true },
      });
      if (!tutee || toTimestampMs(tutee.updatedAt) !== expectedTime) {
        staleConflict();
      }
    }
  }
  if (
    operation === "admin.assignTuteeToTutor" &&
    typeof fields.tuteeId === "string"
  ) {
    if (!options?.prelockedScope) {
      await lockEntity(client, "program:period");
      await lockUsernameNamespace(client);
    }
    const { lockCatalogue } = await import("./qualifications");
    await lockCatalogue(client);
    const { lockTuteeReviewsInOrder } = await import("./request-review");
    await lockTuteeReviewsInOrder(client, [fields.tuteeId]);
    if (fields.expectedUpdatedAt !== undefined) {
      const expectedTime = z.coerce
        .date()
        .parse(fields.expectedUpdatedAt)
        .getTime();
      const tutee = await client.tutee.findUnique({
        where: { id: fields.tuteeId },
        select: { updatedAt: true },
      });
      if (!tutee || toTimestampMs(tutee.updatedAt) !== expectedTime) {
        staleConflict();
      }
    }
  }
  if (
    operation === "admin.assignSignup" &&
    typeof fields.tuteeId === "string"
  ) {
    await lockEntity(client, "program:period");
    const { lockCatalogue } = await import("./qualifications");
    await lockCatalogue(client);
    const { lockLegacySignupReview, lockStudentRequestReview } =
      await import("./request-invalidity");
    const signup =
      typeof client.studentSurvey?.findUnique === "function"
        ? await client.studentSurvey.findUnique({
            where: { tuteeId: fields.tuteeId },
            select: { id: true, email: true },
          })
        : null;
    if (signup) await lockStudentRequestReview(client, signup);
    else await lockLegacySignupReview(client, fields.tuteeId);
    if (fields.expectedUpdatedAt !== undefined) {
      const expectedTime = z.coerce
        .date()
        .parse(fields.expectedUpdatedAt)
        .getTime();
      const tutee = await client.tutee.findUnique({
        where: { id: fields.tuteeId },
        select: { status: true, updatedAt: true },
      });
      if (
        tutee?.status !== "PENDING" ||
        toTimestampMs(tutee.updatedAt) !== expectedTime
      ) {
        staleConflict();
      }
    }
  }
  if (operation === "admin.setTuteeStatus" && typeof fields.id === "string") {
    if (!options?.prelockedScope) {
      await lockEntity(client, "program:period");
      await lockUsernameNamespace(client);
    }
    const { lockCorrectionAssignments } =
      await import("./recovery/adapters/correction-state");
    await lockCorrectionAssignments(client);
    await lockTuteeScopeInCanonicalOrder(client, fields.id);
    if (fields.expectedUpdatedAt !== undefined) {
      const expectedTime = z.coerce
        .date()
        .parse(fields.expectedUpdatedAt)
        .getTime();
      const tutee = await client.tutee.findUnique({
        where: { id: fields.id },
        select: { updatedAt: true },
      });
      if (!tutee || toTimestampMs(tutee.updatedAt) !== expectedTime) {
        staleConflict();
      }
    }
  }
  if (operation === "admin.declineSignup" && typeof fields.id === "string") {
    await lockEntity(client, "program:period");
    await lockUsernameNamespace(client);
    const { lockCatalogue } = await import("./qualifications");
    await lockCatalogue(client);
    const { lockSessionPlanning } = await import("./session-planning");
    await lockSessionPlanning(client);
    const { lockLegacySignupReview } = await import("./request-invalidity");
    await lockLegacySignupReview(client, fields.id);
    if (fields.expectedUpdatedAt !== undefined) {
      const expectedTime = z.coerce
        .date()
        .parse(fields.expectedUpdatedAt)
        .getTime();
      const tutee = await client.tutee.findUnique({
        where: { id: fields.id },
        select: { updatedAt: true },
      });
      if (!tutee || toTimestampMs(tutee.updatedAt) !== expectedTime) {
        staleConflict();
      }
    }
  }
  if (
    (operation === "admin.assignInterviewers" ||
      operation === "tutor.decideInterview") &&
    typeof fields.applicationId === "string"
  ) {
    if (!options?.prelockedScope) {
      await lockEntity(client, "program:period");
      await lockUsernameNamespace(client);
    }
    if (operation === "admin.assignInterviewers") {
      const { lockCorrectionAssignments } =
        await import("./recovery/adapters/correction-state");
      await lockCorrectionAssignments(client);
    }
    if (operation === "tutor.decideInterview") {
      const { lockPolicy } = await import("./policy-acceptance");
      await lockPolicy(client, "tutor-policy");
      const { lockCatalogue } = await import("./qualifications");
      await lockCatalogue(client);
      const { lockSessionPlanning } = await import("./session-planning");
      await lockSessionPlanning(client);
    }
    const { lockApplicationReview } = await import("./request-invalidity");
    await lockApplicationReview(client, fields.applicationId);
    if (fields.expectedUpdatedAt !== undefined) {
      const expectedTime = z.coerce
        .date()
        .parse(fields.expectedUpdatedAt)
        .getTime();
      const app = await client.tutorApplication.findUnique({
        where: { id: fields.applicationId },
        select: { updatedAt: true },
      });
      if (!app || toTimestampMs(app.updatedAt) !== expectedTime) {
        staleConflict();
      }
    }
  }
  if (
    operation === "admin.setApplicationStatus" &&
    typeof fields.id === "string"
  ) {
    if (!options?.prelockedScope) {
      await lockEntity(client, "program:period");
      await lockUsernameNamespace(client);
    }
    const { lockCorrectionAssignments } =
      await import("./recovery/adapters/correction-state");
    await lockCorrectionAssignments(client);
    const { lockApplicationReview } = await import("./request-invalidity");
    await lockApplicationReview(client, fields.id);
    if (fields.expectedUpdatedAt !== undefined) {
      const expectedTime = z.coerce
        .date()
        .parse(fields.expectedUpdatedAt)
        .getTime();
      const app = await client.tutorApplication.findUnique({
        where: { id: fields.id },
        select: { updatedAt: true },
      });
      if (!app || toTimestampMs(app.updatedAt) !== expectedTime) {
        staleConflict();
      }
    }
  }
  if (operation === "admin.updateTimeSlot" && includeAuthorityContext) {
    const { lockAttendanceSchedule } = await import("./attendance-schedule");
    await lockAttendanceSchedule(client, true);
  }
  if (operation === "messaging.setPermission") {
    const target = fields.target as
      { type?: unknown; role?: unknown; userId?: unknown } | undefined;
    const scope =
      target?.type === "ROLE" && typeof target.role === "string"
        ? `ROLE:${target.role}`
        : target?.type === "USER" && typeof target.userId === "string"
          ? `USER:${target.userId}`
          : null;
    if (scope) {
      await lockEntity(client, `message-permission:${scope}`);
      if (fields.expectedUpdatedAt !== undefined) {
        const expectedMs =
          fields.expectedUpdatedAt === null
            ? null
            : z.coerce.date().parse(fields.expectedUpdatedAt).getTime();
        const current = await client.messagePermission.findUnique({
          where: { scope },
          select: { updatedAt: true },
        });
        const actualMs = current ? toTimestampMs(current.updatedAt) : null;
        if (actualMs !== expectedMs) {
          staleConflict();
        }
      }
    }
  }
  if (operation === "messaging.moderate") {
    // Review authority does not grant access to legacy private deliveries. Reject before
    // collecting their sender/recipient metadata, as the live supervision handler does.
    const message = await client.directMessage.findFirst({
      where: { id: z.string().parse(fields.id), supervisable: true },
      select: { id: true },
    });
    if (!message) throw new TRPCError({ code: "NOT_FOUND" });
  }
  if (operation === "historicalAcademics.correctBatch") {
    const { ticket, ...proposal } = historicalApplyInput.parse(input);
    verifyHistoricalPreview(proposal, ticket);
    if (options?.prelockedScope) {
      await lockHistoricalCorrections(client, proposal, actorId, {
        prelockedProfiles: true,
      });
    } else {
      await lockHistoricalCorrections(client, proposal, actorId);
    }
    // Save exact named before/after records, original evidence and ownership. Rebuilding
    // this snapshot during approval rejects drift before any correction is appended.
    return capturedTargets({
      historicalAcademics: await previewHistoricalCorrectionsInTransaction(
        client,
        proposal,
      ),
      ...(includeAuthorityContext
        ? { authorityContext: await authoritySnapshot(client) }
        : {}),
    });
  }
  // A tutor may update intent while a staff proposal is pending. Lock catalogue
  // before the compound record to match live recordSubjectWillingness lock order.
  if (operation === "subjectAvailability.setWillingness") {
    const { lockCatalogue } = await import("./qualifications");
    await lockCatalogue(client);
    await lockEntity(
      client,
      `subject-willingness:${z.string().parse(fields.tutorId)}:${z.string().parse(fields.subjectId)}`,
    );
  }
  const ids = new Map<string, Set<string>>();
  const primary =
    operation === "admin.reorderCatalogue" && fields.kind === "levels"
      ? "SubjectLevel"
      : APPROVAL_OPERATIONS[operation]!;
  const collect = (value: unknown, key = "") => {
    const singular = key.replace(/Ids$/, "Id");
    const table =
      key === "id" || key === "ids" || key === "requestId"
        ? primary
        : operation === "admin.decideCrewApplication" &&
            singular === "applicationId"
          ? "CrewApplication"
          : idTables[singular];
    if (typeof value === "string" && table) {
      const set = ids.get(table) ?? new Set<string>();
      set.add(value);
      ids.set(table, set);
    } else if (Array.isArray(value)) value.forEach((v) => collect(v, key));
    else if (value && typeof value === "object" && !(value instanceof Date))
      Object.entries(value).forEach(([k, v]) => collect(v, k));
  };
  collect(input);
  if (includeAuthorityContext && operation === "interviewManagement.complete") {
    const applicationId = z.string().parse(fields.applicationId);
    const application = await client.tutorApplication.findUniqueOrThrow({
      where: { id: applicationId },
      include: { interviewers: true },
    });
    const { interviewServiceContext } = await import("./interview-hours");
    const service = await interviewServiceContext(
      client,
      applicationId,
      application,
    );
    reviewInterviewCompletion(
      application,
      service,
      interviewCompletionInput.parse(fields),
    );
    // Removed recipients still belong to the proposed correction's before
    // evidence. Capture their identities/source rows, even when absent from both
    // the new attendance selection and the current voting panel.
    const tutors = ids.get("Tutor") ?? new Set<string>();
    for (const tutorId of service.eligibleTutorIds) tutors.add(tutorId);
    ids.set("Tutor", tutors);
  }
  if (
    includeReviewPresentation &&
    operation === "corrections.correctAttendance"
  ) {
    // The correction owns a combined attendance block. Capture the same union
    // the executor validates, so sibling students cannot look newly added.
    const selected = await client.session.findUnique({
      where: { id: z.string().parse(fields.id) },
      select: { id: true, mergeGroupId: true },
    });
    if (selected) {
      const primaryId = selected.mergeGroupId ?? selected.id;
      const sessions = await client.session.findMany({
        where: { OR: [{ id: primaryId }, { mergeGroupId: primaryId }] },
        select: { id: true },
      });
      ids.set("Session", new Set(sessions.map((row) => row.id)));
    }
  }
  // A room-only proposal owns the complete explicit group, including sibling
  // membership/roster/version evidence. Approval never silently targets a later unit.
  if (
    ["admin.setPairingRoom", "admin.retryRoomAllocation"].includes(operation)
  ) {
    await lockEntity(client, "program:period");
    const { lockPlannedRoomSchedule } = await import("./room-bookings");
    await lockPlannedRoomSchedule(client);
    const selected = await client.pairing.findUnique({
      where: { id: z.string().parse(fields.id) },
      select: { groupId: true, roomVersion: true },
    });
    if (
      typeof fields.expectedRoomVersion === "number" &&
      selected?.roomVersion !== fields.expectedRoomVersion
    ) {
      throw new TRPCError({
        code: "CONFLICT",
        message:
          "This pairing changed. Reload it before saving your schedule or room choice.",
      });
    }
    if (selected?.groupId) {
      const members = await client.pairing.findMany({
        where: { groupId: selected.groupId },
        select: { id: true },
      });
      const pairingIds = ids.get("Pairing") ?? new Set<string>();
      members.forEach((member) => pairingIds.add(member.id));
      ids.set("Pairing", pairingIds);
    }
  }
  if (operation === "admin.autoAssignUnassignedRooms") {
    if (!options?.prelockedScope) {
      await lockEntity(client, "program:period");
    }
    const { lockPlannedRoomSchedule } = await import("./room-bookings");
    await lockPlannedRoomSchedule(client);
    const selected = await client.pairing.findMany({
      where: { id: { in: [...(ids.get("Pairing") ?? [])] } },
      select: { id: true, groupId: true, roomVersion: true },
    });
    if (Array.isArray(fields.targets)) {
      const byId = new Map(selected.map((row) => [row.id, row]));
      for (const rawTarget of fields.targets) {
        if (!rawTarget || typeof rawTarget !== "object") continue;
        const target = rawTarget as {
          id?: unknown;
          expectedRoomVersion?: unknown;
        };
        if (typeof target.id !== "string") continue;
        const live = byId.get(target.id);
        if (!live) {
          throw new TRPCError({
            code: "CONFLICT",
            message:
              "Pairings or room assignments changed. Reload before assigning rooms.",
          });
        }
        if (
          typeof target.expectedRoomVersion === "number" &&
          live.roomVersion !== target.expectedRoomVersion
        ) {
          throw new TRPCError({
            code: "CONFLICT",
            message:
              "This pairing changed. Reload it before saving your schedule or room choice.",
          });
        }
      }
    }
    const groupIds = [
      ...new Set(selected.flatMap((row) => (row.groupId ? [row.groupId] : []))),
    ];
    if (groupIds.length) {
      const members = await client.pairing.findMany({
        where: { groupId: { in: groupIds } },
        select: { id: true },
      });
      const pairingIds = ids.get("Pairing") ?? new Set<string>();
      members.forEach((member) => pairingIds.add(member.id));
      ids.set("Pairing", pairingIds);
      // Group primary drives allocation intent; capture it as immutable review
      // evidence even when no member's own room version changes.
      ids.set("PairingGroup", new Set(groupIds));
    }
  }
  if (automaticRoomIntent) ids.delete("Room");
  if (
    operation === "admin.updateTimeSlot" &&
    includeAuthorityContext &&
    fields.preserveHistory !== true
  ) {
    const sessions = await slotAttendance(client, z.string().parse(fields.id));
    if (sessions.length) {
      ids.set("Session", new Set(sessions.map((session) => session.id)));
      ids.set("Tutor", new Set(sessions.map((session) => session.tutorId)));
    }
  }
  if (
    includeAuthorityContext &&
    primary === "TutorApplication" &&
    ids.get("TutorApplication")?.size
  ) {
    const assignments = await client.interviewAssignment.findMany({
      where: { applicationId: { in: [...ids.get("TutorApplication")!] } },
      select: { tutorId: true },
    });
    const tutors = ids.get("Tutor") ?? new Set<string>();
    for (const row of assignments) tutors.add(row.tutorId);
    if (tutors.size) ids.set("Tutor", tutors);
  }
  if (includeAuthorityContext && ids.get("TutorMeeting")?.size) {
    const participants = await client.meetingAttendance.findMany({
      where: { meetingId: { in: [...ids.get("TutorMeeting")!] } },
      select: { tutorId: true },
    });
    const tutors = ids.get("Tutor") ?? new Set<string>();
    for (const row of participants) tutors.add(row.tutorId);
    if (tutors.size) ids.set("Tutor", tutors);
  }
  if (
    operation === "admin.requeueTutorTutees" &&
    typeof fields.tutorId === "string"
  ) {
    const pairings = await client.pairing.findMany({
      where: { tutorId: fields.tutorId },
      select: { id: true, tutees: { select: { tuteeId: true } } },
    });
    if (pairings.length) {
      const pairingIds = ids.get("Pairing") ?? new Set<string>();
      const tuteeIds = ids.get("Tutee") ?? new Set<string>();
      for (const pairing of pairings) {
        pairingIds.add(pairing.id);
        for (const link of pairing.tutees) tuteeIds.add(link.tuteeId);
      }
      ids.set("Pairing", pairingIds);
      if (tuteeIds.size) ids.set("Tutee", tuteeIds);
    }
  }
  if (primary === "TutorStatusRequest") {
    const statusRequest = await client.tutorStatusRequest.findUnique({
      where: { id: z.string().parse(fields.requestId) },
    });
    if (statusRequest) {
      const tutors = ids.get("Tutor") ?? new Set<string>();
      tutors.add(statusRequest.tutorId);
      ids.set("Tutor", tutors);
      const owner =
        typeof client.user?.findUnique === "function"
          ? await client.user.findUnique({
              where: { tutorId: statusRequest.tutorId },
              select: { id: true },
            })
          : null;
      if (owner) {
        const users = ids.get("User") ?? new Set<string>();
        users.add(owner.id);
        ids.set("User", users);
      }
    }
  }
  if (primary === "CrewStatusRequest") {
    const statusRequest = await client.crewStatusRequest.findUnique({
      where: { id: z.string().parse(fields.requestId) },
    });
    if (statusRequest) {
      const users = ids.get("User") ?? new Set<string>();
      users.add(statusRequest.userId);
      ids.set("User", users);
    }
  }
  if (primary === "SessionFlag") {
    const flag = await client.sessionFlag.findUnique({
      where: { id: z.string().parse(fields.flagId) },
      select: {
        sessionId: true,
        tutorId: true,
        session: { select: { id: true, mergeGroupId: true } },
      },
    });
    if (flag) {
      const primarySessionId = flag.session?.mergeGroupId ?? flag.sessionId;
      const blockSessions =
        typeof client.session?.findMany === "function"
          ? await client.session.findMany({
              where: {
                OR: [
                  { id: primarySessionId },
                  { mergeGroupId: primarySessionId },
                ],
              },
              select: { id: true },
            })
          : [];
      const sessions = ids.get("Session") ?? new Set<string>();
      sessions.add(flag.sessionId);
      for (const session of blockSessions) sessions.add(session.id);
      ids.set("Session", sessions);
      if (flag.tutorId) {
        const tutors = ids.get("Tutor") ?? new Set<string>();
        tutors.add(flag.tutorId);
        ids.set("Tutor", tutors);
      }
    }
  }
  if (primary === "TuteeRemovalRequest") {
    const removal = await client.tuteeRemovalRequest.findUnique({
      where: { id: z.string().parse(fields.requestId) },
    });
    if (removal) ids.set("Tutee", new Set([removal.tuteeId]));
  }
  if (primary === "AccountAppeal") {
    const appeal = await client.accountAppeal.findUnique({
      where: { id: z.string().parse(fields.appealId) },
    });
    if (appeal) ids.set("User", new Set([appeal.userId]));
  }
  if (primary === "StudentSignupAppeal") {
    const appeal = await client.studentSignupAppeal.findUnique({
      where: { id: z.string().parse(fields.id) },
    });
    if (appeal) ids.set("StudentSurvey", new Set([appeal.surveyId]));
  }
  const targets: Record<string, unknown> = {};
  // Other student decisions still review exactly one request or assignment.
  if (primary === "StudentRequestReview") {
    const review = await client.studentRequestReview.findUnique({
      where: { id: z.string().parse(fields.id) },
    });
    if (review?.surveyId) ids.set("StudentSurvey", new Set([review.surveyId]));
    if (review?.pairingId) ids.set("Pairing", new Set([review.pairingId]));
    if (review?.legacyTuteeId)
      ids.set("Tutee", new Set([review.legacyTuteeId]));
    if (fields.approve === true && review?.kind === "STUDENT_ABORT") {
      const { lockQuarterWithdrawalScope } =
        await import("./student-quarter-withdrawal");
      let scope;
      if (options?.prelockedScope) {
        scope = await lockQuarterWithdrawalScope(
          client,
          { reviewId: review.id },
          { prelockedProfiles: true },
        );
      } else {
        scope = await lockQuarterWithdrawalScope(client, {
          reviewId: review.id,
        });
      }
      // Capture the complete consequence while the same scope locks protect
      // proposal creation and replay. A pre-upgrade proposal lacks this
      // evidence and must be reviewed again before a wider decision.
      targets.studentQuarterWithdrawal = {
        ...scope.evidence,
        enrollmentCount: scope.surveys.length + scope.manual.length,
      };
    }
  }
  const surveyIds = ids.get("StudentSurvey");
  if (surveyIds?.size) {
    const surveys = await client.studentSurvey.findMany({
      where: { id: { in: [...surveyIds] } },
      select: { tuteeId: true },
    });
    const tutees = ids.get("Tutee") ?? new Set<string>();
    for (const survey of surveys)
      if (survey.tuteeId) tutees.add(survey.tuteeId);
    if (tutees.size) ids.set("Tutee", tutees);
  }
  if (operation === "admin.declineSignup" && typeof fields.id === "string") {
    // A pending participation review or publication can appear without changing
    // roster.updatedAt. Approval must review the same exact decline boundary.
    const id = fields.id;
    const [
      reviews,
      removals,
      surveys,
      consolidations,
      attendance,
      publication,
    ] = await Promise.all([
      client.studentRequestReview.findMany({
        where: { legacyTuteeId: id, state: "PENDING" },
        select: { id: true, kind: true, state: true },
        orderBy: { id: "asc" },
      }),
      client.tuteeRemovalRequest.findMany({
        where: { tuteeId: id, state: "PENDING" },
        select: { id: true, kind: true, state: true },
        orderBy: { id: "asc" },
      }),
      client.studentSurvey.findMany({
        where: { tuteeId: id },
        select: { id: true, state: true },
        orderBy: { id: "asc" },
      }),
      client.participantConsolidation.findMany({
        where: {
          kind: "TUTEE",
          active: true,
          OR: [{ sourceId: id }, { targetId: id }],
        },
        orderBy: { sourceId: "asc" },
      }),
      client.sessionTutee.count({ where: { tuteeId: id } }),
      client.sessionPlanParticipant.count({ where: { tuteeId: id } }),
    ]);
    targets.legacySignupDeclineContext = {
      reviews,
      removals,
      surveys,
      consolidations,
      attendance,
      publication,
    };
  }
  // New captures opt in; replay selects this exact shape only when the immutable
  // request has the version marker. Old proposals retain their original digest
  // and missing originals, without backfilling from today's account/defaults.
  if (
    includeReviewPresentation &&
    [
      "admin.updateAccountProfile",
      "admin.updateAccountUsername",
      "program.setFeaturePending",
      "program.setSignupWindow",
      "corrections.correctAttendance",
    ].includes(operation)
  ) {
    const presentation: Record<string, unknown> = { version: 1 };
    if (operation === "program.setFeaturePending") {
      const key = z.nativeEnum(ProgramFeatureKey).parse(fields.key);
      const feature = await client.programFeature.findUnique({
        where: { key },
      });
      presentation.feature = {
        key,
        effective: feature?.enabled ?? DEFAULT_FEATURES[key],
        pending: feature?.pendingEnabled ?? null,
        source: feature ? "stored" : "default",
      };
    }
    if (operation === "program.setSignupWindow")
      presentation.timeZone = await getProgramTimeZone(client);
    targets.reviewPresentation = presentation;
  }
  if (primary === "ProgramCalendarDay") {
    const notices = await client.programCalendarDay.findMany({
      where: { date: z.string().parse(fields.date) },
    });
    // Backfilled single-day rows keep pre-migration approval fingerprints. A real
    // range retains its endpoint; every later edit also advances the row version.
    targets.programCalendar = notices.map(
      ({ endDate, schedulingEffect, ...notice }) => ({
        ...notice,
        ...(endDate === notice.date ? {} : { endDate }),
        // Additive default preserves unchanged pre-policy approval fingerprints.
        ...(schedulingEffect === "NOTICE" ? {} : { schedulingEffect }),
      }),
    );
  }
  if (operation === "admin.reorderRooms")
    targets.roomOrder = await client.room.findMany({
      orderBy: [{ programOrder: "asc" }, { name: "asc" }, { id: "asc" }],
      select: { id: true, name: true, programOrder: true },
    });
  if (operation === "admin.createTutor") {
    const graduated = fields.academicallyGraduated === true;
    const gradeLevel =
      typeof fields.gradeLevel === "number" ? fields.gradeLevel : null;
    if (graduated && gradeLevel != null) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "Graduated cannot have a current grade.",
      });
    }
    const { configuredNewNames } = await import("./program/name-fields");
    const { assertPrimaryName, assertOfferedGrade } =
      await import("./program/profile-policy");
    const configured = await configuredNewNames(
      client,
      {
        firstName:
          typeof fields.firstName === "string" ? fields.firstName : undefined,
        lastName:
          typeof fields.lastName === "string" ? fields.lastName : undefined,
        preferredName:
          typeof fields.preferredName === "string"
            ? fields.preferredName
            : null,
        alternativeNames:
          typeof fields.alternativeNames === "string"
            ? fields.alternativeNames
            : null,
      },
      "TUTOR",
      true,
    );
    await assertPrimaryName(
      client,
      `${configured.firstName ?? (typeof fields.firstName === "string" ? fields.firstName : "")} ${configured.lastName ?? (typeof fields.lastName === "string" ? fields.lastName : "")}`,
    );
    await assertOfferedGrade(client, gradeLevel);
  }
  if (operation === "admin.createTutee") {
    const graduated = fields.academicallyGraduated === true;
    const rawGrade =
      typeof fields.gradeLevel === "string" ? fields.gradeLevel : null;
    if (graduated && rawGrade != null) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "Graduated cannot have a current grade.",
      });
    }
    const { configuredNewNames, configuredLegacyIntakeName } =
      await import("./program/name-fields");
    const { assertPrimaryName, assertOfferedGrade } =
      await import("./program/profile-policy");
    const { fullPersonName } = await import("~/lib/person-name");
    const { normalizeGrade } = await import("~/lib/academics");
    let englishName =
      typeof fields.englishName === "string" ? fields.englishName : "";
    if (
      fields.firstName !== undefined ||
      fields.lastName !== undefined ||
      fields.preferredName !== undefined
    ) {
      const names = await configuredNewNames(
        client,
        {
          firstName:
            typeof fields.firstName === "string"
              ? fields.firstName
              : undefined,
          lastName:
            typeof fields.lastName === "string" ? fields.lastName : undefined,
          preferredName:
            typeof fields.preferredName === "string"
              ? fields.preferredName
              : null,
          alternativeNames:
            typeof fields.alternativeNames === "string"
              ? fields.alternativeNames
              : null,
        },
        "STUDENT",
        true,
      );
      englishName = fullPersonName(names);
    } else {
      englishName = await configuredLegacyIntakeName(
        client,
        englishName,
        "STUDENT",
      );
    }
    await assertPrimaryName(client, englishName);
    await assertOfferedGrade(client, normalizeGrade(rawGrade).gradeLevel);
  }
  if (operation === "admin.createRoom" && typeof fields.name === "string") {
    const { lockProgramRooms } = await import("./room-order");
    await lockProgramRooms(client);
    const existing = await client.room.findUnique({
      where: { name: fields.name },
      select: { id: true },
    });
    if (existing) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "A room with this name already exists.",
      });
    }
  }
  if (operation === "admin.updateRoom" && typeof fields.id === "string") {
    const { lockProgramRooms } = await import("./room-order");
    await lockProgramRooms(client);
    const room = await client.room.findUnique({
      where: { id: fields.id },
      select: { id: true, name: true },
    });
    if (typeof fields.expectedName === "string") {
      if (room?.name !== fields.expectedName) {
        staleConflict();
      }
    } else if (!room) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: "Room not found.",
      });
    }
    if (typeof fields.name === "string" && fields.name !== room.name) {
      const duplicate = await client.room.findUnique({
        where: { name: fields.name },
        select: { id: true },
      });
      if (duplicate && duplicate.id !== room.id) {
        throw new TRPCError({
          code: "CONFLICT",
          message: "A room with this name already exists.",
        });
      }
    }
  }
  if (operation === "admin.deleteRoom" && typeof fields.id === "string") {
    const { lockProgramRooms } = await import("./room-order");
    await lockProgramRooms(client);
    const room = await client.room.findUnique({
      where: { id: fields.id },
      select: { id: true },
    });
    if (!room) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: "Room not found.",
      });
    }
    if (
      typeof client.pairing?.count === "function" &&
      typeof client.session?.count === "function" &&
      typeof client.patrolObservation?.count === "function" &&
      typeof client.sessionPlanCohort?.count === "function" &&
      typeof client.sessionPlanningOffer?.count === "function" &&
      typeof client.sessionPlanningSuggestion?.count === "function"
    ) {
      const { lockSessionPlanning } = await import("./session-planning");
      await lockSessionPlanning(client);
      const [
        used,
        actual,
        patrolObservations,
        plannedCohorts,
        planningOffers,
        planningSuggestions,
      ] = await Promise.all([
        client.pairing.count({ where: { roomId: fields.id } }),
        client.session.count({ where: { actualRoomId: fields.id } }),
        client.patrolObservation.count({ where: { roomId: fields.id } }),
        client.sessionPlanCohort.count({ where: { roomId: fields.id } }),
        client.sessionPlanningOffer.count({ where: { roomId: fields.id } }),
        client.sessionPlanningSuggestion.count({ where: { roomId: fields.id } }),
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
    }
  }
  if (
    operation === "admin.updateRoomUnavailability" &&
    typeof fields.id === "string" &&
    fields.expectedBlock &&
    typeof fields.expectedBlock === "object"
  ) {
    const { lockPlannedRoomSchedule } = await import("./room-bookings");
    await lockPlannedRoomSchedule(client);
    const expectedBlock = z
      .object({
        dayOfWeek: z.number().int().min(1).max(7),
        startMin: z.number().int().min(0).max(1439),
        endMin: z.number().int().min(1).max(1440),
        reason: z.string().nullable(),
      })
      .parse(fields.expectedBlock);
    const block = await client.roomUnavailability.findUnique({
      where: { id: fields.id },
      select: { dayOfWeek: true, startMin: true, endMin: true, reason: true },
    });
    if (!block) {
      staleConflict();
    }
    if (
      block.dayOfWeek !== expectedBlock.dayOfWeek ||
      block.startMin !== expectedBlock.startMin ||
      block.endMin !== expectedBlock.endMin ||
      (block.reason ?? null) !== (expectedBlock.reason ?? null)
    ) {
      staleConflict();
    }
  }
  if (includeAuthorityContext) {
    // A versioned marker lets old immutable requests keep their original fingerprint.
    // Global settings and the complete period matter even for operations with no row ID.
    targets.authorityContext = await authoritySnapshot(client);
  }
  if (primary === "StudentAppeal") {
    const appealId = z.string().parse(fields.id);
    let appeal = await client.studentAppeal.findUnique({
      where: { id: appealId },
    });
    if (operation === "student.decideAppeal" && appeal) {
      // program:period, identity:username-namespace, and lockCorrectionAssignments
      // (course-catalogue -> planned-room-schedule -> session-planning) were already
      // acquired earlier in proposalTargets before locking tutee/survey scope here.
      await lockTuteeScopeInCanonicalOrder(client, appeal.studentId);
      appeal = await client.studentAppeal.findUnique({
        where: { id: appealId },
      });
    }
    if (
      operation === "student.decideAppeal" &&
      fields.expectedUpdatedAt !== undefined
    ) {
      const expectedTime = z.coerce
        .date()
        .parse(fields.expectedUpdatedAt)
        .getTime();
      const liveTime =
        appeal?.updatedAt instanceof Date
          ? appeal.updatedAt.getTime()
          : appeal?.updatedAt
            ? new Date(String(appeal.updatedAt)).getTime()
            : null;
      if (appeal?.state !== "PENDING" || liveTime !== expectedTime)
        throw new TRPCError({
          code: "CONFLICT",
          message: "This appeal was already reviewed. Refresh the page.",
        });
    }
    if (appeal) {
      ids.set("DisciplinaryCard", new Set([appeal.cardId]));
      ids.set("Tutee", new Set([appeal.studentId]));
    }
  }
  const cards = ids.get("DisciplinaryCard");
  if (cards?.size) {
    const rows = await client.disciplinaryCard.findMany({
      where: { id: { in: [...cards] } },
      select: { tuteeId: true },
    });
    const tutees = ids.get("Tutee") ?? new Set<string>();
    for (const row of rows) tutees.add(row.tuteeId);
    ids.set("Tutee", tutees);
  }
  if (primary === "ProgramSettings") {
    const settings = await client.programSettings.findUnique({
      where: { id: "program" },
    });
    if (
      operation === "program.setCaptcha" &&
      typeof fields.expectedVersion === "number" &&
      (settings?.captchaVersion ?? 0) !== fields.expectedVersion
    ) {
      throw new TRPCError({ code: "CONFLICT", message: "CAPTCHA_CHANGED" });
    }
    if (
      operation === "program.setProfilePolicy" &&
      fields.expectedPolicy !== undefined
    ) {
      const expectedPolicy = profilePolicySchema.parse(fields.expectedPolicy);
      const beforePolicy = {
        requireLatinNames: true,
        requireLatinLegalNames: false,
        usePreferredNames: settings?.usePreferredNames ?? true,
        showAlternateNames: settings?.showAlternateNames ?? false,
        offeredGrades: canonicalOfferedGrades(
          settings?.offeredGrades ?? ALL_GRADES,
        ),
      };
      if (JSON.stringify(beforePolicy) !== JSON.stringify(expectedPolicy))
        throw new TRPCError({
          code: "CONFLICT",
          message: "PROFILE_POLICY_CHANGED",
        });
    }
    if (
      operation === "program.setSignupField" &&
      typeof fields.expectedState === "string"
    ) {
      const form = signupFormSchema.parse(fields.form);
      const fieldKey = z.string().parse(fields.field);
      const currentState = signupSettings(settings?.signupFields)[form][
        fieldKey
      ];
      if (currentState !== fields.expectedState)
        throw new TRPCError({
          code: "CONFLICT",
          message: "The field changed. Reload settings and try again.",
        });
    }
    if (
      operation === "program.setSignupContactOptions" &&
      typeof fields.expectedVersion === "number"
    ) {
      const currentConfig = tuteeContactConfig(settings?.signupFields);
      if (currentConfig.version !== fields.expectedVersion)
        throw new TRPCError({
          code: "CONFLICT",
          message: "Contact options changed. Reload settings and try again.",
        });
    }
    if (
      operation === "program.setEmailNotifications" &&
      typeof fields.expectedEnabled === "boolean" &&
      (settings?.emailNotificationsEnabled ?? false) !== fields.expectedEnabled
    ) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "The setting changed. Reload and try again.",
      });
    }
    if (
      operation === "program.setSecondaryEmailBinding" &&
      typeof fields.expectedEnabled === "boolean" &&
      (settings?.secondaryEmailBindingEnabled ?? true) !==
        fields.expectedEnabled
    ) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "The setting changed. Reload and try again.",
      });
    }
    if (
      operation === "program.setTimeZone" &&
      typeof fields.expectedTimeZone === "string" &&
      (settings?.timeZone ?? DEFAULT_TIME_ZONE) !== fields.expectedTimeZone
    ) {
      throw new TRPCError({
        code: "CONFLICT",
        message:
          "The program time zone changed. Reload and review the latest setting.",
      });
    }
    if (
      operation === "program.setTimingSettings" &&
      typeof fields.expectedVersion === "number" &&
      (settings?.timingIntervalsVersion ?? 0) !== fields.expectedVersion
    ) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "Time interval settings changed. Reload and try again.",
      });
    }
    targets.programSettings = settings;
  }
  if (primary === "ProgramFeature") {
    const featureKey = z.nativeEnum(ProgramFeatureKey).parse(fields.key);
    if (
      operation === "program.setFeaturePending" &&
      typeof fields.expectedRevision === "number"
    ) {
      const rows = await client.programFeature.findMany({
        where: { key: featureKey },
      });
      if ((rows[0]?.revision ?? 0) !== fields.expectedRevision) {
        staleConflict();
      }
      targets.programFeature = rows.map(
        ({ revision: _revision, ...row }) => row,
      );
    } else {
      targets.programFeature = await client.programFeature.findMany({
        where: { key: featureKey },
        omit: { revision: true },
      });
    }
  }
  if (primary === "Term") {
    const active = await client.term.findFirst({
      where: { active: true },
      orderBy: { createdAt: "desc" },
      omit: {
        nextRecruitmentRevision: true,
        signupOpeningStateSince: true,
        signupFirstOpenedAt: true,
        continuationSourceTermId: true,
        continuationQuarterTransition: true,
      },
    });
    if (
      operation === "program.setSignupWindow" ||
      operation === "program.setPeriodEndDate"
    ) {
      if (!active)
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: "Create an active program period first.",
        });
      if (
        typeof fields.expectedTermId === "string" &&
        fields.expectedTermId.length > 0 &&
        active.id !== fields.expectedTermId
      )
        throw new TRPCError({
          code: "CONFLICT",
          message: "The program period changed. Reload before saving.",
        });
      if (operation === "program.setPeriodEndDate") {
        const currentEndDate = termDateKey(active.endDate);
        const expectedEndDate =
          typeof fields.expectedEndDate === "string"
            ? fields.expectedEndDate
            : null;
        if (currentEndDate !== expectedEndDate) {
          throw new TRPCError({
            code: "CONFLICT",
            message: PERIOD_END_DATE_CONFLICT_MESSAGE,
          });
        }
        const currentStartDate = termDateKey(active.startDate);
        if (
          typeof fields.endDate === "string" &&
          currentStartDate &&
          fields.endDate < currentStartDate
        ) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: PERIOD_END_DATE_BEFORE_START_MESSAGE,
          });
        }
      }
    }
    targets.term =
      operation === "program.setPeriodEndDate" && active
        ? {
            ...active,
            startDate: termDateKey(active.startDate),
            endDate: termDateKey(active.endDate),
          }
        : active;
  }
  if (operation === "messaging.restrict")
    targets.restriction = await client.messageRestriction.findUnique({
      where: { userId: z.string().parse(fields.userId) },
    });
  if (primary === "Language")
    targets.languages = await client.language.findMany({
      orderBy: { code: "asc" },
    });
  if (primary === "MessagePermission")
    targets.messagePermissions = await client.messagePermission.findMany({
      orderBy: { scope: "asc" },
    });
  if (operation === "departure.setState") {
    const departure = await client.schoolDeparture.findUnique({
      where: { userId: z.string().parse(fields.userId) },
    });
    if (
      typeof fields.expectedRevision === "number" &&
      (departure?.revision ?? 0) !== fields.expectedRevision
    ) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "Departure changed. Reload and review the current record.",
      });
    }
    targets.departure = departure;
  }
  if (operation === "admin.updateAccountAcademics")
    targets.academic = await client.academicProfile.findUnique({
      where: { userId: z.string().parse(fields.userId) },
    });
  // Approval consequences include the complete ordered catalogue and concrete eligibility.
  if (
    operation === "interviewManagement.qualify" ||
    operation === "admin.saveCourseGroup" ||
    operation === "admin.importCourseGroups" ||
    operation === "admin.importSubjects" ||
    operation === "admin.reorderCatalogue"
  ) {
    targets.catalogue = await client.subject.findMany({
      orderBy: { id: "asc" },
    });
    targets.levels = await client.subjectLevel.findMany({
      orderBy: { id: "asc" },
    });
    targets.groups = await client.courseGroup.findMany({
      orderBy: { id: "asc" },
    });
  }
  // New block edit/removal requests retain a readable room identity. Older
  // immutable requests keep their original evidence shape during replay.
  if (includeRoomBlockContext && primary === "RoomUnavailability") {
    const block =
      typeof fields.id === "string"
        ? await client.roomUnavailability.findUnique({
            where: { id: fields.id },
            select: { roomId: true },
          })
        : null;
    const roomId =
      block?.roomId ??
      (typeof fields.roomId === "string" ? fields.roomId : null);
    targets.roomBlockContext = roomId
      ? await client.room.findUnique({
          where: { id: roomId },
          select: { id: true, name: true },
        })
      : null;
  }
  // Recipient identities/names are review evidence too. A changed filtered audience must
  // be proposed again, rather than silently expanding when an administrator approves it.
  if (operation === "admin.createAnnouncement") {
    const audience = announcementAudienceSchema.parse(fields.audience ?? {});
    targets.announcementRecipients = selectAnnouncementRecipients(
      await announcementCandidates(client),
      audience,
    )
      .map(({ id, name }) => ({ id, name }))
      .sort((a, b) => a.id.localeCompare(b.id));
  }
  if (primary === "SchoolCalendarDay")
    targets.calendar = await client.schoolCalendarDay.findMany({
      where:
        operation === "student.setCalendarHoliday" ||
        operation === "student.resetCalendarHoliday"
          ? {
              date: {
                gte: z.string().parse(fields.from),
                lte: z.string().parse(fields.to),
              },
            }
          : operation === "student.updateCalendarHoliday"
            ? {
                date: {
                  in: schoolCalendarHolidayUnionDates(
                    z.string().parse(fields.originalFrom),
                    z.string().parse(fields.originalTo),
                    z.string().parse(fields.from),
                    z.string().parse(fields.to),
                  ),
                },
              }
            : { date: z.string().parse(fields.date) },
      orderBy: { date: "asc" },
    });
  if (primary === "StudentSettings") {
    if (operation === "student.setFeedbackSettings") {
      await lockEntity(client, "student-settings:program");
    }
    const settingsRows = await client.studentSettings.findMany({
      where: { id: "program" },
    });
    if (
      operation === "student.setFeedbackSettings" &&
      typeof fields.expectedShare === "boolean"
    ) {
      const currentShare = settingsRows[0]?.shareFeedbackWithTutors ?? false;
      if (currentShare !== fields.expectedShare)
        throw new TRPCError({
          code: "CONFLICT",
          message: "The setting changed. Reload and try again.",
        });
    }
    targets.settings = settingsRows;
  }
  // Review the content a translation decision will publish, including its live destination.
  if (primary === "TranslationDraft") {
    const draftId = z.string().parse(fields.id);
    if (operation === "translationReview.decide") {
      if (!options?.prelockedScope) {
        await lockUsernameNamespace(client);
        await lockEntity(client, "translation:destinations");
      }
      await lockEntity(client, `translation:${draftId}`);
    }
    const draft = await client.translationDraft.findUnique({
      where: { id: draftId },
    });
    if (
      operation === "translationReview.decide" &&
      fields.expectedUpdatedAt !== undefined
    ) {
      const expectedTime = z.coerce
        .date()
        .parse(fields.expectedUpdatedAt)
        .getTime();
      if (
        draft?.state !== "PENDING" ||
        toTimestampMs(draft.updatedAt) !== expectedTime
      ) {
        throw new TRPCError({
          code: "CONFLICT",
          message: "This draft changed or was already reviewed.",
        });
      }
    }
    if (draft)
      targets.destination = await proposalTargets(
        client,
        draft.operation,
        superjson.serialize(draft.payload),
        false,
        false,
        undefined,
        false,
        false,
        options,
      );
  }
  // Content editors identify rows by compound keys; include missing rows as empty evidence.
  if (primary === "HomeContent")
    targets.content = await client.homeContent.findMany({
      where: {
        key:
          operation === "home.setAboutMode"
            ? "about.useCustom"
            : z.string().parse(fields.key),
      },
      orderBy: { locale: "asc" },
    });
  if (primary === "MessageOverride")
    targets.translation = await client.messageOverride.findMany({
      where: {
        key: z.string().parse(fields.key),
        locale: z.string().parse(fields.locale),
      },
      orderBy: { id: "asc" },
    });
  if (primary === "PolicyDocument") {
    const slug = z.string().parse(fields.slug);
    const locale = z.string().parse(fields.locale);
    if (
      operation === "admin.upsertPolicy" ||
      operation === "admin.deletePolicyLocale"
    ) {
      await lockEntity(client, `policy:${slug}`);
    }
    if (operation === "admin.upsertPolicy") {
      const { requireTranslationLocale } = await import(
        "./translation-destination"
      );
      await requireTranslationLocale(client, locale);
    }
    const policyRows = await client.policyDocument.findMany({
      where: { slug, locale },
      orderBy: { id: "asc" },
    });
    if (
      (operation === "admin.upsertPolicy" ||
        operation === "admin.deletePolicyLocale") &&
      fields.expectedUpdatedAt !== undefined
    ) {
      const expectedTime =
        fields.expectedUpdatedAt === null
          ? null
          : z.coerce.date().parse(fields.expectedUpdatedAt).getTime();
      const existing = policyRows[0];
      const liveTime =
        existing?.updatedAt instanceof Date
          ? existing.updatedAt.getTime()
          : existing?.updatedAt
            ? new Date(String(existing.updatedAt)).getTime()
            : null;
      if (liveTime !== expectedTime) staleConflict();
    }
    targets.policy = policyRows;
  }
  if (primary === "PageLayout") {
    const ownerKey = z.string().parse(fields.owner);
    if (operation === "home.setLayout") {
      if (!options?.prelockedScope) {
        await lockUsernameNamespace(client);
        await lockEntity(client, "translation:destinations");
      }
      await lockEntity(client, "home:images");
      await lockEntity(client, `home:layout:${ownerKey}`);
    }
    const layoutRows = await client.pageLayout.findMany({
      where: { ownerKey },
    });
    if (
      operation === "home.setLayout" &&
      fields.expectedUpdatedAt !== undefined
    ) {
      const expectedTime =
        fields.expectedUpdatedAt === null
          ? null
          : z.coerce.date().parse(fields.expectedUpdatedAt).getTime();
      const existing = layoutRows[0];
      const liveTime = existing ? toTimestampMs(existing.updatedAt) : null;
      if (liveTime !== expectedTime) {
        throw new TRPCError({
          code: "CONFLICT",
          message: "The page layout changed. Reload before saving.",
        });
      }
    }
    targets.layout = layoutRows;
  }
  if (operation === "home.deletePage" && typeof fields.id === "string") {
    targets.layout = await client.pageLayout.findMany({
      where: { ownerKey: pageOwnerKey(fields.id) },
    });
    const page =
      typeof client.customPage?.findUnique === "function"
        ? await client.customPage.findUnique({
            where: { id: fields.id },
            select: { slug: true },
          })
        : null;
    if (page?.slug === ABOUT_PAGE_SLUG) {
      targets.content = await client.homeContent.findMany({
        where: { key: ABOUT_CUSTOM_MODE_KEY },
        orderBy: { locale: "asc" },
      });
    }
  }
  for (const [table, values] of [...ids.entries()].sort()) {
    // User secrets and audit undo payloads are never proposal evidence.
    let fields =
      table === "User"
        ? [
            "admin.updateAccountProfile",
            "admin.updateAccountAcademics",
          ].includes(operation)
          ? // Review both explicit links and the current alternative name without exposing credentials.
            "jsonb_build_object('id', t.id, 'name', t.name, 'alternativeNames', t.\"alternativeNames\", 'profileVersion', t.\"profileVersion\", 'role', t.role, 'tutorId', t.\"tutorId\", 'studentId', t.\"studentId\")"
          : "jsonb_build_object('id', t.id, 'name', t.name, 'role', t.role, 'tutorId', t.\"tutorId\", 'tutorAccessRevoked', t.\"tutorAccessRevoked\", 'tuteeMember', t.\"tuteeMember\", 'canTranslate', t.\"canTranslate\", 'crewStatus', t.\"crewStatus\", 'suspendedAt', t.\"suspendedAt\")"
        : table === "Pairing"
          ? // Additive room columns do not stale untouched pre-deployment proposals.
            "to_jsonb(t) - CASE WHEN t.\"roomVersion\" = 0 AND t.\"roomMode\" IN ('LEGACY','FIXED') AND NOT t.\"roomNeedsAssignment\" AND t.\"roomShortageKey\" IS NULL THEN ARRAY['roomMode','roomVersion','roomNeedsAssignment','roomShortageKey']::text[] ELSE ARRAY[]::text[] END"
          : table === "Tutor"
            ? // Advisory self-service changes never stale assignments or older proposal shapes.
              "to_jsonb(t) - ARRAY['passwordHash','tokenHash','codeHash','undoData','details','data','policySnapshot','preferredAssignedBlocks','workloadPreferenceVersion']::text[]"
            : table === "DirectMessage"
              ? "to_jsonb(t) - ARRAY['body','clientKey']::text[]"
              : table === "StudentSignupAppeal"
                ? "to_jsonb(t) - ARRAY['clientKey','inputHash','decisionKey','decisionHash']::text[]"
                : table === "RegistrationCode"
                  ? "jsonb_build_object('id', t.id, 'kind', t.kind, 'tutorId', t.\"tutorId\", 'applicationId', t.\"applicationId\", 'crewApplicationId', t.\"crewApplicationId\", 'label', t.label, 'issuedById', t.\"issuedById\", 'issuedByName', t.\"issuedByName\", 'expiresAt', t.\"expiresAt\", 'usedAt', t.\"usedAt\", 'usedByUserId', t.\"usedByUserId\", 'emailVerifiedAt', t.\"emailVerifiedAt\", 'createdAt', t.\"createdAt\")"
                  : ["TutorApplication", "StudentSurvey"].includes(table)
                    ? // Untouched additive columns must not invalidate pre-migration proposals.
                      // A first flag or later clear leaves a positive revision in every future snapshot.
                      "to_jsonb(t) - ARRAY['passwordHash','tokenHash','codeHash','undoData','details','data','policySnapshot']::text[] - CASE WHEN t.\"invalidityVersion\" = 0 AND t.\"invalidatedAt\" IS NULL THEN ARRAY['invalidReason','invalidatedAt','invalidatedById','invalidatedByName','invalidityVersion']::text[] ELSE ARRAY[]::text[] END" +
                      // Preserve old decisions for untouched applications. Every actual
                      // correction contributes its positive revision to future fingerprints.
                      (table === "TutorApplication"
                        ? " - CASE WHEN t.\"identityRevision\" = 0 THEN ARRAY['identityRevision']::text[] ELSE ARRAY[]::text[] END"
                        : "")
                    : "to_jsonb(t) - ARRAY['passwordHash','tokenHash','codeHash','undoData','details','data','policySnapshot']::text[]";
    if (table === "User" && includeReviewPresentation) {
      if (operation === "admin.updateAccountProfile")
        fields +=
          " || jsonb_build_object('firstName', t.\"firstName\", 'lastName', t.\"lastName\", 'preferredName', t.\"preferredName\")";
      if (operation === "admin.updateAccountUsername")
        fields +=
          " || jsonb_build_object('username', t.username, 'profileVersion', t.\"profileVersion\")";
    }
    targets[table] = await client.$queryRaw(
      Prisma.sql`SELECT ${Prisma.raw(fields)} AS record FROM ${Prisma.raw('"' + table + '"')} t WHERE t.id IN (${Prisma.join([...values].sort())}) ORDER BY t.id`,
    );
  }
  if (operation === "subjectAvailability.setWillingness") {
    targets.willingness = await client.tutorSubjectWillingness.findUnique({
      where: {
        tutorId_subjectId: {
          tutorId: z.string().parse(fields.tutorId),
          subjectId: z.string().parse(fields.subjectId),
        },
      },
    });
  }
  // Child rows can change without touching their parent's updatedAt.
  for (const [parent, child, field] of [
    ["Pairing", "PairingTutee", "pairingId"],
    ["Session", "SessionTutee", "sessionId"],
    ["Session", "SessionFlag", "sessionId"],
    ["Patrol", "PatrolObservation", "patrolId"],
    ["TutorApplication", "InterviewAssignment", "applicationId"],
    ["TutorApplication", "InterviewVote", "applicationId"],
    ["TutorApplication", "ApplicationSubjectIntent", "applicationId"],
    ["Tutor", "TutorQualification", "tutorId"],
    ["Tutor", "QualificationGrant", "tutorId"],
    ["CourseGroup", "Subject", "groupId"],
    ["StudentSurvey", "StudentRequestReview", "surveyId"],
    ["Tutor", "Pairing", "tutorId"],
    ["Tutor", "TutorAvailability", "tutorId"],
    ["Tutor", "ServiceHourAdjustment", "tutorId"],
    ["Tutee", "PairingTutee", "tuteeId"],
    ["Tutee", "TuteeAvailability", "tuteeId"],
    ["Tutee", "TuteeRequestInvalidity", "tuteeId"],
    ["Tutee", "LegacySignupDecline", "tuteeId"],
    ["Tutee", "TuteeRemovalRequest", "tuteeId"],
    ["Tutee", "DisciplinaryCard", "tuteeId"],
    ["TimeSlot", "Pairing", "timeSlotId"],
    ["Room", "RoomAllowedSlot", "roomId"],
    ["Room", "RoomUnavailability", "roomId"],
    ["TutorMeeting", "MeetingAttendance", "meetingId"],
    ["NewsPost", "NewsTranslation", "postId"],
    ["LandingSection", "LandingSectionTranslation", "sectionId"],
  ] as const) {
    if (automaticRoomIntent && parent === "TimeSlot" && child === "Pairing")
      continue;
    if (
      !includeAuthorityContext &&
      (child === "ServiceHourAdjustment" ||
        child === "TuteeRemovalRequest" ||
        child === "DisciplinaryCard" ||
        child === "SessionFlag")
    )
      continue;
    const values = ids.get(parent);
    if (values?.size) {
      const childFields =
        child === "LegacySignupDecline"
          ? "to_jsonb(t) - ARRAY['clientKey','inputHash']::text[]"
          : child === "Pairing"
            ? "to_jsonb(t) - CASE WHEN t.\"roomVersion\" = 0 AND t.\"roomMode\" IN ('LEGACY','FIXED') AND NOT t.\"roomNeedsAssignment\" AND t.\"roomShortageKey\" IS NULL THEN ARRAY['roomMode','roomVersion','roomNeedsAssignment','roomShortageKey']::text[] ELSE ARRAY[]::text[] END"
            : "to_jsonb(t)";
      const rows = await client.$queryRaw<unknown[]>(
        Prisma.sql`SELECT ${Prisma.raw(childFields)} AS record FROM ${Prisma.raw('"' + child + '"')} t WHERE ${Prisma.raw('"' + field + '"')} IN (${Prisma.join([...values])}) ORDER BY to_jsonb(t)::text`,
      );
      if (
        ![
          "TuteeRequestInvalidity",
          "LegacySignupDecline",
          "RoomAllowedSlot",
        ].includes(child) ||
        rows.length
      )
        targets[`${parent}.${child}`] = rows;
    }
  }
  // Roster aliases must also observe review changes on their original public survey.
  // Omit an untouched zero-revision projection to preserve older approval evidence.
  const tuteeIds = ids.get("Tutee");
  if (tuteeIds?.size) {
    const reviews = await client.studentSurvey.findMany({
      where: { tuteeId: { in: [...tuteeIds] }, invalidityVersion: { gt: 0 } },
      orderBy: { id: "asc" },
      select: {
        id: true,
        tuteeId: true,
        invalidityVersion: true,
        invalidatedAt: true,
        invalidReason: true,
      },
    });
    if (reviews.length) targets["Tutee.StudentRequestInvalidity"] = reviews;
  }
  targets.period = await client.term.findFirst({
    where: { active: true },
    orderBy: { createdAt: "desc" },
    select: { id: true, schoolYear: true, quarter: true },
  });
  return capturedTargets(targets);
}

/** JSONB preserves values and array order, but not object insertion order. */
const canonicalJson = (item: unknown): unknown =>
  Array.isArray(item)
    ? item.map(canonicalJson)
    : item && typeof item === "object"
      ? Object.fromEntries(
          Object.entries(item)
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([key, next]) => [key, canonicalJson(next)]),
        )
      : item;

export function fingerprint(value: unknown) {
  // JSONB reorders nested object keys. New authority evidence uses a canonical digest;
  // old immutable fingerprints retain their original algorithm and evidence shape.
  const modern =
    value &&
    typeof value === "object" &&
    ("authorityContext" in value || "reviewAuthority" in value);
  return createHash("sha256")
    .update(JSON.stringify(modern ? canonicalJson(value) : value))
    .digest("hex");
}

const QUEUE_NEXT_RECRUITMENT_OPERATIONS = new Set([
  "program.prepareNextRecruitment",
  "admin.refresh",
  "admin.scheduleRefresh",
  "admin.cancelRefresh",
  "program.setTimeZone",
]);

const QUEUE_PERIOD_LOCK_OPERATIONS = new Set([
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

const QUEUE_ACCOUNT_PROFILE_USER_ID_OPERATIONS = new Set([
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

const QUEUE_LEADERSHIP_OPERATIONS = new Set([
  "admin.setMemberships",
  "admin.setUserRole",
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

const QUEUE_ASSIGNMENT_OPERATIONS = new Set([
  "admin.createPairing",
  "admin.updatePairing",
  "admin.assignSignup",
  "admin.assignTuteeToTutor",
  "studentWorkflow.assign",
]);

export async function queueProposal(
  session: Session,
  operation: string,
  input: unknown,
  options: { participantSelfService?: boolean; prelockedScope?: boolean } = {},
) {
  const payload = await parseProposal(operation, input);
  const value: unknown = superjson.deserialize(
    payload as unknown as Parameters<typeof superjson.deserialize>[0],
  );
  const valueFields =
    value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  const identityCorrection =
    operation === "admin.correctApplicationIdentity"
      ? applicationIdentityCorrectionInput.parse(value)
      : null;
  const interviewCompletion =
    operation === "interviewManagement.complete"
      ? interviewCompletionInput.parse(value)
      : null;
  const interviewDecision =
    operation === "tutor.decideInterview"
      ? z
          .object({ applicationId: z.string(), accept: z.boolean() })
          .parse(value)
      : null;
  const requiresRepeatableRead =
    operation === "recovery.restoreCheckpoint" ||
    operation === "recovery.voidAdmission";
  const run = async () => {
    try {
      return await inTransaction(
        db,
        async (tx) => {
      // Enforce canonical lock ordering before reading actor or acquiring domain/proposal locks:
      // [attendance-schedule] -> [program:period / next-recruitment] -> username-namespace ->
      // [setting / leadership / account-profile:* barriers] -> sorted User row locks -> domain/proposal locks.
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
      } else if (operation === "admin.updateTimeSlot") {
        // Capture both requested authority and attendance after any in-flight writer
        // has committed, under the same locks that protect the eventual application.
        const { lockAttendanceApproval, lockAttendanceApprovalTarget } =
          await import("./attendance-approval");
        await lockAttendanceApproval(tx, operation, [session.user.id]);
        await lockAttendanceApprovalTarget(tx, operation, value);
      } else if (interviewCompletion) {
        // Source evidence cannot change between classification and immutable
        // proposal capture. Match the writer's namespace -> User FOR SHARE -> application
        // order before taking the proposal fingerprint lock, and retain all to commit.
        try {
          await lockUsernameNamespace(tx);
        } catch (cause) {
          const { isSerializationFailure } =
            await import("./auth/username-snapshot");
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
        const { lockApplicationReview } = await import("./request-invalidity");
        await lockApplicationReview(tx, interviewCompletion.applicationId);
        if (
          (await inspectInterviewCompletionReview(tx, value)) ===
          "EXACT_RECEIPT"
        )
          // An identical writer may finish after the outer classification chose
          // the proposal path. A fresh retry takes its normal direct receipt path;
          // never queue an already-applied action or invent an approval receipt.
          throw new TRPCError({
            code: "CONFLICT",
            message:
              "This interview service is already recorded. Retry against the current evidence to read its receipt.",
          });
      } else if (operation === "tutor.decideInterview") {
        // Match tutor.decideInterview's program:period -> namespace -> User FOR SHARE
        // -> policy:tutor-policy -> catalogue -> planned-room-schedule -> session-planning
        // -> application lock order before taking the proposal lock.
        await lockEntity(tx, "program:period");
        await lockUsernameNamespace(tx);
        await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${session.user.id} FOR SHARE`;
        const { lockPolicy } = await import("./policy-acceptance");
        await lockPolicy(tx, "tutor-policy");
        const { lockCatalogue } = await import("./qualifications");
        await lockCatalogue(tx);
        const { lockSessionPlanning } = await import("./session-planning");
        await lockSessionPlanning(tx);
        const { lockApplicationReview } = await import("./request-invalidity");
        await lockApplicationReview(tx, interviewDecision!.applicationId);
      } else {
        if (
          operation === "corrections.correctAttendance" ||
          operation === "corrections.correctPatrol"
        ) {
          const { lockAttendanceSchedule } =
            await import("./attendance-schedule");
          await lockAttendanceSchedule(tx);
        }
        if (
          QUEUE_NEXT_RECRUITMENT_OPERATIONS.has(operation) ||
          (operation === "program.setFeaturePending" &&
            valueFields.key === "QUARTER_SYSTEM")
        ) {
          await lockNextRecruitment(tx);
        } else if (QUEUE_PERIOD_LOCK_OPERATIONS.has(operation)) {
          await lockEntity(tx, "program:period");
        }
        await lockUsernameNamespace(tx);
        if (TRANSLATION_DESTINATION_APPROVAL_OPERATIONS.has(operation)) {
          await lockEntity(tx, "translation:destinations");
        }
        if (
          operation === "program.setProfilePolicy" ||
          operation === "program.setNameFields"
        ) {
          await lockEntity(tx, "program:profile-policy");
        }
        if (operation === "program.setCaptcha") {
          await lockEntity(tx, "program:captcha");
        }
        if (
          operation === "program.setSignupField" ||
          operation === "program.setSignupContactOptions"
        ) {
          await lockEntity(tx, "signup-fields");
        }
        if (
          operation === "program.setEmailNotifications" ||
          operation === "program.setNotificationLocks"
        ) {
          await lockEntity(tx, "email-notifications-setting");
        }
        if (operation === "program.setSecondaryEmailBinding") {
          await lockEntity(tx, "secondary-email-binding-setting");
        }
        if (operation === "program.setTimingSettings") {
          await lockEntity(tx, "program:timing-settings");
        }
        if (QUEUE_LEADERSHIP_OPERATIONS.has(operation)) {
          await lockEntity(tx, "program:leadership");
        }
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
              await import("./crew/patrol-credit");
            await lockPatrolCreditOwner(tx, author.crewUserId, true);
          }
        }
        if (operation === "historicalAcademics.correctBatch") {
          const { ticket, ...proposal } = historicalApplyInput.parse(value);
          verifyHistoricalPreview(proposal, ticket);
          await lockHistoricalCorrections(tx, proposal, session.user.id);
        } else {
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
              await import("./student-workflow");
            targetProfileIds.push(
              ...(await resolveStudentReviewWithdrawalProfileLockIds(
                tx,
                valueFields.id,
              )),
            );
          }
          const sortedTargetProfiles = [...new Set(targetProfileIds)].sort();
          for (const id of sortedTargetProfiles) {
            await lockEntity(tx, `account-profile:${id}`);
          }
          const targetSet = new Set(sortedTargetProfiles);
          const rowLockIds = [
            ...new Set([...sortedTargetProfiles, session.user.id]),
          ].sort();
          for (const id of rowLockIds) {
            if (targetSet.has(id)) {
              await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${id} FOR UPDATE`;
            } else {
              await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${id} FOR SHARE`;
            }
          }
        }
      }
      let actor = await tx.user.findUniqueOrThrow({
        where: { id: session.user.id },
        select: {
          name: true,
          username: true,
          role: true,
          suspendedAt: true,
          mergedIntoId: true,
          recoveryVoidedAt: true,
        },
      });
      const authority = await proposalAuthority(
        tx,
        operation,
        value,
        CATALOGUE_AUTHORITY_OPERATIONS.has(operation)
          ? { prelockedNamespace: true }
          : undefined,
      );
      if (
        !authority ||
        actor.suspendedAt ||
        actor.mergedIntoId ||
        actor.recoveryVoidedAt ||
        !canRequestProposal(
          authority,
          actor.role,
          session.user.id,
          operation,
          value,
          options.participantSelfService,
        )
      )
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "Your current role cannot submit this change.",
        });
      if (
        options.participantSelfService &&
        operation === "admin.setMemberships"
      ) {
        const { requireSchoolParticipation } =
          await import("./school-departure");
        await requireSchoolParticipation(tx, session.user.id);
      }
      // Retry/double-click of the same unchanged proposal returns its existing request.
      await lockEntity(
        tx,
        `proposal:${session.user.id}:${operation}:${identityCorrection?.clientKey ?? fingerprint(payload)}`,
      );
      let interviewChairTutorId: string | null = null;
      if (interviewDecision) {
        // Verify assigned active interview-chair membership and current tutor policy
        // before reading application existence/type/status so non-chair callers cannot probe IDs.
        const chairUser = await tx.user.findUniqueOrThrow({
          where: { id: session.user.id },
          select: {
            tutorId: true,
            tutorAccessRevoked: true,
            schoolDeparture: { select: { reason: true } },
            tutor: { select: { status: true } },
          },
        });
        const chair =
          chairUser.tutorId &&
          !chairUser.tutorAccessRevoked &&
          !chairUser.schoolDeparture?.reason &&
          chairUser.tutor?.status === "ACTIVE"
            ? await tx.interviewAssignment.findUnique({
                where: {
                  applicationId_tutorId: {
                    applicationId: interviewDecision.applicationId,
                    tutorId: chairUser.tutorId,
                  },
                },
                select: { isHead: true },
              })
            : null;
        if (!chair?.isHead)
          throw new TRPCError({
            code: "FORBIDDEN",
            message: !["ADMIN", "HEAD"].includes(actor.role)
              ? "Your current role cannot submit this change."
              : "Only the assigned interview chair can propose its final decision.",
          });
        const { requirePolicy } = await import("./policy-acceptance");
        await requirePolicy(tx, session.user.id, "tutor-policy");
        interviewChairTutorId = chairUser.tutorId;
      }
      if (identityCorrection) {
        const receipt = await tx.approvalRequest.findFirst({
          where: {
            requesterId: session.user.id,
            operation,
            payload: {
              path: ["json", "clientKey"],
              equals: identityCorrection.clientKey,
            },
          },
        });
        if (receipt) {
          // This is a semantic retry comparison, not an old review fingerprint:
          // PostgreSQL may reorder both payload and SuperJSON metadata keys.
          if (
            JSON.stringify(canonicalJson(receipt.payload)) !==
            JSON.stringify(canonicalJson(payload))
          )
            throw new TRPCError({
              code: "CONFLICT",
              message: "APPLICATION_IDENTITY_RETRY_CHANGED",
            });
          // The original proposal remains the receipt even after its target drifts.
          // Reopening it cannot recapture later evidence or duplicate notifications.
          if (receipt.state === "PENDING") return receipt;
          throw new TRPCError({
            code: "CONFLICT",
            message: "APPLICATION_IDENTITY_PROPOSAL_DECIDED",
          });
        }
      }
      if (QUEUE_ASSIGNMENT_OPERATIONS.has(operation)) {
        const { lockCatalogue } = await import("./qualifications");
        await lockCatalogue(tx);
      }
      await validateRoomBlockProposal(tx, operation, value);
      if (operation === "translationReview.decide") {
        const { assertTranslationReviewTarget } =
          await import("./translation-destination");
        await assertTranslationReviewTarget(tx, operation, value);
      }
      const targets = await proposalTargets(
        tx,
        operation,
        payload,
        true,
        true,
        session.user.id,
        true,
        true,
        { prelockedScope: true },
      );
      if (
        [
          "program.prepareNextRecruitment",
          "admin.refresh",
          "admin.scheduleRefresh",
          "admin.cancelRefresh",
        ].includes(operation)
      ) {
        // Capturing evidence may wait behind a refresh or mode edit. Retain the
        // requester's live authority under a row lock until the proposal commits.
        actor = await assertNextRecruitmentActor(
          tx,
          session.user.id,
          authority.requesterRoles,
        );
      }
      if (targets && typeof targets === "object" && !Array.isArray(targets)) {
        targets.reviewAuthority = JSON.parse(
          JSON.stringify(authority),
        ) as Prisma.InputJsonValue;
        targets.reviewPolicyVersion = APPROVAL_POLICY_VERSION;
      }
      if (
        options.participantSelfService &&
        targets &&
        typeof targets === "object" &&
        !Array.isArray(targets)
      )
        targets.participantSelfService = true;
      const digest = fingerprint(targets);
      const existing = await tx.approvalRequest.findFirst({
        where: {
          requesterId: session.user.id,
          operation,
          payload: { equals: payload },
          fingerprint: digest,
          state: "PENDING",
        },
      });
      if (existing) return existing;
      if (
        options.participantSelfService &&
        operation === "admin.setMemberships"
      ) {
        const pendingMembership = await tx.approvalRequest.findFirst({
          where: {
            requesterId: session.user.id,
            operation: "admin.setMemberships",
            state: "PENDING",
          },
          select: { id: true },
        });
        if (pendingMembership) {
          throw new TRPCError({
            code: "CONFLICT",
            message:
              "You already have a pending membership request. Cancel or wait for it before submitting another.",
          });
        }
      }
      // Allow at most one pending school-departure request per target account so varying
      // free-text explanations cannot flood management approval queues and notifications.
      if (
        operation === "departure.setState" &&
        typeof valueFields.userId === "string"
      ) {
        const pendingForTarget = await tx.approvalRequest.findFirst({
          where: {
            operation: "departure.setState",
            state: "PENDING",
            payload: {
              path: ["json", "userId"],
              equals: valueFields.userId,
            },
          },
          select: { id: true },
        });
        if (pendingForTarget) {
          throw new TRPCError({
            code: "CONFLICT",
            message:
              "A school departure request for this account is already pending review.",
          });
        }
      }
      if (QUEUE_ASSIGNMENT_OPERATIONS.has(operation)) {
        await enforceAssignmentQualification(
          tx,
          session.user.id,
          operation,
          value,
        );
      }
      const confirmation = proposalConfirmation(operation, value);
      if (confirmation) {
        const { consumeStudentAction } = await import("./student-workflow");
        const postedTicket = z
          .object({
            ticket: z.string().optional(),
            signedTicket: z.string().optional(),
          })
          .parse(value);
        const ticket = postedTicket.signedTicket ?? postedTicket.ticket;
        if (!ticket)
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: "Open the confirmation first.",
          });
        await consumeStudentAction(
          tx,
          ticket,
          session.user.id,
          confirmation.action,
          confirmation.target,
        );
      }
      if (operation === "tutor.decideInterview") {
        const decision = z
          .object({ applicationId: z.string(), accept: z.boolean() })
          .parse(value);
        const before = await tx.tutorApplication.findUniqueOrThrow({
          where: { id: decision.applicationId },
          select: { type: true, status: true },
        });
        if (before.type !== "INITIAL" || before.status === "RECALLED")
          throw new TRPCError({
            code: "CONFLICT",
            message: "This application cannot receive this interview decision.",
          });
        if (before.status !== "INTERVIEW")
          throw new TRPCError({
            code: "CONFLICT",
            message:
              "This interview has already been decided. Reload its current outcome.",
          });
        await validateInterviewDecision(
          tx,
          decision.applicationId,
          decision.accept,
          interviewChairTutorId,
          decision.accept ? undefined : { chairEligibility: "recorded" },
        );
      }
      const requesterName = actor.name ?? actor.username ?? session.user.id;
      const request = await tx.approvalRequest.create({
        data: {
          requesterId: session.user.id,
          requesterName,
          operation,
          payload,
          targets,
          fingerprint: digest,
        },
      });
      await tx.auditLog.create({
        data: {
          userId: session.user.id,
          userName: requesterName,
          action: `Requested approval: ${humanizeOperation(operation)}`,
          entity: "ApprovalRequest",
          entityId: request.id,
          kind: "SUBMISSION",
          operation,
          approvalId: request.id,
          details: {
            outcome: "PENDING",
            requesterId: session.user.id,
            requesterRole: actor.role,
            category: authority.category,
            before: targets,
          },
        },
      });
      const headOnly =
        authority.reviewerRoles.includes("HEAD") &&
        !authority.reviewerRoles.includes("ADMIN");
      const reviewers = await managementReviewers(tx, {
        headOnly,
        exclude: session.user.id,
        allowHeadSelfReview: true,
      });
      await tx.notification.createMany({
        data: reviewers.map((u) => ({
          userId: u.id,
          title: headOnly
            ? "Management change awaiting Head approval"
            : "Management change awaiting approval",
          ...notificationInAppEvent(
            headOnly
              ? "management_head_review_pending"
              : "management_review_pending",
            {},
            approvalNotificationDetail(operation, value, targets, "pending"),
          ),
          body: `${requesterName}: ${humanizeOperation(operation)}`,
          link: `/admin/approvals?request=${encodeURIComponent(request.id)}`,
        })),
      });
      return request;
        },
        requiresRepeatableRead
          ? { isolationLevel: "RepeatableRead" }
          : undefined,
      );
    } catch (error) {
      if (error instanceof TRPCError && error.code !== "INTERNAL_SERVER_ERROR") {
        throw new NonRetryableProposalError(error);
      }
      throw error;
    }
  };
  try {
    return await (databaseScope.getStore()
      ? run()
      : retryUsernameSnapshot(run));
  } catch (error) {
    if (error instanceof NonRetryableProposalError) throw error.error;
    throw error;
  }
}

/** Queue a pre-locked review proposal (`admin.decideAppeal` or `translationReview.decide`)
 * inside a transaction whose canonical fences and actor/target locks are already held. */
export async function queueProposalPrelocked(
  tx: TransactionDb,
  session: Session,
  operation: "admin.decideAppeal" | "translationReview.decide",
  input: unknown,
  options: { participantSelfService?: boolean } = {},
) {
  const payload = await parseProposal(operation, input);
  const value: unknown = superjson.deserialize(
    payload as unknown as Parameters<typeof superjson.deserialize>[0],
  );
  const actor = await tx.user.findUniqueOrThrow({
    where: { id: session.user.id },
    select: {
      name: true,
      username: true,
      role: true,
      suspendedAt: true,
      mergedIntoId: true,
      recoveryVoidedAt: true,
    },
  });
  const authority = await proposalAuthority(tx, operation, value);
  if (
    !authority ||
    actor.suspendedAt ||
    actor.mergedIntoId ||
    actor.recoveryVoidedAt ||
    !canRequestProposal(
      authority,
      actor.role,
      session.user.id,
      operation,
      value,
      options.participantSelfService,
    )
  )
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "Your current role cannot submit this change.",
    });
  await lockEntity(
    tx,
    `proposal:${session.user.id}:${operation}:${fingerprint(payload)}`,
  );
  if (operation === "translationReview.decide") {
    const { assertTranslationReviewTarget } =
      await import("./translation-destination");
    await assertTranslationReviewTarget(tx, operation, value);
  }
  const targets = await proposalTargets(
    tx,
    operation,
    payload,
    true,
    true,
    session.user.id,
    true,
    true,
    { prelockedScope: true },
  );
  if (targets && typeof targets === "object" && !Array.isArray(targets)) {
    targets.reviewAuthority = JSON.parse(
      JSON.stringify(authority),
    ) as Prisma.InputJsonValue;
    targets.reviewPolicyVersion = APPROVAL_POLICY_VERSION;
  }
  if (
    options.participantSelfService &&
    targets &&
    typeof targets === "object" &&
    !Array.isArray(targets)
  )
    targets.participantSelfService = true;
  const digest = fingerprint(targets);
  const existing = await tx.approvalRequest.findFirst({
    where: {
      requesterId: session.user.id,
      operation,
      payload: { equals: payload },
      fingerprint: digest,
      state: "PENDING",
    },
  });
  if (existing) return existing;
  const requesterName = actor.name ?? actor.username ?? session.user.id;
  const request = await tx.approvalRequest.create({
    data: {
      requesterId: session.user.id,
      requesterName,
      operation,
      payload,
      targets,
      fingerprint: digest,
    },
  });
  await tx.auditLog.create({
    data: {
      userId: session.user.id,
      userName: requesterName,
      action: `Requested approval: ${humanizeOperation(operation)}`,
      entity: "ApprovalRequest",
      entityId: request.id,
      kind: "SUBMISSION",
      operation,
      approvalId: request.id,
      details: {
        outcome: "PENDING",
        requesterId: session.user.id,
        requesterRole: actor.role,
        category: authority.category,
        before: targets,
      },
    },
  });
  const headOnly =
    authority.reviewerRoles.includes("HEAD") &&
    !authority.reviewerRoles.includes("ADMIN");
  const reviewers = await managementReviewers(tx, {
    headOnly,
    exclude: session.user.id,
    allowHeadSelfReview: true,
  });
  await tx.notification.createMany({
    data: reviewers.map((u) => ({
      userId: u.id,
      title: headOnly
        ? "Management change awaiting Head approval"
        : "Management change awaiting approval",
      ...notificationInAppEvent(
        headOnly
          ? "management_head_review_pending"
          : "management_review_pending",
        {},
        approvalNotificationDetail(operation, value, targets, "pending"),
      ),
      body: `${requesterName}: ${humanizeOperation(operation)}`,
      link: `/admin/approvals?request=${encodeURIComponent(request.id)}`,
    })),
  });
  return request;
}
