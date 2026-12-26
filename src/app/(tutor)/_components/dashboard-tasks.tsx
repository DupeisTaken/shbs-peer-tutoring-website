"use client";

import { useFormatter, useTimeZone, useTranslations } from "next-intl";
import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "~/trpc/react";
import { isOpenInterview } from "~/lib/interview-order";
import { programDateKey } from "~/lib/program-time";
import { DEFAULT_TIME_ZONE } from "~/i18n/config";
import { minToHm } from "~/lib/time";
import { pairingEntries } from "~/lib/pairing-groups";
import { InlineNotice, StatePanel } from "~/app/_components/ui/patterns";
import { Button } from "~/app/_components/ui/button";
import { focusVisibleContext } from "~/app/_components/focus-visible-context";
import { resolveSchoolCalendarDay } from "~/lib/school-calendar";
import { SchoolCalendarDayContext } from "~/app/_components/school-calendar-notice";
import { useVisibilityAwareInterval } from "~/app/_components/use-idle-poll";
import { useSessionAccessDenied } from "~/app/_components/session-view-state";
import { trpcQueryKey } from "~/lib/trpc-query-key";
import Link from "next/link";

const taskTargets = new Set([
  "tutor-activation",
  "tutor-pairings",
  "qualification-requests",
  "tutor-preferences",
  "room-schedule",
  "chair-interviews",
]);
const scheduleTargets = new Set([
  "attendance",
  "session-requests-title",
  "tutor-interviews",
  "tutor-meetings",
]);

/** Summary queries share the feature components' cache. Unknown/failed reads must
 * never look like an empty task list, and inactive accounts get no write shortcuts. */
export function DashboardTasks({
  status,
  interviewsEnabled,
  meetingsEnabled,
  now: initialNow,
  compact = false,
  hasInterviewsTab = false,
}: {
  status: string;
  interviewsEnabled: boolean;
  meetingsEnabled: boolean;
  now: Date;
  compact?: boolean;
  /** Route open-interview tasks directly to the unified Interviews tab when present. */
  hasInterviewsTab?: boolean;
}) {
  const t = useTranslations("tutor.tasks");
  const groupText = useTranslations("pairingGroups");
  const pairingsText = useTranslations("dashboard.pairings");
  const planning = useTranslations("sessionPlanning");
  const scheduleText = useTranslations("tutor.schedulePage");
  const format = useFormatter();
  const timeZone = useTimeZone();
  const [now, setNow] = useState(initialNow);
  useVisibilityAwareInterval(
    () => setNow(new Date()),
    30_000,
    status === "ACTIVE",
  );
  const revealFrame = useRef<number | null>(null);
  const revealTask = useCallback(
    (id: string) => {
      if (
        (!taskTargets.has(id) &&
          !(compact && id === "session-requests-title")) ||
        document.querySelector("dialog[open]")
      )
        return;
      if (revealFrame.current !== null)
        cancelAnimationFrame(revealFrame.current);
      // Keep the anchor's native URL/history behavior; reveal after its default
      // scroll so the measured, possibly wrapped header cannot cover the heading.
      revealFrame.current = requestAnimationFrame(() => {
        revealFrame.current = null;
        if (
          window.location.hash === `#${id}` &&
          !document.querySelector("dialog[open]")
        )
          focusVisibleContext(document.getElementById(id));
      });
    },
    [compact],
  );
  useEffect(() => {
    const revealHash = () => revealTask(window.location.hash.slice(1));
    revealHash();
    window.addEventListener("hashchange", revealHash);
    return () => {
      window.removeEventListener("hashchange", revealHash);
      if (revealFrame.current !== null)
        cancelAnimationFrame(revealFrame.current);
    };
  }, [revealTask]);
  const active = status === "ACTIVE";
  // Share Schedule's agenda key and fingerprint invalidation instead of polling a second reader.
  const agendaInput = {
    role: "tutor" as const,
    includeRecurringSchedule: true,
    compactNotices: true,
    activeCalendarOnly: true,
  };
  const agenda = api.sessionPlanning.agenda.useQuery(agendaInput, {
    enabled: active,
    refetchInterval: false,
  });
  const agendaDenied = useSessionAccessDenied({
    ...agenda,
    denialKey: "dashboard-tasks-agenda",
    queryKey: trpcQueryKey(
      api.sessionPlanning.agenda,
      ["sessionPlanning", "agenda"],
      agendaInput,
    ),
  });
  const schoolTimeZone = agenda.data?.timeZone ?? timeZone ?? DEFAULT_TIME_ZONE;
  const date = programDateKey(now, schoolTimeZone);
  const horizonEnd = new Date(`${date}T00:00:00Z`);
  horizonEnd.setUTCDate(horizonEnd.getUTCDate() + 13);
  const calendarInput = {
    from: date,
    to: horizonEnd.toISOString().slice(0, 10),
  };
  const calendar = api.program.schoolCalendar.useQuery(calendarInput, {
    enabled: active,
    refetchInterval: false,
  });
  const calendarDenied = useSessionAccessDenied({
    ...calendar,
    denialKey: "dashboard-tasks-calendar",
    queryKey: trpcQueryKey(
      api.program.schoolCalendar,
      ["program", "schoolCalendar"],
      calendarInput,
    ),
  });
  const pairings = api.tutor.myPairings.useQuery();
  const pairingsDenied = useSessionAccessDenied({
    ...pairings,
    denialKey: "dashboard-tasks-pairings",
    queryKey: trpcQueryKey(api.tutor.myPairings, ["tutor", "myPairings"]),
  });
  const roster = api.studentWorkflow.tutorRoster.useQuery();
  const rosterDenied = useSessionAccessDenied({
    ...roster,
    denialKey: "dashboard-tasks-roster",
    queryKey: trpcQueryKey(
      api.studentWorkflow.tutorRoster,
      ["studentWorkflow", "tutorRoster"],
    ),
  });
  const removals = api.tutor.myTuteeRemovalRequests.useQuery();
  const removalsDenied = useSessionAccessDenied({
    ...removals,
    denialKey: "dashboard-tasks-removals",
    queryKey: trpcQueryKey(
      api.tutor.myTuteeRemovalRequests,
      ["tutor", "myTuteeRemovalRequests"],
    ),
  });
  const membership = api.tutor.myStatusRequest.useQuery();
  const membershipDenied = useSessionAccessDenied({
    ...membership,
    denialKey: "dashboard-tasks-membership",
    queryKey: trpcQueryKey(
      api.tutor.myStatusRequest,
      ["tutor", "myStatusRequest"],
    ),
  });
  const qualifications = api.qualificationApplication.mine.useQuery();
  const qualificationsDenied = useSessionAccessDenied({
    ...qualifications,
    denialKey: "dashboard-tasks-qualifications",
    queryKey: trpcQueryKey(
      api.qualificationApplication.mine,
      ["qualificationApplication", "mine"],
    ),
  });
  const interviews = api.tutor.myInterviews.useQuery(undefined, {
    enabled: active && interviewsEnabled,
  });
  const interviewsDenied = useSessionAccessDenied({
    ...interviews,
    denialKey: "dashboard-tasks-interviews",
    queryKey: trpcQueryKey(api.tutor.myInterviews, ["tutor", "myInterviews"]),
  });
  const meetings = api.tutor.myMeetings.useQuery(undefined, {
    enabled: active && meetingsEnabled,
  });
  const meetingsDenied = useSessionAccessDenied({
    ...meetings,
    denialKey: "dashboard-tasks-meetings",
    queryKey: trpcQueryKey(api.tutor.myMeetings, ["tutor", "myMeetings"]),
  });
  const anyDenied =
    pairingsDenied ||
    rosterDenied ||
    removalsDenied ||
    membershipDenied ||
    qualificationsDenied ||
    (active && (calendarDenied || agendaDenied)) ||
    (active && interviewsEnabled && interviewsDenied) ||
    (active && meetingsEnabled && meetingsDenied);
  const queries = [
    pairings,
    roster,
    qualifications,
    removals,
    membership,
    ...(active ? [calendar] : []),
    ...(active ? [agenda] : []),
    ...(active && interviewsEnabled ? [interviews] : []),
    ...(active && meetingsEnabled ? [meetings] : []),
  ];
  const schoolDay = resolveSchoolCalendarDay(
    date,
    calendarDenied ? [] : (calendar.data ?? []),
  );
  const entries = pairingEntries(pairingsDenied ? [] : (pairings.data ?? []));
  const agendaCohorts = agendaDenied ? [] : (agenda.data?.cohorts ?? []);
  const agendaRequests = agendaDenied ? [] : (agenda.data?.requests ?? []);
  const agendaSuggestions = agendaDenied ? [] : (agenda.data?.suggestions ?? []);
  // Weekly assignments still own setup/repair tasks. Today's teaching uses only
  // effective dated cohorts, so moved/cancelled originals cannot reappear here.
  const today = agendaCohorts.filter(
    (cohort) =>
      cohort.date === date &&
      !cohort.unavailable &&
      (cohort.status === "SCHEDULED" || cohort.status === "RECORDED"),
  );
  // Shared un-truncated action projection: never derive counts from upcomingPreview().
  const overdueAttendance = active
    ? agendaCohorts.filter(
        (cohort) =>
          !cohort.unavailable &&
          !cohort.tutoringPaused &&
          cohort.status === "SCHEDULED" &&
          cohort.needsAttendance,
      ).length
    : 0;
  const pendingReschedules = active
    ? agendaRequests.filter(
        (request) =>
          (request.status === "PENDING" &&
            request.currentOffer?.myResponse?.state === "PENDING") ||
          request.status === "SPLIT_REQUESTED",
      ).length +
      (agenda.data?.canTutorWrite
        ? agendaSuggestions.filter((suggestion) => {
            const cohort = agendaCohorts.find(
              (item) => item.id === suggestion.cohortId,
            );
            if (!cohort || cohort.unavailable) return false;
            if (cohort.status !== "SCHEDULED" && !cohort.canArrangeException)
              return false;
            if (new Date(cohort.startsAt).getTime() <= now.getTime())
              return false;
            if (
              typeof suggestion.sourceVersion === "number" &&
              suggestion.sourceVersion !== cohort.version
            )
              return false;
            const pausedOnly =
              cohort.pausedTutees?.some(
                (person) => person.id === suggestion.tuteeId,
              ) ?? false;
            return (
              pausedOnly ||
              cohort.tutees.some((person) => person.id === suggestion.tuteeId)
            );
          }).length
        : 0)
    : 0;
  // One valid unscheduled group is one plan, not one task for every subject.
  // Invalid groups get their own repair task rather than an invented appointment.
  const unscheduled = entries.filter(
    (entry) =>
      entry.groupStatus !== "needsRepair" && !entry.primary.scheduleConfirmed,
  ).length;
  const needsRepair = entries.filter(
    (entry) => entry.groupStatus === "needsRepair",
  ).length;
  const reviews = (rosterDenied ? [] : (roster.data ?? [])).filter(
    (r) => r.pending || !r.verified || r.editedAt,
  ).length;
  const pendingQualifications = (
    qualificationsDenied ? [] : (qualifications.data?.requests ?? [])
  ).filter(
    (request) => request.status === "PENDING" || request.status === "INTERVIEW",
  ).length;
  const openInterviews = (
    interviewsDenied ? [] : (interviews.data ?? [])
  ).filter((interview) => !interview.isInvalid && isOpenInterview(interview));
  const visibleRemovals = removalsDenied ? [] : (removals.data ?? []);
  const visibleMeetings = meetingsDenied ? [] : (meetings.data ?? []);
  const visibleMembership = membershipDenied ? null : membership.data;
  const pendingInterviews = openInterviews.length;
  const awaitingMyVote = openInterviews.filter(
    (interview) => interview.status === "INTERVIEW" && interview.myVote === null,
  ).length;
  const readyForDecision = openInterviews.filter(
    (interview) =>
      interview.canChair &&
      interview.status === "INTERVIEW" &&
      !!interview.panel?.length &&
      !!interview.tally &&
      interview.tally.accepts + interview.tally.rejects ===
        interview.panel.length,
  ).length;
  const interviewDetail = [
    ...(awaitingMyVote ? [t("awaitingVoteCount", { count: awaitingMyVote })] : []),
    ...(readyForDecision
      ? [t("readyForDecisionCount", { count: readyForDecision })]
      : []),
  ].join(" · ");
  const links = [
    ...(status === "PENDING"
      ? [{ id: "tutor-activation", label: t("activation") }]
      : []),
    ...(overdueAttendance > 0
      ? [
          {
            id: "attendance",
            label: t("overdueAttendance", { count: overdueAttendance }),
          },
        ]
      : []),
    ...(pendingReschedules > 0
      ? [
          {
            id: "session-requests-title",
            label: t("pendingReschedules", { count: pendingReschedules }),
          },
        ]
      : []),
    ...(unscheduled || needsRepair || reviews || visibleRemovals.length
      ? [
          {
            id: "tutor-pairings",
            label: pairingsText("title"),
            detail: [
              ...(!pairingsDenied && pairings.data
                ? [t("unconfirmedCount", { count: unscheduled })]
                : []),
              ...(needsRepair
                ? [groupText("repairCount", { count: needsRepair })]
                : []),
              ...(!rosterDenied && roster.data
                ? [t("rosterCount", { count: reviews })]
                : []),
              ...(visibleRemovals.length
                ? [t("pendingOptOuts", { count: visibleRemovals.length })]
                : []),
            ].join(" · "),
          },
        ]
      : []),
    ...(active && interviewsEnabled && pendingInterviews
      ? [
          {
            id:
              hasInterviewsTab ||
              (!compact && readyForDecision > 0 && awaitingMyVote === 0)
                ? "chair-interviews"
                : "tutor-interviews",
            label: t("interviews", { count: pendingInterviews }),
            ...(interviewDetail ? { detail: interviewDetail } : {}),
          },
        ]
      : []),
    ...(active && meetingsEnabled && visibleMeetings.length
      ? [
          {
            id: "tutor-meetings",
            label: t("meetings", { count: visibleMeetings.length }),
          },
        ]
      : []),
    ...(pendingQualifications
      ? [
          {
            id: "qualification-requests",
            label: t("qualifications", { count: pendingQualifications }),
          },
        ]
      : []),
  ];
  // Native anchors keep history/modifier behavior; actionable tasks retain measured-header reveal.
  const anchor = (id: string, label: string) =>
    scheduleTargets.has(id) && !compact ? (
      <Link
        className="link inline-flex min-h-11 items-center lg:min-h-8"
        href={`/schedule#${id}`}
      >
        {label}
      </Link>
    ) : (
      <a
        className="link inline-flex min-h-11 items-center lg:min-h-8"
        href={`#${compact && id === "tutor-interviews" ? "tutor-appointments" : id}`}
        onClick={(event) => {
          if (
            event.defaultPrevented ||
            event.button !== 0 ||
            event.metaKey ||
            event.ctrlKey ||
            event.shiftKey ||
            event.altKey
          )
            return;
          document.getElementById(id)?.focus({ preventScroll: true });
          revealTask(id);
        }}
      >
        {label}
      </a>
    );

  return (
    <section
      aria-labelledby="tutor-tasks-heading"
      className="card space-y-3 p-4 sm:p-5"
    >
      <h2 id="tutor-tasks-heading" className="section-title">
        {t("attention")}
      </h2>
      <p className="muted text-sm">
        {t(active ? (compact ? "compactHelp" : "activeHelp") : "readonlyHelp")}
      </p>
      {queries.some((query) => query.data === undefined && !query.error) && (
        <InlineNotice announcement="status">{t("loading")}</InlineNotice>
      )}
      {queries.some((query) => query.error) && (
        <InlineNotice
          tone="error"
          announcement="alert"
          action={
            <Button
              size="compact"
              onClick={() => {
                for (const query of queries)
                  if (query.error) void query.refetch();
              }}
            >
              {t("retry")}
            </Button>
          }
        >
          {t("loadError")}
          {active && !agendaDenied && agenda.data && agenda.error && (
            <p className="mt-1">{planning("refreshFailed")}</p>
          )}
        </InlineNotice>
      )}
      <nav aria-label={t("attention")}>
        {visibleMembership && (
          <Link
            className="btn-secondary btn-sm"
            href="/my-account#tutor-membership"
          >
            {t("membershipPending")}
          </Link>
        )}
        <ul className="divide-y divide-slate-100">
          {links.map((entry) => (
            <li key={entry.id} className="py-1">
              {anchor(entry.id, entry.label)}
              {"detail" in entry && (
                <p className="muted text-sm">{entry.detail}</p>
              )}
            </li>
          ))}
        </ul>
        {!visibleMembership &&
          !links.length &&
          !anyDenied &&
          queries.every(
            (query) => query.data !== undefined && !query.error,
          ) && <p className="muted text-sm">{t("emptyTasks")}</p>}
      </nav>
      {active && !compact && (
        <div className="space-y-3 border-t border-slate-100 pt-3">
          <h3 className="mb-1 font-semibold">
            {t("today", {
              date: format.dateTime(now, {
                dateStyle: "medium",
                timeZone: schoolTimeZone,
              }),
            })}
          </h3>
          <p className="muted mb-1 text-sm">{t("scheduleHelp")}</p>
          <p className="muted text-xs">
            {planning("zone", { timeZone: schoolTimeZone })}
          </p>
          {calendar.data && !calendar.error && (
            <SchoolCalendarDayContext {...schoolDay} />
          )}
          <div>{anchor("attendance", t("attendance"))}</div>
          {agendaDenied && (
            <StatePanel
              kind="denied"
              title={planning("denied")}
              action={
                <Button
                  disabled={agenda.isFetching}
                  onClick={() => void agenda.refetch()}
                >
                  {planning("retry")}
                </Button>
              }
            />
          )}
          {agenda.data && !agenda.error && !agendaDenied && !today.length && (
            <p className="text-sm">{t("noSessions")}</p>
          )}
          {today.length > 0 && (
            <ul className="grid gap-2 sm:grid-cols-2">
              {today.slice(0, 3).map((cohort) => (
                <li
                  key={cohort.id}
                  className="rounded-lg bg-slate-50 p-3 text-sm"
                >
                  <Link
                    className="link inline-flex min-h-11 items-center font-semibold lg:min-h-8"
                    href={`/schedule#session-${cohort.id}`}
                  >
                    {cohort.subjects.join(" + ")}
                  </Link>
                  <p>
                    {minToHm(cohort.startMin)}–{minToHm(cohort.endMin)} ·{" "}
                    {cohort.online
                      ? planning("online")
                      : (cohort.roomName ?? t("noRoom"))}
                  </p>
                  <div className="mt-1 flex flex-wrap gap-1">
                    {cohort.kind === "EXTRA" && (
                      <span className="badge-slate">{planning("extra")}</span>
                    )}
                    {cohort.rescheduled && (
                      <span className="badge-slate">
                        {planning("rescheduled")}
                      </span>
                    )}
                    {cohort.status === "RECORDED" && (
                      <span className="badge-slate">
                        {planning("recorded")}
                      </span>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          )}
          <div>
            <Link
              className="link inline-flex min-h-11 items-center lg:min-h-8"
              href="/schedule"
            >
              {scheduleText("openSchedule")}
            </Link>
          </div>
        </div>
      )}
    </section>
  );
}
