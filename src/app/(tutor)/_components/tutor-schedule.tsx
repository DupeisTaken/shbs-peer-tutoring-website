"use client";

import { useFormatter, useTranslations } from "next-intl";
import { useEffect, useMemo, useRef, useState } from "react";
import { api } from "~/trpc/react";
import {
  SessionAgenda,
  type SupplementalScheduleEvent,
  type SessionOverview,
} from "~/app/_components/session-agenda";
import { useSessionAccessDenied } from "~/app/_components/session-view-state";
import { useServerBoundaryClock } from "~/app/_components/use-server-clock";
import { Button } from "~/app/_components/ui/button";
import { QueryFeedback } from "~/app/_components/ui/query-feedback";
import { ScheduleInterviewDetails } from "./schedule-interview-details";
import { ScheduleMeetingDetails } from "./schedule-meeting-details";
import { upcomingPreview, type ScheduleView } from "~/lib/schedule-overview";
import {
  MEETING_EXCUSE_CUTOFF_MINUTES,
  canExcusePersonalMeeting,
} from "~/lib/personal-schedule";
import { focusVisibleContext } from "~/app/_components/focus-visible-context";
import {
  AgendaBadge,
  AgendaEventCard,
} from "~/app/_components/agenda-event-card";
import { useVisibilityAwareInterval } from "~/app/_components/use-idle-poll";
import { useSchedulePollSync } from "~/app/_components/use-schedule-poll-sync";

const chairLinkClass =
  "btn control-compact border border-accent-200 bg-accent-50 text-accent-800 hover:border-accent-300 hover:bg-accent-100 active:bg-accent-200/70 gap-1.5";

function ChairWorkspaceLink({
  href,
  label,
}: {
  href: string;
  label: string;
}) {
  return (
    <a className={chairLinkClass} href={href}>
      <span>{label}</span>
      <svg
        aria-hidden="true"
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.75"
        strokeLinecap="round"
        strokeLinejoin="round"
        className="h-3.5 w-3.5 shrink-0 rtl:scale-x-[-1]"
      >
        <path d="M3.5 8h9" />
        <path d="M8.75 4.25 12.5 8l-3.75 3.75" />
      </svg>
    </a>
  );
}

/** The agenda shares dates, not write authority. Each private detail keeps its own
 * retained controller and opens only after a deliberate participant action.
 * Native chair links match the detail reader and restart dashboard fragment arrival. */
export function TutorSchedule({
  active,
  departed = false,
  interviewsEnabled,
  meetingsEnabled,
  compact = false,
  hasInterviewsTab = false,
  now: initialNow,
}: {
  active: boolean;
  /** True when the account has a confirmed SchoolDeparture (server blocks current session planning). */
  departed?: boolean;
  interviewsEnabled: boolean;
  meetingsEnabled: boolean;
  now: Date;
  compact?: boolean;
  /** When true, `/schedule#tutor-interviews` is owned by the unified Interviews tab rather than a Schedule modal. */
  hasInterviewsTab?: boolean;
}) {
  const t = useTranslations("unifiedSchedule");
  const eventText = useTranslations("agendaEvents");
  const format = useFormatter();
  const canParticipate = active && !departed;
  const [now, setNow] = useState(initialNow);
  useVisibilityAwareInterval(() => setNow(new Date()), 30_000, true);
  const [view, setView] = useState<ScheduleView>("upcoming");
  const [pagedUpcomingInterviews, setPagedUpcomingInterviews] = useState(false);
  const [pagedUpcomingMeetings, setPagedUpcomingMeetings] = useState(false);
  const useInfiniteInterviews =
    view !== "upcoming" || pagedUpcomingInterviews;
  const useInfiniteMeetings = view !== "upcoming" || pagedUpcomingMeetings;
  const interviewEvents = api.personalSchedule.interviews.useInfiniteQuery(
    { view, includeSummary: false },
    {
      enabled: canParticipate && interviewsEnabled && useInfiniteInterviews,
      refetchInterval: false,
      getNextPageParam: (page) => page.pageInfo.nextCursor ?? undefined,
    },
  );
  const meetingEvents = api.personalSchedule.meetings.useInfiniteQuery(
    { view, includeSummary: false },
    {
      enabled: canParticipate && meetingsEnabled && useInfiniteMeetings,
      refetchInterval: false,
      getNextPageParam: (page) => page.pageInfo.nextCursor ?? undefined,
    },
  );
  const interviews = api.personalSchedule.interviews.useQuery(undefined, {
    enabled: canParticipate && interviewsEnabled,
    refetchInterval: false,
  });
  const meetings = api.personalSchedule.meetings.useQuery(undefined, {
    enabled: canParticipate && meetingsEnabled,
    refetchInterval: false,
  });
  const interviewSummaryDenied = useSessionAccessDenied(interviews);
  const interviewEventsDenied = useSessionAccessDenied(interviewEvents);
  const meetingSummaryDenied = useSessionAccessDenied(meetings);
  const meetingEventsDenied = useSessionAccessDenied(meetingEvents);
  const interviewsDenied = interviewSummaryDenied || interviewEventsDenied;
  const meetingsDenied = meetingSummaryDenied || meetingEventsDenied;
  useSchedulePollSync({
    role: "tutor",
    includeRecurringSchedule: true,
    includeInterviews: canParticipate && interviewsEnabled && !interviewsDenied,
    includeMeetings: canParticipate && meetingsEnabled && !meetingsDenied,
    enabled: canParticipate,
    suppressInterviews: interviewsDenied,
    suppressMeetings: meetingsDenied,
  });
  const [interviewId, setInterviewId] = useState<string | null>(null);
  const [allInterviews, setAllInterviews] = useState(false);
  const [meetingId, setMeetingId] = useState<string | null>(null);
  const [allMeetings, setAllMeetings] = useState(false);
  useEffect(() => {
    if (!compact || !canParticipate) return;
    const arrive = () => {
      if (document.querySelector("dialog[open]")) return;
      const hash = window.location.hash;
      if (
        interviewsEnabled &&
        !interviewsDenied &&
        (hash === "#tutor-appointments" ||
          (!hasInterviewsTab &&
            ["/dashboard", "/schedule"].includes(window.location.pathname) &&
            hash === "#tutor-interviews"))
      ) {
        setInterviewId(null);
        setAllInterviews(true);
      }
      if (meetingsEnabled && !meetingsDenied && hash === "#tutor-meetings") {
        setMeetingId(null);
        setAllMeetings(true);
      }
    };
    arrive();
    window.addEventListener("hashchange", arrive);
    return () => window.removeEventListener("hashchange", arrive);
  }, [
    compact,
    canParticipate,
    hasInterviewsTab,
    interviewsEnabled,
    meetingsEnabled,
    interviewsDenied,
    meetingsDenied,
  ]);
  const [mountedOwners, setMountedOwners] = useState({
    interviews: canParticipate && interviewsEnabled,
    meetings: canParticipate && meetingsEnabled,
  });
  // Retain each owner once admitted, including through feature revocation, so
  // in-flight writes and drafts survive while its private DOM is concealed.
  if (
    (canParticipate && interviewsEnabled && !mountedOwners.interviews) ||
    (canParticipate && meetingsEnabled && !mountedOwners.meetings)
  ) {
    setMountedOwners({
      interviews:
        mountedOwners.interviews || (canParticipate && interviewsEnabled),
      meetings: mountedOwners.meetings || (canParticipate && meetingsEnabled),
    });
  }
  const interviewRows =
    active && interviewsEnabled && !interviewsDenied
      ? interviews.data
      : undefined;
  const meetingRows =
    active && meetingsEnabled && !meetingsDenied ? meetings.data : undefined;
  const meetingCutoffMinutes =
    meetingRows?.excuseCutoffMinutes ?? MEETING_EXCUSE_CUTOFF_MINUTES;
  const meetingCutoffBoundaries = useMemo(
    () =>
      (meetingRows?.actionableTasks ?? []).map(
        (row) =>
          new Date(row.startsAt).getTime() - meetingCutoffMinutes * 60_000 + 1,
      ),
    [meetingRows, meetingCutoffMinutes],
  );
  const meetingNowMs = useServerBoundaryClock(
    meetingRows?.serverNow?.getTime(),
    meetingCutoffBoundaries,
  );
  const activeMeetingTasks = useMemo(() => {
    const tasks = meetingRows?.actionableTasks ?? [];
    if (meetingNowMs === undefined) return tasks;
    const current = new Date(meetingNowMs);
    return tasks.filter((row) =>
      canExcusePersonalMeeting(
        new Date(row.startsAt),
        current,
        meetingCutoffMinutes,
      ),
    );
  }, [meetingRows, meetingNowMs, meetingCutoffMinutes]);
  const datedInterviews =
    active && interviewsEnabled && !interviewsDenied
      ? useInfiniteInterviews
        ? (interviewEvents.data?.pages.flatMap((page) => page.appointments) ??
          [])
        : (interviewRows?.appointments ?? [])
      : [];
  const datedMeetings =
    active && meetingsEnabled && !meetingsDenied
      ? useInfiniteMeetings
        ? (meetingEvents.data?.pages.flatMap((page) => page.appointments) ?? [])
        : (meetingRows?.appointments ?? [])
      : [];
  const activeInterviewEvents = useInfiniteInterviews
    ? interviewEvents
    : interviews;
  const activeMeetingEvents = useInfiniteMeetings ? meetingEvents : meetings;
  const hasMoreInterviews = useInfiniteInterviews
    ? Boolean(interviewEvents.hasNextPage)
    : Boolean(interviewRows?.pageInfo?.nextCursor);
  const hasMoreMeetings = useInfiniteMeetings
    ? Boolean(meetingEvents.hasNextPage)
    : Boolean(meetingRows?.pageInfo?.nextCursor);
  const arrivedHash = useRef<string | null>(null);
  useEffect(() => {
    let frame: number | undefined;
    const arrive = (force = false) => {
      const hash = window.location.hash;
      if (
        (!force && hash === arrivedHash.current) ||
        document.querySelector("dialog[open]")
      )
        return;
      const known =
        !!interviewRows?.appointments.some(
          (row) => hash === `#interview-${row.id}`,
        ) ||
        !!meetingRows?.appointments.some(
          (row) => hash === `#meeting-${row.id}`,
        );
      if (!known) return;
      if (frame !== undefined) window.cancelAnimationFrame(frame);
      frame = window.requestAnimationFrame(() => {
        if (
          window.location.hash === hash &&
          !document.querySelector("dialog[open]")
        ) {
          const target = document.getElementById(hash.slice(1));
          if (target) {
            focusVisibleContext(target);
            arrivedHash.current = hash;
          }
        }
      });
    };
    arrive();
    const changed = () => arrive(true);
    window.addEventListener("hashchange", changed);
    return () => {
      window.removeEventListener("hashchange", changed);
      if (frame !== undefined) window.cancelAnimationFrame(frame);
    };
  }, [interviewRows, meetingRows]);
  const timeText = (date: Date) =>
    format.dateTime(date, {
      weekday: "short",
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
  const events: SupplementalScheduleEvent[] = [
    ...datedInterviews.map((row) => ({
      id: `interview:${row.id}`,
      startsAt: row.interviewAt,
      content: (
        <AgendaEventCard
          id={`interview-${row.id}`}
          kind="interview"
          statusTone={
            row.status === "INTERVIEW" && !row.ownVoteRecorded
              ? "warning"
              : ["PENDING", "INTERVIEW"].includes(row.status)
                ? "neutral"
                : "success"
          }
          title={row.name}
          time={
            <time dateTime={row.interviewAt.toISOString()}>
              {timeText(row.interviewAt)}
            </time>
          }
          details={
            <>
              <p>{row.subjects.join(" / ")}</p>
              <p className="text-xs">{t("endUnknown")}</p>
            </>
          }
          badges={
            <>
              <AgendaBadge>{t(row.isHead ? "chair" : "panelist")}</AgendaBadge>
              {row.status === "INTERVIEW" && !row.ownVoteRecorded ? (
                <AgendaBadge tone="warning">
                  {eventText("needsAction")}
                </AgendaBadge>
              ) : ["PENDING", "INTERVIEW"].includes(row.status) ? (
                <>
                  {row.ownVoteRecorded && (
                    <AgendaBadge>{eventText("voteRecorded")}</AgendaBadge>
                  )}
                  <AgendaBadge>
                    {eventText(
                      row.interviewAt > now ? "upcoming" : "awaitingDecision",
                    )}
                  </AgendaBadge>
                </>
              ) : (
                <AgendaBadge tone="success">
                  {eventText("completed")}
                </AgendaBadge>
              )}
            </>
          }
          actions={
            <>
              <Button
                size="compact"
                onClick={() => {
                  setAllInterviews(false);
                  setInterviewId(row.id);
                }}
              >
                {t("openInterview")}
              </Button>
              {row.isHead && (
                <ChairWorkspaceLink
                  href={
                    compact ? "#chair-interviews" : "/dashboard#chair-interviews"
                  }
                  label={t("openChair")}
                />
              )}
            </>
          }
        >
          {row.status === "INTERVIEW" && !row.ownVoteRecorded && (
            <p className="text-sm text-yellow-900">{eventText("voteNeeded")}</p>
          )}
        </AgendaEventCard>
      ),
    })),
    ...datedMeetings.map((row) => ({
      id: `meeting:${row.id}`,
      startsAt: row.date,
      content: (
        <AgendaEventCard
          id={`meeting-${row.id}`}
          kind="meeting"
          statusTone={
            row.status === "EXCUSED_ABSENT" || (!row.upcoming && row.status)
              ? "success"
              : "neutral"
          }
          title={row.title}
          time={
            <time dateTime={row.date.toISOString()}>{timeText(row.date)}</time>
          }
          details={<p className="text-xs">{t("endUnknown")}</p>}
          badges={
            <>
              {row.status === "EXCUSED_ABSENT" && (
                <AgendaBadge tone="success">{eventText("excused")}</AgendaBadge>
              )}
              <AgendaBadge
                tone={!row.upcoming && row.status ? "success" : "neutral"}
              >
                {eventText(
                  row.upcoming
                    ? "upcoming"
                    : row.status
                      ? "completed"
                      : "awaitingAttendance",
                )}
              </AgendaBadge>
            </>
          }
          actions={
            <Button
              size="compact"
              onClick={() => {
                setAllMeetings(false);
                setMeetingId(row.id);
              }}
            >
              {t("openMeeting")}
            </Button>
          }
        />
      ),
    })),
  ];

  function renderOverview(overview: SessionOverview) {
    const allItems = [
      ...overview.items,
      ...(interviewRows?.appointments ?? []).map((row) => ({
        id: `interview:${row.id}`,
        startsAt: row.interviewAt,
        sortAt: row.interviewAt,
        needsAction: false,
        title: row.name,
        detail: t("interview"),
        action: (
          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="compact"
              onClick={() => {
                setAllInterviews(false);
                setInterviewId(row.id);
              }}
            >
              {t("openInterview")}
            </Button>
            {row.isHead && (
              <ChairWorkspaceLink
                href={
                  compact ? "#chair-interviews" : "/dashboard#chair-interviews"
                }
                label={t("openChair")}
              />
            )}
          </div>
        ),
      })),
      ...(interviewRows?.actionableTasks ?? []).map((row) => ({
        id: `interview:${row.id}`,
        startsAt: row.startsAt,
        sortAt: row.sortAt,
        needsAction: true,
        title: row.name,
        detail: t(`action.${row.action}`),
        action:
          row.action === "completion" ? (
            <a
              href="/admin/applications#interview-records"
              className="link inline-flex min-h-11 items-center lg:min-h-8"
            >
              {t("viewEvent")}
            </a>
          ) : row.action === "vote" ? (
            <Button
              size="compact"
              onClick={() => {
                setAllInterviews(false);
                setInterviewId(row.id);
              }}
            >
              {t("openInterview")}
            </Button>
          ) : row.isHead ? (
            <ChairWorkspaceLink
              href={
                compact ? "#chair-interviews" : "/dashboard#chair-interviews"
              }
              label={t("openChair")}
            />
          ) : (
            <Button
              size="compact"
              onClick={() => {
                setAllInterviews(false);
                setInterviewId(row.id);
              }}
            >
              {t("openInterview")}
            </Button>
          ),
      })),
      ...activeMeetingTasks.map((row) => ({
        id: `meeting:${row.id}`,
        startsAt: row.startsAt,
        sortAt: row.sortAt,
        needsAction: false,
        title: row.title,
        detail: t("action.reviewMeeting"),
        action: (
          <Button
            size="compact"
            onClick={() => {
              setAllMeetings(false);
              setMeetingId(row.id);
            }}
          >
            {t("openMeeting")}
          </Button>
        ),
      })),
    ];
    const previewItems = upcomingPreview(allItems);
    // Un-truncated action items for compact triage so overdue/pending actions are never hidden by slice(0, 3).
    const actionItems = [
      ...new Map(
        allItems
          .filter((item) => item.needsAction)
          .map((item) => [item.id, item]),
      ).values(),
    ].sort(
      (a, b) =>
        b.sortAt.getTime() - a.sortAt.getTime() || a.id.localeCompare(b.id),
    );
    if (compact)
      return (
        // SessionAgenda renders this overview beside the agenda in every read state.
        <div className="mb-6 space-y-3">
          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="compact"
              onClick={overview.openExtra}
              disabled={!overview.canAddExtra}
            >
              {t("addExtra")}
            </Button>
            {active && meetingsEnabled && (
              <Button
                size="compact"
                disabled={meetingsDenied}
                onClick={() => {
                  setMeetingId(null);
                  setAllMeetings(true);
                }}
              >
                {t("meetingWork")}
              </Button>
            )}
          </div>
          {overview.extraSourceUnavailable && (
            <p className="muted text-sm">
              {overview.extraClosedAfterEndDate
                ? t("noExtraAfterPeriodEnd", {
                    date: overview.extraClosedAfterEndDate,
                  })
                : t("noExtraSource")}
            </p>
          )}
          <QueryFeedback
            hasData={!interviewsEnabled || !!interviewRows}
            loading={active && interviewsEnabled && interviews.isLoading}
            error={
              active &&
              interviewsEnabled &&
              (!!interviews.error || interviewsDenied)
            }
            retrying={interviews.isFetching}
            loadingTitle={t("loadingInterviews")}
            errorTitle={t(interviewsDenied ? "denied" : "interviewsFailed")}
            retryLabel={t("retry")}
            onRetry={() => void interviews.refetch()}
          />
          <QueryFeedback
            hasData={!meetingsEnabled || !!meetingRows}
            loading={active && meetingsEnabled && meetings.isLoading}
            error={
              active && meetingsEnabled && (!!meetings.error || meetingsDenied)
            }
            retrying={meetings.isFetching}
            loadingTitle={t("loadingMeetings")}
            errorTitle={t(meetingsDenied ? "denied" : "meetingsFailed")}
            retryLabel={t("retry")}
            onRetry={() => void meetings.refetch()}
          />
          {actionItems.length > 0 && (
            <ul className="divide-y divide-slate-200 rounded-lg border border-slate-200 px-3">
              {actionItems.map((item) => (
                <li
                  key={item.id}
                  className="flex flex-wrap items-center justify-between gap-2 py-2"
                >
                  <div>
                    <p className="font-medium">{item.title}</p>
                    <p className="muted text-sm">{item.detail}</p>
                  </div>
                  {item.action}
                </li>
              ))}
            </ul>
          )}
        </div>
      );
    return (
      <div className="grid gap-4 md:grid-cols-2">
        {active && interviewsEnabled && (
          <section
            id="tutor-interviews"
            tabIndex={-1}
            className="card scroll-mt-6 space-y-3 p-4 sm:p-5"
          >
            <div className="flex flex-wrap items-center justify-between gap-3">
              <h2 className="section-title">{t("interviews")}</h2>
              <Button
                size="compact"
                disabled={interviewsDenied}
                onClick={() => {
                  setInterviewId(null);
                  setAllInterviews(true);
                }}
              >
                {t("interviewWork")}
              </Button>
            </div>
            <QueryFeedback
              hasData={!!interviewRows}
              loading={interviews.isLoading}
              error={!!interviews.error || interviewsDenied}
              retrying={interviews.isFetching}
              loadingTitle={t("loadingInterviews")}
              errorTitle={t(interviewsDenied ? "denied" : "interviewsFailed")}
              retryLabel={t("retry")}
              onRetry={() => void interviews.refetch()}
            />
            {interviewRows && (
              <p className="muted text-sm">
                {t(
                  interviewRows.tasks.length
                    ? "interviewAttention"
                    : "interviewHelp",
                )}
              </p>
            )}
            {interviewRows?.tasks.slice(0, 3).map((row) => (
              <div
                key={row.id}
                className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-200 pt-3"
              >
                <div className="min-w-0 space-y-1 [overflow-wrap:anywhere]">
                  <h3 className="font-semibold">{row.name}</h3>
                  <p className="text-sm">{t(`task.${row.reason}`)}</p>
                  {row.interviewAt && (
                    <p className="muted text-sm">{timeText(row.interviewAt)}</p>
                  )}
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    size="compact"
                    onClick={() => {
                      setAllInterviews(false);
                      setInterviewId(row.id);
                    }}
                  >
                    {t("openInterview")}
                  </Button>
                  {row.isHead && (
                    <ChairWorkspaceLink
                      href={
                        compact
                          ? "#chair-interviews"
                          : "/dashboard#chair-interviews"
                      }
                      label={t("openChair")}
                    />
                  )}
                </div>
              </div>
            ))}
          </section>
        )}
        {active && meetingsEnabled && (
          <section
            id="tutor-meetings"
            tabIndex={-1}
            className="card scroll-mt-6 space-y-3 p-4 sm:p-5"
          >
            <div className="flex flex-wrap items-center justify-between gap-3">
              <h2 className="section-title">{t("meetings")}</h2>
              <Button
                size="compact"
                disabled={meetingsDenied}
                onClick={() => {
                  setMeetingId(null);
                  setAllMeetings(true);
                }}
              >
                {t("meetingWork")}
              </Button>
            </div>
            <p className="muted text-sm">{t("meetingHelp")}</p>
            <QueryFeedback
              hasData={!!meetingRows}
              loading={meetings.isLoading}
              error={!!meetings.error || meetingsDenied}
              retrying={meetings.isFetching}
              loadingTitle={t("loadingMeetings")}
              errorTitle={t(meetingsDenied ? "denied" : "meetingsFailed")}
              retryLabel={t("retry")}
              onRetry={() => void meetings.refetch()}
            />
          </section>
        )}
        <section
          className="card space-y-3 p-4 sm:p-5"
          aria-labelledby="sessions-overview-title"
        >
          <div className="flex flex-wrap items-center justify-between gap-3">
            <h2 id="sessions-overview-title" className="section-title">
              {t("sessions")}
            </h2>
            <Button
              size="compact"
              onClick={overview.openExtra}
              disabled={!overview.canAddExtra}
            >
              {t("addExtra")}
            </Button>
          </div>
          <p className="muted text-sm">{t("sessionsHelp")}</p>
          {overview.extraSourceUnavailable && (
            <p className="muted text-sm">
              {overview.extraClosedAfterEndDate
                ? t("noExtraAfterPeriodEnd", {
                    date: overview.extraClosedAfterEndDate,
                  })
                : t("noExtraSource")}
            </p>
          )}
          <a
            href={compact ? "#tutor-pairings" : "/dashboard#tutor-pairings"}
            className="link inline-flex min-h-11 items-center lg:min-h-8"
          >
            {t("openPairings")}
          </a>
        </section>
        <section
          className="card space-y-3 p-4 sm:p-5"
          aria-labelledby="upcoming-overview-title"
        >
          <h2 id="upcoming-overview-title" className="section-title">
            {t("upcoming")}
          </h2>
          <p className="muted text-sm">{t("upcomingHelp")}</p>
          {!previewItems.length && (
            <p className="muted text-sm">{t("nothingUpcoming")}</p>
          )}
          {previewItems.map((item) => (
            <div
              key={item.id}
              className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-200 pt-3"
            >
              <div className="min-w-0 space-y-1 [overflow-wrap:anywhere]">
                <h3 className="font-semibold">{item.title}</h3>
                <p className="text-sm">{item.detail}</p>
                {item.startsAt && (
                  <p className="muted text-sm">{timeText(item.startsAt)}</p>
                )}
              </div>
              {item.action}
            </div>
          ))}
        </section>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {!departed && (
        <>
          <div id="attendance" tabIndex={-1} className="scroll-mt-6">
            <SessionAgenda
              role="tutor"
              pollManaged
              heading={t("agenda")}
              supplementalEvents={events}
              view={view}
              onViewChange={setView}
              renderOverview={renderOverview}
              pagination={
                <div className="space-y-2">
                  {active && interviewsEnabled && (
                    <>
                      <QueryFeedback
                        hasData={
                          !!activeInterviewEvents.data && !interviewsDenied
                        }
                        loading={activeInterviewEvents.isLoading}
                        error={
                          !!activeInterviewEvents.error || interviewsDenied
                        }
                        retrying={activeInterviewEvents.isFetching}
                        loadingTitle={t("loadingInterviews")}
                        errorTitle={t(
                          interviewsDenied ? "denied" : "interviewsFailed",
                        )}
                        retryLabel={t("retry")}
                        onRetry={() => void activeInterviewEvents.refetch()}
                      />
                      {hasMoreInterviews && !interviewsDenied && (
                        <Button
                          size="compact"
                          disabled={activeInterviewEvents.isFetching}
                          onClick={() => {
                            if (!useInfiniteInterviews) {
                              setPagedUpcomingInterviews(true);
                            } else {
                              void interviewEvents.fetchNextPage();
                            }
                          }}
                        >
                          {t("moreInterviews")}
                        </Button>
                      )}
                    </>
                  )}
                  {active && meetingsEnabled && (
                    <>
                      <QueryFeedback
                        hasData={!!activeMeetingEvents.data && !meetingsDenied}
                        loading={activeMeetingEvents.isLoading}
                        error={!!activeMeetingEvents.error || meetingsDenied}
                        retrying={activeMeetingEvents.isFetching}
                        loadingTitle={t("loadingMeetings")}
                        errorTitle={t(
                          meetingsDenied ? "denied" : "meetingsFailed",
                        )}
                        retryLabel={t("retry")}
                        onRetry={() => void activeMeetingEvents.refetch()}
                      />
                      {hasMoreMeetings && !meetingsDenied && (
                        <Button
                          size="compact"
                          disabled={activeMeetingEvents.isFetching}
                          onClick={() => {
                            if (!useInfiniteMeetings) {
                              setPagedUpcomingMeetings(true);
                            } else {
                              void meetingEvents.fetchNextPage();
                            }
                          }}
                        >
                          {t("moreMeetings")}
                        </Button>
                      )}
                    </>
                  )}
                </div>
              }
            />
          </div>
          <p className="muted text-sm">{t("calendarScope")}</p>
        </>
      )}
      {mountedOwners.interviews && (
        <ScheduleInterviewDetails
          enabled={canParticipate && interviewsEnabled && !interviewsDenied}
          compact={compact}
          applicationId={interviewId}
          showAll={allInterviews}
          onClose={() => {
            setInterviewId(null);
            setAllInterviews(false);
          }}
        />
      )}
      {mountedOwners.meetings && (
        <ScheduleMeetingDetails
          enabled={canParticipate && meetingsEnabled && !meetingsDenied}
          meetingId={meetingId}
          showAll={allMeetings}
          onClose={() => {
            setMeetingId(null);
            setAllMeetings(false);
          }}
        />
      )}
    </div>
  );
}
