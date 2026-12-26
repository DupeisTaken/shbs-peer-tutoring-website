/**
 * Management review notification reconciliation. Separated from ordinary
 * notification writers (`./create`) so callers fanning out notifications do
 * not pull in the approval subsystem.
 */
import superjson from "superjson";
import type { Prisma } from "../../../generated/prisma";
import {
  APPROVAL_OPERATIONS,
  classifyApproval,
  humanizeOperation,
} from "~/lib/approval-policy";
import { notificationInAppEvent } from "~/lib/notification-details";
import type { NotificationEvent } from "~/lib/notification-events";
import { AppRouterDispatchNotRegisteredError } from "~/server/api/dispatch";
import { canRequestProposal, parseProposal } from "~/server/approvals";
import { approvalNotificationDetail } from "~/server/approvals/notification-detail";
import { checkpointAdapterRequiresHead } from "~/server/recovery/checkpoint-contract";
import {
  inTransaction,
  lockEntity,
  type DomainDb,
  type TransactionDb,
} from "~/server/transactions";
import {
  managementReviewSourceLink,
  notificationData,
  selectManagementReviewers,
} from "./core";

type DomainReviewNotice = {
  event: NotificationEvent;
  link: string;
  body: string;
  detail: { en: string; zh: string };
};

/** All three formerly Head-owned domain queues retain their own decisions and
 * eligibility. This read only identifies missing delivery; it grants no access. */
async function reconcileDomainReviewNotifications(
  tx: TransactionDb,
  candidates: { id: string; role: string }[],
) {
  const reviewers = selectManagementReviewers(candidates);
  const readers = [
    async (cursor?: string) => {
      const rows = await tx.tutorStatusRequest.findMany({
        where: { state: "PENDING" },
        orderBy: { id: "asc" },
        take: 100,
        ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
        select: {
          id: true,
          kind: true,
          tutor: {
            select: {
              englishName: true,
              status: true,
              user: {
                select: {
                  suspendedAt: true,
                  mergedIntoId: true,
                  recoveryVoidedAt: true,
                  tutorAccessRevoked: true,
                },
              },
            },
          },
        },
      });
      return {
        cursor: rows.at(-1)?.id,
        pending: rows.length,
        notices: rows.flatMap((row): DomainReviewNotice[] => {
          const owner = row.tutor.user;
          if (
            !owner ||
            owner.suspendedAt ||
            owner.mergedIntoId ||
            owner.recoveryVoidedAt ||
            owner.tutorAccessRevoked ||
            row.tutor.status !== (row.kind === "OPT_OUT" ? "ACTIVE" : "OPTED_OUT")
          )
            return [];
          return [
            {
              event:
                row.kind === "OPT_OUT"
                  ? "tutor_optout_requested"
                  : "tutor_reentry_requested",
              link: managementReviewSourceLink("TutorStatusRequest", row.id),
              detail: {
                en: `${row.tutor.englishName}: ${row.kind === "OPT_OUT" ? "tutor opt-out" : "tutor reentry"} awaiting review.`,
                zh: `${row.tutor.englishName}：${row.kind === "OPT_OUT" ? "退出辅导伙伴" : "重新加入辅导伙伴"}申请待审核。`,
              },
              body: `${row.tutor.englishName}: ${row.kind === "OPT_OUT" ? "opt-out" : "reentry"} awaiting review.`,
            },
          ];
        }),
      };
    },
    async (cursor?: string) => {
      const rows = await tx.crewStatusRequest.findMany({
        where: { state: "PENDING" },
        orderBy: { id: "asc" },
        take: 100,
        ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
        select: {
          id: true,
          kind: true,
          user: {
            select: {
              name: true,
              username: true,
              crewStatus: true,
              suspendedAt: true,
              mergedIntoId: true,
              recoveryVoidedAt: true,
            },
          },
        },
      });
      return {
        cursor: rows.at(-1)?.id,
        pending: rows.length,
        notices: rows.flatMap((row): DomainReviewNotice[] => {
          if (
            row.user.suspendedAt ||
            row.user.mergedIntoId ||
            row.user.recoveryVoidedAt ||
            row.user.crewStatus !== (row.kind === "OPT_OUT" ? "ACTIVE" : "OPTED_OUT")
          )
            return [];
          return [
            {
              event:
                row.kind === "OPT_OUT"
                  ? "crew_optout_requested"
                  : "crew_reentry_requested",
              link: managementReviewSourceLink("CrewStatusRequest", row.id),
              detail: {
                en: `${row.user.name ?? row.user.username ?? "Crew member"}: ${row.kind === "OPT_OUT" ? "crew opt-out" : "crew reentry"} awaiting review.`,
                zh: `${row.user.name ?? row.user.username ?? "巡查成员"}：${row.kind === "OPT_OUT" ? "退出巡查队" : "重新加入巡查队"}申请待审核。`,
              },
              body: `${row.user.name ?? row.user.username ?? "Crew member"}: ${row.kind === "OPT_OUT" ? "opt-out" : "reentry"} awaiting review.`,
            },
          ];
        }),
      };
    },
    async (cursor?: string) => {
      const rows = await tx.crewApplication.findMany({
        where: { status: "PENDING" },
        orderBy: { id: "asc" },
        take: 100,
        ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
        select: { id: true, name: true },
      });
      return {
        cursor: rows.at(-1)?.id,
        pending: rows.length,
        notices: rows.map(
          (row): DomainReviewNotice => ({
            event: "crew_application_pending",
            link: managementReviewSourceLink("CrewApplication", row.id),
            body: `${row.name} applied to join the crew.`,
            detail: {
              en: `${row.name} applied to join the crew.`,
              zh: `${row.name} 申请加入巡查队。`,
            },
          }),
        ),
      };
    },
  ];
  let pending = 0;
  let created = 0;
  for (const read of readers) {
    let cursor: string | undefined;
    while (true) {
      const page = await read(cursor);
      if (!page.pending) break;
      pending += page.pending;
      const existing =
        page.notices.length && reviewers.length
          ? await tx.notification.findMany({
              where: {
                userId: { in: reviewers.map((user) => user.id) },
                link: { in: page.notices.map((notice) => notice.link) },
                event: { in: page.notices.map((notice) => notice.event) },
              },
              select: { userId: true, event: true, link: true },
            })
          : [];
      const delivered = new Set(
        existing.map((notice) => `${notice.userId}:${notice.event}:${notice.link}`),
      );
      const data = page.notices.flatMap((notice) =>
        reviewers.flatMap((reviewer) =>
          delivered.has(`${reviewer.id}:${notice.event}:${notice.link}`)
            ? []
            : [
                {
                  userId: reviewer.id,
                  link: notice.link,
                  body: notice.body,
                  ...notificationData(notice.event, {}, notice.detail),
                },
              ],
        ),
      );
      if (data.length)
        created += (await tx.notification.createMany({ data })).count;
      cursor = page.cursor;
    }
  }
  return { pending, created };
}

/** Explicit policy-cutover/role-change repair appends missing notices only. Original
 * deliveries and request evidence remain historical facts; reads never perform this write. */
export async function reconcileManagementReviewNotifications(
  database: DomainDb,
) {
  return inTransaction(database, async (tx) => {
    await lockEntity(tx, "management-review-notifications");
    const candidates = await tx.user.findMany({
      where: {
        role: { in: ["ADMIN", "HEAD"] },
        suspendedAt: null,
        mergedIntoId: null,
        recoveryVoidedAt: null,
      },
      select: { id: true, role: true },
    });
    let cursor: string | undefined;
    let pending = 0;
    let created = 0;
    while (true) {
      const requests = await tx.approvalRequest.findMany({
        where: { state: "PENDING" },
        select: {
          id: true,
          operation: true,
          payload: true,
          targets: true,
          requesterId: true,
          requesterName: true,
        },
        orderBy: { id: "asc" },
        take: 100,
        ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
      });
      if (!requests.length) break;
      pending += requests.length;
      const deliveries: Prisma.NotificationCreateManyInput[] = [];
      const existing = await tx.notification.findMany({
        where: {
          link: {
            in: requests.map(
              (request) => `/admin/approvals?request=${request.id}`,
            ),
          },
          event: {
            in: [
              "management_review_pending",
              "management_head_review_pending",
            ],
          },
        },
        select: { userId: true, link: true },
      });
      const delivered = new Set(
        existing.map((notice) => `${notice.userId}:${notice.link}`),
      );
      const requesters = new Map(
        (
          await tx.user.findMany({
            where: {
              id: { in: requests.map((request) => request.requesterId) },
              suspendedAt: null,
              mergedIntoId: null,
              recoveryVoidedAt: null,
            },
            select: { id: true, role: true },
          })
        ).map((user) => [user.id, user]),
      );
      const checkpointIds = [
        ...new Set(
          requests.flatMap((request) => {
            if (request.operation !== "recovery.restoreCheckpoint") return [];
            try {
              const decoded = superjson.deserialize(
                request.payload as unknown as Parameters<
                  typeof superjson.deserialize
                >[0],
              );
              const checkpointId =
                decoded && typeof decoded === "object" && "checkpointId" in decoded
                  ? (decoded as Record<string, unknown>).checkpointId
                  : null;
              return typeof checkpointId === "string" && checkpointId
                ? [checkpointId]
                : [];
            } catch {
              return [];
            }
          }),
        ),
      ];
      const checkpointAdapters = checkpointIds.length
        ? new Map(
            (
              await tx.recoveryCheckpoint.findMany({
                where: { id: { in: checkpointIds } },
                select: { id: true, adapter: true },
              })
            ).map((checkpoint) => [checkpoint.id, checkpoint.adapter]),
          )
        : new Map<string, string>();
      for (const request of requests) {
        if (!Object.hasOwn(APPROVAL_OPERATIONS, request.operation)) continue;
        const requester = requesters.get(request.requesterId);
        if (!requester) continue;
        let value: unknown;
        try {
          value = superjson.deserialize(
            request.payload as unknown as Parameters<
              typeof superjson.deserialize
            >[0],
          );
          await parseProposal(request.operation, value);
        } catch (error) {
          if (error instanceof AppRouterDispatchNotRegisteredError) throw error;
          // Incompatible historical payloads need fresh submission, never a new actionable notice.
          continue;
        }
        const input =
          value && typeof value === "object"
            ? (value as Record<string, unknown>)
            : {};
        let checkpointRequiresHead: boolean | undefined;
        if (request.operation === "recovery.restoreCheckpoint") {
          const checkpointId =
            typeof input.checkpointId === "string" ? input.checkpointId : null;
          const adapter = checkpointId
            ? checkpointAdapters.get(checkpointId)
            : undefined;
          // Fail closed to Head-only review when the checkpoint is missing,
          // PROGRAM_REFRESH, or an unrecognized adapter.
          checkpointRequiresHead = checkpointAdapterRequiresHead(adapter);
        }
        // These are the current-policy contexts that can remove requester eligibility.
        // Other effect contexts alter category only and remain checked by the decision.
        const authority = classifyApproval(request.operation, value, {
          currentAccountRole:
            request.operation === "admin.setMemberships" &&
            typeof input.userId === "string"
              ? (
                  await tx.user.findUnique({
                    where: { id: input.userId },
                    select: { role: true },
                  })
                )?.role
              : undefined,
          currentRegistrationKind:
            request.operation === "admin.revokeRegistrationCode" &&
            typeof input.id === "string"
              ? (
                  await tx.registrationCode.findUnique({
                    where: { id: input.id },
                    select: { kind: true },
                  })
                )?.kind
              : undefined,
          checkpointRequiresHead,
        });
        const evidence = request.targets as Record<string, unknown>;
        const participantSelfService =
          evidence?.participantSelfService === true ||
          !evidence ||
          !Object.hasOwn(evidence, "authorityContext");
        if (
          !authority ||
          !canRequestProposal(
            authority,
            requester.role,
            requester.id,
            request.operation,
            value,
            participantSelfService,
          )
        )
          continue;
        const headOnly = !authority.reviewerRoles.includes("ADMIN");
        const reviewers = selectManagementReviewers(candidates, {
          headOnly,
          exclude: request.requesterId,
          allowHeadSelfReview: true,
        });
        const link = `/admin/approvals?request=${request.id}`;
        for (const reviewer of reviewers) {
          if (delivered.has(`${reviewer.id}:${link}`)) continue;
          deliveries.push({
            userId: reviewer.id,
            link,
            title: headOnly
              ? "Management change awaiting Head approval"
              : "Management change awaiting approval",
            ...notificationInAppEvent(
              headOnly
                ? "management_head_review_pending"
                : "management_review_pending",
              {},
              approvalNotificationDetail(
                request.operation,
                value,
                request.targets,
                "pending",
              ),
            ),
            body: `${request.requesterName}: ${humanizeOperation(request.operation)}`,
          });
        }
      }
      if (deliveries.length)
        created += (await tx.notification.createMany({ data: deliveries }))
          .count;
      cursor = requests.at(-1)!.id;
    }
    const domains = await reconcileDomainReviewNotifications(tx, candidates);
    return {
      pending: pending + domains.pending,
      created: created + domains.created,
    };
  });
}
