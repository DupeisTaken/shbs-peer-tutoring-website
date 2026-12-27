/** School-account instructions retain the stored numeric value. Only display
 * negative zero as zero; neither component nor individual totals are rounded. */
export function formatSchoolHours(value: number, signed = false): string {
  const normalized = Object.is(value, -0) ? 0 : value;
  return `${signed && normalized > 0 ? "+" : ""}${normalized.toString()}`;
}

/** Source summaries round to the nearest minute for reading only. Round the
 * magnitude so negative half-minutes behave symmetrically; exact source hours
 * and posting/carry arithmetic remain available in Details and CSV. */
export function schoolHoursRoundedDuration(value: number, signed = false) {
  if (!Number.isFinite(value))
    throw new RangeError("School-hours durations must be finite.");
  const magnitude = Math.abs(value);
  const totalMinutes = magnitude * 60;
  // Round the total for ordinary durations: subtracting whole hours first can
  // move a half-minute just below its boundary through floating-point noise.
  const roundedMinutes = Math.round(totalMinutes);
  const wholeHours = Math.trunc(magnitude);
  const remainderMinutes = Math.round((magnitude - wholeHours) * 60);
  // Keep the split fallback for very large finite hours whose minute count
  // cannot be represented safely (or would overflow).
  const hours = Number.isSafeInteger(roundedMinutes)
    ? Math.floor(roundedMinutes / 60)
    : wholeHours + Math.floor(remainderMinutes / 60);
  const minutes = Number.isSafeInteger(roundedMinutes)
    ? roundedMinutes % 60
    : remainderMinutes % 60;
  return {
    hours,
    minutes,
    sign:
      hours === 0 && minutes === 0 ? "" : value < 0 ? "-" : signed ? "+" : "",
  };
}

const CARRY_DECIMAL_RE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i;

function isExactFourPlaceMinuteCarry(value: string): boolean {
  if (value.length > 1000) return false;
  const [mantissaPart, expPart] = value.split(/e/i);
  const unsigned = mantissaPart!.replace(/^[+-]/, "");
  const dotIndex = unsigned.indexOf(".");
  const fracDigits = dotIndex === -1 ? 0 : unsigned.length - dotIndex - 1;
  const rawDigits = (
    dotIndex === -1 ? unsigned : unsigned.replace(".", "")
  ).replace(/^0+/, "");
  if (!rawDigits) return true;
  const trimmedRaw = rawDigits.replace(/0+$/, "");
  const trailingZeros = rawDigits.length - trimmedRaw.length;
  const parsedExp = expPart ? Number(expPart) : 0;
  if (!Number.isSafeInteger(parsedExp)) return false;
  let exp10 = parsedExp - fracDigits + trailingZeros;
  let scaled = BigInt(trimmedRaw) * 60n;
  while (scaled % 10n === 0n) {
    scaled /= 10n;
    exp10 += 1;
  }
  return exp10 >= -4;
}

/** Carry is retained in the snapshot as exact decimal hours. This compact minute
 * label is informational only; it must never be used as a posting instruction.
 * Remove minute-conversion noise near whole minutes without losing tiny carries. */
export function formatSchoolHoursCarryMinutes(value: string): string {
  const trimmed = value.trim();
  if (!CARRY_DECIMAL_RE.test(trimmed)) return "—";
  const mantissa = trimmed.split(/e/i)[0]!;
  if (!/[1-9]/.test(mantissa)) return "0";
  const minutes = Number(trimmed) * 60;
  if (!Number.isFinite(minutes)) return "—";
  if (minutes === 0) return "≈ 0";
  const whole = Math.round(minutes);
  if (whole !== 0 && Math.abs(minutes - whole) <= 1e-10)
    return whole.toString();
  const rounded = Number(minutes.toFixed(4));
  if (rounded === 0) return "≈ 0";
  const isExact =
    rounded === minutes ||
    (Math.abs(minutes) < 1e11 && isExactFourPlaceMinuteCarry(trimmed));
  return isExact ? rounded.toString() : `≈ ${rounded}`;
}

/** Four-place summaries follow the monthly overview convention, but are never
 * posting instructions. Callers must label them approximate and retain the exact
 * value. A tiny nonzero credit must never appear as zero, even in a summary. */
export function schoolHoursApproximation(
  value: number,
  signed = false,
): string | null {
  const rounded = Number(value.toFixed(4));
  return rounded === value || rounded === 0 || !Number.isFinite(value)
    ? null
    : formatSchoolHours(rounded, signed);
}
