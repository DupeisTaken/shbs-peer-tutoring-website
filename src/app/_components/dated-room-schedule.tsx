"use client";

import { useContext, useEffect, useMemo, useRef, useState } from "react";
import { QueryClientContext } from "@tanstack/react-query";
import {
  useFormatter,
  useLocale,
  useTimeZone,
  useTranslations,
} from "next-intl";
import { api } from "~/trpc/react";
import { trpcProcedureKey, trpcQueryKey } from "~/lib/trpc-query-key";
import { DEFAULT_TIME_ZONE } from "~/i18n/config";
import { programDateKey } from "~/lib/program-time";
import { addPlanningDays } from "~/lib/session-planning";
import {
  computeTimelineBounds,
  weekRangeForDate,
  type DatedRoomEvent,
  type DatedRoomScheduleDay,
} from "~/lib/dated-room-schedule";
import { formatWeekday, minToHm } from "~/lib/time";
import { useSessionAccessDenied } from "./session-view-state";
import { useVisibilityAwareInterval } from "./use-idle-poll";
import { useWorkspacePanelVisible } from "./use-schedule-poll-sync";
import { Button, ChoiceButton } from "./ui/button";
import { InlineNotice, StatePanel } from "./ui/patterns";
import {
  DayExceptionLine,
  EventBlockContent,
  HOUR_HEIGHT_PX,
  RoomScheduleFooter,
  TimelineColumn,
  dayExceptionBrief,
  eventDetailSummary,
  eventSurfaceClasses,
} from "./dated-room-schedule-blocks";

export { eventSurfaceClasses } from "./dated-room-schedule-blocks";

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export function parseRoomScheduleHash(hash: string): {
  date: string | null;
  roomId: string | null;
} {
  if (!hash.startsWith("#room-schedule/")) return { date: null, roomId: null };
  const parts = hash.slice("#room-schedule/".length).split("/");
  const rawDate = parts[0] ?? "";
  let rawRoom: string | null = null;
  if (parts[1]) {
    try {
      rawRoom = decodeURIComponent(parts[1]);
    } catch {
      rawRoom = null;
    }
  }
  if (!ISO_DATE_RE.test(rawDate)) return { date: null, roomId: null };
  const parsed = new Date(`${rawDate}T00:00:00Z`);
  if (
    !Number.isFinite(parsed.getTime()) ||
    parsed.toISOString().slice(0, 10) !== rawDate
  ) {
    return { date: null, roomId: null };
  }
  return { date: rawDate, roomId: rawRoom ?? null };
}

export type DatedRoomView = "day" | "week";

/**
 * Resource calendar for active tutors with explicit Day (all rooms) and Week
 * (single room across Mon–Sun) views. Preserves keyboard focus across navigation
 * without displaying stale previous-week occupancy under new dates, and refreshes
 * when the Rooms tab becomes visible again.
 */
export function DatedRoomSchedule({
  view: controlledView,
  onViewChange,
  selectedDate: controlledDate,
  onSelectedDateChange,
  selectedRoomId: controlledRoomId,
  onSelectedRoomIdChange,
  onOpenTemplate,
}: {
  view?: DatedRoomView;
  onViewChange?: (view: DatedRoomView) => void;
  selectedDate?: string;
  onSelectedDateChange?: (date: string) => void;
  selectedRoomId?: string | null;
  onSelectedRoomIdChange?: (roomId: string | null) => void;
  onOpenTemplate?: () => void;
} = {}) {
  const t = useTranslations("datedRoomSchedule");
  const school = useTranslations("schoolCalendar");
  const recovery = useTranslations("managementRecovery");
  const table = useTranslations("tablePatterns");
  const format = useFormatter();
  const locale = useLocale();
  const timeZone = useTimeZone() ?? DEFAULT_TIME_ZONE;
  const panelVisible = useWorkspacePanelVisible();
  const queryClient = useContext(QueryClientContext);
  const [deniedState, setDeniedState] = useState(false);

  const initialToday = programDateKey(new Date(), timeZone);
  const [uncontrolledView, setUncontrolledView] = useState<DatedRoomView>(
    () => {
      if (typeof window !== "undefined") {
        const parsed = parseRoomScheduleHash(window.location.hash);
        if (parsed.roomId) return "week";
      }
      return "day";
    },
  );
  const [uncontrolledDate, setUncontrolledDate] = useState<string>(() => {
    if (typeof window !== "undefined") {
      const parsed = parseRoomScheduleHash(window.location.hash);
      if (parsed.date) return parsed.date;
    }
    return initialToday;
  });
  const [uncontrolledRoomId, setUncontrolledRoomId] = useState<string | null>(
    () => {
      if (typeof window !== "undefined") {
        const parsed = parseRoomScheduleHash(window.location.hash);
        if (parsed.roomId) return parsed.roomId;
      }
      return null;
    },
  );
  const [selectedEventState, setSelectedEventState] = useState<{
    scopeKey: string;
    eventId: string;
  } | null>(null);

  const view = controlledView ?? uncontrolledView;
  const setView = onViewChange ?? setUncontrolledView;
  const selectedDate = controlledDate ?? uncontrolledDate;
  const setSelectedDate = onSelectedDateChange ?? setUncontrolledDate;
  const selectedRoomId =
    controlledRoomId !== undefined ? controlledRoomId : uncontrolledRoomId;
  const setSelectedRoomId = onSelectedRoomIdChange ?? setUncontrolledRoomId;

  useEffect(() => {
    if (controlledView !== undefined) return;
    const onHash = () => {
      const parsed = parseRoomScheduleHash(window.location.hash);
      if (parsed.date) setUncontrolledDate(parsed.date);
      if (parsed.roomId) {
        setUncontrolledRoomId(parsed.roomId);
        setUncontrolledView("week");
      }
    };
    window.addEventListener("hashchange", onHash);
    window.addEventListener("popstate", onHash);
    return () => {
      window.removeEventListener("hashchange", onHash);
      window.removeEventListener("popstate", onHash);
    };
  }, [controlledView]);

  const [knownRooms, setKnownRooms] = useState<{ id: string; name: string }[]>(
    [],
  );

  const week = useMemo(() => weekRangeForDate(selectedDate), [selectedDate]);
  const effectiveWeekRoomId =
    view === "week" && selectedRoomId
      ? knownRooms.length > 0 &&
        !knownRooms.some((room) => room.id === selectedRoomId)
        ? (knownRooms[0]?.id ?? null)
        : selectedRoomId
      : null;
  const queryInput =
    effectiveWeekRoomId
      ? { from: week.from, to: week.to, roomId: effectiveWeekRoomId }
      : { from: week.from, to: week.to };
  const query = api.tutor.datedRoomSchedule.useQuery(queryInput, {
    enabled: !deniedState,
    refetchInterval: false,
  });
  const denied = useSessionAccessDenied({
    ...query,
    denialKey: "dated-room-schedule",
    queryKey: trpcQueryKey(
      api.tutor.datedRoomSchedule,
      ["tutor", "datedRoomSchedule"],
      queryInput,
    ),
  });
  if (deniedState !== denied) setDeniedState(denied);

  if (denied && knownRooms.length > 0) {
    setKnownRooms([]);
  } else if (!denied && query.data?.rooms && query.data.rooms !== knownRooms) {
    setKnownRooms(query.data.rooms);
  }

  useEffect(() => {
    if (!denied || !queryClient) return;
    queryClient.removeQueries({
      queryKey: trpcProcedureKey(api.tutor.datedRoomSchedule, [
        "tutor",
        "datedRoomSchedule",
      ]),
    });
  }, [denied, queryClient]);

  // Refresh live room occupancy when returning to the mounted Rooms tab and
  // periodically while visible so other tutors' bookings & expired holds stay fresh.
  const wasVisibleRef = useRef(panelVisible);
  const { refetch: refetchSchedule, isFetching: isScheduleFetching } = query;
  useEffect(() => {
    if (panelVisible && !wasVisibleRef.current && !denied && !isScheduleFetching) {
      void refetchSchedule({ cancelRefetch: false });
    }
    wasVisibleRef.current = panelVisible;
  }, [panelVisible, denied, isScheduleFetching, refetchSchedule]);

  useVisibilityAwareInterval(
    () => {
      if (!denied && !isScheduleFetching) {
        void refetchSchedule({ cancelRefetch: false });
      }
    },
    60_000,
    panelVisible && !denied,
  );

  const serverToday = query.data?.today ?? initialToday;
  const rooms = useMemo(
    () => (denied ? [] : (query.data?.rooms ?? knownRooms)),
    [denied, query.data?.rooms, knownRooms],
  );
  const activeRoomId =
    selectedRoomId && rooms.some((r) => r.id === selectedRoomId)
      ? selectedRoomId
      : (rooms[0]?.id ?? null);
  const activeRoomName =
    rooms.find((r) => r.id === activeRoomId)?.name ?? t("roomFallback");

  const days = useMemo(() => query.data?.days ?? [], [query.data?.days]);
  const activeDay = useMemo(
    () => days.find((d) => d.date === selectedDate) ?? days[0] ?? null,
    [days, selectedDate],
  );

  const visibleEvents = useMemo(() => {
    if (view === "day") return activeDay?.events ?? [];
    if (!activeRoomId) return [];
    return days.flatMap((d) =>
      d.events.filter((event) => event.roomId === activeRoomId),
    );
  }, [view, activeDay, days, activeRoomId]);

  const selectionScopeKey = `${view}:${selectedDate}:${activeRoomId ?? ""}`;
  const selectedEventId =
    selectedEventState?.scopeKey === selectionScopeKey
      ? selectedEventState.eventId
      : null;

  const selectedEvent = useMemo(
    () =>
      selectedEventId
        ? (visibleEvents.find((event) => event.id === selectedEventId) ?? null)
        : null,
    [visibleEvents, selectedEventId],
  );

  const hasProjectedVisible = useMemo(
    () => visibleEvents.some((event) => event.projected),
    [visibleEvents],
  );

  const selectedTriggerRef = useRef<HTMLButtonElement | null>(null);
  const toggleSelectEvent = (
    event: DatedRoomEvent,
    trigger: HTMLButtonElement,
  ) => {
    selectedTriggerRef.current = trigger;
    setSelectedEventState((prev) =>
      prev?.scopeKey === selectionScopeKey && prev.eventId === event.id
        ? null
        : { scopeKey: selectionScopeKey, eventId: event.id },
    );
  };
  const clearSelectedEvent = () => setSelectedEventState(null);

  const { startHour, endHour } = useMemo(
    () => computeTimelineBounds(visibleEvents),
    [visibleEvents],
  );
  const hours = useMemo(
    () =>
      Array.from({ length: endHour - startHour }, (_, idx) => startHour + idx),
    [startHour, endHour],
  );

  const formatShortDate = (date: string, withYear = false) =>
    format.dateTime(new Date(`${date}T00:00:00Z`), {
      month: "short",
      day: "numeric",
      ...(withYear ? { year: "numeric" } : {}),
      timeZone: "UTC",
    });

  const dayHeading = format.dateTime(new Date(`${selectedDate}T00:00:00Z`), {
    weekday: "long",
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  });
  const weekRangeLabel = format.dateTimeRange(
    new Date(`${week.from}T00:00:00Z`),
    new Date(`${week.to}T00:00:00Z`),
    {
      month: "short",
      day: "numeric",
      ...(week.from.slice(0, 4) !== week.to.slice(0, 4)
        ? { year: "numeric" }
        : {}),
      timeZone: "UTC",
    },
  );
  const temporalHeading =
    view === "day" ? dayHeading : `${activeRoomName} · ${weekRangeLabel}`;

  const isAtCurrentAnchor =
    view === "day"
      ? selectedDate === serverToday
      : week.from === weekRangeForDate(serverToday).from;

  const stepNavigation = (direction: -1 | 1) => {
    const delta = view === "day" ? direction : direction * 7;
    clearSelectedEvent();
    setSelectedDate(addPlanningDays(selectedDate, delta));
  };

  if (denied) {
    return (
      <div className="p-4 sm:p-5">
        <StatePanel
          kind="denied"
          title={recovery("denied", { section: table("schedule") })}
          action={
            <Button
              disabled={query.isFetching}
              onClick={() => void query.refetch()}
            >
              {t("retry")}
            </Button>
          }
        />
      </div>
    );
  }

  return (
    <div aria-busy={query.isFetching}>
      {/* Single calendar toolbar: temporal heading + navigation on left, Day/Week + Room + Template on right */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-200 px-4 py-3 sm:px-5">
        <div className="flex flex-wrap items-center gap-2.5">
          <h2 className="section-title tabular-nums">{temporalHeading}</h2>
          <div className="inline-flex items-center overflow-hidden rounded-lg border border-slate-300 bg-white shadow-2xs">
            <button
              type="button"
              onClick={() => stepNavigation(-1)}
              aria-label={view === "day" ? t("previousDay") : t("previousWeek")}
              className="inline-flex min-h-11 items-center px-2.5 text-sm font-medium text-slate-700 hover:bg-slate-50 focus-visible:z-10 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[color:var(--color-focus-ring)] lg:min-h-8"
            >
              ‹
            </button>
            <button
              type="button"
              disabled={isAtCurrentAnchor}
              onClick={() => {
                clearSelectedEvent();
                setSelectedDate(serverToday);
              }}
              className="inline-flex min-h-11 items-center border-x border-slate-200 px-2.5 text-xs font-medium text-slate-700 hover:bg-slate-50 focus-visible:z-10 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[color:var(--color-focus-ring)] disabled:cursor-default disabled:text-slate-400 lg:min-h-8"
            >
              {view === "day" ? t("today") : t("thisWeek")}
            </button>
            <button
              type="button"
              onClick={() => stepNavigation(1)}
              aria-label={view === "day" ? t("nextDay") : t("nextWeek")}
              className="inline-flex min-h-11 items-center px-2.5 text-sm font-medium text-slate-700 hover:bg-slate-50 focus-visible:z-10 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[color:var(--color-focus-ring)] lg:min-h-8"
            >
              ›
            </button>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div
            role="group"
            aria-label={t("viewModeLabel")}
            className="flex items-center gap-1"
          >
            <ChoiceButton
              selected={view === "day"}
              onClick={() => {
                clearSelectedEvent();
                setView("day");
              }}
            >
              {t("dayViewMode")}
            </ChoiceButton>
            <ChoiceButton
              selected={view === "week"}
              onClick={() => {
                clearSelectedEvent();
                if (!selectedRoomId && rooms[0]) setSelectedRoomId(rooms[0].id);
                setView("week");
              }}
            >
              {t("weekViewMode")}
            </ChoiceButton>
          </div>

          {view === "week" && rooms.length > 0 && activeRoomId && (
            <label className="flex items-center gap-1.5 text-sm">
              <span className="sr-only">{t("roomFilter")}</span>
              <select
                aria-label={t("roomFilter")}
                className="select control-compact field-auto min-w-28"
                value={activeRoomId}
                onChange={(event) => {
                  clearSelectedEvent();
                  setSelectedRoomId(event.target.value);
                }}
              >
                {rooms.map((room) => (
                  <option key={room.id} value={room.id}>
                    {room.name}
                  </option>
                ))}
              </select>
            </label>
          )}

          {onOpenTemplate && (
            <Button size="compact" onClick={onOpenTemplate}>
              {t("templateViewMode")}
            </Button>
          )}
        </div>
      </div>

      {query.error && query.data && (
        <div className="border-b border-slate-200 p-4 sm:px-5">
          <InlineNotice
            tone="error"
            announcement="alert"
            action={
              <Button
                disabled={query.isFetching}
                onClick={() => void query.refetch()}
              >
                {t("retry")}
              </Button>
            }
          >
            {t("loadFailed")}
          </InlineNotice>
        </div>
      )}

      {query.data?.truncated && (
        <div className="border-b border-slate-200 p-4 sm:px-5">
          <InlineNotice tone="warning">{t("truncatedNotice")}</InlineNotice>
        </div>
      )}

      {/* Day view: connected horizontally-scrollable weekday strip */}
      {view === "day" && (
        <div
          role="group"
          aria-label={t("dayPickerLabel")}
          className="flex overflow-x-auto border-b border-slate-200 bg-white sm:grid sm:grid-cols-7 sm:divide-x sm:divide-slate-200/75"
        >
          {week.dates.map((date) => {
            const dayData = days.find((d) => d.date === date);
            const selected = date === selectedDate;
            const isToday = date === serverToday;
            const isNoSchool = dayData !== undefined && !dayData.isSchoolDay;
            const dayNumber = Number(date.slice(8, 10));
            const weekday = new Date(`${date}T00:00:00Z`).getUTCDay() || 7;
            const hasConfirmedSession = Boolean(
              dayData?.events.some(
                (e) =>
                  !e.projected &&
                  e.kind !== "BLOCKED" &&
                  e.kind !== "PENDING_HOLD",
              ),
            );
            const hasProjectedSession = Boolean(
              !hasConfirmedSession &&
                dayData?.events.some(
                  (e) =>
                    e.projected &&
                    e.kind !== "BLOCKED" &&
                    e.kind !== "PENDING_HOLD",
                ),
            );
            const accessibleDate = format.dateTime(
              new Date(`${date}T00:00:00Z`),
              {
                weekday: "long",
                month: "short",
                day: "numeric",
                timeZone: "UTC",
              },
            );
            const dateLabelParts = [
              isToday ? `${accessibleDate} (${t("today")})` : accessibleDate,
            ];
            if (isNoSchool) {
              dateLabelParts.push(school("noSchool"));
            }
            if (hasConfirmedSession) {
              dateLabelParts.push(t("hasBookingsLabel"));
            } else if (hasProjectedSession) {
              dateLabelParts.push(t("hasProjectedBookingsLabel"));
            }
            return (
              <button
                key={date}
                type="button"
                aria-pressed={selected}
                aria-current={isToday ? "date" : undefined}
                aria-label={dateLabelParts.join(" · ")}
                onClick={() => {
                  clearSelectedEvent();
                  setSelectedDate(date);
                }}
                className={`flex min-h-11 min-w-[4.5rem] shrink-0 flex-col items-center justify-center gap-0.5 px-2 py-2 transition-colors focus-visible:z-10 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[color:var(--color-focus-ring)] sm:min-w-0 ${
                  selected
                    ? isNoSchool
                      ? "bg-slate-100 text-slate-900 shadow-[inset_0_-2px_0_var(--action-background)]"
                      : "bg-accent-50/70 text-accent-950 shadow-[inset_0_-2px_0_var(--action-background)]"
                    : isNoSchool
                      ? "bg-slate-100/80 text-slate-600 hover:bg-slate-100"
                      : "bg-white text-slate-800 hover:bg-slate-50"
                }`}
              >
                <span
                  className={`text-[11px] ${
                    isToday
                      ? "font-semibold text-accent-700"
                      : "font-medium text-slate-600"
                  }`}
                >
                  {formatWeekday(weekday, locale)}
                </span>
                <span
                  className={`text-sm leading-6 tabular-nums ${
                    isToday
                      ? "font-bold text-accent-700"
                      : isNoSchool && !selected
                        ? "font-semibold text-slate-600"
                        : "font-semibold text-slate-900"
                  }`}
                >
                  {dayNumber}
                </span>
                <span
                  aria-hidden="true"
                  className={`h-1 w-1 rounded-full ${
                    hasConfirmedSession
                      ? "bg-accent-600"
                      : hasProjectedSession
                        ? "bg-slate-400"
                        : "bg-transparent"
                  }`}
                />
              </button>
            );
          })}
        </div>
      )}

      {view === "day" && activeDay && <DayExceptionLine day={activeDay} />}

      {/* Calendar body: keep toolbar mounted while loading so keyboard focus never drops */}
      {!query.data ? (
        <div className="p-5">
          <StatePanel
            kind={query.error ? "error" : "loading"}
            title={query.error ? t("loadFailed") : t("loading")}
            action={
              query.error ? (
                <Button
                  disabled={query.isFetching}
                  onClick={() => void query.refetch()}
                >
                  {t("retry")}
                </Button>
              ) : undefined
            }
          />
        </div>
      ) : rooms.length === 0 ? (
        <p className="muted p-5 text-sm">{table("noRooms")}</p>
      ) : visibleEvents.length === 0 ? (
        query.data.truncated ? null : (
          <div className="space-y-1.5 p-6 text-center">
            <p className="muted text-sm">
              {view === "day" ? t("noBookingsDay") : t("noBookingsWeek")}
            </p>
            {view === "week" &&
              (() => {
                const notedDays = days
                  .map((d) => ({
                    day: d,
                    brief: dayExceptionBrief(d, t, school, locale),
                  }))
                  .filter(
                    (
                      entry,
                    ): entry is {
                      day: DatedRoomScheduleDay;
                      brief: NonNullable<ReturnType<typeof dayExceptionBrief>>;
                    } => entry.brief !== null,
                  );
                if (notedDays.length === 0) return null;
                return (
                  <p className="text-xs text-slate-600 tabular-nums">
                    {notedDays
                      .map(
                        ({ day, brief }) =>
                          `${formatWeekday(day.civilWeekday, locale)} ${formatShortDate(day.date)}: ${brief.text}`,
                      )
                      .join(" · ")}
                  </p>
                );
              })()}
          </div>
        )
      ) : view === "day" && activeDay ? (
        <>
          {/* Desktop multi-room vertical timeline */}
          <div
            tabIndex={0}
            role="region"
            aria-label={temporalHeading}
            className="hidden max-h-[38rem] overflow-auto focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[color:var(--color-focus-ring)] md:block"
          >
            <div
              className="grid w-max min-w-full"
              style={{
                gridTemplateColumns: `4rem repeat(${rooms.length}, minmax(8.5rem, 1fr))`,
              }}
            >
              <div className="sticky top-0 left-0 z-20 border-r border-b border-slate-200 bg-slate-50 px-2 py-2.5 text-xs font-medium text-slate-600">
                {t("timeColumn")}
              </div>
              {rooms.map((room) => (
                <div
                  key={room.id}
                  className="sticky top-0 z-10 border-r border-b border-slate-200 bg-slate-50 px-3 py-2 text-sm last:border-r-0"
                >
                  <button
                    type="button"
                    onClick={() => {
                      clearSelectedEvent();
                      setSelectedRoomId(room.id);
                      setView("week");
                    }}
                    className="inline-flex min-h-11 items-center font-semibold text-slate-900 hover:text-accent-700 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[color:var(--color-focus-ring)] lg:min-h-0"
                    title={t("focusRoomHint", { room: room.name })}
                  >
                    {room.name}
                  </button>
                </div>
              ))}

              <div
                className="sticky left-0 z-10 border-r border-slate-200 bg-slate-50/95"
                style={{ height: `${hours.length * HOUR_HEIGHT_PX}px` }}
              >
                {hours.map((hour, idx) => (
                  <span
                    key={hour}
                    className="absolute right-2 text-[11px] font-medium text-slate-600 tabular-nums"
                    style={{ top: `${idx * HOUR_HEIGHT_PX + 2}px` }}
                  >
                    {minToHm(hour * 60)}
                  </span>
                ))}
              </div>

              {rooms.map((room) => (
                <div
                  key={room.id}
                  className="border-r border-slate-200 last:border-r-0"
                >
                  <TimelineColumn
                    events={activeDay.events.filter(
                      (event) => event.roomId === room.id,
                    )}
                    startHour={startHour}
                    endHour={endHour}
                    roomName={room.name}
                    dateLabel={dayHeading}
                    noSchool={!activeDay.isSchoolDay}
                    selectedEventId={selectedEventId}
                    onSelectEvent={toggleSelectEvent}
                  />
                </div>
              ))}
            </div>
          </div>

          {/* Mobile per-room chronological list */}
          <div className="divide-y divide-slate-200 md:hidden">
            {rooms.map((room) => {
              const roomEvents = activeDay.events.filter(
                (event) => event.roomId === room.id,
              );
              return (
                <section
                  key={room.id}
                  className={`p-3.5 ${!activeDay.isSchoolDay ? "bg-slate-100/70" : ""}`}
                >
                  <div className="mb-2 flex items-center justify-between gap-2">
                    <h3 className="min-w-0 font-semibold text-slate-900 [overflow-wrap:anywhere]">
                      {room.name}
                    </h3>
                    <button
                      type="button"
                      onClick={() => {
                        clearSelectedEvent();
                        setSelectedRoomId(room.id);
                        setView("week");
                      }}
                      className="link inline-flex min-h-11 shrink-0 items-center text-xs"
                    >
                      {t("viewRoomWeek")}
                    </button>
                  </div>
                  {roomEvents.length === 0 ? (
                    <p className="muted text-xs">{t("noBookingsDay")}</p>
                  ) : (
                    <ul className="space-y-2">
                      {roomEvents.map((event) => {
                        const detail = eventDetailSummary(event, t, {
                          roomName: room.name,
                          dateLabel: dayHeading,
                        });
                        const isSelected = selectedEventId === event.id;
                        return (
                          <li key={event.id}>
                            <button
                              type="button"
                              aria-pressed={isSelected}
                              aria-label={detail.tooltip}
                              onClick={(e) =>
                                toggleSelectEvent(event, e.currentTarget)
                              }
                              className={`block w-full rounded-md border px-2.5 py-2 text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[color:var(--color-focus-ring)] ${
                                isSelected ? "ring-2 ring-accent-500/70" : ""
                              } ${eventSurfaceClasses(event)}`}
                            >
                              <EventBlockContent event={event} />
                            </button>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </section>
              );
            })}
          </div>
        </>
      ) : (
        /* WEEK VIEW: single selected room across Mon–Sun */
        <>
          <div
            tabIndex={0}
            role="region"
            aria-label={temporalHeading}
            className="hidden max-h-[38rem] overflow-auto focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-[color:var(--color-focus-ring)] md:block"
          >
            <div
              className="grid w-max min-w-full"
              style={{
                gridTemplateColumns: "4rem repeat(7, minmax(8.25rem, 1fr))",
              }}
            >
              <div className="sticky top-0 left-0 z-20 border-r border-b border-slate-200 bg-slate-50 px-2 py-2.5 text-xs font-medium text-slate-600">
                {t("timeColumn")}
              </div>
              {days.map((day) => {
                const isToday = day.date === serverToday;
                const isNoSchool = !day.isSchoolDay;
                const exception = dayExceptionBrief(day, t, school, locale);
                return (
                  <div
                    key={day.date}
                    className={`sticky top-0 z-10 border-r border-b border-slate-200 px-2.5 py-2 last:border-r-0 ${
                      isToday
                        ? "bg-accent-50"
                        : isNoSchool
                          ? "bg-slate-100"
                          : "bg-slate-50"
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => {
                        clearSelectedEvent();
                        setSelectedDate(day.date);
                        setView("day");
                      }}
                      className={`inline-flex min-h-11 items-center text-left text-xs font-semibold hover:text-accent-700 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[color:var(--color-focus-ring)] tabular-nums lg:min-h-0 ${
                        isNoSchool && !isToday
                          ? "text-slate-600"
                          : "text-slate-900"
                      }`}
                    >
                      {formatWeekday(day.civilWeekday, locale)}{" "}
                      {formatShortDate(day.date)}
                    </button>
                    {exception && (
                      <p
                        className={`truncate text-[11px] font-medium ${
                          exception.tone === "info"
                            ? "text-sky-800"
                            : exception.tone === "warning"
                              ? "text-amber-800"
                              : "text-slate-600"
                        }`}
                      >
                        {exception.text}
                      </p>
                    )}
                  </div>
                );
              })}

              <div
                className="sticky left-0 z-10 border-r border-slate-200 bg-slate-50/95"
                style={{ height: `${hours.length * HOUR_HEIGHT_PX}px` }}
              >
                {hours.map((hour, idx) => (
                  <span
                    key={hour}
                    className="absolute right-2 text-[11px] font-medium text-slate-600 tabular-nums"
                    style={{ top: `${idx * HOUR_HEIGHT_PX + 2}px` }}
                  >
                    {minToHm(hour * 60)}
                  </span>
                ))}
              </div>

              {days.map((day) => {
                const dayColLabel = `${formatWeekday(day.civilWeekday, locale)} ${formatShortDate(day.date)}`;
                return (
                  <div
                    key={day.date}
                    className="border-r border-slate-200 last:border-r-0"
                  >
                    <TimelineColumn
                      events={day.events.filter(
                        (event) => event.roomId === activeRoomId,
                      )}
                      startHour={startHour}
                      endHour={endHour}
                      roomName={activeRoomName}
                      dateLabel={dayColLabel}
                      noSchool={!day.isSchoolDay}
                      selectedEventId={selectedEventId}
                      onSelectEvent={toggleSelectEvent}
                    />
                  </div>
                );
              })}
            </div>
          </div>

          <div className="divide-y divide-slate-200 md:hidden">
            {days.map((day) => {
              const roomEvents = day.events.filter(
                (event) => event.roomId === activeRoomId,
              );
              const exception = dayExceptionBrief(day, t, school, locale);
              const dayColLabel = `${formatWeekday(day.civilWeekday, locale)} ${formatShortDate(day.date)}`;
              return (
                <section
                  key={day.date}
                  className={`p-3.5 ${!day.isSchoolDay ? "bg-slate-100/70" : ""}`}
                >
                  <div className="mb-2 flex flex-wrap items-baseline justify-between gap-2">
                    <h3
                      className={`text-sm font-semibold tabular-nums ${
                        !day.isSchoolDay ? "text-slate-600" : "text-slate-900"
                      }`}
                    >
                      {dayColLabel}
                    </h3>
                    {exception && (
                      <span
                        className={`text-xs font-medium ${
                          exception.tone === "info"
                            ? "text-sky-800"
                            : exception.tone === "warning"
                              ? "text-amber-800"
                              : "text-slate-600"
                        }`}
                      >
                        {exception.text}
                      </span>
                    )}
                  </div>
                  {roomEvents.length === 0 ? (
                    <p className="muted text-xs">{t("noBookingsDay")}</p>
                  ) : (
                    <ul className="space-y-2">
                      {roomEvents.map((event) => {
                        const detail = eventDetailSummary(event, t, {
                          roomName: activeRoomName,
                          dateLabel: dayColLabel,
                        });
                        const isSelected = selectedEventId === event.id;
                        return (
                          <li key={event.id}>
                            <button
                              type="button"
                              aria-pressed={isSelected}
                              aria-label={detail.tooltip}
                              onClick={(e) =>
                                toggleSelectEvent(event, e.currentTarget)
                              }
                              className={`block w-full rounded-md border px-2.5 py-2 text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[color:var(--color-focus-ring)] ${
                                isSelected ? "ring-2 ring-accent-500/70" : ""
                              } ${eventSurfaceClasses(event)}`}
                            >
                              <EventBlockContent event={event} />
                            </button>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </section>
              );
            })}
          </div>
        </>
      )}

      <RoomScheduleFooter
        selectedEvent={selectedEvent}
        roomLabel={
          (selectedEvent
            ? rooms.find((r) => r.id === selectedEvent.roomId)?.name
            : null) ?? activeRoomName
        }
        dateLabel={
          selectedEvent
            ? format.dateTime(new Date(`${selectedEvent.date}T00:00:00Z`), {
                weekday: "short",
                month: "short",
                day: "numeric",
                timeZone: "UTC",
              })
            : null
        }
        showDateInDetail={view === "week"}
        hasProjected={hasProjectedVisible}
        onClearSelection={() => {
          clearSelectedEvent();
          selectedTriggerRef.current?.focus();
        }}
      />
    </div>
  );
}
