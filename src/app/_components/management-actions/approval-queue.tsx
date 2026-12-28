import Link from "next/link";
import { useContext, useEffect, useState } from "react";
import { QueryClientContext } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { HEAD_APPROVAL_OPERATIONS } from "~/lib/approval-policy";
import { localizeClientError } from "~/lib/account-error-message";
import {
  viewEnum,
  viewFields,
  viewIdentifier,
  viewPage,
} from "~/lib/session-view-state";
import { trpcProcedureKey, trpcQueryKey } from "~/lib/trpc-query-key";
import { api } from "~/trpc/react";
import {
  useSessionAccessDenied,
  useSessionPageScroll,
  useSessionViewState,
  useSessionViewVerified,
} from "../session-view-state";
import { Button, ChoiceButton } from "../ui/button";
import { FilterToolbar, InlineNotice, StatePanel } from "../ui/patterns";
import { QueryFeedback } from "../ui/query-feedback";
import { StatusToast } from "../ui/top-toast";
import { useSafeLocale } from "../use-safe-locale";
import { useWorkspaceRealtime } from "../use-workspace-realtime";
import { RequestCard } from "./request-card";
import { ReviewerNotificationRefresh } from "./reviewer-notification-refresh";
import type {
  ActionFailureHandler,
  ApprovalListView,
  ApprovalState,
  ClearActionFailureHandler,
} from "./types";
import { useApprovalRefresh } from "./use-approval-refresh";

export function ApprovalQueue({
  reviewer,
  requestId,
  allStatuses,
  embedded = false,
  searchParams,
  onReplaceUrl,
  onActionFailure,
  onClearActionFailure,
}: {
  reviewer: boolean;
  requestId?: string;
  allStatuses: boolean;
  embedded?: boolean;
  searchParams?: URLSearchParams;
  onReplaceUrl?: (url: string) => void;
  onActionFailure: ActionFailureHandler;
  onClearActionFailure: ClearActionFailureHandler;
}) {
  const t = useTranslations("approvals");
  const recovery = useTranslations("managementRecovery");
  const common = useTranslations("common");
  const workflows = useTranslations("workflows");
  const locale = useSafeLocale();
  const [emailRetryNotice, setEmailRetryNotice] = useState(false);
  const [savedSeq, setSavedSeq] = useState(0);
  const paramsString = embedded ? "" : (searchParams?.toString() ?? "");
  const selectedStatus = embedded ? null : (searchParams?.get("status") ?? null);
  const selectedPage = embedded ? 0 : Number(searchParams?.get("page") ?? 0);
  const urlState: ApprovalState | "" =
    selectedStatus &&
    ["PENDING", "APPROVED", "REJECTED", "CANCELLED"].includes(selectedStatus)
      ? (selectedStatus as ApprovalState)
      : allStatuses || !reviewer
        ? ""
        : "PENDING";
  const explicit =
    !embedded &&
    (Boolean(
      (searchParams?.has("status") ?? false) ||
        (searchParams?.has("page") ?? false) ||
        (searchParams?.has("requester") ?? false),
    ) ||
      !!requestId);
  const urlPage = viewPage(selectedPage) ?? 0;
  const [knownRequesterKey, setKnownRequesterKey] = useState<string | null>(
    null,
  );
  const requesters =
    knownRequesterKey === null
      ? null
      : (JSON.parse(knownRequesterKey) as string[]);
  const [accessDenied, setAccessDenied] = useState(false);
  const verified = useSessionViewVerified();
  const [embeddedView, setEmbeddedView] = useState<ApprovalListView>({
    state: reviewer ? "PENDING" : "",
    page: 0,
    requesterId: "",
  });
  const [remembered, setRemembered] = useSessionViewState<ApprovalListView>({
    id: "approvals.list.v1",
    initialState: {
      state: reviewer ? "PENDING" : "",
      page: 0,
      requesterId: "",
    },
    scope: reviewer ? "reviewer" : "own",
    enabled: !embedded && !accessDenied,
    parse: viewFields({
      state: viewEnum(["", "PENDING", "APPROVED", "REJECTED", "CANCELLED"]),
      page: viewPage,
      // Shape-check while loading; validate against the full current requester catalogue after success.
      requesterId: (value) =>
        !reviewer
          ? value === ""
            ? ""
            : undefined
          : requesters === null
            ? viewIdentifier(value)
            : viewEnum(["", ...requesters])(value),
    }),
  });
  const rawRequester =
    !embedded && reviewer ? (searchParams?.get("requester") ?? "") : "";
  const urlRequester =
    requesters !== null && !requesters.includes(rawRequester)
      ? ""
      : (viewIdentifier(rawRequester) ?? "");
  const [pendingUrlView, setPendingUrlView] = useState<{
    query: string;
    value: ApprovalListView;
  } | null>(null);
  // Keep a control's immediate response while Next commits router.replace. A
  // different URL (including a banner link) always starts with its explicit values.
  const current = embedded
    ? embeddedView
    : pendingUrlView?.query === paramsString
      ? pendingUrlView.value
      : explicit
        ? { state: urlState, page: urlPage, requesterId: urlRequester }
        : remembered;
  const { state, page, requesterId } = current;
  useEffect(() => {
    if (!embedded && explicit && verified && !requestId)
      setRemembered({
        state: urlState,
        page: urlPage,
        requesterId: urlRequester,
      });
  }, [
    embedded,
    explicit,
    verified,
    requestId,
    urlState,
    urlPage,
    urlRequester,
    setRemembered,
  ]);
  // Persist list state in the URL on the standalone route; embedded mode stays strictly local.
  const navigateList = (change: Partial<ApprovalListView>) => {
    if (embedded) {
      setEmbeddedView((old) => ({ ...old, ...change }));
      return;
    }
    const next = { state, page, requesterId, ...change };
    setPendingUrlView({ query: paramsString, value: next });
    setRemembered(next);
    const search = new URLSearchParams({ status: next.state || "all" });
    if (next.page) search.set("page", String(next.page));
    if (next.requesterId) search.set("requester", next.requesterId);
    onReplaceUrl?.(`/admin/approvals?${search.toString()}`);
  };
  const utils = api.useUtils();
  const queryClient = useContext(QueryClientContext);
  const queueInput = {
    state: requestId ? undefined : state || undefined,
    page: requestId ? 0 : page,
    requesterId: requestId ? undefined : requesterId || undefined,
    requestId,
  };
  const queue = api.approval.list.useQuery(queueInput, {
    enabled: !accessDenied,
  });
  useWorkspaceRealtime({
    enabled: !accessDenied,
    topics: ["staff", "resync"],
    onEvent: () => {
      void utils.approval.list.invalidate(undefined, undefined, {
        cancelRefetch: false,
      });
    },
  });
  const denied = useSessionAccessDenied({
    ...queue,
    denialKey: "approval-queue",
    queryKey: trpcQueryKey(api.approval.list, ["approval", "list"], queueInput),
  });
  if (accessDenied !== denied) setAccessDenied(denied);
  useEffect(() => {
    if (!denied || !queryClient) return;
    queryClient.removeQueries({
      queryKey: trpcProcedureKey(api.approval.list, ["approval", "list"]),
      exact: false,
    });
  }, [denied, queryClient]);
  const requesterKey = queue.data
    ? JSON.stringify(queue.data.requesters.map((user) => user.id))
    : null;
  // Catalogue changes validate recalled filters in the same render cycle;
  // temporary read failures retain the last authorized catalogue.
  if (requesterKey !== null && !denied && requesterKey !== knownRequesterKey)
    setKnownRequesterKey(requesterKey);
  useSessionPageScroll({
    id: "approvals",
    scope: JSON.stringify([requestId ?? "all", state, page, requesterId]),
    ready: !!queue.data,
    enabled: !embedded && !denied,
  });
  const {
    refreshing,
    refreshFailed,
    activeWriteIds,
    tryBeginWrite,
    endWrite,
    refresh,
  } = useApprovalRefresh({
    utils,
    refetchQueue: () => queue.refetch({ throwOnError: true }),
  });

  if (denied)
    return (
      <StatePanel
        kind="denied"
        as={embedded ? "h4" : "h1"}
        title={recovery("denied", { section: t("title") })}
      >
        {localizeClientError(
          queue.error,
          locale,
          recovery("denied", { section: t("title") }),
        )}
      </StatePanel>
    );
  return (
    <div className="space-y-6">
      {embedded ? (
        <div>
          <h4 className="text-base font-semibold text-slate-900">
            {t(reviewer ? "reviewQueue" : "myRequests")}
          </h4>
          <p className="muted mt-1 text-sm">
            {t(reviewer ? "subtitle" : "ownSubtitle")}
          </p>
        </div>
      ) : (
        <header>
          <h1 className="page-title">{t("title")}</h1>
          <p className="mt-2 text-sm font-semibold text-slate-800">
            {t(reviewer ? "reviewQueue" : "myRequests")}
          </p>
          <p className="muted mt-2 max-w-2xl">
            {t(reviewer ? "subtitle" : "ownSubtitle")}
          </p>
          <p className="muted mt-2 max-w-2xl text-sm">{t("reviewPermissions")}</p>
        </header>
      )}
      {refreshFailed && (
        <InlineNotice
          tone="warning"
          announcement="alert"
          action={
            <Button
              size="compact"
              disabled={refreshing}
              onClick={() => void refresh()}
            >
              {recovery("retry", { section: t("title") })}
            </Button>
          }
        >
          {recovery("refreshFailed", { section: t("title") })}
        </InlineNotice>
      )}
      <div className="card p-4">
        <FilterToolbar
          label={t("status")}
          summary={
            queue.data ? (
              <p role="status" className="muted text-sm">
                {t("count", { count: queue.data.total })}
              </p>
            ) : undefined
          }
        >
          {!requestId && (
            <div
              role="group"
              aria-label={t("status")}
              className="flex flex-wrap gap-2"
            >
              {(
                ["PENDING", "APPROVED", "REJECTED", "CANCELLED", ""] as const
              ).map((value) => (
                <ChoiceButton
                  key={value}
                  selected={state === value}
                  onClick={() => navigateList({ state: value, page: 0 })}
                >
                  {value ? t(`states.${value}`) : t("allStates")}
                </ChoiceButton>
              ))}
            </div>
          )}
          {queue.data?.canReview && !requestId && (!embedded || reviewer) && (
            <label className="min-w-48">
              <span className="label">{t("requester")}</span>
              {/* Native inputs declare their own padding/min-height after shared
                  controls; keep this toolbar's desktop baseline explicit. */}
              <select
                className="select control-compact mt-1 block w-full lg:min-h-8 lg:py-1"
                value={requesterId}
                onChange={(e) =>
                  navigateList({ requesterId: e.target.value, page: 0 })
                }
              >
                <option value="">{t("allUsers")}</option>
                {queue.data.requesters.map((u) => (
                  <option key={u.id} value={u.id}>
                    {u.label}
                  </option>
                ))}
              </select>
            </label>
          )}
          <Button
            size="compact"
            onClick={() => void refresh()}
            disabled={queue.isFetching}
          >
            {t("refresh")}
          </Button>
          {queue.data?.canReview && !queue.error && (!embedded || reviewer) && (
            <ReviewerNotificationRefresh />
          )}
          {requestId && !embedded && (
            <Link className="link" href="/admin/approvals?status=all">
              {t("allRequests")}
            </Link>
          )}
        </FilterToolbar>
      </div>
      {savedSeq > 0 && (
        <StatusToast
          key={`approval-saved-${savedSeq}`}
          tone="success"
          announcement="status"
          onDismiss={() => setSavedSeq(0)}
        >
          {workflows("saved")}
        </StatusToast>
      )}
      {emailRetryNotice && (
        <InlineNotice
          tone="warning"
          announcement="status"
          action={
            <Button
              size="compact"
              onClick={() => setEmailRetryNotice(false)}
            >
              {common("dismiss")}
            </Button>
          }
        >
          <p>{t("emailRetry")}</p>
        </InlineNotice>
      )}
      <QueryFeedback
        hasData={queue.data !== undefined}
        loading={queue.isLoading}
        error={!!queue.error}
        retrying={queue.isFetching}
        headingAs={embedded ? "p" : "h2"}
        loadingTitle={t("loading")}
        errorTitle={recovery("loadFailed", { section: t("title") })}
        errorDetail={queue.error?.message}
        retryLabel={recovery("retry", { section: t("title") })}
        onRetry={() => void queue.refetch()}
      />
      {queue.data?.rows.map((request) => (
        <RequestCard
          key={request.id}
          request={request}
          embedded={embedded}
          explicitRequest={Boolean(requestId)}
          canReview={
            (!embedded || reviewer) &&
            // The server evaluates payload-dependent reversals and live reviewer authority.
            (request.canDecide ??
              (queue.data.canReview &&
                (request.requesterId !== queue.data.viewerId ||
                  queue.data.headReviewer) &&
                (!HEAD_APPROVAL_OPERATIONS.has(request.operation) ||
                  queue.data.headReviewer)))
          }
          canCancel={request.requesterId === queue.data.viewerId}
          refreshBlocked={refreshing || refreshFailed}
          writeInFlight={activeWriteIds.has(request.id)}
          tryBeginWrite={tryBeginWrite}
          endWrite={endWrite}
          onChanged={async (operation) => {
            if (embedded) setSavedSeq((value) => value + 1);
            await refresh(operation);
          }}
          onEmailRetryNeeded={() => setEmailRetryNotice(true)}
          onActionFailure={onActionFailure}
          onClearActionFailure={onClearActionFailure}
        />
      ))}
      {queue.data?.total === 0 && (
        <div className="card p-10 text-center">
          <p className="font-medium text-slate-800">{t("empty")}</p>
          <p className="muted mt-2 text-sm">
            {t(
              requestId
                ? "missingHint"
                : reviewer
                  ? "emptyHint"
                  : "ownEmptyHint",
            )}
          </p>
          {requestId && !embedded && (
            <Link
              className="link mt-3 inline-block"
              href="/admin/approvals?status=all"
            >
              {t("allRequests")}
            </Link>
          )}
        </div>
      )}
      {/* A resolved final row can leave a stale nonzero page. Keep its way back
          even when the refreshed total fits on one page (or is now empty). */}
      {!requestId && queue.data && (queue.data.total > 25 || page > 0) && (
        <div className="flex gap-2">
          <button
            type="button"
            className="btn-secondary"
            disabled={page === 0 || queue.isFetching}
            onClick={() => navigateList({ page: page - 1 })}
          >
            {t("previous")}
          </button>
          <button
            type="button"
            className="btn-secondary"
            disabled={(page + 1) * 25 >= queue.data.total || queue.isFetching}
            onClick={() => navigateList({ page: page + 1 })}
          >
            {t("next")}
          </button>
        </div>
      )}
    </div>
  );
}
