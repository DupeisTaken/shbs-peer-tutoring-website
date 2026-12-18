import { TRPCError } from "@trpc/server";
import { standingFromCounts } from "~/lib/discipline";
import { preserveHistoricalAcademics } from "~/server/historical-academics";
import {
  assertMutableProgramRecords,
  importedRecordKey,
} from "~/server/imported-records";
import { assertStudentRequestAssignable } from "~/server/student-request-state";
import {
  assertRequestProcessable,
  lockApplicationReview,
} from "~/server/request-invalidity";
import {
  lockLegacySignupReview,
  lockStudentRequestReview,
} from "~/server/request-review";
import { lockCorrectionAssignments } from "~/server/recovery/adapters/correction-state";
import { participantOwnerIds } from "~/server/recovery/adapters/participant";
import {
  executionParticipantId,
  executionSourceIds,
  releaseDisbandedPairingReservations,
  supersededPairingIds,
} from "~/server/participant-execution";
import { requireParticipantSourceParticipation } from "~/server/participant-source-restrictions";
import { planAccountProfileLocks } from "~/server/account-profile-lock";
import { lockUsernameNamespace } from "~/server/auth/username";
import { lockCatalogue } from "~/server/qualifications";
import { staleConflict } from "~/server/concurrency";
import { approvalScope } from "~/server/db-scope";
/**
 * Audit log + typed undo. Every admin mutation that's hard to reverse by hand records an
 * AuditLog entry carrying a typed `undo` describing its inverse, so it can be reverted from
 * /admin/audit. See docs/reference/technical-report.md#approval-transactions for transaction boundaries.
 *
 * Node runtime only.
 */

import { db } from "~/server/db";
import {
  inTransaction,
  lockEntity,
  type DomainDb,
  type TransactionDb,
} from "~/server/transactions";
import {
  reconcileApplicationPrelocked,
  resolveApplicationReconcileProfileLockIds,
} from "~/server/tutors/application-status";
import { syncPunishmentRemoval } from "~/server/discipline/removal";
import { invalidateSessionPlansForPairings } from "~/server/session-planning";

import {
  AUDIT_LOG_SUMMARY_SELECT,
  isUndoSerializationOrDeadlockError,
  recordAudit as recordAuditWithDb,
  undoSchema,
  type RecordAuditArgs,
} from "./record";
export {
  AUDIT_LOG_SUMMARY_SELECT,
  NON_SUPERVISION_AUDIT_FILTERS,
  SUPERVISION_AUDIT_ENTITIES,
  SUPERVISION_AUDIT_OPERATIONS,
  canViewSupervisionAudit,
  isSupervisionAuditEntry,
  isUndoSerializationOrDeadlockError,
  scopeAuditLogWhere,
  undoSchema,
  type UndoData,
  type RecordAuditArgs,
} from "./record";

/** Web convenience wrapper; domain writers pass their existing transaction. */
export function recordAudit(
  args: RecordAuditArgs,
  client: TransactionDb = db,
): Promise<void> {
  return recordAuditWithDb(args, client);
}

export interface ApplyUndoOptions {
  prelockedProfiles?: boolean;
  prelockedProfileIds?: readonly string[];
  actorId?: string;
  onActorVerified?: (actor: { role: string }) => void;
  auditId?: string;
  auditCreatedAt?: Date;
  onLocksAcquired?: (tx: TransactionDb) => Promise<void>;
}

/** Bounded window between PostgreSQL transaction_timestamp() (`AuditLog.createdAt`)
 * and Node.js Prisma `@updatedAt` within the same 20s transaction. */
const LEGACY_UNDO_TX_SKEW_MS = 30_000;

/** For legacy undo payloads lacking `expectedUpdatedAt`, reject whenever a subsequent
 * applied AuditLog event exists on the same record OR `updatedAt` exceeds the bounded
 * same-transaction clock-skew window after `auditCreatedAt`. */
async function assertLegacyUndoFresh(
  tx: TransactionDb,
  args: {
    entity: string;
    entityId: string;
    currentUpdatedAt: Date;
    auditId?: string;
    auditCreatedAt?: Date;
  },
): Promise<void> {
  if (!args.auditCreatedAt) return;
  if (args.auditId && typeof tx.auditLog?.findFirst === "function") {
    const newer = await tx.auditLog.findFirst({
      where: {
        entity: args.entity,
        entityId: args.entityId,
        id: { not: args.auditId },
        kind: { not: "ATTEMPT" },
        OR: [
          { createdAt: { gt: args.auditCreatedAt } },
          { createdAt: args.auditCreatedAt, id: { gt: args.auditId } },
        ],
      },
      select: { id: true },
    });
    if (newer) staleConflict();
  }
  if (
    args.currentUpdatedAt.getTime() - args.auditCreatedAt.getTime() >
    LEGACY_UNDO_TX_SKEW_MS
  ) {
    staleConflict();
  }
}

/** Two-phase tutee locking: acquire all `student-survey:<email>` locks in sorted
 * email order before acquiring any `tutee:<id>` lock in sorted ID order so multi-tutee
 * (consolidated) undos never invert `student-survey:* -> tutee:*` or email ordering. */
async function lockTuteeTargets(
  tx: TransactionDb,
  tuteeIds: readonly string[],
): Promise<void> {
  const sortedTuteeIds = [...new Set(tuteeIds)].sort();
  const surveys: Array<{
    tuteeId: string;
    survey: NonNullable<
      Awaited<ReturnType<TransactionDb["studentSurvey"]["findUnique"]>>
    >;
  }> = [];
  const legacyTuteeIds = new Set<string>();
  for (const tuteeId of sortedTuteeIds) {
    const survey = await tx.studentSurvey.findUnique({ where: { tuteeId } });
    if (survey) surveys.push({ tuteeId, survey });
    else legacyTuteeIds.add(tuteeId);
  }
  surveys.sort((left, right) => {
    if (left.survey.email !== right.survey.email) {
      return left.survey.email < right.survey.email ? -1 : 1;
    }
    if (left.survey.id !== right.survey.id) {
      return left.survey.id < right.survey.id ? -1 : 1;
    }
    return left.tuteeId < right.tuteeId
      ? -1
      : left.tuteeId > right.tuteeId
        ? 1
        : 0;
  });
  for (const { survey } of surveys) {
    await lockStudentRequestReview(tx, survey);
  }
  for (const tuteeId of sortedTuteeIds) {
    if (legacyTuteeIds.has(tuteeId)) {
      await lockLegacySignupReview(tx, tuteeId);
    }
    await lockEntity(tx, `tutee:${tuteeId}`);
  }
}

/** Verify that an acting Admin/Head still holds active management authority
 * after acquiring identity/User locks inside the undo transaction. */
async function assertUndoActiveManagementActor(
  tx: TransactionDb,
  actorId: string,
): Promise<{ role: string }> {
  const actor = await tx.user.findUnique({
    where: { id: actorId },
    select: {
      role: true,
      suspendedAt: true,
      mergedIntoId: true,
      recoveryVoidedAt: true,
    },
  });
  if (
    !actor ||
    actor.suspendedAt ||
    actor.mergedIntoId ||
    actor.recoveryVoidedAt ||
    !["ADMIN", "HEAD"].includes(actor.role)
  ) {
    throw new TRPCError({
      code: "FORBIDDEN",
      message: "Administrator access required.",
    });
  }
  return { role: actor.role };
}

/** Acquire sorted account-profile:* + User row locks in canonical two-phase order
 * (FOR UPDATE for owners, FOR SHARE for distinct actorId so overlapping actor=owner
 * never self-upgrades FOR SHARE -> FOR UPDATE), or fail closed if the caller claims
 * profiles were prelocked without covering every owner. */
async function ensureUndoProfilesLocked(
  tx: TransactionDb,
  ownerIds: Iterable<string>,
  options?: Pick<
    ApplyUndoOptions,
    "prelockedProfiles" | "prelockedProfileIds" | "actorId" | "onActorVerified"
  >,
): Promise<string[]> {
  const sortedOwnerIds = [...new Set(ownerIds)].sort();
  if (options?.prelockedProfiles) {
    const prelocked = new Set(options.prelockedProfileIds ?? []);
    if (sortedOwnerIds.some((ownerId) => !prelocked.has(ownerId))) {
      throw new TRPCError({
        code: "CONFLICT",
        message:
          "Participant account ownership changed before undo could lock all owners. Reload and try again.",
      });
    }
    if (options.actorId) {
      const liveActor = await assertUndoActiveManagementActor(
        tx,
        options.actorId,
      );
      options.onActorVerified?.(liveActor);
    }
    return sortedOwnerIds;
  }
  const plan = planAccountProfileLocks(
    sortedOwnerIds,
    options?.actorId ? [options.actorId] : [],
  );
  for (const ownerId of plan.profileLockIds) {
    await lockEntity(tx, `account-profile:${ownerId}`);
  }
  for (const row of plan.userRowLocks) {
    if (row.mode === "UPDATE") {
      await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${row.id} FOR UPDATE`;
    } else {
      await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${row.id} FOR SHARE`;
    }
  }
  if (options?.actorId) {
    const liveActor = await assertUndoActiveManagementActor(
      tx,
      options.actorId,
    );
    options.onActorVerified?.(liveActor);
  }
  return sortedOwnerIds;
}

/**
 * Apply the inverse described by a stored undo payload. Returns false if the payload is
 * malformed; throws (propagated) on domain invariant violations or DB failures.
 */
export async function applyUndo(
  raw: unknown,
  client: DomainDb = db,
  options?: ApplyUndoOptions,
): Promise<boolean> {
  return inTransaction(client, async (tx) => {
    const parsed = undoSchema.safeParse(raw);
    if (!parsed.success) return false;
    const undo = parsed.data;

    switch (undo.kind) {
      case "subject.restore": {
        await lockUsernameNamespace(tx);
        if (options?.actorId) {
          if (!options.prelockedProfiles) {
            await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${options.actorId} FOR SHARE`;
          }
          const liveActor = await assertUndoActiveManagementActor(
            tx,
            options.actorId,
          );
          options.onActorVerified?.(liveActor);
        }
        await lockCatalogue(tx);
        if (options?.onLocksAcquired) await options.onLocksAcquired(tx);
        await assertMutableProgramRecords(tx, [
          { entity: "Subject", recordId: undo.payload.id },
          ...(undo.payload.groupId
            ? [{ entity: "CourseGroup", recordId: undo.payload.groupId }]
            : []),
          ...(undo.payload.levelId
            ? [{ entity: "SubjectLevel", recordId: undo.payload.levelId }]
            : []),
        ]);
        if (undo.payload.groupId) {
          const group = await tx.courseGroup.findUnique({
            where: { id: undo.payload.groupId },
            select: { id: true },
          });
          if (!group) {
            throw new TRPCError({
              code: "PRECONDITION_FAILED",
              message: "The subject's course group no longer exists.",
            });
          }
        }
        if (undo.payload.levelId) {
          const level = await tx.subjectLevel.findUnique({
            where: { id: undo.payload.levelId },
            select: { id: true },
          });
          if (!level) {
            throw new TRPCError({
              code: "PRECONDITION_FAILED",
              message: "The subject's level no longer exists.",
            });
          }
        }
        await tx.subject.create({
          data: {
            id: undo.payload.id,
            name: undo.payload.name,
            baseName: undo.payload.baseName ?? undo.payload.name,
            groupId: undo.payload.groupId ?? null,
            levelId: undo.payload.levelId,
            active: undo.payload.active,
          },
        });
        return true;
      }
      case "announcement.restore": {
        await lockUsernameNamespace(tx);
        if (options?.actorId) {
          if (!options.prelockedProfiles) {
            await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${options.actorId} FOR SHARE`;
          }
          const liveActor = await assertUndoActiveManagementActor(
            tx,
            options.actorId,
          );
          options.onActorVerified?.(liveActor);
        }
        await lockEntity(tx, `announcement:${undo.payload.id}`);
        if (options?.onLocksAcquired) await options.onLocksAcquired(tx);
        await assertMutableProgramRecords(tx, [
          { entity: "Announcement", recordId: undo.payload.id },
          ...(undo.payload.acks ?? []).map((ack) => ({
            entity: "AnnouncementAck",
            recordId: importedRecordKey(
              { announcementId: undo.payload.id, userId: ack.userId },
              ["announcementId", "userId"],
            ),
          })),
        ]);
        const referencedUserIds = [
          ...new Set([
            ...(undo.payload.createdById ? [undo.payload.createdById] : []),
            ...(undo.payload.acks ?? []).map((a) => a.userId),
          ]),
        ];
        const existingUserIds =
          referencedUserIds.length && typeof tx.user?.findMany === "function"
            ? new Set(
                (
                  await tx.user.findMany({
                    where: { id: { in: referencedUserIds } },
                    select: { id: true },
                  })
                ).map((user) => user.id),
              )
            : null;
        const createdById =
          undo.payload.createdById &&
          (!existingUserIds || existingUserIds.has(undo.payload.createdById))
            ? undo.payload.createdById
            : null;
        const validAcks = (undo.payload.acks ?? []).filter(
          (ack) => !existingUserIds || existingUserIds.has(ack.userId),
        );
        await tx.announcement.create({
          data: {
            ...undo.payload,
            createdById,
            createdAt: undo.payload.createdAt
              ? new Date(undo.payload.createdAt)
              : undefined,
            acks: {
              create: validAcks.map((a) => ({
                userId: a.userId,
                ackedAt: new Date(a.ackedAt),
              })),
            },
          },
        });
        return true;
      }
      case "card.review": {
        // Match card recovery: acquire the global consequence fence, username
        // namespace, sorted account profiles + User FOR UPDATE, THEN assignment
        // fences (course-catalogue -> room-schedule -> session-planning) and
        // request review locks before any tutee lock so syncPunishmentRemoval
        // never inverts lock order.
        await lockEntity(tx, "program:period");
        await lockUsernameNamespace(tx);
        const source =
          typeof tx.disciplinaryCard?.findUnique === "function"
            ? await tx.disciplinaryCard.findUnique({
                where: { id: undo.payload.id },
                select: { tuteeId: true },
              })
            : await tx.disciplinaryCard.findUniqueOrThrow({
                where: { id: undo.payload.id },
                select: { tuteeId: true },
              });
        if (!source) {
          await ensureUndoProfilesLocked(tx, [], options);
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Disciplinary card not found.",
          });
        }
        const executionId = await executionParticipantId(
          tx,
          "TUTEE",
          source.tuteeId,
        );
        const tuteeIds = [...new Set([source.tuteeId, executionId])].sort();
        const ownerIds = new Set<string>();
        for (const tuteeId of tuteeIds) {
          for (const ownerId of await participantOwnerIds(tx, "TUTEE", tuteeId))
            ownerIds.add(ownerId);
        }
        await ensureUndoProfilesLocked(tx, ownerIds, options);
        await lockCorrectionAssignments(tx);
        await lockTuteeTargets(tx, tuteeIds);
        if (options?.onLocksAcquired) await options.onLocksAcquired(tx);
        await assertMutableProgramRecords(tx, [
          { entity: "DisciplinaryCard", recordId: undo.payload.id },
        ]);
        const current = await tx.disciplinaryCard.findUniqueOrThrow({
          where: { id: undo.payload.id },
        });
        // Never silently overwrite a card invalidated by an upheld student appeal.
        if (typeof tx.studentAppeal?.findFirst === "function") {
          const upheldAppeal = await tx.studentAppeal.findFirst({
            where: { cardId: undo.payload.id, state: "UPHELD" },
            select: { id: true },
          });
          if (upheldAppeal) staleConflict();
        }
        if (undo.payload.expectedUpdatedAt) {
          if (
            current.updatedAt.toISOString() !== undo.payload.expectedUpdatedAt
          ) {
            staleConflict();
          }
        } else {
          await assertLegacyUndoFresh(tx, {
            entity: "DisciplinaryCard",
            entityId: undo.payload.id,
            currentUpdatedAt: current.updatedAt,
            auditId: options?.auditId,
            auditCreatedAt: options?.auditCreatedAt,
          });
          if (
            current.reviewStatus === undo.payload.reviewStatus &&
            current.reviewNote === undo.payload.reviewNote &&
            (undo.payload.reviewedById === undefined ||
              current.reviewedById === undo.payload.reviewedById)
          ) {
            staleConflict();
          }
        }
        const expectedTimestamp = undo.payload.expectedUpdatedAt
          ? new Date(undo.payload.expectedUpdatedAt)
          : current.updatedAt;
        const updated = await tx.disciplinaryCard.updateMany({
          where: {
            id: undo.payload.id,
            updatedAt: expectedTimestamp,
          },
          data: {
            reviewStatus: undo.payload.reviewStatus,
            reviewNote: undo.payload.reviewNote,
            reviewedById: undo.payload.reviewedById,
            ...(undo.payload.reviewedAt === undefined
              ? {}
              : {
                  reviewedAt: undo.payload.reviewedAt
                    ? new Date(undo.payload.reviewedAt)
                    : null,
                }),
          },
        });
        if (updated.count === 0) staleConflict();
        await syncPunishmentRemoval(tx, current.tuteeId, {
          prelockedProfiles: true,
        });
        return true;
      }
      case "application.status": {
        // Acquire canonical global fences -> sorted account-profile:* + User row locks
        // -> assignment fences (catalogue -> planned-room-schedule -> session-planning)
        // -> application-review -> application:* so reconcileApplicationPrelocked
        // mutating active-term PairingTutee / Tutee.status never inverts lock order.
        await lockEntity(tx, "program:period");
        await lockUsernameNamespace(tx);
        const applicantProfileIds =
          await resolveApplicationReconcileProfileLockIds(tx, undo.payload.id);
        const sortedApplicantProfileIds = await ensureUndoProfilesLocked(
          tx,
          applicantProfileIds,
          options,
        );
        await lockCorrectionAssignments(tx);
        await lockApplicationReview(tx, undo.payload.id);
        await lockEntity(tx, `application:${undo.payload.id}`);
        if (options?.onLocksAcquired) await options.onLocksAcquired(tx);
        const current = await tx.tutorApplication.findUniqueOrThrow({
          where: { id: undo.payload.id },
        });
        // Reject qualification applications before mutating status so we never
        // leave orphaned TutorQualification / QualificationGrant rows behind.
        if (current.type !== "INITIAL") {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message:
              "Qualification applications cannot be reverted through application status undo.",
          });
        }
        await assertMutableProgramRecords(tx, [
          { entity: "TutorApplication", recordId: undo.payload.id },
        ]);
        assertRequestProcessable(current);
        if (current.status === "RECALLED") {
          throw new TRPCError({
            code: "CONFLICT",
            message: "This application was recalled.",
          });
        }
        if (undo.payload.expectedUpdatedAt) {
          if (
            current.updatedAt.toISOString() !== undo.payload.expectedUpdatedAt
          ) {
            staleConflict();
          }
        } else {
          await assertLegacyUndoFresh(tx, {
            entity: "TutorApplication",
            entityId: undo.payload.id,
            currentUpdatedAt: current.updatedAt,
            auditId: options?.auditId,
            auditCreatedAt: options?.auditCreatedAt,
          });
          if (current.status === undo.payload.status) {
            staleConflict();
          }
        }
        const expectedTimestamp = undo.payload.expectedUpdatedAt
          ? new Date(undo.payload.expectedUpdatedAt)
          : current.updatedAt;
        const updated = await tx.tutorApplication.updateMany({
          where: {
            id: undo.payload.id,
            updatedAt: expectedTimestamp,
          },
          data: { status: undo.payload.status },
        });
        if (updated.count === 0) staleConflict();
        await reconcileApplicationPrelocked(
          tx,
          undo.payload.id,
          options?.prelockedProfiles
            ? (options.prelockedProfileIds ?? sortedApplicantProfileIds)
            : sortedApplicantProfileIds,
        );
        return true;
      }
      case "tutee.status": {
        await lockEntity(tx, "program:period");
        await lockUsernameNamespace(tx);
        const executionId = await executionParticipantId(
          tx,
          "TUTEE",
          undo.payload.id,
        );
        const tuteeIds = [...new Set([undo.payload.id, executionId])].sort();
        const ownerIds = new Set<string>();
        for (const tuteeId of tuteeIds) {
          for (const ownerId of await participantOwnerIds(tx, "TUTEE", tuteeId))
            ownerIds.add(ownerId);
        }
        await ensureUndoProfilesLocked(tx, ownerIds, options);
        await lockCorrectionAssignments(tx);
        await lockTuteeTargets(tx, tuteeIds);
        if (options?.onLocksAcquired) await options.onLocksAcquired(tx);
        await assertMutableProgramRecords(tx, [
          { entity: "Tutee", recordId: undo.payload.id },
        ]);
        const prev = await tx.tutee.findUniqueOrThrow({
          where: { id: undo.payload.id },
          select: { id: true, status: true, updatedAt: true },
        });
        if (undo.payload.status !== "INACTIVE") {
          // Never reactivate a consolidated/superseded Tutee source.
          if (executionId !== undo.payload.id) {
            throw new TRPCError({
              code: "CONFLICT",
              message:
                "This student record was consolidated into another execution record and cannot be reactivated.",
            });
          }
          await requireParticipantSourceParticipation(
            tx,
            "TUTEE",
            undo.payload.id,
          );
          const sourceIds = await executionSourceIds(tx, "TUTEE", executionId);
          const validCards = await tx.disciplinaryCard.groupBy({
            by: ["color"],
            where: {
              tuteeId: { in: sourceIds },
              reviewStatus: "VALID",
            },
            _count: { _all: true },
          });
          const standing = standingFromCounts({
            validYellow:
              validCards.find((row) => row.color === "YELLOW")?._count._all ??
              0,
            validRed:
              validCards.find((row) => row.color === "RED")?._count._all ?? 0,
            pendingYellow: 0,
            pendingRed: 0,
          });
          if (standing.removalPending) {
            throw new TRPCError({
              code: "PRECONDITION_FAILED",
              message:
                "This tutee currently meets the disciplinary removal threshold and cannot be reactivated.",
            });
          }
          await assertStudentRequestAssignable(tx, undo.payload.id);
          await preserveHistoricalAcademics(tx, "TUTEE", undo.payload.id);
        }
        if (undo.payload.expectedUpdatedAt) {
          if (prev.updatedAt.toISOString() !== undo.payload.expectedUpdatedAt) {
            staleConflict();
          }
        } else {
          await assertLegacyUndoFresh(tx, {
            entity: "Tutee",
            entityId: undo.payload.id,
            currentUpdatedAt: prev.updatedAt,
            auditId: options?.auditId,
            auditCreatedAt: options?.auditCreatedAt,
          });
          if (prev.status === undo.payload.status) {
            staleConflict();
          }
        }
        const expectedTimestamp = undo.payload.expectedUpdatedAt
          ? new Date(undo.payload.expectedUpdatedAt)
          : prev.updatedAt;
        const updated = await tx.tutee.updateMany({
          where: {
            id: undo.payload.id,
            updatedAt: expectedTimestamp,
          },
          data: { status: undo.payload.status },
        });
        if (updated.count === 0) staleConflict();
        if (undo.payload.status === "INACTIVE" && prev.status !== "INACTIVE") {
          const superseded = await supersededPairingIds(tx);
          const affected = await tx.pairingTutee.findMany({
            where: {
              tuteeId: undo.payload.id,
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
                tuteeId: undo.payload.id,
                pairingId: { in: affectedPairingIds },
              },
            });
            await releaseDisbandedPairingReservations(tx, affectedPairingIds);
            await invalidateSessionPlansForPairings(
              tx,
              affectedPairingIds,
              new Date(),
              { prelockedUsers: true },
            );
          }
        }
        return true;
      }
    }
  });
}

/** Execute an audit undo while strictly preserving canonical lock order: global fences,
 * account profiles, and domain locks are acquired BEFORE `audit:<id>` so undo never
 * deadlocks with concurrent domain writers or approval replays. */
export async function executeUndoAudit(
  client: DomainDb,
  entryId: string,
  actor: { id: string; name?: string | null; role: string },
  options?: Pick<ApplyUndoOptions, "prelockedProfiles" | "prelockedProfileIds">,
) {
  return inTransaction(client, async (tx) => {
    const preview = await tx.auditLog.findUnique({
      where: { id: entryId },
      select: {
        id: true,
        undone: true,
        undoneAt: true,
        undoData: true,
        createdAt: true,
      },
    });
    const verifyActorBeforeAbort = async () => {
      if (!options?.prelockedProfiles) {
        await lockUsernameNamespace(tx);
        await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${actor.id} FOR SHARE`;
      }
      await assertUndoActiveManagementActor(tx, actor.id);
    };
    if (!preview) {
      await verifyActorBeforeAbort();
      throw new TRPCError({
        code: "NOT_FOUND",
        message: "Audit entry not found.",
      });
    }
    if (preview.undone || preview.undoneAt != null) {
      await verifyActorBeforeAbort();
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "Already undone.",
      });
    }
    if (preview.undoData == null) {
      await verifyActorBeforeAbort();
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "This action can't be undone automatically.",
      });
    }
    if (!undoSchema.safeParse(preview.undoData).success) {
      await verifyActorBeforeAbort();
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "Undo data was invalid.",
      });
    }
    const previewUndoJson = JSON.stringify(preview.undoData);
    let liveActorRole = actor.role;
    let ok = false;
    try {
      ok = await applyUndo(preview.undoData, tx, {
        ...options,
        actorId: actor.id,
        onActorVerified: (verified) => {
          liveActorRole = verified.role;
        },
        auditId: preview.id,
        auditCreatedAt: preview.createdAt,
        onLocksAcquired: async (lockedTx) => {
          await lockEntity(lockedTx, `audit:${entryId}`);
          const locked = await lockedTx.auditLog.findUnique({
            where: { id: entryId },
            select: {
              id: true,
              undone: true,
              undoneAt: true,
              undoData: true,
            },
          });
          if (!locked) {
            throw new TRPCError({
              code: "NOT_FOUND",
              message: "Audit entry not found.",
            });
          }
          if (locked.undone || locked.undoneAt != null) {
            throw new TRPCError({
              code: "CONFLICT",
              message: "Already undone.",
            });
          }
          if (JSON.stringify(locked.undoData) !== previewUndoJson) {
            staleConflict();
          }
        },
      });
    } catch (error) {
      if (error instanceof TRPCError) throw error;
      if (isUndoSerializationOrDeadlockError(error)) throw error;
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "Undo failed — the item may have changed since.",
        cause: error,
      });
    }
    if (!ok) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "Undo data was invalid.",
      });
    }
    const marked = await tx.auditLog.updateMany({
      where: { id: preview.id, undone: false, undoneAt: null },
      data: { undone: true, undoneAt: new Date() },
    });
    if (marked.count === 0) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "Already undone.",
      });
    }
    const undone = await tx.auditLog.findUniqueOrThrow({
      where: { id: preview.id },
      select: AUDIT_LOG_SUMMARY_SELECT,
    });
    // A reversal retains its own actor/review link and points to the immutable source event.
    await tx.auditLog.create({
      data: {
        userId: actor.id,
        userName: actor.name ?? null,
        entity: "AuditLog",
        entityId: preview.id,
        operation: "admin.undoAudit",
        action: "Reversed recorded action",
        approvalId: approvalScope.getStore(),
        details: {
          actorRole: liveActorRole,
          outcome: "APPLIED",
          originalActionId: preview.id,
          before: { undone: false },
          after: { undone: true },
        },
      },
    });
    return undone;
  });
}
