import { db } from "~/server/db";
import { databaseScope } from "~/server/db-scope";
import {
  DEFAULT_LOCALE,
  LOCALES,
  LOCALE_LABELS,
  isDefaultEnabledLocale,
  isLocale,
} from "~/i18n/config";

const LANGUAGES_CACHE_TTL_MS = 30_000;
const LANGUAGES_CACHE_STATE_KEY = Symbol.for("shbs.server.languagesCacheState");

type LanguagesCacheState = {
  enabled: boolean;
  generation: number;
  entry: { value: LanguageInfo[]; expiresAt: number } | null;
};

function getLanguagesCacheState(): LanguagesCacheState {
  const g = globalThis as Record<symbol, LanguagesCacheState | undefined>;
  let state = g[LANGUAGES_CACHE_STATE_KEY];
  if (!state) {
    state = {
      enabled: !process.env.VITEST && process.env.NODE_ENV !== "test",
      generation: 0,
      entry: null,
    };
    g[LANGUAGES_CACHE_STATE_KEY] = state;
  }
  return state;
}

/** Clear cached public languages after any language addition, toggle, reorder, or deletion. */
export function invalidateLanguagesCache(): void {
  const state = getLanguagesCacheState();
  state.generation += 1;
  state.entry = null;
}

/** Test-only toggle so dedicated cache tests can exercise TTL and invalidation explicitly. */
export function setLanguagesCacheEnabledForTest(enabled: boolean): void {
  const state = getLanguagesCacheState();
  state.enabled = enabled;
  invalidateLanguagesCache();
}

export type LanguageInfo = {
  code: string;
  label: string;
  builtIn: boolean;
  enabled: boolean;
};

export type StoredLanguage = LanguageInfo & { sortOrder: number };
export type ListLanguageOptions = { includeDisabled?: boolean };

/**
 * Merge stored language settings with the bundled catalogs. Keeping this transformation pure makes
 * visibility rules testable without a database and preserves English as the reliable fallback.
 */
export function mergeLanguages(
  rows: StoredLanguage[],
  { includeDisabled = false }: ListLanguageOptions = {},
): LanguageInfo[] {
  const present = new Set(rows.map((row) => row.code));
  const merged = rows.map((row) => ({
    ...row,
    builtIn: row.builtIn || isLocale(row.code),
    enabled: row.code === DEFAULT_LOCALE || row.enabled,
  }));

  LOCALES.forEach((code, index) => {
    if (!present.has(code)) {
      merged.push({
        code,
        label: LOCALE_LABELS[code] ?? code,
        builtIn: true,
        enabled: isDefaultEnabledLocale(code),
        sortOrder: 1000 + index,
      });
    }
  });

  merged.sort(
    (a, b) => a.sortOrder - b.sortOrder || a.code.localeCompare(b.code),
  );
  return merged
    .filter((language) => includeDisabled || language.enabled)
    .map(({ code, label, builtIn, enabled }) => ({
      code,
      label,
      builtIn,
      enabled,
    }));
}

/** Management must distinguish missing rows from a failed catalogue read. */
export async function listManagedLanguages(): Promise<LanguageInfo[]> {
  const rows = await db.language.findMany({
    orderBy: [{ sortOrder: "asc" }, { code: "asc" }],
  });
  return mergeLanguages(rows, { includeDisabled: true });
}

/** Public rendering deliberately retains bundled enabled languages during outages. */
export async function listLanguages(): Promise<LanguageInfo[]> {
  const state = getLanguagesCacheState();
  const cacheable = state.enabled && !databaseScope.getStore();
  const startedAt = Date.now();
  if (cacheable && state.entry) {
    if (state.entry.expiresAt > startedAt) {
      return state.entry.value.map((language) => ({ ...language }));
    }
    state.entry = null;
  }
  const generation = state.generation;
  try {
    const rows = await db.language.findMany({
      orderBy: [{ sortOrder: "asc" }, { code: "asc" }],
    });
    const merged = mergeLanguages(rows);
    const expiresAt = startedAt + LANGUAGES_CACHE_TTL_MS;
    if (
      cacheable &&
      state.enabled &&
      state.generation === generation &&
      !databaseScope.getStore() &&
      expiresAt > Date.now()
    ) {
      state.entry = {
        value: merged,
        expiresAt,
      };
      return merged.map((language) => ({ ...language }));
    }
    return merged;
  } catch {
    return mergeLanguages([]);
  }
}
