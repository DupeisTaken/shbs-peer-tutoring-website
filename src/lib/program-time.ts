import { DEFAULT_TIME_ZONE } from "~/i18n/config";

const TIME_ZONE_CACHE_LIMIT = 64;
const PARSER_CACHE_LIMIT = 1024;
const validTimeZones = new Map<string, true>();
const dateTimeFormatters = new Map<string, Intl.DateTimeFormat>();
const wallClockFormatters = new Map<string, Intl.DateTimeFormat>();

/** Bound reusable Intl state even when callers supply many different zones. */
function remember<K, V>(cache: Map<K, V>, key: K, value: V, limit: number) {
  cache.delete(key);
  cache.set(key, value);
  if (cache.size > limit) {
    const oldest = cache.keys().next();
    if (!oldest.done) cache.delete(oldest.value);
  }
}

/** Validate real IANA zones, not ambiguous abbreviations or the machine's local default. */
export function isProgramTimeZone(value: string): boolean {
  if (value !== "UTC" && !value.includes("/")) return false;
  if (validTimeZones.has(value)) {
    remember(validTimeZones, value, true, TIME_ZONE_CACHE_LIMIT);
    return true;
  }
  try {
    new Intl.DateTimeFormat("en", { timeZone: value }).format();
    remember(validTimeZones, value, true, TIME_ZONE_CACHE_LIMIT);
    return true;
  } catch {
    return false;
  }
}

export function programDateTimeInput(
  date: Date,
  timeZone = DEFAULT_TIME_ZONE,
): string {
  const formatter =
    dateTimeFormatters.get(timeZone) ??
    new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    });
  remember(dateTimeFormatters, timeZone, formatter, TIME_ZONE_CACHE_LIMIT);
  const parts = formatter.formatToParts(date);
  const get = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((p) => p.type === type)!.value;
  return `${get("year")}-${get("month")}-${get("day")}T${get("hour")}:${get("minute")}`;
}

export function programDateKey(
  date: Date,
  timeZone = DEFAULT_TIME_ZONE,
): string {
  return programDateTimeInput(date, timeZone).slice(0, 10);
}

/** Date-only fields such as term bounds store their calendar label at UTC midnight. */
export function storedCalendarDateKey(date: Date): string {
  return date.toISOString().slice(0, 10);
}

export function programMinuteOfDay(
  date: Date,
  timeZone = DEFAULT_TIME_ZONE,
): number {
  const input = programDateTimeInput(date, timeZone);
  return Number(input.slice(11, 13)) * 60 + Number(input.slice(14, 16));
}

export function programWallClock(
  date: Date,
  timeZone = DEFAULT_TIME_ZONE,
): {
  dateKey: string;
  minuteOfDay: number;
  second: number;
  millisecond: number;
} {
  const formatter =
    wallClockFormatters.get(timeZone) ??
    new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    });
  remember(wallClockFormatters, timeZone, formatter, TIME_ZONE_CACHE_LIMIT);
  const parts = formatter.formatToParts(date);
  const get = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((p) => p.type === type)!.value;
  const hour = Number(get("hour")) % 24;
  const minute = Number(get("minute"));
  const second = Number(get("second"));
  return {
    dateKey: `${get("year")}-${get("month")}-${get("day")}`,
    minuteOfDay: hour * 60 + minute,
    second,
    millisecond: date.getUTCMilliseconds(),
  };
}

/** Convert a school wall-clock input to an instant without depending on the browser/VM zone.
 * Probe both sides of a potential DST transition: nonexistent and ambiguous times are rejected
 * instead of silently scheduling a different time or arbitrarily choosing a repeated hour.
 */
export function parseProgramDateTime(
  value: string,
  timeZone = DEFAULT_TIME_ZONE,
): Date {
  if (
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value) ||
    !isProgramTimeZone(timeZone)
  )
    throw new Error("Invalid program date or time zone.");
  const wall = Date.parse(`${value}:00Z`);
  if (
    !Number.isFinite(wall) ||
    new Date(wall).toISOString().slice(0, 16) !== value
  )
    throw new Error("Invalid calendar date.");
  const offsets = new Set<number>();
  for (const hours of [-36, -12, 0, 12, 36]) {
    const instant = wall + hours * 3_600_000;
    const displayed = Date.parse(
      `${programDateTimeInput(new Date(instant), timeZone)}:00Z`,
    );
    offsets.add(displayed - instant);
  }
  const candidates = [...offsets]
    .map((offset) => new Date(wall - offset))
    .filter((date) => programDateTimeInput(date, timeZone) === value);
  if (candidates.length !== 1)
    throw new Error(
      candidates.length
        ? "This time occurs twice because of daylight saving. Choose another time."
        : "This time does not exist because of daylight saving. Choose another time.",
    );
  return candidates[0]!;
}

/** Reuse successful wall-clock conversions only within one caller-owned operation.
 * Cache timestamps, never mutable Dates or failures; DST validation stays in the parser.
 */
export function createProgramDateTimeParser() {
  const timestamps = new Map<string, number>();
  return (value: string, timeZone = DEFAULT_TIME_ZONE): Date => {
    const key = `${timeZone}\0${value}`;
    const cached = timestamps.get(key);
    if (cached !== undefined) {
      remember(timestamps, key, cached, PARSER_CACHE_LIMIT);
      return new Date(cached);
    }
    const parsed = parseProgramDateTime(value, timeZone);
    remember(timestamps, key, parsed.getTime(), PARSER_CACHE_LIMIT);
    return parsed;
  };
}

function parseCalendarDateKey(dateKey: string): Date {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateKey)) {
    throw new Error("Invalid calendar date.");
  }
  const date = new Date(`${dateKey}T00:00:00Z`);
  if (
    !Number.isFinite(date.getTime()) ||
    date.toISOString().slice(0, 10) !== dateKey
  ) {
    throw new Error("Invalid calendar date.");
  }
  return date;
}

/** Calendar-day arithmetic must not assume that a local day is always 24 hours. */
export function programDayEnd(
  dateKey: string,
  timeZone = DEFAULT_TIME_ZONE,
): Date {
  const next = parseCalendarDateKey(dateKey);
  if (!isProgramTimeZone(timeZone)) {
    throw new Error("Invalid program date or time zone.");
  }
  next.setUTCDate(next.getUTCDate() + 1);
  return new Date(
    programDayStart(next.toISOString().slice(0, 10), timeZone).getTime() - 1,
  );
}

/** Some zones switch at midnight. A calendar boundary uses the first actual instant of
 * that date even if 00:00 is skipped/repeated; interactive appointment inputs stay strict.
 */
export function programDayStart(
  dateKey: string,
  timeZone = DEFAULT_TIME_ZONE,
): Date {
  try {
    return parseProgramDateTime(`${dateKey}T00:00`, timeZone);
  } catch {
    const anchor = parseCalendarDateKey(dateKey).getTime();
    if (!isProgramTimeZone(timeZone))
      throw new Error("Invalid calendar boundary.");
    let low = anchor - 36 * 3_600_000;
    let high = anchor + 36 * 3_600_000;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (programDateKey(new Date(middle), timeZone) < dateKey)
        low = middle + 1;
      else high = middle;
    }
    const first = new Date(low);
    if (programDateKey(first, timeZone) !== dateKey)
      throw new Error(
        "This calendar date does not exist in the selected time zone.",
      );
    return first;
  }
}
