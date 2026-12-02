import { databaseScope } from "~/server/db-scope";

export type MessageOverrideRow = { key: string; value: string };

const MESSAGE_OVERRIDES_CACHE_TTL_MS = 30_000;

let cacheEnabled = !process.env.VITEST && process.env.NODE_ENV !== "test";
const overridesByLocale = new Map<
  string,
  { rows: readonly MessageOverrideRow[]; expiresAt: number }
>();

/** Read cached DB translation overrides for a locale (null on miss, expiry, or scoped tx). */
export function getCachedMessageOverrides(
  locale: string,
): readonly MessageOverrideRow[] | null {
  if (!cacheEnabled || databaseScope.getStore()) return null;
  const entry = overridesByLocale.get(locale);
  if (!entry) return null;
  if (entry.expiresAt <= Date.now()) {
    overridesByLocale.delete(locale);
    return null;
  }
  return entry.rows;
}

/** Store a successful DB override read for a locale (never called on DB failures). */
export function setCachedMessageOverrides(
  locale: string,
  rows: readonly MessageOverrideRow[],
): void {
  if (!cacheEnabled || databaseScope.getStore()) return;
  overridesByLocale.set(locale, {
    rows: rows.map((row) => ({ key: row.key, value: row.value })),
    expiresAt: Date.now() + MESSAGE_OVERRIDES_CACHE_TTL_MS,
  });
}

/** Clear cached overrides immediately after localization writes or language deletion. */
export function invalidateMessageOverridesCache(locale?: string): void {
  if (locale) overridesByLocale.delete(locale);
  else overridesByLocale.clear();
}

/** Test-only toggle so dedicated cache tests can exercise TTL and invalidation explicitly. */
export function setMessageOverridesCacheEnabledForTest(enabled: boolean): void {
  cacheEnabled = enabled;
  overridesByLocale.clear();
}
