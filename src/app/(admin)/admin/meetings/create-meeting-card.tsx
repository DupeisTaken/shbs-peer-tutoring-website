"use client";

import { useId, useRef, useState } from "react";
import { useTimeZone, useTranslations } from "next-intl";
import { useMeetingPeriodBusy } from "~/app/_components/meeting-period-sections";
import { QueuedApprovalNotice } from "~/app/_components/queued-approval-notice";
import { Button } from "~/app/_components/ui/button";
import { InlineNotice } from "~/app/_components/ui/patterns";
import {
  FieldError,
  useFormValidation,
} from "~/app/_components/ui/form-validation";
import { useSafeLocale } from "~/app/_components/use-safe-locale";
import { StatusToast } from "~/app/_components/ui/top-toast";
import {
  localizeAccountErrorOrFallback,
  localizeClientError,
} from "~/lib/account-error-message";
import { queuedApprovalId } from "~/lib/approval-outcome";
import { formatClientError } from "~/lib/client-error-message";
import {
  resolveTermForMeetingDate,
  type MeetingTermWindow,
} from "~/lib/meeting-quarter";
import { getPeriodDisplay } from "~/lib/period";
import { parseProgramDateTime, programDateKey } from "~/lib/program-time";
import { api } from "~/trpc/react";
import { invalidateAfterMeetingCreate } from "./meeting-cache";

const ACCENT_BADGE =
  "badge bg-accent-50 text-accent-700 ring-1 ring-inset ring-accent-200/80";

/** Top-level creation card: meetings are entered once by date and auto-sorted
 *  into their matching program quarter on the server. */
export function CreateMeetingCard({
  terms,
  quarters,
  currentPeriodLabel,
}: {
  terms: readonly MeetingTermWindow[];
  quarters: boolean;
  currentPeriodLabel: string | null;
}) {
  const t = useTranslations();
  const locale = useSafeLocale();
  const validationText = useTranslations("formValidation");
  const timeZone = useTimeZone();
  const utils = api.useUtils();
  const fieldId = useId();
  const { containerRef, attempted, markAttempted, resetValidation } =
    useFormValidation<HTMLFormElement>();

  const [title, setTitle] = useState("");
  const [date, setDate] = useState(() => programDateKey(new Date(), timeZone));
  const [time, setTime] = useState("12:00");
  const [inputError, setInputError] = useState("");
  const [refreshFailed, setRefreshFailed] = useState(false);
  const [createdBanner, setCreatedBanner] = useState<{
    title: string;
    periodLabel: string | null;
  } | null>(null);

  const invalidate = () => invalidateAfterMeetingCreate(utils);
  const createAdmittedRef = useRef(false);

  const create = api.admin.createMeeting.useMutation({
    onSuccess: async (created) => {
      try {
        const createdTitle = created?.title ?? title.trim();
        const term = (
          created as
            | {
                term?: {
                  schoolYear: string;
                  quarter: "Q1" | "Q2" | "Q3" | "Q4";
                } | null;
              }
            | undefined
        )?.term;
        const periodLabel = term
          ? getPeriodDisplay(term, quarters).label
          : (previewPeriod?.label ?? null);
        setTitle("");
        setCreatedBanner({ title: createdTitle, periodLabel });
        setRefreshFailed(false);
        try {
          await invalidate();
        } catch {
          setRefreshFailed(true);
        }
      } finally {
        createAdmittedRef.current = false;
      }
    },
    onError: (error) => {
      createAdmittedRef.current = false;
      if (queuedApprovalId(error)) setTitle("");
    },
    onSettled: () => {
      createAdmittedRef.current = false;
    },
  });
  const createApprovalId = queuedApprovalId(create.error);

  useMeetingPeriodBusy(create.isPending);

  // Live preview of which quarter/semester the selected date will be sorted into.
  const previewPeriod = (() => {
    if (!date) return null;
    try {
      const parsed = parseProgramDateTime(`${date}T${time || "00:00"}`, timeZone);
      const matched = resolveTermForMeetingDate(parsed, terms, { timeZone });
      if (!matched) return null;
      const label = getPeriodDisplay(matched, quarters).label;
      return {
        label,
        isCurrent: matched.active || label === currentPeriodLabel,
      };
    } catch {
      return null;
    }
  })();

  return (
    <section
      aria-labelledby={`${fieldId}-heading`}
      className="card min-w-0 space-y-3 p-4 sm:p-5"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <h2 id={`${fieldId}-heading`} className="section-title">
            {t("admin.meetings.addHeading")}
          </h2>
          <p className="muted mt-0.5 text-xs">
            {t("admin.meetings.autoSortHint")}
          </p>
        </div>
        {previewPeriod && (
          <span
            className={previewPeriod.isCurrent ? ACCENT_BADGE : "badge-slate"}
          >
            {t("admin.meetings.autoSortTarget", {
              period: previewPeriod.label,
            })}
          </span>
        )}
      </div>

      <form
        ref={containerRef}
        noValidate
        className="grid min-w-0 grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-[minmax(0,1fr)_auto_auto_auto] xl:items-end"
        onSubmit={(e) => {
          e.preventDefault();
          if (createAdmittedRef.current || create.isPending) return;
          if (!title.trim()) {
            markAttempted();
            return;
          }
          let parsedDate: Date;
          try {
            parsedDate = parseProgramDateTime(
              `${date}T${time || "00:00"}`,
              timeZone,
            );
          } catch (error) {
            setInputError(
              localizeAccountErrorOrFallback(
                error instanceof Error ? error.message : null,
                locale,
                t("workflows.invalidDate"),
              ),
            );
            return;
          }
          createAdmittedRef.current = true;
          setInputError("");
          setRefreshFailed(false);
          setCreatedBanner(null);
          resetValidation();
          create.mutate({
            title: title.trim(),
            date: parsedDate,
          });
        }}
      >
        {/* Preferred widths shrink to the form width at enlarged text sizes;
            fixed rem minimums would override the controls' max-width. */}
        <div className="min-w-0 max-w-full sm:col-span-2 xl:col-span-1">
          <label htmlFor={`${fieldId}-title`} className="block">
            <span className="label">{t("admin.meetings.titlePlaceholder")}</span>
            <input
              id={`${fieldId}-title`}
              value={title}
              aria-invalid={attempted && !title.trim() ? true : undefined}
              aria-describedby={
                attempted && !title.trim() ? `${fieldId}-title-error` : undefined
              }
              onChange={(e) => {
                setTitle(e.target.value);
                if (createdBanner) setCreatedBanner(null);
              }}
              placeholder={t("admin.meetings.titlePlaceholder")}
              aria-label={t("admin.meetings.titlePlaceholder")}
              className="input field-auto-bounded [--field-min-width:12rem] !w-full"
            />
          </label>
          <FieldError id={`${fieldId}-title-error`}>
            {attempted && !title.trim() ? validationText("titleRequired") : null}
          </FieldError>
        </div>
        <label htmlFor={`${fieldId}-date`} className="min-w-0 max-w-full">
          <span className="label">{t("uiPatterns.meetingDate")}</span>
          <input
            id={`${fieldId}-date`}
            aria-label={t("uiPatterns.meetingDate")}
            type="date"
            value={date}
            aria-invalid={inputError ? true : undefined}
            aria-describedby={
              inputError ? `${fieldId}-datetime-error` : undefined
            }
            onChange={(e) => {
              setDate(e.target.value);
              if (inputError) setInputError("");
            }}
            className="input field-auto-bounded [--field-min-width:9rem] !w-full xl:!w-auto"
          />
        </label>
        <label htmlFor={`${fieldId}-time`} className="min-w-0 max-w-full">
          <span className="label">{t("admin.meetings.timeLabel")}</span>
          <input
            id={`${fieldId}-time`}
            type="time"
            value={time}
            aria-invalid={inputError ? true : undefined}
            aria-describedby={
              inputError ? `${fieldId}-datetime-error` : undefined
            }
            onChange={(e) => {
              setTime(e.target.value);
              if (inputError) setInputError("");
            }}
            aria-label={t("admin.meetings.timeLabel")}
            className="input field-auto-bounded [--field-min-width:7rem] !w-full xl:!w-auto"
          />
        </label>
        <Button
          type="submit"
          variant="primary"
          className="w-full sm:col-span-2 xl:col-span-1 xl:w-auto"
          disabled={create.isPending}
        >
          {t("admin.meetings.create")}
        </Button>
      </form>

      {inputError && (
        <p
          id={`${fieldId}-datetime-error`}
          role="alert"
          className="text-sm text-red-700"
        >
          {inputError}
        </p>
      )}
      {refreshFailed && (
        <InlineNotice
          tone="warning"
          announcement="alert"
          action={
            <Button
              size="compact"
              onClick={() => {
                setRefreshFailed(false);
                void invalidate().catch(() => setRefreshFailed(true));
              }}
            >
              {t("uiPatterns.retry")}
            </Button>
          }
        >
          {t("admin.meetings.refreshFailed")}
        </InlineNotice>
      )}
      {createApprovalId ? (
        <QueuedApprovalNotice approvalId={createApprovalId} />
      ) : (
        create.error && (
          <StatusToast tone="error" announcement="alert">
            {localizeClientError(
              create.error,
              locale,
              formatClientError(create.error, (key) => t(key)),
            )}
          </StatusToast>
        )
      )}
      {createdBanner && (
        <StatusToast tone="success" announcement="status">
          {createdBanner.periodLabel
            ? t("admin.meetings.createdInPeriod", {
                title: createdBanner.title,
                period: createdBanner.periodLabel,
              })
            : t("admin.meetings.createdNotice", { title: createdBanner.title })}
        </StatusToast>
      )}
    </section>
  );
}
