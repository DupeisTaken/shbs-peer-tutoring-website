export const MAX_COLLATOR_CACHE_ENTRIES = 16;

const COLLATOR_OPTIONS: Intl.CollatorOptions = {
  numeric: true,
  sensitivity: "base",
};

const collatorCache = new Map<string | undefined, Intl.Collator>();

/** Bounded LRU cache of numeric, base-sensitivity `Intl.Collator` instances
 * shared across table and roster sorting paths. */
export function getLocaleCollator(locale?: string): Intl.Collator {
  const cached = collatorCache.get(locale);
  if (cached) {
    collatorCache.delete(locale);
    collatorCache.set(locale, cached);
    return cached;
  }
  const collator = new Intl.Collator(locale, COLLATOR_OPTIONS);
  if (collatorCache.size >= MAX_COLLATOR_CACHE_ENTRIES) {
    const oldest = collatorCache.keys().next();
    if (!oldest.done) collatorCache.delete(oldest.value);
  }
  collatorCache.set(locale, collator);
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
