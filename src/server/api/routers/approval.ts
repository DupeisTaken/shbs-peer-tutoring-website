import { lockUsernameNamespace } from "~/server/auth/username-namespace";
import { invalidateHomeCache } from "~/server/home/cache";
import {
  isSerializationFailure,
  retryUsernameSnapshot,
} from "~/server/auth/username-snapshot";
import { isAssignmentOperation } from "~/lib/assignment-qualification";
import { z } from "zod";
import { TRPCError } from "@trpc/server";
import superjson from "superjson";
import { approvalNotificationDetail } from "~/lib/approval-notification-detail";
import {
  createTRPCRouter,
  protectedProcedure,
  adminOnlyProcedure,
} from "../trpc";
import { db } from "~/server/db";
import { databaseScope, approvalScope } from "~/server/db-scope";
import {
  inTransaction,
  isSerializationOrSnapshotConflict,
  lockEntity,
  withIsolationScope,
  type DomainDb,
  type TransactionDb,
} from "~/server/transactions";
import { lockAttendanceSchedule } from "~/server/attendance-schedule-lock";
import { lockNextRecruitment } from "~/server/program/next-recruitment";
import {
  parseProposal,
  fingerprint,
  proposalTargets,
  proposalAuthority,
  canRequestProposal,
  TRANSLATION_DESTINATION_APPROVAL_OPERATIONS,
} from "~/server/approvals";
import {
  APPROVAL_OPERATIONS,
  APPROVAL_POLICY_VERSION,
  classifyApproval,
  humanizeOperation,
  proposalConfirmation,
  type ApprovalAuthority,
} from "~/lib/approval-policy";
import { requesterLabels } from "~/lib/requester-labels";
import {
  isAttendanceApproval,
  lockAttendanceApproval,
  lockAttendanceApprovalTarget,
} from "~/server/attendance-approval";
import { checkpointAdapterRequiresHead } from "~/server/recovery/checkpoint-contract";
import {
  executionParticipantId,
  executionParticipantIdsBatch,
} from "~/server/participant-execution";
import { autoAbsenceCardTuteeIds } from "~/lib/attendance-submission";
import { undoSchema } from "~/server/audit/record";
import { resolveAdmissionRecoveryProfileLockIds } from "~/server/recovery/admission";
import { resolveCheckpointProfileLockIds } from "~/server/recovery/checkpoint";
import { resolveQuarterWithdrawalProfileLockIds } from "~/server/student-quarter-withdrawal";
import { resolveApplicationReconcileProfileLockIds } from "~/server/tutors/application-status";

async function reviewRequesterOptions(database: DomainDb) {
  return inTransaction(
    database,
    async (tx) => {
      const requests = await tx.approvalRequest.findMany({
        distinct: ["requesterId"],
        select: { requesterId: true, requesterName: true },
        orderBy: { createdAt: "desc" },
      });
      const users = await tx.user.findMany({
        where: { id: { in: requests.map((request) => request.requesterId) } },
        select: { id: true, name: true, username: true, email: true },
      });
      return requesterLabels(requests, users);
    },
    { isolationLevel: "RepeatableRead" },
  );
}

function extractPayloadString(payload: unknown, key: string): string | null {
  try {
    const decoded = superjson.deserialize(
      payload as Parameters<typeof superjson.deserialize>[0],
    );
    if (!decoded || typeof decoded !== "object" || !(key in decoded))
      return null;
    const value = (decoded as Record<string, unknown>)[key];
    return typeof value === "string" ? value : null;
  } catch {
    return null;
  }
}

function extractCheckpointId(payload: unknown): string | null {
  return extractPayloadString(payload, "checkpointId");
}

function extractPayloadUserId(payload: unknown): string | null {
  return extractPayloadString(payload, "userId");
}

function extractHistoricalCorrectionRecordIds(payload: unknown): string[] {
  try {
    const decoded = superjson.deserialize(
      payload as Parameters<typeof superjson.deserialize>[0],
    );
    if (
      !decoded ||
      typeof decoded !== "object" ||
      !("rows" in decoded) ||
      !Array.isArray((decoded as Record<string, unknown>).rows)
    ) {
      return [];
    }
    const ids: string[] = [];
    for (const row of (decoded as { rows: unknown[] }).rows) {
      if (
        row &&
        typeof row === "object" &&
        "recordId" in row &&
        typeof (row as Record<string, unknown>).recordId === "string" &&
        ((row as Record<string, unknown>).recordId as string).length > 0
      ) {
        ids.push((row as { recordId: string }).recordId);
      }
    }
    return [...new Set(ids)].sort();
  } catch {
    return [];
  }
}

const CALENDAR_APPROVAL_OPERATIONS: ReadonlySet<string> = new Set([
  "program.setCalendarDay",
  "program.removeCalendarDay",
  "student.setCalendarDay",
  "student.resetCalendarDay",
  "student.setCalendarHoliday",
  "student.updateCalendarHoliday",
  "student.resetCalendarHoliday",
]);

const IDENTITY_APPROVAL_OPERATIONS: ReadonlySet<string> = new Set([
  "admin.createTutor",
  "admin.updateTutor",
  "admin.setUserCanTutor",
  "admin.setMemberships",
  "admin.setApplicationStatus",
  "admin.correctApplicationIdentity",
  "tutor.decideInterview",
  "historicalAcademics.correctBatch",
  "admin.updateAccountProfile",
  "admin.updateAccountUsername",
  "admin.updateAccountAcademics",
  "admin.createPairing",
  "admin.updatePairing",
  "admin.setPairingRoom",
  "admin.retryRoomAllocation",
  "admin.autoAssignUnassignedRooms",
  "admin.deletePairing",
  "admin.assignTuteeToTutor",
  "admin.assignSignup",
  "admin.updateTutee",
  "admin.deleteTutee",
  "admin.requeueTutorTutees",
  "admin.cancelTuteeOptOut",
  "admin.reinstateTutee",
  "admin.decideSessionFlag",
  "admin.setUserRole",
  "admin.decideAppeal",
  "admin.suspendUser",
  "admin.reinstateUser",
  "program.setProfilePolicy",
  "program.setNameFields",
  "program.setCaptcha",
  "program.setSignupField",
  "program.setSignupContactOptions",
  "program.setEmailNotifications",
  "program.setNotificationLocks",
  "program.setSecondaryEmailBinding",
  "program.setTimeZone",
  "program.setTimingSettings",
  "program.setPeriodEndDate",
  "program.setSignupWindow",
  "program.setFeaturePending",
  // School delivery owns namespace/account before schedule admission.
  "schoolHours.save",
  "admin.declineSignup",
  "admin.setTuteeStatus",
  "admin.setCrewStatus",
  "admin.decideCrewApplication",
  "admin.decideCrewRequest",
  "admin.decideTutorRequest",
  "admin.reviewCard",
  "admin.createMeeting",
  "admin.deleteMeeting",
  "admin.recordMeetingAttendance",
  "admin.createAdjustment",
  "admin.deleteAdjustment",
  "admin.saveCourseGroup",
  "admin.reorderCatalogue",
  "admin.createSubjectLevel",
  "admin.updateSubjectLevel",
  "admin.deleteSubjectLevel",
  "admin.createSubject",
  "admin.updateSubject",
  "admin.deleteSubject",
  "admin.batchUpdateSubjects",
  "admin.importCourseGroups",
  "admin.importSubjects",
  "home.createNews",
  "home.updateNews",
  "home.setImageAlt",
  "home.deleteImage",
  "home.createSection",
  "home.updateSection",
  "home.reorderSections",
  "home.removeNewsTranslation",
  "home.deleteNews",
  "home.removeSectionTranslation",
  "home.deleteSection",
  "home.setLayout",
  "home.createPage",
  "home.updatePage",
  "home.reorderPages",
  "home.setAboutMode",
  "home.deletePage",
  "home.setContent",
  "home.setNewsTranslation",
  "home.setSectionTranslation",
  "home.setPageTitle",
  "localization.setString",
  "translationReview.decide",
  "i18n.addLanguage",
  "i18n.setLanguageEnabled",
  "i18n.reorderLanguages",
  "i18n.deleteLanguage",
  "messaging.setPermission",
  "messaging.moderate",
  "messaging.restrict",
  "admin.createRoom",
  "admin.updateRoom",
  "admin.deleteRoom",
  "admin.reorderRooms",
  "admin.setPatrolOrder",
  "admin.updateRoomAvailability",
  "admin.createRoomUnavailability",
  "admin.updateRoomUnavailability",
  "admin.deleteRoomUnavailability",
  "admin.batchCreateRoomUnavailabilities",
  "admin.batchUpdateRoomUnavailabilities",
  "admin.batchDeleteRoomUnavailabilities",
  "admin.upsertPolicy",
  "admin.deletePolicyLocale",
  "admin.setUserCanTranslate",
  "admin.issueRegistrationCode",
  "admin.revokeRegistrationCode",
  "admin.assignInterviewers",
  "admin.deleteApplication",
  "admin.createTutee",
  "admin.createTimeSlot",
  "admin.deleteTimeSlot",
  "admin.createAnnouncement",
  "admin.updateAnnouncement",
  "admin.deleteAnnouncement",
  "admin.setApplicationInvalidity",
  "admin.setSignupInvalidity",
  "admin.undoAudit",
  "student.setFeedbackSettings",
  "student.decideAppeal",
  "studentWorkflow.assign",
  "studentWorkflow.resolveReview",
  "studentWorkflow.setRequestInvalidity",
  "studentWorkflow.headEditSignup",
  "studentWorkflow.headUnassign",
  "studentWorkflow.resolveSignupAppeal",
  "interviewManagement.qualify",
  "interviewManagement.complete",
  "subjectAvailability.setWillingness",
  "recovery.voidAdmission",
  "recovery.restoreCheckpoint",
  "departure.setState",
  ...CALENDAR_APPROVAL_OPERATIONS,
]);

const PERIOD_IDENTITY_APPROVAL_OPERATIONS: ReadonlySet<string> = new Set([
  "schoolHours.save",
  "program.setTimeZone",
  "program.setPeriodEndDate",
  "program.setSignupWindow",
  "program.setFeaturePending",
  "admin.updateTutor",
  "admin.setUserCanTutor",
  "admin.setMemberships",
  "admin.requeueTutorTutees",
  "admin.updateTutee",
  "admin.updateAccountAcademics",
  "admin.assignTuteeToTutor",
  "admin.assignSignup",
  "admin.createPairing",
  "admin.updatePairing",
  "admin.deletePairing",
  "admin.setPairingRoom",
  "admin.retryRoomAllocation",
  "admin.autoAssignUnassignedRooms",
  "admin.deleteTutee",
  "admin.createMeeting",
  "admin.deleteMeeting",
  "admin.recordMeetingAttendance",
  "admin.createAdjustment",
  "admin.deleteAdjustment",
  "admin.cancelTuteeOptOut",
  "admin.reinstateTutee",
  "admin.declineSignup",
  "admin.setTuteeStatus",
  "admin.deleteTimeSlot",
  "admin.decideTutorRequest",
  "admin.decideCrewRequest",
  "admin.setApplicationStatus",
  "admin.assignInterviewers",
  "tutor.decideInterview",
  "admin.reviewCard",
  "admin.decideSessionFlag",
  "admin.createAnnouncement",
  "admin.undoAudit",
  "student.decideAppeal",
  "studentWorkflow.assign",
  "studentWorkflow.resolveReview",
  "studentWorkflow.setRequestInvalidity",
  "studentWorkflow.headEditSignup",
  "studentWorkflow.headUnassign",
  "studentWorkflow.resolveSignupAppeal",
  "recovery.voidAdmission",
  "recovery.restoreCheckpoint",
  "departure.setState",
  ...CALENDAR_APPROVAL_OPERATIONS,
]);

const APPROVAL_SETTING_LOCK_BY_OPERATION: Readonly<Record<string, string>> = {
  "program.setEmailNotifications": "email-notifications-setting",
  "program.setNotificationLocks": "email-notifications-setting",
  "program.setSecondaryEmailBinding": "secondary-email-binding-setting",
  "program.setTimingSettings": "program:timing-settings",
  "program.setCaptcha": "program:captcha",
  "program.setSignupField": "signup-fields",
  "program.setSignupContactOptions": "signup-fields",
};

export function isIdentityApprovalOperation(operation: string): boolean {
  return IDENTITY_APPROVAL_OPERATIONS.has(operation);
}

export function isPeriodIdentityApprovalOperation(operation: string): boolean {
  return PERIOD_IDENTITY_APPROVAL_OPERATIONS.has(operation);
}

export function approvalSettingLockKey(operation: string): string | null {
  return Object.hasOwn(APPROVAL_SETTING_LOCK_BY_OPERATION, operation)
    ? (APPROVAL_SETTING_LOCK_BY_OPERATION[operation] ?? null)
    : null;
}

const participantSnapshotPairingsSchema = z.object({
  pairings: z
    .array(
      z.object({
        tutorId: z.string(),
        tuteeIds: z.array(z.string()),
      }),
    )
    .default([]),
});

const programRefreshSnapshotSchema = z.object({
  tutors: z.array(z.object({ id: z.string() })).default([]),
  tutees: z.array(z.object({ id: z.string() })).default([]),
  departures: z.array(z.object({ userId: z.string() })).default([]),
});

const studentWorkflowSnapshotSchema = z.object({
  tuteeId: z.string().nullable().optional(),
  participant: participantSnapshotPairingsSchema.nullable().optional(),
});

async function resolveParticipantOwnerUserIds(
  tx: TransactionDb,
  tutorIds: readonly string[],
  tuteeIds: readonly string[],
): Promise<string[]> {
  const ids: string[] = [];
  if (tutorIds.length) {
    const directTutors = await tx.user.findMany({
      where: { tutorId: { in: [...tutorIds] } },
      select: { id: true },
    });
    const retainedTutors = await tx.tutorProfileOwnership.findMany({
      where: { tutorId: { in: [...tutorIds] } },
      select: { userId: true },
    });
    for (const row of directTutors) ids.push(row.id);
    for (const row of retainedTutors) ids.push(row.userId);
  }
  if (tuteeIds.length) {
    const directTutees = await tx.user.findMany({
      where: { studentId: { in: [...tuteeIds] } },
      select: { id: true },
    });
    const retainedTutees = await tx.studentProfileOwnership.findMany({
      where: { tuteeId: { in: [...tuteeIds] } },
      select: { userId: true },
    });
    for (const row of directTutees) ids.push(row.id);
    for (const row of retainedTutees) ids.push(row.userId);
  }
  return ids;
}

/** Mirror tutorCheckpointAdapter.lock / tuteeCheckpointAdapter.lock owner discovery
 * so approval replay pre-locks every account-profile:* and User row in canonical order. */
async function resolveParticipantProfileLockIds(
  tx: TransactionDb,
  kind: "TUTOR" | "TUTEE",
  participantId: string,
  savedPairings: readonly {
    tutorId: string;
    tuteeIds: readonly string[];
  }[] = [],
): Promise<string[]> {
  const term = await tx.term.findFirst({
    where: { active: true },
    select: { id: true },
    orderBy: { id: "asc" },
  });
  const pairings = term
    ? await tx.pairing.findMany({
        where: {
          termId: term.id,
          ...(kind === "TUTOR"
            ? { tutorId: participantId }
            : { tutees: { some: { tuteeId: participantId } } }),
        },
        select: {
          tutorId: true,
          tutees: { select: { tuteeId: true } },
        },
        orderBy: { id: "asc" },
        take: 201,
      })
    : [];
  const tutorIds = [
    ...new Set([
      ...(kind === "TUTOR" ? [participantId] : []),
      ...pairings.map((row) => row.tutorId),
      ...savedPairings.map((row) => row.tutorId),
    ]),
  ];
  const tuteeIds = [
    ...new Set([
      ...(kind === "TUTEE" ? [participantId] : []),
      ...pairings.flatMap((row) => row.tutees.map((link) => link.tuteeId)),
      ...savedPairings.flatMap((row) => row.tuteeIds),
    ]),
  ];
  return resolveParticipantOwnerUserIds(tx, tutorIds, tuteeIds);
}

/** Mirror programRefreshCheckpointAdapter.lock and departure reversal owner discovery
 * so approval replay pre-locks every account-profile:* and User row in canonical order. */
async function resolveProgramRefreshProfileLockIds(
  tx: TransactionDb,
  sourceId: string,
  rawBefore: unknown,
): Promise<string[]> {
  const parsed = programRefreshSnapshotSchema.safeParse(rawBefore);
  const savedTutors = parsed.success ? parsed.data.tutors : [];
  const savedTutees = parsed.success ? parsed.data.tutees : [];
  const savedDepartures = parsed.success ? parsed.data.departures : [];
  const [currentTutors, links] = await Promise.all([
    tx.tutor.findMany({
      where: { status: { in: ["ACTIVE", "PENDING"] } },
      select: { id: true },
      orderBy: { id: "asc" },
      take: 1001,
    }),
    tx.pairingTutee.findMany({
      where: { pairing: { termId: sourceId } },
      select: { tuteeId: true },
      orderBy: [{ pairingId: "asc" }, { tuteeId: "asc" }],
      take: 401,
    }),
  ]);
  const linkTuteeIds = [...new Set(links.map((link) => link.tuteeId))];
  const currentTutees = await tx.tutee.findMany({
    where: {
      OR: [
        { status: { in: ["ACTIVE", "PENDING"] } },
        ...(linkTuteeIds.length ? [{ id: { in: linkTuteeIds } }] : []),
      ],
    },
    select: { id: true },
    orderBy: { id: "asc" },
    take: 1001,
  });
  const tutorIds = [
    ...new Set([
      ...currentTutors.map((row) => row.id),
      ...savedTutors.map((row) => row.id),
    ]),
  ];
  const tuteeIds = [
    ...new Set([
      ...currentTutees.map((row) => row.id),
      ...savedTutees.map((row) => row.id),
    ]),
  ];
  const ownerIds = new Set<string>([
    ...(await resolveParticipantOwnerUserIds(tx, tutorIds, tuteeIds)),
    ...savedDepartures.map((row) => row.userId),
  ]);
  for (const userId of [...ownerIds].sort()) {
    const readerId = await accountHistoryReaderId(tx, userId);
    if (readerId) ownerIds.add(readerId);
  }
  return [...ownerIds].sort();
}

/** Mirror promoteApplicantToTutor owner discovery so approval replay pre-locks
 * account-profile:* and User FOR UPDATE before User FOR SHARE and approval:${id}. */
export async function resolveApplicationPromotionProfileLockIds(
  tx: TransactionDb,
  applicationId: string,
): Promise<string[]> {
  const app = await tx.tutorApplication.findUnique({
    where: { id: applicationId },
    select: { email: true, type: true },
  });
  if (app?.type !== "INITIAL") return [];
  const email = app.email?.trim() ? app.email.trim().toLowerCase() : null;
  if (!email) return [];
  const [emailAccount, candidateTutor] = await Promise.all([
    tx.user.findUnique({ where: { email }, select: { id: true } }),
    tx.tutor.findUnique({ where: { email }, select: { id: true } }),
  ]);
  const candidateOwner = candidateTutor
    ? await tx.user.findUnique({
        where: { tutorId: candidateTutor.id },
        select: { id: true },
      })
    : null;
  const candidateRestrictionOwners = await tx.user.findMany({
    where: {
      OR: [
        { email: { equals: email, mode: "insensitive" } },
        {
          emails: {
            some: {
              email: { equals: email, mode: "insensitive" },
              verifiedAt: { not: null },
            },
          },
        },
        ...(candidateTutor?.id
          ? [
              { tutorId: candidateTutor.id },
              {
                retainedTutorProfiles: {
                  some: { tutorId: candidateTutor.id },
                },
              },
            ]
          : []),
      ],
    },
    select: { id: true },
    orderBy: { id: "asc" },
  });
  return [
    ...new Set(
      [
        emailAccount?.id,
        candidateOwner?.id,
        ...candidateRestrictionOwners.map((account) => account.id),
      ].filter((id): id is string => !!id),
    ),
  ];
}

export async function resolveUndoAuditProfileLockIds(
  tx: TransactionDb,
  auditId: string,
): Promise<string[]> {
  const resolvedProfileIds: string[] = [];
  const entry = await tx.auditLog.findUnique({
    where: { id: auditId },
    select: { undoData: true },
  });
  const parsed = undoSchema.safeParse(entry?.undoData);
  if (parsed.success) {
    if (parsed.data.kind === "card.review") {
      const card = await tx.disciplinaryCard.findUnique({
        where: { id: parsed.data.payload.id },
        select: { tuteeId: true },
      });
      if (card?.tuteeId) {
        const executionId = await executionParticipantId(
          tx,
          "TUTEE",
          card.tuteeId,
        );
        for (const tuteeId of [...new Set([card.tuteeId, executionId])]) {
          resolvedProfileIds.push(
            ...(await resolveParticipantProfileLockIds(tx, "TUTEE", tuteeId)),
          );
        }
      }
    } else if (parsed.data.kind === "tutee.status") {
      const executionId = await executionParticipantId(
        tx,
        "TUTEE",
        parsed.data.payload.id,
      );
      for (const tuteeId of [
        ...new Set([parsed.data.payload.id, executionId]),
      ]) {
        resolvedProfileIds.push(
          ...(await resolveParticipantProfileLockIds(tx, "TUTEE", tuteeId)),
        );
      }
    } else if (parsed.data.kind === "application.status") {
      resolvedProfileIds.push(
        ...(await resolveApplicationPromotionProfileLockIds(
          tx,
          parsed.data.payload.id,
        )),
      );
      if (typeof tx.tutorApplication?.findUnique === "function") {
        const appSummary = await tx.tutorApplication.findUnique({
          where: { id: parsed.data.payload.id },
          select: { promotedTutorId: true },
        });
        const grants =
          typeof tx.registrationCode?.findMany === "function"
            ? await tx.registrationCode.findMany({
                where: { applicationId: parsed.data.payload.id },
                select: { tutorId: true },
              })
            : [];
        const tutorIds = new Set([
          ...grants.flatMap((grant) => (grant.tutorId ? [grant.tutorId] : [])),
          ...(appSummary?.promotedTutorId ? [appSummary.promotedTutorId] : []),
        ]);
        for (const tutorId of tutorIds) {
          resolvedProfileIds.push(
            ...(await resolveParticipantProfileLockIds(tx, "TUTOR", tutorId)),
          );
        }
      }
    }
  }
  return [...new Set(resolvedProfileIds)].sort();
}

export async function resolveApprovalProfileLockIds(
  tx: TransactionDb,
  operation: string,
  payload: unknown,
  baseProfileLockIds: readonly string[],
  actorId?: string,
  requesterId?: string,
): Promise<string[]> {
  const resolvedProfileIds = [...baseProfileLockIds];
  if (operation === "admin.decideAppeal") {
    const appealId = extractPayloadString(payload, "appealId");
    if (appealId) {
      const appeal = await tx.accountAppeal.findUnique({
        where: { id: appealId },
        select: { userId: true },
      });
      if (appeal?.userId) resolvedProfileIds.push(appeal.userId);
    }
  } else if (operation === "admin.decideCrewRequest") {
    const requestId = extractPayloadString(payload, "requestId");
    if (requestId) {
      const req = await tx.crewStatusRequest.findUnique({
        where: { id: requestId },
        select: { userId: true },
      });
      if (req?.userId) resolvedProfileIds.push(req.userId);
    }
  } else if (operation === "admin.decideTutorRequest") {
    const requestId = extractPayloadString(payload, "requestId");
    if (requestId) {
      const req = await tx.tutorStatusRequest.findUnique({
        where: { id: requestId },
        select: { tutorId: true },
      });
      if (req?.tutorId) {
        resolvedProfileIds.push(
          ...(await resolveParticipantProfileLockIds(tx, "TUTOR", req.tutorId)),
        );
      }
    }
  } else if (operation === "admin.updateTutor") {
    const tutorId = extractPayloadString(payload, "id");
    if (tutorId) {
      resolvedProfileIds.push(
        ...(await resolveParticipantProfileLockIds(tx, "TUTOR", tutorId)),
      );
      const linked = await tx.user.findUnique({
        where: { tutorId },
        select: { id: true },
      });
      if (linked?.id) {
        resolvedProfileIds.push(linked.id);
        const readerId = await accountHistoryReaderId(tx, linked.id);
        if (readerId) resolvedProfileIds.push(readerId);
      }
    }
  } else if (operation === "admin.updateTutee") {
    const studentId = extractPayloadString(payload, "id");
    if (studentId) {
      resolvedProfileIds.push(
        ...(await resolveParticipantProfileLockIds(tx, "TUTEE", studentId)),
      );
    }
  } else if (operation === "admin.setTuteeStatus") {
    const studentId = extractPayloadString(payload, "id");
    if (studentId) {
      resolvedProfileIds.push(
        ...(await resolveParticipantProfileLockIds(tx, "TUTEE", studentId)),
      );
    }
  } else if (operation === "recovery.restoreCheckpoint") {
    const checkpointId = extractCheckpointId(payload);
    if (checkpointId) {
      const checkpoint = await tx.recoveryCheckpoint.findUnique({
        where: { id: checkpointId },
        select: {
          adapter: true,
          sourceId: true,
          action: { select: { before: true } },
        },
      });
      if (
        checkpoint &&
        (checkpoint.adapter === "PARTICIPANT_TUTOR" ||
          checkpoint.adapter === "PARTICIPANT_TUTEE")
      ) {
        const parsedSnapshot = participantSnapshotPairingsSchema.safeParse(
          checkpoint.action.before,
        );
        const savedPairings = parsedSnapshot.success
          ? parsedSnapshot.data.pairings
          : [];
        resolvedProfileIds.push(
          ...(await resolveParticipantProfileLockIds(
            tx,
            checkpoint.adapter === "PARTICIPANT_TUTOR" ? "TUTOR" : "TUTEE",
            checkpoint.sourceId,
            savedPairings,
          )),
        );
      } else if (checkpoint?.adapter === "PROGRAM_REFRESH") {
        resolvedProfileIds.push(
          ...(await resolveProgramRefreshProfileLockIds(
            tx,
            checkpoint.sourceId,
            checkpoint.action.before,
          )),
        );
      } else if (checkpoint?.adapter === "STUDENT_WORKFLOW") {
        // restoreStudentSignupAnswers -> lockedOwnedSignup locks the acting reviewer's
        // account profile FOR UPDATE; include actorId so replay never upgrades FOR SHARE -> FOR UPDATE.
        if (actorId) resolvedProfileIds.push(actorId);
        const parsedSnapshot = studentWorkflowSnapshotSchema.safeParse(
          checkpoint.action.before,
        );
        const savedTuteeId = parsedSnapshot.success
          ? (parsedSnapshot.data.tuteeId ?? null)
          : null;
        const savedPairings = parsedSnapshot.success
          ? (parsedSnapshot.data.participant?.pairings ?? [])
          : [];
        const survey = await tx.studentSurvey.findUnique({
          where: { id: checkpoint.sourceId },
          select: { tuteeId: true },
        });
        const tuteeIds = [
          ...new Set(
            [survey?.tuteeId, savedTuteeId].filter((id): id is string => !!id),
          ),
        ];
        for (const tuteeId of tuteeIds) {
          resolvedProfileIds.push(
            ...(await resolveParticipantProfileLockIds(
              tx,
              "TUTEE",
              tuteeId,
              savedPairings,
            )),
          );
        }
      } else if (checkpoint?.adapter === "STUDENT_QUARTER_WITHDRAWAL") {
        // applyRecoveryCheckpoint -> lockCheckpointActorAndProfiles acquires
        // account-profile:* and User FOR UPDATE for all withdrawal owners;
        // pre-lock them upfront in canonical order before User FOR SHARE and approval:${id}.
        resolvedProfileIds.push(
          ...(await resolveQuarterWithdrawalProfileLockIds(
            tx,
            checkpoint.sourceId,
            checkpoint.action.before,
          )),
        );
      } else if (
        checkpoint &&
        (checkpoint.adapter === "CARD" || checkpoint.adapter === "ATTENDANCE")
      ) {
        // applyRecoveryCheckpoint -> lockCheckpointActorAndProfiles acquires
        // account-profile:* and User FOR UPDATE for all raw + consolidated tutee
        // owners; resolve the exact same owner set upfront before User FOR SHARE
        // and approval:${id}.
        resolvedProfileIds.push(
          ...(await resolveCheckpointProfileLockIds(
            tx,
            checkpoint.adapter,
            checkpoint.sourceId,
            checkpoint.action.before,
            actorId ?? null,
          )),
        );
      }
    }
  } else if (operation === "student.decideAppeal") {
    const appealId = extractPayloadString(payload, "id");
    if (appealId) {
      const appeal = await tx.studentAppeal.findUnique({
        where: { id: appealId },
        select: { studentId: true },
      });
      if (appeal?.studentId) {
        const executionId = await executionParticipantId(
          tx,
          "TUTEE",
          appeal.studentId,
        );
        for (const tuteeId of [...new Set([appeal.studentId, executionId])]) {
          resolvedProfileIds.push(
            ...(await resolveParticipantProfileLockIds(tx, "TUTEE", tuteeId)),
          );
        }
      }
    }
  } else if (operation === "studentWorkflow.resolveReview") {
    // resolveStudentReview locks the acting reviewer via STUDENT_WORKFLOW checkpoint
    // locking for survey-backed reviews (SCHEDULE_CONFLICT, SUBJECT_DROP, denied STUDENT_ABORT);
    // pre-lock actorId here so approval replay never upgrades FOR SHARE -> FOR UPDATE.
    if (actorId) resolvedProfileIds.push(actorId);
    const reviewId = extractPayloadString(payload, "id");
    if (reviewId) {
      const review = await tx.studentRequestReview.findUnique({
        where: { id: reviewId },
        select: {
          kind: true,
          surveyId: true,
          legacyTuteeId: true,
          requestedByUserId: true,
        },
      });
      if (review) {
        if (review.requestedByUserId)
          resolvedProfileIds.push(review.requestedByUserId);
        const tuteeIds: string[] = [];
        if (review.legacyTuteeId) tuteeIds.push(review.legacyTuteeId);
        if (review.surveyId) {
          const survey = await tx.studentSurvey.findUnique({
            where: { id: review.surveyId },
            select: { tuteeId: true },
          });
          if (survey?.tuteeId) tuteeIds.push(survey.tuteeId);
        }
        if (review.kind === "STUDENT_ABORT" && review.requestedByUserId) {
          const [owner, retained] = await Promise.all([
            tx.user.findUnique({
              where: { id: review.requestedByUserId },
              select: { studentId: true },
            }),
            tx.studentProfileOwnership.findMany({
              where: { userId: review.requestedByUserId },
              select: { tuteeId: true },
            }),
          ]);
          if (owner?.studentId) tuteeIds.push(owner.studentId);
          for (const row of retained) tuteeIds.push(row.tuteeId);
        }
        const uniqueTuteeIds = [...new Set(tuteeIds)];
        const resolvedTuteeIds = new Set<string>(uniqueTuteeIds);
        for (const tuteeId of uniqueTuteeIds) {
          resolvedTuteeIds.add(
            await executionParticipantId(tx, "TUTEE", tuteeId),
          );
        }
        for (const tuteeId of resolvedTuteeIds) {
          resolvedProfileIds.push(
            ...(await resolveParticipantProfileLockIds(tx, "TUTEE", tuteeId)),
          );
        }
      }
    }
  } else if (operation === "studentWorkflow.assign") {
    const surveyId = extractPayloadString(payload, "id");
    if (surveyId) {
      const survey = await tx.studentSurvey.findUnique({
        where: { id: surveyId },
        select: { tuteeId: true },
      });
      if (survey?.tuteeId) {
        resolvedProfileIds.push(
          ...(await resolveParticipantProfileLockIds(
            tx,
            "TUTEE",
            survey.tuteeId,
          )),
        );
      }
    }
    const tutorId = extractPayloadString(payload, "tutorId");
    if (tutorId) {
      resolvedProfileIds.push(
        ...(await resolveParticipantProfileLockIds(tx, "TUTOR", tutorId)),
      );
    }
  } else if (
    operation === "studentWorkflow.headEditSignup" ||
    operation === "studentWorkflow.headUnassign"
  ) {
    if (actorId) resolvedProfileIds.push(actorId);
    const surveyId = extractPayloadString(payload, "id");
    if (surveyId) {
      const survey = await tx.studentSurvey.findUnique({
        where: { id: surveyId },
        select: { tuteeId: true },
      });
      if (survey?.tuteeId) {
        resolvedProfileIds.push(
          ...(await resolveParticipantProfileLockIds(
            tx,
            "TUTEE",
            survey.tuteeId,
          )),
        );
      }
    }
  } else if (operation === "studentWorkflow.resolveSignupAppeal") {
    const appealId = extractPayloadString(payload, "id");
    if (appealId) {
      const appeal = await tx.studentSignupAppeal.findUnique({
        where: { id: appealId },
        select: { surveyId: true },
      });
      if (appeal?.surveyId) {
        const survey = await tx.studentSurvey.findUnique({
          where: { id: appeal.surveyId },
          select: { tuteeId: true },
        });
        if (survey?.tuteeId) {
          resolvedProfileIds.push(
            ...(await resolveParticipantProfileLockIds(
              tx,
              "TUTEE",
              survey.tuteeId,
            )),
          );
        }
      }
    }
  } else if (operation === "departure.setState") {
    const targetUserId = extractPayloadUserId(payload);
    if (targetUserId) {
      const readerId = await accountHistoryReaderId(tx, targetUserId);
      if (readerId) resolvedProfileIds.push(readerId);
    }
  } else if (operation === "historicalAcademics.correctBatch") {
    if (actorId) resolvedProfileIds.push(actorId);
    const recordIds = extractHistoricalCorrectionRecordIds(payload);
    if (recordIds.length) {
      const saved = await tx.historicalAcademicRecord.findMany({
        where: { id: { in: recordIds } },
        select: { id: true, tuteeId: true, tutorId: true },
      });
      const savedById = new Map(saved.map((row) => [row.id, row]));
      const tutorIds: string[] = [];
      const tuteeIds: string[] = [];
      for (const recordId of recordIds) {
        const row = savedById.get(recordId);
        const legacy = /^legacy-(tutee|tutor):(.+)$/.exec(recordId);
        const tuteeId =
          row?.tuteeId ?? (legacy?.[1] === "tutee" ? legacy[2]! : null);
        const tutorId =
          row?.tutorId ?? (legacy?.[1] === "tutor" ? legacy[2]! : null);
        if (tutorId) tutorIds.push(tutorId);
        if (tuteeId) tuteeIds.push(tuteeId);
      }
      resolvedProfileIds.push(
        ...(await resolveParticipantOwnerUserIds(
          tx,
          [...new Set(tutorIds)],
          [...new Set(tuteeIds)],
        )),
      );
    }
  } else if (operation === "admin.refresh") {
    const expectedTermId = extractPayloadString(payload, "expectedTermId");
    const sourceId =
      expectedTermId ??
      (
        await tx.term.findFirst({
          where: { active: true },
          select: { id: true },
          orderBy: { id: "asc" },
        })
      )?.id ??
      "";
    resolvedProfileIds.push(
      ...(await resolveProgramRefreshProfileLockIds(tx, sourceId, null)),
    );
  } else if (operation === "admin.setApplicationStatus") {
    // Include both promotion candidates AND promoted/grant tutor owners so revocation
    // replay never inverts approval:${id} -> account-profile:* or upgrades FOR SHARE -> FOR UPDATE.
    const applicationId = extractPayloadString(payload, "id");
    if (applicationId) {
      resolvedProfileIds.push(
        ...(await resolveApplicationReconcileProfileLockIds(tx, applicationId)),
      );
    }
  } else if (operation === "admin.assignInterviewers") {
    const applicationId = extractPayloadString(payload, "applicationId");
    if (applicationId) {
      resolvedProfileIds.push(
        ...(await resolveApplicationReconcileProfileLockIds(tx, applicationId)),
      );
    }
  } else if (operation === "tutor.decideInterview") {
    // Include both promotion candidates AND promoted/grant tutor owners so accept
    // and revocation replay match reconcileApplicationPrelocked's full fence.
    const applicationId = extractPayloadString(payload, "applicationId");
    if (applicationId) {
      resolvedProfileIds.push(
        ...(await resolveApplicationReconcileProfileLockIds(tx, applicationId)),
      );
    }
  } else if (operation === "admin.decideSessionFlag") {
    // Dismissing a submission-warning flag can issue withheld AUTO RED absence
    // cards and trigger syncPunishmentRemoval; mirror admin.decideSessionFlag's
    // candidate absent-tutee + consolidated owner discovery upfront so replay
    // acquires account-profile:* and User FOR UPDATE before approval:${id}.
    const flagId = extractPayloadString(payload, "flagId");
    const action = extractPayloadString(payload, "action");
    if (
      flagId &&
      action === "DISMISS" &&
      typeof tx.sessionFlag?.findUnique === "function" &&
      typeof tx.sessionTutee?.findMany === "function"
    ) {
      const reference = await tx.sessionFlag.findUnique({
        where: { id: flagId },
        select: {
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
      if (reference && (reference.expected < 0 || reference.observed < 0)) {
        const refPrimaryId =
          reference.session.mergeGroupId ?? reference.session.id;
        const refBlockWhere = {
          OR: [{ id: refPrimaryId }, { mergeGroupId: refPrimaryId }],
        };
        const refBlockTutees = await tx.sessionTutee.findMany({
          where: { session: refBlockWhere },
          select: { tuteeId: true, status: true },
        });
        const candidateAbsentIds = autoAbsenceCardTuteeIds({
          tutorStatus: "PRESENT",
          tutees: refBlockTutees,
          overlappingReviewHold: false,
        }).sort();
        if (candidateAbsentIds.length > 0) {
          const executionByRaw =
            typeof tx.participantConsolidation?.findMany === "function"
              ? await executionParticipantIdsBatch(
                  tx,
                  "TUTEE",
                  candidateAbsentIds,
                )
              : null;
          const resolvedExecutionIds: string[] = [];
          if (executionByRaw) {
            for (const tuteeId of candidateAbsentIds) {
              resolvedExecutionIds.push(
                executionByRaw.get(tuteeId) ?? tuteeId,
              );
            }
          } else if (
            typeof tx.participantConsolidation?.findUnique === "function"
          ) {
            for (const tuteeId of candidateAbsentIds) {
              resolvedExecutionIds.push(
                await executionParticipantId(tx, "TUTEE", tuteeId),
              );
            }
          }
          const lockTuteeIds = [
            ...new Set([...candidateAbsentIds, ...resolvedExecutionIds]),
          ].sort();
          for (const tuteeId of lockTuteeIds) {
            resolvedProfileIds.push(
              ...(await resolveParticipantProfileLockIds(tx, "TUTEE", tuteeId)),
            );
          }
        }
      }
    }
  } else if (operation === "admin.reviewCard") {
    const cardId = extractPayloadString(payload, "id");
    if (cardId) {
      const card = await tx.disciplinaryCard.findUnique({
        where: { id: cardId },
        select: { tuteeId: true },
      });
      if (card?.tuteeId) {
        const executionId = await executionParticipantId(
          tx,
          "TUTEE",
          card.tuteeId,
        );
        for (const tuteeId of [...new Set([card.tuteeId, executionId])]) {
          resolvedProfileIds.push(
            ...(await resolveParticipantProfileLockIds(tx, "TUTEE", tuteeId)),
          );
        }
      }
    }
  } else if (operation === "recovery.voidAdmission") {
    if (actorId) resolvedProfileIds.push(actorId);
    const actionId = extractPayloadString(payload, "actionId");
    if (actionId) {
      resolvedProfileIds.push(
        ...(await resolveAdmissionRecoveryProfileLockIds(tx, actionId)),
      );
    }
  } else if (operation === "admin.undoAudit") {
    const auditId = extractPayloadString(payload, "id");
    if (auditId) {
      resolvedProfileIds.push(
        ...(await resolveUndoAuditProfileLockIds(tx, auditId)),
      );
    }
  } else if (operation === "translationReview.decide") {
    // lockTranslationReviewAuthority acquires account-profile:* for [reviewer, requester];
    // pre-lock both before User FOR SHARE so approval replay never inverts User -> account-profile:*.
    if (actorId) resolvedProfileIds.push(actorId);
    if (requesterId) resolvedProfileIds.push(requesterId);
  } else if (
    operation === "home.setContent" ||
    operation === "home.setNewsTranslation" ||
    operation === "home.setSectionTranslation" ||
    operation === "home.setPageTitle" ||
    operation === "localization.setString"
  ) {
    // Keyed translation setters lock account-profile:<actorId> and User FOR UPDATE via lockIntentActor;
    // pre-lock actorId here so replay never upgrades FOR SHARE -> FOR UPDATE.
    if (actorId) resolvedProfileIds.push(actorId);
  }
  return [...new Set(resolvedProfileIds)].sort();
}

function isOwnSelfServiceRequest(request: {
  operation: string;
  requesterId: string;
  payload: unknown;
  targets: unknown;
}): boolean {
  const targets =
    request.targets &&
    typeof request.targets === "object" &&
    !Array.isArray(request.targets)
      ? (request.targets as Record<string, unknown>)
      : null;
  if (targets?.participantSelfService === true) return true;
  if (request.operation === "departure.setState") {
    try {
      const decoded = superjson.deserialize(
        request.payload as Parameters<typeof superjson.deserialize>[0],
      );
      if (
        decoded &&
        typeof decoded === "object" &&
        "userId" in decoded &&
        decoded.userId === request.requesterId
      ) {
        return true;
      }
    } catch {
      return false;
    }
  }
  return false;
}

export function buildApprovalDecisionNotification(params: {
  request: {
    id: string;
    operation: string;
    requesterId: string;
    payload: unknown;
    targets: unknown;
  };
  requester: {
    role: string;
    tutorId: string | null;
    tutorAccessRevoked: boolean;
    suspendedAt: Date | null;
    mergedIntoId: string | null;
    recoveryVoidedAt: Date | null;
  } | null;
  reviewerName: string;
  approve: boolean;
  note: string;
}) {
  const { request, requester, reviewerName, approve, note } = params;
  if (
    !requester ||
    requester.suspendedAt ||
    requester.mergedIntoId ||
    requester.recoveryVoidedAt
  ) {
    return null;
  }
  const isStaffRequester = ["HEAD", "ADMIN", "COORDINATOR"].includes(
    requester.role,
  );
  const isSelfService = isOwnSelfServiceRequest(request);
  const redact = !isStaffRequester && !isSelfService;
  const event = approve ? "management_approved" : "management_rejected";
  const link = isStaffRequester
    ? `/admin/approvals?request=${encodeURIComponent(request.id)}`
    : request.operation === "admin.setMemberships" &&
        isSelfService &&
        requester.role === "VIEWER"
      ? "/my-account#account-access"
      : "/my-account";

  return {
    userId: request.requesterId,
    title: `Change ${approve ? "approved" : "rejected"}`,
    ...notificationInAppEvent(
      event,
      {},
      redact
        ? undefined
        : approvalNotificationDetail(
            request.operation,
            // Names and target IDs are JSON scalars; decoding is not
            // needed and must not prevent rejecting malformed legacy input.
            (request.payload as { json?: unknown } | null)?.json,
            request.targets,
            approve ? "approved" : "rejected",
          ),
    ),
    body: redact ? null : `${reviewerName}: ${note}`,
    link,
  };
}

/** Review permissions reflect immutable requested effects, including conditional restores.
 * Unknown historical operations remain readable but cannot acquire replay authority. */
export function requestAuthority(
  request: {
    operation: string;
    payload: unknown;
    targets: unknown;
    state: string;
  },
  checkpointAdapters?: ReadonlyMap<string, string>,
) {
  if (!Object.hasOwn(APPROVAL_OPERATIONS, request.operation)) return null;
  const targets = request.targets as {
    reviewAuthority?: ApprovalAuthority;
  } | null;
  // Pending proposals adopt current governance without rewriting their original
  // authority or fingerprint. Completed decisions retain their historical policy.
  if (request.state !== "PENDING" && targets?.reviewAuthority)
    return targets.reviewAuthority;
  let deserialized: unknown;
  try {
    deserialized = superjson.deserialize(
      request.payload as Parameters<typeof superjson.deserialize>[0],
    );
  } catch {
    // Pending checkpoint restores must fail closed to HEAD-only authority when
    // payload deserialization fails, never falling back to a stored ADMIN rule.
    if (request.operation === "recovery.restoreCheckpoint") {
      const closed = classifyApproval(request.operation, {}, {
        checkpointRequiresHead: true,
      });
      return (
        closed && {
          ...closed,
          category: targets?.reviewAuthority?.category ?? closed.category,
        }
      );
    }
    return targets?.reviewAuthority ?? null;
  }
  let checkpointRequiresHead: boolean | undefined;
  if (request.operation === "recovery.restoreCheckpoint") {
    const checkpointId = extractCheckpointId(request.payload);
    const adapter = checkpointId
      ? checkpointAdapters?.get(checkpointId)
      : undefined;
    // Fail closed to Head-only review whenever the checkpoint is missing,
    // not preloaded, PROGRAM_REFRESH, or an unrecognized adapter.
    checkpointRequiresHead = checkpointAdapterRequiresHead(adapter);
  }
  const current = classifyApproval(request.operation, deserialized, {
    checkpointRequiresHead,
  });
  return (
    current && {
      ...current,
      category: targets?.reviewAuthority?.category ?? current.category,
    }
  );
}

/** Approval is a single atomic transition: revalidation, live change, decision, audit,
 * and notifications either all commit or all roll back. The requester is never impersonated. */
export const approvalRouter = createTRPCRouter({
  requesters: adminOnlyProcedure.query(async ({ ctx }) => {
    return reviewRequesterOptions(ctx.db);
  }),
  list: protectedProcedure
    .input(
      z
        .object({
          state: z
            .enum(["PENDING", "APPROVED", "REJECTED", "CANCELLED"])
            .optional(),
          requesterId: z.string().optional(),
          requestId: z.string().optional(),
          ownOnly: z.boolean().optional(),
          page: z.number().int().min(0).max(10_000).default(0),
        })
        .default({ page: 0 }),
    )
    .query(async ({ ctx, input }) =>
      inTransaction(
        ctx.db,
        async (tx) => {
          const canReview =
            !input.ownOnly &&
            (ctx.session.role === "HEAD" || ctx.session.role === "ADMIN");
          const isStaff =
            ctx.session.role === "HEAD" ||
            ctx.session.role === "ADMIN" ||
            ctx.session.role === "COORDINATOR";
          const where = {
            // A detail link addresses one request independently of list filters/pagination.
            state: input.requestId ? undefined : input.state,
            id: input.requestId,
            requesterId: canReview
              ? input.requestId
                ? undefined
                : input.requesterId
              : { in: await accountHistoryIds(tx, ctx.session.user.id) },
          };
          const [rows, total, requesters] = await Promise.all([
            tx.approvalRequest.findMany({
              where,
              orderBy: [{ createdAt: "desc" }, { id: "desc" }],
              take: 25,
              skip: input.requestId ? 0 : input.page * 25,
            }),
            tx.approvalRequest.count({ where }),
            // The current server role authorizes the directory in this same response.
            // Never enable a second privileged query from cached canReview client data.
            canReview && !input.requestId ? reviewRequesterOptions(tx) : [],
          ]);
          const checkpointIds = isStaff
            ? [
                ...new Set(
                  rows.flatMap((request) => {
                    if (request.operation !== "recovery.restoreCheckpoint")
                      return [];
                    const id = extractCheckpointId(request.payload);
                    return id ? [id] : [];
                  }),
                ),
              ]
            : [];
          const checkpointAdapters = checkpointIds.length
            ? new Map(
                (
                  await tx.recoveryCheckpoint.findMany({
                    where: { id: { in: checkpointIds } },
                    select: { id: true, adapter: true },
                  })
                ).map((checkpoint) => [checkpoint.id, checkpoint.adapter]),
              )
            : new Map<string, string>();
          return {
            rows: rows.map((request) => {
              // Demoted staff lose read access to students'/tutors' FERPA records captured in
              // past management proposals; only their own self-service requests remain unredacted.
              const redact = !isStaff && !isOwnSelfServiceRequest(request);
              const authority = redact
                ? null
                : requestAuthority(request, checkpointAdapters);
              return {
                ...request,
                ...(redact
                  ? { payload: {}, targets: {}, reviewNote: null }
                  : {}),
                reviewerRoles: authority?.reviewerRoles ?? [],
                canDecide:
                  canReview &&
                  !redact &&
                  !!authority &&
                  authority.reviewerRoles.includes(
                    ctx.session.role as "HEAD" | "ADMIN",
                  ) &&
                  (request.requesterId !== ctx.session.user.id ||
                    ctx.session.role === "HEAD"),
              };
            }),
            total,
            canReview,
            headReviewer: ctx.session.role === "HEAD",
            viewerId: ctx.session.user.id,
            requesters,
          };
        },
        { isolationLevel: "RepeatableRead" },
      ),
    ),
  decide: adminOnlyProcedure
    .input(
      z.object({
        id: z.string(),
        approve: z.boolean(),
        note: z.string().trim().min(1).max(2000),
        ticket: z.string().optional(),
        overrideTicket: z.string().optional(),
        confirmPassword: z.string().min(1).max(1024).optional(),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      // Classify only the immutable operation; authorization and proposal evidence are
      // re-read below while locked. Other approvals retain serializable isolation.
      const initial = input.approve
        ? await ctx.db.approvalRequest.findUnique({
            where: { id: input.id },
            select: { operation: true, requesterId: true, payload: true },
          })
        : null;
      const initialCheckpointId =
        initial?.operation === "recovery.restoreCheckpoint"
          ? extractCheckpointId(initial.payload)
          : null;
      const initialCheckpointAdapter = initialCheckpointId
        ? ((
            await ctx.db.recoveryCheckpoint.findUnique({
              where: { id: initialCheckpointId },
              select: { adapter: true },
            })
          )?.adapter ?? null)
        : null;
      const attendanceCheckpointRestore =
        initialCheckpointAdapter === "ATTENDANCE";
      const attendanceApproval =
        initial && isAttendanceApproval(initial.operation);
      const studentReviewApproval =
        initial?.operation === "studentWorkflow.resolveReview";
      const calendarApproval =
        !!initial && CALENDAR_APPROVAL_OPERATIONS.has(initial.operation);
      const profilePolicyApproval =
        initial?.operation === "program.setProfilePolicy" ||
        initial?.operation === "program.setNameFields";
      // Fence identity-capable replays before profile locks or mutation callbacks. A stale
      // Serializable snapshot may retry here; no callback/email has executed at that point.
      const identityApproval =
        !!initial && isIdentityApprovalOperation(initial.operation);
      const accountProfileLockOperations = [
        "admin.setUserCanTutor",
        "admin.updateAccountProfile",
        "admin.updateAccountUsername",
        "admin.updateAccountAcademics",
        "admin.setMemberships",
        "admin.setUserRole",
        "admin.setCrewStatus",
        "admin.setUserCanTranslate",
        "admin.suspendUser",
        "admin.reinstateUser",
        "departure.setState",
      ];
      const leadershipLockOperations = [
        "admin.setMemberships",
        "admin.setUserRole",
        "admin.setUserCanTranslate",
        "admin.suspendUser",
        "admin.reinstateUser",
        "admin.decideAppeal",
      ];
      const profileLockIds = (() => {
        if (!initial) return [] as string[];
        const ids: string[] = [];
        if (
          initial.operation === "recovery.voidAdmission" ||
          initial.operation === "studentWorkflow.headEditSignup" ||
          initial.operation === "studentWorkflow.headUnassign" ||
          initial.operation === "studentWorkflow.resolveReview" ||
          initial.operation === "historicalAcademics.correctBatch" ||
          (initial.operation === "recovery.restoreCheckpoint" &&
            initialCheckpointAdapter === "STUDENT_WORKFLOW")
        )
          ids.push(ctx.session.user.id);
        if (accountProfileLockOperations.includes(initial.operation)) {
          const targetUserId = extractPayloadUserId(initial.payload);
          if (targetUserId) ids.push(targetUserId);
        }
        return [...new Set(ids)].sort();
      })();
      const periodIdentityApproval =
        !!initial && isPeriodIdentityApprovalOperation(initial.operation);
      const nextRecruitmentPreLock =
        !!initial &&
        (initial.operation === "program.setTimeZone" ||
          (initial.operation === "program.setFeaturePending" &&
            extractPayloadString(initial.payload, "key") === "QUARTER_SYSTEM"));
      const nextRecruitmentApproval =
        !!initial &&
        [
          "program.prepareNextRecruitment",
          "admin.refresh",
          "admin.scheduleRefresh",
          "admin.cancelRefresh",
        ].includes(initial.operation);
      const decisionIsolation = attendanceApproval
        ? ("ReadCommitted" as const)
        : ("Serializable" as const);
      const runDecision = () =>
        ctx.db.$transaction(
          async (tx) =>
            withIsolationScope(decisionIsolation, () =>
              databaseScope.run(tx, () =>
                approvalScope.run(input.id, async () => {
                  // Match checkpoint.ts lock ordering: attendance schedule precedes program:period.
                  if (attendanceCheckpointRestore)
                    await lockAttendanceSchedule(tx);
                  const attendancePatrolId =
                    attendanceApproval &&
                    input.approve &&
                    initial.operation === "corrections.correctPatrol"
                      ? extractPayloadString(initial.payload, "id")
                      : null;
                  if (nextRecruitmentApproval) {
                    await lockNextRecruitment(tx);
                    try {
                      // Both reviewers lock two actors. Leadership transfer holds
                      // the namespace while changing Head then Admin, so take it
                      // before sorted SHARE locks to avoid opposing actor order.
                      await lockUsernameNamespace(tx);
                      // Program refresh checkpoints lock every active/pending participant's
                      // account-profile:* and User row FOR UPDATE; pre-lock them here so
                      // Head/Admin accounts who also hold participant profiles never upgrade
                      // FOR SHARE -> FOR UPDATE or invert approval:${id} -> account-profile:*.
                      const sortedRefreshProfileLockIds =
                        initial.operation === "admin.refresh"
                          ? await resolveApprovalProfileLockIds(
                              tx,
                              initial.operation,
                              initial.payload,
                              profileLockIds,
                            )
                          : [];
                      for (const id of sortedRefreshProfileLockIds)
                        await lockEntity(tx, `account-profile:${id}`);
                      const refreshProfileLockSet = new Set(
                        sortedRefreshProfileLockIds,
                      );
                      // Read authority only after the period wait. SHARE also rejects
                      // an older Serializable snapshot when a role changed meanwhile.
                      for (const id of [
                        ...new Set([
                          ...sortedRefreshProfileLockIds,
                          ctx.session.user.id,
                          initial.requesterId,
                        ]),
                      ].sort()) {
                        if (refreshProfileLockSet.has(id))
                          await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${id} FOR UPDATE`;
                        else
                          await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${id} FOR SHARE`;
                      }
                    } catch (cause) {
                      if (isSerializationFailure(cause))
                        throw new TRPCError({
                          code: "CONFLICT",
                          message: "NEXT_RECRUITMENT_CHANGED",
                          cause,
                        });
                      throw cause;
                    }
                  } else if (attendanceApproval) {
                    await lockAttendanceApproval(
                      tx,
                      initial.operation,
                      [ctx.session.user.id, initial.requesterId],
                      {
                        value: attendancePatrolId
                          ? { id: attendancePatrolId }
                          : undefined,
                        deferDomainLocks: true,
                      },
                    );
                  } else {
                    // These callbacks reenter the period barrier. Match signup, timezone/mode
                    // and withdrawal scope capture before identity/approval locks.
                    if (nextRecruitmentPreLock) await lockNextRecruitment(tx);
                    else if (periodIdentityApproval || studentReviewApproval)
                      await lockEntity(tx, "program:period");
                    if (profilePolicyApproval) {
                      // Match canonical lock order: username-namespace -> program:profile-policy ->
                      // EXCLUSIVE table locks before any User read/lock so replay never upgrades
                      // ROW SHARE -> EXCLUSIVE on "User".
                      await lockUsernameNamespace(tx);
                      await lockEntity(tx, "program:profile-policy");
                      await tx.$executeRaw`LOCK TABLE "User", "Tutor", "Tutee" IN EXCLUSIVE MODE`;
                    } else if (identityApproval) {
                      await lockUsernameNamespace(tx);
                      // Match direct setting lock order (email-notifications, secondary-email-binding,
                      // timing settings, CAPTCHA, signup fields): setting barrier precedes User row locks so replay
                      // never inverts setting -> User FOR SHARE against direct program or account writers.
                      const settingLockKey = approvalSettingLockKey(
                        initial.operation,
                      );
                      if (settingLockKey) await lockEntity(tx, settingLockKey);
                      // Direct translation/CMS/i18n writers hold translation:destinations immediately
                      // after identity:username-namespace and before any account-profile:*, User row,
                      // home:images, home:layout:*, or i18n:languages lock; match that order before
                      // profile/User/approval locks.
                      if (
                        TRANSLATION_DESTINATION_APPROVAL_OPERATIONS.has(
                          initial.operation,
                        )
                      )
                        await lockEntity(tx, "translation:destinations");
                      // Match direct leadership/suspension/appeal lock order:
                      // program:leadership precedes account-profile:* and User row locks.
                      if (leadershipLockOperations.includes(initial.operation))
                        await lockEntity(tx, "program:leadership");
                      const sortedProfileLockIds =
                        await resolveApprovalProfileLockIds(
                          tx,
                          initial.operation,
                          initial.payload,
                          profileLockIds,
                          ctx.session.user.id,
                          initial.requesterId,
                        );
                      // Account-profile-locking replays (and admission recovery on the
                      // acting reviewer) acquire account-profile locks before approval:${id}
                      // and FOR UPDATE on matching User rows so replay never inverts lock
                      // order or upgrades FOR SHARE -> FOR UPDATE.
                      for (const id of sortedProfileLockIds)
                        await lockEntity(tx, `account-profile:${id}`);
                      const profileLockSet = new Set(sortedProfileLockIds);
                      // Freeze actors and locked account targets after the shared identity barrier.
                      // This also rejects a Serializable snapshot taken before a role changed.
                      for (const id of [
                        ...new Set([
                          ...sortedProfileLockIds,
                          ctx.session.user.id,
                          initial.requesterId,
                        ]),
                      ].sort()) {
                        if (profileLockSet.has(id))
                          await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${id} FOR UPDATE`;
                        else
                          await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${id} FOR SHARE`;
                      }
                    } else {
                      // Rejections (approve: false) and any non-prelocked approvals must still
                      // fence username-namespace and lock the acting reviewer FOR SHARE before
                      // approval:${id} and before reading currentReviewer, preventing TOCTOU
                      // against concurrent ReadCommitted demotion/suspension/head-transfer writers.
                      await lockUsernameNamespace(tx);
                      if (
                        initial &&
                        TRANSLATION_DESTINATION_APPROVAL_OPERATIONS.has(
                          initial.operation,
                        )
                      )
                        await lockEntity(tx, "translation:destinations");
                      await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${ctx.session.user.id} FOR SHARE`;
                    }
                  }
                  await lockEntity(tx, `approval:${input.id}`);
                  const currentReviewer = await tx.user.findUnique({
                    where: { id: ctx.session.user.id },
                    select: {
                      role: true,
                      suspendedAt: true,
                      mergedIntoId: true,
                      recoveryVoidedAt: true,
                    },
                  });
                  if (
                    !currentReviewer ||
                    currentReviewer.suspendedAt ||
                    currentReviewer.mergedIntoId ||
                    currentReviewer.recoveryVoidedAt ||
                    !["HEAD", "ADMIN"].includes(currentReviewer.role)
                  )
                    throw new TRPCError({
                      code: "FORBIDDEN",
                      message: "Administrator access required.",
                    });
                  const request = await tx.approvalRequest.findUnique({
                    where: { id: input.id },
                  });
                  if (!request)
                    throw new TRPCError({
                      code: "NOT_FOUND",
                      message: "Approval request not found.",
                    });
                  if (input.approve && !initial)
                    throw new TRPCError({
                      code: "CONFLICT",
                      message:
                        "The approval request changed. Reload before reviewing it.",
                    });
                  if (
                    initial?.operation &&
                    (request.operation !== initial.operation ||
                      request.requesterId !== initial.requesterId)
                  )
                    throw new TRPCError({
                      code: "CONFLICT",
                      message:
                        "The approval request changed. Reload before reviewing it.",
                    });
                  let decodedValue: unknown;
                  let decodedOk = false;
                  try {
                    decodedValue = superjson.deserialize(
                      request.payload as unknown as Parameters<
                        typeof superjson.deserialize
                      >[0],
                    );
                    decodedOk = true;
                  } catch {
                    decodedValue = undefined;
                  }
                  // Always resolve live authority before approving OR rejecting so Head-only
                  // operations (such as PROGRAM_REFRESH checkpoint restores) cannot be rejected
                  // or approved by regular Admins.
                  let liveAuthority: ApprovalAuthority | null = null;
                  if (
                    decodedOk &&
                    Object.hasOwn(APPROVAL_OPERATIONS, request.operation)
                  ) {
                    try {
                      liveAuthority = await proposalAuthority(
                        tx,
                        request.operation,
                        decodedValue,
                        { prelockedNamespace: true },
                      );
                    } catch (error) {
                      if (input.approve) throw error;
                      if (request.operation === "recovery.restoreCheckpoint") {
                        // Never downgrade a pending checkpoint restore to stored ADMIN
                        // authority if live adapter authority resolution throws.
                        liveAuthority = classifyApproval(
                          request.operation,
                          {},
                          { checkpointRequiresHead: true },
                        );
                      } else {
                        liveAuthority =
                          (
                            request.targets as {
                              reviewAuthority?: ApprovalAuthority;
                            } | null
                          )?.reviewAuthority ?? requestAuthority(request);
                      }
                    }
                  }
                  const authority = liveAuthority ?? requestAuthority(request);
                  if (
                    !authority?.reviewerRoles.includes(
                      currentReviewer.role as "HEAD" | "ADMIN",
                    )
                  )
                    throw new TRPCError({
                      code: "FORBIDDEN",
                      message:
                        "Your current role cannot review this management change.",
                    });
                  if (request.state !== "PENDING")
                    throw new TRPCError({
                      code: "CONFLICT",
                      message: "This request has already been decided.",
                    });
                  // Only the current active Head may review their own pending proposal.
                  if (
                    request.requesterId === ctx.session.user.id &&
                    currentReviewer.role !== "HEAD"
                  )
                    throw new TRPCError({
                      code: "FORBIDDEN",
                      message:
                        "A different administrator must review your request.",
                    });
                  if (input.approve) {
                    const requester = await tx.user.findUnique({
                      where: { id: request.requesterId },
                      select: {
                        role: true,
                        suspendedAt: true,
                        mergedIntoId: true,
                        recoveryVoidedAt: true,
                      },
                    });
                    if (
                      !requester ||
                      requester.suspendedAt ||
                      requester.mergedIntoId ||
                      requester.recoveryVoidedAt
                    )
                      throw new TRPCError({
                        code: "CONFLICT",
                        message:
                          "The requester no longer has active management access. Reject this request.",
                      });
                    const value: unknown = decodedOk
                      ? decodedValue
                      : superjson.deserialize(
                          request.payload as unknown as Parameters<
                            typeof superjson.deserialize
                          >[0],
                        );
                    await parseProposal(request.operation, value);
                    const recheckAuthority =
                      liveAuthority ??
                      (await proposalAuthority(tx, request.operation, value, {
                        prelockedNamespace: true,
                      }));
                    const evidence = request.targets as Record<string, unknown>;
                    // Legacy self-service evidence is accepted only for the same owner and a
                    // non-management rank; a stored request never grants current role authority.
                    const participantSelfService =
                      evidence.participantSelfService === true ||
                      !Object.hasOwn(evidence, "authorityContext");
                    if (
                      !recheckAuthority ||
                      !canRequestProposal(
                        recheckAuthority,
                        requester.role,
                        request.requesterId,
                        request.operation,
                        value,
                        participantSelfService,
                      )
                    )
                      throw new TRPCError({
                        code: "CONFLICT",
                        message:
                          "The requester can no longer submit this change. Reject it and request a fresh proposal.",
                      });
                    if (
                      !recheckAuthority.reviewerRoles.includes(
                        currentReviewer.role as "HEAD" | "ADMIN",
                      )
                    )
                      throw new TRPCError({
                        code: "FORBIDDEN",
                        message: "Only Head may apply this management change.",
                      });
                    if (
                      (request.operation === "admin.setUserRole" ||
                        request.operation === "admin.setMemberships") &&
                      !input.confirmPassword
                    )
                      throw new TRPCError({
                        code: "BAD_REQUEST",
                        message:
                          "Enter your current password to confirm this change.",
                      });
                    if (attendanceApproval)
                      await lockAttendanceApprovalTarget(
                        tx,
                        request.operation,
                        value,
                        {
                          prelockedPatrolId: attendancePatrolId,
                          acquireDeferredDomainLocks: true,
                        },
                      );
                    if (request.operation === "translationReview.decide") {
                      const { assertTranslationReviewTarget } =
                        await import("~/server/translation-destination");
                      await assertTranslationReviewTarget(
                        tx,
                        request.operation,
                        value,
                      );
                    }
                    const targets = await proposalTargets(
                      tx,
                      request.operation,
                      request.payload,
                      // Preserve legacy fingerprints: only recompute optional room
                      // context when the immutable request originally captured it.
                      Object.hasOwn(
                        request.targets as object,
                        "roomBlockContext",
                      ),
                      Object.hasOwn(
                        request.targets as object,
                        "authorityContext",
                      ),
                      request.requesterId,
                      // Capture versions are chosen from stored evidence, never from
                      // today's schema: pending pre-upgrade proposals stay compatible.
                      !!evidence.reviewPresentation &&
                        typeof evidence.reviewPresentation === "object" &&
                        "version" in evidence.reviewPresentation &&
                        evidence.reviewPresentation.version === 1,
                      // Display references are independently versioned; existing
                      // v1 presentation captures never acquire new joins at replay.
                      !!evidence.reviewReferences &&
                        typeof evidence.reviewReferences === "object" &&
                        !Array.isArray(evidence.reviewReferences) &&
                        "version" in evidence.reviewReferences &&
                        evidence.reviewReferences.version === 1,
                      { prelockedScope: true },
                    );
                    if (
                      targets &&
                      typeof targets === "object" &&
                      !Array.isArray(targets)
                    ) {
                      if (
                        request.targets &&
                        typeof request.targets === "object" &&
                        !Array.isArray(request.targets) &&
                        request.targets.reviewAuthority
                      )
                        targets.reviewAuthority =
                          request.targets.reviewAuthority;
                      if (evidence.participantSelfService)
                        targets.participantSelfService = true;
                      if (evidence.reviewPolicyVersion !== undefined)
                        targets.reviewPolicyVersion =
                          evidence.reviewPolicyVersion as number;
                    }
                    if (fingerprint(targets) !== request.fingerprint)
                      throw new TRPCError({
                        code: "CONFLICT",
                        message:
                          "The affected records changed. Reject this request and ask for a fresh proposal.",
                      });
                    const { createCaller } = await import("../root");
                    // The allowlist and original input parser above precede this dynamic dispatch.
                    const caller = createCaller({
                      ...ctx,
                      db,
                    }) as unknown as Record<
                      string,
                      Record<string, (value: unknown) => Promise<unknown>>
                    >;
                    const [router, method] = request.operation.split(".");
                    // A coordinator's consumed/expired confirmation is evidence of their proposal,
                    // not authority for the reviewer. The original handler consumes the fresh ticket.
                    const confirmation = proposalConfirmation(
                      request.operation,
                      value,
                    );
                    if (confirmation && !input.ticket)
                      throw new TRPCError({
                        code: "PRECONDITION_FAILED",
                        message:
                          "Open the consequence dialog before applying this change.",
                      });
                    const replayValue =
                      request.operation === "admin.setUserRole" ||
                      request.operation === "admin.setMemberships"
                        ? {
                            ...(value as object),
                            confirmPassword: input.confirmPassword,
                          }
                        : confirmation
                          ? {
                              ...(value as object),
                              ...([
                                "studentWorkflow.headEditSignup",
                                "studentWorkflow.headUnassign",
                                "studentWorkflow.resolveSignupAppeal",
                              ].includes(request.operation)
                                ? { signedTicket: input.ticket }
                                : { ticket: input.ticket }),
                            }
                          : value;
                    // Each reviewer acknowledges current eligibility with their own one-use evidence.
                    await caller[router!]![method!]!(
                      isAssignmentOperation(request.operation)
                        ? {
                            ...(replayValue as object),
                            overrideTicket: input.overrideTicket,
                          }
                        : replayValue,
                    );
                  }
                  const reviewer = await tx.user.findUniqueOrThrow({
                    where: { id: ctx.session.user.id },
                    select: { name: true, username: true },
                  });
                  const reviewerName =
                    reviewer.name ?? reviewer.username ?? ctx.session.user.id;
                  const state = input.approve ? "APPROVED" : "REJECTED";
                  const result = await tx.approvalRequest.update({
                    where: { id: request.id },
                    data: {
                      state,
                      reviewerId: ctx.session.user.id,
                      reviewerName,
                      reviewNote: input.note,
                      reviewedAt: new Date(),
                    },
                  });
                  const requester = await tx.user.findUnique({
                    where: { id: request.requesterId },
                    select: {
                      role: true,
                      tutorId: true,
                      tutorAccessRevoked: true,
                      suspendedAt: true,
                      mergedIntoId: true,
                      recoveryVoidedAt: true,
                    },
                  });
                  await tx.auditLog.create({
                    data: {
                      userId: ctx.session.user.id,
                      userName: reviewerName,
                      action: `${input.approve ? "Approved and applied" : "Rejected"}: ${humanizeOperation(request.operation)}`,
                      entity: "ApprovalRequest",
                      entityId: request.id,
                      approvalId: request.id,
                      operation: request.operation,
                      kind: "DECISION",
                      details: {
                        outcome: state,
                        note: input.note,
                        requesterId: request.requesterId,
                        requesterName: request.requesterName,
                        requesterRole: requester?.role ?? "UNAVAILABLE",
                        reviewerRole: currentReviewer.role,
                        category: authority.category,
                        reviewPolicyVersion: APPROVAL_POLICY_VERSION,
                        submittedPolicyVersion:
                          (request.targets as { reviewPolicyVersion?: number })
                            .reviewPolicyVersion ?? 1,
                      },
                    },
                  });
                  const notification = buildApprovalDecisionNotification({
                    request,
                    requester,
                    reviewerName,
                    approve: input.approve,
                    note: input.note,
                  });
                  if (notification)
                    await tx.notification.create({ data: notification });
                  return result;
                }),
              ),
            ),
          {
            isolationLevel: decisionIsolation,
            timeout: 20000,
          },
        );
      const usesNamespaceFence =
        identityApproval ||
        (!nextRecruitmentApproval &&
          !profilePolicyApproval &&
          !attendanceApproval);
      const result = await (
        usesNamespaceFence ? retryUsernameSnapshot(runDecision) : runDecision()
      ).catch((cause: unknown) => {
        // The calendar lock prevents deadlock, but a Serializable snapshot taken
        // before the wait may still conflict. Keep the rolled-back proposal for
        // fresh review; never replay a callback through the identity-only retry.
        if (calendarApproval && isSerializationFailure(cause))
          throw new TRPCError({
            code: "CONFLICT",
            message:
              "The school calendar changed. Reload before reviewing again.",
            cause,
          });
        if (studentReviewApproval && isSerializationFailure(cause))
          throw new TRPCError({
            code: "CONFLICT",
            message: "The tutee review changed. Reload before reviewing again.",
            cause,
          });
        if (isSerializationOrSnapshotConflict(cause))
          throw new TRPCError({
            code: "CONFLICT",
            message:
              "The underlying records changed while this approval was being decided. Reload before reviewing again.",
            cause,
          });
        throw cause;
      });
      // SMTP happens only after the durable decision commits. A failed send is explicitly retryable.
      if (input.approve && result.operation.startsWith("home.")) {
        invalidateHomeCache();
      }
      let emailSent: boolean | null = null;
      if (input.approve && result.operation === "studentWorkflow.assign") {
        // All delivery preparation is post-commit too. A lookup/publication outage
        // must not reject an already-applied decision and invite replay.
        emailSent = false;
        try {
          const payload = z
            .object({ id: z.string() })
            .parse(
              superjson.deserialize(
                result.payload as unknown as Parameters<
                  typeof superjson.deserialize
                >[0],
              ),
            );
          const survey = await ctx.db.studentSurvey.findUnique({
            where: { id: payload.id },
          });
          if (survey && !survey.confirmedAt) {
            const { resendSurveyResult } =
              await import("~/server/student-survey");
            emailSent = (await resendSurveyResult(ctx.db, survey.email, false))
              .emailSent;
          } else if (survey?.confirmedAt) emailSent = null;
        } catch {
          emailSent = false;
        }
      }
      return { ...result, emailSent };
    }),
  cancel: protectedProcedure
    .input(z.object({ id: z.string() }))
    .mutation(async ({ ctx, input }) => {
      // Pre-check requester ownership before opening a transaction or acquiring any
      // advisory/row locks so unauthorized or nonexistent ID probes never contend on
      // identity:username-namespace or approval:<id> and cannot distinguish missing IDs
      // from another user's requests (no existence or lock-contention oracle).
      const previewClient = databaseScope.getStore() ?? ctx.db;
      const preview = await previewClient.approvalRequest.findUnique({
        where: { id: input.id },
        select: { requesterId: true },
      });
      if (preview?.requesterId !== ctx.session.user.id)
        throw new TRPCError({ code: "FORBIDDEN" });
      return inTransaction(ctx.db, async (tx) => {
        await lockUsernameNamespace(tx);
        await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${ctx.session.user.id} FOR SHARE`;
        const actor = await tx.user.findUnique({
          where: { id: ctx.session.user.id },
          select: {
            name: true,
            username: true,
            suspendedAt: true,
            mergedIntoId: true,
            recoveryVoidedAt: true,
          },
        });
        if (
          !actor ||
          actor.suspendedAt ||
          actor.mergedIntoId ||
          actor.recoveryVoidedAt
        )
          throw new TRPCError({
            code: "FORBIDDEN",
            message: "Your account can no longer cancel requests.",
          });
        await lockEntity(tx, `approval:${input.id}`);
        const request = await tx.approvalRequest.findUnique({
          where: { id: input.id },
        });
        if (!request) throw new TRPCError({ code: "FORBIDDEN" });
        if (request.requesterId !== ctx.session.user.id)
          throw new TRPCError({ code: "FORBIDDEN" });
        if (request.state !== "PENDING")
          throw new TRPCError({
            code: "CONFLICT",
            message: "This request has already been decided.",
          });
        await tx.approvalRequest.update({
          where: { id: request.id },
          data: { state: "CANCELLED", reviewedAt: new Date() },
        });
        const actorName =
          actor.name !== undefined || actor.username !== undefined
            ? (actor.name ?? actor.username ?? null)
            : (ctx.session.user.name ?? request.requesterName ?? null);
        await tx.auditLog.create({
          data: {
            userId: ctx.session.user.id,
            userName: actorName,
            action: `Cancelled request: ${humanizeOperation(request.operation)}`,
            entity: "ApprovalRequest",
            entityId: request.id,
            approvalId: request.id,
            operation: request.operation,
            kind: "CANCELLATION",
          },
        });
        return { ok: true };
      });
    }),
});
import {
  accountHistoryIds,
  accountHistoryReaderId,
} from "~/server/account-history";
import { notificationInAppEvent } from "~/lib/notification-details";
