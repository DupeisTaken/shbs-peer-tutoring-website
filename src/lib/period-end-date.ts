import { z } from "zod";

const DATE_KEY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const ISO_DATE_PREFIX_RE = /^(\d{4}-\d{2}-\d{2})(?:$|[T\s])/;

/** Validate that a YYYY-MM-DD string represents a real Gregorian calendar date. */
export function isValidDateKey(value: string): boolean {
  const match = DATE_KEY_RE.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const utc = new Date(Date.UTC(year, month - 1, day));
  return (
    utc.getUTCFullYear() === year &&
    utc.getUTCMonth() === month - 1 &&
    utc.getUTCDate() === day
  );
}

/**
 * Extract the canonical YYYY-MM-DD calendar date for a Term boundary (`startDate`
 * or `endDate`). Term dates are stored as UTC midnight instants
 * (`YYYY-MM-DDT00:00:00.000Z`), so extracting the UTC date key preserves the
 * intended calendar day across every program time zone (including negative UTC
 * offsets).
 */
export function termDateKey(
  value: Date | string | null | undefined,
): string | null {
  if (!value) return null;
  if (typeof value === "string") {
    const trimmed = value.trim();
    const prefixMatch = ISO_DATE_PREFIX_RE.exec(trimmed);
    if (prefixMatch) {
      const datePrefix = prefixMatch[1]!;
      // Reject impossible Gregorian dates (e.g. "2025-02-29", "2026-04-31")
      // instead of letting JS Date silently roll them into the next month.
      if (!isValidDateKey(datePrefix)) return null;
      if (trimmed.length === 10) return datePrefix;
    }
    const parsed = new Date(trimmed);
    return Number.isNaN(parsed.getTime())
      ? null
      : parsed.toISOString().slice(0, 10);
  }
  return Number.isNaN(value.getTime()) ? null : value.toISOString().slice(0, 10);
}

/** Parse a validated YYYY-MM-DD calendar date key into a UTC midnight Date. */
export function parseTermDateKey(dateKey: string): Date {
  if (!isValidDateKey(dateKey)) {
    throw new Error(`Invalid term date key: ${dateKey}`);
  }
  return new Date(`${dateKey}T00:00:00.000Z`);
}

export const termDateKeySchema = z
  .string()
  .trim()
  .refine(isValidDateKey, "Choose a valid calendar date (YYYY-MM-DD).");

export const setPeriodEndDateInputSchema = z
  .object({
    expectedTermId: z.string().min(1),
    expectedEndDate: termDateKeySchema.nullable(),
    endDate: termDateKeySchema.nullable(),
  })
  .strict();

export type SetPeriodEndDateInput = z.infer<typeof setPeriodEndDateInputSchema>;

export const PERIOD_END_DATE_CONFLICT_MESSAGE =
  "The period end date changed. Reload before saving.";
export const PERIOD_END_DATE_BEFORE_START_MESSAGE =
  "Period end date must be on or after the period start date.";
