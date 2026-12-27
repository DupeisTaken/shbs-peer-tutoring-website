"use client";

import { useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { api } from "~/trpc/react";
import { Button } from "~/app/_components/ui/button";
import { InlineNotice } from "~/app/_components/ui/patterns";
import { TimedActionDialog } from "~/app/_components/timed-action-dialog";
import { useReadOnly } from "~/app/_components/read-only";
import { queuedApprovalId } from "~/lib/approval-outcome";
import { invalidateAndReport } from "~/lib/invalidate-refresh";
import { settleRefreshes } from "~/lib/settle-refreshes";
import { SUBJECT_DROP_COOLDOWN_DAYS } from "~/lib/subject-drop";
import { invalidateWorkloads } from "~/lib/workload-cache";
import type { Row } from "./board-types";

export function ReviewCard({
  row,
  review,
  returnFocusFallback,
}: {
  row: Pick<Row, "name" | "subjectDropCooldownDays">;
  review: Omit<
    Row["reviews"][number],
    "subjectId" | "subjectName" | "reopenEligibleAt" | "reopenedAt"
  > & { subjectName?: string | null };
  returnFocusFallback?: () => HTMLElement | null;
}) {
  const t = useTranslations("workflow");
  const recovery = useTranslations("managementRecovery");
  const readOnly = useReadOnly();
  const utils = api.useUtils();
  const [decision, setDecision] = useState<boolean | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshFailed, setRefreshFailed] = useState(false);
  const refreshInFlight = useRef(false);
  const refreshAfterResolve = async () => {
    if (refreshInFlight.current) return;
    refreshInFlight.current = true;
    setRefreshing(true);
    try {
      await settleRefreshes([
        () => invalidateAndReport(utils.studentWorkflow.adminRequests),
        () => invalidateAndReport(utils.studentWorkflow.legacyReviews),
        () => invalidateAndReport(utils.admin.tutees),
        () => invalidateAndReport(utils.admin.pairings),
        ...(utils.admin.tuteeRemovalRequests
          ? [() => invalidateAndReport(utils.admin.tuteeRemovalRequests)]
          : []),
        ...(utils.admin.tuteeStats
          ? [() => invalidateAndReport(utils.admin.tuteeStats)]
          : []),
        ...(utils.admin.accounts
          ? [() => invalidateAndReport(utils.admin.accounts)]
          : []),
        ...(utils.tuteeHistory
          ? [() => invalidateAndReport(utils.tuteeHistory)]
          : []),
        () => invalidateWorkloads(utils, true),
        ...(utils.admin.navQueueCounts
          ? [() => invalidateAndReport(utils.admin.navQueueCounts)]
          : []),
        ...(utils.admin.activitySummary
          ? [() => invalidateAndReport(utils.admin.activitySummary)]
          : []),
      ]);
      setRefreshFailed(false);
    } catch {
      setRefreshFailed(true);
    } finally {
      refreshInFlight.current = false;
      setRefreshing(false);
    }
  };
  const resolve = api.studentWorkflow.resolveReview.useMutation({
    onSuccess: async () => {
      setDecision(null);
      await refreshAfterResolve();
    },
    onError: (error) => {
      if (queuedApprovalId(error)) {
        resolve.reset();
        setDecision(null);
      }
    },
  });
  const openDecision = (approve: boolean) => {
    if (readOnly || resolve.isPending || refreshing || refreshFailed) return;
    resolve.reset();
    setDecision(approve);
  };
  const closeDecision = () => {
    if (resolve.isPending || refreshing) return;
    resolve.reset();
    setDecision(null);
  };
  return (
    <article className="card space-y-4 p-5">
      <div>
        <span className="badge-amber">{t("needsReview")}</span>
        <h3 className="mt-2 font-semibold">
          {row.name} ·{" "}
          {t(
            review.kind === "STUDENT_ABORT"
              ? "applyAbort"
              : review.kind === "SUBJECT_DROP"
                ? "applySubjectDrop"
                : "scheduleReject",
          )}
        </h3>
        {review.assignment && (
          <p className="muted mt-2 text-sm">
            {review.assignment.subject} · {review.assignment.tutor.englishName}
          </p>
        )}
      </div>
      <p className="rounded-lg bg-slate-50 p-4 text-sm whitespace-pre-wrap">
        {review.reason}
      </p>
      {!readOnly && (
        <div className="flex gap-3">
          <button
            type="button"
            className="btn-danger btn-sm"
            disabled={resolve.isPending || refreshing || refreshFailed}
            onClick={() => openDecision(true)}
          >
            {t("approve")}
          </button>
          <button
            type="button"
            className="btn-secondary btn-sm"
            disabled={resolve.isPending || refreshing || refreshFailed}
            onClick={() => openDecision(false)}
          >
            {t("deny")}
          </button>
        </div>
      )}
      {refreshFailed && (
        <InlineNotice
          tone="warning"
          announcement="alert"
          action={
            <Button
              size="compact"
              disabled={refreshing}
              onClick={() => void refreshAfterResolve()}
            >
              {recovery("retry", { section: t("needsReview") })}
            </Button>
          }
        >
          {recovery("refreshFailed", { section: t("needsReview") })}
        </InlineNotice>
      )}
      {!readOnly && decision !== null && (
        <TimedActionDialog
          action={decision ? "APPROVE" : "DENY"}
          target={review.id}
          title={t(decision ? "approve" : "deny")}
          message={`${row.name}${review.assignment ? ` · ${review.assignment.subject} · ${review.assignment.tutor.englishName}` : review.subjectName ? ` · ${review.subjectName}` : ""}\n\n${
            !decision
              ? t("denyConsequences")
              : review.kind === "STUDENT_ABORT"
                ? t("approveAbortConsequences")
                : review.kind === "SUBJECT_DROP"
                  ? t("approveSubjectDropConsequences", {
                      days:
                        row.subjectDropCooldownDays ??
                        SUBJECT_DROP_COOLDOWN_DAYS,
                    })
                  : t("approveScheduleConsequences")
          }`}
          busy={resolve.isPending || refreshing}
          error={resolve.error?.message}
          returnFocusFallback={returnFocusFallback}
          onCancel={closeDecision}
          onConfirm={(ticket) => {
            if (readOnly || resolve.isPending || refreshing || refreshFailed)
              return;
            return resolve.mutateAsync({
              id: review.id,
              approve: decision,
              ticket,
            });
          }}
        />
      )}
    </article>
  );
}
