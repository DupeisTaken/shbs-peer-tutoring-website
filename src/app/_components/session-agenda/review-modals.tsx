"use client";

import type { ReactNode } from "react";
import { useFormatter, useLocale, useTranslations } from "next-intl";

import { pairingScheduleText } from "~/lib/pairing-schedule";
import { formatWeekday, minToHm } from "~/lib/time";
import { ProfileDialog } from "../profile-dialog";
import { Button } from "../ui/button";
import { Modal } from "../ui/modal";
import { StatusToast } from "../ui/top-toast";
import { SessionResponseDeadline } from "./response-deadline";
import {
  cohortLabel,
  parseCalendarDate,
  type AgendaCohort,
  type DecisionReviewState,
  type Editor,
  type ExtraSourceCohort,
  type NewScheduleReviewState,
} from "./types";

export function ExtraPickerModal({
  extraSources,
  canAddExtra,
  extraClosedAfterEndDate,
  agendaRefreshNotice,
  onClose,
  onChoose,
}: {
  extraSources: ExtraSourceCohort[];
  canAddExtra: boolean;
  extraClosedAfterEndDate: string | null;
  agendaRefreshNotice: ReactNode;
  onClose: () => void;
  onChoose: (editor: Editor) => void;
}) {
  const t = useTranslations("sessionPlanning");
  const u = useTranslations("unifiedSchedule");
  const format = useFormatter();
  const locale = useLocale();

  const exceptionScheduleText = (cohort: AgendaCohort) => {
    const parsedDate = parseCalendarDate(cohort.date);
    if (!parsedDate) {
      return cohort.recurringSchedule
        ? pairingScheduleText(
            cohort.recurringSchedule,
            t("scheduleUnavailable"),
            locale,
          )
        : t("scheduleUnavailable");
    }
    const isoDay = ((parsedDate.getUTCDay() + 6) % 7) + 1;
    // Paused exception rows target one paused dated occurrence rather than a
    // recurring weekly slot, so place the exact calendar date before its weekday.
    return (
      <time dateTime={cohort.date}>
        {`${format.dateTime(parsedDate, {
          dateStyle: "medium",
          timeZone: "UTC",
        })} · ${formatWeekday(isoDay, locale)} ${minToHm(cohort.startMin)}–${minToHm(cohort.endMin)}`}
      </time>
    );
  };

  return (
    <ProfileDialog title={t("addExtra")} onClose={onClose}>
      <div className="space-y-3">
        <p className="muted text-sm">{u("chooseExtraHelp")}</p>
        {agendaRefreshNotice}
        {extraSources.map((cohort) => (
          <div
            key={
              cohort.sourcePairingId
                ? `pairing:${cohort.sourcePairingId}`
                : `${cohort.id}:${cohort.pausedOnly ? "paused" : "scheduled"}`
            }
            className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-200 pt-3"
          >
            <div className="min-w-0">
              <h3 className="font-semibold">
                {cohortLabel(cohort, t("scheduleUnavailable"))}
              </h3>
              <p className="text-sm">
                {cohort.tutees.map((person) => person.name).join(", ")}
              </p>
              <p className="muted text-sm">
                {cohort.pausedOnly
                  ? exceptionScheduleText(cohort)
                  : cohort.recurringSchedule
                    ? pairingScheduleText(
                        cohort.recurringSchedule,
                        t("scheduleUnavailable"),
                        locale,
                      )
                    : t("scheduleUnavailable")}
              </p>
            </div>
            <Button
              size="compact"
              disabled={!canAddExtra}
              onClick={() => {
                onClose();
                onChoose({
                  mode: "propose",
                  cohort,
                  kind: "EXTRA",
                  pausedOnly: cohort.pausedOnly,
                  ...(cohort.sourcePairingId
                    ? { sourcePairingId: cohort.sourcePairingId }
                    : {}),
                });
              }}
            >
              {cohort.tutoringPaused
                ? t("arrangeException")
                : u("chooseSession")}
            </Button>
          </div>
        ))}
        {!extraSources.length && (
          <p>
            {extraClosedAfterEndDate
              ? u("noExtraAfterQuarterEnd", {
                  date: extraClosedAfterEndDate,
                })
              : u("noExtraSource")}
          </p>
        )}
      </div>
    </ProfileDialog>
  );
}

export function DecisionReviewModal({
  decisionReview,
  now,
  working,
  blocked,
  fetching,
  error,
  errorSeq,
  onClearError,
  agendaRefreshNotice,
  timeText,
  locationText,
  locationKnown,
  onRefetch,
  onClose,
  onConfirm,
}: {
  decisionReview: DecisionReviewState;
  now: Date;
  working: boolean;
  blocked: boolean;
  fetching: boolean;
  error: string | null;
  errorSeq: number;
  onClearError: () => void;
  agendaRefreshNotice: ReactNode;
  timeText: (startsAt: Date, endsAt: Date) => string;
  locationText: (offer: { online: boolean; roomId: string | null }) => string;
  locationKnown: (offer: { online: boolean; roomId: string | null }) => boolean;
  onRefetch: () => void;
  onClose: () => void;
  onConfirm: () => void;
}) {
  const t = useTranslations("sessionPlanning");
  const title = t(
    decisionReview.decision === "ACCEPT"
      ? decisionReview.request.kind === "CANCEL"
        ? "acceptCancellation"
        : "accept"
      : decisionReview.decision === "REJECT"
        ? decisionReview.request.kind === "CANCEL"
          ? "declineCancellation"
          : "finalReject"
        : decisionReview.decision === "SPLIT"
          ? "requestSeparate"
          : "formalizeSplit",
  );

  return (
    <Modal
      title={title}
      busy={working}
      onClose={onClose}
      footer={
        <>
          <Button disabled={working} onClick={onClose}>
            {t("cancel")}
          </Button>
          <Button variant="primary" disabled={blocked} onClick={onConfirm}>
            {title}
          </Button>
        </>
      }
    >
      {decisionReview.request.currentOffer && (
        <div className="space-y-2">
          <p>
            {timeText(
              decisionReview.request.currentOffer.startsAt,
              decisionReview.request.currentOffer.endsAt,
            )}
          </p>
          <p>
            {t("location")}:{" "}
            {locationText(decisionReview.request.currentOffer)}
          </p>
          {!locationKnown(decisionReview.request.currentOffer) && (
            <Button disabled={working || fetching} onClick={onRefetch}>
              {t("retry")}
            </Button>
          )}
          {decisionReview.request.currentOffer.requiresExplicitAcceptance && (
            <SessionResponseDeadline
              deadline={null}
              deliveredAt={null}
              cutoffAt={decisionReview.request.currentOffer.cutoffAt}
              now={now}
              requiresExplicitAcceptance
            />
          )}
        </div>
      )}
      {decisionReview.request.kind === "CANCEL" && (
        <p>
          {t(decisionReview.request.scope === "ALL" ? "all" : "one")}:{" "}
          {/* Captured actors survive account combination and execution-ID remapping. */}
          {decisionReview.request.currentOffer?.responses
            .filter((person) => person.actorKey.startsWith("tutee:"))
            .map((person) => person.name)
            .join(", ")}
        </p>
      )}
      <p>
        {t(
          decisionReview.decision === "SPLIT" ||
            decisionReview.decision === "FORMALIZE_SPLIT"
            ? "splitHelp"
            : decisionReview.request.kind === "CANCEL"
              ? decisionReview.decision === "REJECT"
                ? "declineCancellationHelp"
                : "cancellationReviewHelp"
              : "reviewHelp",
        )}
      </p>
      {error && (
        <StatusToast
          key={`agenda-error-${errorSeq}`}
          tone="error"
          announcement="alert"
          onDismiss={onClearError}
        >
          {error}
        </StatusToast>
      )}
      {agendaRefreshNotice}
    </Modal>
  );
}

export function NewScheduleReviewModal({
  newScheduleReview,
  timeZone,
  working,
  blocked,
  error,
  errorSeq,
  onClearError,
  agendaRefreshNotice,
  onClose,
  onConfirm,
}: {
  newScheduleReview: NewScheduleReviewState;
  timeZone: string;
  working: boolean;
  blocked: boolean;
  error: string | null;
  errorSeq: number;
  onClearError: () => void;
  agendaRefreshNotice: ReactNode;
  onClose: () => void;
  onConfirm: () => void;
}) {
  const t = useTranslations("sessionPlanning");
  const format = useFormatter();

  return (
    <Modal
      title={t("useNewSlotTitle")}
      busy={working}
      onClose={onClose}
      footer={
        <>
          <Button disabled={working} onClick={onClose}>
            {t("cancel")}
          </Button>
          <Button variant="primary" disabled={blocked} onClick={onConfirm}>
            {t("useNewSlotConfirm")}
          </Button>
        </>
      }
    >
      <p className="font-medium text-slate-900">
        {newScheduleReview.cohort.subjects.join(" + ")}
        {newScheduleReview.cohort.tutees.length
          ? ` · ${newScheduleReview.cohort.tutees.map((person) => person.name).join(", ")}`
          : ""}
      </p>
      <dl className="space-y-2 text-sm">
        <div>
          <dt className="text-xs font-medium text-slate-600">
            {t("useNewSlotCurrent")}
          </dt>
          <dd className="text-slate-900">
            {format.dateTime(newScheduleReview.cohort.startsAt, {
              timeZone,
              weekday: "short",
              month: "short",
              day: "numeric",
            })}{" "}
            {minToHm(newScheduleReview.cohort.startMin)}–
            {minToHm(newScheduleReview.cohort.endMin)}
            {newScheduleReview.cohort.roomName
              ? ` · ${newScheduleReview.cohort.roomName}`
              : ""}
          </dd>
        </div>
        <div>
          <dt className="text-xs font-medium text-slate-600">
            {t("useNewSlotNext")}
          </dt>
          <dd className="font-medium text-slate-900">
            {format.dateTime(newScheduleReview.move.startsAt, {
              timeZone,
              weekday: "short",
              month: "short",
              day: "numeric",
            })}{" "}
            {minToHm(newScheduleReview.move.startMin)}–
            {minToHm(newScheduleReview.move.endMin)}
            {newScheduleReview.move.roomName
              ? ` · ${newScheduleReview.move.roomName}`
              : ""}
          </dd>
        </div>
      </dl>
      <p className="text-sm text-slate-700">{t("useNewSlotHelp")}</p>
      {error && (
        <StatusToast
          key={`agenda-error-${errorSeq}`}
          tone="error"
          announcement="alert"
          onDismiss={onClearError}
        >
          {error}
        </StatusToast>
      )}
      {agendaRefreshNotice}
    </Modal>
  );
}

export function SwitchAttendanceModal({
  attendanceBusy,
  onClose,
  onResume,
  onDiscard,
}: {
  attendanceBusy: boolean;
  onClose: () => void;
  onResume: () => void;
  onDiscard: () => void;
}) {
  const t = useTranslations("sessionPlanning");
  return (
    <Modal
      title={t("switchTitle")}
      onClose={onClose}
      footer={
        <>
          <Button onClick={onResume}>{t("resume")}</Button>
          <Button disabled={attendanceBusy} onClick={onDiscard}>
            {t("discard")}
          </Button>
        </>
      }
    >
      <p>{t("switchHelp")}</p>
    </Modal>
  );
}
