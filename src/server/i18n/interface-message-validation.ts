import { TRPCError } from "@trpc/server";
import { DEFAULT_LOCALE, isLocale, type Locale } from "~/i18n/config";
import { translationMessageCompatibility } from "~/lib/translation-message-contract";
import { loadMessageCatalogSync } from "~/server/i18n/catalog-loader";

/** Bounded LRU cache of flattened interface message catalogs (avoids re-flattening ~8,400 keys per call). */
export const MAX_FLATTENED_MESSAGE_CACHE_ENTRIES = 4;

type FlattenedLocaleEntry = {
  flat: Readonly<Record<string, string>>;
  sortedKeys: readonly string[];
};

type FlattenedMessageCacheGlobalState = typeof globalThis & {
  shbsFlattenedMessagesLru?: Map<Locale, FlattenedLocaleEntry>;
};

function getFlattenedCache(): Map<Locale, FlattenedLocaleEntry> {
  const g = globalThis as FlattenedMessageCacheGlobalState;
  g.shbsFlattenedMessagesLru ??= new Map();
  return g.shbsFlattenedMessagesLru;
}

function flatten(
  obj: Record<string, unknown>,
  prefix = "",
  out: Record<string, string> = {},
): Record<string, string> {
  for (const [key, value] of Object.entries(obj)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (value && typeof value === "object" && !Array.isArray(value))
      flatten(value as Record<string, unknown>, path, out);
    else if (typeof value === "string") out[path] = value;
  }
  return out;
}

function getFlattenedLocaleEntry(locale: Locale): FlattenedLocaleEntry {
  const cache = getFlattenedCache();
  const cached = cache.get(locale);
  if (cached) {
    cache.delete(locale);
    cache.set(locale, cached);
    return cached;
  }
  const flat = flatten(loadMessageCatalogSync(locale));
  const entry: FlattenedLocaleEntry = {
    flat,
    sortedKeys: Object.keys(flat).sort(),
  };
  while (cache.size >= MAX_FLATTENED_MESSAGE_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
  cache.set(locale, entry);
  return entry;
}

/** Clear cached flattened maps (for isolated unit/property tests). */
export function resetFlattenedMessageCacheForTest(): void {
  getFlattenedCache().clear();
}

/** Return the active flattened map cache size (for isolated unit/property tests). */
export function flattenedMessageCacheSizeForTest(): number {
  return getFlattenedCache().size;
}

/** The writer and review-request admission share the same trusted message bases. */
export function interfaceMessageBases(locale: string) {
  const englishEntry = getFlattenedLocaleEntry(DEFAULT_LOCALE);
  const localEntry = isLocale(locale)
    ? getFlattenedLocaleEntry(locale)
    : englishEntry;
  return {
    english: englishEntry.flat,
    local: localEntry.flat,
    sortedKeys: englishEntry.sortedKeys,
  };
}

/** This validates content only. Actual language existence and actor authority
 * remain under the caller's existing destination lock and permission boundary. */
export function validateInterfaceMessage(
  locale: string,
  key: string,
  value: string,
) {
  const { english, local } = interfaceMessageBases(locale);
  const source = Object.hasOwn(english, key) ? english[key] : undefined;
  const base = (Object.hasOwn(local, key) ? local[key] : undefined) ?? source;
  if (!source)
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Unknown translation key.",
    });
  // Explicit clear/default repair retains the existing draft/publication boundary.
  if (value.trim() && value !== base) {
    const compatibility = translationMessageCompatibility(source, value);
    if (!compatibility.compatible) {
      if (compatibility.reason === "source-syntax")
        throw new TRPCError({
          code: "INTERNAL_SERVER_ERROR",
          message:
            "The source message cannot be validated. Leave the current translation unchanged and contact the program team.",
        });
      const details =
        compatibility.reason === "arguments"
          ? [
              compatibility.missing.length
                ? `Missing: ${compatibility.missing.join(", ")}.`
                : "",
              compatibility.unexpected.length
                ? `Unexpected: ${compatibility.unexpected.join(", ")}.`
                : "",
              compatibility.changed.length
                ? `Changed value type: ${compatibility.changed.join(", ")}.`
                : "",
            ]
              .filter(Boolean)
              .join(" ")
          : "Invalid ICU syntax. Check placeholders and plural clauses.";
      throw new TRPCError({
        code: "BAD_REQUEST",
        message: `${details} Keep the source argument names, value types and rich-text tags. Correct the translation or clear it to use the default. Reject an older incompatible draft and submit a corrected draft.`,
      });
    }
  }
  return { base };
}
