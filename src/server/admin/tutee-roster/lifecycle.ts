import { TRPCError } from "@trpc/server";
import { z } from "zod";
import {
  activeManagementActor,
  cuid,
  optionalReason,
  TUTEE_STATUS,
} from "~/server/admin/management-helpers";
import type { AdminSession } from "~/server/admin/tutor-roster";
import { recordAudit } from "~/server/audit/log";
import { lockUsernameNamespace } from "~/server/auth/username";
import { expectedUpdatedAt, staleConflict } from "~/server/concurrency";
import { preserveHistoricalAcademics } from "~/server/historical-academics";
import {
  releaseDisbandedPairingReservations,
  supersededPairingIds,
} from "~/server/participant-execution";
import { findDatabaseErrorCode } from "~/server/pg-errors";
import { lockCatalogue } from "~/server/qualifications";
import { assertTuteeInvalidityCleared } from "~/server/request-invalidity";
import {
  invalidateSessionPlansForPairings,
  lockSessionPlanning,
} from "~/server/session-planning";
import { assertNoPublishedTuteeDeletion } from "~/server/session-planning/deletion-guards";
import { assertHeadDiscretionarySignupChange } from "~/server/student-signup-management";
import {
  assertStudentRequestAssignable,
  lockStudentRequestsInCanonicalOrder,
} from "~/server/student-request-state";
import {
  inTransaction,
  lockEntity,
  type DomainDb,
} from "~/server/transactions";
import { orNullOnNotFound } from "./shared";

export const setTuteeStatusInput = z.object({
  id: cuid,
  status: z.enum(TUTEE_STATUS),
  expectedUpdatedAt,
});

export type SetTuteeStatusInput = z.infer<typeof setTuteeStatusInput>;

/** Quick status change (e.g. approve a PENDING signup → ACTIVE). */
export async function setTuteeStatus(
  db: DomainDb,
  session: AdminSession,
  input: SetTuteeStatusInput,
) {
  return inTransaction(db, async (tx) => {
    const { withParticipantLifecycleCheckpoint } =
      await import("~/server/recovery/checkpoint");
    return withParticipantLifecycleCheckpoint(
      tx,
      {
        adapter: "PARTICIPANT_TUTEE",
        sourceId: input.id,
        status: input.status,
      },
      session.user,
      async () => {
        // Keep status, current roster removal and audit atomic; historical assignments survive.
        await lockEntity(tx, "program:period");
        const actor = await activeManagementActor(tx, session.user.id, false, {
          prelocked: true,
        });
        await lockCatalogue(tx);
        await lockSessionPlanning(tx);
        // Acquire student-survey:* -> tutee:* / Tutee FOR UPDATE in canonical order even
        // on same-status saves where withParticipantLifecycleCheckpoint skips lockParticipantDomain.
        await lockStudentRequestsInCanonicalOrder(tx, [input.id]);
        await assertHeadDiscretionarySignupChange(
          tx,
          session.user.id,
          "admin.setTuteeStatus",
          input,
        );
        if (input.status !== "INACTIVE")
          await assertStudentRequestAssignable(tx, input.id, undefined, {
            prelocked: true,
          });
        const prev = await orNullOnNotFound(
          tx.tutee.findUniqueOrThrow({
            where: { id: input.id },
            select: { status: true, englishName: true },
          }),
        );
        if (!prev) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Tutee not found.",
          });
        }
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
            await releaseDisbandedPairingReservations(tx, affectedPairingIds);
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
              userName: actor.name ?? actor.username ?? session.user.name,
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
  });
}

export const deleteTuteeInput = z.object({
  id: cuid,
  reason: optionalReason,
});

export type DeleteTuteeInput = z.infer<typeof deleteTuteeInput>;

export function deleteTutee(
  db: DomainDb,
  session: AdminSession,
  input: DeleteTuteeInput,
) {
  return inTransaction(db, async (tx) => {
    await lockEntity(tx, "program:period");
    await lockUsernameNamespace(tx);
    await activeManagementActor(tx, session.user.id);
    await lockCatalogue(tx);
    await lockSessionPlanning(tx);
    await assertTuteeInvalidityCleared(tx, input.id);
    await lockEntity(tx, `tutee:${input.id}`);
    await assertHeadDiscretionarySignupChange(
      tx,
      session.user.id,
      "admin.deleteTutee",
      input,
    );
    const existing = await tx.tutee.findUnique({
      where: { id: input.id },
      select: { id: true },
    });
    if (!existing) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: "Tutee not found.",
      });
    }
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
    const deleted = await (async () => {
      try {
        return await tx.tutee.delete({ where: { id: input.id } });
      } catch (error) {
        if (findDatabaseErrorCode(error, ["P2025"]) !== null) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Tutee not found.",
            cause: error,
          });
        }
        throw error;
      }
    })();
    await recordAudit(
      {
        userId: session.user.id,
        userName: session.user.name,
        role: session.role,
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
  });
}
