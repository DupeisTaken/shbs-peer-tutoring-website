"use client";

import { useCallback, useEffect, useId, useMemo, useState } from "react";
import { useFormatter, useTranslations } from "next-intl";
import { useMeetingPeriodBusy } from "~/app/_components/meeting-period-sections";
import { ParticipantName } from "~/app/_components/participant-name";
import { PastTutorsToggle } from "~/app/_components/past-tutors-toggle";
import { useReadOnly } from "~/app/_components/read-only";
import {
  useSessionAccessDenied,
  useSessionViewState,
} from "~/app/_components/session-view-state";
import { useActionReview } from "~/app/_components/ui/action-review";
import { Button } from "~/app/_components/ui/button";
import { StatePanel } from "~/app/_components/ui/patterns";
import { QueryFeedback } from "~/app/_components/ui/query-feedback";
import {
  TableAction,
  TableDetails,
} from "~/app/_components/ui/summary-table";
import { queuedApprovalId } from "~/lib/approval-outcome";
import { INTERVENTION_REVIEW_DELAY_MS } from "~/lib/confirmation-timing";
import {
  meetingViewParser,
  type MeetingView,
} from "~/lib/management-view-state";
import { getMeetingAutoExemption } from "~/lib/meeting-quarter";
import { visibleTutors } from "~/lib/tutor-visibility";
import { api } from "~/trpc/react";
import { AttendanceEditor } from "./attendance-editor";
import { invalidateMeetingAndPeriods } from "./meeting-cache";
import {
  AttendanceCodeLegend,
  MeetingSummary,
  TutorMeetingStats,
} from "./meeting-summary";
import type { MeetingRecord, TutorOption } from "./meeting-types";

const ACCENT_BADGE =
  "badge bg-accent-50 text-accent-700 ring-1 ring-inset ring-accent-200/80";

export function MeetingPeriodPanel({
  period,
  outsideCurrent,
}: {
  period: string;
  history: boolean;
  outsideCurrent?: string | null;
}) {
  const programFormat = useFormatter();
  const t = useTranslations();
  // Supplemental upcoming records have one editable owner in their recorded
  // history group; this overview must not create a competing attendance draft.
  const readOnly = useReadOnly() || period === "upcomingOutside";
  const utils = api.useUtils();
  const review = useActionReview();
  const meetings = api.admin.meetings.useQuery({ period, outsideCurrent });
  const tutors = api.admin.tutors.useQuery();
  const denied = useSessionAccessDenied(meetings, tutors);
  const revokeReview = review.revoke;
  useEffect(() => {
    if (denied) revokeReview();
  }, [denied, revokeReview]);
  const [view, setView] = useSessionViewState<MeetingView>({
    id: "meeting-panels-v1",
    scope: period,
    initialState: { showPast: false, showSummary: false },
    parse: meetingViewParser,
    enabled: !denied,
  });
  const { showPast, showSummary } = view;
  const setShowPast = (showPast: boolean) =>
    setView((previous) => ({ ...previous, showPast }));
  const setShowSummary = (change: (previous: boolean) => boolean) =>
    setView((previous) => ({
      ...previous,
      showSummary: change(previous.showSummary),
    }));
  const invalidate = () => invalidateMeetingAndPeriods(utils);
  const del = api.admin.deleteMeeting.useMutation();
  useMeetingPeriodBusy(del.isPending || review.busy);

  const panelIdPrefix = useId();
  const summaryPanelId = `${panelIdPrefix}-summary`;
  const [selected, setSelected] = useState<string | null>(null);
  const [opened, setOpened] = useState<ReadonlySet<string>>(() => new Set());
  const [busyMeetings, setBusyMeetings] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const onEditorBusy = useCallback((id: string, pending: boolean) => {
    setBusyMeetings((previous) => {
      if (previous.has(id) === pending) return previous;
      const next = new Set(previous);
      if (pending) next.add(id);
      else next.delete(id);
      return next;
    });
  }, []);

  // Meeting attendance concerns ACTIVE tutors with accounts; inactive tutors and
  // tutors without an account at the meeting date show as exempt (X).
  const tutorOpts: TutorOption[] = useMemo(
    () =>
      (tutors.data ?? []).map((tu) => ({
        id: tu.id,
        englishName: tu.englishName,
        username: tu.username,
        active: tu.status === "ACTIVE",
        status: tu.status,
        user: (tu as { user?: { createdAt?: Date | string | null } | null })
          .user,
      })),
    [tutors.data],
  );

  const meetingList = useMemo(
    () => (meetings.data ?? []) as MeetingRecord[],
    [meetings.data],
  );

  // Revoked reads conceal cached records; Retry cannot replay an attendance write.
  if (denied)
    return (
      <div className="space-y-6">
        <StatePanel
          kind="denied"
          title={t("managementRecovery.denied", {
            section: t("admin.meetings.title"),
          })}
          action={
            <Button
              disabled={meetings.isFetching || tutors.isFetching}
              onClick={() => {
                void meetings.refetch();
                void tutors.refetch();
              }}
            >
              {t("uiPatterns.retry")}
            </Button>
          }
        />
      </div>
    );

  const now = new Date();
  const upcomingCount = meetingList.filter(
    (m) => new Date(m.date).getTime() > now.getTime(),
  ).length;
  const completedCount = meetingList.length - upcomingCount;

  return (
    <div className="space-y-5">
      {!readOnly && review.dialog}
      {period === "upcomingOutside" && (
        <p className="muted text-sm">{t("meetingPeriods.outsideStaffHelp")}</p>
      )}

      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2 text-xs text-slate-600">
          {meetings.data !== undefined && (
            <>
              <span className="badge-slate">
                {t("admin.meetings.countBadge", { count: meetingList.length })}
              </span>
              {upcomingCount > 0 && (
                <span className={ACCENT_BADGE}>
                  {t("admin.meetings.upcomingBadge")} · {upcomingCount}
                </span>
              )}
              {completedCount > 0 && (
                <span className="badge-slate">
                  {t("admin.meetings.completedBadge")} · {completedCount}
                </span>
              )}
            </>
          )}
        </div>
        <Button
          variant="secondary"
          size="compact"
          aria-expanded={showSummary}
          aria-controls={showSummary ? summaryPanelId : undefined}
          onClick={() => setShowSummary((v) => !v)}
        >
          {showSummary
            ? t("admin.meetings.summary.hide")
            : t("admin.meetings.summary.show")}
        </Button>
      </div>

      {showSummary && (
        <MeetingSummary
          id={summaryPanelId}
          meetings={meetingList}
          tutors={tutorOpts}
          now={now}
        />
      )}

      <QueryFeedback
        hasData={meetings.data !== undefined}
        loading={meetings.isLoading}
        error={!!meetings.error}
        retrying={meetings.isFetching}
        loadingTitle={t("tutor.tasks.loading")}
        errorTitle={t("uiPatterns.loadFailed")}
        errorDetail={meetings.error?.message}
        retryLabel={t("uiPatterns.retry")}
        onRetry={() => void meetings.refetch()}
      />

      <div className="grid min-w-0 grid-cols-1 items-start gap-6 xl:grid-cols-[minmax(0,1.15fr)_minmax(0,1fr)]">
        <div className="card min-w-0 overflow-hidden">
          <div className="border-b border-slate-100 px-4 py-3 sm:px-5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h2 className="section-title">{t("admin.meetings.listTitle")}</h2>
              {meetings.data !== undefined && (
                <span className="muted text-xs">
                  {t("admin.meetings.countBadge", { count: meetingList.length })}
                </span>
              )}
            </div>
            <AttendanceCodeLegend className="mt-2" />
          </div>

          {meetings.data?.length === 0 ? (
            <p className="muted px-4 py-6 text-sm sm:px-5">
              {t("meetingPeriods.empty")}
            </p>
          ) : (
            <ul className="divide-y divide-slate-100">
              {meetingList.map((m) => {
                const meetingDate = new Date(m.date);
                const isUpcoming = meetingDate.getTime() > now.getTime();
                const isSelected = selected === m.id;
                const selfExcusedList = m.attendances.filter(
                  (entry) => entry.excusedAt != null,
                );
                const recordedByTutor = new Map(
                  m.attendances.map((a) => [a.tutorId, a.status]),
                );
                let presentCount = 0;
                let excusedCount = 0;
                let unexcusedCount = 0;
                let exemptCount = 0;
                for (const a of m.attendances) {
                  if (a.status === "PRESENT") presentCount++;
                  else if (a.status === "EXCUSED_ABSENT") excusedCount++;
                  else if (a.status === "UNEXCUSED_ABSENT") unexcusedCount++;
                  else if (a.status === "EXEMPT") exemptCount++;
                }
                for (const tu of tutorOpts) {
                  if (recordedByTutor.has(tu.id)) continue;
                  if (
                    getMeetingAutoExemption(tu, meetingDate, now) ===
                    "no_account_at_meeting"
                  ) {
                    exemptCount++;
                  }
                }
                const hasAnyCount =
                  presentCount + excusedCount + unexcusedCount + exemptCount > 0;

                return (
                  <li
                    key={m.id}
                    className={`px-4 py-3.5 transition-colors sm:px-5 ${
                      isSelected ? "bg-slate-50/70" : ""
                    }`}
                  >
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <button
                        type="button"
                        onClick={() => {
                          setOpened((previous) => new Set(previous).add(m.id));
                          setSelected(isSelected ? null : m.id);
                        }}
                        aria-expanded={isSelected}
                        aria-controls={
                          isSelected
                            ? `${panelIdPrefix}-meeting-${m.id}`
                            : undefined
                        }
                        className="group focus-visible:ring-focus-ring flex min-h-11 min-w-0 flex-1 items-start gap-2.5 rounded-md text-start focus-visible:ring-2 focus-visible:outline-hidden lg:min-h-8"
                      >
                        <svg
                          aria-hidden="true"
                          viewBox="0 0 20 20"
                          fill="currentColor"
                          className={`mt-0.5 h-4 w-4 shrink-0 text-slate-500 transition-transform ${
                            isSelected
                              ? "rotate-90 text-slate-700"
                              : "rtl:rotate-180"
                          }`}
                        >
                          <path
                            fillRule="evenodd"
                            d="M7.21 14.77a.75.75 0 0 1 .02-1.06L11.168 10 7.23 6.29a.75.75 0 1 1 1.04-1.08l4.5 4.25a.75.75 0 0 1 0 1.08l-4.5 4.25a.75.75 0 0 1-1.06-.02Z"
                            clipRule="evenodd"
                          />
                        </svg>
                        <span className="min-w-0 flex-1">
                          <span className="group-hover:text-accent-700 block font-medium break-words text-slate-900">
                            {m.title} ·{" "}
                            <span className="font-normal text-slate-600">
                              {programFormat.dateTime(meetingDate, {
                                dateStyle: "medium",
                                timeStyle: "short",
                              })}
                            </span>
                          </span>
                          <span className="mt-1.5 flex flex-wrap items-center gap-1.5 text-xs">
                            <span
                              className={
                                isUpcoming ? ACCENT_BADGE : "badge-slate"
                              }
                            >
                              {t(
                                isUpcoming
                                  ? "admin.meetings.upcomingBadge"
                                  : "admin.meetings.completedBadge",
                              )}
                            </span>
                            {hasAnyCount ? (
                              <span className="flex flex-wrap items-center gap-2 font-medium tabular-nums">
                                {presentCount > 0 && (
                                  <span className="text-green-700">
                                    <span aria-hidden="true">
                                      {presentCount}{" "}
                                      {t("admin.meetings.codes.present")}
                                    </span>
                                    <span className="sr-only">
                                      {t("admin.meetings.countStatus", {
                                        count: presentCount,
                                        status: t(
                                          "admin.meetings.status.present",
                                        ),
                                      })}
                                    </span>
                                  </span>
                                )}
                                {excusedCount > 0 && (
                                  <span className="text-amber-700">
                                    <span aria-hidden="true">
                                      {excusedCount}{" "}
                                      {t("admin.meetings.codes.excusedAbsent")}
                                    </span>
                                    <span className="sr-only">
                                      {t("admin.meetings.countStatus", {
                                        count: excusedCount,
                                        status: t(
                                          "admin.meetings.status.excusedAbsent",
                                        ),
                                      })}
                                    </span>
                                  </span>
                                )}
                                {unexcusedCount > 0 && (
                                  <span className="text-red-700">
                                    <span aria-hidden="true">
                                      {unexcusedCount}{" "}
                                      {t(
                                        "admin.meetings.codes.unexcusedAbsent",
                                      )}
                                    </span>
                                    <span className="sr-only">
                                      {t("admin.meetings.countStatus", {
                                        count: unexcusedCount,
                                        status: t(
                                          "admin.meetings.status.unexcusedAbsent",
                                        ),
                                      })}
                                    </span>
                                  </span>
                                )}
                                {exemptCount > 0 && (
                                  <span className="text-slate-600">
                                    <span aria-hidden="true">
                                      {exemptCount}{" "}
                                      {t("admin.meetings.codes.exempt")}
                                    </span>
                                    <span className="sr-only">
                                      {t("admin.meetings.countStatus", {
                                        count: exemptCount,
                                        status: t(
                                          "admin.meetings.status.exempt",
                                        ),
                                      })}
                                    </span>
                                  </span>
                                )}
                              </span>
                            ) : (
                              <span className="text-slate-600">
                                {t("admin.meetings.noAttendanceYet")}
                              </span>
                            )}
                            {selfExcusedList.length > 0 && (
                              <span className="badge-amber">
                                {t("admin.meetings.selfExcused", {
                                  count: selfExcusedList.length,
                                })}
                              </span>
                            )}
                          </span>
                        </span>
                      </button>

                      <div className="flex shrink-0 items-center gap-3">
                        <TableDetails title={m.title} longReader>
                          <p className="text-slate-600">
                            {programFormat.dateTime(meetingDate, {
                              dateStyle: "full",
                              timeStyle: "short",
                            })}
                          </p>
                          <h3 className="font-semibold text-slate-900">
                            {t("admin.meetings.selfExcused", {
                              count: selfExcusedList.length,
                            })}
                          </h3>
                          <ul className="space-y-3">
                            {selfExcusedList.map((entry) => (
                              <li
                                key={entry.tutorId}
                                className="rounded-lg border border-slate-200 bg-slate-50 p-3"
                              >
                                <p className="font-medium text-slate-900">
                                  <ParticipantName
                                    name={entry.tutor.englishName}
                                    username={
                                      tutorOpts.find(
                                        (tutor) => tutor.id === entry.tutorId,
                                      )?.username
                                    }
                                  />
                                </p>
                                <p className="mt-1 whitespace-pre-wrap text-slate-700">
                                  {entry.reason ??
                                    t("auditEventDetails.notRecorded")}
                                </p>
                              </li>
                            ))}
                          </ul>
                        </TableDetails>
                        {!readOnly && (
                          <TableAction
                            variant="danger"
                            disabled={
                              review.busy ||
                              review.blocked(m.id) ||
                              busyMeetings.has(m.id)
                            }
                            onClick={() =>
                              review.open({
                                key: m.id,
                                title: t("uiPatterns.deleteMeeting"),
                                description: t("uiPatterns.deleteMeetingHelp", {
                                  title: m.title,
                                }),
                                confirmLabel: t("admin.meetings.delete"),
                                confirmVariant: "danger",
                                confirmDelayMs: hasAnyCount
                                  ? INTERVENTION_REVIEW_DELAY_MS
                                  : undefined,
                                reason: hasAnyCount
                                  ? {
                                      label: t("actionReview.reasonLabel"),
                                      placeholder: t(
                                        "actionReview.reasonPlaceholder",
                                      ),
                                      required: true,
                                    }
                                  : undefined,
                                commit: (reason) =>
                                  del.mutateAsync(
                                    reason ? { id: m.id, reason } : { id: m.id },
                                  ),
                                refresh: invalidate,
                                approvalId: queuedApprovalId,
                              })
                            }
                          >
                            {t("admin.meetings.delete")}
                          </TableAction>
                        )}
                      </div>
                    </div>

                    {/* Opened forms retain their own draft and pending callbacks while
                        another meeting is selected or this disclosure is collapsed. */}
                    {opened.has(m.id) && (
                      <div
                        id={`${panelIdPrefix}-meeting-${m.id}`}
                        hidden={!isSelected}
                        className="mt-3.5 min-w-0 space-y-3"
                      >
                        <PastTutorsToggle
                          showPast={showPast}
                          onChange={setShowPast}
                        />
                        {/* The reveal control hides unrecorded past tutors only; recorded
                            attendance stays visible and the mounted editor keeps its draft. */}
                        <AttendanceEditor
                          meetingId={m.id}
                          meetingDate={meetingDate}
                          onBusyChange={onEditorBusy}
                          readOnly={readOnly}
                          tutors={visibleTutors(
                            tutorOpts,
                            showPast,
                            m.attendances.map((a) => a.tutorId),
                          )}
                          current={Object.fromEntries(
                            m.attendances.map((a) => [a.tutorId, a.status]),
                          )}
                        />
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </div>

        {/* Per-tutor meeting attendance summary, alongside the list. */}
        <div className="min-w-0">
          <TutorMeetingStats
            meetings={meetingList}
            tutors={tutorOpts}
            now={now}
          />
        </div>
      </div>
    </div>
  );
}
