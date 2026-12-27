import { createHash } from "node:crypto";

/** JSONB preserves values and array order, but not object insertion order. */
export const canonicalJson = (item: unknown): unknown =>
  Array.isArray(item)
    ? item.map(canonicalJson)
    : item && typeof item === "object" && !(item instanceof Date)
      ? Object.fromEntries(
          Object.entries(item)
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([key, next]) => [key, canonicalJson(next)]),
        )
      : item;

export function fingerprint(value: unknown): string {
  // JSONB reorders nested object keys. New authority evidence uses a canonical digest;
  // old immutable fingerprints retain their original algorithm and evidence shape.
  const modern =
    value &&
    typeof value === "object" &&
    ("authorityContext" in value || "reviewAuthority" in value);
  return createHash("sha256")
    .update(JSON.stringify(modern ? canonicalJson(value) : value))
    .digest("hex");
}
