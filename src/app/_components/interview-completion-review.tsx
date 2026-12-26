"use client";

import { useEffect, useId, useRef, useState } from "react";
import { ApplicationAccountSetupButton } from "./application-account-setup";
import { useFormatter, useTimeZone, useTranslations } from "next-intl";
import { api, type RouterOutputs } from "~/trpc/react";
import { localizeAccountErrorOrFallback } from "~/lib/account-error-message";
import {
  formatClientError,
  type ClientErrorLike,
} from "~/lib/client-error-message";
import { parseProgramDateTime, programDateTimeInput } from "~/lib/program-time";
import { useSafeLocale } from "./use-safe-locale";
import { Button } from "./ui/button";
import { FieldError, useFormValidation } from "./ui/form-validation";
import { Modal } from "./ui/modal";
import { FormSection, InlineNotice } from "./ui/patterns";

export type CompletionParticipant = {
  tutorId: string;
  tutor: { englishName: string; status: string | null };
  attended: boolean;
  creditHours: number;
  currentPanel: boolean;
};
export type InterviewRecord =
  RouterOutputs["interviewManagement"]["options"]["applications"]["rows"][number] & {
    completionParticipants?: CompletionParticipant[];
  };
export type CompletionDraft = {
  date: string;
  duration: string;
  attended: string[];
  reason: string;
  version: Date;
  evidence?: InterviewRecord;
  outcome?: "applied" | "queued";
  refreshFailed?: boolean;
};

/** Summary reads contain no secrets; the setup action loads its exact application on demand. */
export function InterviewWorkflowStatus({
  application,
  navigationBlocked = false,
}: {
  application: InterviewRecord;
  navigationBlocked?: boolean;
}) {
  const t = useTranslations("interviewReview");
  const all = useTranslations();
  return (
    <div className="my-3 space-y-2 rounded-lg bg-slate-50 p-3 text-sm">
      <p>
        {t("decision", {
          status: all(`admin.applications.status.${application.status}`),
        })}
      </p>
      {application.pendingDecision && <p>{t("decisionPending")}</p>}
      <p>
        {t(
          application.interviewCompletedAt
            ? "hoursRecorded"
            : "completionPending",
        )}
      </p>
      {application.pendingCompletion && <p>{t("awardPending")}</p>}
      {application.registration && (
        <p>{t(`registration.${application.registration.state}`)}</p>
      )}
      {application.type === "INITIAL" &&
        application.status === "ACCEPTED" &&
        !application.isInvalid && (
          <ApplicationAccountSetupButton
            applicationId={application.id}
            name={application.name}
            label={t("registrationAction")}
            disabled={navigationBlocked}
          />
        )}
    </div>
  );
}

/** The parent retains each cancelled draft, including its reviewed version. A successful
 * write owns a separate read-only recovery step and can never be repeated by Refresh. */
export function InterviewCompletionReview({
  application,
  initialDraft,
  onClose,
  refresh,
  reload,
  onAccessDenied,
  readAvailable = true,
}: {
  application: InterviewRecord;
  initialDraft?: CompletionDraft;
  onClose: (draft?: CompletionDraft) => void;
  refresh: () => Promise<unknown>;
  reload: () => Promise<InterviewRecord>;
  onAccessDenied?: () => void;
  readAvailable?: boolean;
}) {
  const t = useTranslations("interviewReview");
  const all = useTranslations();
  const validationText = useTranslations("formValidation");
  const format = useFormatter();
  const timeZone = useTimeZone();
  const locale = useSafeLocale();
  const fieldId = useId();
  const correctionT = useTranslations("interviewReview.correctionEvidence");
  const [evidence, setEvidence] = useState(
    initialDraft?.evidence ?? application,
  );
  const [draft, setDraft] = useState<CompletionDraft>(
    () =>
      initialDraft ?? {
        date: application.interviewCompletedAt
          ? programDateTimeInput(application.interviewCompletedAt, timeZone)
          : "",
        duration: String(application.interviewDurationMin ?? 30),
        attended: (application.completionParticipants ?? [])
          .filter((p) => p.attended)
          .map((p) => p.tutorId),
        reason: "",
        version: application.updatedAt,
      },
  );
  const [step, setStep] = useState<"edit" | "review" | "applied" | "queued">(
    initialDraft?.outcome ?? "edit",
  );
  const [error, setError] = useState("");
  const [refreshFailed, setRefreshFailed] = useState(
    initialDraft?.refreshFailed ?? false,
  );
  const [refreshing, setRefreshing] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [readRecoveryFailed, setReadRecoveryFailed] = useState(false);
  const writing = useRef(false);
  const reading = useRef(false);
  const {
    formRef: editor,
    attempted: validationAttempted,
    markAttempted: markValidationAttempted,
    resetValidation,
  } = useFormValidation<HTMLFormElement>();
  const reviewHeading = useRef<HTMLHeadingElement>(null);
  const localizeError = (caught: unknown, fallback: string) => {
    const clientError = caught as ClientErrorLike;
    const rawMessage =
      caught instanceof Error
        ? caught.message
        : typeof clientError?.message === "string"
          ? clientError.message
          : undefined;
    const resolvedFallback =
      clientError?.data?.code ||
      (rawMessage &&
        /failed to fetch|networkerror|load failed|network request failed/i.test(
          rawMessage,
        ))
        ? formatClientError(clientError, all)
        : fallback;
    return localizeAccountErrorOrFallback(rawMessage, locale, resolvedFallback);
  };
  // Replacing editor/review controls must leave keyboard focus inside the dialog.
  useEffect(() => {
    if (step === "review") reviewHeading.current?.focus();
    else if (step === "edit") editor.current?.querySelector("input")?.focus();
  }, [step, editor]);
  const mutation = api.interviewManagement.complete.useMutation();
  const busy = mutation.isPending || refreshing || submitting;
  const correction = !!evidence.interviewCompletedAt;
  // The private evidence reader supplies historical physical-panel candidates
  // and real source amounts. Today's voting assignments cannot reconstruct them.
  const participants = evidence.completionParticipants ?? [];
  const evidenceAvailable = participants.length > 0;
  const canReview = readAvailable && evidenceAvailable && !readRecoveryFailed;
  const action = t(correction ? "correct" : "record");
  const hours = Number(draft.duration) / 60;
  const beforeTotal = participants.reduce(
    (sum, person) => sum + person.creditHours,
    0,
  );
  const afterTotal = hours * draft.attended.length;
  const completionDate = () =>
    evidence.interviewCompletedAt &&
    draft.date === programDateTimeInput(evidence.interviewCompletedAt, timeZone)
      ? evidence.interviewCompletedAt
      : parseProgramDateTime(draft.date, timeZone);
  const validateDate = () => {
    if (!draft.date.trim()) return validationText("selectDate");
    try {
      const parsed = completionDate();
      if (!Number.isFinite(parsed.getTime()) || parsed > new Date()) {
        return validationText("enterPastDate");
      }
      return null;
    } catch (caught) {
      if (
        caught instanceof Error &&
        /daylight saving/i.test(caught.message)
      ) {
        return localizeAccountErrorOrFallback(
          caught.message,
          locale,
          validationText("enterPastDate"),
        );
      }
      return validationText("enterPastDate");
    }
  };
  const dateError = validateDate();
  const durationTrimmed = draft.duration.trim();
  const durationNum = Number(durationTrimmed);
  const durationError = !durationTrimmed
    ? validationText("requiredField")
    : !Number.isInteger(durationNum) || durationNum < 1 || durationNum > 480
      ? validationText("enterDurationRange", { min: 1, max: 480 })
      : null;
  const attendedError =
    draft.attended.length === 0 ||
    new Set(draft.attended).size !== draft.attended.length ||
    draft.attended.some(
      (id) => !participants.some((person) => person.tutorId === id),
    )
      ? validationText("selectOption")
      : null;
  const trimmedReason = draft.reason.trim();
  const reasonError = !trimmedReason
    ? validationText("enterReason")
    : trimmedReason.length > 1000
      ? validationText("maxCharacters", { max: 1000 })
      : null;
  const showDateError = validationAttempted && !!dateError;
  const showDurationError = validationAttempted && !!durationError;
  const showAttendedError = validationAttempted && !!attendedError;
  const showReasonError = validationAttempted && !!reasonError;
  const number = (value: number) =>
    format.number(value, { maximumFractionDigits: 4 });
  const update = (values: Partial<CompletionDraft>) =>
    setDraft((previous) => ({ ...previous, ...values }));
  const retryReads = async () => {
    if (reading.current || writing.current || busy) return;
    reading.current = true;
    setRefreshing(true);
    try {
      await refresh();
      setReadRecoveryFailed(false);
    } catch (caught) {
      const code = (caught as { data?: { code?: string } }).data?.code;
      if (code === "FORBIDDEN" || code === "UNAUTHORIZED") onAccessDenied?.();
      else setReadRecoveryFailed(true);
    } finally {
      reading.current = false;
      setRefreshing(false);
    }
  };
  const sync = async () => {
    if (reading.current) return;
    reading.current = true;
    setRefreshing(true);
    try {
      await refresh();
      setRefreshFailed(false);
    } catch {
      setRefreshFailed(true);
    } finally {
      reading.current = false;
      setRefreshing(false);
    }
  };
  const submit = async () => {
    if (writing.current || busy || !canReview || step !== "review") return;
    writing.current = true;
    setSubmitting(true);
    setError("");
    try {
      await mutation.mutateAsync({
        applicationId: application.id,
        durationMin: Number(draft.duration),
        completedAt: completionDate(),
        attendedTutorIds: draft.attended,
        reason: draft.reason.trim(),
        expectedUpdatedAt: draft.version,
      });
    } catch (caught) {
      const code = (caught as { data?: { code?: string } }).data?.code;
      if (code === "FORBIDDEN" || code === "UNAUTHORIZED") {
        onAccessDenied?.();
        writing.current = false;
        setSubmitting(false);
        return;
      }
      const queued = (caught as { data?: { approvalId?: string } }).data
        ?.approvalId;
      if (queued) {
        setStep("queued");
        await sync();
      } else setError(localizeError(caught, t("saveFailed")));
      writing.current = false;
      setSubmitting(false);
      return;
    }
    setStep("applied");
    await sync();
    writing.current = false;
    setSubmitting(false);
  };
  const close = () => {
    if (!writing.current && !busy)
      onClose(
        step === "applied" || step === "queued"
          ? refreshFailed
            ? { ...draft, evidence, outcome: step, refreshFailed: true }
            : undefined
          : { ...draft, evidence },
      );
  };
  const reloadEvidence = async () => {
    if (reading.current || writing.current || busy) return;
    reading.current = true;
    setRefreshing(true);
    try {
      const current = await reload();
      if (
        current.id !== application.id ||
        !current.completionParticipants?.length
      ) {
        setError(correctionT("missingEvidence"));
        return;
      }
      setEvidence(current);
      setDraft({
        date: current.interviewCompletedAt
          ? programDateTimeInput(current.interviewCompletedAt, timeZone)
          : "",
        duration: String(current.interviewDurationMin ?? 30),
        attended: current.completionParticipants
          .filter((p) => p.attended)
          .map((p) => p.tutorId),
        reason: "",
        version: current.updatedAt,
      });
      setError("");
      resetValidation();
      setReadRecoveryFailed(false);
      setStep("edit");
    } catch (caught) {
      const code = (caught as { data?: { code?: string } }).data?.code;
      if (code === "FORBIDDEN" || code === "UNAUTHORIZED") onAccessDenied?.();
      else setError(localizeError(caught, t("saveFailed")));
    } finally {
      reading.current = false;
      setRefreshing(false);
    }
  };
  return (
    <Modal
      wide
      title={`${action} · ${application.name}`}
      busy={busy}
      onClose={close}
      footer={
        <>
          <Button onClick={close}>
            {all(
              step === "applied" || step === "queued"
                ? "common.close"
                : "common.cancel",
            )}
          </Button>
          {step === "edit" && (
            <Button
              variant="primary"
              type="submit"
              form="interview-completion-editor"
              disabled={busy || !canReview}
            >
              {t("review")}
            </Button>
          )}
          {step === "review" && (
            <>
              <Button
                disabled={busy}
                onClick={() => {
                  if (!writing.current && !busy) {
                    setError("");
                    setStep("edit");
                  }
                }}
              >
                {t("back")}
              </Button>
              <Button
                variant="primary"
                disabled={busy || !canReview}
                onClick={() => void submit()}
              >
                {t(correction ? "confirmCorrection" : "confirmAward")}
              </Button>
            </>
          )}
          {refreshFailed && (
            <Button onClick={() => void sync()}>{t("refreshOnly")}</Button>
          )}
        </>
      }
    >
      <InterviewWorkflowStatus
        navigationBlocked={busy}
        application={
          step === "applied"
            ? {
                ...application,
                interviewCompletedAt: completionDate(),
                interviewDurationMin: Number(draft.duration),
                pendingCompletion: false,
              }
            : step === "queued"
              ? { ...application, pendingCompletion: true }
              : application
        }
      />
      {(step === "edit" || step === "review") &&
        (!readAvailable || readRecoveryFailed) && (
          <InlineNotice
            tone="warning"
            announcement="status"
            action={
              <Button disabled={busy} onClick={() => void retryReads()}>
                {t("refreshOnly")}
              </Button>
            }
          >
            {correctionT("readUnavailable")}
          </InlineNotice>
        )}
      {!evidenceAvailable && (step === "edit" || step === "review") && (
        <InlineNotice
          tone="warning"
          announcement="status"
          action={
            !error ? (
              <Button disabled={busy} onClick={() => void reloadEvidence()}>
                {t("reloadEvidence")}
              </Button>
            ) : undefined
          }
        >
          {correctionT("missingEvidence")}
        </InlineNotice>
      )}
      {evidenceAvailable &&
        !error &&
        (step === "edit" || step === "review") &&
        application.updatedAt instanceof Date &&
        draft.version instanceof Date &&
        application.updatedAt.getTime() > draft.version.getTime() && (
          <InlineNotice
            tone="warning"
            announcement="status"
            action={
              <Button disabled={busy} onClick={() => void reloadEvidence()}>
                {t("reloadEvidence")}
              </Button>
            }
          >
            {all("interviewApproval.changed")}
          </InlineNotice>
        )}
      {step === "edit" && (
        <form
          ref={editor}
          id="interview-completion-editor"
          noValidate
          onSubmit={(event) => {
            event.preventDefault();
            if (busy || !canReview) return;
            setError("");
            if (
              validateDate() ||
              durationError ||
              attendedError ||
              reasonError
            ) {
              markValidationAttempted();
              return;
            }
            resetValidation();
            setStep("review");
          }}
        >
          <FormSection title={t("evidence")} busy={busy}>
            <div className="grid gap-4 sm:grid-cols-2">
              <div>
                <label className="block">
                  <span className="label">
                    {all("workflows.interviewComplete")}
                  </span>
                  <input
                    data-dialog-autofocus
                    required
                    type="datetime-local"
                    className="input w-full"
                    aria-invalid={showDateError ? true : undefined}
                    aria-describedby={
                      showDateError ? `${fieldId}-date-err` : undefined
                    }
                    value={draft.date}
                    onChange={(event) => update({ date: event.target.value })}
                  />
                </label>
                <FieldError id={`${fieldId}-date-err`}>
                  {showDateError ? dateError : null}
                </FieldError>
              </div>
              <div>
                <label className="block">
                  <span className="label">{all("workflows.duration")}</span>
                  <input
                    required
                    type="number"
                    inputMode="numeric"
                    min={1}
                    max={480}
                    step={1}
                    className="input w-full"
                    aria-invalid={showDurationError ? true : undefined}
                    aria-describedby={
                      showDurationError ? `${fieldId}-duration-err` : undefined
                    }
                    value={draft.duration}
                    onChange={(event) =>
                      update({ duration: event.target.value })
                    }
                  />
                </label>
                <FieldError id={`${fieldId}-duration-err`}>
                  {showDurationError ? durationError : null}
                </FieldError>
              </div>
            </div>
            {correction && (
              <InlineNotice>
                <p>{correctionT("historyHelp")}</p>
                <p className="mt-1">
                  {correctionT("decisionPanel", {
                    names:
                      evidence.interviewers
                        .map((person) => person.tutor.englishName)
                        .join(", ") || all("workflows.unassignedPanel"),
                  })}
                </p>
              </InlineNotice>
            )}
            <fieldset
              data-invalid={showAttendedError ? "true" : undefined}
              aria-describedby={
                showAttendedError ? `${fieldId}-attended-err` : undefined
              }
              className={showAttendedError ? "field-group-invalid" : undefined}
            >
              <legend className="label">
                {correction
                  ? correctionT("participants")
                  : all("workflows.attended")}
              </legend>
              <div className="flex flex-wrap gap-x-4 gap-y-2">
                {participants.map((panelist) => (
                  <div
                    key={panelist.tutorId}
                    className="flex flex-wrap items-center gap-2"
                  >
                    <label className="flex min-h-11 items-center gap-2 lg:min-h-8">
                      <input
                        type="checkbox"
                        aria-describedby={
                          showAttendedError
                            ? `${fieldId}-attended-err`
                            : undefined
                        }
                        checked={draft.attended.includes(panelist.tutorId)}
                        onChange={(event) =>
                          update({
                            attended: event.target.checked
                              ? [...draft.attended, panelist.tutorId]
                              : draft.attended.filter(
                                  (id) => id !== panelist.tutorId,
                                ),
                          })
                        }
                      />
                      {panelist.tutor.englishName}
                    </label>
                    {correction && !panelist.currentPanel && (
                      <span className="badge-slate">
                        {correctionT("formerPanelist")}
                      </span>
                    )}
                    {panelist.tutor.status && (
                      <span className="badge-slate">
                        {all(`admin.tutorStatus.${panelist.tutor.status}`)}
                      </span>
                    )}
                  </div>
                ))}
              </div>
              <FieldError id={`${fieldId}-attended-err`}>
                {showAttendedError ? attendedError : null}
              </FieldError>
            </fieldset>
            <div>
              <label className="block">
                <span className="label">{t("reason")}</span>
                <textarea
                  required
                  maxLength={1000}
                  className="textarea w-full"
                  aria-invalid={showReasonError ? true : undefined}
                  aria-describedby={
                    showReasonError ? `${fieldId}-reason-err` : undefined
                  }
                  value={draft.reason}
                  onChange={(event) => update({ reason: event.target.value })}
                />
              </label>
              <FieldError id={`${fieldId}-reason-err`}>
                {showReasonError ? reasonError : null}
              </FieldError>
            </div>
          </FormSection>
        </form>
      )}
      {step === "review" && (
        <div className="space-y-3">
          <h3 ref={reviewHeading} tabIndex={-1} className="font-semibold">
            {t("review")}
          </h3>
          <p>
            {t("reviewDate", {
              date: format.dateTime(completionDate(), {
                dateStyle: "medium",
                timeStyle: "short",
              }),
              minutes: Number(draft.duration),
            })}
          </p>
          <p className="break-words whitespace-pre-wrap">{draft.reason}</p>
          {correction && (
            <InlineNotice tone="warning">
              <p>{t("replacement")}</p>
              <p className="mt-1">{correctionT("historyHelp")}</p>
            </InlineNotice>
          )}
          <ul className="space-y-2">
            {participants
              .filter(
                (p) =>
                  draft.attended.includes(p.tutorId) ||
                  (correction && (p.attended || p.creditHours !== 0)),
              )
              .map((panelist) => {
                const before = panelist.creditHours;
                const after = draft.attended.includes(panelist.tutorId)
                  ? hours
                  : 0;
                return (
                  <li
                    className="flex flex-wrap justify-between gap-2 border-b border-slate-100 py-2"
                    key={panelist.tutorId}
                  >
                    <span className="flex flex-wrap items-center gap-2">
                      <span>{panelist.tutor.englishName}</span>
                      {correction && !panelist.currentPanel && (
                        <span className="badge-slate">
                          {correctionT("formerPanelist")}
                        </span>
                      )}
                      {panelist.tutor.status && (
                        <span className="badge-slate">
                          {all(`admin.tutorStatus.${panelist.tutor.status}`)}
                        </span>
                      )}
                    </span>
                    <span>
                      {correction
                        ? t("change", {
                            before: number(before),
                            after: number(after),
                            delta: number(after - before),
                          })
                        : t("credit", { hours: number(after) })}
                    </span>
                  </li>
                );
              })}
          </ul>
          <p className="font-semibold">
            {correction
              ? correctionT("totalChange", {
                  before: number(beforeTotal),
                  after: number(afterTotal),
                  delta: number(afterTotal - beforeTotal),
                })
              : t("total", { hours: number(afterTotal) })}
          </p>
          <p className="muted text-sm">
            {t(correction ? "correctionApproval" : "initialApproval")}
          </p>
        </div>
      )}
      {step === "applied" && (
        <InlineNotice tone="success" announcement="status">
          {t("awarded")}
        </InlineNotice>
      )}
      {step === "queued" && (
        <InlineNotice tone="warning" announcement="status">
          {all("approvals.queuedBody")}
        </InlineNotice>
      )}
      {refreshFailed && (
        <InlineNotice tone="warning" announcement="status">
          {t(step === "queued" ? "queuedRefreshFailed" : "refreshFailed")}
        </InlineNotice>
      )}
      {error && (
        <InlineNotice
          tone="error"
          announcement="alert"
          action={
            <Button disabled={busy} onClick={() => void reloadEvidence()}>
              {t("reloadEvidence")}
            </Button>
          }
        >
          {error}
        </InlineNotice>
      )}
    </Modal>
  );
}
