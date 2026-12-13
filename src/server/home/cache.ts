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

const HOME_CACHE_STATE_KEY = Symbol.for("shbs.server.homeCacheState");

type CacheEntry = {
  value: unknown;
  expiresAt: number;
};

type HomeCacheState = {
  enabled: boolean;
  generation: number;
  cacheByDb: WeakMap<object, Map<string, CacheEntry>>;
};

function getHomeCacheState(): HomeCacheState {
  const g = globalThis as Record<symbol, HomeCacheState | undefined>;
  let state = g[HOME_CACHE_STATE_KEY];
  if (!state) {
    state = {
      enabled: !process.env.VITEST && process.env.NODE_ENV !== "test",
      generation: 0,
      cacheByDb: new WeakMap(),
    };
    g[HOME_CACHE_STATE_KEY] = state;
  }
  return state;
}

/** Clear all cached public home/about snapshots after any CMS or leadership write. */
export function invalidateHomeCache(): void {
  const state = getHomeCacheState();
  state.generation += 1;
  state.cacheByDb = new WeakMap();
}

/** Test-only toggle so dedicated cache tests can exercise TTL and invalidation explicitly. */
export function setHomeCacheEnabledForTest(enabled: boolean): void {
  const state = getHomeCacheState();
  state.enabled = enabled;
  invalidateHomeCache();
}

export type ReadCachedHomeOptions<T = unknown> = {
  ttlMs?: number;
  /** Optional predicate to skip caching transient or unauthenticated miss results (e.g. 404 slugs). */
  shouldCache?: (value: T) => boolean;
};

export async function readCachedHomeData<T>(
  db: object,
  key: string,
  loader: () => Promise<T>,
  ttlOrOptions: number | ReadCachedHomeOptions<T> = DEFAULT_HOME_CACHE_TTL_MS,
): Promise<T> {
  const ttlMs =
    typeof ttlOrOptions === "number"
      ? ttlOrOptions
      : (ttlOrOptions.ttlMs ?? DEFAULT_HOME_CACHE_TTL_MS);
  const shouldCache =
    typeof ttlOrOptions === "number" ? undefined : ttlOrOptions.shouldCache;
  const state = getHomeCacheState();
  const cacheable =
    state.enabled && "$connect" in db && !databaseScope.getStore();
  if (!cacheable) {
    return loader();
  }
  const startedAt = Date.now();
  const existingStore = state.cacheByDb.get(db);
  if (existingStore) {
    const existing = existingStore.get(key);
    if (existing) {
      if (existing.expiresAt > startedAt) {
        // Refresh insertion order on hit so hot entries stay protected under LRU eviction.
        existingStore.delete(key);
        existingStore.set(key, existing);
        return existing.value as T;
      }
      existingStore.delete(key);
    }
  }
  const generation = state.generation;
  const value = await loader();
  const writeNow = Date.now();
  const expiresAt = startedAt + ttlMs;
  if (
    state.enabled &&
    state.generation === generation &&
    !databaseScope.getStore() &&
    expiresAt > writeNow &&
    (!shouldCache || shouldCache(value))
  ) {
    let store = state.cacheByDb.get(db);
    if (!store) {
      store = new Map();
      state.cacheByDb.set(db, store);
    }
    if (!store.has(key) && store.size >= MAX_CACHE_ENTRIES) {
      // Evict expired entries first, then least-recently-used entry to stay bounded.
      for (const [k, entry] of store) {
        if (entry.expiresAt <= writeNow) store.delete(k);
      }
      if (store.size >= MAX_CACHE_ENTRIES) {
        const oldest = store.keys().next().value;
        if (oldest !== undefined) store.delete(oldest);
      }
    }
    store.delete(key);
    store.set(key, { value, expiresAt });
  }
  return value;
}
