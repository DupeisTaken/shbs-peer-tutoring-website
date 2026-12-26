"use client";

import {
  useEffect,
  useId,
  useRef,
  type Dispatch,
  type ReactNode,
  type SetStateAction,
} from "react";
import { useFormatter, useTranslations } from "next-intl";

import { REDS_FOR_REMOVAL } from "~/lib/discipline";
import { minToHm } from "~/lib/time";
import {
  canSelfExcuseBeforeCutoff,
  isActiveTuteeExcuse,
  isEffectiveTuteeExcuse,
  type TuteeExcuseCutoffConfig,
} from "~/lib/tutee-excuse";
import {
  DisciplineCardIndicator,
  DisciplineSlots,
} from "../discipline-slots";
import { FieldRequirement } from "../field-requirement";
import { Button } from "../ui/button";
import { FieldError } from "../ui/form-validation";
import { Modal } from "../ui/modal";
import { InlineNotice, StatePanel } from "../ui/patterns";
import { StatusToast } from "../ui/top-toast";
import {
  cohortLabel,
  type ExcuseEditorState,
  type ExcuseReviewState,
  type ExcuseSummaryData,
} from "./types";

type ExcuseSummaryResult = {
  data: ExcuseSummaryData | undefined;
  error: unknown;
  isFetching: boolean;
  refetch: () => Promise<unknown>;
};

export function ExcuseEditorModal({
  excuseEditor,
  setExcuseEditor,
  excuseSummary,
  excuseCutoff,
  timeZone,
  now,
  working,
  blocked,
  error,
  errorIsConflict,
  errorSeq,
  onClearError,
  agendaRefreshNotice,
  timeText,
  onReload,
  onClose,
  onNegotiateReschedule,
  onSubmit,
}: {
  excuseEditor: ExcuseEditorState;
  setExcuseEditor: Dispatch<SetStateAction<ExcuseEditorState | null>>;
  excuseSummary: ExcuseSummaryResult;
  excuseCutoff: TuteeExcuseCutoffConfig;
  timeZone: string;
  now: Date;
  working: boolean;
  blocked: boolean;
  error: string | null;
  errorIsConflict: boolean;
  errorSeq: number;
  onClearError: () => void;
  agendaRefreshNotice: ReactNode;
  timeText: (startsAt: Date, endsAt: Date) => string;
  onReload: () => void;
  onClose: () => void;
  onNegotiateReschedule: () => void;
  onSubmit: (trimmedReason: string) => void;
}) {
  const t = useTranslations("sessionPlanning");
  const format = useFormatter();
  const excuseReasonId = useId();
  const excuseReasonErrorId = useId();
  const excuseSummaryFocusRef = useRef<HTMLDivElement>(null);
  const excuseStep = excuseEditor.step;

  // Keep invalid-form focus and step-transition focus anchored to the same reason ID.
  useEffect(() => {
    if (excuseStep === "form") {
      document.getElementById(excuseReasonId)?.focus();
    } else {
      excuseSummaryFocusRef.current?.focus();
    }
  }, [excuseStep, excuseReasonId]);

  const excuseEditingExisting = isActiveTuteeExcuse(
    excuseEditor.cohort.myExcuse?.status,
  );
  const excuseOnTime = excuseEditingExisting
    ? isEffectiveTuteeExcuse(excuseEditor.cohort.myExcuse?.status)
    : canSelfExcuseBeforeCutoff(excuseEditor.cohort.startsAt, now, {
        ...excuseCutoff,
        timeZone: excuseEditor.cohort.timeZone ?? timeZone,
        sessionDate: excuseEditor.cohort.date,
      });
  const excuseCutoffTime = minToHm(excuseCutoff.cutoffMinutes);
  const excuseCutoffHelpText = (() => {
    if (excuseCutoff.cutoffDays <= 0) {
      return excuseOnTime
        ? t("excuseOnTimeBeforeStartHelp")
        : t("excuseLateAfterStartHelp");
    }
    if (excuseCutoff.cutoffDays === 1) {
      if (excuseCutoff.cutoffTimeEnabled) {
        return excuseOnTime
          ? t("excuseOnTimeDayBeforeAtTimeHelp", { time: excuseCutoffTime })
          : t("excuseLateDayBeforeAtTimeHelp", { time: excuseCutoffTime });
      }
      return excuseOnTime
        ? t("excuseOnTimeBeforeDayHelp")
        : t("excuseLateBeforeDayHelp");
    }
    if (excuseCutoff.cutoffTimeEnabled) {
      return excuseOnTime
        ? t("excuseOnTimeDaysBeforeAtTimeHelp", {
            days: excuseCutoff.cutoffDays,
            time: excuseCutoffTime,
          })
        : t("excuseLateDaysBeforeAtTimeHelp", {
            days: excuseCutoff.cutoffDays,
            time: excuseCutoffTime,
          });
    }
    return excuseOnTime
      ? t("excuseOnTimeDaysBeforeHelp", { days: excuseCutoff.cutoffDays })
      : t("excuseLateDaysBeforeHelp", { days: excuseCutoff.cutoffDays });
  })();

  const excuseSummaryData = excuseSummary.data;
  const excuseWillAwardRedCard = Boolean(
    !excuseEditingExisting && excuseSummaryData?.willAwardRedCard,
  );
  const excuseWillTriggerRemoval = Boolean(
    !excuseEditingExisting && excuseSummaryData?.willTriggerRemoval,
  );
  const excuseSessionStarted = excuseEditor.cohort.startsAt <= now;
  const excuseCanNegotiateReschedule = Boolean(
    !excuseSessionStarted &&
      !excuseEditor.cohort.unavailable &&
      (excuseEditor.cohort.status === "SCHEDULED" ||
        excuseEditor.cohort.canArrangeException),
  );
  const excuseThreshold = excuseSummaryData?.excusedAbsencesPerRedCard ?? 0;
  const excuseRemainingBefore =
    excuseSummaryData?.disciplineEnabled && excuseThreshold > 0
      ? (excuseSummaryData.excusesUntilNextRedCard ?? excuseThreshold)
      : null;
  const excuseRemainingAfter =
    excuseRemainingBefore !== null
      ? Math.max(0, excuseRemainingBefore - 1)
      : null;

  function submitExcuseForm() {
    if (blocked) return;
    const trimmed = excuseEditor.reason.trim();
    if (!trimmed) {
      onClearError();
      setExcuseEditor((prev) => (prev ? { ...prev, attempted: true } : null));
      document.getElementById(excuseReasonId)?.focus();
      return;
    }
    onSubmit(trimmed);
  }

  return (
    <Modal
      title={excuseEditingExisting ? t("editExcuse") : t("excuseAbsence")}
      wide
      tone={excuseWillAwardRedCard ? "warning" : "default"}
      busy={working}
      onClose={onClose}
      footer={
        excuseEditor.step === "summary" ? (
          <>
            <Button disabled={working} onClick={onClose}>
              {t("cancel")}
            </Button>
            <Button
              variant={
                excuseWillTriggerRemoval
                  ? "danger"
                  : excuseCanNegotiateReschedule
                    ? "secondary"
                    : "primary"
              }
              disabled={
                blocked ||
                !excuseSummaryData ||
                excuseSummary.isFetching ||
                !!excuseSummary.error
              }
              onClick={() => {
                onClearError();
                setExcuseEditor((prev) =>
                  prev ? { ...prev, step: "form", attempted: false } : null,
                );
              }}
            >
              {t("continueToExcuse")}
            </Button>
            {excuseCanNegotiateReschedule && (
              <Button
                variant="primary"
                disabled={blocked}
                onClick={onNegotiateReschedule}
              >
                {t("negotiateReschedule")}
              </Button>
            )}
          </>
        ) : (
          <>
            {!excuseEditingExisting && (
              <Button
                disabled={working}
                onClick={() => {
                  onClearError();
                  setExcuseEditor((prev) =>
                    prev
                      ? { ...prev, step: "summary", attempted: false }
                      : null,
                  );
                }}
              >
                {t("excuseBack")}
              </Button>
            )}
            <Button disabled={working} onClick={onClose}>
              {t("cancel")}
            </Button>
            <Button
              variant={excuseWillTriggerRemoval ? "danger" : "primary"}
              disabled={blocked}
              onClick={submitExcuseForm}
            >
              {t("submitExcuse")}
            </Button>
          </>
        )
      }
    >
      <div
        ref={excuseSummaryFocusRef}
        tabIndex={-1}
        className="focus-visible:ring-accent-500 space-y-4 rounded-lg focus:outline-hidden focus-visible:ring-2 focus-visible:ring-offset-2 forced-colors:focus-visible:outline-2"
      >
        <div>
          <p className="font-medium text-slate-900">
            {cohortLabel(excuseEditor.cohort, t("scheduleUnavailable"))} ·{" "}
            {excuseEditor.cohort.tutorName}
          </p>
          <p className="muted text-sm">
            {timeText(excuseEditor.cohort.startsAt, excuseEditor.cohort.endsAt)}
          </p>
        </div>
        {error &&
          (errorIsConflict ? (
            <InlineNotice
              tone="error"
              announcement="alert"
              action={
                <Button size="compact" disabled={working} onClick={onReload}>
                  {t("reload")}
                </Button>
              }
            >
              {error}
            </InlineNotice>
          ) : (
            <StatusToast
              key={`excuse-error-${errorSeq}`}
              tone="error"
              announcement="alert"
              onDismiss={onClearError}
            >
              {error}
            </StatusToast>
          ))}
        {agendaRefreshNotice}

        {excuseEditor.step === "summary" ? (
          <>
            {!excuseSummaryData && !excuseSummary.error && (
              <StatePanel kind="loading" title={t("excuseSummaryLoading")} />
            )}
            {!!excuseSummary.error && (
              <InlineNotice
                tone="error"
                announcement="alert"
                action={
                  <Button
                    size="compact"
                    disabled={excuseSummary.isFetching}
                    onClick={() => void excuseSummary.refetch()}
                  >
                    {t("retry")}
                  </Button>
                }
              >
                {t("excuseSummaryLoadFailed")}
              </InlineNotice>
            )}
            {excuseSummaryData && (
              <div className="space-y-3">
                <div className="grid gap-3 sm:grid-cols-2">
                  <div className="rounded-lg border border-slate-200/80 bg-slate-50 p-3.5">
                    <p className="text-sm font-medium text-slate-700">
                      {t("excusePastCountLabel")}
                    </p>
                    <p className="mt-1 text-2xl font-semibold tabular-nums text-slate-900">
                      {excuseSummaryData.pastExcusedCount}
                    </p>
                    <p
                      className={`mt-1 text-xs ${
                        excuseWillAwardRedCard
                          ? "font-medium text-red-700"
                          : "text-slate-600"
                      }`}
                    >
                      {excuseRemainingBefore !== null
                        ? t("excuseUntilNextRed", {
                            count: excuseRemainingBefore,
                          })
                        : t("excusePastCountHelp")}
                    </p>
                  </div>

                  <div className="rounded-lg border border-slate-200/80 bg-slate-50 p-3.5">
                    <p className="text-sm font-medium text-slate-700">
                      {t("punishmentRecordLabel")}
                    </p>
                    <div className="mt-2 flex flex-wrap items-center gap-2">
                      <DisciplineSlots
                        validRed={excuseSummaryData.standing.validRed}
                        validYellow={excuseSummaryData.standing.validYellow}
                        size="sm"
                      />
                      <span className="text-sm font-medium tabular-nums text-slate-900">
                        {t("punishmentRecordCounts", {
                          red: excuseSummaryData.standing.validRed,
                          yellow: excuseSummaryData.standing.validYellow,
                        })}
                      </span>
                    </div>
                    {excuseSummaryData.disciplineEnabled && (
                      <p className="mt-1.5 text-xs text-slate-600 tabular-nums">
                        {t("punishmentEffectiveReds", {
                          effective: excuseSummaryData.standing.effectiveReds,
                          limit: REDS_FOR_REMOVAL,
                        })}
                      </p>
                    )}
                    {excuseSummaryData.standing.pendingRed +
                      excuseSummaryData.standing.pendingYellow >
                      0 && (
                      <p className="mt-0.5 text-xs text-amber-800 tabular-nums">
                        {t("punishmentPendingCounts", {
                          red: excuseSummaryData.standing.pendingRed,
                          yellow: excuseSummaryData.standing.pendingYellow,
                        })}
                      </p>
                    )}
                  </div>
                </div>

                {excuseSummaryData.recentCards.length > 0 ? (
                  <div className="space-y-1.5">
                    <p className="text-xs font-medium text-slate-700">
                      {t("punishmentHistoryHeading")}
                    </p>
                    <ul className="max-h-40 divide-y divide-slate-200/70 overflow-y-auto rounded-lg border border-slate-200/80 bg-white">
                      {excuseSummaryData.recentCards.map((card) => (
                        <li
                          key={card.id}
                          className="space-y-0.5 px-3 py-2 text-xs"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span className="font-medium text-slate-900">
                              <DisciplineCardIndicator color={card.color} /> ·{" "}
                              {card.reviewStatus === "PENDING"
                                ? t("excuseCardStatusPending")
                                : t("excuseCardStatusValid")}
                            </span>
                            <time
                              className="text-slate-600 tabular-nums"
                              dateTime={card.createdAt.toISOString()}
                            >
                              {format.dateTime(card.createdAt, {
                                dateStyle: "medium",
                                timeZone,
                              })}
                            </time>
                          </div>
                          {card.reason && (
                            <p className="break-words text-slate-700">
                              {card.reason}
                            </p>
                          )}
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : (
                  <p className="text-sm text-slate-600">
                    {t("punishmentRecordEmpty")}
                  </p>
                )}

                {excuseWillTriggerRemoval ? (
                  <InlineNotice tone="error" announcement="alert">
                    {excuseOnTime
                      ? t("excuseWillRemoveNow", {
                          threshold: excuseThreshold,
                        })
                      : t("excuseWillRemoveIfApproved", {
                          threshold: excuseThreshold,
                        })}
                  </InlineNotice>
                ) : excuseWillAwardRedCard ? (
                  <InlineNotice tone="warning" announcement="alert">
                    {excuseOnTime
                      ? t("excuseWillAwardRedNow", {
                          threshold: excuseThreshold,
                        })
                      : excuseCanNegotiateReschedule
                        ? t("excuseWillAwardRedIfApprovedReschedule", {
                            threshold: excuseThreshold,
                          })
                        : t("excuseWillAwardRedIfApproved", {
                            threshold: excuseThreshold,
                          })}
                  </InlineNotice>
                ) : excuseRemainingAfter !== null &&
                  excuseRemainingAfter > 0 ? (
                  <InlineNotice tone="info">
                    {excuseOnTime
                      ? t("excuseAfterMoreWillAwardRed", {
                          count: excuseRemainingAfter,
                        })
                      : excuseCanNegotiateReschedule
                        ? t("excuseAfterMoreWillAwardRedIfApproved", {
                            count: excuseRemainingAfter,
                          })
                        : t("excuseAfterMoreWillAwardRedAfterStart", {
                            count: excuseRemainingAfter,
                          })}
                  </InlineNotice>
                ) : excuseCanNegotiateReschedule ? (
                  <InlineNotice tone="info">
                    {t("excuseRescheduleSuggestion")}
                  </InlineNotice>
                ) : null}

                {excuseSessionStarted && (
                  <p className="muted text-xs">
                    {t("excuseRescheduleUnavailable")}
                  </p>
                )}
              </div>
            )}
          </>
        ) : (
          <>
            {excuseWillAwardRedCard && excuseSummaryData && (
              <InlineNotice
                tone={excuseWillTriggerRemoval ? "error" : "warning"}
                announcement="alert"
              >
                {excuseWillTriggerRemoval
                  ? excuseOnTime
                    ? t("excuseWillRemoveNow", {
                        threshold: excuseThreshold,
                      })
                    : t("excuseWillRemoveIfApproved", {
                        threshold: excuseThreshold,
                      })
                  : excuseOnTime
                    ? t("excuseWillAwardRedNow", {
                        threshold: excuseThreshold,
                      })
                    : excuseCanNegotiateReschedule
                      ? t("excuseWillAwardRedIfApprovedReschedule", {
                          threshold: excuseThreshold,
                        })
                      : t("excuseWillAwardRedIfApproved", {
                          threshold: excuseThreshold,
                        })}
              </InlineNotice>
            )}
            <InlineNotice tone={excuseOnTime ? "info" : "warning"}>
              {excuseCutoffHelpText}
            </InlineNotice>
            <div>
              <label className="block space-y-1" htmlFor={excuseReasonId}>
                <span className="label">{t("excuseReasonLabel")}</span>
                <textarea
                  id={excuseReasonId}
                  data-dialog-autofocus
                  disabled={working}
                  className="textarea"
                  rows={3}
                  maxLength={500}
                  aria-invalid={
                    excuseEditor.attempted && !excuseEditor.reason.trim()
                      ? true
                      : undefined
                  }
                  aria-describedby={
                    excuseEditor.attempted && !excuseEditor.reason.trim()
                      ? excuseReasonErrorId
                      : undefined
                  }
                  value={excuseEditor.reason}
                  onChange={(event) =>
                    setExcuseEditor((prev) =>
                      prev ? { ...prev, reason: event.target.value } : null,
                    )
                  }
                />
              </label>
              <FieldError id={excuseReasonErrorId}>
                {excuseEditor.attempted && !excuseEditor.reason.trim()
                  ? t("excuseReasonRequired")
                  : null}
              </FieldError>
            </div>
          </>
        )}
      </div>
    </Modal>
  );
}

export function ExcuseReviewModal({
  excuseReview,
  setExcuseReview,
  canTutorWrite,
  working,
  blocked,
  error,
  errorIsConflict,
  errorSeq,
  onClearError,
  agendaRefreshNotice,
  onReload,
  onClose,
  onSubmit,
}: {
  excuseReview: ExcuseReviewState;
  setExcuseReview: Dispatch<SetStateAction<ExcuseReviewState | null>>;
  canTutorWrite: boolean;
  working: boolean;
  blocked: boolean;
  error: string | null;
  errorIsConflict: boolean;
  errorSeq: number;
  onClearError: () => void;
  agendaRefreshNotice: ReactNode;
  onReload: () => void;
  onClose: () => void;
  onSubmit: () => void;
}) {
  const t = useTranslations("sessionPlanning");
  const excuseNoteId = useId();

  return (
    <Modal
      title={
        excuseReview.decision === "APPROVE"
          ? t("approveExcuseTitle")
          : t("rejectExcuseTitle")
      }
      busy={working}
      onClose={onClose}
      footer={
        <>
          <Button disabled={working} onClick={onClose}>
            {t("cancel")}
          </Button>
          <Button
            variant={excuseReview.decision === "REJECT" ? "danger" : "primary"}
            disabled={blocked || !canTutorWrite}
            onClick={onSubmit}
          >
            {excuseReview.decision === "APPROVE"
              ? t("approveExcuse")
              : t("rejectExcuse")}
          </Button>
        </>
      }
    >
      <div className="space-y-3">
        {error &&
          (errorIsConflict ? (
            <InlineNotice
              tone="error"
              announcement="alert"
              action={
                <Button size="compact" disabled={working} onClick={onReload}>
                  {t("reload")}
                </Button>
              }
            >
              {error}
            </InlineNotice>
          ) : (
            <StatusToast
              key={`excuse-review-error-${errorSeq}`}
              tone="error"
              announcement="alert"
              onDismiss={onClearError}
            >
              {error}
            </StatusToast>
          ))}
        <p className="font-medium text-slate-900">
          {excuseReview.tuteeName} ·{" "}
          {cohortLabel(excuseReview.cohort, t("scheduleUnavailable"))}
        </p>
        <p className="rounded-md border border-slate-200 bg-slate-50 px-3 py-2 text-sm text-slate-700 break-words">
          {excuseReview.reason}
        </p>
        <p className="muted text-sm">
          {excuseReview.decision === "APPROVE"
            ? t("approveExcuseHelp")
            : t("rejectExcuseHelp")}
        </p>
        <label className="block space-y-1" htmlFor={excuseNoteId}>
          <span className="label">
            {t("excuseReviewNoteLabel")} <FieldRequirement state="optional" />
          </span>
          <textarea
            id={excuseNoteId}
            disabled={working}
            className="textarea"
            rows={2}
            maxLength={500}
            value={excuseReview.note}
            onChange={(event) =>
              setExcuseReview((prev) =>
                prev ? { ...prev, note: event.target.value } : null,
              )
            }
          />
        </label>
        {agendaRefreshNotice}
      </div>
    </Modal>
  );
}
