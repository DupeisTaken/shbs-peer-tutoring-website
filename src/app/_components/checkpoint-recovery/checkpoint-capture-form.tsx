"use client";

import { useFormatter, useTranslations } from "next-intl";
import type { CheckpointAdapterId } from "~/server/recovery/checkpoint-contract";
import type { RouterOutputs } from "~/trpc/react";
import { Button } from "../ui/button";
import { FieldError, useFormValidation } from "../ui/form-validation";
import { QueryFeedback } from "../ui/query-feedback";
import { StatusToast } from "../ui/top-toast";
import { SummaryTable, TableAction, TableActions } from "../ui/summary-table";
import {
  adapters,
  type RecoveryFeedbackLabels,
  type Role,
} from "./checkpoint-ledger";

export function CheckpointCaptureForm({
  formId,
  role,
  adapter,
  sourceId,
  busy,
  capturePending,
  captureAccepted,
  captureToast,
  captureFailed,
  onAdapterChange,
  onSourceIdChange,
  onSubmitCapture,
  onDismissCaptureToast,
  onCaptureAgain,
}: {
  formId: string;
  role: Role;
  adapter: CheckpointAdapterId;
  sourceId: string;
  busy: boolean;
  capturePending: boolean;
  captureAccepted: boolean;
  captureToast: boolean;
  captureFailed: boolean;
  onAdapterChange: (adapter: CheckpointAdapterId) => void;
  onSourceIdChange: (sourceId: string) => void;
  onSubmitCapture: () => void;
  onDismissCaptureToast: () => void;
  onCaptureAgain: () => void;
}) {
  const t = useTranslations("checkpointRecovery");
  const validationText = useTranslations("formValidation");
  const {
    formRef: captureFormRef,
    attempted: captureAttempted,
    markAttempted: markCaptureAttempted,
    resetValidation: resetCaptureValidation,
  } = useFormValidation<HTMLFormElement>();
  return (
    <form
      ref={captureFormRef}
      noValidate
      className="card space-y-4 p-4 sm:p-5"
      onSubmit={(event) => {
        event.preventDefault();
        if (busy || captureAccepted) return;
        if (!sourceId.trim()) {
          markCaptureAttempted();
          return;
        }
        resetCaptureValidation();
        onSubmitCapture();
      }}
    >
      <h3 className="section-title">{t("captureTitle")}</h3>
      <fieldset
        disabled={busy || captureAccepted}
        className="grid gap-4 sm:grid-cols-2"
      >
        <div>
          <label className="mb-1 block font-medium" htmlFor={`${formId}-domain`}>
            {t("domain")}
          </label>
          <select
            id={`${formId}-domain`}
            className="select w-full"
            value={adapter}
            onChange={(event) =>
              onAdapterChange(event.target.value as CheckpointAdapterId)
            }
          >
            {adapters.map((value) => (
              <option
                key={value}
                value={value}
                disabled={
                  value === "PROGRAM_REFRESH" && role === "COORDINATOR"
                }
              >
                {t(`domains.${value}`)}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label className="mb-1 block font-medium" htmlFor={`${formId}-source`}>
            {t("source")}
          </label>
          <input
            id={`${formId}-source`}
            className="input w-full"
            value={sourceId}
            maxLength={200}
            aria-invalid={
              captureAttempted && !sourceId.trim() ? true : undefined
            }
            aria-describedby={
              captureAttempted && !sourceId.trim()
                ? `${formId}-help ${formId}-source-error`
                : `${formId}-help`
            }
            onChange={(event) => onSourceIdChange(event.target.value)}
          />
          <FieldError id={`${formId}-source-error`}>
            {captureAttempted && !sourceId.trim()
              ? validationText("requiredField")
              : null}
          </FieldError>
        </div>
      </fieldset>
      <p id={`${formId}-help`} className="muted">
        {t("sourceHelp")}
      </p>
      <div className="flex flex-wrap gap-2">
        <Button
          type="submit"
          variant="secondary"
          disabled={busy || captureAccepted}
        >
          {t(capturePending ? "pending" : "capture")}
        </Button>
        {captureAccepted && (
          <Button disabled={busy} onClick={onCaptureAgain}>
            {t("captureAgain")}
          </Button>
        )}
      </div>
      {captureAccepted && captureToast && (
        <StatusToast
          tone="success"
          announcement="status"
          onDismiss={onDismissCaptureToast}
        >
          {t("captured")}
        </StatusToast>
      )}
      {captureFailed && <p role="alert">{t("captureFailed")}</p>}
    </form>
  );
}

export function SavedCheckpointsSection({
  feedback,
  data,
  isLoading,
  isError,
  isFetching,
  busy,
  hasPrevious,
  onRetry,
  onSelect,
  onPrevious,
  onNext,
}: {
  feedback: RecoveryFeedbackLabels;
  data: RouterOutputs["recovery"]["checkpoints"] | undefined;
  isLoading: boolean;
  isError: boolean;
  isFetching: boolean;
  busy: boolean;
  hasPrevious: boolean;
  onRetry: () => void;
  onSelect: (id: string) => void;
  onPrevious: () => void;
  onNext: (nextCursor: string) => void;
}) {
  const t = useTranslations("checkpointRecovery");
  const format = useFormatter();
  return (
    <section className="card space-y-4 p-4 sm:p-5">
      <h3 className="section-title">{t("saved")}</h3>
      <QueryFeedback
        {...feedback}
        hasData={!!data}
        loading={isLoading}
        error={isError}
        retrying={isFetching}
        onRetry={onRetry}
      />
      {data && (
        <>
          <SummaryTable label={t("saved")}>
            <thead>
              <tr>
                <th scope="col">{t("domain")}</th>
                <th scope="col">{t("source")}</th>
                <th scope="col">{t("capturedAt")}</th>
                <th scope="col">{t("actions")}</th>
              </tr>
            </thead>
            <tbody>
              {data.items.map((item) => (
                <tr key={item.id}>
                  <td>
                    {adapters.includes(item.adapter as CheckpointAdapterId)
                      ? t(`domains.${item.adapter as CheckpointAdapterId}`)
                      : item.adapter}
                  </td>
                  <td className="font-mono text-xs [overflow-wrap:anywhere]">
                    {item.sourceEntity}: {item.sourceId}
                  </td>
                  <td>
                    {format.dateTime(new Date(item.createdAt), {
                      dateStyle: "medium",
                      timeStyle: "short",
                    })}
                  </td>
                  <TableActions>
                    <TableAction
                      disabled={busy}
                      onClick={() => onSelect(item.id)}
                    >
                      {t("compare")}
                    </TableAction>
                  </TableActions>
                </tr>
              ))}
            </tbody>
          </SummaryTable>
          {!data.items.length && <p>{t("empty")}</p>}
          <div className="flex flex-wrap gap-2">
            <Button
              size="compact"
              disabled={busy || !hasPrevious}
              onClick={onPrevious}
            >
              {t("previous")}
            </Button>
            <Button
              size="compact"
              disabled={busy || !data.nextCursor}
              onClick={() => {
                const nextCursor = data.nextCursor;
                if (nextCursor) onNext(nextCursor);
              }}
            >
              {t("next")}
            </Button>
          </div>
        </>
      )}
    </section>
  );
}

export function CheckpointLookupForm({
  formId,
  lookup,
  busy,
  onLookupChange,
  onSubmitLookup,
}: {
  formId: string;
  lookup: string;
  busy: boolean;
  onLookupChange: (value: string) => void;
  onSubmitLookup: (trimmedLookup: string) => void;
}) {
  const t = useTranslations("checkpointRecovery");
  const validationText = useTranslations("formValidation");
  const {
    formRef: lookupFormRef,
    attempted: lookupAttempted,
    markAttempted: markLookupAttempted,
    resetValidation: resetLookupValidation,
  } = useFormValidation<HTMLFormElement>();
  return (
    <form
      ref={lookupFormRef}
      noValidate
      className="flex flex-wrap items-end gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        if (busy) return;
        if (!lookup.trim()) {
          markLookupAttempted();
          return;
        }
        resetLookupValidation();
        onSubmitLookup(lookup.trim());
      }}
    >
      <div className="min-w-0 flex-1">
        <label className="mb-1 block font-medium" htmlFor={`${formId}-lookup`}>
          {t("lookup")}
        </label>
        <input
          id={`${formId}-lookup`}
          className="input w-full"
          value={lookup}
          maxLength={200}
          aria-invalid={lookupAttempted && !lookup.trim() ? true : undefined}
          aria-describedby={
            lookupAttempted && !lookup.trim()
              ? `${formId}-lookup-error`
              : undefined
          }
          disabled={busy}
          onChange={(event) => onLookupChange(event.target.value)}
        />
        <FieldError id={`${formId}-lookup-error`}>
          {lookupAttempted && !lookup.trim()
            ? validationText("requiredField")
            : null}
        </FieldError>
      </div>
      <Button type="submit" disabled={busy}>
        {t("inspect")}
      </Button>
    </form>
  );
}
