/** True when `value` is a non-null, non-array object suitable for keyed record access. */
export function isPlainRecord(
  value: unknown,
): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
