"use client";

import { useEffect, useId, useRef, useState } from "react";
import { useFormatter, useLocale, useTranslations } from "next-intl";

import { api } from "~/trpc/react";
import { localizeAccountErrorOrFallback } from "~/lib/account-error-message";
import { CURRENT_POLICY_ACCEPTANCE_REQUIRED_ERROR } from "~/lib/policy-evidence";
import {
  isOddSessionTime,
  PARTICIPANT_TUTEE_POLICY_REQUIRED_ERROR,
  SESSION_REFRESH_BOUNDARY_ERROR,
} from "~/lib/session-planning";
import { minToHm } from "~/lib/time";
import { isRegularTutoringPaused } from "~/lib/tutoring-policy";
import { ProfileDialog } from "../profile-dialog";
import { SessionPlanTimeFields } from "../session-plan-time";
import { Button } from "../ui/button";
import { FieldError, useFormValidation } from "../ui/form-validation";
import { ChangeReview, FormActions, InlineNotice } from "../ui/patterns";
import { StatusToast } from "../ui/top-toast";
import {
  cohortLabel,
  type Agenda,
  type Editor,
  type EditorValue,
} from "./types";

export function SessionPlanningEditor({
  editor,
  schoolCalendarDays,
  tutoringPauses,
  timeZone,
  termEndDate,
  blocked,
  working,
  error,
  readFailed,
  retrying,
  onClearError,
  onRetry,
  onReload,
  onClose,
  onCommit,
}: {
  editor: Editor;
  schoolCalendarDays: Agenda["schoolCalendarDays"];
  tutoringPauses: NonNullable<Agenda["tutoringPauses"]>;
  timeZone: string;
  termEndDate?: string | null;
  blocked: boolean;
  working: boolean;
  error: string | null;
  readFailed: boolean;
  retrying: boolean;
  onClearError: () => void;
  onRetry: () => void;
  onReload: () => void;
  onClose: () => void;
  onCommit: (value: EditorValue) => Promise<boolean>;
}) {
  const t = useTranslations("sessionPlanning");
  const locale = useLocale();
  const format = useFormatter();
  const utils = api.useUtils();
  const scopeHelpId = useId();
  const [value, setValue] = useState<EditorValue>(() => ({
    date:
      editor.suggestion?.date ??
      editor.request?.currentOffer?.date ??
      editor.cohort.date,
    startMin:
      editor.suggestion?.startMin ??
      editor.request?.currentOffer?.startMin ??
      editor.cohort.startMin,
    scope: editor.request
      ? editor.request.scope === "ONE"
        ? "ONE"
        : "ALL"
      : editor.mode === "suggest" ||
          editor.suggestion ||
          editor.cohort.tutees.length === 1
        ? "ONE"
        : "ALL",
    tuteeId:
      editor.suggestion?.tuteeId ??
      (editor.request?.scope === "ONE"
        ? editor.request.participantIds[0]
        : editor.cohort.tutees[0]?.id),
    roomId:
      editor.suggestion?.roomId ??
      editor.request?.currentOffer?.roomId ??
      editor.cohort.roomId,
    online:
      editor.suggestion?.online ??
      editor.request?.currentOffer?.online ??
      editor.cohort.online,
    clientKey: crypto.randomUUID(),
  }));
  const [review, setReview] = useState(false);
  const [previewing, setPreviewing] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [previewConflict, setPreviewConflict] = useState(false);
  const [roomName, setRoomName] = useState<string | null>(null);
  const [roomUnavailable, setRoomUnavailable] = useState(false);
  const [oddTimeConfirmed, setOddTimeConfirmed] = useState(false);
  const previewGuard = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  async function reviewProposal() {
    if (blocked || !valid || previewGuard.current) return;
    onClearError();
    // Cancellation reviews the captured commitment; it allocates no new room or time.
    if (editor.mode === "cancel") {
      setReview(true);
      return;
    }
    previewGuard.current = true;
    setPreviewing(true);
    setPreviewError(null);
    setPreviewConflict(false);
    try {
      const allocation = await utils.sessionPlanning.previewLocation.fetch(
        editor.sourcePairingId
          ? {
              ...value,
              mode: "propose",
              pairingId: editor.sourcePairingId,
              expectedTuteeIds: editor.cohort.tutees.map((person) => person.id),
              kind: "EXTRA",
            }
          : {
              ...value,
              mode: editor.mode,
              cohortId: editor.cohort.id,
              expectedVersion: editor.cohort.version,
              kind:
                editor.kind ??
                (editor.request?.kind === "EXTRA" ? "EXTRA" : "RESCHEDULE"),
              requestId: editor.request?.id,
              requestVersion: editor.request?.version,
              offerId: editor.request?.currentOffer?.id,
              ...(editor.pausedOnly ? { pausedOnly: true } : {}),
            },
        { staleTime: 0 },
      );
      if (!mounted.current) return;
      setValue({
        ...value,
        roomId: allocation.roomId,
        clientKey:
          allocation.roomId === value.roomId
            ? value.clientKey
            : crypto.randomUUID(),
      });
      setRoomName(allocation.roomName);
      setRoomUnavailable(
        Boolean(
          allocation.roomUnavailable ??
            (!value.online && allocation.roomId === null),
        ),
      );
      setOddTimeConfirmed(false);
      setReview(true);
    } catch (failure) {
      if (mounted.current) {
        const isConflict =
          typeof failure === "object" &&
          failure !== null &&
          "data" in failure &&
          typeof (failure as { data?: { code?: unknown } }).data === "object" &&
          (failure as { data?: { code?: unknown } }).data?.code === "CONFLICT";
        const message =
          failure instanceof Error &&
          failure.message === SESSION_REFRESH_BOUNDARY_ERROR
            ? t("refreshBoundary")
            : failure instanceof Error &&
                (failure.message === CURRENT_POLICY_ACCEPTANCE_REQUIRED_ERROR ||
                  failure.message === PARTICIPANT_TUTEE_POLICY_REQUIRED_ERROR ||
                  failure.message ===
                    "Choose a date within this program period.")
              ? localizeAccountErrorOrFallback(
                  failure.message,
                  locale,
                  t("allocationFailed"),
                )
              : t("allocationFailed");
        setPreviewError(message);
        setPreviewConflict(isConflict);
      }
    } finally {
      previewGuard.current = false;
      if (mounted.current) setPreviewing(false);
    }
  }
  const title = t(
    editor.mode === "cancel"
      ? "cancelExtra"
      : editor.mode === "suggest"
        ? "suggest"
        : editor.mode === "alternative"
          ? "alternative"
          : editor.pausedOnly
            ? "arrangeException"
            : editor.kind === "EXTRA"
              ? "addExtra"
              : "reschedule",
  );
  const isExtraFlow =
    editor.kind === "EXTRA" || editor.request?.kind === "EXTRA";
  const dateAfterTermEnd =
    editor.mode !== "cancel" &&
    !!termEndDate &&
    !!value.date &&
    value.date > termEndDate;
  const valid =
    !!value.date &&
    !dateAfterTermEnd &&
    (value.scope === "ALL" || !!value.tuteeId);
  const validationText = useTranslations("formValidation");
  const {
    formRef: proposalFormRef,
    attempted: proposalAttempted,
    markAttempted: markProposalAttempted,
    resetValidation: resetProposalValidation,
  } = useFormValidation<HTMLFormElement>();
  const learnerInvalid =
    (editor.mode === "propose" ||
      editor.mode === "cancel" ||
      editor.mode === "suggest") &&
    editor.cohort.tutees.length > 1 &&
    value.scope === "ONE" &&
    !value.tuteeId;
  const dateInvalid =
    editor.mode !== "cancel" && (!value.date || dateAfterTermEnd);
  const oddTime = editor.mode !== "cancel" && isOddSessionTime(value.startMin);
  const oddStart = minToHm(value.startMin);
  const oddEnd = minToHm((value.startMin + 45) % 1440);
  const closedDate = schoolCalendarDays.some(
    (day) => day.active && day.date === value.date && !day.isSchoolDay,
  );
  const pausedDate = isRegularTutoringPaused(value.date, tutoringPauses);
  return (
    <ProfileDialog
      title={title}
      onClose={onClose}
      pending={working || previewing}
    >
      {error && (
        <InlineNotice
          tone="error"
          announcement="alert"
          action={
            <Button disabled={working} onClick={onReload}>
              {t("reload")}
            </Button>
          }
        >
          {error}
        </InlineNotice>
      )}
      {readFailed && (
        <InlineNotice
          tone="error"
          announcement="alert"
          action={
            <Button
              size="compact"
              disabled={working || retrying}
              onClick={onRetry}
            >
              {t("retry")}
            </Button>
          }
        >
          {t("refreshFailed")}
        </InlineNotice>
      )}
      {previewError &&
        (previewConflict ? (
          <InlineNotice
            tone="error"
            announcement="alert"
            action={
              <Button disabled={working} onClick={onReload}>
                {t("reload")}
              </Button>
            }
          >
            {previewError}
          </InlineNotice>
        ) : (
          <StatusToast
            tone="error"
            announcement="alert"
            onDismiss={() => setPreviewError(null)}
          >
            {previewError}
          </StatusToast>
        ))}
      <p className="text-sm">
        <span className="font-medium">
          {cohortLabel(editor.cohort, t("scheduleUnavailable"))}
        </span>
        {" · "}
        <span className="muted">{timeZone}</span>
      </p>
      {editor.mode !== "cancel" && closedDate && (
        <InlineNotice tone="warning">{t("schoolClosedProposal")}</InlineNotice>
      )}
      {editor.mode !== "cancel" && pausedDate && (
        <InlineNotice tone="warning">{t("tutoringPauseProposal")}</InlineNotice>
      )}
      {oddTime && (
        <InlineNotice tone="warning">
          {t("oddTimeWarning", { start: oddStart, end: oddEnd })}
        </InlineNotice>
      )}
      {review ? (
        <ChangeReview
          title={t("review")}
          evidence={
            <div className="space-y-2">
              {editor.mode !== "cancel" &&
                editor.kind !== "EXTRA" &&
                editor.request?.kind !== "EXTRA" && (
                  <p>
                    {t("before")}: {editor.cohort.date} ·{" "}
                    {String(Math.floor(editor.cohort.startMin / 60)).padStart(
                      2,
                      "0",
                    )}
                    :{String(editor.cohort.startMin % 60).padStart(2, "0")}
                  </p>
                )}
              {editor.mode === "cancel" ? (
                <p>
                  {t("sessionToCancel")}:{" "}
                  {format.dateTime(editor.cohort.startsAt, {
                    dateStyle: "full",
                    timeStyle: "short",
                  })}{" "}
                  –{" "}
                  {format.dateTime(editor.cohort.endsAt, {
                    timeStyle: "short",
                  })}
                </p>
              ) : (
                <p>
                  {t("proposed")}: {value.date} ·{" "}
                  {String(Math.floor(value.startMin / 60)).padStart(2, "0")}:
                  {String(value.startMin % 60).padStart(2, "0")} ·{" "}
                  {t("durationMinutes", { minutes: 45 })}
                </p>
              )}
              <p>
                {t("location")}:{" "}
                {value.online
                  ? t("online")
                  : editor.mode === "cancel"
                    ? (editor.cohort.roomName ?? t("noRoom"))
                    : (roomName ?? t("noRoom"))}
              </p>
              {editor.mode !== "cancel" && !value.online && roomUnavailable && (
                <InlineNotice tone="warning">
                  {t("roomUnavailablePrompt")}
                </InlineNotice>
              )}
              {editor.mode !== "cancel" && !value.online && !roomUnavailable && (
                <p className="muted text-sm">{t("roomReviewHelp")}</p>
              )}
              <p>
                {t(value.scope === "ALL" ? "all" : "one")}:{" "}
                {(editor.request
                  ? editor.cohort.tutees.filter((item) =>
                      editor.request!.participantIds.includes(item.id),
                    )
                  : value.scope === "ALL"
                    ? editor.cohort.tutees
                    : editor.cohort.tutees.filter(
                        (item) => item.id === value.tuteeId,
                      )
                )
                  .map((item) => item.name)
                  .join(", ")}
              </p>
              {oddTime && (
                <label className="flex min-h-11 items-center gap-2 pt-1 text-sm font-medium text-amber-950 lg:min-h-8">
                  <input
                    type="checkbox"
                    checked={oddTimeConfirmed}
                    disabled={working}
                    onChange={(event) =>
                      setOddTimeConfirmed(event.target.checked)
                    }
                  />
                  <span>
                    {t("oddTimeConfirm", { start: oddStart, end: oddEnd })}
                  </span>
                </label>
              )}
            </div>
          }
          consequences={
            <div className="space-y-2">
              <p>
                {t(
                  editor.mode === "cancel"
                    ? "cancellationReviewHelp"
                    : "reviewHelp",
                )}
              </p>
              <p>
                {t(
                  editor.mode === "cancel"
                    ? pausedDate
                      ? "cancellationExplicitHelp"
                      : "cancellationAgreementHelp"
                    : editor.mode === "suggest"
                      ? "suggestionHelp"
                      : pausedDate
                        ? "explicitExceptionHelp"
                        : "agreementHelp",
                )}
              </p>
            </div>
          }
          actions={
            <>
              <Button
                disabled={working}
                onClick={() => {
                  onClearError();
                  setReview(false);
                }}
              >
                {t("back")}
              </Button>
              <Button
                variant="primary"
                disabled={blocked || !valid || (oddTime && !oddTimeConfirmed)}
                onClick={() => void onCommit(value)}
              >
                {t(
                  editor.mode === "cancel"
                    ? "sendCancellation"
                    : editor.mode === "suggest"
                      ? "sendSuggestion"
                      : "sendProposal",
                )}
              </Button>
            </>
          }
        />
      ) : (
        <form
          ref={proposalFormRef}
          noValidate
          onSubmit={(event) => {
            event.preventDefault();
            if (!valid) {
              markProposalAttempted();
              return;
            }
            resetProposalValidation();
            void reviewProposal();
          }}
          className="space-y-4"
        >
          {(editor.mode === "propose" ||
            editor.mode === "cancel" ||
            (editor.mode === "suggest" && editor.cohort.tutees.length > 1)) && (
            <fieldset
              disabled={working || previewing || !!editor.suggestion}
              className="space-y-2"
              aria-describedby={scopeHelpId}
            >
              <legend className="label">{t("scope")}</legend>
              {editor.mode !== "suggest" && editor.cohort.tutees.length > 1 && (
                <label className="flex min-h-11 items-center gap-2">
                  <input
                    type="checkbox"
                    checked={value.scope === "ALL"}
                    onChange={(event) =>
                      setValue({
                        ...value,
                        scope: event.target.checked ? "ALL" : "ONE",
                        clientKey: crypto.randomUUID(),
                      })
                    }
                  />
                  {t("includeAll")}
                </label>
              )}
              {editor.cohort.tutees.length === 1 ? (
                <p className="text-sm">{editor.cohort.tutees[0]?.name}</p>
              ) : (
                value.scope === "ONE" && (
                  <div>
                    <label className="block space-y-1">
                      <span className="label">{t("learner")}</span>
                      <select
                        className="select"
                        value={value.tuteeId ?? ""}
                        required
                        aria-invalid={
                          proposalAttempted && learnerInvalid ? true : undefined
                        }
                        aria-describedby={
                          proposalAttempted && learnerInvalid
                            ? `${scopeHelpId}-learner-err`
                            : undefined
                        }
                        onChange={(event) =>
                          setValue({
                            ...value,
                            tuteeId: event.target.value,
                            clientKey: crypto.randomUUID(),
                          })
                        }
                      >
                        <option value="">{t("chooseLearner")}</option>
                        {editor.cohort.tutees.map((learner) => (
                          <option key={learner.id} value={learner.id}>
                            {learner.name}
                          </option>
                        ))}
                      </select>
                    </label>
                    <FieldError id={`${scopeHelpId}-learner-err`}>
                      {proposalAttempted && learnerInvalid
                        ? validationText("selectOption")
                        : null}
                    </FieldError>
                  </div>
                )
              )}
              <p id={scopeHelpId} className="muted text-sm">
                {t(value.scope === "ALL" ? "allScopeHelp" : "oneScopeHelp")}
              </p>
            </fieldset>
          )}
          {editor.mode === "cancel" ? (
            <div className="space-y-2 text-sm">
              <p>
                {t("sessionToCancel")}:{" "}
                {format.dateTime(editor.cohort.startsAt, {
                  dateStyle: "full",
                  timeStyle: "short",
                })}{" "}
                –{" "}
                {format.dateTime(editor.cohort.endsAt, { timeStyle: "short" })}
              </p>
              <p>
                {t("location")}:{" "}
                {editor.cohort.online
                  ? t("online")
                  : (editor.cohort.roomName ?? t("noRoom"))}
              </p>
              <p>{t("cancellationPendingHelp")}</p>
            </div>
          ) : (
            <>
              <SessionPlanTimeFields
                value={value}
                disabled={working || previewing}
                maxDate={termEndDate ?? undefined}
                dateInvalid={proposalAttempted && dateInvalid}
                dateErrorMessage={
                  dateAfterTermEnd && termEndDate
                    ? t("dateAfterPeriodEnd", { date: termEndDate })
                    : validationText("selectDate")
                }
                onChange={(time) =>
                  setValue({
                    ...value,
                    ...time,
                    clientKey: crypto.randomUUID(),
                  })
                }
              />
              {termEndDate && isExtraFlow && (
                <p className="muted text-sm">
                  {t("extraPeriodEndHelp", { date: termEndDate })}
                </p>
              )}
              <label className="block space-y-1">
                <span className="label">{t("location")}</span>
                <select
                  className="select"
                  disabled={working || previewing}
                  value={value.online ? "online" : "inPerson"}
                  onChange={(event) =>
                    setValue({
                      ...value,
                      online: event.target.value === "online",
                      roomId: null,
                      clientKey: crypto.randomUUID(),
                    })
                  }
                >
                  <option value="inPerson">{t("automaticRoom")}</option>
                  <option value="online">{t("online")}</option>
                </select>
              </label>
            </>
          )}
          <FormActions>
            <Button disabled={working || previewing} onClick={onClose}>
              {t("cancel")}
            </Button>
            <Button
              type="submit"
              variant="primary"
              disabled={blocked || previewing}
            >
              {t(previewing ? "checkingLocation" : "review")}
            </Button>
          </FormActions>
        </form>
      )}
    </ProfileDialog>
  );
}
