import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { notificationInAppEvent } from "~/lib/notification-details";
import {
  activeManagementActor,
  cuid,
  optionalReason,
} from "~/server/admin/management-helpers";
import type { AdminSession } from "~/server/admin/tutor-roster";
import { recordAudit } from "~/server/audit/log";
import { lockUsernameNamespace } from "~/server/auth/username";
import { finalizeDueOptOuts } from "~/server/discipline/removal";
import { preserveHistoricalAcademics } from "~/server/historical-academics";
import { notifyUsers } from "~/server/notifications/create";
import {
  lockLegacySignupReview,
  lockStudentRequestReview,
} from "~/server/request-invalidity";
import { assertStudentRequestAssignable } from "~/server/student-request-state";
import {
  inTransaction,
  lockEntity,
  type DomainDb,
} from "~/server/transactions";
import { orNullOnNotFound } from "./shared";

/**
 * Two lists for the combined page: `pendingOptOuts` (relayed opt-outs still in their recall
 * window — an admin can cancel them, or they auto-approve) and `finalized` (tutees currently
 * removed: opted-out or discipline-removed, each reinstatable). Finalizes any due opt-outs first
 * so the page reflects auto-approvals lazily (no scheduler).
 */
export async function listTuteeRemovalRequests(
  db: DomainDb,
  maskManagementData: boolean,
) {
  const isViewer = maskManagementData;
  await finalizeDueOptOuts(db);
  const [pending, finalized] = await Promise.all([
    db.tuteeRemovalRequest.findMany({
      where: { kind: "VOLUNTARY", state: "PENDING" },
      orderBy: { createdAt: "asc" },
      select: {
        id: true,
        reason: true,
        createdAt: true,
        eligibleAt: true,
        pairingId: true,
        requestedByTutorId: true,
        tutee: { select: { id: true, englishName: true } },
      },
    }),
    db.tuteeRemovalRequest.findMany({
      where: { state: "APPROVED", tutee: { is: { status: "INACTIVE" } } },
      orderBy: { resolvedAt: "desc" },
      select: {
        id: true,
        kind: true,
        reason: true,
        resolvedAt: true,
        removedPeriodKey: true,
        requestedByTutorId: true,
        tutee: { select: { id: true, englishName: true } },
      },
    }),
  ]);

  // Resolve tutor names + pairing subjects in batch (requests store scalar ids).
  const tutorIds = [
    ...new Set(
      [...pending, ...finalized]
        .map((r) => r.requestedByTutorId)
        .filter(Boolean) as string[],
    ),
  ];
  const pairingIds = [
    ...new Set(pending.map((r) => r.pairingId).filter(Boolean) as string[]),
  ];
  const [tutors, pairings] = await Promise.all([
    tutorIds.length
      ? db.tutor.findMany({
          where: { id: { in: tutorIds } },
          select: { id: true, englishName: true },
        })
      : Promise.resolve([]),
    pairingIds.length
      ? db.pairing.findMany({
          where: { id: { in: pairingIds } },
          select: { id: true, subject: true },
        })
      : Promise.resolve([]),
  ]);
  const tutorName = new Map(tutors.map((t) => [t.id, t.englishName]));
  const subject = new Map(pairings.map((p) => [p.id, p.subject]));

  return {
    pendingOptOuts: pending.map((r) => ({
      id: r.id,
      // Withhold the removal reason free-text from VIEWER.
      reason: isViewer ? null : r.reason,
      createdAt: r.createdAt,
      eligibleAt: r.eligibleAt,
      tutee: r.tutee,
      tutorName: r.requestedByTutorId
        ? (tutorName.get(r.requestedByTutorId) ?? null)
        : null,
      subject: r.pairingId ? (subject.get(r.pairingId) ?? null) : null,
    })),
    finalized: finalized.map((r) => ({
      id: r.id,
      kind: r.kind,
      reason: isViewer ? null : r.reason,
      resolvedAt: r.resolvedAt,
      period: r.removedPeriodKey,
      tutee: r.tutee,
      tutorName: r.requestedByTutorId
        ? (tutorName.get(r.requestedByTutorId) ?? null)
        : null,
    })),
  };
}

export const cancelTuteeOptOutInput = z.object({
  requestId: cuid,
  reason: optionalReason,
});

export type CancelTuteeOptOutInput = z.infer<typeof cancelTuteeOptOutInput>;

/**
 * Cancel an in-flight opt-out during its recall window (admin override; the tutor can also
 * recall). Closes the request as DENIED — the tutee stays active. Notifies the relaying tutor.
 */
export async function cancelTuteeOptOut(
  db: DomainDb,
  session: AdminSession,
  input: CancelTuteeOptOutInput,
) {
  return inTransaction(db, async (tx) => {
    // Canonical order: program:period -> username-namespace -> actor FOR SHARE -> tutee:<id>.
    // Recheck actor authority before reading domain rows to prevent revoked-actor writes and existence oracles.
    await lockEntity(tx, "program:period");
    await lockUsernameNamespace(tx);
    await activeManagementActor(tx, session.user.id);
    const initial = await orNullOnNotFound(
      tx.tuteeRemovalRequest.findUniqueOrThrow({
        where: { id: input.requestId },
        select: { id: true, tuteeId: true },
      }),
    );
    if (!initial) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: "Removal request not found.",
      });
    }
    await lockEntity(tx, `tutee:${initial.tuteeId}`);
    const req = await orNullOnNotFound(
      tx.tuteeRemovalRequest.findUniqueOrThrow({
        where: { id: input.requestId },
        select: {
          id: true,
          state: true,
          kind: true,
          requestedByTutorId: true,
          tutee: { select: { englishName: true } },
        },
      }),
    );
    if (!req) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: "Removal request not found.",
      });
    }
    if (req.state !== "PENDING" || req.kind !== "VOLUNTARY") {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "There is no active withdrawal request to cancel.",
      });
    }
    const cancelled = await tx.tuteeRemovalRequest.updateMany({
      where: { id: req.id, kind: "VOLUNTARY", state: "PENDING" },
      data: {
        state: "DENIED",
        resolvedAt: new Date(),
        resolvedById: session.user.id,
        resolvedByName: session.user.name,
      },
    });
    if (cancelled.count !== 1) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "There is no active withdrawal request to cancel.",
      });
    }
    if (req.requestedByTutorId) {
      const tutor = await tx.tutor.findUnique({
        where: { id: req.requestedByTutorId },
        select: { user: { select: { id: true } } },
      });
      if (tutor?.user?.id) {
        await notifyUsers(
          [tutor.user.id],
          {
            ...notificationInAppEvent("tutee_optout_cancelled", undefined, {
              en: `Management cancelled the withdrawal request for tutee ${req.tutee.englishName}.`,
              zh: `管理人员已取消学习伙伴 ${req.tutee.englishName} 的退出申请。`,
            }),
            title: "Tutee withdrawal cancelled",
            body: `An admin cancelled the withdrawal for ${req.tutee.englishName}.`,
            link: "/dashboard",
          },
          tx,
        );
      }
    }
    await recordAudit(
      {
        userId: session.user.id,
        userName: session.user.name,
        action: `Cancelled opt-out for ${req.tutee.englishName}`,
        entity: "TuteeRemovalRequest",
        entityId: req.id,
        reason: input.reason,
      },
      tx,
    );
    return { ok: true };
  });
}

export const reinstateTuteeInput = z.object({
  requestId: cuid,
  reason: optionalReason,
});

export type ReinstateTuteeInput = z.infer<typeof reinstateTuteeInput>;

/**
 * Reinstate a removed tutee (opted-out or discipline-removed): set them ACTIVE again and mark
 * the removal REINSTATED, which lifts any same-quarter re-signup flag. Pairings are NOT
 * restored automatically — reassign on /admin/requests.
 */
export async function reinstateTutee(
  db: DomainDb,
  session: AdminSession,
  input: ReinstateTuteeInput,
) {
  return inTransaction(db, async (tx) => {
    // Canonical order: program:period -> username-namespace -> actor FOR SHARE
    // -> signup review lock (student-survey:<email> / legacy tutee:<id>) -> tutee:<id>.
    await lockEntity(tx, "program:period");
    await lockUsernameNamespace(tx);
    await activeManagementActor(tx, session.user.id);
    const initial = await orNullOnNotFound(
      tx.tuteeRemovalRequest.findUniqueOrThrow({
        where: { id: input.requestId },
        select: { id: true, tuteeId: true },
      }),
    );
    if (!initial) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: "Removal request not found.",
      });
    }
    const survey = await tx.studentSurvey.findUnique({
      where: { tuteeId: initial.tuteeId },
      select: { id: true, email: true },
    });
    if (survey) await lockStudentRequestReview(tx, survey);
    else await lockLegacySignupReview(tx, initial.tuteeId);
    await lockEntity(tx, `tutee:${initial.tuteeId}`);
    const req = await orNullOnNotFound(
      tx.tuteeRemovalRequest.findUniqueOrThrow({
        where: { id: input.requestId },
        select: {
          id: true,
          state: true,
          tuteeId: true,
          tutee: { select: { englishName: true, status: true } },
        },
      }),
    );
    if (!req) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: "Removal request not found.",
      });
    }
    if (req.state !== "APPROVED") {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "This removal isn't in effect.",
      });
    }
    if (req.tutee.status !== "INACTIVE") {
      throw new TRPCError({
        code: "CONFLICT",
        message: "This tutee is not inactive and cannot be reinstated.",
      });
    }
    await assertStudentRequestAssignable(tx, req.tuteeId);
    await preserveHistoricalAcademics(tx, "TUTEE", req.tuteeId);
    const transitioned = await tx.tuteeRemovalRequest.updateMany({
      where: { id: req.id, state: "APPROVED" },
      data: {
        state: "REINSTATED",
        resolvedAt: new Date(),
        resolvedById: session.user.id,
        resolvedByName: session.user.name,
      },
    });
    if (transitioned.count !== 1) {
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "This removal isn't in effect.",
      });
    }
    const reactivated = await tx.tutee.updateMany({
      where: { id: req.tuteeId, status: "INACTIVE" },
      data: { status: "PENDING" },
    });
    if (reactivated.count !== 1) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "This tutee is not inactive and cannot be reinstated.",
      });
    }
    await recordAudit(
      {
        userId: session.user.id,
        userName: session.user.name,
        action: `Reinstated ${req.tutee.englishName}`,
        entity: "TuteeRemovalRequest",
        entityId: req.id,
        reason: input.reason,
      },
      tx,
    );
    return { ok: true };
  });
}
