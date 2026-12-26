import type { useFormatter } from "next-intl";
import { minToHm } from "~/lib/time";

export const WALL_CLOCK_MINUTE_LIMITS: Readonly<Record<string, number>> = {
  endMin: 1440,
  startMin: 1439,
  tuteeSessionExcuseCutoffMinutes: 1439,
};

export const WEEKDAY_FIELD_KEYS = new Set<string>([
  "dayOfWeek",
  "timetableWeekday",
]);

export function formatWallClockMinutes(
  key: string,
  value: number,
): string | null {
  if (!Number.isInteger(value) || value < 0) return null;
  if (!Object.hasOwn(WALL_CLOCK_MINUTE_LIMITS, key)) return null;
  const maxMinute = WALL_CLOCK_MINUTE_LIMITS[key];
  if (maxMinute === undefined) return null;
  return value <= maxMinute ? minToHm(value) : null;
}

export function formatWeekdayField(
  key: string,
  value: number,
  format: ReturnType<typeof useFormatter>,
): string | null {
  if (
    !WEEKDAY_FIELD_KEYS.has(key) ||
    !Number.isInteger(value) ||
    value < 1 ||
    value > 7
  ) {
    return null;
  }
  return format.dateTime(new Date(Date.UTC(2026, 0, 4 + value)), {
    weekday: "long",
    timeZone: "UTC",
  });
}
