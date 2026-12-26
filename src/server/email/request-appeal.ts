import { TRPCError } from "@trpc/server";
import { notificationInAppEvent } from "~/lib/notification-details";
import { currentStudentSignupPayload } from "~/server/student-signup-answers";
import { z } from "zod";
import { db } from "~/server/db";
import {
  inTransaction,
  lockEntity,
  type DomainDb,
} from "~/server/transactions";
import { recordAudit } from "~/server/audit/log";
import { notifyAdmins } from "~/server/notifications/create";
import {
  currentRequestNotice,
  lockRequestNoticeSource,
  assertRequestNoticeManager,
  requestNoticeSource,
} from "./request-notice";
import { verifyRequestAppealToken } from "./request-appeal-token";
import { requestStaffDestination } from "~/lib/request-notification-destination";

const noNullByte = (value: string) => !value.includes("\u0000");

export const appealBody = z
  .string()
  .trim()
  .min(10)
  .max(2000)
  .refine(noNullByte, "Appeal text cannot contain NUL characters.");
export const declineRequestAppealInput = requestNoticeSource.extend({
  appealId: z
    .string()
    .min(1)
    .max(128)
    .refine(noNullByte, "Appeal ID cannot contain NUL characters."),
  expectedReviewVersion: z.number().int().nonnegative(),
  reason: z
    .string()
    .trim()
    .min(1)
    .max(1000)
    .refine(noNullByte, "Reason cannot contain NUL characters."),
});

async function eligibleNotice(client: DomainDb, token: string) {
  const id = verifyRequestAppealToken(token);
  if (!id) return null;
  const notice = await client.emailDelivery.findUnique({
    where: { id },
    include: { requestAppeal: true },
  });
  if (
    notice?.category !== "request_service" ||
    // Generic survey tokens predate the current signup lifecycle. Never grant
    // modern version/account authority by retroactively resolving their source ID.
    notice.requestKind === "survey" ||
    !notice.requestInvalid ||
    ["SUPERSEDED", "CANCELLED", "SKIPPED", "BLOCKED"].includes(notice.status) ||
    !(await currentRequestNotice(client, notice)).current
  )
    return null;
  return notice;
}

/** GET reveals only safe source kind/time and review state, never reason, original
 * answers, contact information, identities or participant/staff appeal text. */
export async function requestAppealStatus(
  token: string,
  client: DomainDb = db,
) {
  const notice = await eligibleNotice(client, token);
  if (!notice) return { status: "invalid" as const };
  return {
    status: "ready" as const,
    kind:
      notice.requestKind === "application"
        ? ("tutor" as const)
        : ("tutee" as const),
    recordedTime: notice.requestSubmittedAt?.toISOString() ?? null,
    timeZone: notice.requestTimeZone ?? "Asia/Shanghai",
    appealStatus: notice.requestAppeal?.status ?? null,
  };
}

/** One immutable appeal per flag is a durable cross-replica submission limit.
 * The source lock orders submit/clear/reflag; retries never replace evidence. */
export async function submitRequestAppeal(
  token: string,
  text: string,
  client: DomainDb = db,
) {
  const body = appealBody.parse(text);
  const observed = await eligibleNotice(client, token);
  if (!observed?.requestKind || !observed.requestId)
    return { status: "invalid" as const };
  const source = requestNoticeSource.parse({
    kind: observed.requestKind,
    id: observed.requestId,
  });
  return inTransaction(client, async (tx) => {
    await lockRequestNoticeSource(tx, source);
    await lockEntity(tx, `request-notice:${source.kind}:${source.id}`);
    const notice = await eligibleNotice(tx, token);
    if (!notice) return { status: "invalid" as const };
    if (notice.requestAppeal) {
      if (notice.requestAppeal.body !== body)
        return { status: "already-submitted" as const };
      return {
        status: "submitted" as const,
        appealStatus: notice.requestAppeal.status,
      };
    }
    await tx.requestInvalidityAppeal.create({
      data: { noticeId: notice.id, body },
    });
    // Existing management recipients/destination; free text never enters the event.
    const survey = source.kind === "survey" ? await tx.studentSurvey.findUnique({ where: { id: source.id } }) : null;
    const surveyName = survey ? currentStudentSignupPayload(survey).englishName : undefined;
    const applicant = source.kind === "application"
      ? (await tx.tutorApplication.findUnique({ where: { id: source.id }, select: { name: true } }))?.name
      : source.kind === "signup"
        ? (await tx.tutee.findUnique({ where: { id: source.id }, select: { englishName: true } }))?.englishName
        : typeof surveyName === "string" ? surveyName : undefined;
    await notifyAdmins(
      {
        title: "Invalid request appeal awaiting review",
        ...notificationInAppEvent("request_invalidity_appeal_pending", undefined, {
          en: `${applicant ?? "A participant"} appealed an invalid ${source.kind === "application" ? "tutor application" : "tutee request"}.`,
          zh: `${applicant ?? "一位参与者"}对无效${source.kind === "application" ? "辅导伙伴申请" : "学习伙伴申请"}提出了申诉。`,
        }),
        link: requestStaffDestination(source),
      },
      undefined,
      tx,
    );
    return { status: "submitted" as const, appealStatus: "PENDING" };
  });
}

/** Declining preserves the original flag and immutable appeal. Clearing remains
 * the existing authorized, versioned operation (including Coordinator proposals). */
export async function declineRequestAppeal(
  client: DomainDb,
  input: z.infer<typeof declineRequestAppealInput>,
  actor: { id: string; name?: string | null },
) {
  if (input.kind === "survey")
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message:
        "Historical survey appeals are read-only. Use the current signup appeal review.",
    });
  return inTransaction(client, async (tx) => {
    await assertRequestNoticeManager(tx, actor.id);
    await lockRequestNoticeSource(tx, input);
    await lockEntity(tx, `request-notice:${input.kind}:${input.id}`);
    const appeal = await tx.requestInvalidityAppeal.findUnique({
      where: { id: input.appealId },
      include: { notice: true },
    });
    if (
      appeal?.notice.requestKind !== input.kind ||
      appeal.notice.requestId !== input.id
    )
      throw new TRPCError({ code: "NOT_FOUND" });
    if (
      appeal.status !== "PENDING" ||
      appeal.reviewVersion !== input.expectedReviewVersion ||
      !(await currentRequestNotice(tx, appeal.notice)).current
    )
      throw new TRPCError({
        code: "CONFLICT",
        message: "This appeal changed. Reload before reviewing it.",
      });
    const updated = await tx.requestInvalidityAppeal.update({
      where: { id: appeal.id },
      data: {
        status: "DECLINED",
        reviewVersion: { increment: 1 },
        resolvedAt: new Date(),
        reviewedById: actor.id,
        decisionReason: input.reason,
      },
    });
    // Audit the receipt/outcome, never the participant's free-text body.
    await recordAudit(
      {
        userId: actor.id,
        userName: actor.name,
        operation: "notification.declineRequestAppeal",
        action: "Declined invalid request appeal",
        entity: "RequestInvalidityAppeal",
        entityId: appeal.id,
        effects: {
          reviewVersion: updated.reviewVersion,
          status: updated.status,
        },
      },
      tx,
    );
    return { ok: true };
  });
}
