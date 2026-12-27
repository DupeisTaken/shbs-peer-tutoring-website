"use client";
import {
  useSessionAccessDenied,
  useSessionPageScroll,
} from "~/app/_components/session-view-state";
import {
  ParticipantName,
  participantNameLabel,
} from "~/app/_components/participant-name";
import { StatePanel } from "~/app/_components/ui/patterns";
import { useCallback, useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { getQueryKey } from "@trpc/react-query";
import { useActionReview } from "~/app/_components/ui/action-review";
import { Button } from "~/app/_components/ui/button";
import { QueryFeedback } from "~/app/_components/ui/query-feedback";
import { queuedApprovalId } from "~/lib/approval-outcome";
import { INTERVENTION_REVIEW_DELAY_MS } from "~/lib/confirmation-timing";
import { invalidateAndReport } from "~/lib/invalidate-refresh";
import { settleRefreshes } from "~/lib/settle-refreshes";
import { invalidateTuteeViews } from "~/lib/tutee-cache";

import {
  StudentWithdrawals,
  type WithdrawalViewReadState,
} from "./student-withdrawals";
import { useFormatter, useTranslations } from "next-intl";

import { api } from "~/trpc/react";
import { useReadOnly } from "~/app/_components/read-only";

/**
 * Student self-service withdrawals require staff review. Tutor-relayed withdrawals retain
 * their recall window; finalized discipline/relay removals retain reinstatement controls.
 * VIEWER can inspect existing removal summaries but cannot read student-review free text.
 */
export default function TuteeRequestsPage() {
  const t = useTranslations();
  const format = useFormatter();
  const readOnly = useReadOnly();
  const [withdrawalRead, setWithdrawalRead] = useState<WithdrawalViewReadState>(
    { ready: false, denied: false },
  );
  const utils = api.useUtils();
  const queryClient = useQueryClient();
  const [accessDenied, setAccessDenied] = useState(false);
  const data = api.admin.tuteeRemovalRequests.useQuery(undefined, {
    enabled: !accessDenied,
  });
  const accessState = (query: {
    error: unknown;
    isSuccess?: boolean;
    isFetching?: boolean;
    data: unknown;
  }) => ({
    error: query.error,
    isSuccess: query.isSuccess ?? (!query.error && query.data !== undefined),
    isFetching: query.isFetching,
  });
  const denied = useSessionAccessDenied(accessState(data));
  if (accessDenied !== denied) setAccessDenied(denied);
  const pendingSectionRef = useRef<HTMLElement>(null);
  const finalizedSectionRef = useRef<HTMLElement>(null);
  const focusInSection = useCallback(
    (ref: React.RefObject<HTMLElement | null>) => () =>
      ref.current?.querySelector<HTMLElement>("button:not(:disabled)") ??
      ref.current?.querySelector<HTMLElement>("h2") ??
      null,
    [],
  );
  const review = useActionReview();
  const revokeReview = review.revoke;
  useEffect(() => {
    if (denied) {
      revokeReview();
      queryClient.removeQueries({
        queryKey: getQueryKey(
          api.admin.tuteeRemovalRequests,
          undefined,
          "query",
        ),
      });
    }
  }, [denied, revokeReview, queryClient]);
  // The parent owns page scroll once. Staff-only child feeds report readiness
  // without lending their permissions to this viewer-safe summary.
  useSessionPageScroll({
    id: "tutee-requests-v1",
    ready:
      data.data !== undefined && !denied && (readOnly || withdrawalRead.ready),
    enabled: !denied && (readOnly || !withdrawalRead.denied),
  });
  const section = t("admin.tuteeRequests.title");
  const retry = () => {
    void data.refetch();
  };
  const readBlocked = data.data === undefined || !!data.error;

  const invalidate = () =>
    settleRefreshes([
      () => invalidateAndReport(utils.admin.tuteeRemovalRequests),
      async () => {
        await invalidateTuteeViews(utils, { reportErrors: true });
      },
      ...(utils.admin.navQueueCounts
        ? [() => invalidateAndReport(utils.admin.navQueueCounts)]
        : []),
      ...(utils.admin.activitySummary
        ? [() => invalidateAndReport(utils.admin.activitySummary)]
        : []),
    ]);
  const cancel = api.admin.cancelTuteeOptOut.useMutation();
  const reinstate = api.admin.reinstateTutee.useMutation();

  const pending = data.data?.pendingOptOuts ?? [];
  const finalized = data.data?.finalized ?? [];

  if (denied)
    return (
      <div className="space-y-6">
        <h1 className="page-title">{section}</h1>
        <StatePanel
          kind="denied"
          title={t("managementRecovery.denied", { section })}
          action={
            <Button size="compact" disabled={data.isFetching} onClick={retry}>
              {t("managementRecovery.retry", { section })}
            </Button>
          }
        />
      </div>
    );

  return (
    <div className="space-y-6">
      {!readOnly && review.dialog}
      <div>
        <h1 className="page-title">{t("admin.tuteeRequests.title")}</h1>
        <p className="muted mt-1">{t("admin.tuteeRequests.help")}</p>
        <p className="muted mt-2 text-sm">{t("approvals.reversalHelp")}</p>
      </div>

      <QueryFeedback
        hasData={data.data !== undefined}
        loading={data.data === undefined && !data.error}
        error={!!data.error}
        retrying={data.isFetching}
        loadingTitle={t("managementRecovery.loading", { section })}
        errorTitle={t(
          data.data === undefined
            ? "managementRecovery.loadFailed"
            : "managementRecovery.refreshFailed",
          { section },
        )}
        retryLabel={t("managementRecovery.retry", { section })}
        onRetry={retry}
      />

      {!readOnly && <StudentWithdrawals onViewReadState={setWithdrawalRead} />}

      {data.data && (
        <>
          {/* Tutor-relayed withdrawals retain their seven-day recall policy. */}
          <section ref={pendingSectionRef} className="card p-5">
            <h2 tabIndex={-1} className="section-title">
              {t("admin.tuteeRequests.pendingHeading")}{" "}
              <span className="badge-amber ml-1">{pending.length}</span>
            </h2>
            <p className="muted mt-1 text-xs">
              {t("admin.tuteeRequests.pendingHelp")}
            </p>
            <div className="mt-3 space-y-3">
              {pending.map((req) => (
                <div
                  key={req.id}
                  className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-slate-200 p-3"
                >
                  <div className="min-w-0">
                    <p className="font-medium text-slate-900">
                      <ParticipantName name={req.tutee.englishName} />
                    </p>
                    <p className="muted mt-1 text-xs">
                      {t("admin.tuteeRequests.relayedBy", {
                        tutor: req.tutorName ?? "—",
                        subject: req.subject ?? "—",
                      })}
                      {req.eligibleAt
                        ? ` · ${t("admin.tuteeRequests.autoApprovesOn", {
                            date: format.dateTime(new Date(req.eligibleAt), {
                              dateStyle: "medium",
                              timeStyle: "short",
                            }),
                          })}`
                        : ""}
                    </p>
                    <p className="muted mt-1 text-xs">
                      {t("admin.tuteeRequests.wholeProgram")} ·{" "}
                      {t("admin.tuteeRequests.recallWindow")}
                    </p>
                    {req.reason && (
                      <p className="muted mt-1 text-sm">{req.reason}</p>
                    )}
                  </div>
                  {!readOnly && (
                    <button
                      type="button"
                      className="btn-danger btn-sm"
                      disabled={
                        readBlocked ||
                        review.busy ||
                        review.blocked(`cancel:${req.id}`)
                      }
                      onClick={() => {
                        if (readBlocked || review.blocked(`cancel:${req.id}`))
                          return;
                        const label = participantNameLabel(
                          req.tutee.englishName,
                          undefined,
                          t("participantNames.unnamed"),
                        );
                        review.open({
                          key: `cancel:${req.id}`,
                          title: `${t("admin.tuteeRequests.cancel")} · ${label}`,
                          description: t("admin.tuteeRequests.pendingHelp"),
                          confirmLabel: t("admin.tuteeRequests.cancel"),
                          confirmVariant: "danger",
                          confirmDelayMs: INTERVENTION_REVIEW_DELAY_MS,
                          reason: {
                            label: t("actionReview.reasonLabel"),
                            placeholder: t("actionReview.reasonPlaceholder"),
                            required: true,
                          },
                          details: req.reason ? (
                            <p className="text-sm whitespace-pre-wrap text-slate-700">
                              {req.reason}
                            </p>
                          ) : undefined,
                          commit: (reason) =>
                            cancel.mutateAsync({ requestId: req.id, reason }),
                          refresh: invalidate,
                          approvalId: queuedApprovalId,
                          returnFocusFallback: focusInSection(pendingSectionRef),
                        });
                      }}
                    >
                      {t("admin.tuteeRequests.cancel")}
                    </button>
                  )}
                </div>
              ))}
              {pending.length === 0 && (
                <p className="muted">{t("admin.tuteeRequests.pendingEmpty")}</p>
              )}
            </div>
          </section>

          {/* Removed & opted-out (finalized) */}
          <section ref={finalizedSectionRef} className="card p-5">
            <h2 tabIndex={-1} className="section-title">
              {t("admin.tuteeRequests.removedHeading")}{" "}
              <span className="badge-slate ml-1">{finalized.length}</span>
            </h2>
            <p className="muted mt-1 text-xs">
              {t("admin.tuteeRequests.removedHelp")}
            </p>
            <div className="mt-3 space-y-2">
              {finalized.map((req) => (
                <div
                  key={req.id}
                  className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-slate-200 p-3"
                >
                  <div className="min-w-0">
                    <p className="font-medium text-slate-900">
                      {req.tutee.englishName}{" "}
                      <span
                        className={
                          req.kind === "PUNISHMENT"
                            ? "badge-red"
                            : "badge-amber"
                        }
                      >
                        {t(`admin.tuteeRequests.kind.${req.kind}`)}
                      </span>
                    </p>
                    <p className="muted mt-1 text-xs">
                      {req.kind === "PUNISHMENT"
                        ? t("admin.tuteeRequests.removedDiscipline")
                        : t("admin.tuteeRequests.removedOptOut", {
                            tutor: req.tutorName ?? "—",
                          })}
                      {req.resolvedAt
                        ? ` · ${format.dateTime(new Date(req.resolvedAt), { dateStyle: "medium", timeStyle: "short" })}`
                        : ""}
                      {req.period ? ` · ${req.period}` : ""}
                    </p>
                  </div>
                  {!readOnly && (
                    <button
                      type="button"
                      className="btn-secondary btn-sm"
                      disabled={
                        readBlocked ||
                        review.busy ||
                        review.blocked(`reinstate:${req.id}`)
                      }
                      onClick={() => {
                        if (
                          readBlocked ||
                          review.blocked(`reinstate:${req.id}`)
                        )
                          return;
                        const label = participantNameLabel(
                          req.tutee.englishName,
                          undefined,
                          t("participantNames.unnamed"),
                        );
                        review.open({
                          key: `reinstate:${req.id}`,
                          title: `${t("admin.tuteeRequests.reinstate")} · ${label}`,
                          description: t("admin.tuteeRequests.removedHelp"),
                          confirmLabel: t("admin.tuteeRequests.reinstate"),
                          confirmVariant: "primary",
                          tone: "warning",
                          confirmDelayMs: INTERVENTION_REVIEW_DELAY_MS,
                          reason: {
                            label: t("actionReview.reasonLabel"),
                            placeholder: t("actionReview.reasonPlaceholder"),
                            required: true,
                          },
                          commit: (reason) =>
                            reinstate.mutateAsync({
                              requestId: req.id,
                              reason,
                            }),
                          refresh: invalidate,
                          approvalId: queuedApprovalId,
                          returnFocusFallback:
                            focusInSection(finalizedSectionRef),
                        });
                      }}
                    >
                      {t("admin.tuteeRequests.reinstate")}
                    </button>
                  )}
                </div>
              ))}
              {finalized.length === 0 && (
                <p className="muted">{t("admin.tuteeRequests.removedEmpty")}</p>
              )}
            </div>
          </section>
        </>
      )}
    </div>
  );
}
