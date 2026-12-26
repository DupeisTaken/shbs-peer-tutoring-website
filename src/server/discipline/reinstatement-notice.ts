import { notificationInAppEvent } from "~/lib/notification-details";
import { REDS_FOR_REMOVAL, standingFromCounts } from "~/lib/discipline";
import { recordDomainAudit } from "~/server/audit/evidence";
import { notifyAdmins, notifyUsers } from "~/server/notifications/core";
import { isImportedProgramRecord } from "~/server/imported-records";
import {
  executionParticipantId,
  executionSourceIds,
} from "~/server/participant-execution";
import { notificationTuteeRecipients } from "~/server/session-planning/notification-recipients";
import type { TransactionDb } from "~/server/transactions";
import { canReinstatePunishmentRemoval } from "./punishment-restoration";

/**
 * Lock-free notification and audit hook for non-Admin/Head excuse-card revocations
 * (e.g., tutor marking `TUTOR_ABSENT` or `PRESENT`, tutee cancelling an excuse, or
 * session-planning cancellations/reschedules). When invalidating an automatic excuse
 * red card drops an `INACTIVE` punishment-removed tutee below `REDS_FOR_REMOVAL` and
 * their removal is eligible for reinstatement, alert management (`/admin/tutee-requests`)
 * and the tutee (`/student?view=support`) instead of silently stranding the tutee or
 * bypassing Admin/Head reinstatement authority.
 */
export async function notifyPunishmentRemovalReinstatementReview(
  tx: TransactionDb,
  params: {
    tuteeId: string;
    reason: string;
  },
): Promise<boolean> {
  if (
    typeof tx.tutee?.findUnique !== "function" ||
    typeof tx.tuteeRemovalRequest?.findFirst !== "function" ||
    typeof tx.disciplinaryCard?.groupBy !== "function"
  ) {
    return false;
  }

  const canonicalTuteeId = await executionParticipantId(
    tx,
    "TUTEE",
    params.tuteeId,
  );
  const tutee = await tx.tutee.findUnique({
    where: { id: canonicalTuteeId },
    select: { id: true, status: true, englishName: true },
  });
  if (tutee?.status !== "INACTIVE") {
    return false;
  }

  const removal = await tx.tuteeRemovalRequest.findFirst({
    where: { tuteeId: canonicalTuteeId, kind: "PUNISHMENT", state: "APPROVED" },
    orderBy: { resolvedAt: "desc" },
  });
  if (!removal) {
    return false;
  }
  if (
    typeof tx.importedRecordProvenance?.findFirst === "function" &&
    (await isImportedProgramRecord(tx, "TuteeRemovalRequest", removal.id))
  ) {
    return false;
  }

  const sourceIds = await executionSourceIds(tx, "TUTEE", canonicalTuteeId);
  const valid = await tx.disciplinaryCard.groupBy({
    by: ["color"],
    where: {
      tuteeId: { in: sourceIds },
      reviewStatus: "VALID",
    },
    _count: { _all: true },
  });
  const standing = standingFromCounts({
    validYellow: valid.find((row) => row.color === "YELLOW")?._count._all ?? 0,
    validRed: valid.find((row) => row.color === "RED")?._count._all ?? 0,
    pendingYellow: 0,
    pendingRed: 0,
  });
  if (standing.removalPending) {
    return false;
  }

  if (!(await canReinstatePunishmentRemoval(tx, tutee, removal))) {
    return false;
  }

  const reasonDetail = params.reason.trim() || "Excuse red card invalidated.";
  if (
    typeof tx.user?.findMany === "function" &&
    typeof tx.notification?.createMany === "function"
  ) {
    await notifyAdmins(
      {
        ...notificationInAppEvent("tutee_removed", undefined, {
          en: `${tutee.englishName}'s automatic excuse red card was invalidated (${reasonDetail}). Valid red cards dropped to ${standing.effectiveReds}/${REDS_FOR_REMOVAL}, while the tutee remains inactive from automatic removal. Review reinstatement on Tutee Requests.`,
          zh: `学习伙伴 ${tutee.englishName} 的自动请假红牌已作废（${reasonDetail}）。当前有效红牌数降至 ${standing.effectiveReds}/${REDS_FOR_REMOVAL}，但该学习伙伴仍处于自动移除后的停用状态，请前往学习伙伴申请页面审核是否恢复参与资格。`,
        }),
        title: "Tutee removal reinstatement review needed",
        body: `${tutee.englishName} dropped to ${standing.effectiveReds}/${REDS_FOR_REMOVAL} valid red cards after an excuse red card was invalidated (${reasonDetail}).`,
        link: "/admin/tutee-requests",
      },
      undefined,
      tx,
    );

    if (typeof tx.studentProfileOwnership?.findMany === "function") {
      const recipients = await notificationTuteeRecipients(tx, [
        ...new Set([params.tuteeId, canonicalTuteeId]),
      ]);
      const recipientUserIds = [
        ...new Set(
          recipients
            .filter(
              (recipient) =>
                !recipient.user.suspendedAt &&
                !recipient.user.mergedIntoId &&
                !recipient.user.recoveryVoidedAt,
            )
            .map((recipient) => recipient.user.id),
        ),
      ];
      if (recipientUserIds.length > 0) {
        await notifyUsers(
          recipientUserIds,
          {
            ...notificationInAppEvent("tutee_excuse_red_card", undefined, {
              en: `Your automatic excuse red card was invalidated (${reasonDetail}), reducing your valid red cards to ${standing.effectiveReds}/${REDS_FOR_REMOVAL}. Management has been notified to review reinstating your tutoring participation.`,
              zh: `你的自动请假红牌已作废（${reasonDetail}），当前有效红牌数已降至 ${standing.effectiveReds}/${REDS_FOR_REMOVAL}。系统已通知管理人员审核恢复你的辅导参与资格。`,
            }),
            title: "Automatic red card invalidated — reinstatement under review",
            body: `Your automatic excuse red card was invalidated (${standing.effectiveReds}/${REDS_FOR_REMOVAL} valid red cards). Management was notified to review reinstatement.`,
            link: "/student?view=support",
          },
          tx,
        );
      }
    }
  }

  if (typeof tx.auditLog?.create === "function") {
    await recordDomainAudit(tx, {
      operation: "system.flagRemovalReinstatementReview",
      entity: "TuteeRemovalRequest",
      entityId: removal.id,
      action:
        "Flagged punishment removal for reinstatement review after excuse red card invalidation",
      system: true,
      reason: reasonDetail,
      before: {
        id: removal.id,
        tuteeId: canonicalTuteeId,
        state: removal.state,
        status: tutee.status,
      },
      after: {
        id: removal.id,
        tuteeId: canonicalTuteeId,
        state: removal.state,
        status: tutee.status,
      },
      effects: {
        tuteeId: canonicalTuteeId,
        effectiveReds: standing.effectiveReds,
        redsForRemoval: REDS_FOR_REMOVAL,
        reinstatementReviewRequested: true,
      },
    });
  }

  return true;
}
