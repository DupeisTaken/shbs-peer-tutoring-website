"use client";

import { useEffect, useId, useMemo, useRef, useState } from "react";
import {
  useFormatter,
  useLocale,
  useTimeZone,
  useTranslations,
} from "next-intl";
import { api } from "~/trpc/react";
import { DEFAULT_TIME_ZONE } from "~/i18n/config";
import { programDateKey } from "~/lib/program-time";
import { schoolCalendarHashDate } from "~/lib/notification-navigation";
import { resolveSchoolCalendarDay } from "~/lib/school-calendar";
import {
  partitionScheduleNotices,
  selectUrgentScheduleNotice,
  type ScheduleNoticeItem,
} from "~/lib/schedule-notices";
import { formatWeekday } from "~/lib/time";
import { useSessionAccessDenied } from "./session-view-state";
import { Button } from "./ui/button";
import { InlineNotice, StatePanel } from "./ui/patterns";
import { QueryFeedback } from "./ui/query-feedback";
import { useVisibilityAwareInterval } from "./use-idle-poll";
import { focusVisibleContext } from "./focus-visible-context";
import { SchoolCalendarDayContext } from "./school-calendar-notice";

function CompactDateRange({
  from,
  to,
  includeYear = false,
  includeWeekday = false,
}: {
  from: string;
  to: string;
  includeYear?: boolean;
  includeWeekday?: boolean;
}) {
  const format = useFormatter();
  const sameYear = from.slice(0, 4) === to.slice(0, 4);
  const singleDay = from === to;
  const startDate = new Date(`${from}T00:00:00Z`);

  if (singleDay) {
    return (
      <time dateTime={from}>
        {format.dateTime(startDate, {
          ...(includeWeekday ? { weekday: "short" } : {}),
          month: "short",
          day: "numeric",
          ...(includeYear ? { year: "numeric" } : {}),
          timeZone: "UTC",
        })}
      </time>
    );
  }

  const endDate = new Date(`${to}T00:00:00Z`);
  return (
    <time dateTime={`${from}/${to}`}>
      {format.dateTimeRange(startDate, endDate, {
        month: "short",
        day: "numeric",
        ...(includeYear || !sameYear ? { year: "numeric" } : {}),
        timeZone: "UTC",
      })}
    </time>
  );
}

/**
 * Compact 1-2 line summary strip rendered immediately above the participant
 * agenda ONLY when a scheduling-impact change (closure, tutoring pause, or
 * timetable swap) is active today or starts within 7 days. Reuses the exact
 * TanStack Query keys as `ScheduleNotices` so zero extra fetches occur.
 */
export function UrgentScheduleNoticeStrip() {
  const t = useTranslations("scheduleNotices");
  const schoolText = useTranslations("schoolCalendar");
  const locale = useLocale();
  const timeZone = useTimeZone() ?? DEFAULT_TIME_ZONE;
  const [now, setNow] = useState(() => new Date());

  useVisibilityAwareInterval(() => setNow(new Date()), 60_000, true);

  const today = programDateKey(now, timeZone);
  const last = new Date(`${today}T00:00:00Z`);
  last.setUTCDate(last.getUTCDate() + 13);
  const to = last.toISOString().slice(0, 10);

  const programQuery = api.program.calendar.useQuery();
  const schoolQuery = api.program.schoolCalendar.useQuery(
    { from: today, to },
    { refetchInterval: false },
  );

  const programDenied = useSessionAccessDenied(programQuery);
  const schoolDenied = useSessionAccessDenied(schoolQuery);

  const schoolDays = useMemo(
    () =>
      !schoolDenied
        ? (schoolQuery.data?.filter(
            (day) => day.date >= today && day.date <= to,
          ) ?? [])
        : [],
    [schoolDenied, schoolQuery.data, today, to],
  );

  const programDataKnown = !programDenied && programQuery.data !== undefined;
  const programDays = useMemo(
    () => (programDataKnown ? (programQuery.data ?? []) : []),
    [programDataKnown, programQuery.data],
  );

  const selection = useMemo(() => {
    const { upcoming } = partitionScheduleNotices({
      today,
      programDays,
      schoolDays,
    });
    // Avoid claiming "Thursday sessions run" before program pause data is known.
    const safeUpcoming = programDataKnown
      ? upcoming
      : upcoming.filter((item) => item.kind !== "timetableSwap");
    return selectUrgentScheduleNotice(safeUpcoming, 7);
  }, [today, programDays, schoolDays, programDataKnown]);

  if (!selection) return null;

  const { primary, totalUpcomingCount } = selection;
  const currentYear = today.slice(0, 4);
  const includeYear =
    primary.from.slice(0, 4) !== currentYear ||
    primary.to.slice(0, 4) !== currentYear;

  const eventLabel =
    primary.kind === "closure"
      ? schoolText("noSchool")
      : primary.kind === "programPause"
        ? primary.reason
        : primary.isWeekendMakeUp
          ? t("makeUpDayShort")
          : t("timetableSwapLabel", {
              weekday: formatWeekday(
                primary.effectiveTimetableWeekday,
                locale,
                "long",
              ),
            });

  const consequenceText =
    primary.kind === "timetableSwap" && !primary.pausedByProgram
      ? t("weekdaySessionsRun", {
          weekday: formatWeekday(
            primary.effectiveTimetableWeekday,
            locale,
            "long",
          ),
        })
      : t("urgentPauseSummary");

  const timingLabel = primary.isActive
    ? t("today")
    : primary.daysUntil === 1
      ? t("tomorrow")
      : t("inDays", { count: primary.daysUntil });

  return (
    <aside
      aria-label={t("urgentRegionLabel")}
      className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-accent-200 border-s-[3px] border-s-accent-600 bg-accent-50/60 px-4 py-3"
    >
      <div className="min-w-0 space-y-0.5 [overflow-wrap:anywhere]">
        <p className="text-sm text-slate-900">
          <span className="font-semibold tabular-nums">
            <CompactDateRange
              from={primary.from}
              to={primary.to}
              includeYear={includeYear}
              includeWeekday={primary.from === primary.to}
            />
          </span>
          {" "}
          <span aria-hidden="true" className="text-slate-400">
            ·
          </span>
          {" "}
          <span className="font-semibold">{eventLabel}</span>
          {" "}
          <span aria-hidden="true" className="text-slate-400">
            ·
          </span>
          {" "}
          <span className="text-xs font-medium text-accent-800">
            {timingLabel}
          </span>
        </p>
        <p className="text-xs text-slate-700">{consequenceText}</p>
      </div>
      <a
        href="#school-calendar"
        onClick={(event) => {
          if (
            event.defaultPrevented ||
            event.metaKey ||
            event.ctrlKey ||
            event.shiftKey ||
            event.altKey ||
            event.button !== 0
          ) {
            return;
          }
          if (window.location.hash === "#school-calendar") {
            event.preventDefault();
            focusVisibleContext(document.getElementById("school-calendar"));
          }
        }}
        className="inline-flex min-h-11 shrink-0 items-center gap-1 text-xs font-semibold text-accent-700 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[color:var(--color-focus-ring)] lg:min-h-8"
      >
        <span>
          {totalUpcomingCount > 1
            ? t("viewAllCount", { count: totalUpcomingCount })
            : t("viewDetails")}
        </span>
        <span aria-hidden="true" className="rtl:scale-x-[-1]">
          →
        </span>
      </a>
    </aside>
  );
}

/**
 * Compact, chronological participant notice card combining active/upcoming
 * school calendar overrides (14-day window) with program tutoring breaks/notices.
 * Preserves independent error/denial boundaries, staff-note privacy, and
 * `#school-calendar/YYYY-MM-DD` notification deep-link arrival.
 */
export function ScheduleNotices() {
  const t = useTranslations("scheduleNotices");
  const programText = useTranslations("programCalendar");
  const schoolText = useTranslations("schoolCalendar");
  const headingId = useId();
  const locale = useLocale();
  const timeZone = useTimeZone() ?? DEFAULT_TIME_ZONE;
  const [now, setNow] = useState(() => new Date());
  const [requestedDate, setRequestedDate] = useState<string | null>(null);
  const [hashReady, setHashReady] = useState(false);
  const [arrivalSequence, setArrivalSequence] = useState(0);
  const context = useRef<HTMLDivElement>(null);
  const arrival = useRef<{ hash: string } | null>(null);

  useEffect(() => {
    let previousHash: string | undefined;
    const readHash = (event?: Event) => {
      const hash = window.location.hash;
      const repeatedNavigation =
        event instanceof HashChangeEvent &&
        event.oldURL === event.newURL &&
        event.newURL === window.location.href;
      if (hash === previousHash && !repeatedNavigation) return;
      previousHash = hash;
      const date = schoolCalendarHashDate(hash);
      arrival.current = date || hash === "#school-calendar" ? { hash } : null;
      if (arrival.current) setArrivalSequence((sequence) => sequence + 1);
      setRequestedDate(date);
      setHashReady(true);
    };
    const cancelReveal = () => {
      arrival.current = null;
    };
    readHash();
    window.addEventListener("hashchange", readHash);
    window.addEventListener("popstate", readHash);
    for (const name of ["wheel", "touchstart", "pointerdown", "keydown"])
      window.addEventListener(name, cancelReveal, {
        capture: true,
        passive: true,
      });
    return () => {
      window.removeEventListener("hashchange", readHash);
      window.removeEventListener("popstate", readHash);
      for (const name of ["wheel", "touchstart", "pointerdown", "keydown"])
        window.removeEventListener(name, cancelReveal, true);
    };
  }, []);

  useVisibilityAwareInterval(() => setNow(new Date()), 60_000, true);

  const today = programDateKey(now, timeZone);
  const from = requestedDate ?? today;
  const last = new Date(`${from}T00:00:00Z`);
  last.setUTCDate(last.getUTCDate() + 13);
  const to = requestedDate ?? last.toISOString().slice(0, 10);

  const programQuery = api.program.calendar.useQuery();
  const schoolQuery = api.program.schoolCalendar.useQuery(
    { from, to },
    { enabled: hashReady, refetchInterval: false },
  );

  const programDenied = useSessionAccessDenied(programQuery);
  const schoolDenied = useSessionAccessDenied(schoolQuery);

  useEffect(() => {
    if (
      !hashReady ||
      schoolDenied ||
      !schoolQuery.isSuccess ||
      schoolQuery.isFetching ||
      schoolQuery.error ||
      schoolQuery.data === undefined
    )
      return;
    const pending = arrival.current;
    const target = context.current;
    if (
      window.location.hash !== pending?.hash ||
      !target?.getClientRects().length
    )
      return;
    arrival.current = null;
    focusVisibleContext(target);
  }, [
    hashReady,
    requestedDate,
    schoolDenied,
    schoolQuery.isSuccess,
    schoolQuery.isFetching,
    schoolQuery.error,
    schoolQuery.data,
    arrivalSequence,
  ]);

  const schoolDays = useMemo(
    () =>
      !schoolDenied && hashReady && !requestedDate
        ? (schoolQuery.data?.filter(
            (day) => day.date >= from && day.date <= to,
          ) ?? [])
        : [],
    [schoolDenied, hashReady, requestedDate, schoolQuery.data, from, to],
  );

  const programDays = useMemo(
    () => (!programDenied ? (programQuery.data ?? []) : []),
    [programDenied, programQuery.data],
  );

  const { upcoming, past } = useMemo(
    () =>
      partitionScheduleNotices({
        today,
        programDays,
        schoolDays,
      }),
    [today, programDays, schoolDays],
  );

  const requestedDays =
    !schoolDenied && hashReady && requestedDate
      ? (schoolQuery.data?.filter(
          (day) => day.date >= from && day.date <= to,
        ) ?? [])
      : [];

  if (schoolDenied && programDenied) {
    return (
      <div id="school-calendar" tabIndex={-1} ref={context}>
        <StatePanel
          kind="denied"
          title={schoolText("denied")}
          action={
            <Button
              onClick={() => {
                void schoolQuery.refetch();
                void programQuery.refetch();
              }}
            >
              {schoolText("refresh")}
            </Button>
          }
        />
      </div>
    );
  }

  const hasSchoolLoading =
    !schoolDenied && (!hashReady || schoolQuery.data === undefined);
  const hasErrors =
    (!programDenied && !!programQuery.error) ||
    (!schoolDenied && !!schoolQuery.error);
  const hasContent =
    upcoming.length > 0 ||
    past.length > 0 ||
    Boolean(hashReady && requestedDate && !schoolDenied) ||
    hasErrors ||
    schoolDenied ||
    programDenied ||
    hasSchoolLoading;

  if (!hasContent) {
    return <div id="school-calendar" tabIndex={-1} ref={context} />;
  }

  const hasBreakOrClosure = upcoming.some(
    (item) =>
      item.kind === "closure" ||
      item.kind === "programPause" ||
      (item.kind === "timetableSwap" && item.pausedByProgram),
  );
  const hasLaterProgramNotice =
    !requestedDate &&
    upcoming.some(
      (item) =>
        (item.kind === "programPause" || item.kind === "programNotice") &&
        item.from > to,
    );
  const currentYear = today.slice(0, 4);

  const renderRowCells = (item: ScheduleNoticeItem) => {
    switch (item.kind) {
      case "closure":
        return {
          event: (
            <span className="font-semibold text-slate-900">
              {schoolText("noSchool")}
            </span>
          ),
          impact: t("regularPaused"),
        };
      case "timetableSwap": {
        const targetWeekday = formatWeekday(
          item.effectiveTimetableWeekday,
          locale,
          "long",
        );
        const pauseInfoKnown = !programDenied && programQuery.data !== undefined;
        return {
          event: (
            <span className="font-semibold text-slate-900">
              {item.isWeekendMakeUp
                ? t("makeUpDayShort")
                : t("timetableSwapLabel", { weekday: targetWeekday })}
            </span>
          ),
          impact: item.pausedByProgram
            ? t("regularPaused")
            : pauseInfoKnown
              ? t("weekdaySessionsRun", { weekday: targetWeekday })
              : "",
        };
      }
      case "programPause":
        return {
          event: (
            <span className="font-semibold [overflow-wrap:anywhere] text-slate-900">
              {item.reason}
            </span>
          ),
          impact: t("regularPaused"),
        };
      case "programNotice":
        return {
          event: (
            <span className="font-semibold [overflow-wrap:anywhere] text-slate-900">
              {item.reason}
            </span>
          ),
          impact: programText("noticeEffect"),
        };
    }
  };

  return (
    <div
      id="school-calendar"
      tabIndex={-1}
      ref={context}
      className="scroll-mt-6 space-y-3"
    >
      {schoolDenied && (
        <StatePanel
          kind="denied"
          title={schoolText("denied")}
          action={
            <Button onClick={() => void schoolQuery.refetch()}>
              {schoolText("refresh")}
            </Button>
          }
        />
      )}

      {!schoolDenied && (
        <QueryFeedback
          hasData={hashReady && schoolQuery.data !== undefined}
          loading={hasSchoolLoading}
          error={!!schoolQuery.error}
          retrying={schoolQuery.isFetching}
          loadingTitle={schoolText("loading")}
          errorTitle={schoolText("noticeLoadFailed")}
          retryLabel={schoolText("refresh")}
          onRetry={() => void schoolQuery.refetch()}
        />
      )}

      {programDenied && (
        <StatePanel
          kind="denied"
          title={programText("denied")}
          action={
            <Button onClick={() => void programQuery.refetch()}>
              {programText("refresh")}
            </Button>
          }
        />
      )}

      {!programDenied && programQuery.error && (
        <InlineNotice
          tone="error"
          announcement="alert"
          action={
            <Button onClick={() => void programQuery.refetch()}>
              {programText("refresh")}
            </Button>
          }
        >
          {programText("loadFailed")}
        </InlineNotice>
      )}

      {!schoolDenied && hashReady && requestedDate && (
        <div className="space-y-3">
          <a
            className="btn-secondary control-standard inline-flex items-center"
            href="#school-calendar"
          >
            {schoolText("viewUpcoming")}
          </a>
          {schoolQuery.data !== undefined && (
            <InlineNotice tone="info">
              <p className="mb-2 font-semibold">
                {schoolText("requestedDateTitle")}
              </p>
              <SchoolCalendarDayContext
                {...resolveSchoolCalendarDay(requestedDate, schoolQuery.data)}
              />
              {!requestedDays.length && (
                <p className="mt-2 text-sm">{schoolText("defaultCalendar")}</p>
              )}
              {!schoolQuery.error && !schoolQuery.isFetching && (
                <p className="mt-2 text-sm">{schoolText("currentCalendar")}</p>
              )}
            </InlineNotice>
          )}
        </div>
      )}

      {(upcoming.length > 0 || past.length > 0) && (
        <section
          aria-labelledby={headingId}
          className="card overflow-hidden"
        >
          <div className="flex flex-wrap items-baseline justify-between gap-2 border-b border-slate-100 px-4 py-3 sm:px-5">
            <h2 id={headingId} className="section-title">
              {t("title")}
            </h2>
            {hasLaterProgramNotice && (
              <span className="text-xs text-slate-600">
                {t("coverageFootnote")}
              </span>
            )}
          </div>

          {upcoming.length > 0 ? (
            <ul className="divide-y divide-slate-100">
              {upcoming.map((item) => {
                const { event, impact } = renderRowCells(item);
                const showYear =
                  item.from.slice(0, 4) !== currentYear &&
                  item.to.slice(0, 4) !== currentYear;
                const relativeTag = item.isActive
                  ? t("today")
                  : item.daysUntil === 1
                    ? t("tomorrow")
                    : null;

                return (
                  <li
                    key={item.id}
                    className={`grid gap-1 px-4 py-2.5 text-sm sm:grid-cols-[11.5rem_1fr_auto] sm:items-center sm:gap-4 sm:px-5 ${
                      item.isActive ? "bg-accent-50/50" : "bg-white"
                    }`}
                  >
                    <div className="flex flex-wrap items-center gap-x-1.5 font-medium text-slate-900 tabular-nums">
                      <CompactDateRange
                        from={item.from}
                        to={item.to}
                        includeYear={showYear}
                        includeWeekday
                      />
                      {relativeTag && (
                        <span className="text-xs font-semibold text-accent-700">
                          · {relativeTag}
                        </span>
                      )}
                    </div>
                    <div className="min-w-0">{event}</div>
                    <div className="text-xs text-slate-600 sm:text-right sm:text-sm">
                      {impact}
                    </div>
                  </li>
                );
              })}
            </ul>
          ) : (
            <p className="muted px-4 py-3 text-sm sm:px-5">
              {t("noUpcoming")}
            </p>
          )}

          {(hasBreakOrClosure || past.length > 0) && (
            <div className="border-t border-slate-100 px-4 py-2.5 sm:px-5">
              {hasBreakOrClosure && (
                <p className="text-xs text-slate-600">{t("exceptionNote")}</p>
              )}
              {past.length > 0 && (
                <details className={hasBreakOrClosure ? "mt-2" : ""}>
                  <summary className="inline-flex min-h-11 cursor-pointer list-none items-center gap-1.5 text-xs font-medium text-slate-600 select-none hover:text-slate-900 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[color:var(--color-focus-ring)] lg:min-h-7 [&::-webkit-details-marker]:hidden">
                    <svg
                      aria-hidden="true"
                      viewBox="0 0 16 16"
                      fill="currentColor"
                      className="h-3 w-3 shrink-0 transition-transform duration-150 [[open]>&]:rotate-90"
                    >
                      <path d="M6 3.75 11.25 8 6 12.25V3.75Z" />
                    </svg>
                    <span>{t("pastNotices", { count: past.length })}</span>
                  </summary>
                  <ul className="mt-1.5 divide-y divide-slate-100 border-t border-slate-100">
                    {past.map((item) => (
                      <li
                        key={item.id}
                        className="grid gap-0.5 py-2 text-xs text-slate-600 sm:grid-cols-[11.5rem_1fr_auto] sm:items-center sm:gap-4"
                      >
                        <span className="tabular-nums">
                          <CompactDateRange
                            from={item.from}
                            to={item.to}
                            includeYear
                          />
                        </span>
                        <span className="[overflow-wrap:anywhere] text-slate-800">
                          {item.reason}
                        </span>
                        <span className="sm:text-right">
                          {item.isPause
                            ? t("regularPaused")
                            : programText("noticeEffect")}
                        </span>
                      </li>
                    ))}
                  </ul>
                </details>
              )}
            </div>
          )}
        </section>
      )}
    </div>
  );
}
