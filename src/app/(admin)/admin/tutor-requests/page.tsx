"use client";
import {
  useSessionAccessDenied,
  useSessionPageScroll,
} from "~/app/_components/session-view-state";
import {
  useNotificationRecordReveal,
  type NotificationRecordArrival,
} from "~/app/_components/use-notification-record-reveal";
import {
  ParticipantName,
  participantNameLabel,
} from "~/app/_components/participant-name";

import { useCallback, useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { getQueryKey } from "@trpc/react-query";
import { useFormatter, useTranslations } from "next-intl";

import { api } from "~/trpc/react";
import { AcademicError } from "~/app/_components/academic-error";
import { useReadOnly } from "~/app/_components/read-only";
import { useActionReview } from "~/app/_components/ui/action-review";
import { Button } from "~/app/_components/ui/button";
import { StatePanel } from "~/app/_components/ui/patterns";
import { QueryFeedback } from "~/app/_components/ui/query-feedback";
import { queuedApprovalId } from "~/lib/approval-outcome";
import { INTERVENTION_REVIEW_DELAY_MS } from "~/lib/confirmation-timing";
import {
  invalidateAndReport,
  type InvalidationTarget,
} from "~/lib/invalidate-refresh";
import { settleRefreshes } from "~/lib/settle-refreshes";

const invalidateIfPresent = (target?: InvalidationTarget) =>
  target ? invalidateAndReport(target) : Promise.resolve();

/**
 * Admin review of tutor lifecycle requests (opt-out / reentry). Opt-out approvals are gated until
 * the request's stamped cooldown elapses; on approval a follow-up prompt offers to re-queue the tutor's
 * tutees onto the signup page. VIEWER is read-only.
 */
export default function TutorRequestsPage() {
  const programFormat = useFormatter();
  const t = useTranslations();
  const interventions = useTranslations("admin.interventions");
  const readOnly = useReadOnly();
  const utils = api.useUtils();
  const queryClient = useQueryClient();
  const [accessDenied, setAccessDenied] = useState(false);
  const requests = api.admin.tutorRequests.useQuery(undefined, {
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
  const denied = useSessionAccessDenied(accessState(requests));
  if (accessDenied !== denied) setAccessDenied(denied);
  const queueRef = useRef<HTMLDivElement>(null);
  const pageHeadingRef = useRef<HTMLHeadingElement>(null);
  const returnFocusFallback = useCallback(
    () =>
      queueRef.current?.querySelector<HTMLElement>("button:not(:disabled)") ??
      pageHeadingRef.current ??
      null,
    [],
  );
  const review = useActionReview();
  const revokeReview = review.revoke;
  useEffect(() => {
    if (denied) {
      revokeReview();
      queryClient.removeQueries({
        queryKey: getQueryKey(api.admin.tutorRequests, undefined, "query"),
      });
    }
  }, [denied, revokeReview, queryClient]);
  const readBlocked = requests.data === undefined || !!requests.error;
  const [arrival, setArrival] = useState<NotificationRecordArrival | null>(
    null,
  );
  const arrivalSequence = useRef(0);
  // The authorized queue read resolves delayed source links without a second
  // navigation, and the shared waiter relinquishes focus after user interaction.
  useEffect(() => {
    const reveal = () => {
      const hash = window.location.hash;
      setArrival(
        /^#request-[a-zA-Z0-9_-]{1,128}$/.test(hash)
          ? {
              hash,
              pathname: window.location.pathname,
              sequence: ++arrivalSequence.current,
            }
          : null,
      );
    };
    reveal();
    window.addEventListener("hashchange", reveal);
    window.addEventListener("popstate", reveal);
    return () => {
      window.removeEventListener("hashchange", reveal);
      window.removeEventListener("popstate", reveal);
    };
  }, []);
  useNotificationRecordReveal(
    arrival,
    !!arrival &&
      !readBlocked &&
      !denied &&
      !requests.isFetching &&
      !!requests.data?.some(
        (request) => `#request-${request.id}` === arrival.hash,
      ),
    (cancelled) =>
      setArrival((current) =>
        current?.sequence === cancelled.sequence ? null : current,
      ),
  );
  const section = t("admin.tutorRequests.title");
  useSessionPageScroll({
    id: "tutor-requests-v1",
    ready: requests.data !== undefined && !denied,
    enabled: !denied,
  });
  const retry = () => {
    void requests.refetch();
  };

  // After an opt-out approval, offer to re-queue that tutor's tutees.
  const [requeue, setRequeue] = useState<{
    tutorId: string;
    name: string;
    count: number;
  } | null>(null);

  const decide = api.admin.decideTutorRequest.useMutation();
  const requeueTutees = api.admin.requeueTutorTutees.useMutation();

  const onDecide = (
    req: {
      id: string;
      kind: string;
      reason: string | null;
      tutor: { id: string; englishName: string };
      affectedTutees: number;
    },
    approve: boolean,
  ) => {
    if (readBlocked || readOnly || review.blocked(req.id)) return;
    const tutorLabel = participantNameLabel(
      req.tutor.englishName,
      undefined,
      t("participantNames.unnamed"),
    );
    const kindLabel = t(`admin.tutorRequests.kind.${req.kind}`);
    const actionLabel = t(
      approve ? "admin.tutorRequests.approve" : "admin.tutorRequests.deny",
    );
    const title = approve
      ? req.kind === "OPT_OUT"
        ? interventions("confirmApproveOptOutTitle")
        : interventions("confirmApproveReentryTitle")
      : interventions("confirmDenyTutorReqTitle");
    const description = approve
      ? req.kind === "OPT_OUT"
        ? interventions("confirmApproveOptOut")
        : interventions("confirmApproveReentry")
      : interventions("confirmDenyTutorReq");
    review.open({
      key: req.id,
      title,
      description,
      confirmLabel: actionLabel,
      confirmVariant: approve ? "primary" : "danger",
      tone: "warning",
      confirmDelayMs:
        req.kind === "OPT_OUT" && approve
          ? INTERVENTION_REVIEW_DELAY_MS
          : undefined,
      details: (
        <div className="space-y-2 text-sm">
          <p className="font-medium text-slate-900">
            {tutorLabel} ({kindLabel})
          </p>
          {req.reason && (
            <p className="whitespace-pre-wrap text-slate-700">{req.reason}</p>
          )}
        </div>
      ),
      commit: async () => {
        const result = await decide.mutateAsync({ requestId: req.id, approve });
        if (approve && req.kind === "OPT_OUT" && req.affectedTutees > 0) {
          setRequeue({
            tutorId: req.tutor.id,
            name: req.tutor.englishName,
            count: req.affectedTutees,
          });
        }
        return result;
      },
      refresh: () =>
        settleRefreshes([
          () => invalidateAndReport(utils.admin.tutorRequests),
          () => invalidateIfPresent(utils.admin?.tutors),
          () => invalidateIfPresent(utils.admin?.navQueueCounts),
          () => invalidateIfPresent(utils.admin?.activitySummary),
          () => invalidateIfPresent(utils.tutor?.me),
          () => invalidateIfPresent(utils.tutor?.myStatusRequest),
        ]),
      approvalId: queuedApprovalId,
      returnFocusFallback,
      renderError: (message) => <AcademicError message={message} />,
    });
  };

  const list = requests.data ?? [];
  if (denied)
    return (
      <div className="space-y-6">
        <h1 className="page-title">{section}</h1>
        <StatePanel
          kind="denied"
          title={t("managementRecovery.denied", { section })}
          action={
            <Button
              size="compact"
              disabled={requests.isFetching}
              onClick={retry}
            >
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
        <h1 ref={pageHeadingRef} tabIndex={-1} className="page-title">
          {t("admin.tutorRequests.title")}
        </h1>
        <p className="muted mt-1">{t("admin.tutorRequests.help")}</p>
      </div>

      <QueryFeedback
        hasData={requests.data !== undefined}
        loading={requests.data === undefined && !requests.error}
        error={!!requests.error}
        retrying={requests.isFetching}
        loadingTitle={t("managementRecovery.loading", { section })}
        errorTitle={t(
          requests.data === undefined
            ? "managementRecovery.loadFailed"
            : "managementRecovery.refreshFailed",
          { section },
        )}
        retryLabel={t("managementRecovery.retry", { section })}
        onRetry={retry}
      />

      {requeue && (
        <div className="card warning-surface px-4 py-3">
          <p className="text-sm text-amber-900">
            {t("admin.tutorRequests.requeuePrompt", {
              name: participantNameLabel(
                requeue.name,
                undefined,
                t("participantNames.unnamed"),
              ),
              count: requeue.count,
            })}
          </p>
          <div className="mt-2 flex gap-2">
            <button
              type="button"
              className="btn-danger btn-sm"
              onClick={() => {
                const key = `requeue:${requeue.tutorId}`;
                if (readBlocked || readOnly || review.blocked(key)) return;
                const tutorLabel = participantNameLabel(
                  requeue.name,
                  undefined,
                  t("participantNames.unnamed"),
                );
                review.open({
                  key,
                  title: interventions("confirmRequeueTuteesTitle"),
                  description: interventions("confirmRequeueTutees"),
                  confirmLabel: t("admin.tutorRequests.requeueConfirm"),
                  confirmVariant: "danger",
                  tone: "warning",
                  confirmDelayMs: INTERVENTION_REVIEW_DELAY_MS,
                  details: (
                    <p className="text-sm font-medium text-slate-900">
                      {t("admin.tutorRequests.requeuePrompt", {
                        name: tutorLabel,
                        count: requeue.count,
                      })}
                    </p>
                  ),
                  reason: {
                    label: t("actionReview.reasonLabel"),
                    placeholder: t("actionReview.reasonPlaceholder"),
                    required: true,
                  },
                  commit: async (reason) => {
                    const result = await requeueTutees.mutateAsync({
                      tutorId: requeue.tutorId,
                      reason,
                    });
                    setRequeue(null);
                    return result;
                  },
                  refresh: () =>
                    settleRefreshes([
                      () => invalidateAndReport(utils.admin.tutorRequests),
                      () => invalidateIfPresent(utils.admin?.tutees),
                      () => invalidateIfPresent(utils.admin?.pairings),
                      () => invalidateIfPresent(utils.admin?.assignmentWorkloads),
                      () => invalidateIfPresent(utils.admin?.pendingSignupCount),
                      () => invalidateIfPresent(utils.admin?.navQueueCounts),
                      () => invalidateIfPresent(utils.admin?.activitySummary),
                      () => invalidateIfPresent(utils.studentWorkflow),
                      () => invalidateIfPresent(utils.student?.me),
                      () => invalidateIfPresent(utils.tutor?.myPairings),
                      () => invalidateIfPresent(utils.tutor?.workloadPreference),
                    ]),
                  approvalId: queuedApprovalId,
                  returnFocusFallback,
                  renderError: (message) => <AcademicError message={message} />,
                });
              }}
              disabled={
                readBlocked ||
                review.busy ||
                review.blocked(`requeue:${requeue.tutorId}`)
              }
            >
              {t("admin.tutorRequests.requeueConfirm")}
            </button>
            <button
              type="button"
              className="btn-secondary btn-sm"
              onClick={() => setRequeue(null)}
            >
              {t("admin.tutorRequests.requeueDismiss")}
            </button>
          </div>
        </div>
      )}

      <div ref={queueRef} className="space-y-3">
        {list.map((req) => (
          <div
            key={req.id}
            id={`request-${req.id}`}
            className="card flex flex-wrap items-center justify-between gap-3 p-4"
          >
            <div className="min-w-0">
              <p className="font-medium text-slate-900">
                <ParticipantName name={req.tutor.englishName} />{" "}
                <span
                  className={
                    req.kind === "OPT_OUT" ? "badge-amber" : "badge-green"
                  }
                >
                  {t(`admin.tutorRequests.kind.${req.kind}`)}
                </span>
              </p>
              {req.reason && <p className="muted mt-1 text-sm">{req.reason}</p>}
              <p className="muted mt-1 text-xs">
                {req.kind === "OPT_OUT" && req.eligibleAt
                  ? req.approvable
                    ? t("admin.tutorRequests.cooldownDone")
                    : t("admin.tutorRequests.cooldownUntil", {
                        date: programFormat.dateTime(new Date(req.eligibleAt), {
                          dateStyle: "medium",
                        }),
                      })
                  : null}
                {req.kind === "OPT_OUT" && req.affectedTutees > 0
                  ? ` · ${t("admin.tutorRequests.affected", { count: req.affectedTutees })}`
                  : ""}
              </p>
            </div>
            {!readOnly && (
              <div className="flex gap-2">
                <button
                  type="button"
                  className="btn-primary btn-sm"
                  disabled={
                    readBlocked ||
                    !req.approvable ||
                    review.busy ||
                    review.blocked(req.id)
                  }
                  title={
                    !req.approvable
                      ? t("admin.tutorRequests.notYet")
                      : undefined
                  }
                  onClick={() => onDecide(req, true)}
                >
                  {t("admin.tutorRequests.approve")}
                </button>
                <button
                  type="button"
                  className="btn-danger btn-sm"
                  disabled={
                    readBlocked || review.busy || review.blocked(req.id)
                  }
                  onClick={() => onDecide(req, false)}
                >
                  {t("admin.tutorRequests.deny")}
                </button>
              </div>
            )}
          </div>
        ))}
        {!requests.error && requests.data?.length === 0 && (
          <p className="muted">{t("admin.tutorRequests.empty")}</p>
        )}
      </div>
    </div>
  );
}
