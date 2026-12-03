import { preserveHistoricalAcademics } from "~/server/historical-academics";
import { assertStudentRequestAssignable } from "~/server/student-request-state";
import { lockApplicationReview } from "~/server/request-invalidity";
import {
  lockLegacySignupReview,
  lockStudentRequestReview,
} from "~/server/request-review";
import { lockCorrectionAssignments } from "~/server/recovery/adapters/correction-state";
import { participantOwnerIds } from "~/server/recovery/adapters/participant";
import { executionParticipantId } from "~/server/participant-execution";
import { lockUsernameNamespace } from "~/server/auth/username";
import { lockCatalogue } from "~/server/qualifications";
import { staleConflict } from "~/server/concurrency";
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
  type TransactionDb,
} from "~/server/transactions";
import { reconcileApplicationPrelocked } from "~/server/tutors/application-status";
import { syncPunishmentRemoval } from "~/server/discipline/removal";

import { recordAudit as recordAuditWithDb, undoSchema, type RecordAuditArgs } from "./record";
export { undoSchema, type UndoData, type RecordAuditArgs } from "./record";

/** Web convenience wrapper; domain writers pass their existing transaction. */
export function recordAudit(args: RecordAuditArgs, client: TransactionDb = db): Promise<void> {
  return recordAuditWithDb(args, client);
}

/**
 * Apply the inverse described by a stored undo payload. Returns false if the payload is
 * malformed; throws (propagated) on a DB failure (e.g. unique-name collision on restore).
 */
export async function applyUndo(
  raw: unknown,
  client: TransactionDb = db,
  options?: { prelockedProfiles?: boolean; prelockedProfileIds?: readonly string[] },
): Promise<boolean> {
  return inTransaction(client, async (tx) => {
    const parsed = undoSchema.safeParse(raw);
    if (!parsed.success) return false;
    const undo = parsed.data;

    switch (undo.kind) {
      case "subject.restore":
        await lockCatalogue(tx);
        await tx.subject.create({ data: undo.payload });
        return true;
      case "announcement.restore":
        await tx.announcement.create({
          data: {
            ...undo.payload,
            createdAt: undo.payload.createdAt
              ? new Date(undo.payload.createdAt)
              : undefined,
            acks: {
              create: (undo.payload.acks ?? []).map((a) => ({
                userId: a.userId,
                ackedAt: new Date(a.ackedAt),
              })),
            },
          },
        });
        return true;
      case "card.review": {
        // Match card recovery: acquire the global consequence fence, username
        // namespace, sorted account profiles + User FOR UPDATE, THEN assignment
        // fences (course-catalogue) and request review locks before any tutee lock
        // so syncPunishmentRemoval never inverts lock order.
        await lockEntity(tx, "program:period");
        await lockUsernameNamespace(tx);
        const source = await tx.disciplinaryCard.findUniqueOrThrow({
          where: { id: undo.payload.id },
          select: { tuteeId: true },
        });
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
        const sortedOwnerIds = [...ownerIds].sort();
        if (!options?.prelockedProfiles) {
          for (const ownerId of sortedOwnerIds) {
            await lockEntity(tx, `account-profile:${ownerId}`);
          }
          for (const ownerId of sortedOwnerIds) {
            await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${ownerId} FOR UPDATE`;
          }
        }
        await lockCorrectionAssignments(tx);
        for (const tuteeId of tuteeIds) {
          const survey = await tx.studentSurvey.findUnique({
            where: { tuteeId },
          });
          if (survey) await lockStudentRequestReview(tx, survey);
          else await lockLegacySignupReview(tx, tuteeId);
          await lockEntity(tx, `tutee:${tuteeId}`);
        }
        if (undo.payload.expectedUpdatedAt) {
          const current = await tx.disciplinaryCard.findUniqueOrThrow({
            where: { id: undo.payload.id },
          });
          if (
            current.updatedAt.toISOString() !== undo.payload.expectedUpdatedAt
          )
            staleConflict();
        }
        const card = await tx.disciplinaryCard.update({
          where: {
            id: undo.payload.id,
            ...(undo.payload.expectedUpdatedAt
              ? { updatedAt: new Date(undo.payload.expectedUpdatedAt) }
              : {}),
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
        await syncPunishmentRemoval(tx, card.tuteeId, {
          prelockedProfiles: true,
        });
        return true;
      }
      case "application.status": {
        await lockUsernameNamespace(tx);
        // Pre-lock candidate applicant account profiles + User FOR UPDATE BEFORE
        // lockApplicationReview so reconcileApplication -> promoteApplicantToTutor
        // never acquires account-profile/User after application-review.
        let applicantProfileIds: string[] = [];
        if (typeof tx.tutorApplication?.findUnique === "function") {
          const app = await tx.tutorApplication.findUnique({
            where: { id: undo.payload.id },
            select: { email: true, type: true },
          });
          const email =
            app?.type === "INITIAL" && app.email?.trim()
              ? app.email.trim().toLowerCase()
              : null;
          if (email) {
            const [emailAccount, candidateTutor] = await Promise.all([
              typeof tx.user?.findUnique === "function"
                ? tx.user.findUnique({
                    where: { email },
                    select: { id: true },
                  })
                : Promise.resolve(null),
              typeof tx.tutor?.findUnique === "function"
                ? tx.tutor.findUnique({
                    where: { email },
                    select: { id: true },
                  })
                : Promise.resolve(null),
            ]);
            const candidateOwner =
              candidateTutor && typeof tx.user?.findUnique === "function"
                ? await tx.user.findUnique({
                    where: { tutorId: candidateTutor.id },
                    select: { id: true },
                  })
                : null;
            const candidateRestrictionOwners =
              typeof tx.user?.findMany === "function"
                ? await tx.user.findMany({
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
                  })
                : [];
            applicantProfileIds = [
              ...new Set(
                [
                  emailAccount?.id,
                  candidateOwner?.id,
                  ...candidateRestrictionOwners.map((account) => account.id),
                ].filter((id): id is string => !!id),
              ),
            ].sort();
            if (!options?.prelockedProfiles) {
              for (const userId of applicantProfileIds) {
                await lockEntity(tx, `account-profile:${userId}`);
              }
              for (const userId of applicantProfileIds) {
                await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${userId} FOR UPDATE`;
              }
            }
          }
        }
        await lockApplicationReview(tx, undo.payload.id);
        if (undo.payload.expectedUpdatedAt) {
          const current = await tx.tutorApplication.findUniqueOrThrow({
            where: { id: undo.payload.id },
          });
          if (
            current.updatedAt.toISOString() !== undo.payload.expectedUpdatedAt
          )
            staleConflict();
        }
        await tx.tutorApplication.update({
          where: {
            id: undo.payload.id,
            ...(undo.payload.expectedUpdatedAt
              ? { updatedAt: new Date(undo.payload.expectedUpdatedAt) }
              : {}),
          },
          data: { status: undo.payload.status },
        });
        await reconcileApplicationPrelocked(
          tx,
          undo.payload.id,
          applicantProfileIds,
        );
        return true;
      }
      case "tutee.status": {
        await lockEntity(tx, "program:period");
        await lockUsernameNamespace(tx);
        if (undo.payload.status !== "INACTIVE") {
          const survey = await tx.studentSurvey.findUnique({
            where: { tuteeId: undo.payload.id },
          });
          if (survey) await lockStudentRequestReview(tx, survey);
          else await lockLegacySignupReview(tx, undo.payload.id);
        }
        await lockEntity(tx, `tutee:${undo.payload.id}`);
        if (undo.payload.status !== "INACTIVE") {
          await assertStudentRequestAssignable(tx, undo.payload.id);
          await preserveHistoricalAcademics(tx, "TUTEE", undo.payload.id);
        }
        if (undo.payload.expectedUpdatedAt) {
          const updated = await tx.tutee.updateMany({
            where: {
              id: undo.payload.id,
              updatedAt: new Date(undo.payload.expectedUpdatedAt),
            },
            data: { status: undo.payload.status },
          });
          if (updated.count === 0) staleConflict();
        } else {
          await tx.tutee.update({
            where: { id: undo.payload.id },
            data: { status: undo.payload.status },
          });
        }
        return true;
      }
    }
  });
}
