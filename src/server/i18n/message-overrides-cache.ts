import { databaseScope } from "~/server/db-scope";

export type MessageOverrideRow = { key: string; value: string };

const MESSAGE_OVERRIDES_CACHE_TTL_MS = 30_000;
export const MAX_CACHED_OVERRIDE_LOCALES = 64;
const MAX_LOCALE_GEN_ENTRIES = 256;
const MESSAGE_OVERRIDES_CACHE_STATE_KEY = Symbol.for(
  "shbs.server.messageOverridesCacheState",
);

type MessageOverridesCacheState = {
  enabled: boolean;
  generation: number;
  allInvalidatedAtGen: number;
  localeInvalidatedAtGen: Map<string, number>;
  overridesByLocale: Map<
    string,
    { rows: readonly MessageOverrideRow[]; expiresAt: number }
  >;
};

function getMessageOverridesCacheState(): MessageOverridesCacheState {
  const g = globalThis as Record<
    symbol,
    MessageOverridesCacheState | undefined
  >;
  let state = g[MESSAGE_OVERRIDES_CACHE_STATE_KEY];
  if (!state) {
    state = {
      enabled: !process.env.VITEST && process.env.NODE_ENV !== "test",
      generation: 0,
      allInvalidatedAtGen: 0,
      localeInvalidatedAtGen: new Map(),
      overridesByLocale: new Map(),
    };
    g[MESSAGE_OVERRIDES_CACHE_STATE_KEY] = state;
  }
  return state;
}

function latestInvalidationGenerationFor(
  state: MessageOverridesCacheState,
  locale: string,
): number {
  return Math.max(
    state.allInvalidatedAtGen,
    state.localeInvalidatedAtGen.get(locale) ?? 0,
  );
}

/** Monotonic generation counter captured before an async override load starts. */
export function getMessageOverridesCacheGeneration(): number {
  return getMessageOverridesCacheState().generation;
}

/** Read cached DB translation overrides for a locale (null on miss, expiry, or scoped tx). */
export function getCachedMessageOverrides(
  locale: string,
): readonly MessageOverrideRow[] | null {
  const state = getMessageOverridesCacheState();
  if (!state.enabled || databaseScope.getStore()) return null;
  const entry = state.overridesByLocale.get(locale);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    state.overridesByLocale.delete(locale);
    return null;
  }
  return entry.rows;
}

/** Store a successful DB override read for a locale (never called on DB failures). */
export function setCachedMessageOverrides(
  locale: string,
  rows: readonly MessageOverrideRow[],
  expectedGeneration?: number,
  startedAt?: number,
): void {
  const state = getMessageOverridesCacheState();
  if (!state.enabled || databaseScope.getStore()) return;
  if (
    expectedGeneration !== undefined &&
    expectedGeneration < latestInvalidationGenerationFor(state, locale)
  ) {
    return;
  }
  const now = Date.now();
  const expiresAt = (startedAt ?? now) + MESSAGE_OVERRIDES_CACHE_TTL_MS;
  if (expiresAt <= now) return;
  if (
    !state.overridesByLocale.has(locale) &&
    state.overridesByLocale.size >= MAX_CACHED_OVERRIDE_LOCALES
  ) {
    for (const [cachedLocale, entry] of state.overridesByLocale) {
      if (entry.expiresAt <= now) state.overridesByLocale.delete(cachedLocale);
    }
    while (state.overridesByLocale.size >= MAX_CACHED_OVERRIDE_LOCALES) {
      const oldestLocale = state.overridesByLocale.keys().next().value;
      if (oldestLocale === undefined) break;
      state.overridesByLocale.delete(oldestLocale);
    }
  }
  state.overridesByLocale.set(locale, {
    rows: rows.map((row) => ({ key: row.key, value: row.value })),
    expiresAt,
  });
}

/** Read or load DB translation overrides with generation-counter race protection. */
export async function readCachedMessageOverrides(
  locale: string,
  loader: () => Promise<readonly MessageOverrideRow[]>,
): Promise<readonly MessageOverrideRow[]> {
  const cached = getCachedMessageOverrides(locale);
  if (cached) return cached;
  const generation = getMessageOverridesCacheGeneration();
  const startedAt = Date.now();
  const rows = await loader();
  setCachedMessageOverrides(locale, rows, generation, startedAt);
  return rows;
}

/** Clear cached overrides immediately after localization writes or language deletion. */
export function invalidateMessageOverridesCache(locale?: string): void {
  const state = getMessageOverridesCacheState();
  state.generation += 1;
  if (locale) {
    state.overridesByLocale.delete(locale);
    if (
      !state.localeInvalidatedAtGen.has(locale) &&
      state.localeInvalidatedAtGen.size >= MAX_LOCALE_GEN_ENTRIES
    ) {
      state.allInvalidatedAtGen = state.generation;
      state.localeInvalidatedAtGen.clear();
    } else {
      state.localeInvalidatedAtGen.set(locale, state.generation);
    }
  } else {
    state.allInvalidatedAtGen = state.generation;
    state.localeInvalidatedAtGen.clear();
    state.overridesByLocale.clear();
  }
}

/** Test-only toggle so dedicated cache tests can exercise TTL and invalidation explicitly. */
export function setMessageOverridesCacheEnabledForTest(enabled: boolean): void {
  const state = getMessageOverridesCacheState();
  state.enabled = enabled;
  invalidateMessageOverridesCache();
}

/** Return the active cached locale count (for isolated unit/property tests). */
export function messageOverridesCacheSizeForTest(): number {
  return getMessageOverridesCacheState().overridesByLocale.size;
}
