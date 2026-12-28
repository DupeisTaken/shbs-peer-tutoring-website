"use client";

import { useId, useMemo } from "react";
import { useLocale } from "next-intl";
import { formatWeekday, minToHm } from "~/lib/time";

export type PickerSlot = {
  id: string;
  label?: string | null;
  dayOfWeek: number;
  startMin: number;
  endMin: number;
};

type AvailabilitySlotPickerProps = {
  slots: readonly PickerSlot[];
  selectedIds: readonly string[];
  onToggle: (slotId: string) => void;
  /** Optional per-slot disable predicate (e.g. inactive persisted slots once unchecked). */
  isSlotDisabled?: (slot: PickerSlot) => boolean;
  invalid?: boolean;
  className?: string;
};

/**
 * Shared weekday-grouped availability checkbox grid used by `/tutee-signup` and
 * `StudentSignupEditor`. Keeps every weekday row on one shared weekday rail and
 * consistent column track widths (so 2-block days never stretch wider than
 * 3-block days), while collapsing cleanly on narrow viewports and at 200% zoom.
 */
function slotGridColumnsClass(maxSlotsPerDay: number): string {
  // Thresholds preserve a 9.5rem minimum block width plus 0.5rem (gap-2) gutters:
  // 2 cols = 19.5rem, 3 cols = 29.5rem, 4 cols = 39.5rem. Capping tracks to the
  // busiest weekday avoids empty trailing columns on 1–3 block schedules while
  // keeping every weekday row aligned on the exact same vertical column grid.
  if (maxSlotsPerDay <= 1) return "grid-cols-1";
  if (maxSlotsPerDay === 2) return "grid-cols-1 @[19.5rem]:grid-cols-2";
  if (maxSlotsPerDay === 3) {
    return "grid-cols-1 @[19.5rem]:grid-cols-2 @[29.5rem]:grid-cols-3";
  }
  return "grid-cols-1 @[19.5rem]:grid-cols-2 @[29.5rem]:grid-cols-3 @[39.5rem]:grid-cols-4";
}

export function AvailabilitySlotPicker({
  slots,
  selectedIds,
  onToggle,
  isSlotDisabled,
  invalid = false,
  className = "",
}: AvailabilitySlotPickerProps) {
  const locale = useLocale();
  const baseId = useId();
  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds]);

  const slotsByDay = useMemo(() => {
    const map = new Map<number, PickerSlot[]>();
    for (const slot of slots) {
      const list = map.get(slot.dayOfWeek) ?? [];
      list.push(slot);
      map.set(slot.dayOfWeek, list);
    }
    return [...map.entries()]
      .sort(([a], [b]) => a - b)
      .map(
        ([day, daySlots]) =>
          [
            day,
            [...daySlots].sort(
              (a, b) => a.startMin - b.startMin || a.endMin - b.endMin,
            ),
          ] as const,
      );
  }, [slots]);

  const slotGridClass = useMemo(() => {
    const maxSlotsPerDay = slotsByDay.reduce(
      (max, [, daySlots]) => Math.max(max, daySlots.length),
      1,
    );
    return slotGridColumnsClass(maxSlotsPerDay);
  }, [slotsByDay]);

  return (
    <div
      data-invalid={invalid ? "true" : undefined}
      className={`divide-y divide-slate-200/80 sm:grid sm:grid-cols-[minmax(3.25rem,auto)_minmax(0,1fr)] sm:gap-x-3 ${
        invalid && slotsByDay.length > 0 ? "field-group-invalid" : ""
      } ${className}`.trim()}
    >
      {slotsByDay.map(([day, daySlots]) => {
        const weekdayLabel = formatWeekday(day, locale);
        const dayHeadingId = `${baseId}-day-${day}`;
        return (
          <div
            key={day}
            role="group"
            aria-labelledby={dayHeadingId}
            className="grid gap-y-2 py-3 first:pt-0 last:pb-0 sm:col-span-2 sm:grid-cols-subgrid sm:items-center"
          >
            <p
              id={dayHeadingId}
              className="text-sm font-semibold whitespace-nowrap text-slate-800"
            >
              {weekdayLabel}
            </p>
            <div className="@container min-w-0">
              <div className={`grid gap-2 ${slotGridClass}`}>
                {daySlots.map((slot) => {
                  const checked = selectedSet.has(slot.id);
                  const disabled = isSlotDisabled?.(slot) ?? false;
                  const labelText = slot.label?.trim()
                    ? slot.label.trim()
                    : null;
                  return (
                    <label
                      key={slot.id}
                      className={`relative flex min-h-11 min-w-0 items-center gap-2 rounded-lg border px-2.5 py-2 text-sm leading-tight transition-colors has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-focus-ring motion-reduce:transition-none sm:gap-2.5 sm:px-3 ${
                        disabled
                          ? "cursor-not-allowed border-slate-200 bg-slate-50 text-slate-500 opacity-70"
                          : checked
                            ? "cursor-pointer border-accent-600 bg-accent-50/75 text-accent-950 shadow-[inset_0_0_0_1px_var(--color-accent-600)] has-[:disabled]:cursor-not-allowed has-[:disabled]:opacity-65 forced-colors:border-[Highlight]"
                            : "cursor-pointer border-slate-300 bg-white text-slate-700 hover:border-slate-400 hover:bg-slate-50/80 has-[:disabled]:cursor-not-allowed has-[:disabled]:opacity-65"
                      }`}
                    >
                      <input
                        type="checkbox"
                        className="sr-only"
                        aria-label={
                          labelText
                            ? `${weekdayLabel} ${minToHm(slot.startMin)}–${minToHm(slot.endMin)} ${labelText}`
                            : `${weekdayLabel} ${minToHm(slot.startMin)}–${minToHm(slot.endMin)}`
                        }
                        checked={checked}
                        disabled={disabled}
                        onChange={() => {
                          if (!disabled) onToggle(slot.id);
                        }}
                      />
                      <span
                        aria-hidden="true"
                        className={`inline-flex h-4 w-4 shrink-0 items-center justify-center rounded border transition-colors motion-reduce:transition-none ${
                          checked
                            ? "border-[color:var(--action-background)] bg-[color:var(--action-background)] text-white forced-colors:border-[Highlight] forced-colors:bg-[Highlight] forced-colors:text-[HighlightText]"
                            : "border-slate-300 bg-white"
                        }`}
                      >
                        {checked && (
                          <svg
                            viewBox="0 0 12 12"
                            fill="none"
                            stroke="currentColor"
                            strokeWidth="2"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                            className="h-3 w-3"
                          >
                            <path d="M2.25 6.25 4.75 8.75 9.75 3.5" />
                          </svg>
                        )}
                      </span>
                      <span className="min-w-0 flex-1">
                        <span
                          className={`block font-medium whitespace-normal tabular-nums ${
                            disabled ? "text-slate-500" : "text-slate-900"
                          }`}
                        >
                          {minToHm(slot.startMin)}–<wbr />
                          {minToHm(slot.endMin)}
                        </span>
                        {labelText && (
                          <span
                            className={`mt-0.5 block text-xs [overflow-wrap:anywhere] ${
                              disabled
                                ? "text-slate-500"
                                : checked
                                  ? "text-accent-800"
                                  : "text-slate-600"
                            }`}
                          >
                            {labelText}
                          </span>
                        )}
                      </span>
                    </label>
                  );
                })}
              </div>
            </div>
          </div>
        );
      })}
    </div>
  );
}
