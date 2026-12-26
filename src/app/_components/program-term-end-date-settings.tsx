"use client";

import { useContext, useEffect, useId, useState } from "react";
import { QueryClientContext } from "@tanstack/react-query";
import { useFormatter, useTranslations } from "next-intl";
import { api, type RouterOutputs } from "~/trpc/react";
import { trpcProcedureKey, trpcQueryKey } from "~/lib/trpc-query-key";
import { isValidDateKey } from "~/lib/period-end-date";
import { invalidateAndReport } from "~/lib/invalidate-refresh";
import { settleRefreshes } from "~/lib/settle-refreshes";
import { Button } from "./ui/button";
import { FieldError, useFormValidation } from "./ui/form-validation";
import { FormActions, InlineNotice, StatePanel } from "./ui/patterns";
import { StatusToast } from "./ui/top-toast";
import { QueuedApprovalNotice } from "./queued-approval-notice";
import { useProgramWriteAdmission } from "./program-write-admission";
import { useSessionAccessDenied } from "./session-view-state";
import { useSafeLocale } from "./use-safe-locale";
import { localizeAccountErrorOrFallback } from "~/lib/account-error-message";
import { formatClientError } from "~/lib/client-error-message";

type SettingsData = RouterOutputs["program"]["periodEndDateSettings"];

export function ProgramTermEndDateSettings() {
  const [accessDenied, setAccessDenied] = useState(false);
  const settings = api.program.periodEndDateSettings.useQuery(undefined, {
    enabled: !accessDenied,
  });
  const queryClient = useContext(QueryClientContext);
  const t = useTranslations("programEndDate");
  const common = useTranslations("uiPatterns");
  const errorRecovery = useTranslations("errorRecovery");
  const locale = useSafeLocale();
  const [generation, setGeneration] = useState(0);
  const [saveRefreshFailed, setSaveRefreshFailed] = useState(false);
  const denied = useSessionAccessDenied({
    ...settings,
    isSuccess: settings.isSuccess && settings.data != null,
    queryKey: trpcQueryKey(api.program.periodEndDateSettings, [
      "program",
      "periodEndDateSettings",
    ]),
  });
  if (accessDenied !== denied) setAccessDenied(denied);
  useEffect(() => {
    if (!denied || !queryClient) return;
    queryClient.removeQueries({
      queryKey: trpcProcedureKey(api.program.periodEndDateSettings, [
        "program",
        "periodEndDateSettings",
      ]),
      exact: false,
    });
  }, [denied, queryClient]);

  const queryErrorMessage = settings.error
    ? localizeAccountErrorOrFallback(
        settings.error.message,
        locale,
        formatClientError(settings.error, (key) =>
          errorRecovery(key.replace(/^errorRecovery\./, "")),
        ),
      )
    : denied
      ? errorRecovery("forbidden")
      : common("loadFailed");

  if (denied || ((settings.error || settings.isSuccess) && !settings.data)) {
    return (
      <StatePanel
        kind={denied ? "denied" : "error"}
        title={t.has("periodTitle") ? t("periodTitle") : t("title")}
        action={
          <Button
            disabled={settings.isFetching}
            onClick={() => void settings.refetch()}
          >
            {common("retry")}
          </Button>
        }
      >
        {queryErrorMessage}
      </StatePanel>
    );
  }
  if (!settings.data)
    return (
      <StatePanel
        kind="loading"
        title={t.has("periodLoading") ? t("periodLoading") : t("loading")}
      />
    );

  return (
    <div className="space-y-3">
      {settings.error && !saveRefreshFailed && (
        <InlineNotice
          tone="error"
          announcement="alert"
          action={
            <Button
              size="compact"
              disabled={settings.isFetching}
              onClick={() => void settings.refetch()}
            >
              {common("retry")}
            </Button>
          }
        >
          {queryErrorMessage}
        </InlineNotice>
      )}
      <TermEndDateEditor
        key={`${generation}:${settings.data.termId}`}
        initial={settings.data}
        readFailed={!!settings.error}
        onRefreshFailedChange={setSaveRefreshFailed}
        onReload={async () => {
          const result = await settings.refetch();
          if (result.isSuccess) setGeneration((value) => value + 1);
        }}
      />
    </div>
  );
}

function TermEndDateEditor({
  initial,
  readFailed,
  onReload,
  onRefreshFailedChange,
}: {
  initial: SettingsData;
  readFailed: boolean;
  onReload: () => Promise<void>;
  onRefreshFailedChange: (failed: boolean) => void;
}) {
  const t = useTranslations("programEndDate");
  const approvals = useTranslations("approvals");
  const profile = useTranslations("profilePolicy");
  const common = useTranslations("uiPatterns");
  const recovery = useTranslations("managementRecovery");
  const errorRecovery = useTranslations("errorRecovery");
  const locale = useSafeLocale();
  const format = useFormatter();
  const utils = api.useUtils();
  const inputId = useId();
  const [savedEndDate, setSavedEndDate] = useState<string | null>(
    initial.endDate,
  );
  const [draftDate, setDraftDate] = useState<string>(initial.endDate ?? "");
  const [reloading, setReloading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshFailed, setRefreshFailed] = useState(false);
  const [savedToast, setSavedToast] = useState<{
    endDate: string | null;
    staleRequestsClosed: number;
  } | null>(null);
  const [futureScheduledWarning, setFutureScheduledWarning] = useState<{
    endDate: string;
    count: number;
  } | null>(null);
  const { formRef, attempted, markAttempted, resetValidation } =
    useFormValidation<HTMLFormElement>();

  const normalizedDraft = draftDate.trim() || null;
  const formatError =
    normalizedDraft !== null && !isValidDateKey(normalizedDraft)
      ? t("invalidDate")
      : null;
  const beforeStartError =
    normalizedDraft !== null &&
    !formatError &&
    initial.startDate !== null &&
    normalizedDraft < initial.startDate
      ? t("beforeStartDate", { startDate: initial.startDate })
      : null;
  const fieldError = formatError ?? beforeStartError;
  const unchanged = normalizedDraft === savedEndDate;
  const admission = useProgramWriteAdmission(
    initial.canEdit && !readFailed && !refreshFailed,
  );

  const syncSaved = async () => {
    setRefreshing(true);
    try {
      await settleRefreshes([
        () => invalidateAndReport(utils.program.periodEndDateSettings),
        () => invalidateAndReport(utils.admin.currentPeriod),
        () => invalidateAndReport(utils.sessionPlanning.agenda),
      ]);
      setRefreshFailed(false);
      onRefreshFailedChange(false);
    } catch {
      setRefreshFailed(true);
      onRefreshFailedChange(true);
    } finally {
      setRefreshing(false);
    }
  };

  const save = api.program.setPeriodEndDate.useMutation({
    onSuccess: async (result) => {
      setSavedEndDate(result.endDate);
      setDraftDate(result.endDate ?? "");
      setSavedToast({
        endDate: result.endDate,
        staleRequestsClosed: result.staleRequestsClosed,
      });
      setFutureScheduledWarning(
        result.endDate && result.futureScheduledAfterEndDate > 0
          ? {
              endDate: result.endDate,
              count: result.futureScheduledAfterEndDate,
            }
          : null,
      );
      await syncSaved();
    },
  });

  const queuedApprovalId = save.error?.data?.approvalId ?? null;
  const isConflict = save.error?.data?.code === "CONFLICT";
  const saveErrorMessage =
    save.error && !queuedApprovalId
      ? localizeAccountErrorOrFallback(
          save.error.message,
          locale,
          formatClientError(save.error, (key) =>
            errorRecovery(key.replace(/^errorRecovery\./, "")),
          ),
        )
      : null;
  const busy = save.isPending || refreshing || reloading;
  const sectionTitle = initial.quarterSystemEnabled
    ? t("title")
    : t("semesterTitle");
  const dateFieldLabel = initial.quarterSystemEnabled
    ? t("dateLabel")
    : t("semesterDateLabel");
  const helpText =
    !initial.quarterSystemEnabled && t.has("semesterHelp")
      ? t("semesterHelp", { period: initial.periodName })
      : t("help", { period: initial.periodName });
  const clearedDateText =
    !initial.quarterSystemEnabled && t.has("semesterClearedDate")
      ? t("semesterClearedDate")
      : t("clearedDate");
  const extraCutoffHintText =
    !initial.quarterSystemEnabled && t.has("semesterExtraCutoffHint")
      ? t("semesterExtraCutoffHint")
      : t("extraCutoffHint");

  const handleReload = async () => {
    setReloading(true);
    try {
      await onReload();
    } finally {
      setReloading(false);
    }
  };

  const handleSubmit = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!admission.allowed || busy || unchanged) return;
    if (fieldError) {
      markAttempted();
      return;
    }
    resetValidation();
    setSavedToast(null);
    setFutureScheduledWarning(null);
    save.mutate({
      expectedTermId: initial.termId,
      expectedEndDate: savedEndDate,
      endDate: normalizedDraft,
    });
  };

  return (
    <section
      className="card space-y-4 p-5"
      aria-labelledby={`${inputId}-heading`}
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1">
          <h2 id={`${inputId}-heading`} className="section-title">
            {sectionTitle}
          </h2>
          <p className="muted mt-1 max-w-[65ch] text-sm">{helpText}</p>
        </div>
        <span
          className={
            savedEndDate
              ? "inline-flex items-center rounded-full border border-slate-200 bg-slate-50 px-3 py-1 text-xs font-medium text-slate-700 tabular-nums"
              : "inline-flex items-center rounded-full border border-amber-200 bg-amber-50 px-3 py-1 text-xs font-medium text-amber-900"
          }
        >
          {savedEndDate
            ? t("currentBadge", { date: savedEndDate })
            : t("unsetBadge")}
        </span>
      </div>

      {initial.canEdit && !initial.canApply && (
        <p className="muted text-sm">{approvals("sensitiveHelp")}</p>
      )}

      {initial.scheduledRefreshExecuteAt && (
        <InlineNotice tone="info">
          {t("independentRefreshNote", {
            refreshAt: format.dateTime(
              new Date(initial.scheduledRefreshExecuteAt),
              {
                dateStyle: "medium",
                timeStyle: "short",
                timeZone: initial.timeZone,
              },
            ),
          })}
        </InlineNotice>
      )}

      {saveErrorMessage && (
        <InlineNotice
          tone="error"
          announcement="alert"
          action={
            isConflict ? (
              <Button
                size="compact"
                disabled={busy}
                onClick={() => void handleReload()}
              >
                {profile("reload")}
              </Button>
            ) : undefined
          }
        >
          {saveErrorMessage}
        </InlineNotice>
      )}

      {refreshFailed && (
        <InlineNotice
          tone="warning"
          announcement="alert"
          action={
            <Button
              size="compact"
              disabled={busy}
              onClick={() => void syncSaved()}
            >
              {common("retry")}
            </Button>
          }
        >
          {recovery("refreshFailed", { section: sectionTitle })}
        </InlineNotice>
      )}

      {queuedApprovalId && (
        <QueuedApprovalNotice approvalId={queuedApprovalId} />
      )}

      {savedToast && (
        <StatusToast
          tone="success"
          announcement="status"
          onDismiss={() => setSavedToast(null)}
        >
          {savedToast.endDate
            ? savedToast.staleRequestsClosed > 0
              ? t("savedWithClosedRequests", {
                  date: savedToast.endDate,
                  count: savedToast.staleRequestsClosed,
                })
              : t("savedDate", { date: savedToast.endDate })
            : clearedDateText}
        </StatusToast>
      )}

      {futureScheduledWarning && (
        <InlineNotice tone="warning">
          {t("futureScheduledNotice", {
            count: futureScheduledWarning.count,
            date: futureScheduledWarning.endDate,
          })}
        </InlineNotice>
      )}

      <form
        ref={formRef}
        noValidate
        onSubmit={handleSubmit}
        className="space-y-4"
      >
        <div className="grid gap-4 sm:grid-cols-[minmax(0,16rem)_1fr] sm:items-end">
          <div>
            <label htmlFor={inputId} className="label block">
              {dateFieldLabel}
            </label>
            <input
              id={inputId}
              type="date"
              className="input mt-1 w-full tabular-nums"
              min={initial.startDate ?? undefined}
              disabled={!admission.allowed || busy}
              value={draftDate}
              aria-invalid={attempted && !!fieldError ? true : undefined}
              aria-describedby={
                attempted && fieldError
                  ? `${inputId}-err ${inputId}-hint`
                  : `${inputId}-hint`
              }
              onChange={(event) => {
                setDraftDate(event.target.value);
                if (save.error) save.reset();
                setSavedToast(null);
                setFutureScheduledWarning(null);
              }}
            />
            <FieldError id={`${inputId}-err`}>
              {attempted ? fieldError : null}
            </FieldError>
          </div>
          <p id={`${inputId}-hint`} className="muted text-sm sm:pb-2">
            {extraCutoffHintText}
          </p>
        </div>

        {initial.canEdit && (
          <FormActions>
            {(draftDate || savedEndDate) && (
              <Button
                type="button"
                disabled={!admission.allowed || busy || draftDate === ""}
                onClick={() => {
                  setDraftDate("");
                  if (save.error) save.reset();
                  setSavedToast(null);
                  setFutureScheduledWarning(null);
                }}
              >
                {t("clear")}
              </Button>
            )}
            <Button
              type="submit"
              variant="primary"
              disabled={!admission.allowed || busy || unchanged}
            >
              {initial.canApply ? t("save") : approvals("requestAdmin")}
            </Button>
          </FormActions>
        )}
      </form>
    </section>
  );
}
