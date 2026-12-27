export const MAX_COLLATOR_CACHE_ENTRIES = 16;

const COLLATOR_OPTIONS: Intl.CollatorOptions = {
  numeric: true,
  sensitivity: "base",
};

const collatorCache = new Map<string | undefined, Intl.Collator>();

/** Bounded LRU cache of numeric, base-sensitivity `Intl.Collator` instances
 * shared across table and roster sorting paths. Malformed or empty locale tags
 * fall back safely to the runtime default collator without polluting the cache. */
export function getLocaleCollator(locale?: string): Intl.Collator {
  const trimmed = locale?.trim().replace(/_/g, "-");
  const normalized =
    trimmed !== undefined && trimmed.length > 0 ? trimmed : undefined;
  const cached = collatorCache.get(normalized);
  if (cached) {
    collatorCache.delete(normalized);
    collatorCache.set(normalized, cached);
    return cached;
  }
  let key = normalized;
  let collator: Intl.Collator;
  try {
    collator = new Intl.Collator(key, COLLATOR_OPTIONS);
  } catch {
    key = undefined;
    const fallback = collatorCache.get(undefined);
    if (fallback) {
      collatorCache.delete(undefined);
      collatorCache.set(undefined, fallback);
      return fallback;
    }
    collator = new Intl.Collator(undefined, COLLATOR_OPTIONS);
  }
  if (collatorCache.size >= MAX_COLLATOR_CACHE_ENTRIES) {
    const oldest = collatorCache.keys().next();
    if (!oldest.done) collatorCache.delete(oldest.value);
  }
  collatorCache.set(key, collator);
  return collator;
}

export function compareLocaleStrings(
  a: string,
  b: string,
  locale?: string,
): number {
  return getLocaleCollator(locale).compare(a, b);
}

const listFormatCache = new Map<string | undefined, Intl.ListFormat>();

/** Safely lowercase a string for the active locale, normalizing `_` tags and falling back to `.toLowerCase()`. */
export function toLocaleLowerCaseSafe(text: string, locale?: string): string {
  const tag = locale?.trim().replaceAll("_", "-");
  if (!tag) return text.toLowerCase();
  try {
    return text.toLocaleLowerCase(tag);
  } catch {
    return text.toLowerCase();
  }
}

/** Format a list of localized labels using locale-appropriate punctuation (e.g., `、` in ZH, `, ` in EN). */
export function formatLocaleList(
  items: readonly string[],
  locale?: string,
): string {
  if (items.length === 0) return "";
  if (items.length === 1) return items[0]!;
  const normalized = locale?.trim().replaceAll("_", "-");
  const tag = normalized && normalized.length > 0 ? normalized : undefined;
  try {
    let formatter = listFormatCache.get(tag);
    if (!formatter) {
      formatter = new Intl.ListFormat(tag, {
        style: "narrow",
        type: "conjunction",
      });
      if (listFormatCache.size >= MAX_COLLATOR_CACHE_ENTRIES) {
        const oldest = listFormatCache.keys().next();
        if (!oldest.done) listFormatCache.delete(oldest.value);
      }
      listFormatCache.set(tag, formatter);
    }
    return formatter.format(items);
  } catch {
    return items.join(", ");
  }
}

/** Test-only inspection helper. */
export function _collatorCacheSizeForTests(): number {
  return collatorCache.size;
}
