"use client";

import { useId, useState } from "react";
import { useTranslations } from "next-intl";

import { api } from "~/trpc/react";
import { useSafeLocale } from "~/app/_components/use-safe-locale";
import { useDialog } from "~/app/_components/confirm-dialog";
import { FieldRequirement } from "~/app/_components/field-requirement";
import {
  FieldError,
  useFormValidation,
} from "~/app/_components/ui/form-validation";
import { StatusToast } from "~/app/_components/ui/top-toast";
import { invalidateAndReport } from "~/lib/invalidate-refresh";
import { settleRefreshes } from "~/lib/settle-refreshes";

import {
  localizeInterviewError,
  type InterviewStatus,
} from "./interview-shared";

export function HeadDecision({
  applicationId,
  name,
  status,
  tally,
  panelSize,
  decisionComment,
  decidedBy,
  expectedUpdatedAt,
  onApprove,
  approvalBlocked,
}: {
  applicationId: string;
  name: string;
  status: InterviewStatus;
  tally: { accepts: number; rejects: number };
  panelSize: number;
  decisionComment: string | null;
  decidedBy: string | null;
  expectedUpdatedAt: Date;
  onApprove: (comment: string, version: Date) => void;
  approvalBlocked: boolean;
}) {
  const t = useTranslations();
  const locale = useSafeLocale();
  const utils = api.useUtils();
  const [comment, setComment] = useState("");
  const commentId = useId();
  const commentErrorId = `${commentId}-error`;
  const { containerRef, attempted, markAttempted, resetValidation } =
    useFormValidation<HTMLDivElement>();
  const { confirm, dialog } = useDialog();
  const [version, setVersion] = useState(expectedUpdatedAt);
  const [reloading, setReloading] = useState(false);
  const [reloadError, setReloadError] = useState("");
  const decide = api.tutor.decideInterview.useMutation({
    onSuccess: () =>
      settleRefreshes([
        () => invalidateAndReport(utils.tutor.myInterviews),
        ...(utils.personalSchedule?.interviews
          ? [() => invalidateAndReport(utils.personalSchedule.interviews)]
          : []),
        ...(utils.notification?.list
          ? [() => invalidateAndReport(utils.notification.list)]
          : []),
        ...(utils.notification?.unreadCount
          ? [() => invalidateAndReport(utils.notification.unreadCount)]
          : []),
        ...(utils.admin?.tutorApplications
          ? [() => invalidateAndReport(utils.admin.tutorApplications)]
          : []),
        ...(utils.admin?.navQueueCounts
          ? [() => invalidateAndReport(utils.admin.navQueueCounts)]
          : []),
        ...(utils.admin?.activitySummary
          ? [() => invalidateAndReport(utils.admin.activitySummary)]
          : []),
        ...(utils.interviewManagement?.options
          ? [() => invalidateAndReport(utils.interviewManagement.options)]
          : []),
      ]).catch(() => undefined),
    onError: () => utils.tutor.myInterviews.invalidate(),
  });
  const expectedTime = new Date(expectedUpdatedAt).getTime();
  const versionTime = new Date(version).getTime();
  if (
    expectedTime > versionTime &&
    !comment.trim() &&
    !decide.error &&
    !decide.isPending &&
    !reloading &&
    !approvalBlocked
  ) {
    setVersion(expectedUpdatedAt);
  }

  const decided = status === "ACCEPTED" || status === "REJECTED";
  const queued = !!decide.error?.data?.approvalId;
  const recordDecision = async (accept: boolean) => {
    if (
      await confirm({
        title: t(
          accept ? "tutor.interviews.approve" : "tutor.interviews.reject",
        ),
        message: t("tutor.tasks.confirmDecision", {
          name,
          outcome: t(
            accept
              ? "tutor.interviews.voteAccept"
              : "tutor.interviews.voteReject",
          ),
        }),
        confirmLabel: t(
          accept ? "tutor.interviews.approve" : "tutor.interviews.reject",
        ),
        cancelLabel: t("common.cancel"),
        danger: !accept,
      })
    )
      decide.mutate({
        applicationId,
        accept,
        comment: comment.trim(),
        expectedUpdatedAt: version,
      });
  };
  // Simple majority decides; the selected eligible chair resolves a tied panel.
  const majority =
    tally.accepts > tally.rejects
      ? t("tutor.interviews.majorityAccept")
      : tally.rejects > tally.accepts
        ? t("tutor.interviews.majorityReject")
        : t("tutor.interviews.majorityTie");

  const decisionToasts = (
    <>
      {decide.error && !queued && (
        <StatusToast tone="error" announcement="alert" autoDismiss={false}>
          {localizeInterviewError(decide.error, locale, t)}
        </StatusToast>
      )}
      {reloadError && (
        <StatusToast
          tone="error"
          announcement="alert"
          onDismiss={() => setReloadError("")}
        >
          {reloadError}
        </StatusToast>
      )}
      {queued && (
        <StatusToast tone="warning" announcement="status">
          {t("approvals.queuedBody")}
        </StatusToast>
      )}
      {decide.isSuccess && (
        <StatusToast
          tone="success"
          announcement="status"
          onDismiss={() => decide.reset?.()}
        >
          {t("tutor.interviews.saved")}
        </StatusToast>
      )}
    </>
  );

  const commentInvalid = attempted && !comment.trim();

  return (
    <>
      {decisionToasts}
      {decided ? (
        <div className="mt-2 rounded-md bg-slate-50 p-2 text-sm">
          <span className={status === "ACCEPTED" ? "badge-green" : "badge-red"}>
            {status === "ACCEPTED"
              ? t("tutor.interviews.statusAccepted")
              : t("tutor.interviews.statusRejected")}
          </span>
          {decisionComment && (
            <span className="ml-2 text-slate-700">“{decisionComment}”</span>
          )}
          {decidedBy && (
            <span className="muted ml-1 text-xs">— {decidedBy}</span>
          )}
        </div>
      ) : (
        <div
          ref={containerRef}
          className="mt-2 space-y-2 border-t border-slate-100 pt-2"
        >
          {dialog}
          <p className="text-xs font-semibold tracking-wide text-slate-600 uppercase">
            {t("tutor.interviews.headDecision")}
          </p>
          <p className="muted text-xs">
            {t("tutor.interviews.tally", {
              accepts: tally.accepts,
              rejects: tally.rejects,
              majority,
            })}
          </p>
          <div>
            <label className="label" htmlFor={commentId}>
              {t("tutor.interviews.decisionCommentLabel")}
              <FieldRequirement state="required" />
            </label>
            <input
              id={commentId}
              className="input w-full"
              placeholder={t("tutor.interviews.decisionCommentPlaceholder")}
              value={comment}
              aria-invalid={commentInvalid || undefined}
              aria-describedby={commentInvalid ? commentErrorId : undefined}
              disabled={
                decide.isPending || queued || reloading || approvalBlocked
              }
              onChange={(e) => setComment(e.target.value)}
            />
            <FieldError id={commentErrorId}>
              {commentInvalid ? t("formValidation.enterComment") : null}
            </FieldError>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              className="btn-primary btn-sm"
              disabled={
                approvalBlocked ||
                decide.isPending ||
                queued ||
                reloading ||
                status !== "INTERVIEW" ||
                tally.accepts + tally.rejects < panelSize ||
                tally.accepts < tally.rejects
              }
              onClick={() => {
                if (!comment.trim()) {
                  markAttempted();
                  return;
                }
                resetValidation();
                onApprove(comment.trim(), version);
              }}
            >
              {t("tutor.interviews.approve")}
            </button>
            <button
              type="button"
              className="btn-danger btn-sm"
              disabled={
                decide.isPending ||
                approvalBlocked ||
                queued ||
                reloading ||
                status !== "INTERVIEW" ||
                tally.accepts + tally.rejects < panelSize ||
                tally.rejects < tally.accepts
              }
              onClick={() => {
                if (!comment.trim()) {
                  markAttempted();
                  return;
                }
                resetValidation();
                void recordDecision(false);
              }}
            >
              {t("tutor.interviews.reject")}
            </button>
            <button
              type="button"
              className="btn-secondary btn-sm"
              disabled={
                decide.isPending || queued || reloading || approvalBlocked
              }
              onClick={() => {
                setComment("");
                setVersion(expectedUpdatedAt);
                setReloadError("");
                resetValidation();
                decide.reset();
              }}
            >
              {t("common.cancel")}
            </button>
            {decide.error && !queued && (
              <button
                type="button"
                className="btn-secondary btn-sm"
                disabled={reloading || decide.isPending}
                onClick={async () => {
                  setReloading(true);
                  setReloadError("");
                  try {
                    // Only an explicit successful reload replaces this draft's version.
                    // Background invalidation must never silently rebase a failed decision.
                    const rows = await utils.tutor.myInterviews.fetch(
                      undefined,
                      {
                        staleTime: 0,
                      },
                    );
                    const current = rows.find(
                      (row) => row.id === applicationId,
                    );
                    if (!current) throw new Error(t("tutor.tasks.loadError"));
                    setVersion(current.updatedAt);
                    setComment("");
                    resetValidation();
                    decide.reset();
                  } catch (error) {
                    setReloadError(
                      error instanceof Error
                        ? localizeInterviewError(error, locale, t, [
                            t("tutor.tasks.loadError"),
                          ])
                        : t("tutor.tasks.loadError"),
                    );
                  } finally {
                    setReloading(false);
                  }
                }}
              >
                {t("tutor.tasks.reloadDecision")}
              </button>
            )}
          </div>
        </div>
      )}
    </>
  );
}
