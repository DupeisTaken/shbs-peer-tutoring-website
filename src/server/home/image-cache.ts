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

let cacheEnabled = !process.env.VITEST && process.env.NODE_ENV !== "test";
const entries = new Map<string, CacheEntry>();
const inFlight = new Map<string, Promise<CachedHomeImage | null>>();
let totalBytes = 0;

function evictEntry(id: string): void {
  const existing = entries.get(id);
  if (!existing) return;
  entries.delete(id);
  totalBytes = Math.max(0, totalBytes - existing.image.data.byteLength);
}

function pruneAndFit(incomingBytes: number, now: number): void {
  for (const [key, entry] of entries) {
    if (entry.expiresAt <= now) {
      evictEntry(key);
    }
  }
  while (
    entries.size >= HOME_IMAGE_CACHE_MAX_ENTRIES ||
    totalBytes + incomingBytes > HOME_IMAGE_CACHE_MAX_BYTES
  ) {
    const oldestKey = entries.keys().next().value;
    if (oldestKey === undefined) break;
    evictEntry(oldestKey);
  }
}

/**
 * Read an immutable `HomeImage` row with in-flight singleflight coalescing and
 * a strictly byte-bounded LRU cache (<= 8 MiB, <= 16 entries, 60 s TTL).
 * Concurrent bursts for the same landing image execute one DB read and share one buffer.
 */
export async function readHomeImageWithCache(
  id: string,
  load: () => Promise<CachedHomeImage | null>,
): Promise<CachedHomeImage | null> {
  const now = Date.now();
  if (cacheEnabled) {
    const hit = entries.get(id);
    if (hit) {
      if (hit.expiresAt > now) {
        // Refresh LRU position.
        entries.delete(id);
        entries.set(id, hit);
        return hit.image;
      }
      evictEntry(id);
    }
  }

  const pending = inFlight.get(id);
  if (pending) return pending;

  const task = (async () => {
    const image = await load();
    if (
      cacheEnabled &&
      image &&
      image.data.byteLength <= MAX_SINGLE_CACHEABLE_BYTES &&
      image.data.byteLength <= HOME_IMAGE_CACHE_MAX_BYTES
    ) {
      const writeNow = Date.now();
      evictEntry(id);
      pruneAndFit(image.data.byteLength, writeNow);
      entries.set(id, {
        image,
        expiresAt: writeNow + HOME_IMAGE_CACHE_TTL_MS,
      });
      totalBytes += image.data.byteLength;
    }
    return image;
  })();

  inFlight.set(id, task);
  try {
    return await task;
  } finally {
    if (inFlight.get(id) === task) {
      inFlight.delete(id);
    }
  }
}

/** Evict one deleted image (or clear all) immediately. */
export function invalidateHomeImageCache(id?: string): void {
  if (id) {
    evictEntry(id);
  } else {
    entries.clear();
    totalBytes = 0;
  }
}

export function setHomeImageCacheEnabledForTest(enabled: boolean): void {
  cacheEnabled = enabled;
  entries.clear();
  inFlight.clear();
  totalBytes = 0;
}

export function homeImageCacheStatsForTest(): {
  entries: number;
  bytes: number;
} {
  return { entries: entries.size, bytes: totalBytes };
}
