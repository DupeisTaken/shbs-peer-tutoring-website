import { TRPCError } from "@trpc/server";
import { planCardAppealDecision } from "~/lib/discipline";
import { notificationInAppEvent } from "~/lib/notification-details";
import { notificationCard } from "~/lib/notification-facts";
import { programDateKey } from "~/lib/program-time";
import { safeAuditSnapshot } from "~/server/audit/evidence";
import { lockUsernameNamespace } from "~/server/auth/username-namespace";
import { syncPunishmentRemoval } from "~/server/discipline/removal";
import { notifyAdmins, notifyUsers } from "~/server/notifications/create";
import { executionParticipantId } from "~/server/participant-execution";
import { findDatabaseErrorCode } from "~/server/pg-errors";
import { lockPolicy, requirePolicy } from "~/server/policy-acceptance";
import { assertFeatureEnabled } from "~/server/program/features";
import { getProgramTimeZone } from "~/server/program/time-zone";
import { getProgramTimingSettings } from "~/server/program/timing-settings";
import { lockCorrectionAssignments } from "~/server/recovery/adapters/correction-state";
import { participantOwnerIds } from "~/server/recovery/adapters/participant";
import {
  lockTuteeReviewsInOrder,
  resolveActivePairingCoTuteeIds,
} from "~/server/request-review";
import { ownedStudentIds } from "~/server/student-ownership";
import { inTransaction, lockEntity, type DomainDb } from "~/server/transactions";
import { appealDeadline, shiftDateKey } from "./calendar";

export function submitCardAppeal(
  db: DomainDb,
  actorUserId: string,
  input: { cardId: string; body: string },
) {
  return inTransaction(db, async (tx) => {
    await lockEntity(tx, "program:period");
    await lockUsernameNamespace(tx);
    await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${actorUserId} FOR SHARE`;
    await assertFeatureEnabled(tx, "DISCIPLINE");
    const actor = await tx.user.findUnique({
      where: { id: actorUserId },
      select: {
        role: true,
        suspendedAt: true,
        mergedIntoId: true,
        recoveryVoidedAt: true,
        tuteeMember: true,
        schoolDeparture: { select: { reason: true } },
      },
    });
    if (
      !actor ||
      actor.role === "VIEWER" ||
      actor.suspendedAt ||
      actor.mergedIntoId ||
      actor.recoveryVoidedAt ||
      (!actor.tuteeMember && !actor.schoolDeparture?.reason)
    )
      throw new TRPCError({ code: "FORBIDDEN" });
    const initialOwned = await ownedStudentIds(tx, actorUserId);
    const initialCard = await tx.disciplinaryCard.findUnique({
      where: { id: input.cardId },
      select: { id: true, tuteeId: true },
    });
    if (!initialCard || !initialOwned.includes(initialCard.tuteeId))
      throw new TRPCError({ code: "FORBIDDEN" });
    if (!actor.schoolDeparture?.reason) {
      await lockPolicy(tx, "tutee-policy");
      await requirePolicy(tx, actorUserId, "tutee-policy");
    }
    await lockEntity(tx, `tutee:${initialCard.tuteeId}`);
    const owned = await ownedStudentIds(tx, actorUserId);
    const card = await tx.disciplinaryCard.findUnique({
      where: { id: input.cardId },
    });
    if (!card || !owned.includes(card.tuteeId))
      throw new TRPCError({ code: "FORBIDDEN" });
    if (card.reviewStatus === "INVALID")
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: "This card has already been invalidated.",
      });
    const timing = await getProgramTimingSettings(tx);
    const timeZone = await getProgramTimeZone(tx);
    const cardDateKey = programDateKey(card.createdAt, timeZone);
    const calendar = await tx.schoolCalendarDay.findMany({
      where: {
        date: { gte: cardDateKey, lte: shiftDateKey(cardDateKey, 366) },
      },
    });
    if (
      appealDeadline(
        card.createdAt,
        calendar,
        timeZone,
        timing.cardAppealWindowSchoolDays,
      ) < new Date()
    )
      throw new TRPCError({
        code: "BAD_REQUEST",
        message:
          timing.cardAppealWindowSchoolDays === 5
            ? "The five-school-day appeal window has ended. Contact the team."
            : `The ${timing.cardAppealWindowSchoolDays}-school-day appeal window has ended. Contact the team.`,
      });
    const existing = await tx.studentAppeal.findFirst({
      where: { cardId: card.id },
      select: { id: true },
    });
    if (existing)
      throw new TRPCError({
        code: "CONFLICT",
        message: "This card already has an appeal.",
      });
    try {
      await tx.studentAppeal.create({
        data: { studentId: card.tuteeId, ...input },
      });
    } catch (error) {
      if (
        typeof error === "object" &&
        error !== null &&
        "code" in error &&
        error.code === "P2002"
      ) {
        throw new TRPCError({
          code: "CONFLICT",
          message: "This card already has an appeal.",
        });
      }
      throw error;
    }
    const tutee = await tx.tutee.findUniqueOrThrow({
      where: { id: card.tuteeId },
      select: { englishName: true },
    });
    await notifyAdmins(
      {
        ...notificationInAppEvent("tutee_card_appeal", undefined, {
          en: `Tutee ${tutee.englishName} appealed the ${notificationCard(card.color, "en")} issued on ${cardDateKey}. Awaiting review.`,
          zh: `学习伙伴 ${tutee.englishName} 对 ${cardDateKey} 发出的${notificationCard(card.color, "zh")}提出申诉，待审核。`,
        }),
        title: "Tutee card appeal",
        link: "/admin/student-support",
      },
      undefined,
      tx,
    );
    return { ok: true };
  });
}

export function listCardAppeals(
  db: DomainDb,
  input: { page: number; state: "PENDING" | "RESOLVED" },
) {
  return inTransaction(
    db,
    async (tx) => {
      const where =
        input.state === "PENDING"
          ? { state: "PENDING" }
          : { state: { in: ["UPHELD", "REJECTED"] } };
      const [rows, total] = await Promise.all([
        tx.studentAppeal.findMany({
          where,
          orderBy: [{ createdAt: "desc" }, { id: "desc" }],
          take: 20,
          skip: input.page * 20,
        }),
        tx.studentAppeal.count({ where }),
      ]);
      const [students, cards] = await Promise.all([
        rows.length
          ? tx.tutee.findMany({
              where: { id: { in: rows.map((r) => r.studentId) } },
              select: { id: true, englishName: true },
            })
          : Promise.resolve([]),
        rows.length
          ? tx.disciplinaryCard.findMany({
              where: { id: { in: rows.map((r) => r.cardId) } },
              select: { id: true, reason: true },
            })
          : Promise.resolve([]),
      ]);
      const studentById = new Map(students.map((s) => [s.id, s.englishName]));
      const cardReasonById = new Map(cards.map((c) => [c.id, c.reason]));
      return {
        rows: rows.map((r) => ({
          ...r,
          studentName: studentById.get(r.studentId) ?? "Deleted tutee",
          cardReason: cardReasonById.get(r.cardId),
        })),
        total,
      };
    },
    { isolationLevel: "RepeatableRead" },
  );
}

export function decideCardAppeal(
  db: DomainDb,
  actorUserId: string,
  input: {
    id: string;
    overturn: boolean;
    reason: string;
    expectedUpdatedAt: Date;
  },
) {
  return inTransaction(db, async (tx) => {
    const readActor = () =>
      tx.user.findUnique({
        where: { id: actorUserId },
        select: {
          name: true,
          username: true,
          role: true,
          suspendedAt: true,
          mergedIntoId: true,
          recoveryVoidedAt: true,
        },
      });
    const isActiveAdminActor = (
      candidate: Awaited<ReturnType<typeof readActor>>,
    ): candidate is NonNullable<Awaited<ReturnType<typeof readActor>>> =>
      Boolean(
        candidate &&
          ["HEAD", "ADMIN"].includes(candidate.role) &&
          !candidate.suspendedAt &&
          !candidate.mergedIntoId &&
          !candidate.recoveryVoidedAt,
      );
    // Recovery and ordinary card review take the period fence before card
    // rows. Appeal decisions must not hold a card while waiting for it.
    await lockEntity(tx, "program:period");
    // Acquire username namespace before assignment/profile/tutee locks so
    // syncPunishmentRemoval -> captureCheckpoint cannot invert lock order or
    // upgrade the acting reviewer from FOR SHARE to FOR UPDATE.
    await lockUsernameNamespace(tx);
    // Verify caller admin authority BEFORE querying studentAppeal so revoked or
    // non-admin callers cannot probe appeal existence or acquire target locks.
    const precheckActor = await readActor();
    if (!isActiveAdminActor(precheckActor)) {
      throw new TRPCError({ code: "FORBIDDEN" });
    }
    const findAppeal = async (id: string) => {
      if (typeof tx.studentAppeal?.findUnique === "function") {
        return tx.studentAppeal.findUnique({ where: { id } });
      }
      try {
        return await tx.studentAppeal.findUniqueOrThrow({ where: { id } });
      } catch (error) {
        if (findDatabaseErrorCode(error, ["P2025"]) !== null) return null;
        throw error;
      }
    };
    const appeal = await findAppeal(input.id);
    let overturnTuteeIds: string[] = [];
    let targetOwnerIds: string[] = [];
    if (input.overturn && appeal) {
      const executionId = await executionParticipantId(
        tx,
        "TUTEE",
        appeal.studentId,
      );
      overturnTuteeIds = [...new Set([appeal.studentId, executionId])].sort();
      const owners = new Set<string>();
      for (const tuteeId of overturnTuteeIds) {
        for (const ownerId of await participantOwnerIds(tx, "TUTEE", tuteeId))
          owners.add(ownerId);
      }
      targetOwnerIds = [...owners].sort();
    }
    for (const ownerId of targetOwnerIds) {
      await lockEntity(tx, `account-profile:${ownerId}`);
    }
    const targetOwnerSet = new Set(targetOwnerIds);
    for (const userId of [
      ...new Set([actorUserId, ...targetOwnerIds]),
    ].sort()) {
      if (targetOwnerSet.has(userId)) {
        await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${userId} FOR UPDATE`;
      } else {
        await tx.$queryRaw`SELECT id FROM "User" WHERE id = ${userId} FOR SHARE`;
      }
    }
    const actor = await readActor();
    if (!isActiveAdminActor(actor)) throw new TRPCError({ code: "FORBIDDEN" });
    await assertFeatureEnabled(tx, "DISCIPLINE");
    if (!appeal) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: "Appeal not found.",
      });
    }
    if (input.overturn) {
      await lockCorrectionAssignments(tx);
      const coTuteeIds = await resolveActivePairingCoTuteeIds(
        tx,
        overturnTuteeIds,
      );
      await lockTuteeReviewsInOrder(tx, [...overturnTuteeIds, ...coTuteeIds]);
    } else {
      await lockEntity(tx, `tutee:${appeal.studentId}`);
    }
    const liveAppeal = await findAppeal(input.id);
    if (!liveAppeal) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: "Appeal not found.",
      });
    }
    if (
      liveAppeal.state !== "PENDING" ||
      liveAppeal.updatedAt.getTime() !== input.expectedUpdatedAt.getTime()
    ) {
      throw new TRPCError({
        code: "CONFLICT",
        message: "This appeal was already reviewed. Refresh the page.",
      });
    }
    const before =
      typeof tx.disciplinaryCard?.findUnique === "function"
        ? await tx.disciplinaryCard.findUnique({
            where: { id: liveAppeal.cardId },
          })
        : await tx.disciplinaryCard.findUniqueOrThrow({
            where: { id: liveAppeal.cardId },
          });
    if (!before) {
      throw new TRPCError({
        code: "NOT_FOUND",
        message: "Disciplinary card not found.",
      });
    }
    const plan = planCardAppealDecision(
      before.reviewStatus,
      input.overturn,
      before.reviewedById,
    );
    if (!plan.allowed) {
      throw new TRPCError({
        code: plan.code,
        message: plan.message,
      });
    }
    const updated = await tx.studentAppeal.updateMany({
      where: {
        id: input.id,
        state: "PENDING",
        updatedAt: input.expectedUpdatedAt,
      },
      data: {
        state: plan.nextAppealState,
        decision: input.reason,
        decidedById: actorUserId,
      },
    });
    if (!updated.count)
      throw new TRPCError({
        code: "CONFLICT",
        message: "This appeal was already reviewed. Refresh the page.",
      });
    if (plan.shouldInvalidateCard) {
      const { withAutomaticRecoveryCheckpoint } =
        await import("~/server/recovery/checkpoint");
      await withAutomaticRecoveryCheckpoint(
        tx,
        { adapter: "CARD", sourceId: before.id },
        { id: actorUserId },
        async () => {
          await tx.disciplinaryCard.update({
            where: { id: appeal.cardId },
            data: {
              reviewStatus: "INVALID",
              reviewNote: input.reason,
              reviewedAt: new Date(),
              reviewedById: actorUserId,
            },
          });
          await syncPunishmentRemoval(tx, appeal.studentId, {
            prelockedProfiles: true,
          });
        },
        { allowedRoles: ["ADMIN", "HEAD"], prelockedProfiles: true },
      );
    } else if (plan.shouldRecordStaffReview) {
      // Stamp staff review provenance on an unreviewed VALID card (such as an
      // auto-issued excuse red card) when Admin/Head rejects its appeal, without
      // altering reviewStatus or clobbering any prior review metadata (#1426).
      const stamped = await tx.disciplinaryCard.updateMany({
        where: {
          id: appeal.cardId,
          reviewStatus: "VALID",
          reviewedById: null,
        },
        data: {
          reviewedById: actorUserId,
          reviewedAt: before.reviewedAt ?? new Date(),
          reviewNote: before.reviewNote ?? input.reason,
        },
      });
      if (!stamped.count) {
        throw new TRPCError({
          code: "CONFLICT",
          message:
            "This disciplinary card changed while reviewing the appeal. Refresh the page.",
        });
      }
    }
    await tx.auditLog.create({
      data: {
        userId: actorUserId,
        userName: actor.name ?? actor.username ?? null,
        operation: "student.decideAppeal",
        entity: "StudentAppeal",
        entityId: appeal.id,
        action: plan.auditAction,
        details: {
          before: safeAuditSnapshot(before, "DisciplinaryCard"),
          appeal: safeAuditSnapshot(
            {
              ...appeal,
              state: plan.nextAppealState,
              decision: input.reason,
              decidedById: actorUserId,
            },
            "StudentAppeal",
          ),
          overturn: input.overturn,
          ...(plan.cardAlreadyInvalid ? { cardAlreadyInvalid: true } : {}),
        },
      },
    });
    const historyOwner = await tx.studentProfileOwnership.findUnique({
      where: { tuteeId: appeal.studentId },
    });
    const owner = await tx.user.findUnique({
      where: historyOwner
        ? { id: historyOwner.userId }
        : { studentId: appeal.studentId },
    });
    if (owner) {
      const cardDate = programDateKey(
        before.createdAt,
        await getProgramTimeZone(tx),
      );
      const noticeCopy =
        plan.noticeKind === "already_invalid"
          ? {
              en: `Your appeal of the ${notificationCard(before.color, "en")} from ${cardDate} was approved. The card was already invalidated and did not change.`,
              zh: `你对 ${cardDate} ${notificationCard(before.color, "zh")}的申诉已通过；该卡此前已作废，状态未更改。`,
            }
          : plan.noticeKind === "upheld_invalidated"
            ? {
                en: `Your appeal of the ${notificationCard(before.color, "en")} from ${cardDate} was approved and the card was removed.`,
                zh: `你对 ${cardDate} ${notificationCard(before.color, "zh")}的申诉已通过，该卡已撤销。`,
              }
            : {
                en: `Your appeal of the ${notificationCard(before.color, "en")} from ${cardDate} was declined and the card stays active.`,
                zh: `你对 ${cardDate} ${notificationCard(before.color, "zh")}的申诉未通过，该卡仍然有效。`,
              };
      await notifyUsers(
        [owner.id],
        {
          ...notificationInAppEvent(
            "tutee_appeal_reviewed",
            undefined,
            noticeCopy,
          ),
          title: "Your appeal was reviewed",
          link: "/student?view=support",
        },
        tx,
      );
    }
    return { ok: true };
  });
}
