"use client";
import { FilterToolbar, InlineNotice, SettingRow } from "./ui/patterns";
import { StatusToast } from "./ui/top-toast";
import { Button, ChoiceButton } from "./ui/button";
import { SectionTabs } from "./ui/section-tabs";
import { CardListSkeleton } from "./ui/skeleton";
import Link from "next/link";
import {
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { QueryClientContext } from "@tanstack/react-query";
import { useFormatter, useTranslations } from "next-intl";
import { trpcProcedureKey, trpcQueryKey } from "~/lib/trpc-query-key";
import { api } from "~/trpc/react";
import { localizeAccountErrorOrFallback } from "~/lib/account-error-message";
import { errorRecoveryKey, type ClientErrorLike } from "~/lib/client-error-message";
import { INTERVENTION_REVIEW_DELAY_MS } from "~/lib/confirmation-timing";
import { invalidateAndReport } from "~/lib/invalidate-refresh";
import { settleRefreshes } from "~/lib/settle-refreshes";
import { useSafeLocale } from "./use-safe-locale";
import { useDialog } from "./confirm-dialog";
import { Pager } from "./ui/pager";
import {
  useSessionPageScroll,
  useSessionViewState,
  useSessionAccessDenied,
} from "./session-view-state";
import { viewEnum, viewPage } from "~/lib/session-view-state";

export function StudentSupport({
  viewScope = "",
  canReadTutorFeedback = true,
}: {
  viewScope?: string;
  /** Whether a non-staff participant is an active participating tutor eligible
   * to view tutor-shared feedback when enabled (`fetchFeedbackPage` contract). */
  canReadTutorFeedback?: boolean;
}) {
  const queryClient = useContext(QueryClientContext);
  const utils = api.useUtils();
  const [feedbackViewDenied, setFeedbackViewDenied] = useState(false);
  const [appealsViewDenied, setAppealsViewDenied] = useState(false);
  const [decideRefreshFailed, setDecideRefreshFailed] = useState(false);
  const [retryingDecideRefresh, setRetryingDecideRefresh] = useState(false);
  const [saveRefreshFailed, setSaveRefreshFailed] = useState(false);
  const [reloadingSetting, setReloadingSetting] = useState(false);
  const [conflictBaselineShare, setConflictBaselineShare] = useState<
    boolean | null
  >(null);
  const settingReloadInFlight = useRef(false);
  const saveAdmitted = useRef(false);
  const pendingExpectedShare = useRef<boolean | null>(null);
  const programFormat = useFormatter();
  const t = useTranslations("workflows");
  const interventions = useTranslations("admin.interventions");
  const recovery = useTranslations("participantRecovery");
  const approvals = useTranslations("approvals");
  const errorRecovery = useTranslations("errorRecovery");
  const profileCompletion = useTranslations("profileCompletion");
  const locale = useSafeLocale();
  const localizeError = (err: ClientErrorLike) =>
    localizeAccountErrorOrFallback(
      err?.message,
      locale,
      errorRecovery(errorRecoveryKey(err).replace(/^errorRecovery\./, "")),
    );
  const me = api.account.me.useQuery();
  const accountDenied =
    me.error?.data?.code === "FORBIDDEN" ||
    me.error?.data?.code === "UNAUTHORIZED";
  const staff =
    !accountDenied &&
    me.data &&
    ["HEAD", "ADMIN", "COORDINATOR"].includes(me.data.role);
  const setting = api.student.feedbackSettings.useQuery();
  const [panel, setPanel] = useSessionViewState<"feedback" | "appeals">({
    id: "support-panel-v1",
    scope: viewScope,
    initialState: "feedback",
    parse: viewEnum(me.data && !staff ? ["feedback"] : ["feedback", "appeals"]),
    enabled: !accountDenied && !appealsViewDenied,
  });
  const [feedbackPage, setFeedbackPage] = useSessionViewState({
    id: "support-feedback-page-v1",
    scope: viewScope,
    initialState: 0,
    parse: viewPage,
    enabled:
      !accountDenied &&
      !feedbackViewDenied &&
      !(!staff && (!canReadTutorFeedback || setting.data === false)),
  });
  const [appealPage, setAppealPage] = useSessionViewState({
    id: "support-appeal-page-v1",
    scope: viewScope,
    initialState: 0,
    parse: viewPage,
    enabled: !accountDenied && !appealsViewDenied && !(me.data && !staff),
  });
  const [appealState, setAppealState] = useSessionViewState<
    "PENDING" | "RESOLVED"
  >({
    id: "support-appeal-filter-v1",
    scope: viewScope,
    initialState: "PENDING",
    parse: viewEnum(["PENDING", "RESOLVED"]),
    enabled: !accountDenied && !appealsViewDenied && !(me.data && !staff),
  });
  const feedbackInput = { page: feedbackPage };
  const appealsInput = { page: appealPage, state: appealState };
  const feedback = api.student.feedbackListPage.useQuery(feedbackInput, {
    enabled:
      (!!staff || (canReadTutorFeedback && setting.data === true)) &&
      !feedbackViewDenied,
  });
  const appeals = api.student.appeals.useQuery(appealsInput, {
    enabled: !!staff && !appealsViewDenied,
  });
  const nextFeedbackDenied = useSessionAccessDenied({
    ...feedback,
    queryKey: trpcQueryKey(
      api.student.feedbackListPage,
      ["student", "feedbackListPage"],
      feedbackInput,
    ),
    denialKey: "support-feedback",
  });
  const nextAppealsDenied = useSessionAccessDenied({
    ...appeals,
    queryKey: trpcQueryKey(
      api.student.appeals,
      ["student", "appeals"],
      appealsInput,
    ),
    denialKey: "support-appeals",
  });
  // Independent bridges reset each feed's earlier navigation hooks before commit;
  // completed reads, rather than cached page/filter timestamps, own recovery.
  if (feedbackViewDenied !== nextFeedbackDenied)
    setFeedbackViewDenied(nextFeedbackDenied);
  if (appealsViewDenied !== nextAppealsDenied)
    setAppealsViewDenied(nextAppealsDenied);
  useEffect(() => {
    if (!nextFeedbackDenied || !queryClient) return;
    queryClient.removeQueries({
      queryKey: trpcProcedureKey(api.student.feedbackListPage, [
        "student",
        "feedbackListPage",
      ]),
      exact: false,
    });
  }, [nextFeedbackDenied, queryClient]);
  useEffect(() => {
    if (!nextAppealsDenied || !queryClient) return;
    queryClient.removeQueries({
      queryKey: trpcProcedureKey(api.student.appeals, ["student", "appeals"]),
      exact: false,
    });
  }, [nextAppealsDenied, queryClient]);
  const canReadFeedback =
    !accountDenied &&
    !nextFeedbackDenied &&
    (!!staff ||
      (canReadTutorFeedback && !setting.error && setting.data === true));
  useSessionPageScroll({
    id: "student-support-v1",
    scope: `${viewScope}:${staff ? panel : "feedback"}:${feedbackPage}:${appealPage}:${appealState}`,
    ready: staff && panel === "appeals" ? !!appeals.data : !!feedback.data,
    enabled:
      !accountDenied &&
      (staff && panel === "appeals" ? !nextAppealsDenied : canReadFeedback),
  });
  const refreshSharingSetting = async (fromSaveSuccess = false) => {
    if (
      settingReloadInFlight.current ||
      (!fromSaveSuccess && saveAdmitted.current)
    )
      return;
    settingReloadInFlight.current = true;
    setReloadingSetting(true);
    try {
      const result = await setting.refetch?.();
      if (result?.error || typeof result?.data !== "boolean") {
        setSaveRefreshFailed(true);
        return;
      }
      setSaveRefreshFailed(false);
      setConflictBaselineShare(null);
      save.reset?.();
    } catch {
      setSaveRefreshFailed(true);
    } finally {
      settingReloadInFlight.current = false;
      setReloadingSetting(false);
    }
  };
  const save = api.student.setFeedbackSettings.useMutation({
    onSuccess: async () => {
      pendingExpectedShare.current = null;
      setConflictBaselineShare(null);
      try {
        await refreshSharingSetting(true);
      } finally {
        saveAdmitted.current = false;
      }
    },
    onError: (error) => {
      const attempted = pendingExpectedShare.current;
      pendingExpectedShare.current = null;
      saveAdmitted.current = false;
      if (
        !error?.data?.approvalId &&
        error?.data?.code === "CONFLICT" &&
        typeof attempted === "boolean"
      ) {
        setConflictBaselineShare(attempted);
      }
    },
    onSettled: () => {
      saveAdmitted.current = false;
    },
  });
  const saveConflict =
    !save.error?.data?.approvalId && save.error?.data?.code === "CONFLICT";
  const settingReady =
    setting.isSuccess && !setting.error && typeof setting.data === "boolean";
  const displayedShare =
    saveConflict && typeof conflictBaselineShare === "boolean"
      ? conflictBaselineShare
      : settingReady
        ? setting.data
        : false;
  const canToggleSharing =
    !save.isPending &&
    !reloadingSetting &&
    !saveRefreshFailed &&
    !saveConflict &&
    settingReady &&
    !me.error &&
    ["HEAD", "ADMIN", "COORDINATOR"].includes(me.data?.role ?? "");
  const decideRefreshInFlight = useRef(false);
  const refreshAfterAppealDecision = async () => {
    if (decideRefreshInFlight.current) return;
    decideRefreshInFlight.current = true;
    setRetryingDecideRefresh(true);
    try {
      await settleRefreshes([
        () => invalidateAndReport(utils.student.appeals),
        () => invalidateAndReport(utils.admin.disciplinaryCards),
        () => invalidateAndReport(utils.admin.tutees),
        () => invalidateAndReport(utils.admin.tuteeStats),
        () => invalidateAndReport(utils.admin.tuteeRemovalRequests),
        () => invalidateAndReport(utils.admin.navQueueCounts),
        () => invalidateAndReport(utils.admin.activitySummary),
      ]);
      setDecideRefreshFailed(false);
    } catch {
      setDecideRefreshFailed(true);
    } finally {
      decideRefreshInFlight.current = false;
      setRetryingDecideRefresh(false);
    }
  };
  const decide = api.student.decideAppeal.useMutation({
    onSuccess: async () => {
      setAppealPage(0);
      await refreshAfterAppealDecision();
    },
  });
  const { promptText, dialog } = useDialog();
  return (
    <div className="space-y-6">
      {dialog}
      {/* Denial resets navigation, so recovery must remain outside hidden panels. */}
      {[
        { denied: nextFeedbackDenied, label: t("feedback"), query: feedback },
        { denied: nextAppealsDenied, label: t("staffAppeals"), query: appeals },
      ]
        .filter((read) => read.denied)
        .map(({ label, query }) => (
          <InlineNotice
            key={label}
            tone="warning"
            announcement="status"
            action={
              <Button
                size="compact"
                disabled={query.isFetching}
                onClick={() => void query.refetch()}
              >
                {label} · {recovery("retry")}
              </Button>
            }
          >
            <p className="font-semibold">
              {label} · {recovery("accessDenied")}
            </p>
            <p>{recovery("accessDeniedHelp")}</p>
          </InlineNotice>
        ))}
      <SupportPanels
        staff={!!staff}
        label={t("support")}
        value={staff ? panel : "feedback"}
        onChange={setPanel}
        items={(staff
          ? (["feedback", "appeals"] as const)
          : (["feedback"] as const)
        ).map((value) => ({
          value,
          label: t(value === "appeals" ? "staffAppeals" : value),
        }))}
      >
        {/* Independent lists and pending decisions stay mounted across staff panels. */}
        <div hidden={!!staff && panel !== "feedback"} className="space-y-6">
          {staff && (
            <section className="card space-y-4 p-6">
              <SettingRow
                label={t("shareFeedback")}
                description={t("sharingHelp")}
                control={
                  <label className="flex min-h-11 items-center gap-3 lg:min-h-10">
                    <input
                      type="checkbox"
                      checked={displayedShare}
                      disabled={!canToggleSharing}
                      onChange={(e) => {
                        if (
                          !canToggleSharing ||
                          saveAdmitted.current ||
                          settingReloadInFlight.current ||
                          typeof setting.data !== "boolean"
                        )
                          return;
                        const expectedShare = setting.data;
                        saveAdmitted.current = true;
                        pendingExpectedShare.current = expectedShare;
                        save.mutate({
                          share: e.target.checked,
                          expectedShare,
                        });
                      }}
                    />
                    {me.data?.role === "COORDINATOR"
                      ? approvals("requestChange", {
                          setting: t("shareFeedback"),
                        })
                      : t("shareFeedback")}
                  </label>
                }
              />
              <nav
                aria-label={t("support")}
                className="flex flex-wrap gap-4 text-sm"
              >
                <Link href="/admin/messages" className="link">
                  {t("messages")}
                </Link>
                <Link
                  href="/admin/applications#interview-records"
                  className="link"
                >
                  {t("qualified")}
                </Link>
              </nav>
            </section>
          )}
          {staff && (
            <p className="muted text-sm">{approvals("sensitiveHelp")}</p>
          )}
          {save.error?.data?.approvalId && (
            <InlineNotice tone="warning" announcement="status">
              {approvals("queuedBody")}
            </InlineNotice>
          )}
          <section className="card space-y-4 p-6">
            <h2 className="section-title">{t("feedback")}</h2>

            {/* A missing or failed sharing read, even with cached data, is not a privacy promise. */}
            {setting.error ? (
              <InlineNotice
                tone="warning"
                announcement="alert"
                action={
                  <Button
                    size="compact"
                    disabled={setting.isFetching || reloadingSetting}
                    onClick={() =>
                      void (saveConflict || saveRefreshFailed
                        ? refreshSharingSetting()
                        : setting.refetch())
                    }
                  >
                    {recovery("retry")}
                  </Button>
                }
              >
                {t("feedbackVisibilityUnavailable")}
              </InlineNotice>
            ) : typeof setting.data !== "boolean" ? (
              <p role="status" className="muted text-sm">
                {t("feedbackVisibilityLoading")}
              </p>
            ) : !staff && (!setting.data || !canReadTutorFeedback) ? (
              <p className="muted">{t("privateFeedback")}</p>
            ) : null}
            {canReadFeedback && !feedback.data && !feedback.error && (
              <CardListSkeleton label={t("loading")} count={3} />
            )}
            {canReadFeedback && feedback.data?.rows.length === 0 && (
              <p className="muted">{t("empty")}</p>
            )}
            {canReadFeedback &&
              feedback.data?.rows.map((f) => (
                <article
                  className="rounded-lg border border-slate-200 p-4"
                  key={f.id}
                >
                  <p className="font-medium">
                    {f.studentName} · {f.subject} · {f.rating}/5
                  </p>
                  <p className="mt-2 whitespace-pre-wrap">{f.body}</p>
                  <p className="muted mt-2 text-xs">
                    {programFormat.dateTime(f.updatedAt, {
                      dateStyle: "medium",
                      timeStyle: "short",
                    })}
                  </p>
                </article>
              ))}
            {(Boolean(staff) || canReadFeedback) && (
              <Pager
                label={t("feedback")}
                page={feedbackPage}
                setPage={setFeedbackPage}
                more={canReadFeedback && (feedback.data?.more ?? false)}
              />
            )}
          </section>
        </div>
        <div hidden={panel !== "appeals"}>
          {staff && (
            <section className="card space-y-4 p-6">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <h2 className="section-title">{t("staffAppeals")}</h2>
                <FilterToolbar label={t("appealFilter")}>
                  {(["PENDING", "RESOLVED"] as const).map((state) => (
                    <ChoiceButton
                      key={state}
                      selected={appealState === state}
                      onClick={() => {
                        setAppealState(state);
                        setAppealPage(0);
                      }}
                    >
                      {t(
                        state === "PENDING"
                          ? "pendingAppeals"
                          : "resolvedAppeals",
                      )}
                    </ChoiceButton>
                  ))}
                </FilterToolbar>
              </div>
              {!nextAppealsDenied && !appeals.data && !appeals.error && (
                <CardListSkeleton label={t("loading")} count={3} />
              )}
              {!nextAppealsDenied && appeals.data?.rows.length === 0 && (
                <p className="muted">{t("empty")}</p>
              )}
              {!nextAppealsDenied &&
                appeals.data?.rows.map((a) => (
                  <article
                    key={a.id}
                    className="space-y-3 rounded-lg border border-slate-200 p-4"
                  >
                    <p className="font-medium">
                      {a.studentName} ·{" "}
                      {t(
                        a.state === "PENDING"
                          ? "pendingAppeals"
                          : "resolvedAppeals",
                      )}
                    </p>
                    <p>{a.cardReason}</p>
                    <p>{a.body}</p>
                    {a.decision && <p className="muted">{a.decision}</p>}
                    {a.state === "PENDING" && (
                      <div className="flex gap-3">
                        {[true, false].map((overturn) => (
                          <button
                            key={String(overturn)}
                            type="button"
                            className="btn-secondary"
                            disabled={
                              decide.isPending ||
                              retryingDecideRefresh ||
                              decideRefreshFailed
                            }
                            onClick={async () => {
                              if (
                                decide.isPending ||
                                retryingDecideRefresh ||
                                decideRefreshFailed
                              )
                                return;
                              const reason = await promptText({
                                title: interventions(
                                  overturn
                                    ? "confirmOverturnTitle"
                                    : "confirmRejectAppealTitle",
                                ),
                                message: interventions(
                                  overturn
                                    ? "confirmOverturn"
                                    : "confirmRejectAppeal",
                                ),
                                reasonLabel: t("body"),
                                confirmLabel: t("submit"),
                                cancelLabel: t("cancel"),
                                danger: overturn,
                                confirmDelayMs: overturn
                                  ? INTERVENTION_REVIEW_DELAY_MS
                                  : undefined,
                                required: true,
                              });
                              if (
                                !reason ||
                                decide.isPending ||
                                retryingDecideRefresh ||
                                decideRefreshFailed
                              )
                                return;
                              decide.mutate({
                                id: a.id,
                                overturn,
                                reason,
                                expectedUpdatedAt: a.updatedAt,
                              });
                            }}
                          >
                            {t(overturn ? "uphold" : "reject")}
                          </button>
                        ))}
                      </div>
                    )}
                  </article>
                ))}
              <Pager
                label={t("staffAppeals")}
                page={appealPage}
                setPage={setAppealPage}
                more={
                  !nextAppealsDenied && appeals.data
                    ? (appealPage + 1) * 20 < appeals.data.total
                    : false
                }
              />
            </section>
          )}
        </div>
      </SupportPanels>
      {staff && (
        <Link
          className="link inline-flex min-h-11 items-center lg:min-h-8"
          href="/admin/program"
        >
          {t("calendarDestination")}
        </Link>
      )}
      {/* Cross-panel write/read feedback remains visible even when its panel is hidden. */}
      {decide.error?.data?.approvalId && (
        <InlineNotice tone="warning" announcement="status">
          {approvals("queuedBody")}
        </InlineNotice>
      )}
      {saveConflict && (
        <InlineNotice
          tone="warning"
          announcement={
            setting.error && (!staff || panel === "feedback")
              ? "status"
              : "alert"
          }
          action={
            <Button
              size="compact"
              disabled={reloadingSetting || setting.isFetching}
              onClick={() => void refreshSharingSetting()}
            >
              {profileCompletion("reload")}
            </Button>
          }
        >
          <p>{errorRecovery("conflict")}</p>
          {saveRefreshFailed && (
            <p className="mt-1 text-sm">{recovery("refreshFailed")}</p>
          )}
        </InlineNotice>
      )}
      {!saveConflict && saveRefreshFailed && (
        <InlineNotice
          tone="warning"
          announcement={
            setting.error && (!staff || panel === "feedback")
              ? "status"
              : "alert"
          }
          action={
            <Button
              size="compact"
              disabled={reloadingSetting || setting.isFetching}
              onClick={() => void refreshSharingSetting()}
            >
              {recovery("retry")}
            </Button>
          }
        >
          {recovery("refreshFailed")}
        </InlineNotice>
      )}
      {decideRefreshFailed && (
        <InlineNotice
          tone="warning"
          announcement="alert"
          action={
            <Button
              size="compact"
              disabled={retryingDecideRefresh}
              onClick={() => void refreshAfterAppealDecision()}
            >
              {recovery("retry")}
            </Button>
          }
        >
          {recovery("refreshFailed")}
        </InlineNotice>
      )}
      {[
        {
          visible: !nextFeedbackDenied && !!feedback.error,
          label: t("feedback"),
          query: feedback,
        },
        {
          visible: !!staff && !nextAppealsDenied && !!appeals.error,
          label: t("staffAppeals"),
          query: appeals,
        },
      ]
        .filter((read) => read.visible && read.query.error)
        .map(({ label, query }) => (
          <InlineNotice
            key={label}
            tone="error"
            announcement="alert"
            action={
              <Button
                size="compact"
                disabled={query.isFetching}
                onClick={() => void query.refetch()}
              >
                {label} · {recovery("retry")}
              </Button>
            }
          >
            {localizeError(query.error)}
          </InlineNotice>
        ))}
      {(() => {
        const mutationError =
          (save.error?.data?.approvalId || saveConflict ? null : save.error) ??
          (decide.error?.data?.approvalId ? null : decide.error);
        return mutationError ? (
          <StatusToast
            tone="error"
            announcement="alert"
            onDismiss={() => {
              if (save.error && !save.error.data?.approvalId && !saveConflict) {
                save.reset?.();
              }
              if (decide.error && !decide.error.data?.approvalId) {
                decide.reset?.();
              }
            }}
          >
            {localizeError(mutationError)}
          </StatusToast>
        ) : null;
      })()}
    </div>
  );
}

/** A feedback-only participant has no alternate panel to navigate. */
function SupportPanels({
  staff,
  children,
  ...tabs
}: {
  staff: boolean;
  children: ReactNode;
  label: string;
  value: "feedback" | "appeals";
  onChange: (value: "feedback" | "appeals") => void;
  items: { value: "feedback" | "appeals"; label: string }[];
}) {
  return staff ? (
    <SectionTabs {...tabs}>{children}</SectionTabs>
  ) : (
    <>{children}</>
  );
}
