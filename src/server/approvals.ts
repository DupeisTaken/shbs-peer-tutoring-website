import { enforceAssignmentQualification } from "./assignment-qualification";
import { approvalNotificationDetail } from "~/lib/approval-notification-detail";
import { notificationInAppEvent } from "~/lib/notification-details";
import { discretionarySignupChange } from "./student-signup-management";
import { createHash } from "node:crypto";
import { TRPCError, type AnyTRPCProcedure } from "@trpc/server";
import type { Session } from "next-auth";
import superjson from "superjson";
import { z } from "zod";
import { Prisma, ProgramFeatureKey } from "../../generated/prisma";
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
  previewHistoricalCorrections,
  verifyHistoricalPreview,
} from "./historical-academics";
import { db } from "./db";
import { managementReviewers } from "./notifications/create";
import { inTransaction, lockEntity, type TransactionDb } from "./transactions";
import { announcementCandidates } from "./announcement-recipients";
import { lockUsernameNamespace } from "./auth/username";
import { DEFAULT_FEATURES } from "./program/features";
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
import {
  assertNextRecruitmentActor,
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
        select: { id: true, tutorId: true, startMin: true, endMin: true },
        orderBy: { id: "asc" },
      })
    : [];
}

/** The live tutor lifecycle is part of authority, not a claim supplied by the requester. */
export async function proposalAuthority(
  client: TransactionDb,
  operation: string,
  value: unknown,
) {
  const input =
    value && typeof value === "object"
      ? (value as Record<string, unknown>)
      : {};
  if (operation === "recovery.restoreCheckpoint") {
    const checkpoint = await client.recoveryCheckpoint.findUniqueOrThrow({
      where: { id: z.string().min(1).max(200).parse(input.checkpointId) },
      select: { adapter: true },
    });
    return classifyApproval(operation, value, {
      checkpointRequiresHead: checkpoint.adapter === "PROGRAM_REFRESH",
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
  // Lock before reading authority so proposal evidence and application see one catalogue.
  const catalogueOperation = [
    "admin.updateSubject",
    "admin.batchUpdateSubjects",
    "admin.updateSubjectLevel",
    "admin.saveCourseGroup",
  ].includes(operation);
  if (catalogueOperation) {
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
  )
    restoresArchivedRecord =
      (await client.subject.count({
        where: { id: { in: input.ids as string[] }, active: false },
      })) > 0;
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
    const offerings = input.offerings as {
      subjectId?: string;
      levelId?: string | null;
    }[];
    const previous =
      typeof input.id === "string"
        ? await client.subject.findMany({ where: { groupId: input.id } })
        : [];
    const restoredIds = offerings.flatMap((offering) => {
      const id =
        offering.subjectId ??
        previous.find((subject) => subject.levelId === offering.levelId)?.id;
      return id ? [id] : [];
    });
    restoresArchivedRecord =
      restoredIds.length > 0 &&
      (await client.subject.count({
        where: { id: { in: restoredIds }, active: false },
      })) > 0;
  }
  const tutor =
    operation === "admin.updateTutor" && typeof input.id === "string"
      ? await client.tutor.findUnique({
          where: { id: input.id },
          select: { status: true },
        })
      : null;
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
    ? (input.entries as { tutorId?: unknown; status?: unknown }[])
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
  const changesRecordedSlotAttendance =
    input.preserveHistory !== true &&
    !!slot &&
    (slot.startMin !== input.startMin || slot.endMin !== input.endMin) &&
    (await slotAttendance(client, String(input.id))).some(
      (session) =>
        session.startMin !== input.startMin || session.endMin !== input.endMin,
    );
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
    currentTutorStatus: tutor?.status,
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
  if (authority.requesterRoles.includes(role)) return true;
  const input =
    value && typeof value === "object"
      ? (value as Record<string, unknown>)
      : {};
  if (
    operation === "departure.setState" &&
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
      // The reviewer reauthenticates role changes at application. Reuse the actual router schema
      // while excluding its credential field from durable requester evidence.
      const schema =
        operation === "admin.setUserRole" && parser instanceof z.ZodObject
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
    const identity = await validateApplicationIdentityCorrection(
      client,
      applicationIdentityCorrectionInput.parse(input),
      { id: actorId },
    );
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
  if (
    ["program.setCalendarDay", "program.removeCalendarDay"].includes(operation)
  ) {
    await lockEntity(client, "program:period");
    const { lockSessionPlanning } = await import("./session-planning");
    await lockSessionPlanning(client);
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
    // inversion between approval and a concurrent direct save/reset.
    await lockEntity(client, "program:period");
    const { lockSessionPlanning } = await import("./session-planning");
    await lockSessionPlanning(client);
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
  if (operation === "admin.updateTimeSlot" && includeAuthorityContext) {
    const { lockAttendanceSchedule } = await import("./attendance-schedule");
    await lockAttendanceSchedule(client, true);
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
    await lockHistoricalCorrections(client, proposal);
    // Save exact named before/after records, original evidence and ownership. Rebuilding
    // this snapshot during approval rejects drift before any correction is appended.
    return capturedTargets({
      historicalAcademics: await previewHistoricalCorrections(client, proposal),
      ...(includeAuthorityContext
        ? { authorityContext: await authoritySnapshot(client) }
        : {}),
    });
  }
  // A tutor may update intent while a staff proposal is pending. Lock the same
  // compound record as live writes before capturing/rechecking review evidence.
  if (operation === "subjectAvailability.setWillingness") {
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
    const table =
      key === "id" || key === "ids" || key === "requestId"
        ? primary
        : idTables[key.replace(/Ids$/, "Id")];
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
    const selected = await client.pairing.findUnique({
      where: { id: z.string().parse(fields.id) },
      select: { groupId: true },
    });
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
    const selected = await client.pairing.findMany({
      where: { id: { in: [...(ids.get("Pairing") ?? [])] } },
      select: { groupId: true },
    });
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
      const { lockQuarterWithdrawalScope } = await import("./student-quarter-withdrawal");
      const scope = await lockQuarterWithdrawalScope(client, { reviewId: review.id });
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
    const [reviews, removals, surveys, consolidations, attendance, publication] = await Promise.all([
      client.studentRequestReview.findMany({ where: { legacyTuteeId: id, state: "PENDING" }, select: { id: true, kind: true, state: true }, orderBy: { id: "asc" } }),
      client.tuteeRemovalRequest.findMany({ where: { tuteeId: id, state: "PENDING" }, select: { id: true, kind: true, state: true }, orderBy: { id: "asc" } }),
      client.studentSurvey.findMany({ where: { tuteeId: id }, select: { id: true, state: true }, orderBy: { id: "asc" } }),
      client.participantConsolidation.findMany({ where: { kind: "TUTEE", active: true, OR: [{ sourceId: id }, { targetId: id }] }, orderBy: { sourceId: "asc" } }),
      client.sessionTutee.count({ where: { tuteeId: id } }),
      client.sessionPlanParticipant.count({ where: { tuteeId: id } }),
    ]);
    targets.legacySignupDeclineContext = { reviews, removals, surveys, consolidations, attendance, publication };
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
    targets.programCalendar = notices.map(({ endDate, schedulingEffect, ...notice }) => ({
      ...notice,
      ...(endDate === notice.date ? {} : { endDate }),
      // Additive default preserves unchanged pre-policy approval fingerprints.
      ...(schedulingEffect === "NOTICE" ? {} : { schedulingEffect }),
    }));
  }
  if (operation === "admin.reorderRooms")
    targets.roomOrder = await client.room.findMany({
      orderBy: [{ programOrder: "asc" }, { name: "asc" }, { id: "asc" }],
      select: { id: true, name: true, programOrder: true },
    });
  if (includeAuthorityContext) {
    // A versioned marker lets old immutable requests keep their original fingerprint.
    // Global settings and the complete period matter even for operations with no row ID.
    targets.authorityContext = await authoritySnapshot(client);
  }
  if (primary === "StudentAppeal") {
    const appeal = await client.studentAppeal.findUnique({
      where: { id: z.string().parse(fields.id) },
    });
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
  if (primary === "ProgramSettings")
    targets.programSettings = await client.programSettings.findUnique({
      where: { id: "program" },
    });
  if (primary === "ProgramFeature")
    targets.programFeature = await client.programFeature.findMany({
      where: { key: z.nativeEnum(ProgramFeatureKey).parse(fields.key) },
      omit: { revision: true },
    });
  if (primary === "Term")
    targets.term = await client.term.findFirst({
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
  if (operation === "departure.setState")
    targets.departure = await client.schoolDeparture.findUnique({
      where: { userId: z.string().parse(fields.userId) },
    });
  if (operation === "admin.updateAccountAcademics")
    targets.academic = await client.academicProfile.findUnique({
      where: { userId: z.string().parse(fields.userId) },
    });
  // Approval consequences include the complete ordered catalogue and concrete eligibility.
  if (
    operation === "interviewManagement.qualify" ||
    operation === "admin.saveCourseGroup" ||
    operation === "admin.importCourseGroups" ||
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
  if (primary === "StudentSettings")
    targets.settings = await client.studentSettings.findMany({
      where: { id: "program" },
    });
  // Review the content a translation decision will publish, including its live destination.
  if (primary === "TranslationDraft") {
    const draft = await client.translationDraft.findUnique({
      where: { id: z.string().parse(fields.id) },
    });
    if (draft)
      targets.destination = await proposalTargets(
        client,
        draft.operation,
        superjson.serialize(draft.payload),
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
  if (primary === "PolicyDocument")
    targets.policy = await client.policyDocument.findMany({
      where: {
        slug: z.string().parse(fields.slug),
        locale: z.string().parse(fields.locale),
      },
      orderBy: { id: "asc" },
    });
  if (primary === "PageLayout")
    targets.layout = await client.pageLayout.findMany({
      where: { ownerKey: z.string().parse(fields.owner) },
    });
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

export async function queueProposal(
  session: Session,
  operation: string,
  input: unknown,
  options: { participantSelfService?: boolean } = {},
) {
  // Identity challenges belong to the acting reviewer, never to persisted/requester payloads.
  if (operation === "admin.setMemberships") {
    const value = z
      .object({ userId: z.string(), membership: z.unknown() })
      .parse(input);
    input = value;
  }
  const payload = await parseProposal(operation, input);
  const value: unknown = superjson.deserialize(
    payload as unknown as Parameters<typeof superjson.deserialize>[0],
  );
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
      ? z.object({ applicationId: z.string(), accept: z.boolean() }).parse(value)
      : null;
  return inTransaction(db, async (tx) => {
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
    }
    if (interviewCompletion) {
      // Source evidence cannot change between classification and immutable
      // proposal capture. Match the writer's namespace-before-application order
      // before taking the proposal fingerprint lock, and retain both to commit.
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
      const { lockApplicationReview } = await import("./request-invalidity");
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
    }
    if (interviewDecision) {
      // Match tutor.decideInterview's namespace-before-application lock order
      // before taking the proposal lock so terminal decisions cannot be queued.
      await lockUsernameNamespace(tx);
      const { lockApplicationReview } = await import("./request-invalidity");
      await lockApplicationReview(tx, interviewDecision.applicationId);
    }
    if (identityCorrection) {
      await lockUsernameNamespace(tx);
      await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${session.user.id} FOR SHARE`;
    }
    // School recipient notifications must not take account rows after holding
    // the schedule while a delivery admission owns the opposite lock order.
    if (operation === "schoolHours.save") await lockUsernameNamespace(tx);
    // Capture whole-quarter withdrawal under the period barrier before
    // taking the proposal lock, in the same order as replay.
    if (operation === "studentWorkflow.resolveReview" &&
        proposalConfirmation(operation, value)?.action === "APPROVE")
      await lockEntity(tx, "program:period");
    // Retry/double-click of the same unchanged proposal returns its existing request.
    await lockEntity(
      tx,
      `proposal:${session.user.id}:${operation}:${identityCorrection?.clientKey ?? fingerprint(payload)}`,
    );
    if (operation === "admin.updateTimeSlot") {
      // Capture both requested authority and attendance after any in-flight writer
      // has committed, under the same locks that protect the eventual application.
      const { lockAttendanceApproval, lockAttendanceApprovalTarget } =
        await import("./attendance-approval");
      await lockAttendanceApproval(tx, operation, [session.user.id]);
      await lockAttendanceApprovalTarget(tx, operation, value);
    }
    let actor = await tx.user.findUniqueOrThrow({
      where: { id: session.user.id },
      select: {
        name: true,
        username: true,
        role: true,
        suspendedAt: true,
        mergedIntoId: true,
      },
    });
    const authority = await proposalAuthority(tx, operation, value);
    if (
      !authority ||
      actor.suspendedAt ||
      actor.mergedIntoId ||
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
    await enforceAssignmentQualification(tx, session.user.id, operation, value);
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
      const actor = await tx.user.findUniqueOrThrow({
        where: { id: session.user.id },
        select: { tutorId: true },
      });
      const chair = actor.tutorId
        ? await tx.interviewAssignment.findUnique({
            where: {
              applicationId_tutorId: {
                applicationId: decision.applicationId,
                tutorId: actor.tutorId,
              },
            },
          })
        : null;
      if (!chair?.isHead)
        throw new TRPCError({
          code: "FORBIDDEN",
          message:
            "Only the assigned interview chair can propose its final decision.",
        });
      await validateInterviewDecision(
        tx,
        decision.applicationId,
        decision.accept,
        actor.tutorId,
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
        link: `/admin/approvals?request=${request.id}`,
      })),
    });
    return request;
  });
}
