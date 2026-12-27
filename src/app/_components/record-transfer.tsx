"use client";

import { useId, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { api } from "~/trpc/react";
import {
  TRANSFER_MAX_BYTES,
  transferFilesSchema,
  type TransferFile,
} from "~/lib/record-transfer";
import { INTERVENTION_REVIEW_DELAY_MS } from "~/lib/confirmation-timing";
import { invalidateAndReport } from "~/lib/invalidate-refresh";
import {
  localizeAccountErrorOrFallback,
  localizeClientError,
  type LocalizableClientError,
} from "~/lib/account-error-message";
import { formatClientError } from "~/lib/client-error-message";
import { Button } from "./ui/button";
import { InlineNotice, ScrollTable } from "./ui/patterns";
import { StatusToast } from "./ui/top-toast";
import { useActionReview } from "./ui/action-review";
import { FieldError } from "./ui/form-validation";
import { FieldRequirement } from "./field-requirement";
import { useSafeLocale } from "./use-safe-locale";
import {
  ReviewCountdown,
  ReviewDelayLabel,
  useReviewDelay,
} from "./use-review-delay";

export function RecordTransfer() {
  const t = useTranslations("recordTransfer");
  const history = useTranslations("tuteeHistory");
  const ui = useTranslations("uiPatterns");
  const interventions = useTranslations("admin.interventions");
  const actionReview = useTranslations("actionReview");
  const profileCompletion = useTranslations("profileCompletion");
  const errorRecovery = useTranslations("errorRecovery");
  const locale = useSafeLocale();
  const recoveryText = (key: string) =>
    errorRecovery(key.replace(/^errorRecovery\./, ""));
  const utils = api.useUtils();
  const [files, setFiles] = useState<TransferFile[]>([]);
  const [fileError, setFileError] = useState<string | null>(null);
  const [reading, setReading] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const [importReason, setImportReason] = useState("");
  const [dismissedImport, setDismissedImport] = useState<unknown>(null);
  const [importing, setImporting] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshFailed, setRefreshFailed] = useState(false);
  const importingRef = useRef(false);
  const refreshingRef = useRef(false);
  const selection = useRef(0);
  const exportReview = useActionReview();
  const preview = api.recordTransfer.preview.useMutation();
  async function refreshRecords() {
    if (refreshingRef.current) return;
    refreshingRef.current = true;
    setRefreshing(true);
    try {
      await invalidateAndReport(utils);
      setRefreshFailed(false);
    } catch {
      setRefreshFailed(true);
    } finally {
      refreshingRef.current = false;
      setRefreshing(false);
    }
  }
  const importer = api.recordTransfer.import.useMutation({
    onSuccess: async () => {
      try {
        setDismissedImport(null);
        await refreshRecords();
      } finally {
        importingRef.current = false;
        setImporting(false);
      }
    },
    onError: () => {
      importingRef.current = false;
      setImporting(false);
    },
    onSettled: () => {
      importingRef.current = false;
      setImporting(false);
    },
  });
  const exporter = api.recordTransfer.export.useMutation();
  const busy =
    reading ||
    preview.isPending ||
    importer.isPending ||
    importing ||
    refreshing ||
    exporter.isPending;
  function handleImport(reason: string) {
    if (
      !preview.data ||
      importingRef.current ||
      refreshingRef.current ||
      busy
    ) {
      return;
    }
    importingRef.current = true;
    setImporting(true);
    const input = {
      files,
      ticket: preview.data.ticket,
      reason,
    };
    if (typeof importer.mutateAsync === "function") {
      void importer
        .mutateAsync(input)
        .catch(() => {
          /* The feature displays the import error via StatusToast. */
        })
        .finally(() => {
          importingRef.current = false;
          setImporting(false);
        });
      return;
    }
    importer.mutate(input);
  }
  const summary = importer.data?.summary ?? preview.data?.summary;
  const mutationError =
    preview.error ??
    importer.error ??
    (exportReview.alertActive ? undefined : exporter.error);
  const error =
    fileError ??
    (mutationError
      ? localizeClientError(
          mutationError,
          locale,
          formatClientError(mutationError, recoveryText),
        )
      : undefined);
  const dismissError = () => {
    if (fileError) {
      setFileError(null);
      if (exporter.error && !exportReview.alertActive) exporter.reset?.();
    } else if (preview.error) {
      preview.reset?.();
    } else if (importer.error) {
      importer.reset?.();
    } else if (exporter.error && !exportReview.alertActive) {
      exporter.reset?.();
    }
  };

  async function download(templates: boolean, reason?: string) {
    setFileError(null);
    const result = await exporter.mutateAsync({
      templates,
      ...(reason ? { reason } : {}),
    });
    // ZIP code is loaded only when needed; other management pages do not pay for it.
    const { createRecordArchive } =
      await import("~/lib/record-transfer-archive");
    const bytes = createRecordArchive(result.files);
    const url = URL.createObjectURL(
      new Blob([new Uint8Array(bytes)], { type: "application/zip" }),
    );
    const link = document.createElement("a");
    link.href = url;
    link.download = templates
      ? "program-csv-templates.zip"
      : `program-records-${new Date().toISOString().slice(0, 10)}.zip`;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  async function selectFiles(selected: FileList | null) {
    const generation = ++selection.current;
    setFiles([]);
    setFileError(null);
    setConfirmed(false);
    setImportReason("");
    setDismissedImport(null);
    setRefreshFailed(false);
    importingRef.current = false;
    setImporting(false);
    preview.reset();
    importer.reset();
    exporter.reset();
    if (!selected?.length) return;
    setReading(true);
    try {
      const source = Array.from(selected);
      if (source.reduce((n, f) => n + f.size, 0) > TRANSFER_MAX_BYTES)
        throw new Error(t("limits"));
      let parsed: TransferFile[];
      if (
        source.length === 1 &&
        source[0]!.name.toLowerCase().endsWith(".zip")
      ) {
        const { readRecordArchive } =
          await import("~/lib/record-transfer-archive");
        parsed = readRecordArchive(
          new Uint8Array(await source[0]!.arrayBuffer()),
        );
      } else
        parsed = transferFilesSchema.parse(
          await Promise.all(
            source.map(async (f) => ({ name: f.name, text: await f.text() })),
          ),
        );
      if (generation === selection.current) setFiles(parsed);
    } catch (err) {
      if (generation === selection.current)
        setFileError(
          err instanceof Error && err.message === t("limits")
            ? t("limits")
            : localizeAccountErrorOrFallback(
                err instanceof Error ? err.message : undefined,
                locale,
                t("readError"),
              ),
        );
    } finally {
      if (generation === selection.current) setReading(false);
    }
  }

  return (
    <div className="max-w-4xl space-y-6">
      {exportReview.dialog}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h1 className="page-title">{t("title")}</h1>
          <p className="muted mt-2 max-w-2xl">{t("subtitle")}</p>
          <p className="mt-3 max-w-2xl rounded-lg border border-slate-200 bg-slate-50 p-3 text-sm">{history("importHelp")}</p>
        </div>
        <span className="rounded-full bg-amber-50 px-3 py-1 text-xs font-semibold text-amber-800">
          {t("headOnly")}
        </span>
      </div>
      <InlineNotice tone="warning">
        {interventions("staffRecordsNotice")}
      </InlineNotice>
      <section className="card p-5 sm:p-6" aria-labelledby="export-heading">
        <h2 id="export-heading" className="section-title">
          {t("exportTitle")}
        </h2>
        <p className="muted mt-2 text-sm">{t("exportHelp")}</p>
        <div className="mt-4 flex flex-wrap gap-3">
          <button
            type="button"
            className="btn-secondary min-h-11 lg:min-h-10"
            disabled={busy || exportReview.blocked("export-archive")}
            onClick={() =>
              exportReview.open({
                key: "export-archive",
                title: interventions("confirmExportArchiveTitle"),
                description: interventions("confirmExportArchive"),
                confirmLabel: t("exportButton"),
                confirmVariant: "primary",
                tone: "warning",
                reason: {
                  label: actionReview("reasonLabel"),
                  placeholder: actionReview("reasonPlaceholder"),
                  required: true,
                },
                repeatAfterRefresh: true,
                commit: (reason) => download(false, reason),
                refresh: async () => undefined,
              })
            }
          >
            {exporter.isPending ? t("working") : t("exportButton")}
          </button>
          <button
            type="button"
            className="btn-secondary min-h-11 lg:min-h-10"
            disabled={busy}
            onClick={() =>
              void download(true).catch((err) =>
                setFileError(
                  localizeClientError(
                    err as LocalizableClientError,
                    locale,
                    t("readError"),
                  ),
                ),
              )
            }
          >
            {t("templates")}
          </button>
        </div>
      </section>
      <section
        data-tone="warning"
        className="card warning-surface space-y-4 p-5 sm:p-6"
        aria-labelledby="import-heading"
      >
        <div>
          <h2 id="import-heading" className="section-title">
            {t("importTitle")}
          </h2>
          <p className="muted mt-2 text-sm">{t("importHelp")}</p>
        </div>
        <label className="block rounded-lg border border-dashed border-slate-300 bg-slate-50 p-4">
          <span className="label">{t("select")}</span>
          <input
            type="file"
            multiple
            accept=".csv,.zip,text/csv,application/zip"
            className="mt-3 block min-h-11 w-full min-w-0 text-sm file:mr-3 file:min-h-11 file:rounded-md file:border-0 file:bg-white file:px-3 file:font-medium"
            disabled={busy}
            onChange={(e) => void selectFiles(e.target.files)}
            aria-describedby="transfer-limits"
          />
          <span id="transfer-limits" className="muted mt-2 block text-xs">
            {t("limits")}
          </span>
        </label>
        {files.length > 0 && (
          <p className="muted text-sm">
            {t("selected", { count: files.length })}
          </p>
        )}
        <button
          type="button"
          className="btn-secondary min-h-11 lg:min-h-10"
          disabled={busy || !files.length || !!importer.data}
          onClick={() => {
            setConfirmed(false);
            setImportReason("");
            setDismissedImport(null);
            importer.reset();
            preview.mutate({ files });
          }}
        >
          {preview.isPending ? t("working") : t("preview")}
        </button>
        {summary && (
          <ScrollTable
            label={importer.data ? t("complete") : t("previewTitle")}
            hint={ui("scrollTable")}
          >
            <div className="rounded-lg border border-slate-200">
              <table className="data-table">
                <caption className="px-4 py-3 text-left text-sm font-semibold">
                  {importer.data ? t("complete") : t("previewTitle")}
                </caption>
                <thead>
                  <tr>
                    <th scope="col">{t("recordType")}</th>
                    <th scope="col">{t("new")}</th>
                    <th scope="col">{t("skipped")}</th>
                  </tr>
                </thead>
                <tbody>
                  {summary.map((row) => (
                    <tr key={row.table}>
                      <td>{row.table}</td>
                      <td>{row.created}</td>
                      <td>{row.skipped}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </ScrollTable>
        )}
        {preview.data && !importer.data && (
          <ImportConfirmation
            key={preview.data.ticket}
            confirmed={confirmed}
            onConfirmedChange={setConfirmed}
            reason={importReason}
            onReasonChange={setImportReason}
            busy={busy}
            working={importer.isPending || importing}
            onImport={handleImport}
          />
        )}
        {refreshFailed && (
          <InlineNotice
            tone="warning"
            announcement="alert"
            action={
              <Button
                size="compact"
                disabled={refreshing}
                onClick={() => void refreshRecords()}
              >
                {profileCompletion("retryRefresh")}
              </Button>
            }
          >
            {profileCompletion("refreshFailed")}
          </InlineNotice>
        )}
        {importer.data && dismissedImport !== importer.data && (
          <StatusToast
            tone="success"
            announcement="status"
            onDismiss={() => setDismissedImport(importer.data)}
          >
            {t("success")}
          </StatusToast>
        )}
      </section>
      {error && (
        <StatusToast
          tone="error"
          announcement="alert"
          onDismiss={dismissError}
        >
          {error}
        </StatusToast>
      )}
      <p className="muted text-sm">{t("scope")}</p>
    </div>
  );
}

function ImportConfirmation({
  confirmed,
  onConfirmedChange,
  reason,
  onReasonChange,
  busy,
  working,
  onImport,
}: {
  confirmed: boolean;
  onConfirmedChange: (value: boolean) => void;
  reason: string;
  onReasonChange: (value: string) => void;
  busy: boolean;
  working: boolean;
  onImport: (reason: string) => void;
}) {
  const t = useTranslations("recordTransfer");
  const actionReview = useTranslations("actionReview");
  const validationText = useTranslations("formValidation");
  const reasonId = useId();
  const reasonHintId = `${reasonId}-hint`;
  const reasonErrorId = `${reasonId}-error`;
  const [reasonTouched, setReasonTouched] = useState(false);
  const delay = useReviewDelay(INTERVENTION_REVIEW_DELAY_MS);
  const trimmedReason = reason.trim();
  const reasonValid = trimmedReason.length >= 5;
  const showReasonError =
    !reasonValid && (reasonTouched || trimmedReason.length > 0);
  const reasonErrorText = showReasonError
    ? trimmedReason.length === 0
      ? validationText("enterReason")
      : validationText("minCharacters", { min: 5 })
    : null;
  return (
    <div className="space-y-3 border-t border-slate-200 pt-4">
      <div className="space-y-1">
        <label className="label" htmlFor={reasonId}>
          {actionReview("reasonLabel")}
          <FieldRequirement state="required" />
        </label>
        <textarea
          id={reasonId}
          className="textarea w-full"
          rows={2}
          required
          minLength={5}
          maxLength={500}
          placeholder={actionReview("reasonPlaceholder")}
          aria-invalid={showReasonError ? true : undefined}
          aria-describedby={showReasonError ? reasonErrorId : reasonHintId}
          value={reason}
          disabled={busy}
          onBlur={() => setReasonTouched(true)}
          onChange={(e) => onReasonChange(e.target.value)}
        />
        {!showReasonError && (
          <p id={reasonHintId} className="muted text-xs">
            {validationText("minCharacters", { min: 5 })}
          </p>
        )}
        <FieldError id={reasonErrorId}>{reasonErrorText}</FieldError>
      </div>
      <label className="flex min-h-11 items-start gap-3 text-sm">
        <input
          type="checkbox"
          className="mt-1 size-5 shrink-0"
          checked={confirmed}
          disabled={busy}
          onChange={(e) => onConfirmedChange(e.target.checked)}
        />
        <span>{t("confirm")}</span>
      </label>
      <div>
        <ReviewCountdown id={delay.descriptionId} remaining={delay.remaining} />
        <button
          type="button"
          className="btn-primary min-h-11 lg:min-h-10"
          disabled={!confirmed || !reasonValid || delay.remaining > 0 || busy}
          aria-describedby={
            delay.remaining > 0 ? delay.descriptionId : undefined
          }
          onClick={() => {
            if (confirmed && reasonValid && delay.ready() && !busy)
              onImport(trimmedReason);
          }}
        >
          {working ? (
            t("working")
          ) : (
            <ReviewDelayLabel remaining={delay.remaining}>
              {t("importButton")}
            </ReviewDelayLabel>
          )}
        </button>
      </div>
    </div>
  );
}
