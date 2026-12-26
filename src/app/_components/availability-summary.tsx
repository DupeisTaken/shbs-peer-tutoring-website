"use client";

import { Fragment } from "react";
import { useLocale } from "next-intl";
import { formatWeekday, minToHm } from "~/lib/time";

export type AvailabilitySlot = {
  dayOfWeek: number;
  startMin: number;
  endMin: number;
  label?: string | null;
};

type AvailabilitySummaryProps = {
  slots: readonly AvailabilitySlot[];
  heading?: string;
  emptyText?: string;
  density?: "compact" | "relaxed";
  showLabels?: boolean;
  className?: string;
};

/**
 * Shared weekday-grouped availability timetable for admin detail dialogs, tutor
 * detail modals, and read-only signup availability previews. Groups multiple blocks
 * per weekday into aligned, non-breaking `tabular-nums` timetable columns that wrap
 * cleanly across desktop and mobile without dangling punctuation.
 */
export function AvailabilitySummary({
  slots,
  heading,
  emptyText = "—",
  density = "compact",
  showLabels = false,
  className = "min-w-0",
}: AvailabilitySummaryProps) {
  // ISO weekdays are recurring evidence, not dates in the viewer's time zone.
  const locale = useLocale();
  const byDay = new Map<number, AvailabilitySlot[]>();

  for (const slot of slots) {
    const daySlots = byDay.get(slot.dayOfWeek) ?? [];
    daySlots.push(slot);
    byDay.set(slot.dayOfWeek, daySlots);
  }

  const grouped = [...byDay.entries()]
    .sort(([a], [b]) => a - b)
    .map(([day, daySlots]) => {
      const sorted = [...daySlots].sort(
        (a, b) => a.startMin - b.startMin || a.endMin - b.endMin,
      );
      const unique: AvailabilitySlot[] = [];
      for (const s of sorted) {
        const prev = unique[unique.length - 1];
        if (prev?.startMin !== s.startMin || prev.endMin !== s.endMin) {
          unique.push(s);
        }
      }
      return [day, unique] as const;
    });

  return (
    <div className={className}>
      {heading && (
        <h3 className="mb-3 text-sm font-semibold text-slate-900">{heading}</h3>
      )}
      {grouped.length > 0 ? (
        <dl
          className={`grid grid-cols-[minmax(3rem,auto)_minmax(0,1fr)] items-center gap-x-5 text-sm tabular-nums ${
            density === "relaxed" ? "gap-y-3" : "gap-y-2"
          }`}
        >
          {grouped.map(([day, daySlots]) => (
            <Fragment key={day}>
              <dt className="font-medium whitespace-nowrap text-slate-900">
                {formatWeekday(day, locale)}
              </dt>
              <dd
                className={
                  showLabels
                    ? "flex min-w-0 flex-wrap gap-x-4 gap-y-1 text-slate-700"
                    : "grid min-w-0 grid-cols-[repeat(auto-fill,minmax(min(100%,6.25rem),1fr))] gap-x-4 gap-y-1 text-slate-700"
                }
              >
                {daySlots.map((slot, idx) => {
                  const slotLabel = showLabels ? slot.label?.trim() : "";
                  return (
                    <span
                      key={`${day}-${slot.startMin}-${slot.endMin}`}
                      className={
                        slotLabel
                          ? "min-w-0 [overflow-wrap:anywhere]"
                          : "min-w-0 whitespace-normal"
                      }
                    >
                      <span>
                        {slotLabel ? `${slotLabel} (` : ""}
                        {minToHm(slot.startMin)}–<wbr />
                        {minToHm(slot.endMin)}
                        {slotLabel ? ")" : ""}
                      </span>
                      {idx < daySlots.length - 1 && (
                        <span className="sr-only">, </span>
                      )}
                    </span>
                  );
                })}
              </dd>
            </Fragment>
          ))}
        </dl>
      ) : (
        <p className="text-sm text-slate-600">{emptyText}</p>
      )}
    </div>
  );
}
