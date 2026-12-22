"use client";

import { useContext, useEffect, useId, useState } from "react";
import { QueryClientContext } from "@tanstack/react-query";
import { useTranslations } from "next-intl";
import { api } from "~/trpc/react";
import { trpcProcedureKey, trpcQueryKey } from "~/lib/trpc-query-key";
import {
  PROGRAM_TIMING_BOUNDS,
  parseCutoffTimeInput,
  type ProgramTimingSettings as TimingValues,
} from "~/lib/program-timing";
import { minToHm } from "~/lib/time";
import { invalidateAndReport } from "~/lib/invalidate-refresh";
import { settleRefreshes } from "~/lib/settle-refreshes";
import { Button, Switch } from "./ui/button";
import { FieldError, useFormValidation } from "./ui/form-validation";
import { FormActions, InlineNotice, StatePanel } from "./ui/patterns";
import { StatusToast } from "./ui/top-toast";
import { QueuedApprovalNotice } from "./queued-approval-notice";
import { useProgramWriteAdmission } from "./program-write-admission";
import { useSessionAccessDenied } from "./session-view-state";
import { useSafeLocale } from "./use-safe-locale";
import { localizeAccountErrorOrFallback } from "~/lib/account-error-message";
import { formatClientError } from "~/lib/client-error-message";

type NumericTimingFieldKey = Exclude<
  keyof TimingValues,
  "tuteeSessionExcuseCutoffTimeEnabled" | "tuteeSessionExcuseCutoffMinutes"
>;

const OTHER_TIMING_FIELDS: readonly {
  key: Exclude<NumericTimingFieldKey, "tuteeSessionExcuseCutoffDays">;
  unitKey: "hours" | "minutes" | "schoolDays" | "days" | "sessions";
}[] = [
  { key: "meetingExcuseCutoffMinutes", unitKey: "minutes" },
  { key: "sessionResponseWindowHours", unitKey: "hours" },
  { key: "cardAppealWindowSchoolDays", unitKey: "schoolDays" },
  { key: "subjectDropCooldownDays", unitKey: "days" },
  { key: "optOutCooldownDays", unitKey: "days" },
  { key: "signupVerificationWindowDays", unitKey: "days" },
  { key: "tuteeExcusedAbsencesPerRedCard", unitKey: "sessions" },
];

const ALL_NUMERIC_FIELDS: readonly {
  key: NumericTimingFieldKey;
  unitKey: "hours" | "minutes" | "schoolDays" | "days" | "sessions";
}[] = [
  { key: "tuteeSessionExcuseCutoffDays", unitKey: "days" },
  ...OTHER_TIMING_FIELDS,
];

export function ProgramTimingSettings() {
  const [accessDenied, setAccessDenied] = useState(false);
  const settings = api.program.timingSettings.useQuery(undefined, {
    enabled: !accessDenied,
  });
  const queryClient = useContext(QueryClientContext);
  const t = useTranslations("programTiming");
  const common = useTranslations("uiPatterns");
  const errorRecovery = useTranslations("errorRecovery");
  const locale = useSafeLocale();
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
          {queryErrorMessage}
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

type TimingDraft = {
  numbers: Record<NumericTimingFieldKey, string>;
  cutoffTimeEnabled: boolean;
  cutoffTime: string;
};

function toDraft(values: TimingValues): TimingDraft {
  return {
    numbers: {
      tuteeSessionExcuseCutoffDays: String(values.tuteeSessionExcuseCutoffDays),
      meetingExcuseCutoffMinutes: String(values.meetingExcuseCutoffMinutes),
      sessionResponseWindowHours: String(values.sessionResponseWindowHours),
      cardAppealWindowSchoolDays: String(values.cardAppealWindowSchoolDays),
      subjectDropCooldownDays: String(values.subjectDropCooldownDays),
      optOutCooldownDays: String(values.optOutCooldownDays),
      signupVerificationWindowDays: String(values.signupVerificationWindowDays),
      tuteeExcusedAbsencesPerRedCard: String(
        values.tuteeExcusedAbsencesPerRedCard,
      ),
    },
    cutoffTimeEnabled: values.tuteeSessionExcuseCutoffTimeEnabled,
    cutoffTime: minToHm(values.tuteeSessionExcuseCutoffMinutes),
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
  const errorRecovery = useTranslations("errorRecovery");
  const locale = useSafeLocale();
  const utils = api.useUtils();
  const baseId = useId();
  const { formRef, attempted, markAttempted, resetValidation } =
    useFormValidation<HTMLFormElement>();

  const [savedValues, setSavedValues] = useState<
    TimingValues & { version: number }
  >(initial);
  const [draft, setDraft] = useState<TimingDraft>(() => toDraft(initial));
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

  const fieldErrors: Partial<Record<NumericTimingFieldKey, string>> = {};
  const parsedNumbers: Partial<Record<NumericTimingFieldKey, number>> = {};
  for (const { key, unitKey } of ALL_NUMERIC_FIELDS) {
    const raw = draft.numbers[key].trim();
    const bounds = PROGRAM_TIMING_BOUNDS[key];
    const num = Number(raw);
    if (!raw || !Number.isInteger(num) || num < bounds.min || num > bounds.max) {
      fieldErrors[key] = t("rangeError", {
        min: bounds.min,
        max: bounds.max,
        unit: t(`units.${unitKey}`),
      });
    } else {
      parsedNumbers[key] = num;
    }
  }

  const cutoffDaysValue = parsedNumbers.tuteeSessionExcuseCutoffDays;
  const cutoffTimeApplies = cutoffDaysValue === undefined || cutoffDaysValue > 0;
  const parsedCutoffMinutes = parseCutoffTimeInput(draft.cutoffTime);
  const cutoffTimeError =
    cutoffTimeApplies && draft.cutoffTimeEnabled && parsedCutoffMinutes === null
      ? t("timeError")
      : undefined;

  const hasErrors = Object.keys(fieldErrors).length > 0 || !!cutoffTimeError;
  const dirty =
    ALL_NUMERIC_FIELDS.some(
      ({ key }) => draft.numbers[key].trim() !== String(savedValues[key]),
    ) ||
    (cutoffTimeApplies &&
      draft.cutoffTimeEnabled !==
        savedValues.tuteeSessionExcuseCutoffTimeEnabled) ||
    (cutoffTimeApplies &&
      draft.cutoffTimeEnabled &&
      draft.cutoffTime.trim() !==
        minToHm(savedValues.tuteeSessionExcuseCutoffMinutes));

  // Adopt clean server updates when there are no local unsaved edits or active
  // save, error, or recovery states. Require a strictly newer version so a stale
  // parent prop between save completion and query refetch cannot downgrade state.
  const canAdoptInitial =
    !dirty &&
    !save.error &&
    !save.isPending &&
    !reloading &&
    !refreshing &&
    !refreshFailed &&
    !readFailed;
  if (canAdoptInitial && initial.version > savedValues.version) {
    setSavedValues(initial);
    setDraft(toDraft(initial));
    if (attempted) {
      resetValidation();
    }
  }

  const controlsDisabled = !admission.allowed || save.isPending || reloading;
  const daysInputId = `${baseId}-tuteeSessionExcuseCutoffDays`;
  const daysHelpId = `${baseId}-tuteeSessionExcuseCutoffDays-help`;
  const daysErrorId = `${baseId}-tuteeSessionExcuseCutoffDays-error`;
  const daysInvalid = attempted && !!fieldErrors.tuteeSessionExcuseCutoffDays;

  const timeInputId = `${baseId}-tuteeSessionExcuseCutoffMinutes`;
  const timeHelpId = `${baseId}-tuteeSessionExcuseCutoffMinutes-help`;
  const timeErrorId = `${baseId}-tuteeSessionExcuseCutoffMinutes-error`;
  const timeInvalid = attempted && !!cutoffTimeError;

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
            tuteeSessionExcuseCutoffDays:
              parsedNumbers.tuteeSessionExcuseCutoffDays!,
            tuteeSessionExcuseCutoffTimeEnabled: cutoffTimeApplies
              ? draft.cutoffTimeEnabled
              : savedValues.tuteeSessionExcuseCutoffTimeEnabled,
            tuteeSessionExcuseCutoffMinutes:
              cutoffTimeApplies && draft.cutoffTimeEnabled
                ? parsedCutoffMinutes!
                : savedValues.tuteeSessionExcuseCutoffMinutes,
            meetingExcuseCutoffMinutes:
              parsedNumbers.meetingExcuseCutoffMinutes!,
            sessionResponseWindowHours:
              parsedNumbers.sessionResponseWindowHours!,
            cardAppealWindowSchoolDays:
              parsedNumbers.cardAppealWindowSchoolDays!,
            subjectDropCooldownDays: parsedNumbers.subjectDropCooldownDays!,
            optOutCooldownDays: parsedNumbers.optOutCooldownDays!,
            signupVerificationWindowDays:
              parsedNumbers.signupVerificationWindowDays!,
            tuteeExcusedAbsencesPerRedCard:
              parsedNumbers.tuteeExcusedAbsencesPerRedCard!,
            expectedVersion: savedValues.version,
          });
        }}
      >
        <div className="grid gap-4 sm:grid-cols-2">
          <div className="space-y-1">
            <label htmlFor={daysInputId} className="label block">
              {t("fields.tuteeSessionExcuseCutoffDays.label")}
            </label>
            <div className="flex items-center gap-2">
              <input
                id={daysInputId}
                type="number"
                inputMode="numeric"
                min={PROGRAM_TIMING_BOUNDS.tuteeSessionExcuseCutoffDays.min}
                max={PROGRAM_TIMING_BOUNDS.tuteeSessionExcuseCutoffDays.max}
                step={1}
                className="input w-28 tabular-nums"
                disabled={controlsDisabled}
                value={draft.numbers.tuteeSessionExcuseCutoffDays}
                aria-invalid={daysInvalid || undefined}
                aria-describedby={
                  daysInvalid ? `${daysHelpId} ${daysErrorId}` : daysHelpId
                }
                onChange={(event) => {
                  setDraft((prev) => ({
                    ...prev,
                    numbers: {
                      ...prev.numbers,
                      tuteeSessionExcuseCutoffDays: event.target.value,
                    },
                  }));
                  if (save.error) save.reset();
                }}
              />
              <span className="muted text-sm">{t("units.days")}</span>
            </div>
            <p id={daysHelpId} className="muted text-xs">
              {t("fields.tuteeSessionExcuseCutoffDays.help")}
            </p>
            <FieldError id={daysErrorId}>
              {daysInvalid ? fieldErrors.tuteeSessionExcuseCutoffDays : null}
            </FieldError>
          </div>

          <div className="space-y-1">
            <div className="flex items-center justify-between gap-3">
              {draft.cutoffTimeEnabled && cutoffTimeApplies ? (
                <label htmlFor={timeInputId} className="label">
                  {t("fields.tuteeSessionExcuseCutoffTime.label")}
                </label>
              ) : (
                <span className="label">
                  {t("fields.tuteeSessionExcuseCutoffTime.label")}
                </span>
              )}
              <Switch
                checked={
                  cutoffTimeApplies
                    ? draft.cutoffTimeEnabled
                    : savedValues.tuteeSessionExcuseCutoffTimeEnabled
                }
                label={t("fields.tuteeSessionExcuseCutoffTime.toggleLabel")}
                describedBy={timeHelpId}
                disabled={controlsDisabled || !cutoffTimeApplies}
                onChange={(checked) => {
                  setDraft((prev) => ({
                    ...prev,
                    cutoffTimeEnabled: checked,
                  }));
                  if (save.error) save.reset();
                }}
              />
            </div>
            {draft.cutoffTimeEnabled && cutoffTimeApplies ? (
              <div className="flex items-center gap-2">
                <input
                  id={timeInputId}
                  type="time"
                  className="input w-32 tabular-nums"
                  disabled={controlsDisabled}
                  value={draft.cutoffTime}
                  aria-invalid={timeInvalid || undefined}
                  aria-describedby={
                    timeInvalid ? `${timeHelpId} ${timeErrorId}` : timeHelpId
                  }
                  onChange={(event) => {
                    setDraft((prev) => ({
                      ...prev,
                      cutoffTime: event.target.value,
                    }));
                    if (save.error) save.reset();
                  }}
                />
              </div>
            ) : null}
            <p id={timeHelpId} className="muted text-xs">
              {!cutoffTimeApplies
                ? t("fields.tuteeSessionExcuseCutoffTime.helpZeroDays")
                : draft.cutoffTimeEnabled
                  ? t("fields.tuteeSessionExcuseCutoffTime.helpEnabled")
                  : t("fields.tuteeSessionExcuseCutoffTime.helpDisabled")}
            </p>
            <FieldError id={timeErrorId}>
              {timeInvalid ? cutoffTimeError : null}
            </FieldError>
          </div>

          {OTHER_TIMING_FIELDS.map(({ key, unitKey }) => {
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
                    disabled={controlsDisabled}
                    value={draft.numbers[key]}
                    aria-invalid={invalid || undefined}
                    aria-describedby={invalid ? `${helpId} ${errorId}` : helpId}
                    onChange={(event) => {
                      setDraft((prev) => ({
                        ...prev,
                        numbers: {
                          ...prev.numbers,
                          [key]: event.target.value,
                        },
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
