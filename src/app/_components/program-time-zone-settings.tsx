"use client";

import { useContext, useEffect, useMemo, useState } from "react";
import { QueryClientContext } from "@tanstack/react-query";
import { useRouter } from "next/navigation";
import { useLocale, useTranslations } from "next-intl";
import { trpcProcedureKey, trpcQueryKey } from "~/lib/trpc-query-key";
import { FormActions, InlineNotice, StatePanel } from "./ui/patterns";
import { StatusToast } from "./ui/top-toast";
import { QueuedApprovalNotice } from "./queued-approval-notice";
import { Button } from "./ui/button";
import { FieldError, useFormValidation } from "./ui/form-validation";
import { api } from "~/trpc/react";
import { isProgramTimeZone, programDateTimeInput } from "~/lib/program-time";
import { programTimeZoneLabel } from "~/lib/program-time-zone-label";
import { useProgramWriteAdmission } from "./program-write-admission";
import { useSessionAccessDenied } from "./session-view-state";
import { useSafeLocale } from "./use-safe-locale";
import { localizeAccountErrorOrFallback } from "~/lib/account-error-message";
import { formatClientError } from "~/lib/client-error-message";
import { invalidateAndReport } from "~/lib/invalidate-refresh";
import { settleRefreshes } from "~/lib/settle-refreshes";

export function ProgramTimeZoneSettings() {
  const [accessDenied, setAccessDenied] = useState(false);
  const settings = api.program.timeZoneSettings.useQuery(undefined, {
    enabled: !accessDenied,
  });
  const queryClient = useContext(QueryClientContext);
  const t = useTranslations("programTimeZone");
  const common = useTranslations("uiPatterns");
  const errorRecovery = useTranslations("errorRecovery");
  const locale = useSafeLocale();
  const [generation, setGeneration] = useState(0);
  const [saveRefreshFailed, setSaveRefreshFailed] = useState(false);
  const denied = useSessionAccessDenied({
    ...settings,
    isSuccess: settings.isSuccess && settings.data != null,
    queryKey: trpcQueryKey(api.program.timeZoneSettings, [
      "program",
      "timeZoneSettings",
    ]),
  });
  if (accessDenied !== denied) setAccessDenied(denied);
  useEffect(() => {
    if (!denied || !queryClient) return;
    queryClient.removeQueries({
      queryKey: trpcProcedureKey(api.program.timeZoneSettings, [
        "program",
        "timeZoneSettings",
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
  if (denied || ((settings.error || settings.isSuccess) && !settings.data))
    return (
      <StatePanel
        kind={denied ? "denied" : "error"}
        title={t("title")}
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
  if (!settings.data) return <StatePanel kind="loading" title={t("loading")} />;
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
      {/* Background recovery retains the draft; only an explicit successful reload adopts new evidence. */}
      <TimeZoneEditor
        key={generation}
        {...settings.data}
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

export function TimeZoneEditor({
  timeZone: initialTimeZone,
  canEdit,
  canApply = true,
  readFailed = false,
  timeZoneOptions,
  onReload,
  onRefreshFailedChange,
}: {
  timeZone: string;
  canEdit: boolean;
  canApply?: boolean;
  readFailed?: boolean;
  timeZoneOptions: string[];
  onReload?: () => Promise<void>;
  onRefreshFailedChange?: (failed: boolean) => void;
}) {
  const t = useTranslations("programTimeZone");
  const validationText = useTranslations("formValidation");
  const approvals = useTranslations("approvals");
  const profile = useTranslations("profilePolicy");
  const common = useTranslations("uiPatterns");
  const recovery = useTranslations("managementRecovery");
  const errorRecovery = useTranslations("errorRecovery");
  const router = useRouter();
  const locale = useLocale();
  const utils = api.useUtils();
  const { containerRef, attempted, markAttempted, resetValidation } =
    useFormValidation<HTMLElement>();
  const [timeZone, setTimeZone] = useState(initialTimeZone);
  const [zone, setZone] = useState(initialTimeZone);
  const [reloading, setReloading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshFailed, setRefreshFailed] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const [saved, setSaved] = useState(false);
  const [example, setExample] = useState(
    () => new Date(`${new Date().toISOString().slice(0, 10)}T12:00:00Z`),
  );
  // Reformat the several hundred options only when the preview instant or locale
  // changes. Labels are presentation; option values remain the original IANA IDs.
  const choices = useMemo(
    () =>
      [...new Set(["UTC", timeZone, ...timeZoneOptions])].map((value) => ({
        value,
        label: programTimeZoneLabel(value, example, locale),
      })),
    [timeZone, timeZoneOptions, example, locale],
  );
  const valid = isProgramTimeZone(zone);
  const admission = useProgramWriteAdmission(
    canEdit && !readFailed && !refreshFailed,
  );
  const syncSaved = async () => {
    setRefreshing(true);
    try {
      // Mark conversion evidence stale immediately; next-period editors retain
      // their draft and require Reload before adopting a changed program zone.
      await settleRefreshes([
        () => invalidateAndReport(utils.program.timeZoneSettings),
        () => invalidateAndReport(utils.program.nextRecruitment),
      ]);
      setRefreshFailed(false);
      onRefreshFailedChange?.(false);
      // Reload server i18n context so client and server render the same new zone.
      router.refresh();
    } catch {
      setRefreshFailed(true);
      onRefreshFailedChange?.(true);
    } finally {
      setRefreshing(false);
    }
  };
  const save = api.program.setTimeZone.useMutation({
    onSuccess: async () => {
      setSaved(true);
      setTimeZone(zone);
      await syncSaved();
    },
  });
  return (
    <section ref={containerRef} className="card space-y-4 p-5">
      <div>
        <h2 className="section-title">{t("title")}</h2>
        <p className="muted mt-1">{t("help")}</p>
      </div>
      {canEdit && !canApply && (
        <p className="muted text-sm">{approvals("sensitiveHelp")}</p>
      )}
      <label className="block space-y-1">
        <span className="label">{t("referenceDate")}</span>
        <input
          type="date"
          className="input min-h-11 lg:min-h-10"
          value={example.toISOString().slice(0, 10)}
          onChange={(event) => {
            // Noon UTC is an explicit shared reference instant for all choices.
            const next = new Date(`${event.target.value}T12:00:00Z`);
            if (Number.isFinite(next.getTime())) setExample(next);
          }}
        />
      </label>
      <div>
        <label className="block space-y-1">
          <span className="label">{t("zone")}</span>
          <select
            className="select min-h-11 w-full min-w-0 lg:min-h-10"
            aria-invalid={
              !valid || (attempted && zone === timeZone) ? true : undefined
            }
            aria-describedby={
              !valid || (attempted && zone === timeZone)
                ? "program-time-zone-label program-time-zone-error"
                : "program-time-zone-label"
            }
            value={zone}
            disabled={!admission.allowed || save.isPending || reloading}
            onChange={(e) => {
              setZone(e.target.value);
              setConfirmed(false);
              setSaved(false);
              resetValidation();
              if (save.error) save.reset?.();
            }}
          >
            <option value="UTC">
              {choices.find((choice) => choice.value === "UTC")?.label}
            </option>
            {[
              ...new Set(
                choices
                  .filter((choice) => choice.value !== "UTC")
                  .map((choice) => choice.value.split("/")[0]!),
              ),
            ].map((region) => (
              <optgroup key={region} label={region}>
                {/* Keep a supplied saved alias visible even when it has no region/city separator. */}
                {choices
                  .filter(
                    (choice) =>
                      choice.value === region ||
                      choice.value.startsWith(region + "/"),
                  )
                  .map(({ value, label }) => (
                    <option key={value} value={value}>
                      {label}
                    </option>
                  ))}
              </optgroup>
            ))}
          </select>
          <span
            id="program-time-zone-label"
            className="block text-sm break-words"
          >
            {choices.find((choice) => choice.value === zone)?.label}
          </span>
          <span className="muted text-xs">{t("iana")}</span>
        </label>
        <FieldError id="program-time-zone-error">
          {!valid
            ? t("invalid")
            : attempted && zone === timeZone
              ? validationText("selectOption")
              : null}
        </FieldError>
      </div>
      {valid && zone !== timeZone && (
        <div className="rounded-lg border border-slate-200 bg-slate-50 p-4 text-sm">
          <p className="font-medium">{t("preview")}</p>
          <dl className="mt-2 grid gap-1">
            <div>
              <dt className="inline font-medium">
                {programTimeZoneLabel(timeZone, example, locale)}:{" "}
              </dt>
              <dd className="inline">
                {programDateTimeInput(example, timeZone).replace("T", " ")}
              </dd>
            </div>
            <div>
              <dt className="inline font-medium">
                {programTimeZoneLabel(zone, example, locale)}:{" "}
              </dt>
              <dd className="inline">
                {programDateTimeInput(example, zone).replace("T", " ")}
              </dd>
            </div>
          </dl>
          <p className="mt-3">{t("impact")}</p>
        </div>
      )}
      {canEdit ? (
        <>
          <label className="flex min-h-11 items-start gap-2 text-sm lg:min-h-0">
            <input
              type="checkbox"
              checked={confirmed}
              onChange={(e) => setConfirmed(e.target.checked)}
              disabled={
                !admission.allowed ||
                zone === timeZone ||
                !valid ||
                save.isPending ||
                reloading
              }
              className="mt-1"
            />
            <span>{t("confirm")}</span>
          </label>
          <FormActions>
            <Button
              variant="primary"
              disabled={
                !admission.allowed ||
                !confirmed ||
                save.isPending ||
                reloading
              }
              onClick={() => {
                if (
                  !admission.isAllowed() ||
                  save.isPending ||
                  reloading ||
                  !confirmed
                )
                  return;
                if (!valid || zone === timeZone) {
                  markAttempted();
                  return;
                }
                resetValidation();
                save.mutate({ timeZone: zone, expectedTimeZone: timeZone });
              }}
            >
              {save.isPending
                ? t("saving")
                : canApply
                  ? t("save")
                  : approvals("requestAdmin")}
            </Button>
            {onReload && (
              <Button
                disabled={
                  save.isPending || reloading || refreshing || refreshFailed
                }
                onClick={async () => {
                  setReloading(true);
                  try {
                    await onReload();
                  } finally {
                    setReloading(false);
                  }
                }}
              >
                {profile("reload")}
              </Button>
            )}
          </FormActions>
        </>
      ) : (
        <p className="muted">{t("readOnly")}</p>
      )}
      {save.error?.data?.approvalId && (
        <QueuedApprovalNotice approvalId={save.error.data.approvalId} />
      )}
      {save.error && !save.error.data?.approvalId && (
        <InlineNotice tone="error" announcement="alert">
          {localizeAccountErrorOrFallback(
            save.error.message,
            locale,
            formatClientError(save.error, (key) =>
              errorRecovery(key.replace(/^errorRecovery\./, "")),
            ),
          )}
        </InlineNotice>
      )}
      {saved && (
        <StatusToast tone="success" announcement="status">
          {t("saved")}
        </StatusToast>
      )}
      {refreshFailed && (
        <InlineNotice
          tone="error"
          announcement="alert"
          action={
            <Button
              size="compact"
              disabled={refreshing}
              onClick={() => void syncSaved()}
            >
              {common("retry")}
            </Button>
          }
        >
          {recovery("refreshFailed", { section: t("title") })}
        </InlineNotice>
      )}
    </section>
  );
}
