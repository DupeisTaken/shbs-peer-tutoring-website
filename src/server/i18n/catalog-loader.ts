import { existsSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import type { Locale } from "~/i18n/config";

/**
 * Bounded LRU cap on parsed on-disk `messages/<locale>.json` catalogs shared via `globalThis`.
 * Keeping >= 3 slots allows EN/ZH (plus active secondary locales) to stay warm in memory while
 * rarely used locales can be evicted and garbage-collected instead of being pinned forever by
 * permanent ESM module imports (~4.85 MB JSON / ~25 MB parsed V8 objects across all 8 locales).
 */
export const MAX_LOADED_MESSAGE_CATALOGS = 4;

type CatalogEvictionListener = (evictedLocale: Locale) => void;

type CatalogLoaderGlobalState = typeof globalThis & {
  shbsMessageCatalogLru?: Map<Locale, Record<string, unknown>>;
  shbsMessageCatalogInFlight?: Map<Locale, Promise<Record<string, unknown>>>;
  shbsMessageCatalogEvictionListeners?: Set<CatalogEvictionListener>;
};

function getCatalogState(): {
  cache: Map<Locale, Record<string, unknown>>;
  inFlight: Map<Locale, Promise<Record<string, unknown>>>;
  evictionListeners: Set<CatalogEvictionListener>;
} {
  const g = globalThis as CatalogLoaderGlobalState;
  g.shbsMessageCatalogLru ??= new Map();
  g.shbsMessageCatalogInFlight ??= new Map();
  g.shbsMessageCatalogEvictionListeners ??= new Set();
  return {
    cache: g.shbsMessageCatalogLru,
    inFlight: g.shbsMessageCatalogInFlight,
    evictionListeners: g.shbsMessageCatalogEvictionListeners,
  };
}

/** Register a callback invoked whenever a locale is evicted from the raw catalog LRU. */
export function onMessageCatalogEvicted(
  listener: CatalogEvictionListener,
): () => void {
  const { evictionListeners } = getCatalogState();
  evictionListeners.add(listener);
  return () => {
    evictionListeners.delete(listener);
  };
}

function resolveMessageCatalogPath(locale: Locale): string {
  const fileName = `${locale}.json`;
  const cwdCandidate = path.join(process.cwd(), "messages", fileName);
  if (existsSync(cwdCandidate)) return cwdCandidate;
  return path.resolve(import.meta.dirname, "../../../messages", fileName);
}

function parseCatalogJson(
  raw: string,
  locale: Locale,
): Record<string, unknown> {
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Invalid message catalog JSON for locale "${locale}"`);
  }
  return parsed as Record<string, unknown>;
}

function putCatalogLru(
  cache: Map<Locale, Record<string, unknown>>,
  locale: Locale,
  catalog: Record<string, unknown>,
): Record<string, unknown> {
  const evicted: Locale[] = [];
  if (cache.has(locale)) {
    cache.delete(locale);
  } else {
    while (cache.size >= MAX_LOADED_MESSAGE_CATALOGS) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
      evicted.push(oldest);
    }
  }
  cache.set(locale, catalog);
  if (evicted.length > 0) {
    const { evictionListeners } = getCatalogState();
    for (const evictedLocale of evicted) {
      for (const listener of evictionListeners) {
        listener(evictedLocale);
      }
    }
  }
  return catalog;
}

function shouldBypassCatalogCache(): boolean {
  // In `next dev`, read fresh JSON from disk so HMR edits to `messages/*.json`
  // take effect immediately without restarting the dev server.
  return process.env.NODE_ENV === "development";
}

/**
 * Load a built-in locale catalog asynchronously from disk through the shared `globalThis` LRU.
 * Concurrent cold reads for the same locale coalesce onto a single disk read and JSON parse.
 */
export async function loadMessageCatalog(
  locale: Locale,
): Promise<Record<string, unknown>> {
  if (shouldBypassCatalogCache()) {
    const raw = await readFile(resolveMessageCatalogPath(locale), "utf8");
    return parseCatalogJson(raw, locale);
  }
  const { cache, inFlight } = getCatalogState();
  const cached = cache.get(locale);
  if (cached) {
    // Refresh recency for LRU ordering.
    cache.delete(locale);
    cache.set(locale, cached);
    return cached;
  }

  const existing = inFlight.get(locale);
  if (existing) return existing;

  const pending = (async () => {
    const raw = await readFile(resolveMessageCatalogPath(locale), "utf8");
    // If an overlapping synchronous caller populated the cache while the async
    // disk read was in flight, reuse the winning object without double-parsing.
    const raced = cache.get(locale);
    if (raced) {
      cache.delete(locale);
      cache.set(locale, raced);
      return raced;
    }
    const parsed = parseCatalogJson(raw, locale);
    return putCatalogLru(cache, locale, parsed);
  })().finally(() => {
    if (inFlight.get(locale) === pending) {
      inFlight.delete(locale);
    }
  });
  inFlight.set(locale, pending);
  return pending;
}

/**
 * Synchronous counterpart for sync server utilities (`landingDefault`, `validateInterfaceMessage`).
 * Reuses the exact same `globalThis` LRU cache so async and sync callers never double-load files.
 */
export function loadMessageCatalogSync(locale: Locale): Record<string, unknown> {
  if (shouldBypassCatalogCache()) {
    const raw = readFileSync(resolveMessageCatalogPath(locale), "utf8");
    return parseCatalogJson(raw, locale);
  }
  const { cache } = getCatalogState();
  const cached = cache.get(locale);
  if (cached) {
    cache.delete(locale);
    cache.set(locale, cached);
    return cached;
  }
  const raw = readFileSync(resolveMessageCatalogPath(locale), "utf8");
  const parsed = parseCatalogJson(raw, locale);
  return putCatalogLru(cache, locale, parsed);
}

/** Current cached catalog count (for isolated unit/property tests). */
export function loadedMessageCatalogCountForTest(): number {
  return getCatalogState().cache.size;
}

/** Clear the on-disk catalog LRU cache (for isolated unit/property tests). */
export function resetLoadedMessageCatalogCacheForTest(): void {
  const { cache, inFlight } = getCatalogState();
  cache.clear();
  inFlight.clear();
}
