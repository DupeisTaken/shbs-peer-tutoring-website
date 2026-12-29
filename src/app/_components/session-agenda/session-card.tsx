"use client";

import { useTranslations } from "next-intl";

import {
  isActiveTuteeExcuse,
  isEffectiveTuteeExcuse,
} from "~/lib/tutee-excuse";
import { isRegularTutoringPaused } from "~/lib/tutoring-policy";
import { AgendaBadge, AgendaEventCard } from "../agenda-event-card";
import { SessionCoordinateMessage } from "../session-coordinate-message";
import { SessionRoomScheduleButton } from "./room-timeline-modal";
import { Button } from "../ui/button";
import { InlineNotice } from "../ui/patterns";
import {
  cohortLabel,
  exceptionCohort,
  type Agenda,
  type AgendaCohort,
  type Editor,
  type ExcuseEditorState,
  type ExcuseReviewState,
  type NewScheduleReviewState,
} from "./types";

export function SessionCard({
  cohort,
  role,
  preview,
  unifiedView,
  canTutorWrite,
  isSourceCohort,
  pendingChange,
  tutoringPauses,
  extraWindowAllowed,
  termEndDate,
  now,
  blocked,
  attendanceBusy,
  timeText,
  onOpenEditor,
  onOpenNewScheduleReview,
  onOpenExcuseEditor,
  onCancelExcuse,
  onOpenExcuseReview,
  onOpenAttendance,
}: {
  cohort: AgendaCohort;
  role: "tutor" | "tutee";
  preview: boolean;
  unifiedView: boolean;
  canTutorWrite: boolean;
  isSourceCohort: boolean;
  pendingChange: boolean;
  tutoringPauses: NonNullable<Agenda["tutoringPauses"]>;
  extraWindowAllowed: boolean;
  termEndDate: string | null;
  now: Date;
  blocked: boolean;
  attendanceBusy: boolean;
  timeText: (startsAt: Date, endsAt: Date) => string;
  onOpenEditor: (editor: Editor) => void;
  onOpenNewScheduleReview: (review: NewScheduleReviewState) => void;
  onOpenExcuseEditor: (editor: ExcuseEditorState) => void;
  onCancelExcuse: (
    cohortId: string,
    expectedCohortVersion: number,
    expectedExcuseVersion: number,
  ) => void;
  onOpenExcuseReview: (review: ExcuseReviewState) => void;
  onOpenAttendance: (cohort: AgendaCohort) => void;
}) {
  const t = useTranslations("sessionPlanning");
  const eventText = useTranslations("agendaEvents");

  return (
    <AgendaEventCard
      id={`session-${cohort.id}`}
      kind={cohort.kind === "EXTRA" ? "extra" : "regular"}
      statusTone={
        cohort.unavailable || (role === "tutor" && cohort.needsAttendance)
          ? "warning"
          : cohort.status === "RECORDED"
            ? "success"
            : "neutral"
      }
      title={cohortLabel(cohort, t("scheduleUnavailable"))}
      time={
        <time dateTime={cohort.startsAt.toISOString()}>
          {timeText(cohort.startsAt, cohort.endsAt)}
        </time>
      }
      details={
        <>
          <p>
            {role === "tutee"
              ? cohort.tutorName
              : (cohort.tutoringPaused
                  ? (cohort.pausedTutees ?? [])
                  : cohort.tutees
                )
                  .map((learner) => learner.name)
                  .join(", ")}
          </p>
          <p>
            {cohort.online ? t("online") : (cohort.roomName ?? t("noRoom"))}
          </p>
        </>
      }
      badges={
        <>
          {cohort.tutoringPaused && (
            <AgendaBadge tone="warning">{t("tutoringPaused")}</AgendaBadge>
          )}
          {!cohort.tutoringPaused &&
            cohort.status === "SCHEDULED" &&
            isRegularTutoringPaused(cohort.date, tutoringPauses) && (
              <AgendaBadge>{t("exceptionScheduled")}</AgendaBadge>
            )}
          {cohort.needsAttendance ? (
            <AgendaBadge tone={role === "tutor" ? "warning" : "neutral"}>
              {eventText(
                role === "tutor" ? "needsAction" : "awaitingAttendance",
              )}
            </AgendaBadge>
          ) : (
            !cohort.unavailable &&
            cohort.status === "SCHEDULED" &&
            cohort.endsAt > now && (
              <AgendaBadge>
                {eventText(cohort.startsAt <= now ? "inProgress" : "upcoming")}
              </AgendaBadge>
            )
          )}
          {(role === "tutor"
            ? cohort.allTuteesExcused
            : isEffectiveTuteeExcuse(cohort.myExcuse?.status)) &&
            cohort.status === "SCHEDULED" &&
            !cohort.unavailable && (
              <AgendaBadge tone="neutral">
                {eventText(role === "tutor" ? "allExcused" : "excused")}
              </AgendaBadge>
            )}
          {role === "tutee" &&
            cohort.status === "SCHEDULED" &&
            !cohort.unavailable &&
            cohort.myExcuse?.status === "PENDING_TUTOR" && (
              <AgendaBadge tone="warning">
                {eventText("excusePending")}
              </AgendaBadge>
            )}
          {role === "tutee" &&
            cohort.status === "SCHEDULED" &&
            !cohort.unavailable &&
            cohort.myExcuse?.status === "REJECTED" && (
              <AgendaBadge tone="warning">
                {eventText("excuseDeclined")}
              </AgendaBadge>
            )}
          {role === "tutor" &&
            cohort.status === "SCHEDULED" &&
            !cohort.unavailable &&
            (cohort.pendingExcuseCount ?? 0) > 0 && (
              <AgendaBadge tone="warning">
                {eventText("excuseReviewNeeded")}
              </AgendaBadge>
            )}
          {cohort.rescheduled && (
            <AgendaBadge>{eventText("rescheduled")}</AgendaBadge>
          )}
          {cohort.unavailable && (
            <AgendaBadge tone="warning">{eventText("unavailable")}</AgendaBadge>
          )}
          {!cohort.tutoringPaused &&
            !cohort.unavailable &&
            cohort.status !== "SCHEDULED" && (
              <AgendaBadge
                tone={cohort.status === "RECORDED" ? "success" : "neutral"}
              >
                {eventText(
                  cohort.status === "RECORDED" ? "completed" : "cancelled",
                )}
              </AgendaBadge>
            )}
        </>
      }
    >
      {/* Keep action rows and every guidance notice in one vertical stack. */}
      <div className="flex min-w-0 flex-col gap-3">
        {role === "tutor" && cohort.needsAttendance && (
          <p className="text-sm text-yellow-900">
            {eventText("attendanceNeeded")}
          </p>
        )}
        {role === "tutee" && cohort.myExcuse && (
          <div className="rounded-md border border-slate-200 bg-slate-50 px-3 py-2 text-sm text-slate-700">
            <p className="font-medium text-slate-900">
              {cohort.myExcuse.status === "PENDING_TUTOR"
                ? t("tuteeExcusePendingTitle")
                : cohort.myExcuse.status === "REJECTED"
                  ? t("tuteeExcuseDeclinedTitle")
                  : t("tuteeExcuseActiveTitle")}
            </p>
            <p className="mt-0.5 break-words text-xs">
              {cohort.myExcuse.reason}
            </p>
            {cohort.myExcuse.reviewNote && (
              <p className="muted mt-1 break-words text-xs">
                {t("tuteeExcuseTutorNote", {
                  note: cohort.myExcuse.reviewNote,
                })}
              </p>
            )}
          </div>
        )}
        {role === "tutor" &&
          cohort.tutees.some((learner) => learner.excuse) && (
            <div className="space-y-2">
              {cohort.tutees.map((learner) => {
                if (!learner.excuse) return null;
                const ex = learner.excuse;
                return (
                  <div
                    key={ex.id}
                    className="flex flex-wrap items-start justify-between gap-2 rounded-md border border-slate-200 bg-slate-50 px-3 py-2 text-sm"
                  >
                    <div className="min-w-0 flex-1 space-y-0.5">
                      <p className="font-medium text-slate-900">
                        {learner.name} ·{" "}
                        {ex.status === "PENDING_TUTOR"
                          ? t("tuteeExcusePendingTitle")
                          : ex.status === "REJECTED"
                            ? t("tuteeExcuseDeclinedTitle")
                            : t("tuteeExcuseActiveTitle")}
                      </p>
                      <p className="break-words text-xs text-slate-700">
                        {ex.reason}
                      </p>
                    </div>
                    {!preview &&
                      canTutorWrite &&
                      cohort.status === "SCHEDULED" &&
                      ex.status === "PENDING_TUTOR" && (
                        <div className="flex flex-wrap items-center gap-2">
                          <Button
                            size="compact"
                            disabled={blocked}
                            onClick={() => {
                              if (blocked) return;
                              onOpenExcuseReview({
                                cohort,
                                tuteeName: learner.name,
                                excuseId: ex.id,
                                expectedVersion: ex.version,
                                expectedCohortVersion: cohort.version,
                                reason: ex.reason,
                                decision: "APPROVE",
                                note: "",
                              });
                            }}
                          >
                            {t("approveExcuse")}
                          </Button>
                          <Button
                            size="compact"
                            variant="danger"
                            disabled={blocked}
                            onClick={() => {
                              if (blocked) return;
                              onOpenExcuseReview({
                                cohort,
                                tuteeName: learner.name,
                                excuseId: ex.id,
                                expectedVersion: ex.version,
                                expectedCohortVersion: cohort.version,
                                reason: ex.reason,
                                decision: "REJECT",
                                note: "",
                              });
                            }}
                          >
                            {t("rejectExcuse")}
                          </Button>
                        </div>
                      )}
                  </div>
                );
              })}
            </div>
          )}
        {(cohort.status === "SCHEDULED" || cohort.canArrangeException) &&
          !preview &&
          isSourceCohort && (
            <div className="flex flex-wrap items-center gap-2 border-t border-slate-100 pt-3">
              {!cohort.tutoringPaused && (
                <SessionCoordinateMessage cohortId={cohort.id} />
              )}
              {role === "tutor" &&
                canTutorWrite &&
                !cohort.tutoringPaused &&
                !cohort.online &&
                cohort.roomId && (
                  <SessionRoomScheduleButton
                    cohort={cohort}
                    disabled={blocked}
                  />
                )}
              {role === "tutor" && canTutorWrite && (
                <>
                  <Button
                    size="compact"
                    data-session-action="reschedule"
                    disabled={
                      blocked || cohort.startsAt <= now || cohort.unavailable
                    }
                    onClick={() =>
                      onOpenEditor({
                        mode: "propose",
                        cohort: cohort.tutoringPaused
                          ? exceptionCohort(cohort)
                          : cohort,
                        pausedOnly: cohort.tutoringPaused,
                        kind: "RESCHEDULE",
                      })
                    }
                  >
                    {t(
                      cohort.tutoringPaused ? "arrangeException" : "reschedule",
                    )}
                  </Button>
                  {cohort.newScheduleMove && !cohort.tutoringPaused && (
                    <Button
                      size="compact"
                      disabled={
                        blocked ||
                        pendingChange ||
                        cohort.startsAt <= now ||
                        cohort.newScheduleMove.startsAt <= now ||
                        cohort.unavailable
                      }
                      onClick={() =>
                        onOpenNewScheduleReview({
                          cohort,
                          move: cohort.newScheduleMove!,
                          clientKey: crypto.randomUUID(),
                        })
                      }
                    >
                      {t("useNewSlot")}
                    </Button>
                  )}
                  {cohort.canArrangeException && !cohort.tutoringPaused && (
                    <Button
                      size="compact"
                      disabled={
                        blocked || cohort.startsAt <= now || cohort.unavailable
                      }
                      onClick={() =>
                        onOpenEditor({
                          mode: "propose",
                          cohort: exceptionCohort(cohort),
                          kind: "RESCHEDULE",
                          pausedOnly: true,
                        })
                      }
                    >
                      {t("arrangeException")}
                    </Button>
                  )}
                  {!unifiedView && !cohort.tutoringPaused && (
                    <Button
                      size="compact"
                      disabled={
                        blocked ||
                        !extraWindowAllowed ||
                        (!!termEndDate && cohort.date > termEndDate) ||
                        cohort.startsAt <= now ||
                        cohort.unavailable
                      }
                      onClick={() =>
                        onOpenEditor({
                          mode: "propose",
                          cohort,
                          kind: "EXTRA",
                        })
                      }
                    >
                      {t("addExtra")}
                    </Button>
                  )}
                  {cohort.kind === "EXTRA" && !cohort.tutoringPaused && (
                    <Button
                      variant="danger"
                      size="compact"
                      disabled={
                        blocked ||
                        pendingChange ||
                        cohort.startsAt <= now ||
                        cohort.unavailable
                      }
                      onClick={() => onOpenEditor({ mode: "cancel", cohort })}
                    >
                      {t("cancelExtra")}
                    </Button>
                  )}
                </>
              )}
              {role === "tutee" && (
                <>
                  <Button
                    size="compact"
                    disabled={
                      blocked || cohort.startsAt <= now || cohort.unavailable
                    }
                    onClick={() =>
                      onOpenEditor({
                        mode: "suggest",
                        cohort: cohort.tutoringPaused
                          ? exceptionCohort(cohort)
                          : cohort,
                        pausedOnly: cohort.tutoringPaused,
                      })
                    }
                  >
                    {t("suggest")}
                  </Button>
                  {!cohort.tutoringPaused &&
                    !cohort.unavailable &&
                    cohort.status === "SCHEDULED" &&
                    cohort.myExcuse?.status !== "REJECTED" && (
                      <Button
                        size="compact"
                        disabled={blocked}
                        onClick={() => {
                          if (blocked) return;
                          onOpenExcuseEditor({
                            cohort,
                            expectedCohortVersion: cohort.version,
                            expectedExcuseVersion:
                              cohort.myExcuse?.version ?? null,
                            step: isActiveTuteeExcuse(cohort.myExcuse?.status)
                              ? "form"
                              : "summary",
                            reason: cohort.myExcuse?.reason ?? "",
                            attempted: false,
                          });
                        }}
                      >
                        {isActiveTuteeExcuse(cohort.myExcuse?.status)
                          ? t("editExcuse")
                          : t("excuseAbsence")}
                      </Button>
                    )}
                  {!cohort.tutoringPaused &&
                    !cohort.unavailable &&
                    cohort.status === "SCHEDULED" &&
                    cohort.startsAt > now &&
                    cohort.myExcuse &&
                    isActiveTuteeExcuse(cohort.myExcuse.status) && (
                      <Button
                        size="compact"
                        disabled={blocked}
                        onClick={() => {
                          const activeExcuse = cohort.myExcuse;
                          if (!activeExcuse) return;
                          onCancelExcuse(
                            cohort.id,
                            cohort.version,
                            activeExcuse.version,
                          );
                        }}
                      >
                        {t("cancelExcuse")}
                      </Button>
                    )}
                </>
              )}
              {role === "tutor" && cohort.canRecordAttendance && (
                <Button
                  variant="primary"
                  size="compact"
                  disabled={blocked || attendanceBusy}
                  onClick={() => onOpenAttendance(cohort)}
                >
                  {t("record")}
                </Button>
              )}
            </div>
          )}
        {cohort.unavailable && (
          <InlineNotice tone="warning">
            {t("scheduleUnavailableHelp")}
          </InlineNotice>
        )}
        {cohort.tutoringPaused && (
          <InlineNotice tone="warning">{t("tutoringPausedHelp")}</InlineNotice>
        )}
        {cohort.schoolClosed &&
          !cohort.unavailable &&
          cohort.status === "SCHEDULED" && (
            <InlineNotice tone="warning">{t("schoolClosed")}</InlineNotice>
          )}
      </div>
    </AgendaEventCard>
  );
}
