"use client";

import { useContext, useEffect, useId, useState } from "react";
import { QueryClientContext } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { api } from "~/trpc/react";
import { trpcProcedureKey, trpcQueryKey } from "~/lib/trpc-query-key";
import {
  PROGRAM_TIMING_BOUNDS,
  type ProgramTimingSettings as TimingValues,
} from "~/lib/program-timing";
import { invalidateAndReport } from "~/lib/invalidate-refresh";
import { settleRefreshes } from "~/lib/settle-refreshes";
import { Button } from "./ui/button";
import { FieldError, useFormValidation } from "./ui/form-validation";
import { FormActions, InlineNotice, StatePanel } from "./ui/patterns";
import { StatusToast } from "./ui/top-toast";
import { useProgramWriteAdmission } from "./program-write-admission";
import { useSessionAccessDenied } from "./session-view-state";

type TimingFieldKey = keyof TimingValues;

const TIMING_FIELDS: readonly {
  key: TimingFieldKey;
  unitKey: "hours" | "minutes" | "schoolDays" | "days" | "sessions";
}[] = [
  { key: "tuteeSessionExcuseCutoffHours", unitKey: "hours" },
  { key: "meetingExcuseCutoffMinutes", unitKey: "minutes" },
  { key: "sessionResponseWindowHours", unitKey: "hours" },
  { key: "cardAppealWindowSchoolDays", unitKey: "schoolDays" },
  { key: "subjectDropCooldownDays", unitKey: "days" },
  { key: "optOutCooldownDays", unitKey: "days" },
  { key: "signupVerificationWindowDays", unitKey: "days" },
  { key: "tuteeConsecutiveExcuseAlertThreshold", unitKey: "sessions" },
];

export function ProgramTimingSettings() {
  const [accessDenied, setAccessDenied] = useState(false);
  const settings = api.program.timingSettings.useQuery(undefined, {
    enabled: !accessDenied,
  });
  const queryClient = useContext(QueryClientContext);
  const t = useTranslations("programTiming");
  const common = useTranslations("uiPatterns");
  const [generation, setGeneration] = useState(0);
  const [saveRefreshFailed, setSaveRefreshFailed] = useState(false);
  const denied = useSessionAccessDenied({
    ...settings,
    isSuccess: settings.isSuccess && settings.data != null,
    queryKey: trpcQueryKey(api.program.timingSettings, [
      "program",
      "timingSettings",
    ]),
  });
  if (accessDenied !== denied) setAccessDenied(denied);
  useEffect(() => {
    if (!denied || !queryClient) return;
    queryClient.removeQueries({
      queryKey: trpcProcedureKey(api.program.timingSettings, [
        "program",
        "timingSettings",
      ]),
      exact: false,
    });
  }, [denied, queryClient]);

  if (denied || ((settings.error || settings.isSuccess) && !settings.data)) {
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
        {settings.error?.message ?? common("loadFailed")}
      </StatePanel>
    );
  }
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
          {settings.error.message}
        </InlineNotice>
      )}
      <TimingSettingsEditor
        key={generation}
        initial={settings.data}
        canEdit={settings.data.canEdit}
        canApply={settings.data.canApply}
        readFailed={!!settings.error}
        onRefreshFailedChange={setSaveRefreshFailed}
        onReload={async () => {
          const result = await settings.refetch();
          if (result.isSuccess) setGeneration((v) => v + 1);
        }}
      />
    </div>
  );
}

function toDraft(values: TimingValues): Record<TimingFieldKey, string> {
  return {
    tuteeSessionExcuseCutoffHours: String(values.tuteeSessionExcuseCutoffHours),
    meetingExcuseCutoffMinutes: String(values.meetingExcuseCutoffMinutes),
    sessionResponseWindowHours: String(values.sessionResponseWindowHours),
    cardAppealWindowSchoolDays: String(values.cardAppealWindowSchoolDays),
    subjectDropCooldownDays: String(values.subjectDropCooldownDays),
    optOutCooldownDays: String(values.optOutCooldownDays),
    signupVerificationWindowDays: String(values.signupVerificationWindowDays),
    tuteeConsecutiveExcuseAlertThreshold: String(
      values.tuteeConsecutiveExcuseAlertThreshold,
    ),
  };
}

function TimingSettingsEditor({
  initial,
  canEdit,
  canApply,
  readFailed,
  onReload,
  onRefreshFailedChange,
}: {
  initial: TimingValues & { version: number };
  canEdit: boolean;
  canApply: boolean;
  readFailed: boolean;
  onReload: () => Promise<void>;
  onRefreshFailedChange: (failed: boolean) => void;
}) {
  const t = useTranslations("programTiming");
  const approvals = useTranslations("approvals");
  const profile = useTranslations("profilePolicy");
  const common = useTranslations("uiPatterns");
  const recovery = useTranslations("managementRecovery");
  const utils = api.useUtils();
  const baseId = useId();
  const { formRef, attempted, markAttempted, resetValidation } =
    useFormValidation<HTMLFormElement>();

  const [savedValues, setSavedValues] = useState<TimingValues & { version: number }>(
    initial,
  );
  const [draft, setDraft] = useState<Record<TimingFieldKey, string>>(() =>
    toDraft(initial),
  );
  const [reloading, setReloading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshFailed, setRefreshFailed] = useState(false);
  const [savedSeq, setSavedSeq] = useState(0);

  const admission = useProgramWriteAdmission(
    canEdit && !readFailed && !refreshFailed,
  );

  const syncSaved = async () => {
    setRefreshing(true);
    try {
      await settleRefreshes([
        () => invalidateAndReport(utils.program.timingSettings),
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

  const save = api.program.setTimingSettings.useMutation({
    onSuccess: async (updated) => {
      setSavedValues(updated);
      setDraft(toDraft(updated));
      resetValidation();
      setSavedSeq((n) => n + 1);
      await syncSaved();
    },
  });

  const fieldErrors: Partial<Record<TimingFieldKey, string>> = {};
  const parsed: Partial<TimingValues> = {};
  for (const { key, unitKey } of TIMING_FIELDS) {
    const raw = draft[key].trim();
    const bounds = PROGRAM_TIMING_BOUNDS[key];
    const num = Number(raw);
    if (!raw || !Number.isInteger(num) || num < bounds.min || num > bounds.max) {
      fieldErrors[key] = t("rangeError", {
        min: bounds.min,
        max: bounds.max,
        unit: t(`units.${unitKey}`),
      });
    } else {
      parsed[key] = num;
    }
  }
  const hasErrors = Object.keys(fieldErrors).length > 0;
  const dirty = TIMING_FIELDS.some(
    ({ key }) => draft[key].trim() !== String(savedValues[key]),
  );

  return (
    <section className="card space-y-4 p-5">
      <div>
        <h2 className="section-title">{t("title")}</h2>
        <p className="muted mt-1 text-sm">{t("help")}</p>
      </div>
      {canEdit && !canApply && (
        <p className="muted text-sm">{approvals("sensitiveHelp")}</p>
      )}
      <form
        ref={formRef}
        noValidate
        className="space-y-4"
        onSubmit={(event) => {
          event.preventDefault();
          if (
            !admission.isAllowed() ||
            save.isPending ||
            reloading ||
            !dirty
          ) {
            return;
          }
          if (hasErrors) {
            markAttempted();
            return;
          }
          resetValidation();
          save.mutate({
            tuteeSessionExcuseCutoffHours: parsed.tuteeSessionExcuseCutoffHours!,
            meetingExcuseCutoffMinutes: parsed.meetingExcuseCutoffMinutes!,
            sessionResponseWindowHours: parsed.sessionResponseWindowHours!,
            cardAppealWindowSchoolDays: parsed.cardAppealWindowSchoolDays!,
            subjectDropCooldownDays: parsed.subjectDropCooldownDays!,
            optOutCooldownDays: parsed.optOutCooldownDays!,
            signupVerificationWindowDays: parsed.signupVerificationWindowDays!,
            tuteeConsecutiveExcuseAlertThreshold:
              parsed.tuteeConsecutiveExcuseAlertThreshold!,
            expectedVersion: savedValues.version,
          });
        }}
      >
        <div className="grid gap-4 sm:grid-cols-2">
          {TIMING_FIELDS.map(({ key, unitKey }) => {
            const bounds = PROGRAM_TIMING_BOUNDS[key];
            const inputId = `${baseId}-${key}`;
            const helpId = `${baseId}-${key}-help`;
            const errorId = `${baseId}-${key}-error`;
            const invalid = attempted && !!fieldErrors[key];
            return (
              <div key={key} className="space-y-1">
                <label htmlFor={inputId} className="label block">
                  {t(`fields.${key}.label`)}
                </label>
                <div className="flex items-center gap-2">
                  <input
                    id={inputId}
                    type="number"
                    inputMode="numeric"
                    min={bounds.min}
                    max={bounds.max}
                    step={1}
                    className="input w-28 tabular-nums"
                    disabled={!admission.allowed || save.isPending || reloading}
                    value={draft[key]}
                    aria-invalid={invalid || undefined}
                    aria-describedby={invalid ? `${helpId} ${errorId}` : helpId}
                    onChange={(event) => {
                      setDraft((prev) => ({
                        ...prev,
                        [key]: event.target.value,
                      }));
                      if (save.error) save.reset();
                    }}
                  />
                  <span className="muted text-sm">{t(`units.${unitKey}`)}</span>
                </div>
                <p id={helpId} className="muted text-xs">
                  {t(`fields.${key}.help`)}
                </p>
                <FieldError id={errorId}>
                  {invalid ? fieldErrors[key] : null}
                </FieldError>
              </div>
            );
          })}
        </div>

        {canEdit ? (
          <FormActions>
            <Button
              type="submit"
              variant="primary"
              disabled={
                !admission.allowed || !dirty || save.isPending || reloading
              }
            >
              {save.isPending
                ? t("saving")
                : canApply
                  ? t("save")
                  : approvals("requestAdmin")}
            </Button>
            <Button
              type="button"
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
          </FormActions>
        ) : (
          <p className="muted text-sm">{t("readOnly")}</p>
        )}
      </form>

      {save.error?.data?.approvalId && (
        <StatusToast
          tone="warning"
          announcement="status"
          onDismiss={() => save.reset()}
        >
          {approvals("queuedBody")}
        </StatusToast>
      )}
      {save.error && !save.error.data?.approvalId && (
        <StatusToast
          tone="error"
          announcement="alert"
          onDismiss={() => save.reset()}
        >
          {save.error.message}
        </StatusToast>
      )}
      {savedSeq > 0 && (
        <StatusToast
          key={`timing-saved-${savedSeq}`}
          tone="success"
          announcement="status"
          onDismiss={() => setSavedSeq(0)}
        >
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
