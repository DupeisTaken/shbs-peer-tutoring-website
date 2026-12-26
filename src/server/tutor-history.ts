import { createHash } from "node:crypto";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { isHistoricalTutor } from "~/lib/historical-academics";
import { lockUsernameNamespace } from "./auth/username";
import { authenticateEmailAction } from "./auth/account-emails";
import { requireHistoryManager } from "./tutee-history";
import {
  inTransaction,
  lockEntity,
  type DomainDb,
  type TransactionDb,
} from "./transactions";
import {
  historyIdentitySnapshot,
  syncParticipantPerson,
} from "./person-identity";
import { findSchoolHoursTutorLinkConflict } from "./school-hours";

const id = z.string().min(1).max(128);
export const tutorHistoryPair = z.object({ tutorId: id, userId: id });
export const tutorHistoryLink = tutorHistoryPair.extend({
  fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  reason: z.string().trim().min(10).max(1000),
  acknowledged: z.literal(true),
  confirmPassword: z.string().max(1024).optional(),
});

/** Ownership is a separate read grant: never replace User.tutorId or mutate
 * roster names, status, academics, departure decisions or recorded service credit. */
export async function previewTutorHistoryInTransaction(
  tx: TransactionDb,
  input: z.infer<typeof tutorHistoryPair>,
) {
  const [record, user] = await Promise.all([
    tx.tutor.findUnique({
      where: { id: input.tutorId },
      include: {
        user: {
          select: { id: true, mergedIntoId: true, recoveryVoidedAt: true },
        },
        retainedOwner: {
          include: {
            user: {
              select: {
                id: true,
                name: true,
                email: true,
                mergedIntoId: true,
                recoveryVoidedAt: true,
              },
            },
          },
        },
        _count: {
          select: {
            sessions: true,
            meetingAttendances: true,
            adjustments: true,
          },
        },
      },
    }),
    tx.user.findUnique({
      where: { id: input.userId },
      omit: { passwordHash: false },
    }),
  ]);
  if (!record || !user)
    throw new TRPCError({ code: "NOT_FOUND", message: "HISTORY_NOT_FOUND" });
  if (!isHistoricalTutor(record))
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: "HISTORY_NOT_HISTORICAL",
    });
  if (
    user.mergedIntoId ||
    user.recoveryVoidedAt ||
    user.suspendedAt ||
    !user.passwordHash ||
    !user.emailVerifiedAt ||
    user.mustChangePassword
  )
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: "HISTORY_ACCOUNT_NOT_READY",
    });
  const liveDirectUser =
    record.user && !record.user.mergedIntoId && !record.user.recoveryVoidedAt
      ? record.user
      : null;
  const retainedUser = record.retainedOwner?.user ?? null;
  const previousOwner =
    retainedUser && !retainedUser.mergedIntoId && !retainedUser.recoveryVoidedAt
      ? {
          id: retainedUser.id,
          name: retainedUser.name,
          email: retainedUser.email,
        }
      : null;
  const identity = await historyIdentitySnapshot(
    tx,
    { kind: "TUTOR", id: record.id },
    user.id,
  );
  const currentConflict = !!liveDirectUser && liveDirectUser.id !== user.id;
  const conflict =
    (!!previousOwner && previousOwner.id !== user.id) || identity.conflict;
  const alreadyLinked =
    !currentConflict &&
    !conflict &&
    (liveDirectUser?.id === user.id || previousOwner?.id === user.id);
  const schoolHoursConflict =
    !alreadyLinked &&
    !currentConflict &&
    Boolean(
      await findSchoolHoursTutorLinkConflict(tx, {
        userId: user.id,
        tutorId: record.id,
      }),
    );
  // The revision prevents an A→B→A ownership change from reviving an old preview.
  const fingerprint = createHash("sha256")
    .update(
      JSON.stringify([
        record.id,
        record.updatedAt,
        record.status,
        record.user?.id,
        liveDirectUser?.id,
        record.retainedOwner?.userId,
        record.retainedOwner?.revision,
        record._count,
        user.id,
        user.profileVersion,
        user.tutorId,
        user.email,
        user.emailVerifiedAt,
        identity,
        schoolHoursConflict,
      ]),
    )
    .digest("hex");
  return {
    fingerprint,
    conflict,
    currentConflict,
    alreadyLinked,
    schoolHoursConflict,
    previousOwner,
    record: {
      id: record.id,
      name: record.englishName,
      status: record.status,
      counts: record._count,
    },
    account: { id: user.id, name: user.name, email: user.email },
  };
}

/** Locked writers reuse their enclosing transaction; standalone reads take a
 * RepeatableRead snapshot so ownership, sessions and identity cannot skew. */
export async function previewTutorHistory(
  db: DomainDb,
  input: z.infer<typeof tutorHistoryPair>,
) {
  return inTransaction(
    db,
    (tx) => previewTutorHistoryInTransaction(tx, input),
    { isolationLevel: "RepeatableRead" },
  );
}

/** Namespace → sorted account locks → Tutor matches signup and combine ordering.
 * Locking the original row also fences status edits and current-login assignment. */
export async function linkTutorHistory(
  db: DomainDb,
  actorId: string,
  input: z.infer<typeof tutorHistoryLink>,
  options?: { skipLock?: boolean },
) {
  return inTransaction(db, async (tx) => {
    if (!options?.skipLock) {
      await lockUsernameNamespace(tx);
      const accountIds = [...new Set([actorId, input.userId])].sort();
      for (const accountId of accountIds)
        await lockEntity(tx, `account-profile:${accountId}`);
      for (const accountId of accountIds)
        await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${accountId} FOR UPDATE`;
      await tx.$queryRaw`SELECT id FROM "Tutor" WHERE id = ${input.tutorId} FOR UPDATE`;
    }
    const actor = await requireHistoryManager(tx, actorId);
    const preview = await previewTutorHistoryInTransaction(tx, input);
    if (preview.fingerprint !== input.fingerprint)
      throw new TRPCError({ code: "CONFLICT", message: "HISTORY_STALE" });
    if (preview.currentConflict)
      throw new TRPCError({ code: "CONFLICT", message: "HISTORY_USE_MERGE" });
    if (preview.alreadyLinked) return { ok: true };
    if (preview.schoolHoursConflict)
      throw new TRPCError({
        code: "CONFLICT",
        message: "HISTORY_SCHOOL_HOURS_CONFLICT",
      });
    if (preview.conflict) {
      if (!["ADMIN", "HEAD"].includes(actor.role))
        throw new TRPCError({
          code: "FORBIDDEN",
          message: "HISTORY_HEAD_REQUIRED",
        });
      await authenticateEmailAction(tx, actorId, input.confirmPassword ?? "", {
        skipLock: true,
      });
    }
    await tx.tutorProfileOwnership.upsert({
      where: { tutorId: input.tutorId },
      create: { tutorId: input.tutorId, userId: input.userId },
      update: { userId: input.userId, revision: { increment: 1 } },
    });
    await syncParticipantPerson(
      tx,
      "TUTOR",
      input.tutorId,
      input.userId,
      preview.conflict,
    );
    await tx.auditLog.create({
      data: {
        userId: actorId,
        userName: actor.name ?? actor.username ?? null,
        entity: "Tutor",
        entityId: input.tutorId,
        operation: "tutorHistory.link",
        kind: "ACTION",
        action: "Linked historical tutor records",
        details: {
          targetUserId: input.userId,
          previousOwnerId: preview.previousOwner?.id ?? null,
          reason: input.reason,
          source: "STAFF",
          record: preview.record,
          fingerprint: preview.fingerprint,
        },
      },
    });
    return { ok: true };
  });
}
