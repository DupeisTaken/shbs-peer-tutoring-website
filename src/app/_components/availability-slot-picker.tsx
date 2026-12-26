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
 * `StudentSignupEditor`. Renders up to 3 blocks cleanly in one desktop row per
 * weekday with accessible per-day `role="group"` landmarks and `tabular-nums` ranges.
 */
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

  return (
    <div
      data-invalid={invalid ? "true" : undefined}
      className={`divide-y divide-slate-200/80 ${
        invalid ? "field-group-invalid" : ""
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
            className="grid gap-2 py-3 first:pt-0 last:pb-0 sm:grid-cols-[minmax(3.25rem,auto)_minmax(0,1fr)] sm:items-center sm:gap-x-3"
          >
            <p
              id={dayHeadingId}
              className="text-sm font-semibold whitespace-nowrap text-slate-800"
            >
              {weekdayLabel}
            </p>
            <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,9.5rem),1fr))] gap-2">
              {daySlots.map((slot) => {
                const checked = selectedSet.has(slot.id);
                const disabled = isSlotDisabled?.(slot) ?? false;
                const labelText = slot.label?.trim() ? slot.label.trim() : null;
                return (
                  <label
                    key={slot.id}
                    className={`has-[:focus-visible]:outline-focus-ring relative flex min-h-11 items-center gap-2 rounded-lg border px-2.5 py-2 text-sm leading-tight transition-colors has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 motion-reduce:transition-none sm:gap-2.5 sm:px-3 ${
                      disabled
                        ? "cursor-not-allowed border-slate-200 bg-slate-50 text-slate-500 opacity-70"
                        : checked
                          ? "border-accent-600 bg-accent-50/75 text-accent-950 cursor-pointer shadow-[inset_0_0_0_1px_var(--color-accent-600)] has-[:disabled]:cursor-not-allowed has-[:disabled]:opacity-65"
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
                      onChange={() => onToggle(slot.id)}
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
                          className={`mt-0.5 block text-xs wrap-break-word ${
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
        );
      })}
    </div>
  );
}
