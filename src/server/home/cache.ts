import { databaseScope } from "~/server/db-scope";

/**
 * Short-lived, mutation-invalidated in-memory cache for public landing/about CMS
 * reads and counting-only aggregate stats.
 *
 * Follows the same safety contract as `src/server/program/features.ts` and
 * `src/server/i18n/languages.ts`:
 * - Automatically disabled in `VITEST` / `NODE_ENV === "test"` unless explicitly
 *   enabled by a dedicated cache unit test.
 * - Never used inside an active transaction or `databaseScope` (only root
 *   `PrismaClient` instances with `$connect`).
 * - Explicitly invalidated on every `home.*` mutation and leadership transfer.
 */
const DEFAULT_HOME_CACHE_TTL_MS = 30_000;
export const ABOUT_STATS_CACHE_TTL_MS = 60_000;
const MAX_CACHE_ENTRIES = 256;

let homeCacheEnabled =
  !process.env.VITEST && process.env.NODE_ENV !== "test";

type CacheEntry = {
  value: unknown;
  expiresAt: number;
};

let cacheByDb = new WeakMap<object, Map<string, CacheEntry>>();

/** Clear all cached public home/about snapshots after any CMS or leadership write. */
export function invalidateHomeCache(): void {
  cacheByDb = new WeakMap();
}

/** Test-only toggle so dedicated cache tests can exercise TTL and invalidation explicitly. */
export function setHomeCacheEnabledForTest(enabled: boolean): void {
  homeCacheEnabled = enabled;
  invalidateHomeCache();
}

export async function readCachedHomeData<T>(
  db: object,
  key: string,
  loader: () => Promise<T>,
  ttlMs = DEFAULT_HOME_CACHE_TTL_MS,
): Promise<T> {
  const cacheable =
    homeCacheEnabled && "$connect" in db && !databaseScope.getStore();
  if (!cacheable) {
    return loader();
  }
  const now = Date.now();
  let store = cacheByDb.get(db);
  if (store) {
    const existing = store.get(key);
    if (existing && existing.expiresAt > now) {
      return existing.value as T;
    }
  }
  const value = await loader();
  store ??= new Map();
  if (store.size >= MAX_CACHE_ENTRIES) {
    // Evict expired entries first, then oldest insertion to stay bounded.
    for (const [k, entry] of store) {
      if (entry.expiresAt <= now) store.delete(k);
    }
    if (store.size >= MAX_CACHE_ENTRIES) {
      const oldest = store.keys().next().value;
      if (oldest !== undefined) store.delete(oldest);
    }
  }
  store.set(key, { value, expiresAt: now + ttlMs });
  cacheByDb.set(db, store);
  return value;
}
