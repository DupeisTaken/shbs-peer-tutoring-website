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

/** Test-only inspection helper. */
export function _collatorCacheSizeForTests(): number {
  return collatorCache.size;
}
