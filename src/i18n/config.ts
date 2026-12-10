/**
 * Client-safe i18n constants (no `next/headers`, so this can be imported from client
 * components like the language switcher). The request config lives in ./request.ts.
 */
export const LOCALES = ["en", "zh", "es", "ja", "ko", "el", "de", "fr"] as const;
export type Locale = (typeof LOCALES)[number];
export const DEFAULT_LOCALE: Locale = "en";

/**
 * Languages that are ready for the public picker on a fresh install. Other bundled catalogs stay
 * available to translators, but start hidden until a language manager publishes them.
 */
export const DEFAULT_ENABLED_LOCALES: readonly Locale[] = ["en", "zh"];

/**
 * A FIXED default time zone for date/time formatting. Must be a constant (not the host's local
 * zone) so the server and client agree — otherwise next-intl warns ENVIRONMENT_FALLBACK and dates
 * can hydrate mismatched. Existing installations default to China Standard Time; admins can change the persisted program setting.
 */
export const DEFAULT_TIME_ZONE = "Asia/Shanghai";

export const LOCALE_LABELS: Record<Locale, string> = {
  en: "English",
  zh: "中文",
  es: "Español",
  ja: "日本語",
  ko: "한국어",
  el: "Ελληνικά",
  de: "Deutsch",
  fr: "Français",
};

const RTL_PRIMARY_SUBTAGS = new Set([
  "ar",
  "he",
  "fa",
  "ur",
  "ps",
  "sd",
  "ug",
  "yi",
  "dv",
  "ku",
  "ckb",
  "arc",
]);

export function localeDirection(locale: string): "rtl" | "ltr" {
  const primary = locale.trim().toLowerCase().split(/[-_]/)[0] ?? "";
  return RTL_PRIMARY_SUBTAGS.has(primary) ? "rtl" : "ltr";
}

export function isLocale(value: string | undefined): value is Locale {
  return !!value && (LOCALES as readonly string[]).includes(value);
}

export function isDefaultEnabledLocale(value: string): boolean {
  return (DEFAULT_ENABLED_LOCALES as readonly string[]).includes(value);
}

/** Allowed shape for translator-added custom locale codes (e.g. `fr`, `pt-br`, `zh-hans`, `es-419`). */
export const CUSTOM_LOCALE_CODE_PATTERN = /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})?$/;

/**
 * Returns true when `value` is a structurally valid BCP-47 / Unicode locale tag accepted by
 * ECMAScript `Intl` APIs (`Intl.getCanonicalLocales` and `Intl.Locale`). Rejects codes such as
 * `en-1a` or `xx-00` that match simple regexes yet throw `RangeError` in `Intl` formatters.
 */
export function isValidIntlLocale(value: string): boolean {
  if (value.length === 0 || value.trim() !== value) return false;
  try {
    const canonical = Intl.getCanonicalLocales(value);
    if (canonical.length !== 1) return false;
    new Intl.Locale(canonical[0]!);
    return true;
  } catch {
    return false;
  }
}

/** Validates both the custom code shape and `Intl` compatibility for translator-added languages. */
export function isValidCustomLocaleCode(value: string): boolean {
  const trimmed = value.trim();
  return (
    CUSTOM_LOCALE_CODE_PATTERN.test(trimmed) &&
    isValidIntlLocale(trimmed.toLowerCase())
  );
}

/**
 * Resolves a requested locale against enabled language codes, falling back to `DEFAULT_LOCALE`
 * whenever the code is absent, not enabled, or invalid for `Intl` (for example, a legacy row
 * stored before BCP-47 validation).
 */
export function resolveActiveLocale(
  requestedLocale: string | undefined,
  enabledCodes: ReadonlySet<string>,
): string {
  if (
    requestedLocale &&
    enabledCodes.has(requestedLocale) &&
    isValidIntlLocale(requestedLocale)
  ) {
    return requestedLocale;
  }
  return DEFAULT_LOCALE;
}
