import { z } from "zod";
import {
  HEAD_TARGET_PROTECTED_USER_OPERATIONS,
  classifyApproval,
  type ApprovalAuthority,
} from "~/lib/approval-policy";
import { slotEditChangesRecordedAttendance } from "~/lib/attendance-submission";
import { lockUsernameNamespace } from "~/server/auth/username-namespace";
import { databaseScope } from "~/server/db-scope";
import { assertAdjustmentDeletionAllowed } from "~/server/interview-adjustment-source";
import { inspectInterviewCompletionReview } from "~/server/interview-hours";
import { checkpointAdapterRequiresHead } from "~/server/recovery/checkpoint-contract";
import { discretionarySignupChange } from "~/server/student-signup-management";
import {
  hasActiveTransactionScope,
  type DomainDb,
  type TransactionDb,
} from "~/server/transactions";
import { CATALOGUE_AUTHORITY_OPERATIONS } from "./lock-plan";

export class ApprovalQueued extends Error {
  constructor(public readonly approvalId: string) {
    super("Submitted for admin approval. No live changes have been applied.");
  }
}

/** A slot's submitted attendance can include merged siblings now linked elsewhere. */
export async function slotAttendance(client: TransactionDb, slotId: string) {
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
    const { lockCatalogue } = await import("~/server/qualifications");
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
  let currentAccountRole: string | undefined;
  if (
    HEAD_TARGET_PROTECTED_USER_OPERATIONS.has(operation) &&
    typeof input.userId === "string"
  ) {
    currentAccountRole = (
      await client.user.findUnique({
        where: { id: input.userId },
        select: { role: true },
      })
    )?.role;
  } else if (operation === "admin.updateTutor" && typeof input.id === "string") {
    currentAccountRole = (
      await client.user.findUnique({
        where: { tutorId: input.id },
        select: { role: true },
      })
    )?.role;
  } else if (operation === "admin.updateTutee" && typeof input.id === "string") {
    currentAccountRole = (
      await client.user.findUnique({
        where: { studentId: input.id },
        select: { role: true },
      })
    )?.role;
  } else if (
    operation === "messaging.setPermission" &&
    input.target &&
    typeof input.target === "object"
  ) {
    const target = input.target as Record<string, unknown>;
    if (target.type === "ROLE" && typeof target.role === "string") {
      currentAccountRole = target.role;
    } else if (target.type === "USER" && typeof target.userId === "string") {
      currentAccountRole = (
        await client.user.findUnique({
          where: { id: target.userId },
          select: { role: true },
        })
      )?.role;
    }
  }
  return classifyApproval(operation, value, {
    currentAccountRole,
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

const SELF_DEPARTURE_ROLES = [
  "STUDENT",
  "TUTOR",
  "CREW",
  "COORDINATOR",
  "ADMIN",
  "HEAD",
];
const PARTICIPANT_SELF_SERVICE_ROLES = ["STUDENT", "TUTOR", "CREW", "VIEWER"];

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
    value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  const hasActorId = typeof userId === "string" && userId.length > 0;
  // Coordinators may only request tutoring-access changes for their own account.
  if (operation === "admin.setUserCanTutor" && role === "COORDINATOR") {
    return hasActorId && input.userId === userId;
  }
  if (authority.requesterRoles.includes(role)) return true;
  if (
    operation === "departure.setState" &&
    SELF_DEPARTURE_ROLES.includes(role) &&
    hasActorId &&
    input.userId === userId &&
    ["GRADUATED", "TRANSFERRED", "RETURN"].includes(String(input.action))
  )
    return true;
  const membership =
    input.membership &&
    typeof input.membership === "object" &&
    !Array.isArray(input.membership)
      ? (input.membership as { rank?: unknown })
      : undefined;
  return (
    participantSelfService &&
    operation === "admin.setMemberships" &&
    PARTICIPANT_SELF_SERVICE_ROLES.includes(role) &&
    hasActorId &&
    input.userId === userId &&
    membership?.rank === "NONE"
  );
}

/** Read global authority inputs in the same transaction as the proposed records. */
export async function authoritySnapshot(client: TransactionDb) {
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
