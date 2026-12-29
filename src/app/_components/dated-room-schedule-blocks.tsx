"use client";

import { useMemo } from "react";
import { useLocale, useTranslations } from "next-intl";
import {
  layoutOverlappingEvents,
  type DatedRoomEvent,
  type DatedRoomScheduleDay,
} from "~/lib/dated-room-schedule";
import { formatWeekday, minToHm } from "~/lib/time";

export const HOUR_HEIGHT_PX = 60;

/** Orthogonal event styling: ownership (`isMine`) stays distinct from event type
 * and projected bookings stay visually distinguishable across all 6 accent themes. */
export function eventSurfaceClasses(event: DatedRoomEvent): string {
  if (event.kind === "BLOCKED") {
    return "border-slate-200 bg-[repeating-linear-gradient(-45deg,#f8fafc,#f8fafc_6px,#f1f5f9_6px,#f1f5f9_12px)] text-slate-700";
  }
  if (event.kind === "PENDING_HOLD") {
    return "border-dashed border-amber-300 bg-amber-50/90 text-amber-950";
  }
  if (event.projected) {
    return event.isMine
      ? "border-dashed border-accent-300 border-s-[3px] [border-inline-start-style:solid] border-s-accent-600 bg-accent-50/65 text-accent-950"
      : "border-dashed border-slate-300 bg-slate-50/95 text-slate-800";
  }
  if (event.isMine) {
    return "border-accent-200 border-s-[3px] border-s-accent-600 bg-accent-50 text-accent-950";
  }
  return "border-slate-200 bg-slate-100/90 text-slate-900";
}

export function eventDetailSummary(
  event: DatedRoomEvent,
  t: ReturnType<typeof useTranslations<"datedRoomSchedule">>,
  context?: { roomName?: string; dateLabel?: string },
): {
  title: string;
  timeRange: string;
  tutor: string | null;
  tags: string[];
  tooltip: string;
} {
  const timeRange = `${minToHm(event.startMin)}–${minToHm(event.endMin)}`;
  const contextParts: string[] = [];
  if (context?.roomName) contextParts.push(context.roomName);
  if (context?.dateLabel) contextParts.push(context.dateLabel);

  if (event.kind === "PENDING_HOLD") {
    const title = t("kindPendingHold");
    const tags = event.isMine ? [t("kindYours")] : [];
    return {
      title,
      timeRange,
      tutor: null,
      tags,
      tooltip: [title, ...contextParts, timeRange, ...tags].join(" · "),
    };
  }
  if (event.kind === "BLOCKED") {
    const cleanReason = event.reason?.trim() ?? "";
    const title = cleanReason.length > 0 ? cleanReason : t("kindBlocked");
    const tags = cleanReason.length > 0 ? [t("kindBlocked")] : [];
    return {
      title,
      timeRange,
      tutor: null,
      tags,
      tooltip: [title, ...contextParts, timeRange, ...tags].join(" · "),
    };
  }
  const title = event.subject ?? t("sessionFallback");
  const tags: string[] = [];
  if (event.isMine) tags.push(t("kindYours"));
  if (event.kind === "EXTRA") tags.push(t("kindExtra"));
  if (event.kind === "RESCHEDULED") tags.push(t("kindRescheduled"));
  if (event.projected) tags.push(t("projectedShort"));
  const tutor = event.isMine ? null : event.tutorName;
  const parts = [title, ...contextParts, timeRange];
  if (tutor) parts.push(tutor);
  if (tags.length > 0) parts.push(...tags);
  return {
    title,
    timeRange,
    tutor,
    tags,
    tooltip: parts.join(" · "),
  };
}

/** Clean two-line event block: Line 1 = subject/reason, Line 2 = time (+ tutor). */
export function EventBlockContent({
  event,
  compact = false,
}: {
  event: DatedRoomEvent;
  compact?: boolean;
}) {
  const t = useTranslations("datedRoomSchedule");
  const detail = eventDetailSummary(event, t);
  const secondary = detail.tutor
    ? `${detail.timeRange} · ${detail.tutor}`
    : detail.timeRange;
  const subColor =
    event.kind === "PENDING_HOLD" ? "text-amber-900" : "text-slate-600";

  if (compact) {
    return (
      <span className="block truncate text-[11px] leading-tight font-semibold tabular-nums">
        {detail.title}
        <span className={`font-medium ${subColor}`}> · {detail.timeRange}</span>
      </span>
    );
  }

  return (
    <span className="block min-w-0 leading-snug">
      <span className="block truncate text-xs font-semibold">
        {detail.title}
      </span>
      <span
        className={`block truncate text-[11px] font-medium tabular-nums ${subColor}`}
      >
        {secondary}
      </span>
    </span>
  );
}

/** Proportional vertical hour column for one room or one day. */
export function TimelineColumn({
  events,
  startHour,
  endHour,
  roomName,
  dateLabel,
  noSchool = false,
  selectedEventId,
  onSelectEvent,
}: {
  events: readonly DatedRoomEvent[];
  startHour: number;
  endHour: number;
  roomName?: string;
  dateLabel?: string;
  noSchool?: boolean;
  selectedEventId: string | null;
  onSelectEvent: (event: DatedRoomEvent, trigger: HTMLButtonElement) => void;
}) {
  const t = useTranslations("datedRoomSchedule");
  const positioned = useMemo(() => layoutOverlappingEvents(events), [events]);
  const totalHeight = (endHour - startHour) * HOUR_HEIGHT_PX;
  const hourCount = endHour - startHour;

  return (
    <div
      className={`relative w-full ${noSchool ? "bg-slate-100/80" : ""}`}
      style={{ height: `${totalHeight}px` }}
    >
      {Array.from({ length: hourCount }, (_, idx) => (
        <div key={idx}>
          <div
            className={`pointer-events-none absolute right-0 left-0 border-t ${
              noSchool ? "border-slate-200/85" : "border-slate-200/75"
            }`}
            style={{ top: `${idx * HOUR_HEIGHT_PX}px` }}
          />
          <div
            className={`pointer-events-none absolute right-0 left-0 border-t border-dashed ${
              noSchool ? "border-slate-200/45" : "border-slate-100"
            }`}
            style={{ top: `${idx * HOUR_HEIGHT_PX + HOUR_HEIGHT_PX / 2}px` }}
          />
        </div>
      ))}
      {positioned.map(({ event, column, columnCount }) => {
        const clampedStart = Math.max(event.startMin, startHour * 60);
        const clampedEnd = Math.min(event.endMin, endHour * 60);
        if (clampedEnd <= clampedStart) return null;
        const topPx = ((clampedStart - startHour * 60) / 60) * HOUR_HEIGHT_PX;
        const heightPx = Math.max(
          26,
          ((clampedEnd - clampedStart) / 60) * HOUR_HEIGHT_PX - 3,
        );
        const compact = heightPx < 42;
        const widthPct = 100 / columnCount;
        const leftPct = column * widthPct;
        const detail = eventDetailSummary(event, t, { roomName, dateLabel });
        const isSelected = selectedEventId === event.id;

        return (
          <button
            key={event.id}
            type="button"
            title={detail.tooltip}
            aria-label={detail.tooltip}
            aria-pressed={isSelected}
            onClick={(e) => onSelectEvent(event, e.currentTarget)}
            className={`absolute overflow-hidden rounded-md border text-left transition-shadow focus-visible:z-20 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-[color:var(--color-focus-ring)] ${
              compact ? "flex items-center px-2 py-0.5" : "block px-2.5 py-1.5"
            } ${isSelected ? "z-10 ring-2 ring-accent-500/70" : ""} ${eventSurfaceClasses(event)}`}
            style={{
              top: `${topPx + 1.5}px`,
              height: `${heightPx}px`,
              left: `calc(${leftPct}% + 3px)`,
              width: `calc(${widthPct}% - 6px)`,
            }}
          >
            <EventBlockContent event={event} compact={compact} />
          </button>
        );
      })}
    </div>
  );
}

export function dayExceptionBrief(
  day: DatedRoomScheduleDay,
  t: ReturnType<typeof useTranslations<"datedRoomSchedule">>,
  school: ReturnType<typeof useTranslations<"schoolCalendar">>,
  locale: string,
): { text: string; tone: "neutral" | "info" | "warning" } | null {
  if (!day.isSchoolDay) {
    return { text: school("noSchool"), tone: "neutral" };
  }
  const hasSwap =
    day.effectiveTimetableWeekday !== null &&
    day.effectiveTimetableWeekday !== day.civilWeekday;
  if (day.tutoringPaused && hasSwap) {
    return {
      text: `${t("timetableLabel", {
        weekday: formatWeekday(day.effectiveTimetableWeekday!, locale, "short"),
      })} · ${t("pausedShort")}`,
      tone: "warning",
    };
  }
  if (day.tutoringPaused) {
    return { text: t("pausedShort"), tone: "warning" };
  }
  if (hasSwap) {
    return {
      text: t("timetableLabel", {
        weekday: formatWeekday(day.effectiveTimetableWeekday!, locale, "short"),
      }),
      tone: "info",
    };
  }
  return null;
}

export function DayExceptionLine({ day }: { day: DatedRoomScheduleDay }) {
  const t = useTranslations("datedRoomSchedule");
  const school = useTranslations("schoolCalendar");
  const locale = useLocale();
  if (!day.isSchoolDay) {
    return (
      <p className="border-b border-slate-200 bg-slate-50/70 px-4 py-2 text-xs font-medium text-slate-700 sm:px-5">
        {school("noSchool")} · {t("regularPausedBrief")}
      </p>
    );
  }
  const hasSwap =
    day.effectiveTimetableWeekday !== null &&
    day.effectiveTimetableWeekday !== day.civilWeekday;
  if (day.tutoringPaused && hasSwap) {
    return (
      <p className="border-b border-slate-200 bg-amber-50/60 px-4 py-2 text-xs font-medium text-amber-900 sm:px-5">
        {t("timetableLabel", {
          weekday: formatWeekday(day.effectiveTimetableWeekday!, locale, "long"),
        })}{" "}
        · {t("regularPausedBrief")}
      </p>
    );
  }
  if (day.tutoringPaused) {
    return (
      <p className="border-b border-slate-200 bg-amber-50/60 px-4 py-2 text-xs font-medium text-amber-900 sm:px-5">
        {t("regularPausedBrief")}
      </p>
    );
  }
  if (hasSwap) {
    return (
      <p className="border-b border-slate-200 bg-sky-50/60 px-4 py-2 text-xs font-medium text-sky-900 sm:px-5">
        {t("timetableLabel", {
          weekday: formatWeekday(day.effectiveTimetableWeekday!, locale, "long"),
        })}
      </p>
    );
  }
  return null;
}

export function RoomScheduleFooter({
  selectedEvent,
  roomLabel,
  dateLabel,
  showDateInDetail,
  hasProjected,
  onClearSelection,
}: {
  selectedEvent: DatedRoomEvent | null;
  roomLabel: string;
  dateLabel: string | null;
  showDateInDetail: boolean;
  hasProjected: boolean;
  onClearSelection: () => void;
}) {
  const t = useTranslations("datedRoomSchedule");
  const detail = selectedEvent
    ? eventDetailSummary(selectedEvent, t, {
        roomName: roomLabel,
        dateLabel: dateLabel ?? undefined,
      })
    : null;

  return (
    <>
      {/* Persistent polite live region so screen readers reliably announce selected bookings */}
      <div aria-live="polite" className="sr-only">
        {detail ? detail.tooltip : ""}
      </div>

      {detail && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-200 bg-slate-50/90 px-4 py-2 text-xs text-slate-800 sm:px-5">
          <div className="min-w-0 [overflow-wrap:anywhere]">
            <span className="font-semibold text-slate-900">{detail.title}</span>
            <span className="text-slate-600 tabular-nums">
              {" · "}
              {roomLabel}
              {showDateInDetail && dateLabel ? ` · ${dateLabel}` : ""}
              {" · "}
              {detail.timeRange}
              {detail.tutor ? ` · ${detail.tutor}` : ""}
            </span>
            {detail.tags.length > 0 && (
              <span className="font-medium text-slate-700">
                {" · "}
                {detail.tags.join(" · ")}
              </span>
            )}
          </div>
          <button
            type="button"
            onClick={onClearSelection}
            aria-label={t("closeDetail")}
            className="inline-flex min-h-11 min-w-11 items-center justify-center rounded px-2 text-xs font-medium text-slate-600 hover:bg-slate-200/70 hover:text-slate-900 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[color:var(--color-focus-ring)] lg:min-h-8 lg:min-w-8"
          >
            ×
          </button>
        </div>
      )}

      {/* Quiet minimal footer key */}
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 border-t border-slate-100 px-4 py-2 text-xs text-slate-600 sm:px-5">
        <span className="inline-flex items-center gap-1.5">
          <span className="h-2.5 w-2.5 rounded-xs border-s-2 border-s-accent-600 bg-accent-100" />
          {t("legendYours")}
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span className="h-2.5 w-2.5 rounded-xs border border-slate-300 bg-slate-100" />
          {t("legendRegular")}
        </span>
        {hasProjected && (
          <span className="inline-flex items-center gap-1.5">
            <span className="h-2.5 w-2.5 rounded-xs border border-dashed border-slate-400 bg-slate-50" />
            {t("legendProjected")}
          </span>
        )}
        <span className="inline-flex items-center gap-1.5">
          <span className="h-2.5 w-2.5 rounded-xs border border-dashed border-amber-400 bg-amber-50" />
          {t("legendPending")}
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span className="h-2.5 w-2.5 rounded-xs border border-slate-300 bg-[repeating-linear-gradient(-45deg,#f8fafc,#f8fafc_3px,#e2e8f0_3px,#e2e8f0_6px)]" />
          {t("legendBlocked")}
        </span>
      </div>
    </>
  );
}
