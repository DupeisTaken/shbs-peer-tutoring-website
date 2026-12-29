"use client";

import { useContext, useEffect, useMemo, useState } from "react";
import { QueryClientContext } from "@tanstack/react-query";
import { useFormatter, useLocale, useTranslations } from "next-intl";
import { api } from "~/trpc/react";
import { trpcProcedureKey, trpcQueryKey } from "~/lib/trpc-query-key";
import {
  summarizeAdjacentOccupancy,
  type DatedRoomEvent,
} from "~/lib/dated-room-schedule";
import { formatWeekday, minToHm } from "~/lib/time";
import { ProfileDialog } from "../profile-dialog";
import { useSessionAccessDenied } from "../session-view-state";
import { useVisibilityAwareInterval } from "../use-idle-poll";
import { Button } from "../ui/button";
import { InlineNotice, StatePanel } from "../ui/patterns";
import type { AgendaCohort } from "./types";

type AgendaRow =
  | {
      kind: "event";
      id: string;
      event: DatedRoomEvent;
      isSelf: boolean;
    }
  | {
      kind: "gap";
      id: string;
      startMin: number;
      endMin: number;
      minutes: number;
    };

function formatEventLine(
  event: DatedRoomEvent,
  t: ReturnType<typeof useTranslations<"datedRoomSchedule">>,
): { title: string; meta: string | null; qualifier: string | null } {
  if (event.kind === "BLOCKED") {
    const cleanReason = event.reason?.trim() ?? "";
    return {
      title: cleanReason.length > 0 ? cleanReason : t("kindBlocked"),
      meta: null,
      qualifier: cleanReason.length > 0 ? t("kindBlocked") : null,
    };
  }
  if (event.kind === "PENDING_HOLD") {
    return {
      title: t("kindPendingHold"),
      meta: null,
      qualifier: event.isMine ? t("kindYours") : null,
    };
  }
  const qualifiers: string[] = [];
  if (event.kind === "EXTRA") qualifiers.push(t("kindExtra"));
  if (event.kind === "RESCHEDULED") qualifiers.push(t("kindRescheduled"));
  if (event.projected) qualifiers.push(t("projectedShort"));
  return {
    title: event.subject ?? t("sessionFallback"),
    meta: event.tutorName,
    qualifier: qualifiers.length > 0 ? qualifiers.join(" · ") : null,
  };
}

/** Mounted only while the modal is open so closed agenda cards incur zero queries or timers. */
function RoomTimelineDialog({
  cohort,
  onClose,
}: {
  cohort: AgendaCohort;
  onClose: () => void;
}) {
  const t = useTranslations("datedRoomSchedule");
  const school = useTranslations("schoolCalendar");
  const recovery = useTranslations("managementRecovery");
  const table = useTranslations("tablePatterns");
  const format = useFormatter();
  const locale = useLocale();
  const [selectedRoomId, setSelectedRoomId] = useState<string | null>(
    cohort.roomId,
  );
  const [showAllActivity, setShowAllActivity] = useState(false);
  const [deniedState, setDeniedState] = useState(false);
  const queryClient = useContext(QueryClientContext);

  const baseInput = { from: cohort.date, to: cohort.date };
  const baseQuery = api.tutor.datedRoomSchedule.useQuery(baseInput, {
    enabled: !deniedState,
    refetchInterval: false,
  });

  const rooms = useMemo(
    () => baseQuery.data?.rooms ?? [],
    [baseQuery.data?.rooms],
  );
  const activeRoomId =
    selectedRoomId && rooms.some((r) => r.id === selectedRoomId)
      ? selectedRoomId
      : (cohort.roomId ?? rooms[0]?.id ?? null);
  const isOriginalRoom = activeRoomId === cohort.roomId;

  // When an all-rooms day read truncates, issue a narrowed room-specific read to recover omitted bookings.
  const needsNarrowRead = Boolean(baseQuery.data?.truncated && activeRoomId);
  const narrowInput = {
    from: cohort.date,
    to: cohort.date,
    roomId: activeRoomId ?? undefined,
  };
  const narrowQuery = api.tutor.datedRoomSchedule.useQuery(narrowInput, {
    enabled: needsNarrowRead && !deniedState,
    refetchInterval: false,
  });

  const denied = useSessionAccessDenied(
    {
      ...baseQuery,
      denialKey: "dated-room-schedule",
      queryKey: trpcQueryKey(
        api.tutor.datedRoomSchedule,
        ["tutor", "datedRoomSchedule"],
        baseInput,
      ),
    },
    ...(needsNarrowRead
      ? [
          {
            ...narrowQuery,
            denialKey: "dated-room-schedule",
            queryKey: trpcQueryKey(
              api.tutor.datedRoomSchedule,
              ["tutor", "datedRoomSchedule"],
              narrowInput,
            ),
          },
        ]
      : []),
  );
  if (deniedState !== denied) setDeniedState(denied);

  useEffect(() => {
    if (!denied || !queryClient) return;
    queryClient.removeQueries({
      queryKey: trpcProcedureKey(api.tutor.datedRoomSchedule, [
        "tutor",
        "datedRoomSchedule",
      ]),
    });
  }, [denied, queryClient]);

  const activeQuery =
    needsNarrowRead && narrowQuery.data ? narrowQuery : baseQuery;
  const { refetch: refetchBase, isFetching: isBaseFetching } = baseQuery;
  const { refetch: refetchNarrow, isFetching: isNarrowFetching } = narrowQuery;

  useVisibilityAwareInterval(
    () => {
      if (denied) return;
      if (!isBaseFetching) void refetchBase({ cancelRefetch: false });
      if (needsNarrowRead && !isNarrowFetching) {
        void refetchNarrow({ cancelRefetch: false });
      }
    },
    30_000,
    !denied,
  );

  const activeData = activeQuery.data;
  const isTruncated =
    activeData?.truncated === true || (needsNarrowRead && !narrowQuery.data);
  const baseDay = baseQuery.data?.days[0] ?? null;
  const day = activeData?.days[0] ?? null;

  // Resolve the live verified session independently of the selected comparison room
  // so switching rooms never reintroduces stale agenda clocks.
  const verifiedSelfEvent: DatedRoomEvent | null = useMemo(() => {
    const fromActive = day?.events.find((e) => e.cohortId === cohort.id);
    if (fromActive) return fromActive;
    return baseDay?.events.find((e) => e.cohortId === cohort.id) ?? null;
  }, [day, baseDay, cohort.id]);

  const roomEvents = useMemo(
    () =>
      day && activeRoomId
        ? day.events
            .filter((event) => event.roomId === activeRoomId)
            .sort(
              (a, b) =>
                a.startMin - b.startMin ||
                a.endMin - b.endMin ||
                a.id.localeCompare(b.id),
            )
        : [],
    [day, activeRoomId],
  );

  const selfEvent: DatedRoomEvent | null =
    isOriginalRoom && verifiedSelfEvent?.roomId === activeRoomId
      ? verifiedSelfEvent
      : null;

  const missingFromOriginalRoom = Boolean(
    activeData && !isTruncated && isOriginalRoom && !selfEvent,
  );
  const sessionTimeChanged = Boolean(
    verifiedSelfEvent &&
      (verifiedSelfEvent.startMin !== cohort.startMin ||
        verifiedSelfEvent.endMin !== cohort.endMin),
  );
  const targetStartMin = verifiedSelfEvent
    ? verifiedSelfEvent.startMin
    : cohort.startMin;
  const targetEndMin = verifiedSelfEvent
    ? verifiedSelfEvent.endMin
    : cohort.endMin;

  const adjacent = useMemo(
    () =>
      summarizeAdjacentOccupancy(
        roomEvents,
        targetStartMin,
        targetEndMin,
        selfEvent ? cohort.id : null,
      ),
    [roomEvents, targetStartMin, targetEndMin, cohort.id, selfEvent],
  );

  const { focusedRows, hiddenCount } = useMemo(() => {
    const allSorted = roomEvents;

    // Immediate context ids: nearest prior, conflicts, verified self, nearest next
    const nearbyIds = new Set<string>();
    if (selfEvent) nearbyIds.add(selfEvent.id);
    for (const conflict of adjacent.conflicts) nearbyIds.add(conflict.id);
    if (adjacent.before.status !== "free")
      nearbyIds.add(adjacent.before.event.id);
    if (adjacent.after.status !== "free")
      nearbyIds.add(adjacent.after.event.id);

    const visibleEvents = showAllActivity
      ? allSorted
      : allSorted.filter((event) => nearbyIds.has(event.id));
    const hidden = allSorted.length - visibleEvents.length;

    const rows: AgendaRow[] = [];
    let runningMaxEnd = -Infinity;
    for (let i = 0; i < visibleEvents.length; i++) {
      const event = visibleEvents[i]!;
      const isSelf = selfEvent?.id === event.id;
      // Do not assert free gaps when the occupancy feed is truncated.
      if (!isTruncated && i > 0 && event.startMin > runningMaxEnd) {
        const gapStart = runningMaxEnd;
        const gapEnd = event.startMin;
        const touchesTarget =
          gapEnd === targetStartMin ||
          gapStart === targetEndMin ||
          (!selfEvent &&
            gapStart <= targetStartMin &&
            gapEnd >= targetEndMin);
        if (touchesTarget) {
          rows.push({
            kind: "gap",
            id: `gap:${gapStart}:${gapEnd}:${event.id}`,
            startMin: gapStart,
            endMin: gapEnd,
            minutes: gapEnd - gapStart,
          });
        }
      }
      rows.push({ kind: "event", id: event.id, event, isSelf });
      runningMaxEnd = Math.max(runningMaxEnd, event.endMin);
    }

    return { focusedRows: rows, hiddenCount: hidden };
  }, [
    roomEvents,
    selfEvent,
    targetStartMin,
    targetEndMin,
    adjacent,
    showAllActivity,
    isTruncated,
  ]);

  const formattedDate = format.dateTime(new Date(`${cohort.date}T00:00:00Z`), {
    weekday: "long",
    month: "long",
    day: "numeric",
    timeZone: "UTC",
  });
  const activeRoomName =
    rooms.find((r) => r.id === activeRoomId)?.name ??
    cohort.roomName ??
    t("roomFallback");

  const hasSwap = Boolean(
    day &&
      day.isSchoolDay &&
      day.effectiveTimetableWeekday !== null &&
      day.effectiveTimetableWeekday !== day.civilWeekday,
  );
  const dayContextNote =
    day && !day.isSchoolDay
      ? school("noSchool")
      : day && day.isSchoolDay && hasSwap && day.tutoringPaused
        ? `${t("timetableLabel", {
            weekday: formatWeekday(
              day.effectiveTimetableWeekday!,
              locale,
              "long",
            ),
          })} · ${t("pausedShort")}`
        : day && day.isSchoolDay && day.tutoringPaused
          ? t("pausedShort")
          : hasSwap && day
            ? t("timetableLabel", {
                weekday: formatWeekday(
                  day.effectiveTimetableWeekday!,
                  locale,
                  "long",
                ),
              })
            : null;

  const isTargetToday = activeData?.today === cohort.date;
  const noEarlierText = isTargetToday
    ? t("noEarlierBookings")
    : t("noEarlierBookingsDate");
  const noLaterText = isTargetToday
    ? t("noLaterBookings")
    : t("noLaterBookingsDate");

  const beforeSummaryText =
    adjacent.before.status === "free"
      ? noEarlierText
      : adjacent.before.status === "overlap"
        ? t("overlapAt", { time: minToHm(targetStartMin) })
        : adjacent.before.gapMinutes === 0
          ? selfEvent
            ? t("noGapBefore")
            : t("bookedRightBefore", { time: minToHm(targetStartMin) })
          : t("freeBeforeUntil", {
              minutes: adjacent.before.gapMinutes,
              time: minToHm(adjacent.before.event.endMin),
            });

  const afterSummaryText =
    adjacent.after.status === "free"
      ? noLaterText
      : adjacent.after.status === "overlap"
        ? t("overlapAt", { time: minToHm(targetEndMin) })
        : adjacent.after.gapMinutes === 0
          ? selfEvent
            ? t("noGapAfter")
            : t("bookedRightAfter", { time: minToHm(targetEndMin) })
          : t("freeAfterUntil", {
              minutes: adjacent.after.gapMinutes,
              time: minToHm(adjacent.after.event.startMin),
            });

  const refetchAll = () => {
    void baseQuery.refetch();
    if (needsNarrowRead) void narrowQuery.refetch();
  };

  return (
    <ProfileDialog title={t("title")} onClose={onClose} size="default">
      <div className="space-y-4">
        {/* Room context, date, day timetable context, and room switcher */}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0">
            <p className="text-sm font-medium text-slate-700">
              {rooms.length <= 1 && (
                <>
                  <span className="font-semibold text-slate-900">
                    {activeRoomName}
                  </span>
                  {" · "}
                </>
              )}
              <time dateTime={cohort.date}>{formattedDate}</time>
              {dayContextNote ? ` · ${dayContextNote}` : ""}
            </p>
            {!isOriginalRoom && (
              <p className="mt-0.5 text-xs font-medium text-accent-700 tabular-nums">
                {t("checkingAvailability", {
                  start: minToHm(targetStartMin),
                  end: minToHm(targetEndMin),
                })}
              </p>
            )}
          </div>

          {rooms.length > 1 && activeRoomId && (
            <label className="flex items-center gap-1.5 text-sm">
              <span className="sr-only">{t("roomFilter")}</span>
              <select
                aria-label={t("roomFilter")}
                className="select control-compact field-auto min-w-28"
                value={activeRoomId}
                onChange={(event) => {
                  setSelectedRoomId(event.target.value);
                  setShowAllActivity(false);
                }}
              >
                {cohort.roomId &&
                  !rooms.some((room) => room.id === cohort.roomId) && (
                    <option value={cohort.roomId}>
                      {cohort.roomName ?? t("roomFallback")}
                    </option>
                  )}
                {rooms.map((room) => (
                  <option key={room.id} value={room.id}>
                    {room.name}
                  </option>
                ))}
              </select>
            </label>
          )}
        </div>

        {denied || !activeData ? (
          <StatePanel
            kind={denied ? "denied" : activeQuery.error ? "error" : "loading"}
            title={
              denied
                ? recovery("denied", { section: table("schedule") })
                : activeQuery.error
                  ? t("loadFailed")
                  : t("loading")
            }
            action={
              denied || activeQuery.error ? (
                <Button
                  disabled={activeQuery.isFetching}
                  onClick={refetchAll}
                >
                  {t("retry")}
                </Button>
              ) : undefined
            }
          />
        ) : (
          <>
            {activeQuery.error && (
              <InlineNotice
                tone="error"
                announcement="alert"
                action={
                  <Button
                    disabled={activeQuery.isFetching}
                    onClick={refetchAll}
                  >
                    {t("retry")}
                  </Button>
                }
              >
                {t("loadFailed")}
              </InlineNotice>
            )}

            {isTruncated && (
              <InlineNotice tone="warning">{t("truncatedNotice")}</InlineNotice>
            )}

            {missingFromOriginalRoom && (
              <InlineNotice tone="warning">
                {t("sessionNotInRoomNotice")}
              </InlineNotice>
            )}

            {sessionTimeChanged && verifiedSelfEvent && (
              <InlineNotice tone="warning">
                {t("sessionTimeChangedNotice", {
                  start: minToHm(verifiedSelfEvent.startMin),
                  end: minToHm(verifiedSelfEvent.endMin),
                })}
              </InlineNotice>
            )}

            {adjacent.conflicts.length > 0 && (
              <InlineNotice tone="warning">
                <p className="font-semibold">
                  {t("conflictBanner", {
                    start: minToHm(targetStartMin),
                    end: minToHm(targetEndMin),
                  })}
                </p>
                <ul className="mt-1 space-y-0.5 text-xs tabular-nums">
                  {adjacent.conflicts.map((conflict) => {
                    const info = formatEventLine(conflict, t);
                    return (
                      <li key={conflict.id}>
                        {minToHm(conflict.startMin)}–{minToHm(conflict.endMin)}{" "}
                        · {info.title}
                        {info.meta ? ` · ${info.meta}` : ""}
                      </li>
                    );
                  })}
                </ul>
              </InlineNotice>
            )}

            {/* Direct answer: suppress definitive availability claims when data is truncated */}
            {!isTruncated && (
              <div className="space-y-1 text-sm">
                {!isOriginalRoom && adjacent.conflicts.length === 0 && (
                  <p className="font-semibold text-emerald-800 tabular-nums">
                    {t("availableForWindow", {
                      start: minToHm(targetStartMin),
                      end: minToHm(targetEndMin),
                    })}
                  </p>
                )}
                <p className="font-medium text-slate-900">
                  {beforeSummaryText}
                </p>
                <p className="font-medium text-slate-900">{afterSummaryText}</p>
              </div>
            )}

            {/* Focused chronological agenda around the session */}
            {focusedRows.length === 0 ? (
              !isTruncated && (
                <p className="muted rounded-lg border border-slate-200 bg-slate-50/70 px-4 py-3 text-sm">
                  {t("noBookingsDay")}
                </p>
              )
            ) : (
              <ul className="divide-y divide-slate-100 overflow-hidden rounded-lg border border-slate-200 bg-white">
                {focusedRows.map((row) => {
                  if (row.kind === "gap") {
                    return (
                      <li
                        key={row.id}
                        className="grid grid-cols-[6.75rem_1fr] items-center gap-3 bg-slate-50/50 px-3.5 py-2 text-xs text-slate-600 tabular-nums"
                      >
                        <span>
                          {minToHm(row.startMin)}–{minToHm(row.endMin)}
                        </span>
                        <span>
                          {t("freeGapInline", { minutes: row.minutes })}
                        </span>
                      </li>
                    );
                  }

                  const { event, isSelf } = row;
                  const info = formatEventLine(event, t);
                  const isBlocked = event.kind === "BLOCKED";
                  const isPending = event.kind === "PENDING_HOLD";

                  return (
                    <li
                      key={row.id}
                      className={`grid grid-cols-[6.75rem_1fr] items-baseline gap-3 px-3.5 py-3 text-sm ${
                        isSelf
                          ? "border-s-[3px] border-s-accent-600 bg-accent-50/80 ps-[11px]"
                          : isPending
                            ? "bg-amber-50/50"
                            : isBlocked
                              ? "bg-slate-50 text-slate-600"
                              : "bg-white"
                      }`}
                    >
                      <span
                        className={`tabular-nums ${
                          isSelf
                            ? "font-semibold text-accent-950"
                            : "font-medium text-slate-700"
                        }`}
                      >
                        {minToHm(event.startMin)}–{minToHm(event.endMin)}
                      </span>
                      <div className="min-w-0 [overflow-wrap:anywhere]">
                        <span
                          className={`font-semibold ${
                            isSelf ? "text-accent-950" : "text-slate-900"
                          }`}
                        >
                          {info.title}
                        </span>
                        {isSelf ? (
                          <span className="text-accent-800">
                            {" · "}
                            {t("yourSessionLabel")}
                          </span>
                        ) : (
                          info.meta && (
                            <span className="text-slate-600">
                              {" · "}
                              {info.meta}
                            </span>
                          )
                        )}
                        {info.qualifier && (
                          <span className="text-xs font-medium text-slate-600">
                            {" · "}
                            {info.qualifier}
                          </span>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}

            {/* Quiet footer: expand distant activity + jump to Rooms week */}
            <div className="flex flex-wrap items-center justify-between gap-3 pt-1 text-sm">
              <div>
                {(hiddenCount > 0 || showAllActivity) && (
                  <button
                    type="button"
                    onClick={() => setShowAllActivity((prev) => !prev)}
                    className="link inline-flex min-h-11 items-center lg:min-h-8"
                  >
                    {showAllActivity
                      ? t("showAroundSession")
                      : t("showAllActivity", { count: hiddenCount })}
                  </button>
                )}
              </div>
              {activeRoomId &&
                rooms.some((room) => room.id === activeRoomId) && (
                  <a
                    href={`#room-schedule/${cohort.date}/${encodeURIComponent(activeRoomId)}`}
                    className="link inline-flex min-h-11 items-center lg:min-h-8"
                    onClick={(event) => {
                      if (
                        event.metaKey ||
                        event.ctrlKey ||
                        event.shiftKey ||
                        event.altKey ||
                        event.button !== 0
                      ) {
                        return;
                      }
                      const href = `#room-schedule/${cohort.date}/${encodeURIComponent(activeRoomId)}`;
                      const oldURL = window.location.href;
                      event.preventDefault();
                      onClose();
                      window.history.pushState(window.history.state, "", href);
                      const newURL = window.location.href;
                      requestAnimationFrame(() =>
                        window.dispatchEvent(
                          new HashChangeEvent("hashchange", {
                            oldURL,
                            newURL,
                          }),
                        ),
                      );
                    }}
                  >
                    {t("openFullWeek")}
                  </a>
                )}
            </div>
          </>
        )}
      </div>
    </ProfileDialog>
  );
}

/** Compact button + focused chronological agenda modal answering before/after room occupancy immediately. */
export function SessionRoomScheduleButton({
  cohort,
  disabled = false,
}: {
  cohort: AgendaCohort;
  disabled?: boolean;
}) {
  const t = useTranslations("datedRoomSchedule");
  const [open, setOpen] = useState(false);

  if (cohort.online || !cohort.roomId) return null;

  return (
    <>
      <Button
        size="compact"
        disabled={disabled}
        onClick={() => setOpen(true)}
      >
        {t("viewRoomSchedule")}
      </Button>
      {open && (
        <RoomTimelineDialog cohort={cohort} onClose={() => setOpen(false)} />
      )}
    </>
  );
}
