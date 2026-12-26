import { TRPCError } from "@trpc/server";
import { z } from "zod";
import type { DisciplinaryCard, Prisma } from "../../../generated/prisma";
import { nextPeriod } from "~/lib/period";
import { accountHistoryReaderId } from "~/server/account-history";
import { lockAccountProfiles } from "~/server/account-profile-lock";
import { lockAttendanceSchedule } from "~/server/attendance-schedule-lock";
import { attendanceCorrectionInput } from "~/server/corrections/attendance-input";
import { lockCorrectionAssignments } from "~/server/corrections/lock-state";
import { resolveTuteeLockPlan } from "~/server/corrections/tutee-lock-plan";
import { executionParticipantId } from "~/server/participant-execution";
import { FEATURE_KEYS, getFeatures } from "~/server/program/features";
import { getProgramTimingSettings } from "~/server/program/timing-settings-reader";
import { lockCatalogue } from "~/server/qualifications";
import {
  lockTuteeReviewsInOrder,
  lockStudentRequestReview,
  resolveActivePairingCoTuteeIds,
} from "~/server/request-review";
import { lockPlannedRoomSchedule } from "~/server/room-bookings";
import { lockSessionPlanning } from "~/server/session-planning";
import { resolveQuarterWithdrawalProfileLockIds } from "~/server/student-quarter-withdrawal-evidence";
import {
  currentStudentSignupPayload,
  studentSignupAnswersInput,
  studentSignupLocalAnswers,
} from "~/server/student-signup-answers";
import { lockEntity, type TransactionDb } from "~/server/transactions";
import { recoveryHash, recoveryJson } from "./capture";
import {
  UnsupportedCheckpointSnapshot,
  type CheckpointAdapterId,
  type CheckpointCapture,
  type CheckpointScopeEntity,
} from "./checkpoint-contract";
import { recoveryAssignmentSnapshot } from "./adapters/assignment-snapshot";
import {
  correctionParticipant,
  correctionParticipantState,
} from "./adapters/correction-state-capture";
import {
  participantOwnerIds,
  participantSnapshotSchema,
} from "./adapters/participant-owners";
export { participantSnapshotSchema };
import {
  participantIdentitiesBatch,
  participantIdentity,
} from "./adapters/shared";
import { studentQuarterWithdrawalCheckpointAdapter } from "./adapters/student-quarter-withdrawal";

interface CheckpointCaptureAdapter {
  id: CheckpointAdapterId;
  version: number;
  sourceEntity: string;
  directRoles: readonly ("ADMIN" | "HEAD")[];
  lock: (
    tx: TransactionDb,
    sourceId: string,
    snapshot?: Prisma.JsonValue,
    options?: { prelockedProfiles?: boolean },
  ) => Promise<void>;
  capture: (tx: TransactionDb, sourceId: string) => Promise<CheckpointCapture>;
}

export async function participantState(
  tx: TransactionDb,
  kind: "TUTOR" | "TUTEE",
  id: string,
) {
  const identity = await participantIdentity(tx, kind, id);
  const term = await tx.term.findFirst({
    where: { active: true },
    select: { id: true },
    orderBy: { id: "asc" },
  });
  const record =
    kind === "TUTOR"
      ? await tx.tutor.findUnique({
          where: { id },
          select: {
            id: true,
            status: true,
            updatedAt: true,
            preferredAssignedBlocks: true,
            workloadPreferenceVersion: true,
          },
        })
      : await tx.tutee.findUnique({
          where: { id },
          select: { id: true, status: true, updatedAt: true },
        });
  if (!record) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: kind === "TUTOR" ? "Tutor not found." : "Tutee not found.",
    });
  }
  const pairings =
    term && typeof tx.pairing?.findMany === "function"
      ? await tx.pairing.findMany({
          where: {
            termId: term.id,
            ...(kind === "TUTOR"
              ? { tutorId: id }
              : { tutees: { some: { tuteeId: id } } }),
          },
          include: {
            tutees: { orderBy: { tuteeId: "asc" } },
            tutor: { select: { status: true } },
          },
          orderBy: { id: "asc" },
          take: 201,
        })
      : [];
  return {
    identity,
    termId: term?.id ?? null,
    record,
    pairings: pairings.map((row) => ({
      id: row.id,
      tutorId: row.tutorId,
      termId: row.termId,
      subject: row.subject,
      tuteeIds: row.tutees.map((link) => link.tuteeId),
      tutorStatus: row.tutor.status,
      schedule: recoveryHash({
        dayOfWeek: row.dayOfWeek,
        startMin: row.startMin,
        endMin: row.endMin,
        roomId: row.roomId,
        roomMode: row.roomMode,
        timeSlotId: row.timeSlotId,
        groupId: row.groupId,
        scheduleConfirmed: row.scheduleConfirmed,
      }),
    })),
  };
}

/** Domain-tier locking for a participant checkpoint after account-profile:* and User
 * row locks have already been acquired in canonical order. */
export async function lockParticipantDomain(
  tx: TransactionDb,
  kind: "TUTOR" | "TUTEE",
  id: string,
  raw?: unknown,
) {
  await lockCatalogue(tx);
  await lockPlannedRoomSchedule(tx);
  await lockEntity(tx, "session-planning");
  const current = await participantState(tx, kind, id);
  const saved = raw ? participantSnapshotSchema.parse(raw) : null;
  const seedTuteeIds = new Set<string>([
    ...(kind === "TUTEE" ? [id] : []),
    ...current.pairings.flatMap((row) => row.tuteeIds),
    ...(saved?.pairings.flatMap((row) => row.tuteeIds) ?? []),
    ...(saved?.children.map((row) => row.id) ?? []),
  ]);
  const allTuteeIds = new Set<string>(seedTuteeIds);
  if (
    seedTuteeIds.size > 0 &&
    typeof tx.participantConsolidation?.findUnique === "function"
  ) {
    for (const tuteeId of seedTuteeIds) {
      allTuteeIds.add(await executionParticipantId(tx, "TUTEE", tuteeId));
    }
  }
  if (kind === "TUTEE") {
    const execId =
      typeof tx.participantConsolidation?.findUnique === "function"
        ? await executionParticipantId(tx, "TUTEE", id)
        : id;
    if (execId !== id) {
      for (const coTuteeId of await resolveActivePairingCoTuteeIds(tx, [
        id,
        execId,
      ])) {
        allTuteeIds.add(coTuteeId);
      }
    }
  }
  await lockTuteeReviewsInOrder(tx, [...allTuteeIds]);
  if (kind === "TUTOR") {
    await lockEntity(tx, `membership:tutor:${id}`);
    await tx.$queryRaw`SELECT id FROM "Tutor" WHERE id=${id} FOR UPDATE`;
  }
}

function createParticipantCaptureAdapter(
  kind: "TUTOR" | "TUTEE",
): CheckpointCaptureAdapter {
  return {
    id: kind === "TUTOR" ? "PARTICIPANT_TUTOR" : "PARTICIPANT_TUTEE",
    version: 1,
    sourceEntity: kind === "TUTOR" ? "Tutor" : "Tutee",
    directRoles: ["ADMIN", "HEAD"],
    async lock(tx, id, raw, options) {
      if (!options?.prelockedProfiles) {
        const ownerIds = await participantOwnerIds(tx, kind, id, raw);
        await lockAccountProfiles(tx, ownerIds);
      }
      await lockParticipantDomain(tx, kind, id, raw);
    },
    async capture(tx, id) {
      const current = await participantState(tx, kind, id);
      const memberships = [];
      const memberScope = [];
      for (const row of current.pairings)
        for (const tuteeId of row.tuteeIds.filter(
          (sourceId) => kind === "TUTOR" || sourceId === id,
        )) {
          const captured = await recoveryAssignmentSnapshot(
            tx,
            row.id,
            tuteeId,
          );
          memberships.push({
            pairingId: row.id,
            tuteeId,
            scheduleHash: captured.scheduleHash,
            enrollmentHash: captured.enrollmentHash,
          });
          for (const identity of [
            captured.tutorIdentity,
            captured.tuteeIdentity,
          ]) {
            memberScope.push(
              ...identity.ownerIds.map((recordId) => ({
                entity: "User",
                recordId,
              })),
            );
            if (identity.binding.source.personId)
              memberScope.push({
                entity: "Person",
                recordId: identity.binding.source.personId,
              });
          }
        }
      const captured = participantSnapshotSchema.parse({
        version: 1,
        kind,
        id,
        status: current.record.status,
        termId: current.termId,
        bindingHash: recoveryHash(current.identity.binding),
        pairings: current.pairings,
        memberships,
        children:
          kind === "TUTOR"
            ? await tx.tutee.findMany({
                where: {
                  id: { in: current.pairings.flatMap((row) => row.tuteeIds) },
                },
                select: { id: true, status: true },
                orderBy: { id: "asc" },
              })
            : [],
      });
      return {
        snapshot: recoveryJson(captured),
        scope: [
          ...memberScope,
          ...current.identity.ownerIds.map((recordId) => ({
            entity: "User",
            recordId,
          })),
          ...(current.identity.binding.source.personId
            ? [
                {
                  entity: "Person",
                  recordId: current.identity.binding.source.personId,
                },
              ]
            : []),
          ...current.pairings.map((row) => ({
            entity: "Pairing",
            recordId: row.id,
          })),
          ...current.pairings.flatMap((row) =>
            row.tuteeIds.map((recordId) => ({ entity: "Tutee", recordId })),
          ),
        ],
      };
    },
  };
}

const tutorCaptureAdapter = createParticipantCaptureAdapter("TUTOR");
const tuteeCaptureAdapter = createParticipantCaptureAdapter("TUTEE");

const subjectDropReviewSchema = z.object({
  id: z.string(),
  state: z.enum(["PENDING", "APPROVED", "DENIED", "RECALLED", "REINSTATED"]),
  subjectId: z.string().nullable(),
  resolvedAt: z.string().nullable(),
  resolvedByUserId: z.string().nullable(),
  reopenEligibleAt: z.string().nullable(),
  reopenedAt: z.string().nullable(),
});

export const studentWorkflowSavedSchema = z.object({
  version: z.literal(1),
  id: z.string(),
  intakeTermId: z.string(),
  tuteeId: z.string().nullable(),
  state: z.string(),
  bindingHash: z.string().nullable(),
  priorityAt: z.string().nullable().optional(),
  subjectDropReviews: z.array(subjectDropReviewSchema).optional(),
  answers: studentSignupAnswersInput,
  participant: z.json().nullable(),
});

export async function studentWorkflowState(tx: TransactionDb, id: string) {
  const row = await tx.studentSurvey.findUnique({ where: { id } });
  if (!row) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: "Student request not found.",
    });
  }
  const identity = row.tuteeId
    ? await participantIdentity(tx, "TUTEE", row.tuteeId)
    : null;
  const term = await tx.term.findUnique({
    where: { id: row.intakeTermId },
    select: { id: true, active: true },
  });
  if (!term) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: "Term not found.",
    });
  }
  const answers = studentSignupAnswersInput.parse(
    currentStudentSignupPayload(row),
  );
  const subjectDropReviews = await tx.studentRequestReview.findMany({
    where: { surveyId: id, kind: "SUBJECT_DROP" },
    select: {
      id: true,
      state: true,
      subjectId: true,
      resolvedAt: true,
      resolvedByUserId: true,
      reopenEligibleAt: true,
      reopenedAt: true,
    },
    orderBy: { id: "asc" },
  });
  return { row, identity, term, subjectDropReviews, answers };
}

export function serializeSubjectDropReviews(
  reviews: Awaited<ReturnType<typeof studentWorkflowState>>["subjectDropReviews"],
) {
  return reviews.map((review) => ({
    id: review.id,
    state: review.state,
    subjectId: review.subjectId,
    resolvedAt: review.resolvedAt ? review.resolvedAt.toISOString() : null,
    resolvedByUserId: review.resolvedByUserId,
    reopenEligibleAt: review.reopenEligibleAt
      ? review.reopenEligibleAt.toISOString()
      : null,
    reopenedAt: review.reopenedAt ? review.reopenedAt.toISOString() : null,
  }));
}

export async function studentWorkflowOwnerIds(
  tx: TransactionDb,
  id: string,
  raw?: unknown,
): Promise<string[]> {
  const survey = await tx.studentSurvey.findUnique({
    where: { id },
    select: { tuteeId: true },
  });
  const parsed =
    raw !== undefined ? studentWorkflowSavedSchema.safeParse(raw) : null;
  const saved = parsed?.success ? parsed.data : null;
  const tuteeIds = [
    ...new Set(
      [survey?.tuteeId, saved?.tuteeId].filter(
        (value): value is string => !!value,
      ),
    ),
  ].sort();
  const ownerIds = new Set<string>();
  for (const tuteeId of tuteeIds) {
    for (const ownerId of await participantOwnerIds(
      tx,
      "TUTEE",
      tuteeId,
      saved?.participant ?? undefined,
    ))
      ownerIds.add(ownerId);
  }
  return [...ownerIds].sort();
}

const studentWorkflowCaptureAdapter: CheckpointCaptureAdapter = {
  id: "STUDENT_WORKFLOW",
  version: 1,
  sourceEntity: "StudentSurvey",
  directRoles: ["ADMIN", "HEAD"],
  async lock(tx, id, raw, options) {
    const saved = raw ? studentWorkflowSavedSchema.parse(raw) : null;
    if (!options?.prelockedProfiles) {
      const ownerIds = await studentWorkflowOwnerIds(tx, id, raw);
      await lockAccountProfiles(tx, ownerIds);
    }
    const current = await tx.studentSurvey.findUnique({ where: { id } });
    if (!current) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: "Student request not found.",
      });
    }
    if (current.tuteeId) {
      await lockParticipantDomain(
        tx,
        "TUTEE",
        current.tuteeId,
        saved?.participant ?? undefined,
      );
    } else {
      await lockCatalogue(tx);
      await lockSessionPlanning(tx);
    }
    await lockStudentRequestReview(tx, current);
    await lockEntity(tx, "signup-fields");
  },
  async capture(tx, id) {
    const current = await studentWorkflowState(tx, id);
    const participant = current.row.tuteeId
      ? await tuteeCaptureAdapter.capture(tx, current.row.tuteeId)
      : null;
    return {
      snapshot: recoveryJson(
        studentWorkflowSavedSchema.parse({
          version: 1,
          id,
          intakeTermId: current.row.intakeTermId,
          tuteeId: current.row.tuteeId,
          state: current.row.state,
          bindingHash: current.identity
            ? recoveryHash(current.identity.binding)
            : null,
          priorityAt: current.row.priorityAt
            ? current.row.priorityAt.toISOString()
            : null,
          subjectDropReviews: serializeSubjectDropReviews(
            current.subjectDropReviews,
          ),
          answers: studentSignupLocalAnswers(current.answers),
          participant: participant?.snapshot ?? null,
        }),
      ),
      scope: participant?.scope ?? [],
    };
  },
};

export async function lockCorrectionTutees(
  tx: TransactionDb,
  rawTuteeIds: readonly string[],
): Promise<string[]> {
  const uniqueRaw = [...new Set(rawTuteeIds)].sort();
  const allTuteeIds = new Set<string>(uniqueRaw);
  if (
    uniqueRaw.length > 0 &&
    typeof tx.participantConsolidation?.findUnique === "function"
  ) {
    for (const rawId of uniqueRaw) {
      allTuteeIds.add(await executionParticipantId(tx, "TUTEE", rawId));
    }
  }
  return lockTuteeReviewsInOrder(tx, [...allTuteeIds]);
}

export const cardSnapshotSchema = z.object({
  version: z.union([z.literal(1), z.literal(2)]),
  id: z.string(),
  issuanceHash: z.string(),
  reviewStatus: z.enum(["PENDING", "VALID", "INVALID"]),
  participant: correctionParticipant,
});

export function cardIssuance(card: DisciplinaryCard) {
  return {
    id: card.id,
    tuteeId: card.tuteeId,
    color: card.color,
    source: card.source,
    reason: card.reason,
    issuedByTutorId: card.issuedByTutorId,
    sessionId: card.sessionId,
    excuseId: card.excuseId ?? null,
    createdAt: card.createdAt,
  };
}

export async function cardCheckpointState(
  tx: TransactionDb,
  id: string,
  readParticipantState: typeof correctionParticipantState = correctionParticipantState,
) {
  const card = await tx.disciplinaryCard.findUnique({ where: { id } });
  if (!card) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: "Disciplinary card not found.",
    });
  }
  return {
    card,
    features: await getFeatures(tx),
    participant: await readParticipantState(tx, card.tuteeId),
    cards: await tx.disciplinaryCard.findMany({
      where: { tuteeId: card.tuteeId },
      orderBy: { id: "asc" },
    }),
  };
}

export async function lockCardCheckpoint(
  tx: TransactionDb,
  id: string,
  raw?: Prisma.JsonValue,
  lockAssignments: typeof lockCorrectionAssignments = lockCorrectionAssignments,
) {
  await lockAssignments(tx);
  const card = await tx.disciplinaryCard.findUnique({
    where: { id },
    select: { tuteeId: true },
  });
  if (!card) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: "Disciplinary card not found.",
    });
  }
  const saved = raw ? cardSnapshotSchema.parse(raw) : null;
  const baseTuteeIds = [
    ...new Set([card.tuteeId, ...(saved ? [saved.participant.id] : [])]),
  ];
  const coTuteeIds = await resolveActivePairingCoTuteeIds(tx, baseTuteeIds);
  await lockCorrectionTutees(tx, [...baseTuteeIds, ...coTuteeIds]);
  await tx.$queryRaw`SELECT id FROM "DisciplinaryCard" WHERE id=${id} FOR UPDATE`;
}

export async function captureCardCheckpoint(
  tx: TransactionDb,
  id: string,
  readParticipantState: typeof correctionParticipantState = correctionParticipantState,
): Promise<CheckpointCapture> {
  const current = await cardCheckpointState(tx, id, readParticipantState);
  return {
    snapshot: recoveryJson(
      cardSnapshotSchema.parse({
        version: 2,
        id,
        issuanceHash: recoveryHash(cardIssuance(current.card)),
        reviewStatus: current.card.reviewStatus,
        participant: current.participant.snapshot,
      }),
    ),
    scope: [
      { entity: "Tutee", recordId: current.card.tuteeId },
      ...current.participant.identity.ownerIds.map((recordId) => ({
        entity: "User",
        recordId,
      })),
      ...current.participant.memberships.map((row) => ({
        entity: "Pairing",
        recordId: row.pairingId,
      })),
      ...current.participant.groupPairings.map((row) => ({
        entity: "Pairing",
        recordId: row.id,
      })),
    ],
  };
}

const cardCaptureAdapter: CheckpointCaptureAdapter = {
  id: "CARD",
  version: 1,
  sourceEntity: "DisciplinaryCard",
  directRoles: ["ADMIN", "HEAD"],
  lock: (tx, id, raw) => lockCardCheckpoint(tx, id, raw),
  capture: (tx, id) => captureCardCheckpoint(tx, id),
};

const attendanceInputSchema = z
  .object(attendanceCorrectionInput.shape)
  .omit({ id: true, expectedUpdatedAt: true, reason: true });

export const attendanceSnapshotSchema = z.object({
  version: z.literal(1),
  id: z.string(),
  structureHash: z.string(),
  tutorBindingHash: z.string(),
  input: attendanceInputSchema,
  participants: z.array(correctionParticipant),
  flagIds: z.array(z.string()),
});

export async function attendanceCheckpointState(tx: TransactionDb, id: string) {
  const requested = await tx.session.findUnique({ where: { id } });
  if (!requested) {
    throw new TRPCError({
      code: "NOT_FOUND",
      message: "Session not found.",
    });
  }
  const primaryId = requested.mergeGroupId ?? requested.id;
  const sessions = await tx.session.findMany({
    where: { OR: [{ id: primaryId }, { mergeGroupId: primaryId }] },
    include: {
      tutees: { orderBy: { tuteeId: "asc" } },
      cards: { orderBy: { id: "asc" } },
      flags: true,
    },
    orderBy: { id: "asc" },
  });
  const primary = sessions.find((row) => row.id === primaryId);
  if (!primary) throw new Error("Attendance primary record is missing.");
  const tutorIdentity = await participantIdentity(tx, "TUTOR", primary.tutorId);
  const tuteeIds = [
    ...new Set(
      sessions.flatMap((row) => row.tutees.map((link) => link.tuteeId)),
    ),
  ].sort();
  const participants = [];
  for (const tuteeId of tuteeIds)
    participants.push(await correctionParticipantState(tx, tuteeId));
  const deductions = await tx.serviceHourAdjustment.findMany({
    where: {
      id: {
        in: sessions.flatMap((row) =>
          row.flags.map((flag) => `flag:${flag.id}`),
        ),
      },
    },
    orderBy: { id: "asc" },
  });
  const structure = sessions.map((row) => ({
    id: row.id,
    tutorId: row.tutorId,
    pairingId: row.pairingId,
    mergeGroupId: row.mergeGroupId,
    timeSlotId: row.timeSlotId,
    planningCohortId: row.planningCohortId,
    schoolYear: row.schoolYear,
    quarter: row.quarter,
    roster: row.tutees.map((link) => link.tuteeId),
  }));
  const primaryCohortId =
    primary.planningCohortId ??
    sessions.find((row) => row.planningCohortId)?.planningCohortId ??
    null;
  const cohortExcuseByParticipantId: Record<string, string> = {};
  let cohortExcuses: Array<{ id: string; tuteeId: string; status: string }> =
    [];
  if (
    primaryCohortId &&
    participants.length > 0 &&
    typeof tx.sessionTuteeExcuse?.findMany === "function"
  ) {
    const pinnedBySource = new Map<string, string>();
    const sourceByPinned = new Map<string, string>();
    if (
      typeof tx.sessionPlanParticipant?.findMany === "function" &&
      typeof tx.sessionParticipantExecution?.findMany === "function"
    ) {
      const planParticipants = await tx.sessionPlanParticipant.findMany({
        where: { cohortId: primaryCohortId },
        select: { id: true, tuteeId: true },
      });
      if (planParticipants.length > 0) {
        const pinnedRows = await tx.sessionParticipantExecution.findMany({
          where: {
            participantId: { in: planParticipants.map((row) => row.id) },
          },
          select: { participantId: true, tuteeId: true },
        });
        const pinnedByParticipant = new Map(
          pinnedRows.map((row) => [row.participantId, row.tuteeId]),
        );
        for (const planParticipant of planParticipants) {
          const pinnedId = pinnedByParticipant.get(planParticipant.id);
          if (pinnedId) {
            pinnedBySource.set(planParticipant.tuteeId, pinnedId);
            sourceByPinned.set(pinnedId, planParticipant.tuteeId);
          }
        }
      }
    }
    const lookupIds = new Set<string>();
    for (const participant of participants) {
      for (const sourceId of participant.execution.sourceIds) {
        lookupIds.add(sourceId);
        const pinned = pinnedBySource.get(sourceId);
        if (pinned) lookupIds.add(pinned);
        const rawSource = sourceByPinned.get(sourceId);
        if (rawSource) lookupIds.add(rawSource);
      }
    }
    cohortExcuses = await tx.sessionTuteeExcuse.findMany({
      where: {
        cohortId: primaryCohortId,
        tuteeId: { in: [...lookupIds] },
      },
      select: { id: true, tuteeId: true, status: true },
      orderBy: { id: "asc" },
    });
    for (const participant of participants) {
      const ownIds = new Set<string>(participant.execution.sourceIds);
      for (const sourceId of participant.execution.sourceIds) {
        const pinned = pinnedBySource.get(sourceId);
        if (pinned) ownIds.add(pinned);
        const rawSource = sourceByPinned.get(sourceId);
        if (rawSource) ownIds.add(rawSource);
      }
      const matched = cohortExcuses.find((row) => ownIds.has(row.tuteeId));
      if (matched) cohortExcuseByParticipantId[participant.record.id] = matched.id;
    }
  }
  const cohortExcuseIdSet = new Set(cohortExcuses.map((row) => row.id));
  const seenCohortExcuseCardIds = new Set<string>();
  const cohortExcuseCards = participants.flatMap((participant) =>
    participant.cards.filter((card) => {
      if (
        card.source !== "AUTO" ||
        typeof card.excuseId !== "string" ||
        !cohortExcuseIdSet.has(card.excuseId) ||
        seenCohortExcuseCardIds.has(card.id)
      ) {
        return false;
      }
      seenCohortExcuseCardIds.add(card.id);
      return true;
    }),
  );
  return {
    primary,
    primaryCohortId,
    sessions,
    tutorIdentity,
    tuteeIds,
    participants,
    deductions,
    structure,
    cohortExcuses,
    cohortExcuseByParticipantId,
    cohortExcuseCards,
    features: await getFeatures(tx),
    timing: await getProgramTimingSettings(tx),
  };
}

const attendanceCaptureAdapter: CheckpointCaptureAdapter = {
  id: "ATTENDANCE",
  version: 1,
  sourceEntity: "Session",
  directRoles: ["ADMIN", "HEAD"],
  async lock(tx, id, raw) {
    await lockAttendanceSchedule(tx);
    await lockCorrectionAssignments(tx);
    const requested = await tx.session.findUnique({ where: { id } });
    if (!requested) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: "Session not found.",
      });
    }
    const primaryId = requested.mergeGroupId ?? requested.id;
    await lockEntity(tx, `attendance-correction:${primaryId}`);
    const sessions = await tx.session.findMany({
      where: { OR: [{ id: primaryId }, { mergeGroupId: primaryId }] },
      select: {
        id: true,
        tutorId: true,
        date: true,
        tutees: { select: { tuteeId: true } },
      },
      orderBy: { id: "asc" },
    });
    const primary = sessions.find((row) => row.id === primaryId);
    if (!primary) throw new Error("Attendance primary record is missing.");
    const saved = raw ? attendanceSnapshotSchema.parse(raw) : null;
    const dates = [
      ...new Set(
        [primary.date, ...(saved ? [saved.input.date] : [])].map((date) =>
          date.toISOString().slice(0, 10),
        ),
      ),
    ].sort();
    for (const date of dates)
      await lockEntity(tx, `attendance-day:${primary.tutorId}:${date}`);
    const baseTuteeIds = [
      ...new Set([
        ...sessions.flatMap((row) => row.tutees.map((link) => link.tuteeId)),
        ...(saved ? saved.input.tutees.map((entry) => entry.tuteeId) : []),
        ...(saved
          ? saved.participants.map((participant) => participant.id)
          : []),
      ]),
    ];
    const resolvedBaseTuteeIds = new Set<string>(baseTuteeIds);
    if (typeof tx.participantConsolidation?.findUnique === "function") {
      for (const tuteeId of baseTuteeIds) {
        resolvedBaseTuteeIds.add(
          await executionParticipantId(tx, "TUTEE", tuteeId),
        );
      }
    }
    const coTuteeIds = await resolveActivePairingCoTuteeIds(tx, [
      ...resolvedBaseTuteeIds,
    ]);
    await lockCorrectionTutees(tx, [...baseTuteeIds, ...coTuteeIds]);
    for (const sessionId of sessions.map((row) => row.id).sort()) {
      await lockEntity(tx, `session-flag:${sessionId}`);
    }
  },
  async capture(tx, id) {
    const current = await attendanceCheckpointState(tx, id);
    const input = attendanceInputSchema.parse({
      ...current.primary,
      tutees: current.tuteeIds.map((tuteeId) => {
        const row = current.sessions
          .flatMap((session) => session.tutees)
          .find((entry) => entry.tuteeId === tuteeId)!;
        return {
          tuteeId,
          status: row.status,
          absenceReason: row.absenceReason,
        };
      }),
    });
    // Capture must satisfy the writer's cross-field refinements as well as shape.
    // Invalid legacy evidence is recorded as unsupported by automatic capture.
    attendanceCorrectionInput.parse({
      ...input,
      id: current.primary.id,
      expectedUpdatedAt: current.primary.updatedAt,
      reason: "Validate captured attendance",
    });
    for (const session of current.sessions) {
      const common = attendanceInputSchema.parse({
        ...session,
        tutees: input.tutees,
      });
      if (
        session.tutorId !== current.primary.tutorId ||
        recoveryHash(common) !== recoveryHash(input)
      )
        throw new UnsupportedCheckpointSnapshot(
          "Merged attendance has differing shared evidence; its earlier rows cannot be flattened into one correction.",
        );
    }
    // A merged block must have one coherent correction input before capture.
    for (const session of current.sessions)
      for (const row of session.tutees) {
        const chosen = input.tutees.find(
          (entry) => entry.tuteeId === row.tuteeId,
        )!;
        if (
          chosen.status !== row.status ||
          chosen.absenceReason !== row.absenceReason
        )
          throw new UnsupportedCheckpointSnapshot(
            "Merged attendance has conflicting student evidence; its earlier state cannot be safely replayed.",
          );
      }
    return {
      snapshot: recoveryJson(
        attendanceSnapshotSchema.parse({
          version: 1,
          id,
          structureHash: recoveryHash(current.structure),
          tutorBindingHash: recoveryHash(current.tutorIdentity.binding),
          input,
          participants: current.participants.map((row) => row.snapshot),
          flagIds: current.sessions.flatMap((row) =>
            row.flags.map((flag) => flag.id),
          ),
        }),
      ),
      scope: [
        { entity: "Tutor", recordId: current.primary.tutorId },
        ...current.sessions.map((row) => ({
          entity: "Session",
          recordId: row.id,
        })),
        ...current.tuteeIds.map((recordId) => ({ entity: "Tutee", recordId })),
        ...current.participants.flatMap((row) =>
          row.memberships.map((link) => ({
            entity: "Pairing",
            recordId: link.pairingId,
          })),
        ),
        ...current.participants.flatMap((row) =>
          row.groupPairings.map((pairing) => ({
            entity: "Pairing",
            recordId: pairing.id,
          })),
        ),
        ...[
          ...new Set([
            ...current.sessions.flatMap((row) =>
              row.cards.map((card) => card.id),
            ),
            ...current.cohortExcuseCards.map((card) => card.id),
          ]),
        ].map((recordId) => ({
          entity: "DisciplinaryCard",
          recordId,
        })),
      ],
    };
  },
};

const programRefreshMemberSchema = z.object({
  id: z.string(),
  status: z.string(),
  bindingHash: z.string(),
});

const programRefreshTermSchema = z.object({
  id: z.string(),
  signupOpensAt: z.string().nullable(),
  tutorSignupOpensAt: z.string().nullable(),
});

export function programRefreshSavedSchema() {
  return z.object({
    version: z.literal(1),
    sourceId: z.string(),
    source: programRefreshTermSchema,
    destination: z.object({
      schoolYear: z.string(),
      quarter: z.enum(["Q1", "Q2", "Q3", "Q4"]),
    }),
    destinationBefore: programRefreshTermSchema.nullable(),
    tutors: z.array(programRefreshMemberSchema).max(1000),
    tutees: z.array(programRefreshMemberSchema).max(1000),
    departures: z
      .array(
        z.object({
          userId: z.string(),
          reason: z.string().nullable(),
          revision: z.number(),
        }),
      )
      .max(1000),
    features: z.array(
      z.object({ key: z.enum(FEATURE_KEYS), enabled: z.boolean() }),
    ),
    scheduleId: z.string().nullable(),
    memberships: z
      .array(
        z.object({
          pairingId: z.string(),
          tuteeId: z.string(),
          scheduleHash: z.string(),
          enrollmentHash: z.string(),
        }),
      )
      .max(400),
    surveys: z
      .array(
        z.object({
          id: z.string(),
          tuteeId: z.string().nullable(),
          state: z.string(),
          answers: z.json(),
        }),
      )
      .max(400),
  });
}

const programRefreshOwnerSnapshotSchema = z.object({
  tutors: z.array(z.object({ id: z.string() })).default([]),
  tutees: z.array(z.object({ id: z.string() })).default([]),
  departures: z.array(z.object({ userId: z.string() })).default([]),
});

async function programRefreshSourceState(tx: TransactionDb, sourceId: string) {
  const source = await tx.term.findUnique({ where: { id: sourceId } });
  if (!source) {
    throw new TRPCError({ code: "NOT_FOUND", message: "Term not found." });
  }
  const features = await getFeatures(tx);
  const destination = nextPeriod(source, !features.QUARTER_SYSTEM);
  const destinationBefore = await tx.term.findUnique({
    where: { schoolYear_quarter: destination },
  });
  const tutors = await tx.tutor.findMany({
    where: { status: { in: ["ACTIVE", "PENDING"] } },
    select: { id: true, status: true },
    orderBy: { id: "asc" },
    take: 1001,
  });
  const links = await tx.pairingTutee.findMany({
    where: { pairing: { termId: source.id } },
    orderBy: [{ pairingId: "asc" }, { tuteeId: "asc" }],
    take: 401,
  });
  const tutees = await tx.tutee.findMany({
    where: {
      OR: [
        { status: { in: ["ACTIVE", "PENDING"] } },
        { id: { in: links.map((link) => link.tuteeId) } },
      ],
    },
    select: { id: true, status: true },
    orderBy: { id: "asc" },
    take: 1001,
  });
  const owners = await tx.user.findMany({
    where: {
      OR: [
        { tutorId: { in: tutors.map((row) => row.id) } },
        { studentId: { in: tutees.map((row) => row.id) } },
      ],
    },
    select: { email: true },
  });
  const surveys = await tx.studentSurvey.findMany({
    where: {
      OR: [
        { tuteeId: { in: tutees.map((row) => row.id) } },
        { email: { in: owners.map((owner) => owner.email) } },
      ],
      state: "OPEN",
    },
    orderBy: { id: "asc" },
    take: 401,
  });
  return {
    source,
    features,
    destination,
    destinationBefore,
    tutors,
    tutees,
    links,
    surveys,
  };
}

/** Resolve all participant owner IDs and their history-reader account IDs for a
 * program refresh or checkpoint restore, safely skipping deleted participant rows. */
export async function programRefreshOwnerIds(
  tx: TransactionDb,
  sourceId: string,
  raw?: unknown,
): Promise<string[]> {
  const [tutors, links] = await Promise.all([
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
  const tutees = await tx.tutee.findMany({
    where: {
      OR: [
        { status: { in: ["ACTIVE", "PENDING"] } },
        { id: { in: links.map((link) => link.tuteeId) } },
      ],
    },
    select: { id: true },
    orderBy: { id: "asc" },
    take: 1001,
  });
  const parsed =
    raw !== undefined ? programRefreshOwnerSnapshotSchema.safeParse(raw) : null;
  const saved = parsed?.success ? parsed.data : null;
  const tutorIds = [
    ...new Set([
      ...tutors.map((row) => row.id),
      ...(saved?.tutors.map((row) => row.id) ?? []),
    ]),
  ].sort();
  const tuteeIds = [
    ...new Set([
      ...tutees.map((row) => row.id),
      ...(saved?.tutees.map((row) => row.id) ?? []),
    ]),
  ].sort();
  const ownerIds = new Set<string>(
    saved?.departures.map((row) => row.userId) ?? [],
  );
  const [existingTutors, existingTutees] = await Promise.all([
    tutorIds.length > 0
      ? tx.tutor.findMany({
          where: { id: { in: tutorIds } },
          select: { id: true },
        })
      : [],
    tuteeIds.length > 0
      ? tx.tutee.findMany({
          where: { id: { in: tuteeIds } },
          select: { id: true },
        })
      : [],
  ]);
  const existingTutorIds = existingTutors.map((row) => row.id);
  const existingTuteeIds = existingTutees.map((row) => row.id);
  const [directTutorUsers, retainedTutors, directTuteeUsers, retainedTutees] =
    await Promise.all([
      existingTutorIds.length > 0
        ? tx.user.findMany({
            where: { tutorId: { in: existingTutorIds } },
            select: { id: true },
          })
        : [],
      existingTutorIds.length > 0
        ? tx.tutorProfileOwnership.findMany({
            where: { tutorId: { in: existingTutorIds } },
            select: { userId: true },
          })
        : [],
      existingTuteeIds.length > 0
        ? tx.user.findMany({
            where: { studentId: { in: existingTuteeIds } },
            select: { id: true },
          })
        : [],
      existingTuteeIds.length > 0
        ? tx.studentProfileOwnership.findMany({
            where: { tuteeId: { in: existingTuteeIds } },
            select: { userId: true },
          })
        : [],
    ]);
  for (const row of directTutorUsers) ownerIds.add(row.id);
  for (const row of retainedTutors) ownerIds.add(row.userId);
  for (const row of directTuteeUsers) ownerIds.add(row.id);
  for (const row of retainedTutees) ownerIds.add(row.userId);
  for (const ownerId of [...ownerIds].sort()) {
    const readerId = await accountHistoryReaderId(tx, ownerId);
    if (readerId) ownerIds.add(readerId);
  }
  return [...ownerIds].sort();
}

const programRefreshCaptureAdapter: CheckpointCaptureAdapter = {
  id: "PROGRAM_REFRESH",
  version: 1,
  sourceEntity: "Term",
  directRoles: ["HEAD"],
  async lock(tx, sourceId, raw) {
    const ownerIds = await programRefreshOwnerIds(tx, sourceId, raw);
    await lockAccountProfiles(tx, ownerIds);
    await lockCatalogue(tx);
    await lockPlannedRoomSchedule(tx);
    await lockEntity(tx, "session-planning");
    const current = await programRefreshSourceState(tx, sourceId);
    const saved = raw ? programRefreshSavedSchema().parse(raw) : null;
    const tutors = [
      ...new Set([
        ...current.tutors.map((row) => row.id),
        ...(saved?.tutors.map((row) => row.id) ?? []),
      ]),
    ].sort();
    const tutees = [
      ...new Set([
        ...current.tutees.map((row) => row.id),
        ...(saved?.tutees.map((row) => row.id) ?? []),
      ]),
    ].sort();
    for (const survey of current.surveys)
      await lockStudentRequestReview(tx, survey);
    for (const id of tutors) {
      await lockEntity(tx, `membership:tutor:${id}`);
      await tx.$queryRaw`SELECT id FROM "Tutor" WHERE id=${id} FOR UPDATE`;
    }
    const tuteeSurveys =
      tutees.length > 0
        ? await tx.studentSurvey.findMany({
            where: { tuteeId: { in: tutees } },
          })
        : [];
    const surveyByTuteeId = new Map(
      tuteeSurveys.flatMap((survey) =>
        survey.tuteeId ? [[survey.tuteeId, survey] as const] : [],
      ),
    );
    for (const id of tutees) {
      const survey = surveyByTuteeId.get(id) ?? null;
      if (survey) await lockStudentRequestReview(tx, survey);
      await lockEntity(tx, `tutee:${id}`);
      await tx.$queryRaw`SELECT id FROM "Tutee" WHERE id=${id} FOR UPDATE`;
    }
    await tx.$queryRaw`SELECT id FROM "Term" WHERE id=${sourceId} OR active=true ORDER BY id FOR UPDATE`;
  },
  async capture(tx, sourceId) {
    const current = await programRefreshSourceState(tx, sourceId);
    const scope: CheckpointScopeEntity[] = [];
    const tutors: z.infer<typeof programRefreshMemberSchema>[] = [],
      tutees: z.infer<typeof programRefreshMemberSchema>[] = [];
    const departures: Array<{
      userId: string;
      reason: string | null;
      revision: number;
    }> = [],
      memberships: Array<{
        pairingId: string;
        tuteeId: string;
        scheduleHash: string;
        enrollmentHash: string;
      }> = [];
    const ownerIds = new Set<string>();
    const [tutorIdentities, tuteeIdentities] = await Promise.all([
      participantIdentitiesBatch(
        tx,
        "TUTOR",
        current.tutors.map((row) => row.id),
      ),
      participantIdentitiesBatch(
        tx,
        "TUTEE",
        current.tutees.map((row) => row.id),
      ),
    ]);
    for (const [kind, rows, target, identityMap] of [
      ["TUTOR", current.tutors, tutors, tutorIdentities],
      ["TUTEE", current.tutees, tutees, tuteeIdentities],
    ] as const) {
      for (const row of rows) {
        const identity = identityMap.get(row.id);
        if (!identity) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: kind === "TUTOR" ? "Tutor not found." : "Tutee not found.",
          });
        }
        target.push({ ...row, bindingHash: recoveryHash(identity.binding) });
        scope.push({
          entity: kind === "TUTOR" ? "Tutor" : "Tutee",
          recordId: row.id,
        });
        if (identity.binding.source.personId)
          scope.push({
            entity: "Person",
            recordId: identity.binding.source.personId,
          });
        for (const ownerId of identity.ownerIds) ownerIds.add(ownerId);
      }
    }
    const sortedOwnerIds = [...ownerIds].sort();
    const departureRows =
      sortedOwnerIds.length > 0
        ? await tx.schoolDeparture.findMany({
            where: { userId: { in: sortedOwnerIds } },
          })
        : [];
    const departureByUserId = new Map(
      departureRows.map((row) => [row.userId, row]),
    );
    for (const userId of sortedOwnerIds) {
      const departure = departureByUserId.get(userId) ?? null;
      departures.push({
        userId,
        reason: departure?.reason ?? null,
        revision: departure?.revision ?? 0,
      });
      scope.push({ entity: "User", recordId: userId });
    }
    for (const link of current.links) {
      const captured = await recoveryAssignmentSnapshot(
        tx,
        link.pairingId,
        link.tuteeId,
      );
      memberships.push({
        ...link,
        scheduleHash: captured.scheduleHash,
        enrollmentHash: captured.enrollmentHash,
      });
      scope.push({ entity: "Pairing", recordId: link.pairingId });
    }
    for (const feature of FEATURE_KEYS)
      scope.push({ entity: "ProgramFeature", recordId: feature });
    if (current.destinationBefore)
      scope.push({ entity: "Term", recordId: current.destinationBefore.id });
    const schedule = await tx.scheduledProgramRefresh.findUnique({
      where: { sourceTermId: sourceId },
      select: { id: true },
    });
    if (schedule)
      scope.push({ entity: "ScheduledProgramRefresh", recordId: schedule.id });
    for (const survey of current.surveys)
      scope.push({ entity: "StudentSurvey", recordId: survey.id });
    const saved = programRefreshSavedSchema().parse(
      recoveryJson({
        version: 1,
        sourceId,
        source: current.source,
        destination: current.destination,
        destinationBefore: current.destinationBefore,
        tutors,
        tutees,
        departures,
        memberships,
        scheduleId: schedule?.id ?? null,
        features: FEATURE_KEYS.map((key) => ({
          key,
          enabled: current.features[key],
        })),
        surveys: current.surveys.map((survey) => ({
          id: survey.id,
          tuteeId: survey.tuteeId,
          state: survey.state,
          answers: studentSignupLocalAnswers(
            currentStudentSignupPayload(survey),
          ),
        })),
      }),
    );
    return { snapshot: recoveryJson(saved), scope };
  },
};

export const captureAdapters: Record<
  CheckpointAdapterId,
  CheckpointCaptureAdapter
> = {
  PARTICIPANT_TUTOR: tutorCaptureAdapter,
  PARTICIPANT_TUTEE: tuteeCaptureAdapter,
  STUDENT_WORKFLOW: studentWorkflowCaptureAdapter,
  STUDENT_QUARTER_WITHDRAWAL: studentQuarterWithdrawalCheckpointAdapter,
  ATTENDANCE: attendanceCaptureAdapter,
  CARD: cardCaptureAdapter,
  PROGRAM_REFRESH: programRefreshCaptureAdapter,
};

export async function resolveCheckpointProfileLockIds(
  tx: TransactionDb,
  adapterId: CheckpointAdapterId,
  sourceId: string,
  raw: unknown,
  actorId: string | null,
): Promise<string[]> {
  if (adapterId === "PARTICIPANT_TUTOR") {
    if (
      typeof tx.term?.findFirst !== "function" ||
      typeof tx.tutorProfileOwnership?.findUnique !== "function"
    )
      return [];
    return participantOwnerIds(tx, "TUTOR", sourceId, raw);
  }
  if (adapterId === "PARTICIPANT_TUTEE") {
    if (
      typeof tx.term?.findFirst !== "function" ||
      typeof tx.studentProfileOwnership?.findUnique !== "function"
    )
      return [];
    return participantOwnerIds(tx, "TUTEE", sourceId, raw);
  }
  if (adapterId === "STUDENT_WORKFLOW") {
    const owners = await studentWorkflowOwnerIds(tx, sourceId, raw);
    // Both restoreStudentSignupAnswers and automatic checkpoint wrappers
    // (editStudentSignupAnswers, unassignStudentSignup -> lockedOwnedSignup) lock
    // actor's account profile FOR UPDATE. Always pre-lock actorId upfront so
    // checkpoint capture never upgrades FOR SHARE -> FOR UPDATE.
    return [...new Set([...owners, ...(actorId ? [actorId] : [])])].sort();
  }
  if (adapterId === "STUDENT_QUARTER_WITHDRAWAL") {
    // Pre-lock withdrawal owner account profiles and User FOR UPDATE rows BEFORE
    // adapter.lock -> lockQuarterWithdrawalScope acquires course-catalogue/session-planning
    // so capture never inverts catalogue -> account-profile or self-upgrades actor.id.
    return resolveQuarterWithdrawalProfileLockIds(tx, sourceId, raw);
  }
  if (adapterId === "PROGRAM_REFRESH") {
    return programRefreshOwnerIds(tx, sourceId, raw);
  }
  if (adapterId === "CARD" || adapterId === "ATTENDANCE") {
    // Card/attendance corrections may remove or reinstate tutees through
    // syncPunishmentRemoval(..., { prelockedProfiles: true }). Pre-lock the same
    // raw + consolidated owner set correctCardReview/correctAttendance would lock,
    // before adapter.lock takes catalogue -> planning -> tutee:* (#1105).
    const rawTuteeIds: string[] = [];
    if (adapterId === "CARD") {
      if (typeof tx.disciplinaryCard?.findUnique !== "function") return [];
      const card = await tx.disciplinaryCard.findUnique({
        where: { id: sourceId },
        select: { tuteeId: true },
      });
      if (card) rawTuteeIds.push(card.tuteeId);
    } else {
      if (
        typeof tx.session?.findUnique !== "function" ||
        typeof tx.session?.findMany !== "function"
      )
        return [];
      const session = await tx.session.findUnique({
        where: { id: sourceId },
        select: { id: true, mergeGroupId: true },
      });
      if (session) {
        const primaryId = session.mergeGroupId ?? session.id;
        const block = await tx.session.findMany({
          where: { OR: [{ id: primaryId }, { mergeGroupId: primaryId }] },
          select: { tutees: { select: { tuteeId: true } } },
        });
        for (const row of block)
          for (const tt of row.tutees) rawTuteeIds.push(tt.tuteeId);
      }
    }
    if (!rawTuteeIds.length) return [];
    return (await resolveTuteeLockPlan(tx, actorId ?? "", rawTuteeIds))
      .profileLockUserIds;
  }
  return [];
}
