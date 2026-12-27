/** True when `value` is a plain object record (Object.prototype or null prototype),
 * excluding arrays, built-in instances (Date, RegExp, Map, Set), and class instances. */
export function isPlainRecord(
  value: unknown,
): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value) as unknown;
  return (
    proto === null ||
    proto === Object.prototype ||
    Object.getPrototypeOf(proto) === null
  );
}
