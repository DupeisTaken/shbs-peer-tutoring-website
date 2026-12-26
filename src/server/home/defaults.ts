import { DEFAULT_LOCALE, isLocale, type Locale } from "~/i18n/config";
import { loadMessageCatalogSync } from "~/server/i18n/catalog-loader";

/**
 * Bundled `landing.*` defaults, flattened to dot-paths (e.g. "features.students.title"). These are
 * the values the landing page shows when a HomeContent override is absent, so the editor displays
 * them as placeholders / "revert to default" targets. A missing per-locale string falls back to
 * English — matching how the rest of the app resolves an untranslated key.
 *
 * Loaded lazily on demand from disk via `loadMessageCatalogSync` and sliced strictly to the ~2 KB
 * `landing` subtree per locale (~16 KB max across all 8 locales), instead of statically importing
 * all 8 full 4.85 MB catalogs permanently into RAM.
 */

type Json = Record<string, unknown>;

type LandingDefaultsGlobalState = typeof globalThis & {
  shbsLandingDefaultsCache?: Map<Locale, Record<string, string>>;
};

function getLandingCache(): Map<Locale, Record<string, string>> {
  const g = globalThis as LandingDefaultsGlobalState;
  g.shbsLandingDefaultsCache ??= new Map();
  return g.shbsLandingDefaultsCache;
}

function flattenLanding(messages: Json): Record<string, string> {
  const landing = (messages.landing ?? {}) as Json;
  const out: Record<string, string> = {};
  const walk = (obj: Json, prefix: string) => {
    for (const [k, v] of Object.entries(obj)) {
      const key = prefix ? `${prefix}.${k}` : k;
      if (v && typeof v === "object" && !Array.isArray(v)) {
        walk(v as Json, key);
      } else if (typeof v === "string") {
        out[key] = v;
      }
    }
  };
  walk(landing, "");
  return out;
}

function getFlattenedLanding(locale: Locale): Record<string, string> {
  const cache = getLandingCache();
  const cached = cache.get(locale);
  if (cached) return cached;
  const flattened = flattenLanding(loadMessageCatalogSync(locale));
  cache.set(locale, flattened);
  return flattened;
}

/** The bundled `landing.<key>` default for a locale (English fallback); null if no such default. */
export function landingDefault(locale: string, key: string): string | null {
  if (isLocale(locale)) {
    const local = getFlattenedLanding(locale);
    if (Object.hasOwn(local, key)) return local[key]!;
  }
  const en = getFlattenedLanding(DEFAULT_LOCALE);
  return Object.hasOwn(en, key) ? en[key]! : null;
}
