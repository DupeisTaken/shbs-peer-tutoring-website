"use client";

import Link from "next/link";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { useFormatter, useTranslations } from "next-intl";
import { getQueryKey } from "@trpc/react-query";
import { useQueryClient } from "@tanstack/react-query";
import { api, type RouterOutputs } from "~/trpc/react";
import {
  schoolHoursPreviewChanged,
  schoolHoursVisibleRows,
} from "~/lib/school-hours-visibility";
import { queuedApprovalId } from "~/lib/approval-outcome";
import {
  isProgramTimeZone,
  parseProgramDateTime,
  programDateKey,
} from "~/lib/program-time";
import { useReadOnly } from "./read-only";
import { SchoolHoursBaselineEditor } from "./school-hours-baseline";
import {
  SchoolHoursPreview,
  SchoolHoursPreviewReload,
  schoolHoursDenied,
} from "./school-hours-preview";
import { MonthlyHoursCounts } from "./monthly-hours-snapshot";
import { useActionReview } from "./ui/action-review";
import { Button } from "./ui/button";
import { DisclosureSection } from "./ui/disclosure-section";
import { FieldError, useFormValidation } from "./ui/form-validation";
import { InlineNotice, StatePanel } from "./ui/patterns";
import { QueryFeedback } from "./ui/query-feedback";
import {
  SchoolHoursRecipients,
  type SchoolHoursRecipient,
} from "./school-hours-recipients";

type Config = RouterOutputs["schoolHours"]["settings"]["config"];
type Draft = {
  enabled: boolean;
  recipients: SchoolHoursRecipient[];
  timeZone: string;
  includeStatistics: boolean;
  dateOverrides: Record<string, string>;
  version: number;
};
const draftFrom = (config: Config): Draft => ({
  enabled: config.enabled,
  recipients: config.recipientEmails.map((email) => ({
    email,
    label: config.recipientLabels[email] ?? "",
  })),
  timeZone: config.timeZone,
  includeStatistics: config.includeStatistics,
  dateOverrides: { ...config.dateOverrides },
  version: config.version,
});

// Compare edits to what the operator actually opened, even if a background
// settings read has already advanced the server version.
function settingsDraft(config: Config) {
  const draft = draftFrom(config);
  return { draft, original: draft };
}

function isSchoolHoursConflict(error: unknown) {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { data?: { code?: string } | null }).data?.code === "CONFLICT"
  );
}

export function SchoolHoursPanel() {
  const readOnly = useReadOnly();
  return readOnly ? null : <SchoolHoursController />;
}

function SchoolHoursController() {
  const t = useTranslations("schoolHours");
  const approvalText = useTranslations("approvals");
  const validation = useTranslations("formValidation");
  const timeZoneText = useTranslations("programTimeZone");
  const format = useFormatter();
  const fieldId = useId();
  const client = useQueryClient();
  const review = useActionReview();
  const {
    formRef: settingsFormRef,
    attempted: settingsAttempted,
    markAttempted: markSettingsAttempted,
    resetValidation: resetSettingsValidation,
  } = useFormValidation<HTMLFormElement>();
  const {
    containerRef: issueRef,
    attempted: issueAttempted,
    markAttempted: markIssueAttempted,
    resetValidation: resetIssueValidation,
  } = useFormValidation<HTMLDivElement>();
  const [editingRecipient, setEditingRecipient] = useState(false);
  const [open, setOpen] = useState(false);
  const [denied, setDenied] = useState(false);
  const [form, setForm] = useState<ReturnType<typeof settingsDraft> | null>(
    null,
  );
  const draft = form?.draft;
  const [month, setMonth] = useState("");
  const [initialized, setInitialized] = useState(false);
  const [requested, setRequested] = useState("");
  const [previewRejected, setPreviewRejected] = useState(false);
  const [reason, setReason] = useState("");
  const [overrideMonth, setOverrideMonth] = useState("");
  const settings = api.schoolHours.settings.useQuery(undefined, {
    enabled: !denied,
  });
  const baseline = api.schoolHours.baselinePreview.useQuery(undefined, {
    enabled: open && !denied,
    staleTime: 0,
  });
  const preview = api.schoolHours.preview.useQuery(
    { month: requested || month },
    { enabled: !!requested && !denied, retry: false, staleTime: 0 },
  );
  const save = api.schoolHours.save.useMutation();
  const generate = api.schoolHours.generate.useMutation();
  const retry = api.schoolHours.retry.useMutation();
  const accessDenied = [settings.error, baseline.error, preview.error].some(
    schoolHoursDenied,
  );
  const hidden = denied || accessDenied;
  const readGeneration = useRef(0);
  // A retry cannot restore access after a newer denial from another read.
  useLayoutEffect(() => {
    if (accessDenied) readGeneration.current += 1;
  }, [accessDenied, settings.error, baseline.error, preview.error]);
  useLayoutEffect(
    () => () => {
      readGeneration.current += 1;
    },
    [],
  );
  // A denied read ends the private draft session, including a requested preview.
  if (accessDenied && !denied) {
    setDenied(true);
    setEditingRecipient(false);
    setForm(null);
    setRequested("");
    setPreviewRejected(false);
    setReason("");
    resetSettingsValidation();
    resetIssueValidation();
  }
  const { revoke } = review;
  useEffect(() => {
    if (hidden) {
      revoke();
      client.removeQueries({ queryKey: getQueryKey(api.schoolHours) });
    }
  }, [hidden, client, revoke]);
  // Keep the adopted version and month stable across background settings reads.
  if (!hidden && settings.data) {
    if (!draft) setForm(settingsDraft(settings.data.config));
    if (!initialized) {
      const current = programDateKey(
        new Date(),
        settings.data.config.timeZone,
      ).slice(0, 7);
      setMonth(current);
      setOverrideMonth(current);
      setInitialized(true);
    }
  }
  const retryRead = async () => {
    const started = readGeneration.current;
    const result = await settings.refetch();
    if (started === readGeneration.current && result.isSuccess && result.data)
      setDenied(false);
  };
  const data = hidden ? undefined : settings.data;
  const dirty =
    !!draft &&
    !!data &&
    (editingRecipient ||
      JSON.stringify(draft) !== JSON.stringify(draftFrom(data.config)));
  const stale = !!draft && !!data && draft.version !== data.config.version;
  const blocked =
    !!settings.error ||
    !!baseline.error ||
    settings.isFetching ||
    baseline.isFetching ||
    review.blocked("controls");
  const baselineReviewCount =
    baseline.data?.participants.filter((person) => person.needsReview).length ??
    0;
  const requestedPreview = requested === month ? preview.data : undefined;
  const previewChanged =
    !!data &&
    !!requestedPreview &&
    (previewRejected ||
      schoolHoursPreviewChanged(requestedPreview, data, baseline.data));
  const snapshot =
    data && !dirty && !previewChanged ? requestedPreview : undefined;
  // A background read can invalidate an open confirmation. Once admitted,
  // the mutation owns its receipt and any read-only recovery.
  const reviewingIssue = useRef<{ hash: string; requestId: string } | null>(
    null,
  );
  useLayoutEffect(() => {
    if (
      reviewingIssue.current &&
      !review.busy &&
      reviewingIssue.current.hash !== snapshot?.contentHash
    ) {
      reviewingIssue.current = null;
      revoke();
    }
  }, [review.busy, revoke, snapshot?.contentHash]);
  const update = (patch: Partial<Draft>) => {
    setForm((previous) =>
      previous
        ? { ...previous, draft: { ...previous.draft, ...patch } }
        : previous,
    );
    setRequested("");
    setPreviewRejected(false);
    resetIssueValidation();
  };
  async function reloadBaseline() {
    const result = await baseline.refetch();
    if (!result.isSuccess || !result.data)
      throw new Error("Baseline read failed");
    return result.data;
  }
  async function refresh({
    acceptConfig = false,
    keepPreview = false,
    reloadPreview = false,
  }: {
    acceptConfig?: boolean;
    keepPreview?: boolean;
    reloadPreview?: boolean;
  } = {}) {
    const started = readGeneration.current;
    const [fresh, basis] = await Promise.all([
      settings.refetch(),
      baseline.refetch(),
    ]);
    if (
      started !== readGeneration.current ||
      !fresh.isSuccess ||
      !fresh.data ||
      !basis.isSuccess ||
      !basis.data
    )
      throw new Error("School hours refresh failed");
    if (acceptConfig) {
      setForm(settingsDraft(fresh.data.config));
      setEditingRecipient(false);
      resetSettingsValidation();
    }
    // A deliberate preview reload may adopt newer settings only if the form
    // was pristine and no local edit arrived while the reads were in flight.
    if (
      reloadPreview &&
      !editingRecipient &&
      form &&
      JSON.stringify(form.draft) === JSON.stringify(form.original)
    ) {
      const next = settingsDraft(fresh.data.config);
      setForm((current) => (current === form ? next : current));
    }
    // The preview has its own Retry. A failure here must not hold a saved
    // opening review in recovery or replace its freshly loaded balances.
    setPreviewRejected(false);
    if (keepPreview && requested && fresh.data.serviceHoursEnabled)
      void preview.refetch();
    else setRequested("");
    resetIssueValidation();
    return basis.data;
  }
  const trimmedZone = draft?.timeZone.trim() ?? "";
  const zoneBad = !!draft && (!trimmedZone || !isProgramTimeZone(trimmedZone));
  const recipientsBad = !!draft && draft.enabled && !draft.recipients.length;
  const isOverrideInvalid = (key: string, value: string) => {
    if (value.length < 7 || value.slice(0, 7) !== key) return true;
    if (zoneBad) return false;
    try {
      parseProgramDateTime(value, trimmedZone);
      return false;
    } catch {
      return true;
    }
  };
  const hasInvalidOverride =
    !!draft &&
    Object.entries(draft.dateOverrides).some(([key, value]) =>
      isOverrideInvalid(key, value),
    );
  const recipientsInvalid = settingsAttempted && recipientsBad;
  const zoneInvalid = settingsAttempted && zoneBad;
  const reasonInvalid =
    issueAttempted && !!snapshot && snapshot.revision > 1 && !reason.trim();
  function saveDraft() {
    if (
      !data?.canEdit ||
      !draft ||
      blocked ||
      stale ||
      editingRecipient ||
      !dirty
    )
      return;
    if (recipientsBad || zoneBad || hasInvalidOverride) {
      markSettingsAttempted();
      return;
    }
    resetSettingsValidation();
    const input = {
      enabled: draft.enabled,
      recipientEmails: draft.recipients.map(({ email }) => email),
      recipientLabels: Object.fromEntries(
        draft.recipients
          .filter(({ label }) => label)
          .map(({ email, label }) => [email, label]),
      ),
      timeZone: trimmedZone,
      includeStatistics: draft.includeStatistics,
      dateOverrides: { ...draft.dateOverrides },
      expectedVersion: draft.version,
    };
    review.open({
      key: `school-settings:${draft.version}`,
      title: t(data.canApply ? "save" : "requestSave"),
      description: t("saveHelp"),
      confirmLabel: t(data.canApply ? "save" : "requestSave"),
      confirmVariant: "primary",
      approvalId: queuedApprovalId,
      details: (
        <ul className="space-y-2">
          {draft.recipients.map(({ email, label }) => (
            <li key={email} className="flex flex-wrap items-center gap-2">
              <span className="break-all">{email}</span>
              {label && (
                <span className="bg-accent-100 text-accent-800 rounded-full px-2 py-1 text-xs [overflow-wrap:anywhere]">
                  {label}
                </span>
              )}
            </li>
          ))}
        </ul>
      ),
      commit: () => save.mutateAsync(input),
      refresh: () => refresh({ acceptConfig: true }),
      renderError: () => t("writeFailed"),
    });
  }
  function issue() {
    if (
      !data?.canGenerate ||
      !data.config.enabled ||
      !snapshot ||
      blocked ||
      snapshot.blockers.length ||
      preview.error ||
      preview.isFetching
    )
      return;
    if (snapshot.revision > 1 && !reason.trim()) {
      markIssueAttempted();
      return;
    }
    const issueKey = `school-issue:${snapshot.month}:${snapshot.contentHash}:${snapshot.revision}`;
    if (review.blocked(issueKey)) return;
    resetIssueValidation();
    const requestId = crypto.randomUUID();
    const input = {
      month: snapshot.month,
      expectedVersion: snapshot.configVersion,
      expectedBaselineVersion: snapshot.baselineVersion,
      expectedHeadId: snapshot.expectedHeadId,
      expectedContentHash: snapshot.contentHash,
      requestId,
      ...(snapshot.revision > 1 ? { reason: reason.trim() } : {}),
    };
    reviewingIssue.current = { hash: snapshot.contentHash, requestId };
    let conflict = false;
    review.open({
      key: issueKey,
      title: t(snapshot.revision > 1 ? "revise" : "issue"),
      description: t("issueHelp"),
      confirmLabel: t("confirmIssue"),
      confirmVariant: "primary",
      successMessage: t("issued"),
      // Only an authoritative CONFLICT proves requestId did not commit and the
      // captured snapshot can never succeed. Keep exact requestId replay for
      // transport errors, timeouts, and non-CONFLICT server failures.
      allowRetry: (error) => !isSchoolHoursConflict(error),
      details: (
        <p>
          {t("issueReview", {
            month: snapshot.month,
            revision: snapshot.revision,
            count: schoolHoursVisibleRows(snapshot).length,
          })}
        </p>
      ),
      onCancel: () => {
        if (reviewingIssue.current?.requestId === requestId)
          reviewingIssue.current = null;
      },
      commit: async () => {
        // A lost response may mean the new head is our own report. Keep the
        // original request ID available for exact replay once submitted.
        reviewingIssue.current = null;
        try {
          return await generate.mutateAsync(input);
        } catch (error) {
          if (isSchoolHoursConflict(error)) {
            conflict = true;
            setPreviewRejected(true);
          }
          throw error;
        }
      },
      refresh: () => refresh(),
      renderError: () => t(conflict ? "previewChanged" : "writeFailed"),
    });
  }
  const date = (value: Date | null | undefined, zone: string) =>
    value
      ? format.dateTime(value, {
          dateStyle: "medium",
          timeStyle: "short",
          timeZone: zone,
        })
      : t("none");
  const attention = data
    ? baselineReviewCount > 0
      ? t("baselineAttention", { count: baselineReviewCount })
      : !data.config.openingReviewedAt
        ? t("baselineSetupRequired")
        : ""
    : "";
  const title = `${t("title")} · ${data ? `${t(data.config.enabled ? "enabled" : "disabled")} · ${t("recipientCount", { count: data.config.recipientEmails.length })}${data.config.enabled ? ` · ${t("nextSend")}: ${date(data.config.nextDueAt, data.config.timeZone)}` : ""}${attention ? ` · ${attention}` : ""}` : t(hidden ? "denied" : "loading")}`;
  return (
    <DisclosureSection
      title={title}
      lifetime="retained"
      open={open}
      onOpenChange={setOpen}
    >
      {hidden ? (
        <StatePanel
          kind="denied"
          title={t("denied")}
          action={
            <Button
              disabled={settings.isFetching}
              onClick={() => void retryRead()}
            >
              {t("retryRead")}
            </Button>
          }
        />
      ) : (
        <>
          <QueryFeedback
            hasData={!!data}
            loading={!data && !settings.error}
            error={!!settings.error}
            retrying={settings.isFetching}
            loadingTitle={t("loading")}
            errorTitle={t(data ? "refreshFailed" : "loadFailed")}
            retryLabel={t("retryRead")}
            onRetry={() => void retryRead()}
          />
          {data && draft && (
            <div className="space-y-6">
              <p className="text-sm text-slate-700">{t("help")}</p>
              <QueryFeedback
                hasData={!!baseline.data}
                loading={!baseline.data && !baseline.error}
                error={!!baseline.error}
                retrying={baseline.isFetching}
                loadingTitle={t("loading")}
                errorTitle={t(baseline.data ? "refreshFailed" : "loadFailed")}
                retryLabel={t("retryRead")}
                onRetry={() => void baseline.refetch()}
              />
              {baseline.data && (
                // Reporting setup is deliberate work. Its counted summary stays
                // visible without pushing the ordinary hours roster offscreen.
                <DisclosureSection
                  title={`${t("baselineTitle")} · ${t("baselineSummary", {
                    review: baselineReviewCount,
                    committed:
                      baseline.data.participants.length - baselineReviewCount,
                  })}${baseline.data.blockers.length ? ` · ${t("baselineIssues", { count: baseline.data.blockers.length })}` : ""}`}
                  lifetime="retained"
                >
                  <SchoolHoursBaselineEditor
                    basis={baseline.data}
                    canReview={data.canGenerate}
                    blocked={blocked}
                    review={review}
                    reload={reloadBaseline}
                    refresh={() => refresh({ keepPreview: true })}
                  />
                </DisclosureSection>
              )}
              <form
                ref={settingsFormRef}
                noValidate
                className="space-y-3 border-t border-slate-200 pt-4"
                onSubmit={(event) => {
                  event.preventDefault();
                  saveDraft();
                }}
              >
                <h3 className="text-sm font-semibold">{t("settings")}</h3>
                {data.canEdit && !data.canApply && (
                  <p className="muted text-sm">
                    {approvalText("sensitiveHelp")}
                  </p>
                )}
                {/* Let long recipient tags wrap instead of widening the fieldset. */}
                <fieldset
                  disabled={!data.canEdit || blocked}
                  className="min-w-0 space-y-3"
                >
                  <label className="flex min-h-11 items-center gap-3 text-sm">
                    <input
                      type="checkbox"
                      checked={draft.enabled}
                      disabled={
                        !draft.enabled &&
                        (!data.config.openingReviewedAt ||
                          baselineReviewCount > 0 ||
                          !!baseline.data?.blockers.length ||
                          !data.transportAvailable ||
                          !data.optionalEmailEnabled ||
                          !data.serviceHoursEnabled)
                      }
                      onChange={(event) =>
                        update({ enabled: event.target.checked })
                      }
                    />
                    {t("enable")}
                  </label>
                  {(!data.config.openingReviewedAt ||
                    baselineReviewCount > 0 ||
                    !!baseline.data?.blockers.length ||
                    !data.transportAvailable ||
                    !data.optionalEmailEnabled ||
                    !data.serviceHoursEnabled) && (
                    <p className="text-sm text-amber-800">
                      {t("activationHelp")}
                    </p>
                  )}
                  <div>
                    <div
                      role="group"
                      aria-label={t("recipients")}
                      data-invalid={recipientsInvalid ? "true" : undefined}
                      aria-describedby={
                        recipientsInvalid
                          ? `${fieldId}-recipients-error`
                          : undefined
                      }
                      className={
                        recipientsInvalid
                          ? "field-group-invalid rounded-lg"
                          : undefined
                      }
                    >
                      <SchoolHoursRecipients
                        key={draft.version}
                        value={draft.recipients}
                        onChange={(recipients) => update({ recipients })}
                        onEditingChange={setEditingRecipient}
                      />
                    </div>
                    <FieldError id={`${fieldId}-recipients-error`}>
                      {recipientsInvalid ? validation("selectRecipient") : null}
                    </FieldError>
                  </div>
                  {editingRecipient && (
                    <p className="text-sm text-slate-600">
                      {t("finishRecipient")}
                    </p>
                  )}
                  <div>
                    <label
                      className="block space-y-1 text-sm"
                      htmlFor={`${fieldId}-zone`}
                    >
                      <span className="block">{t("zone")}</span>
                      <input
                        id={`${fieldId}-zone`}
                        className="input w-full"
                        required
                        aria-invalid={zoneInvalid || undefined}
                        aria-describedby={
                          zoneInvalid ? `${fieldId}-zone-error` : undefined
                        }
                        value={draft.timeZone}
                        onChange={(event) =>
                          update({ timeZone: event.target.value })
                        }
                      />
                    </label>
                    <FieldError id={`${fieldId}-zone-error`}>
                      {zoneInvalid ? timeZoneText("invalid") : null}
                    </FieldError>
                  </div>
                  <p className="muted text-sm">{t("scheduleHelp")}</p>
                  <div className="flex flex-wrap items-end gap-3">
                    <label className="space-y-1 text-sm">
                      <span className="block">{t("overrideMonth")}</span>
                      <input
                        type="month"
                        className="input control-compact lg:min-h-8 lg:py-1"
                        value={overrideMonth}
                        onChange={(event) =>
                          setOverrideMonth(event.target.value)
                        }
                      />
                    </label>
                    <Button
                      size="compact"
                      disabled={
                        !/^[1-9]\d{3}-(0[1-9]|1[0-2])$/.test(overrideMonth) ||
                        !!draft.dateOverrides[overrideMonth]
                      }
                      onClick={() => {
                        const year = Number(overrideMonth.slice(0, 4));
                        const selected = Number(overrideMonth.slice(5));
                        const last = new Date(
                          Date.UTC(year, selected, 0),
                        ).getUTCDate();
                        update({
                          dateOverrides: {
                            ...draft.dateOverrides,
                            [overrideMonth]: `${overrideMonth}-${String(last).padStart(2, "0")}T12:00`,
                          },
                        });
                      }}
                    >
                      {t("addOverride")}
                    </Button>
                  </div>
                  {Object.entries(draft.dateOverrides)
                    .sort(([a], [b]) => a.localeCompare(b))
                    .map(([selected, value]) => {
                      const overrideInvalid =
                        settingsAttempted && isOverrideInvalid(selected, value);
                      const overrideId = `${fieldId}-override-${selected}`;
                      const overrideErrorId = `${overrideId}-error`;
                      return (
                        <div key={selected} className="space-y-1">
                          <div className="flex flex-wrap items-end gap-3">
                            <label
                              className="min-w-0 flex-1 space-y-1 text-sm"
                              htmlFor={overrideId}
                            >
                              <span className="block">
                                {t("overrideFor", { month: selected })}
                              </span>
                              <input
                                id={overrideId}
                                type="datetime-local"
                                className="input max-w-full"
                                min={`${selected}-01T00:00`}
                                max={`${selected}-${String(new Date(Date.UTC(Number(selected.slice(0, 4)), Number(selected.slice(5)), 0)).getUTCDate()).padStart(2, "0")}T23:59`}
                                required
                                aria-invalid={overrideInvalid || undefined}
                                aria-describedby={
                                  overrideInvalid ? overrideErrorId : undefined
                                }
                                value={value}
                                onChange={(event) =>
                                  update({
                                    dateOverrides: {
                                      ...draft.dateOverrides,
                                      [selected]: event.target.value,
                                    },
                                  })
                                }
                              />
                            </label>
                            <Button
                              size="compact"
                              variant="ghost"
                              onClick={() => {
                                const next = { ...draft.dateOverrides };
                                delete next[selected];
                                update({ dateOverrides: next });
                              }}
                            >
                              {t("removeOverride")}
                            </Button>
                          </div>
                          <FieldError id={overrideErrorId}>
                            {overrideInvalid ? t("invalidSchedule") : null}
                          </FieldError>
                        </div>
                      );
                    })}
                  <label className="flex min-h-11 items-center gap-3 text-sm">
                    <input
                      type="checkbox"
                      checked={draft.includeStatistics}
                      onChange={(event) =>
                        update({ includeStatistics: event.target.checked })
                      }
                    />
                    {t("includeStatistics")}
                  </label>
                  {data.canEdit && (
                    <Button
                      type="submit"
                      variant="primary"
                      disabled={
                        !dirty ||
                        stale ||
                        editingRecipient ||
                        review.blocked(`school-settings:${draft.version}`)
                      }
                    >
                      {t(data.canApply ? "save" : "requestSave")}
                    </Button>
                  )}
                </fieldset>
              </form>
              {stale && (
                <InlineNotice
                  tone="warning"
                  action={
                    <Button
                      size="compact"
                      disabled={blocked}
                      onClick={() =>
                        void settings.refetch().then((result) => {
                          if (result.isSuccess && result.data) {
                            setForm(settingsDraft(result.data.config));
                            setEditingRecipient(false);
                            resetSettingsValidation();
                          }
                        })
                      }
                    >
                      {t("reload")}
                    </Button>
                  }
                >
                  {t("stale")}
                </InlineNotice>
              )}
              <section
                className="space-y-3 border-t border-slate-200 pt-4"
                aria-label={t("previewTitle")}
              >
                <h3 className="text-sm font-semibold">{t("previewTitle")}</h3>
                <p className="muted text-sm">{t("previewHelp")}</p>
                <div className="flex flex-wrap items-end gap-3">
                  <label className="space-y-1 text-sm">
                    <span className="block">{t("reportMonth")}</span>
                    <input
                      type="month"
                      className="input control-compact max-w-full lg:min-h-8 lg:py-1"
                      value={month}
                      disabled={review.blocked("controls")}
                      onChange={(event) => {
                        setMonth(event.target.value);
                        setRequested("");
                        setPreviewRejected(false);
                        setReason("");
                        resetIssueValidation();
                      }}
                    />
                  </label>
                  <Button
                    size="compact"
                    disabled={
                      !month ||
                      dirty ||
                      blocked ||
                      previewChanged ||
                      preview.isFetching ||
                      !data.serviceHoursEnabled
                    }
                    onClick={() => {
                      resetIssueValidation();
                      setPreviewRejected(false);
                      setRequested(month);
                      if (requested === month) void preview.refetch();
                    }}
                  >
                    {t("preview")}
                  </Button>
                </div>
                {dirty && (
                  <p className="muted text-sm">{t("saveBeforePreview")}</p>
                )}
                {requested && (
                  <QueryFeedback
                    hasData={!!snapshot}
                    loading={!snapshot && preview.isFetching}
                    error={!!preview.error}
                    retrying={preview.isFetching}
                    loadingTitle={t("loading")}
                    errorTitle={t("previewFailed")}
                    retryLabel={t("retryRead")}
                    onRetry={() =>
                      void preview.refetch().then((result) => {
                        if (result.isSuccess) setPreviewRejected(false);
                      })
                    }
                  />
                )}
                {previewChanged && !preview.isFetching && !preview.error && (
                  <SchoolHoursPreviewReload
                    disabled={
                      settings.isFetching ||
                      baseline.isFetching ||
                      review.blocked("controls")
                    }
                    reload={() => refresh({ reloadPreview: true })}
                  />
                )}
                {snapshot && (
                  <div ref={issueRef} className="space-y-3">
                    <SchoolHoursPreview preview={snapshot} />
                    {snapshot.revision > 1 && (
                      <div>
                        <label
                          className="block space-y-1 text-sm"
                          htmlFor={`${fieldId}-reason`}
                        >
                          <span className="block">{t("revisionReason")}</span>
                          <textarea
                            id={`${fieldId}-reason`}
                            className="input w-full"
                            maxLength={1000}
                            aria-invalid={reasonInvalid || undefined}
                            aria-describedby={
                              reasonInvalid
                                ? `${fieldId}-reason-error`
                                : undefined
                            }
                            value={reason}
                            disabled={review.blocked("controls")}
                            onChange={(event) => setReason(event.target.value)}
                          />
                        </label>
                        <FieldError id={`${fieldId}-reason-error`}>
                          {reasonInvalid ? validation("enterReason") : null}
                        </FieldError>
                      </div>
                    )}
                    {data.canGenerate && (
                      <Button
                        variant="primary"
                        disabled={
                          blocked ||
                          !data.config.enabled ||
                          snapshot.blockers.length > 0 ||
                          !!preview.error ||
                          preview.isFetching ||
                          review.blocked(
                            `school-issue:${snapshot.month}:${snapshot.contentHash}:${snapshot.revision}`,
                          )
                        }
                        onClick={issue}
                      >
                        {t(snapshot.revision > 1 ? "revise" : "issue")}
                      </Button>
                    )}
                  </div>
                )}
              </section>
              <section
                className="space-y-3 border-t border-slate-200 pt-4"
                aria-label={t("history")}
              >
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <h3 className="text-sm font-semibold">{t("history")}</h3>
                  <Button
                    size="compact"
                    disabled={settings.isFetching || review.busy}
                    onClick={() => void retryRead()}
                  >
                    {t("refreshStatus")}
                  </Button>
                </div>
                {!data.recentReports.length && (
                  <p className="muted text-sm">{t("emptyHistory")}</p>
                )}
                <ul className="space-y-3">
                  {data.recentReports.map((report) => (
                    <li
                      key={report.id}
                      className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-slate-200 p-3 text-sm"
                    >
                      <div className="min-w-0 space-y-2">
                        <Link
                          className="link inline-flex min-h-11 items-center lg:min-h-8"
                          href={`/admin/service-hours/school-reports/${encodeURIComponent(report.id)}`}
                        >
                          {t("reportLabel", {
                            month: report.month,
                            revision: report.revision,
                          })}
                        </Link>
                        <p className="muted">
                          {date(report.generatedAt, data.config.timeZone)}
                        </p>
                        <span className="badge-slate">
                          {t(
                            report.supersededById
                              ? "superseded"
                              : report.revokedAt
                                ? "linkRevoked"
                                : "issuedState",
                          )}
                        </span>
                        <MonthlyHoursCounts counts={report.deliveryCounts} />
                      </div>
                      {data.canGenerate &&
                        !report.supersededById &&
                        (report.deliveryCounts.failed ||
                          report.deliveryCounts.blocked) > 0 && (
                          <Button
                            size="compact"
                            disabled={
                              blocked ||
                              !data.config.enabled ||
                              !!report.revokedAt ||
                              review.blocked(`school-retry:${report.id}`)
                            }
                            onClick={() =>
                              review.open({
                                key: `school-retry:${report.id}`,
                                title: t("retryDelivery"),
                                description: t("retryHelp"),
                                confirmLabel: t("retryDelivery"),
                                confirmVariant: "primary",
                                successMessage: t("retryQueued"),
                                repeatAfterRefresh: true,
                                commit: () =>
                                  retry.mutateAsync({ id: report.id }),
                                refresh: () => refresh(),
                                renderError: () => t("writeFailed"),
                              })
                            }
                          >
                            {t("retryDelivery")}
                          </Button>
                        )}
                    </li>
                  ))}
                </ul>
              </section>
            </div>
          )}
        </>
      )}
      {!hidden && review.dialog}
    </DisclosureSection>
  );
}
