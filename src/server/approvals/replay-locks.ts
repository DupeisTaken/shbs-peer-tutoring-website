import superjson from "superjson";
import { z } from "zod";
import { autoAbsenceCardTuteeIds } from "~/lib/attendance-submission";
import { accountHistoryReaderId } from "~/server/account-history";
import { undoSchema } from "~/server/audit/record";
import {
  executionParticipantId,
  executionParticipantIdsBatch,
} from "~/server/participant-execution";
import { resolveAdmissionRecoveryProfileLockIds } from "~/server/recovery/admission";
import { resolveCheckpointProfileLockIds } from "~/server/recovery/checkpoint";
import { resolveQuarterWithdrawalProfileLockIds } from "~/server/student-quarter-withdrawal";
import type { TransactionDb } from "~/server/transactions";
import { resolveApplicationReconcileProfileLockIds } from "~/server/tutors/application-status";

export function extractPayloadString(
  payload: unknown,
  key: string,
): string | null {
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

export function extractCheckpointId(payload: unknown): string | null {
  return extractPayloadString(payload, "checkpointId");
}

export function extractPayloadUserId(payload: unknown): string | null {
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

export const CALENDAR_APPROVAL_OPERATIONS: ReadonlySet<string> = new Set([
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

export const ACCOUNT_PROFILE_LOCK_OPERATIONS: readonly string[] = [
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

export const LEADERSHIP_LOCK_OPERATIONS: readonly string[] = [
  "admin.setMemberships",
  "admin.setUserRole",
  "admin.setUserCanTranslate",
  "admin.suspendUser",
  "admin.reinstateUser",
  "admin.decideAppeal",
];

export const NEXT_RECRUITMENT_APPROVAL_OPERATIONS: readonly string[] = [
  "program.prepareNextRecruitment",
  "admin.refresh",
  "admin.scheduleRefresh",
  "admin.cancelRefresh",
];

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
        const candidateExcusedIds = refBlockTutees
          .filter((row) => row.status === "EXCUSED_ABSENT")
          .map((row) => row.tuteeId);
        const candidateDisciplineIds = [
          ...new Set([...candidateAbsentIds, ...candidateExcusedIds]),
        ].sort();
        if (candidateDisciplineIds.length > 0) {
          const executionByRaw =
            typeof tx.participantConsolidation?.findMany === "function"
              ? await executionParticipantIdsBatch(
                  tx,
                  "TUTEE",
                  candidateDisciplineIds,
                )
              : null;
          const resolvedExecutionIds: string[] = [];
          if (executionByRaw) {
            for (const tuteeId of candidateDisciplineIds) {
              resolvedExecutionIds.push(
                executionByRaw.get(tuteeId) ?? tuteeId,
              );
            }
          } else if (
            typeof tx.participantConsolidation?.findUnique === "function"
          ) {
            for (const tuteeId of candidateDisciplineIds) {
              resolvedExecutionIds.push(
                await executionParticipantId(tx, "TUTEE", tuteeId),
              );
            }
          }
          const lockTuteeIds = [
            ...new Set([...candidateDisciplineIds, ...resolvedExecutionIds]),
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
