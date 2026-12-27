"use client";

import Link from "next/link";
import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { QueryClientContext } from "@tanstack/react-query";
import { useFormatter, useTranslations } from "next-intl";
import { api } from "~/trpc/react";
import { getQueryKey } from "@trpc/react-query";
import { queuedApprovalId } from "~/lib/approval-outcome";
import { translationAccess } from "~/lib/translation-access";
import { TRANSLATION_PAGE_MISSING } from "~/lib/translation-review-errors";
import {
  invalidateAndReport,
  refreshAndRead,
  resolveTrpcQueryKey,
} from "~/lib/invalidate-refresh";
import { settleRefreshes } from "~/lib/settle-refreshes";
import { viewAccessDenied, viewEnum, viewPage } from "~/lib/session-view-state";
import { Pager } from "./ui/pager";
import {
  useSessionAccessDenied,
  useSessionViewState,
} from "./session-view-state";
import { useActionReview } from "./ui/action-review";
import { ChoiceButton } from "./ui/button";
import { FilterToolbar } from "./ui/patterns";
import { StatusToast } from "./ui/top-toast";
import { Markdown } from "./markdown";
import { TranslationReviewError } from "./translation-review-error";
import { useSafeLocale } from "./use-safe-locale";
import { localizeClientError } from "~/lib/account-error-message";

const REVIEW_FILTERS = ["PENDING", "APPROVED", "REJECTED", "ALL"] as const;
type ReviewFilter = (typeof REVIEW_FILTERS)[number];
const operationLabels: Record<
  string,
  "strings" | "content" | "news" | "sections" | "pages"
> = {
  "localization.setString": "strings",
  "home.setContent": "content",
  "home.setNewsTranslation": "news",
  "home.setSectionTranslation": "sections",
  "home.setPageTitle": "pages",
};

/** Review authority is independent of Translator assignment. Coordinator clicks queue
 * an Admin/Head request through the server; they never optimistically publish a draft. */
export function TranslationReview({
  concealed = false,
}: { concealed?: boolean } = {}) {
  const t = useTranslations("translationEditor");
  const locale = useSafeLocale();
  const queryClient = useContext(QueryClientContext);
  const workflow = useTranslations("workflows");
  const format = useFormatter();
  const [accessDenied, setAccessDenied] = useState(false);
  const me = api.account.me.useQuery();
  const access = translationAccess(me.data);
  const viewEnabled = !concealed && !accessDenied && access.enter;
  const [page, setPage] = useSessionViewState({
    id: "translation-review.page.v1",
    initialState: 0,
    parse: viewPage,
    enabled: viewEnabled,
  });
  const [state, setState] = useSessionViewState<ReviewFilter>({
    id: "translation-review.state.v1",
    initialState: "PENDING",
    parse: viewEnum(REVIEW_FILTERS),
    enabled: viewEnabled,
  });
  const [requested, setRequested] = useState<Record<string, string>>({});
  const [missingPages, setMissingPages] = useState<Record<string, boolean>>({});
  const [previewDrafts, setPreviewDrafts] = useState<Record<string, boolean>>(
    {},
  );
  const [approvedToastKey, setApprovedToastKey] = useState(0);
  const listContainerRef = useRef<HTMLDivElement>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const queueFocusFallback = useCallback(
    () =>
      listContainerRef.current?.querySelector<HTMLElement>(
        "article button:not(:disabled)",
      ) ??
      headingRef.current ??
      null,
    [],
  );
  const acceptedIds = useRef(new Set<string>());
  const [accepted, setAccepted] = useState<ReadonlySet<string>>(new Set());
  const admission = useRef(false);
  const synchronizationAllowed = useRef(false);
  const ownerActive = useRef(false);
  useLayoutEffect(() => {
    ownerActive.current = true;
    return () => {
      ownerActive.current = false;
    };
  }, []);
  const submittedRead = useRef<{
    excludeKey: ReturnType<typeof getQueryKey>;
    run: () => Promise<unknown>;
  } | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshError, setRefreshError] = useState<Error | null>(null);
  const review = useActionReview();
  const reviewInput = { page, state: state === "ALL" ? undefined : state };
  const rows = api.translationReview.list.useQuery(reviewInput, {
    // Current page labels must revalidate on return after a title/slug edit.
    enabled: !concealed && access.enter,
    staleTime: 0,
  });
  const utils = api.useUtils();
  const denied = useSessionAccessDenied(
    ...[
      { ...me, queryKey: getQueryKey(api.account.me, undefined, "query") },
      {
        ...rows,
        denialKey: "review",
        queryKey: getQueryKey(api.translationReview.list, reviewInput, "query"),
      },
    ].map((query) => ({
      ...query,
      isSuccess: query.isSuccess && query.data != null,
    })),
  );
  if (accessDenied !== denied) setAccessDenied(denied);
  useLayoutEffect(() => {
    synchronizationAllowed.current = !concealed && !denied && access.enter;
  });
  const liveState = useRef({
    readError: false,
    refreshError: false,
    decidePending: false,
    refreshing: false,
    publish: false,
    page,
    state,
  });
  const revokeReview = review.revoke;
  useEffect(() => {
    if (concealed || denied || !access.enter || !access.publish) revokeReview();
  }, [concealed, denied, access.enter, access.publish, revokeReview]);
  const refresh = async (throwOnError = false) => {
    setRefreshing(true);
    try {
      if (!ownerActive.current || !synchronizationAllowed.current)
        throw new Error(t("acceptedRefreshFailed"));
      const submitted = submittedRead.current;
      const invalidations = await Promise.allSettled([
        invalidateAndReport(
          utils.translationReview.list,
          submitted ? { excludeKey: submitted.excludeKey } : undefined,
        ),
        ...(utils.translationReview.pendingCount
          ? [invalidateAndReport(utils.translationReview.pendingCount)]
          : []),
        invalidateAndReport(utils.localization.strings),
        ...(utils.localization?.overrides
          ? [invalidateAndReport(utils.localization.overrides)]
          : []),
        invalidateAndReport(utils.home),
        ...(utils.admin?.navQueueCounts
          ? [invalidateAndReport(utils.admin.navQueueCounts)]
          : []),
        ...(utils.admin?.activitySummary
          ? [invalidateAndReport(utils.admin.activitySummary)]
          : []),
      ]);
      if (!ownerActive.current || !synchronizationAllowed.current)
        throw new Error(t("acceptedRefreshFailed"));
      for (const result of invalidations) {
        if (
          result.status === "rejected" &&
          viewAccessDenied(result.reason as { data?: { code?: string } })
        )
          throw result.reason as unknown;
      }
      // Avoid default cancelRefetch cancelling the exact list fetch ourselves.
      await settleRefreshes([
        async () => {
          for (const result of invalidations)
            if (result.status === "rejected") throw result.reason as unknown;
        },
        async () => {
          await submitted?.run();
        },
        async () => {
          await me.refetch({ throwOnError: true });
        },
      ]);
      setRefreshError(null);
    } catch (error) {
      if (throwOnError) throw error;
      setRefreshError(
        error instanceof Error ? error : new Error(String(error)),
      );
    } finally {
      setRefreshing(false);
    }
  };
  const decide = api.translationReview.decide.useMutation({
    onSuccess: async (_result, input) => {
      if (input.approve === false) return;
      acceptedIds.current.add(input.id);
      setAccepted((previous) => new Set(previous).add(input.id));
      setApprovedToastKey((value) => value + 1);
      await refresh();
      if (
        typeof document !== "undefined" &&
        (!document.activeElement || document.activeElement === document.body)
      ) {
        queueFocusFallback()?.focus();
      }
    },
    onError: async (error, input) => {
      if (error.message === TRANSLATION_PAGE_MISSING)
        setMissingPages((previous) => ({ ...previous, [input.id]: true }));
      if (input.approve !== false && error.data?.approvalId) {
        const id = error.data.approvalId;
        acceptedIds.current.add(input.id);
        setAccepted((previous) => new Set(previous).add(input.id));
        setRequested((previous) => ({ ...previous, [input.id]: id }));
        await refresh();
      }
    },
    onSettled: () => {
      admission.current = false;
    },
  });
  const missingRead =
    (me.isSuccess && me.data == null) ||
    (rows.isSuccess && (rows.data == null || !Array.isArray(rows.data.items)));
  const readError =
    me.error ?? rows.error ?? (missingRead ? new Error(t("readFailed")) : null);
  useLayoutEffect(() => {
    liveState.current = {
      readError: !!readError,
      refreshError: !!refreshError,
      decidePending: decide.isPending,
      refreshing,
      publish: access.publish,
      page,
      state,
    };
  });
  const blocked =
    concealed ||
    decide.isPending ||
    review.busy ||
    refreshing ||
    !!readError ||
    !!refreshError;
  const retryRead = () => {
    if (!ownerActive.current || concealed || refreshing || admission.current)
      return;
    if (refreshError && !denied) {
      void refresh();
      return;
    }
    setRefreshing(true);
    void settleRefreshes([
      async () => {
        await me.refetch();
      },
      async () => {
        await rows.refetch();
      },
    ])
      .catch(() => undefined)
      .finally(() => setRefreshing(false));
  };
  const submitDecision = (
    id: string,
    approve: boolean,
    expectedUpdatedAt: Date,
  ) => {
    if (
      !ownerActive.current ||
      admission.current ||
      blocked ||
      acceptedIds.current.has(id) ||
      !access.enter
    )
      return;
    admission.current = true;
    const scope = { page, state: state === "ALL" ? undefined : state };
    const scopeQueryKey =
      resolveTrpcQueryKey(api.translationReview.list, scope) ??
      getQueryKey(api.translationReview.list, scope, "query");
    submittedRead.current = {
      excludeKey: scopeQueryKey,
      run: async () => {
        const data = await refreshAndRead(
          utils.translationReview.list,
          scope,
          [],
          {
            queryClient,
            queryKey: resolveTrpcQueryKey(api.translationReview.list, scope),
          },
        );
        if (data == null || !Array.isArray(data.items))
          throw new Error(t("readFailed"));
      },
    };
    decide.mutate({ id, approve, expectedUpdatedAt });
  };
  const openRejectReview = (
    draft: NonNullable<typeof rows.data>["items"][number],
  ) => {
    if (
      !ownerActive.current ||
      admission.current ||
      blocked ||
      acceptedIds.current.has(draft.id) ||
      !access.publish
    )
      return;
    const payload = draft.payload as Record<string, unknown>;
    const summaryParts = [
      t(operationLabels[draft.operation] ?? "website"),
      typeof payload.locale === "string" ? payload.locale : null,
      typeof payload.key === "string"
        ? payload.key
        : typeof payload.title === "string"
          ? payload.title
          : (draft.pageTarget?.address ?? null),
    ].filter((part): part is string => Boolean(part));
    review.open({
      key: draft.id,
      title: t("rejectConfirmTitle"),
      description: t("rejectConfirmHelp"),
      confirmLabel: workflow("rejectDraft"),
      details: summaryParts.length ? (
        <p className="text-sm font-medium text-slate-800 [overflow-wrap:anywhere]">
          {summaryParts.join(" · ")}
        </p>
      ) : undefined,
      commit: async () => {
        const current = liveState.current;
        if (
          !ownerActive.current ||
          !synchronizationAllowed.current ||
          !current.publish ||
          admission.current ||
          acceptedIds.current.has(draft.id) ||
          current.decidePending ||
          current.refreshing ||
          current.readError ||
          current.refreshError
        )
          throw new Error(t("readFailed"));
        admission.current = true;
        const scope = {
          page: current.page,
          state: current.state === "ALL" ? undefined : current.state,
        };
        const scopeQueryKey =
          resolveTrpcQueryKey(api.translationReview.list, scope) ??
          getQueryKey(api.translationReview.list, scope, "query");
        submittedRead.current = {
          excludeKey: scopeQueryKey,
          run: async () => {
            const data = await refreshAndRead(
              utils.translationReview.list,
              scope,
              [],
              {
                queryClient,
                queryKey: resolveTrpcQueryKey(
                  api.translationReview.list,
                  scope,
                ),
              },
            );
            if (data == null) throw new Error(t("readFailed"));
          },
        };
        try {
          const result = await decide.mutateAsync({
            id: draft.id,
            approve: false,
            expectedUpdatedAt: draft.updatedAt,
          });
          acceptedIds.current.add(draft.id);
          setAccepted((previous) => new Set(previous).add(draft.id));
          return result;
        } catch (error) {
          const approvalId = queuedApprovalId(error);
          if (approvalId) {
            acceptedIds.current.add(draft.id);
            setAccepted((previous) => new Set(previous).add(draft.id));
            setRequested((previous) => ({ ...previous, [draft.id]: approvalId }));
          }
          throw error;
        } finally {
          admission.current = false;
        }
      },
      refresh: () => refresh(true),
      approvalId: queuedApprovalId,
      returnFocusFallback: queueFocusFallback,
      renderError: (message) => <TranslationReviewError message={message} />,
    });
  };
  if (concealed) return null;
  if (denied || !access.enter)
    return (
      <div className="space-y-2">
        <p role="alert">{t("noAccess")}</p>
        {(denied || me.error) && (
          <button
            type="button"
            className="btn-secondary"
            disabled={refreshing}
            onClick={retryRead}
          >
            {t("retryRead")}
          </button>
        )}
      </div>
    );
  const items = rows.data?.items;
  const hasMore = rows.data?.hasMore ?? false;
  const decisionError =
    decide.error?.data?.approvalId || decide.variables?.approve === false
      ? null
      : decide.error;
  return (
    <div ref={listContainerRef} className="space-y-4">
      {approvedToastKey > 0 && !refreshError && (
        <StatusToast
          key={approvedToastKey}
          tone="success"
          announcement="status"
          onDismiss={() => setApprovedToastKey(0)}
        >
          {t("draftApproved")}
        </StatusToast>
      )}
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 ref={headingRef} tabIndex={-1} className="section-title">
            {t("review")}
          </h2>
          <p className="muted mt-1 text-sm">
            {t(access.request ? "coordinatorHelp" : "reviewHelp")}
          </p>
        </div>
        <FilterToolbar label={t("filter")}>
          {REVIEW_FILTERS.map((value) => (
            <ChoiceButton
              key={value}
              selected={state === value}
              onClick={() => {
                setState(value);
                setPage(0);
              }}
            >
              {t(value)}
            </ChoiceButton>
          ))}
        </FilterToolbar>
      </div>
      {rows.isLoading && <p role="status">{t("loading")}</p>}
      {!rows.isLoading && !rows.error && items?.length === 0 && (
        <p className="card p-6">{t("empty")}</p>
      )}
      {items?.map((draft) => {
        // A deletion discovered during a decision remains known even while the
        // cached list still carries its former title, or another draft is reviewed.
        const pageMissing =
          draft.pageTarget?.state === "missing" || !!missingPages[draft.id];
        const payload = draft.payload as Record<string, unknown>;
        const targetSummary = [
          typeof payload.locale === "string" ? payload.locale : null,
          typeof payload.key === "string"
            ? payload.key
            : typeof payload.title === "string"
              ? payload.title
              : (draft.pageTarget?.address ??
                draft.pageTarget?.id ??
                t(operationLabels[draft.operation] ?? "website")),
        ]
          .filter((part): part is string => Boolean(part))
          .join(" · ");
        const comparison =
          "comparison" in draft ? draft.comparison : undefined;
        const isRichText =
          draft.operation === "home.setNewsTranslation" ||
          draft.operation === "home.setSectionTranslation";
        const previewing = !!previewDrafts[draft.id];
        return (
          <article key={draft.id} className="card space-y-4 p-4 sm:p-6">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="min-w-0">
                <h3 className="font-semibold">
                  {t(operationLabels[draft.operation] ?? "website")}
                </h3>
                <p className="muted mt-1 text-xs">
                  {format.dateTime(draft.createdAt, {
                    dateStyle: "medium",
                    timeStyle: "short",
                  })}
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                {isRichText && (
                  <button
                    type="button"
                    className="btn-secondary control-compact text-xs"
                    aria-pressed={previewing}
                    onClick={() =>
                      setPreviewDrafts((prev) => ({
                        ...prev,
                        [draft.id]: !prev[draft.id],
                      }))
                    }
                  >
                    {t(previewing ? "hidePreview" : "previewMarkdown")}
                  </button>
                )}
                <span
                  className={
                    draft.state === "PENDING" ? "badge-amber" : "badge-slate"
                  }
                >
                  {t(draft.state)}
                </span>
              </div>
            </div>
            {comparison && (
              <div className="grid min-w-0 gap-3 rounded-lg border border-slate-200 bg-slate-50/70 p-4 md:grid-cols-3">
                <div className="min-w-0 space-y-1">
                  <p className="text-xs font-semibold text-slate-500">
                    {t("englishSource")}
                  </p>
                  {comparison.englishSource ? (
                    <div lang="en" className="space-y-1 text-sm text-slate-700">
                      {comparison.englishSource.title != null && (
                        <p className="font-medium [overflow-wrap:anywhere]">
                          {comparison.englishSource.title}
                        </p>
                      )}
                      {isRichText && previewing ? (
                        <div className="rounded bg-white p-2.5 text-sm">
                          <Markdown>
                            {comparison.englishSource.value ?? ""}
                          </Markdown>
                        </div>
                      ) : (
                        <p className="[overflow-wrap:anywhere] whitespace-pre-wrap">
                          {comparison.englishSource.value ?? t("notSet")}
                        </p>
                      )}
                    </div>
                  ) : (
                    <p className="muted text-sm">{t("notSet")}</p>
                  )}
                </div>
                <div className="min-w-0 space-y-1">
                  <p className="text-xs font-semibold text-slate-500">
                    {t("currentLive")}
                  </p>
                  {comparison.currentLive ? (
                    <div
                      lang={comparison.locale}
                      className="space-y-1 text-sm text-slate-700"
                    >
                      {comparison.currentLive.title != null && (
                        <p className="font-medium [overflow-wrap:anywhere]">
                          {comparison.currentLive.title}
                        </p>
                      )}
                      {isRichText && previewing ? (
                        <div className="rounded bg-white p-2.5 text-sm">
                          <Markdown>
                            {comparison.currentLive.value ?? ""}
                          </Markdown>
                        </div>
                      ) : (
                        <p className="[overflow-wrap:anywhere] whitespace-pre-wrap">
                          {comparison.currentLive.value ?? t("notSet")}
                        </p>
                      )}
                    </div>
                  ) : (
                    <p className="muted text-sm">{t("notSet")}</p>
                  )}
                </div>
                <div className="min-w-0 space-y-1">
                  <p className="text-xs font-semibold text-slate-700">
                    {t("proposedDraft")}
                  </p>
                  <div
                    lang={comparison.locale}
                    className="space-y-1 text-sm text-slate-900"
                  >
                    {comparison.proposed.title != null && (
                      <p className="font-medium [overflow-wrap:anywhere]">
                        {comparison.proposed.title}
                      </p>
                    )}
                    {isRichText && previewing ? (
                      <div className="rounded border border-slate-200 bg-white p-2.5 text-sm">
                        <Markdown>{comparison.proposed.value ?? ""}</Markdown>
                      </div>
                    ) : (
                      <p className="[overflow-wrap:anywhere] whitespace-pre-wrap">
                        {comparison.proposed.value ?? ""}
                      </p>
                    )}
                  </div>
                </div>
              </div>
            )}
            <dl className="grid min-w-0 gap-3 rounded-lg bg-slate-50 p-4">
              {draft.pageTarget && (
                <>
                  <div className="min-w-0">
                    <dt className="text-xs font-semibold text-slate-500">
                      {t("pageTarget.current")}
                    </dt>
                    <dd className="mt-1 [overflow-wrap:anywhere] whitespace-pre-wrap">
                      {pageMissing ? (
                        t("pageTarget.missing")
                      ) : draft.pageTarget.title ? (
                        <span lang={draft.pageTarget.title.locale}>
                          {draft.pageTarget.title.value}
                        </span>
                      ) : (
                        t("pageTarget.untitled")
                      )}
                      {!pageMissing && draft.pageTarget.title && (
                        <span className="muted mt-1 block text-xs">
                          {t(
                            draft.pageTarget.title.locale ===
                              draft.payload.locale
                              ? "pageTarget.language"
                              : "pageTarget.fallbackLanguage",
                            { locale: draft.pageTarget.title.locale },
                          )}
                        </span>
                      )}
                      <span className="muted mt-1 block text-xs">
                        {t("pageTarget.currentHelp")}
                      </span>
                    </dd>
                  </div>
                  {!pageMissing && draft.pageTarget.address && (
                    <div className="min-w-0">
                      <dt className="text-xs font-semibold text-slate-500">
                        {t("pageTarget.address")}
                      </dt>
                      <dd className="mt-1 [overflow-wrap:anywhere]">
                        {draft.pageTarget.address}
                      </dd>
                    </div>
                  )}
                  <div className="min-w-0">
                    <dt className="text-xs font-semibold text-slate-500">
                      {t("pageTarget.reference")}
                    </dt>
                    <dd className="mt-1 text-xs [overflow-wrap:anywhere]">
                      {draft.pageTarget.id}
                    </dd>
                  </div>
                </>
              )}
              {Object.entries(draft.payload as Record<string, unknown>)
                .filter(([key]) => !(draft.pageTarget && key === "id"))
                .map(([key, value]) => (
                  <div key={key} className="min-w-0">
                    <dt className="text-xs font-semibold text-slate-500">
                      {t(
                        [
                          "locale",
                          "key",
                          "value",
                          "title",
                          "body",
                          "postId",
                          "sectionId",
                          "id",
                        ].includes(key)
                          ? `fields.${key}`
                          : "fields.other",
                      )}
                    </dt>
                    <dd className="mt-1 [overflow-wrap:anywhere] whitespace-pre-wrap">
                      {String(value)}
                    </dd>
                  </div>
                ))}
            </dl>
            {pageMissing &&
              draft.state === "PENDING" &&
              !(
                decisionError?.message === TRANSLATION_PAGE_MISSING &&
                decide.variables?.id === draft.id
              ) && (
                <p className="text-sm text-amber-800">
                  {t("pageTarget.missingRecovery")}
                </p>
              )}
            {!pageMissing &&
              draft.needsResubmission &&
              draft.state === "PENDING" && (
                <p className="text-sm text-amber-800">{t("resubmit")}</p>
              )}
            {draft.state === "PENDING" && access.publish && (
              <div className="flex flex-wrap gap-3">
                <button
                  type="button"
                  className="btn-primary"
                  aria-label={`${workflow("approve")}: ${targetSummary}`}
                  disabled={
                    blocked ||
                    accepted.has(draft.id) ||
                    review.blocked(draft.id) ||
                    draft.needsResubmission ||
                    pageMissing
                  }
                  onClick={() => submitDecision(draft.id, true, draft.updatedAt)}
                >
                  {workflow("approve")}
                </button>
                <button
                  type="button"
                  className="btn-danger"
                  aria-label={`${workflow("rejectDraft")}: ${targetSummary}`}
                  disabled={
                    blocked ||
                    accepted.has(draft.id) ||
                    review.blocked(draft.id)
                  }
                  onClick={() => openRejectReview(draft)}
                >
                  {workflow("rejectDraft")}
                </button>
              </div>
            )}
            {draft.state === "PENDING" && access.request && (
              <button
                type="button"
                className="btn-secondary"
                aria-label={`${t("requestApproval")}: ${targetSummary}`}
                disabled={
                  blocked ||
                  accepted.has(draft.id) ||
                  draft.needsResubmission ||
                  pageMissing ||
                  !!requested[draft.id]
                }
                onClick={() => submitDecision(draft.id, true, draft.updatedAt)}
              >
                {t("requestApproval")}
              </button>
            )}
            {requested[draft.id] && (
              <p role="status" className="text-sm">
                {t("requested")}{" "}
                <Link
                  className="link inline-flex min-h-11 items-center lg:min-h-9"
                  href={`/admin/approvals?request=${encodeURIComponent(requested[draft.id] ?? "")}`}
                >
                  {t("viewRequest")}
                </Link>
              </p>
            )}
            {/* Keep a failed decision next to its draft, even in a long review queue. */}
            {decisionError && decide.variables?.id === draft.id && (
              <p role="alert" className="text-red-700">
                <TranslationReviewError message={decisionError.message} />
              </p>
            )}
          </article>
        );
      })}
      {(readError != null || refreshError != null) &&
        (() => {
          const fallback = t(
            refreshError ? "acceptedRefreshFailed" : "readFailed",
          );
          const detail = localizeClientError(
            readError ?? refreshError,
            locale,
            fallback,
          );
          return (
            <div className="space-y-2">
              <p role="alert" className="text-red-700">
                {detail}
              </p>
              {detail !== fallback && <p className="text-sm">{fallback}</p>}
              <button
                type="button"
                className="btn-secondary"
                disabled={decide.isPending || refreshing}
                onClick={retryRead}
              >
                {t("retryRead")}
              </button>
            </div>
          );
        })()}
      {!!items?.length && (
        <Pager page={page} setPage={setPage} more={hasMore} />
      )}
      {page > 0 && items?.length === 0 && (
        <Pager page={page} setPage={setPage} more={false} />
      )}
      {review.dialog}
    </div>
  );
}
