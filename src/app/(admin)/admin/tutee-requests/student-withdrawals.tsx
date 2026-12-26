"use client";
import {
  ParticipantName,
  participantNameLabel,
} from "~/app/_components/participant-name";
import { invalidateTuteeViews } from "~/lib/tutee-cache";
import { useCallback, useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { getQueryKey } from "@trpc/react-query";
import { useFormatter, useTranslations } from "next-intl";
import { api } from "~/trpc/react";
import { TimedActionDialog } from "~/app/_components/timed-action-dialog";
import { SUBJECT_DROP_COOLDOWN_DAYS } from "~/lib/subject-drop";
import { Button } from "~/app/_components/ui/button";
import { FormActions, InlineNotice, StatePanel } from "~/app/_components/ui/patterns";
import { QueryFeedback } from "~/app/_components/ui/query-feedback";
import { queuedApprovalId } from "~/lib/approval-outcome";
import { invalidateAndReport } from "~/lib/invalidate-refresh";
import { settleRefreshes } from "~/lib/settle-refreshes";

export type WithdrawalViewReadState = { ready: boolean; denied: boolean };

/** Both intake sources share the existing timed staff-review mutation and approval policy. */
export function StudentWithdrawals({
  onViewReadState,
}: { onViewReadState?: (state: WithdrawalViewReadState) => void } = {}) {
  const t = useTranslations("admin.tuteeRequests");
  const names = useTranslations("participantNames");
  const workflow = useTranslations("workflow");
  const recovery = useTranslations("managementRecovery");
  const format = useFormatter();
  const utils = api.useUtils();
  const queryClient = useQueryClient();
  const [denied, setDenied] = useState(false);
  const rows = api.studentWorkflow.adminRequests.useQuery(undefined, {
    enabled: !denied,
  });
  const legacy = api.studentWorkflow.legacyReviews.useQuery(undefined, {
    enabled: !denied,
  });
  const accessDenied = [rows.error, legacy.error].some(
    (error) =>
      error?.data?.code === "FORBIDDEN" || error?.data?.code === "UNAUTHORIZED",
  );
  // Keep the two private reads revoked across eviction/transport errors until
  // both have settled successfully; the viewer-safe parent grants no authority.
  const recovered = rows.isSuccess && legacy.isSuccess &&
    !rows.isFetching && !legacy.isFetching && !rows.error && !legacy.error;
  if (accessDenied && !denied) setDenied(true);
  else if (!accessDenied && recovered && denied) setDenied(false);
  useEffect(() => {
    if (!accessDenied) return;
    queryClient.removeQueries({
      queryKey: getQueryKey(api.studentWorkflow.adminRequests, undefined, "query"),
    });
    queryClient.removeQueries({
      queryKey: getQueryKey(api.studentWorkflow.legacyReviews, undefined, "query"),
    });
  }, [accessDenied, queryClient]);
  const hasData = rows.data !== undefined && legacy.data !== undefined;
  const readError = !!rows.error || !!legacy.error;
  // Report only read lifecycle booleans, never the review records or drafts.
  useEffect(() => {
    onViewReadState?.({
      ready: hasData && !denied && !accessDenied,
      denied: denied || accessDenied,
    });
  }, [onViewReadState, hasData, denied, accessDenied]);
  const readBlocked = !hasData || readError;
  const section = t("studentHeading");
  const retry = () => {
    if (denied || rows.error || rows.data === undefined) void rows.refetch();
    if (denied || legacy.error || legacy.data === undefined)
      void legacy.refetch();
  };
  const readFeedback = (
    <QueryFeedback
      hasData={hasData}
      loading={!hasData && !readError}
      error={readError}
      retrying={rows.isFetching || legacy.isFetching}
      loadingTitle={recovery("loading", { section })}
      errorTitle={recovery(hasData ? "refreshFailed" : "loadFailed", {
        section,
      })}
      retryLabel={recovery("retry", { section })}
      onRetry={retry}
    />
  );
  const sectionRef = useRef<HTMLElement>(null);
  const focusFallback = useCallback(
    () =>
      sectionRef.current?.querySelector<HTMLElement>("button:not(:disabled)") ??
      sectionRef.current?.querySelector<HTMLElement>("h2") ??
      null,
    [],
  );
  const [decision, setDecision] = useState<{
    id: string;
    name: string;
    kind: string;
    subject?: string | null;
    subjectDropCooldownDays?: number;
    approve: boolean;
  } | null>(null);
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
  const openDecision = (next: NonNullable<typeof decision>) => {
    if (readBlocked || resolve.isPending || refreshing || refreshFailed) return;
    resolve.reset();
    setDecision(next);
  };
  const closeDecision = () => {
    if (resolve.isPending || refreshing) return;
    resolve.reset();
    setDecision(null);
  };
  const reviews = [
    ...(rows.data ?? []).flatMap((row) =>
      row.reviews
        .filter((r) => r.kind === "STUDENT_ABORT" || r.kind === "SUBJECT_DROP")
        .map((review) => ({
          ...review,
          name: row.name,
          subjectDropCooldownDays: row.subjectDropCooldownDays,
          subjectLabel:
            review.subjectName ?? review.assignment?.subject ?? null,
        })),
    ),
    ...(legacy.data ?? [])
      .filter((r) => r.kind === "STUDENT_ABORT")
      .map((review) => ({
        ...review,
        subjectDropCooldownDays: undefined as number | undefined,
        subjectLabel: null as string | null,
      })),
  ].sort((a, b) => +new Date(b.createdAt) - +new Date(a.createdAt));
  const pending = reviews.filter((r) => r.state === "PENDING");
  const completed = reviews.filter((r) => r.state !== "PENDING");
  if (denied || accessDenied)
    return (
      <section className="card space-y-4 p-5">
        <h2 className="section-title">{section}</h2>
        <StatePanel
          kind="denied"
          title={recovery("denied", { section })}
          action={
            <Button
              size="compact"
              disabled={rows.isFetching || legacy.isFetching}
              onClick={retry}
            >
              {recovery("retry", { section })}
            </Button>
          }
        />
      </section>
    );
  return (
    <section ref={sectionRef} className="card space-y-4 p-5">
      <div>
        <h2 tabIndex={-1} className="section-title">
          {t("studentHeading")}{" "}
          {hasData && (
            <span className="badge-amber ml-1">{pending.length}</span>
          )}
        </h2>
        <p className="muted mt-1 text-sm">{t("studentHelp")}</p>
      </div>
      {readFeedback}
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
              {recovery("retry", { section })}
            </Button>
          }
        >
          {recovery("refreshFailed", { section })}
        </InlineNotice>
      )}
      {(rows.data !== undefined || legacy.data !== undefined) && (
        <>
          {pending.map((review) => (
            <article
              key={review.id}
              className="space-y-3 rounded-lg border border-slate-200 p-4"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="font-semibold">
                  <ParticipantName name={review.name} />
                </h3>
                <span className="badge-amber">{workflow("needsReview")}</span>
              </div>
              <p className="muted text-sm">
                {t("studentSource")} ·{" "}
                {review.kind === "SUBJECT_DROP"
                  ? t("singleSubjectScope", {
                      subject: review.subjectLabel ?? "—",
                    })
                  : t("wholeProgram")}{" "}
                · {t("effectiveOnApproval")}
              </p>
              <p className="muted text-xs">
                {t("submittedOn", {
                  date: format.dateTime(new Date(review.createdAt), {
                    dateStyle: "medium",
                    timeStyle: "short",
                  }),
                })}
              </p>
              <p className="text-sm whitespace-pre-wrap">{review.reason}</p>
              {/* The trailing decision group shares size; timed review stays feature-owned. */}
              <div className="[&>div]:justify-end">
                <FormActions>
                  <Button
                    variant="danger"
                    size="compact"
                    disabled={
                      readBlocked ||
                      resolve.isPending ||
                      refreshing ||
                      refreshFailed
                    }
                    onClick={() =>
                      openDecision({
                        id: review.id,
                        name: review.name,
                        kind: review.kind,
                        subject: review.subjectLabel,
                        subjectDropCooldownDays: review.subjectDropCooldownDays,
                        approve: true,
                      })
                    }
                  >
                    {workflow("approve")}
                  </Button>
                  <Button
                    size="compact"
                    disabled={
                      readBlocked ||
                      resolve.isPending ||
                      refreshing ||
                      refreshFailed
                    }
                    onClick={() =>
                      openDecision({
                        id: review.id,
                        name: review.name,
                        kind: review.kind,
                        subject: review.subjectLabel,
                        approve: false,
                      })
                    }
                  >
                    {workflow("deny")}
                  </Button>
                </FormActions>
              </div>
            </article>
          ))}
          {hasData && !readError && !pending.length && (
            <p className="muted">{t("studentEmpty")}</p>
          )}
          {!!completed.length && (
            <details>
              <summary className="min-h-11 cursor-pointer py-3 text-sm font-medium lg:min-h-0 lg:py-0">
                {t("studentHistory")} ({completed.length})
              </summary>
              <div className="mt-3 space-y-2">
                {completed.map((review) => (
                  <article
                    key={review.id}
                    className="rounded-lg bg-slate-50 p-3 text-sm"
                  >
                    <span className="font-medium">{review.name}</span> ·{" "}
                    {workflow(`reviewState.${review.state}`)}
                    <p className="muted mt-1">
                      {t("studentSource")} ·{" "}
                      {review.kind === "SUBJECT_DROP"
                        ? t("singleSubjectScope", {
                            subject: review.subjectLabel ?? "—",
                          })
                        : t("wholeProgram")}
                      {review.resolvedAt
                        ? ` · ${format.dateTime(new Date(review.resolvedAt), { dateStyle: "medium", timeStyle: "short" })}`
                        : ""}
                    </p>
                  </article>
                ))}
              </div>
            </details>
          )}
        </>
      )}
      {decision && (
        <TimedActionDialog
          action={decision.approve ? "APPROVE" : "DENY"}
          target={decision.id}
          title={workflow(decision.approve ? "approve" : "deny")}
          message={`${participantNameLabel(decision.name, undefined, names("unnamed"))}${decision.kind === "SUBJECT_DROP" && decision.subject ? ` · ${decision.subject}` : ""}\n\n${
            !decision.approve
              ? workflow("denyConsequences")
              : decision.kind === "SUBJECT_DROP"
                ? workflow("approveSubjectDropConsequences", {
                    days:
                      decision.subjectDropCooldownDays ??
                      SUBJECT_DROP_COOLDOWN_DAYS,
                  })
                : workflow("approveAbortConsequences")
          }`}
          busy={resolve.isPending || refreshing}
          canConfirm={!readBlocked && !refreshFailed}
          error={resolve.error?.message}
          returnFocusFallback={focusFallback}
          onCancel={closeDecision}
          onConfirm={(ticket) => {
            if (readBlocked || resolve.isPending || refreshing || refreshFailed)
              return;
            return resolve.mutateAsync({
              id: decision.id,
              approve: decision.approve,
              ticket,
            });
          }}
        >
          {readFeedback}
        </TimedActionDialog>
      )}
    </section>
  );
}
