import { isPlainRecord } from "./is-plain-record";

export const UNSAFE_KEYS: ReadonlySet<string> = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

function cloneSafeRecord(
  record: Record<string, unknown>,
  ancestors: Set<object>,
): Record<string, unknown> {
  if (ancestors.has(record)) return {};
  ancestors.add(record);
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(record)) {
    if (UNSAFE_KEYS.has(k)) continue;
    out[k] = isPlainRecord(v) ? cloneSafeRecord(v, ancestors) : v;
  }
  ancestors.delete(record);
  return out;
}

function mergeRecords(
  base: Record<string, unknown>,
  override: Record<string, unknown>,
  baseAncestors: Set<object>,
  overrideAncestors: Set<object>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!baseAncestors.has(base)) {
    baseAncestors.add(base);
    for (const [k, v] of Object.entries(base)) {
      if (UNSAFE_KEYS.has(k)) continue;
      out[k] = isPlainRecord(v) ? cloneSafeRecord(v, baseAncestors) : v;
    }
    baseAncestors.delete(base);
  }
  if (overrideAncestors.has(override)) return out;
  overrideAncestors.add(override);
  for (const [k, v] of Object.entries(override)) {
    if (UNSAFE_KEYS.has(k)) continue;
    const existing = Object.hasOwn(out, k) ? out[k] : undefined;
    if (isPlainRecord(existing) && isPlainRecord(v)) {
      out[k] = mergeRecords(existing, v, baseAncestors, overrideAncestors);
    } else if (isPlainRecord(v)) {
      out[k] = cloneSafeRecord(v, overrideAncestors);
    } else {
      out[k] = v;
    }
  }
  overrideAncestors.delete(override);
  return out;
}

/** Recursively merge `override` onto `base` (override wins for non-plain-object leaves),
 * stripping prototype-pollution keys from both inputs without mutating either input or
 * recursing infinitely on cyclic references. */
export function deepMerge(
  base: Record<string, unknown>,
  override: Record<string, unknown>,
): Record<string, unknown> {
  return mergeRecords(base, override, new Set(), new Set());
}
