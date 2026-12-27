"use client";
import { useState } from "react";
import { useFormatter, useTranslations } from "next-intl";
import { api, type RouterOutputs } from "~/trpc/react";
import { TimedActionDialog } from "~/app/_components/timed-action-dialog";
import { Button } from "~/app/_components/ui/button";
import { AvailabilitySummary } from "~/app/_components/availability-summary";
import { ContactSummary } from "~/app/_components/contact-summary";
import { MailIcon } from "~/app/_components/icons";
import { useDialogPending } from "~/app/_components/ui/modal";
import { StatusToast } from "~/app/_components/ui/top-toast";
import { useSafeLocale } from "~/app/_components/use-safe-locale";
import { localizeClientError } from "~/lib/account-error-message";
import { formatClientError } from "~/lib/client-error-message";
import { contactPreferenceMissingPhone } from "~/lib/contact-preference";

type Row = RouterOutputs["studentWorkflow"]["tutorRoster"][number];
export function StudentScheduleAction({
  row,
  active = true,
  name = "",
  draft,
}: {
  row: Row;
  active?: boolean;
  name?: string;
  /** The assignment reader retains this draft when its dialog closes. */
  draft?: { value: string; onChange: (value: string) => void };
}) {
  const rootT = useTranslations();
  const t = useTranslations("workflow");
  const workflows = useTranslations("workflows");
  const tasks = useTranslations("tutor.tasks");
  const account = useTranslations("accountProfile");
  const sourcesText = useTranslations("studentScheduleRequest");
  const locale = useSafeLocale();
  const format = useFormatter();
  const utils = api.useUtils();
  const [open, setOpen] = useState(false);
  const [copyFeedback, setCopyFeedback] = useState<{
    email: string;
    state: "copied" | "error";
  } | null>(null);
  const [selectedSurveyId, setSelectedSurveyId] = useState("");
  const sources = api.studentWorkflow.scheduleRequestSources.useQuery(
    { pairingId: row.pairingId, tuteeId: row.tuteeId },
    {
      enabled: open && active,
      retry: false,
      staleTime: 0,
      refetchOnWindowFocus: true,
    },
  );
  const availableSources = sources.data?.sources ?? [];
  const selectedSource =
    availableSources.find((source) => source.surveyId === selectedSurveyId) ??
    (!selectedSurveyId && availableSources.length === 1
      ? availableSources[0]
      : undefined);
  const sourceReady =
    sources.isSuccess &&
    !sources.isFetching &&
    !sources.error &&
    (selectedSource ? !selectedSource.pending : sources.data?.legacy === true);
  const [localReason, setLocalReason] = useState("");
  const reason = draft?.value ?? localReason;
  const setReason = draft?.onChange ?? setLocalReason;
  const [saved, setSaved] = useState(false);
  const request = api.studentWorkflow.rejectSchedule.useMutation({
    onSuccess: async () => {
      setOpen(false);
      setReason("");
      setSaved(true);
      await utils.studentWorkflow.tutorRoster.invalidate();
    },
  });
  const busy = useDialogPending(request.isPending);
  const pairings = useTranslations("tutor.pairings");
  const eligible = active && !row.pending;
  const phone = row.phone?.trim() ? row.phone.trim() : null;
  const contact = row.contact?.trim() ? row.contact.trim() : null;
  const email = row.email?.trim() ? row.email.trim() : null;
  const missingPhone =
    !phone &&
    (row.contactMissingPhone ?? contactPreferenceMissingPhone(contact, phone));
  const hasContactDetails =
    active && (Boolean(phone ?? contact ?? email) || missingPhone);
  const currentCopyState =
    email && copyFeedback?.email === email ? copyFeedback.state : null;
  return (
    <div className="w-full space-y-4">
      {(!row.verified || Boolean(row.editedAt)) && (
        <div className="space-y-2">
          <div className="flex flex-wrap gap-2">
            {!row.verified && (
              <span className="badge-amber">{t("unverified")}</span>
            )}
            {row.editedAt && <span className="badge-slate">{t("edited")}</span>}
          </div>
          {!row.verified && row.verificationDueAt && (
            <p className="text-sm font-medium text-amber-800">
              {tasks("verificationDeadline", {
                date: format.dateTime(row.verificationDueAt, {
                  dateStyle: "medium",
                  timeStyle: "short",
                }),
              })}
            </p>
          )}
        </div>
      )}
      {hasContactDetails && (
        <section className="min-w-0 text-sm">
          <ContactSummary
            phone={phone}
            contact={contact}
            contactMissingPhone={row.contactMissingPhone}
            density="relaxed"
            emailRow={
              email && (
                <div className="space-y-1">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <p className="flex min-w-0 items-start gap-2 text-slate-800">
                      <MailIcon className="mt-0.5 h-3.5 w-3.5 shrink-0 text-slate-500" />
                      <span className="min-w-0 [overflow-wrap:anywhere] select-all">
                        {email}
                      </span>
                    </p>
                    <Button
                      type="button"
                      size="compact"
                      variant="secondary"
                      onClick={async () => {
                        try {
                          if (!navigator.clipboard)
                            throw new Error("Clipboard unavailable");
                          await navigator.clipboard.writeText(email);
                          setCopyFeedback({ email, state: "copied" });
                        } catch {
                          setCopyFeedback({ email, state: "error" });
                        }
                      }}
                    >
                      {account("copyEmail")}
                    </Button>
                  </div>
                  {currentCopyState && (
                    <p role="status" className="pl-5.5 text-xs text-slate-600">
                      {account(
                        currentCopyState === "copied" ? "copied" : "copyError",
                      )}
                    </p>
                  )}
                </div>
              )
            }
          />
        </section>
      )}
      <section
        className={hasContactDetails ? "border-t border-slate-200/80 pt-4" : ""}
      >
        <AvailabilitySummary
          slots={row.slots}
          heading={t("availability")}
          emptyText={pairings("availabilityMissing")}
          density="relaxed"
        />
      </section>
      {(row.pending || active) && (
        <div className="border-t border-slate-200/80 pt-3.5">
          {row.pending ? (
            <span className="badge-amber">{t("needsReview")}</span>
          ) : (
            <button
              type="button"
              aria-haspopup="dialog"
              className="link focus-visible:ring-accent-500 -mx-1 inline-flex min-h-11 items-center rounded-sm px-1 text-sm font-medium focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:outline-hidden disabled:cursor-not-allowed disabled:opacity-50 lg:min-h-8"
              disabled={busy}
              onClick={() => {
                setSelectedSurveyId("");
                setOpen(true);
              }}
            >
              {t("scheduleReject")}
            </button>
          )}
        </div>
      )}
      {saved && (
        <StatusToast
          tone="success"
          announcement="status"
          onDismiss={() => setSaved(false)}
        >
          {workflows("saved")}
        </StatusToast>
      )}
      {request.error && (
        <StatusToast
          tone="error"
          announcement="alert"
          onDismiss={() => request.reset?.()}
        >
          {localizeClientError(
            request.error,
            locale,
            formatClientError(request.error, (key) => rootT(key)),
          )}
        </StatusToast>
      )}
      {open && (
        <TimedActionDialog
          action="SCHEDULE"
          target={`${row.pairingId}:${row.tuteeId}${selectedSource ? `:${selectedSource.surveyId}` : ""}`}
          title={`${t("scheduleReject")}${name ? `: ${name}` : ""}`}
          message={sourcesText("consequences")}
          busy={request.isPending}
          error={request.error?.message}
          hideInlineError
          canConfirm={eligible && sourceReady && !busy && !!reason.trim()}
          onCancel={() => {
            request.reset?.();
            setOpen(false);
          }}
          onConfirm={(ticket) => {
            // A retained review must honor current read/assignment eligibility.
            if (!eligible || !sourceReady || busy || !reason.trim()) return;
            // Return the write promise so an identical rejection releases the
            // timed dialog's admission guard without discarding this draft.
            return request.mutateAsync({
              tuteeId: row.tuteeId,
              pairingId: row.pairingId,
              ...(selectedSource ? { surveyId: selectedSource.surveyId } : {}),
              reason,
              ticket,
            });
          }}
        >
          {sources.isFetching ? (
            <p role="status">{sourcesText("loading")}</p>
          ) : sources.error ? (
            <div role="alert" className="space-y-2">
              <p>{sourcesText("readFailed")}</p>
              <button
                type="button"
                className="btn-secondary min-h-11"
                disabled={busy}
                onClick={() => void sources.refetch()}
              >
                {sourcesText("retry")}
              </button>
            </div>
          ) : availableSources.length ? (
            <fieldset disabled={busy} className="space-y-2">
              <legend className="font-medium">{sourcesText("choose")}</legend>
              <p className="text-sm">{sourcesText("exactOnly")}</p>
              {availableSources.map((source) => (
                <label
                  key={source.surveyId}
                  className="flex min-h-11 items-start gap-2 rounded border p-2"
                >
                  <input
                    type="radio"
                    name={`schedule-source-${row.pairingId}-${row.tuteeId}`}
                    value={source.surveyId}
                    checked={selectedSource?.surveyId === source.surveyId}
                    disabled={busy || source.pending}
                    onChange={() => setSelectedSurveyId(source.surveyId)}
                    className="mt-1"
                  />
                  <span>
                    {source.name} · {source.termName} ·{" "}
                    {format.dateTime(source.submittedAt, {
                      dateStyle: "medium",
                      timeStyle: "short",
                    })}
                    <span className="block text-xs [overflow-wrap:anywhere]">
                      {sourcesText("source", {
                        id: source.sourceTuteeId,
                        request: source.surveyId,
                      })}
                    </span>
                    {source.pending && (
                      <span className="badge-amber">{t("needsReview")}</span>
                    )}
                  </span>
                </label>
              ))}
            </fieldset>
          ) : sources.isSuccess && !sources.data?.legacy ? (
            <p role="alert">{sourcesText("none")}</p>
          ) : null}
          <label className="block text-sm">
            {t("reason")}
            <textarea
              className="input mt-2 w-full"
              rows={3}
              maxLength={2000}
              value={reason}
              disabled={busy}
              onChange={(e) => setReason(e.target.value)}
            />
          </label>
        </TimedActionDialog>
      )}
    </div>
  );
}
