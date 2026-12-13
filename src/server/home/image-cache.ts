export type CachedHomeImage = {
  data: Uint8Array;
  mimeType: string;
};

type CacheEntry = {
  image: CachedHomeImage;
  expiresAt: number;
};

export const HOME_IMAGE_CACHE_MAX_BYTES = 8 * 1024 * 1024; // 8 MiB hard ceiling
export const HOME_IMAGE_CACHE_MAX_ENTRIES = 16;
export const HOME_IMAGE_CACHE_TTL_MS = 60_000;
const MAX_SINGLE_CACHEABLE_BYTES = 2 * 1024 * 1024;

const HOME_IMAGE_CACHE_STATE_KEY = Symbol.for(
  "shbs.server.homeImageCacheState",
);

type HomeImageCacheState = {
  enabled: boolean;
  generation: number;
  entries: Map<string, CacheEntry>;
  inFlight: Map<string, Promise<CachedHomeImage | null>>;
  totalBytes: number;
};

/**
 * Store cache state on `globalThis` so separate Next.js standalone entry bundles
 * (`/api/images/[id]` and `/api/trpc/[trpc]` `home.deleteImage`) share one
 * cache and immediate deletion invalidation always reaches the serving route.
 */
function getState(): HomeImageCacheState {
  const g = globalThis as Record<symbol, HomeImageCacheState | undefined>;
  let state = g[HOME_IMAGE_CACHE_STATE_KEY];
  if (!state) {
    state = {
      enabled: !process.env.VITEST && process.env.NODE_ENV !== "test",
      generation: 0,
      entries: new Map(),
      inFlight: new Map(),
      totalBytes: 0,
    };
    g[HOME_IMAGE_CACHE_STATE_KEY] = state;
  }
  return state;
}

function evictEntry(state: HomeImageCacheState, id: string): void {
  const existing = state.entries.get(id);
  if (!existing) return;
  state.entries.delete(id);
  state.totalBytes = Math.max(
    0,
    state.totalBytes - existing.image.data.byteLength,
  );
}

function pruneAndFit(
  state: HomeImageCacheState,
  incomingBytes: number,
  now: number,
): void {
  for (const [key, entry] of state.entries) {
    if (entry.expiresAt <= now) {
      evictEntry(state, key);
    }
  }
  while (
    state.entries.size >= HOME_IMAGE_CACHE_MAX_ENTRIES ||
    state.totalBytes + incomingBytes > HOME_IMAGE_CACHE_MAX_BYTES
  ) {
    const oldestKey = state.entries.keys().next().value;
    if (oldestKey === undefined) break;
    evictEntry(state, oldestKey);
  }
}

/**
 * Read an immutable `HomeImage` row with in-flight singleflight coalescing,
 * generation-guarded invalidation, and a strictly byte-bounded LRU cache
 * (<= 8 MiB, <= 16 entries, 60 s TTL).
 */
export async function readHomeImageWithCache(
  id: string,
  load: () => Promise<CachedHomeImage | null>,
): Promise<CachedHomeImage | null> {
  const state = getState();
  const now = Date.now();
  if (state.enabled) {
    const hit = state.entries.get(id);
    if (hit) {
      if (hit.expiresAt > now) {
        // Refresh LRU position.
        state.entries.delete(id);
        state.entries.set(id, hit);
        return hit.image;
      }
      evictEntry(state, id);
    }
  }

  const pending = state.inFlight.get(id);
  if (pending) return pending;

  const startGeneration = state.generation;
  const task = (async () => {
    const image = await load();
    if (
      state.enabled &&
      state.generation === startGeneration &&
      image &&
      image.data.byteLength <= MAX_SINGLE_CACHEABLE_BYTES &&
      image.data.byteLength <= HOME_IMAGE_CACHE_MAX_BYTES
    ) {
      const writeNow = Date.now();
      evictEntry(state, id);
      pruneAndFit(state, image.data.byteLength, writeNow);
      state.entries.set(id, {
        image,
        expiresAt: writeNow + HOME_IMAGE_CACHE_TTL_MS,
      });
      state.totalBytes += image.data.byteLength;
    }
    return image;
  })();

  state.inFlight.set(id, task);
  try {
    return await task;
  } finally {
    if (state.inFlight.get(id) === task) {
      state.inFlight.delete(id);
    }
  }
}

/** Evict one deleted image (or clear all) immediately and bump generation to fence in-flight loads. */
export function invalidateHomeImageCache(id?: string): void {
  const state = getState();
  state.generation += 1;
  if (id) {
    evictEntry(state, id);
  } else {
    state.entries.clear();
    state.totalBytes = 0;
  }
}

export function setHomeImageCacheEnabledForTest(enabled: boolean): void {
  const state = getState();
  state.enabled = enabled;
  state.generation += 1;
  state.entries.clear();
  state.inFlight.clear();
  state.totalBytes = 0;
}

export function homeImageCacheStatsForTest(): {
  entries: number;
  bytes: number;
} {
  const state = getState();
  return { entries: state.entries.size, bytes: state.totalBytes };
}
