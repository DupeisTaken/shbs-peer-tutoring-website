import { createHash } from "node:crypto";
import type { AbstractIntlMessages } from "next-intl";
import { db } from "~/server/db";
import { listLanguages } from "~/server/i18n/languages";
import {
  readCachedMessageOverrides,
  type MessageOverrideRow,
} from "~/server/i18n/message-overrides-cache";
import {
  DEFAULT_LOCALE,
  isLocale,
  isValidCustomLocaleCode,
  type Locale,
} from "~/i18n/config";
import { registerI18nBundle } from "~/i18n/apply-overrides";
import {
  PUBLIC_CLIENT_MESSAGE_NAMESPACES,
  pickAdminClientMessages,
  pickClientMessages,
  pickSignedInClientMessages,
} from "~/i18n/public-namespaces";
import { getAccountErrorsForLocale } from "~/lib/account-error-catalog";
import { getAccountErrorRegistry } from "~/lib/account-error-message";

export type ClientI18nTier = "public" | "signed-in" | "admin";

const LOADERS: Record<
  Locale,
  () => Promise<{ default: Record<string, unknown> }>
> = {
  en: () => import("../../../messages/en.json"),
  zh: () => import("../../../messages/zh.json"),
  es: () => import("../../../messages/es.json"),
  ja: () => import("../../../messages/ja.json"),
  ko: () => import("../../../messages/ko.json"),
  el: () => import("../../../messages/el.json"),
  de: () => import("../../../messages/de.json"),
  fr: () => import("../../../messages/fr.json"),
};

const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function deepMerge(
  base: Record<string, unknown>,
  override: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(override)) {
    if (UNSAFE_KEYS.has(k)) continue;
    const existing = out[k];
    if (
      existing &&
      typeof existing === "object" &&
      !Array.isArray(existing) &&
      v &&
      typeof v === "object" &&
      !Array.isArray(v)
    ) {
      out[k] = deepMerge(
        existing as Record<string, unknown>,
        v as Record<string, unknown>,
      );
    } else if (v && typeof v === "object" && !Array.isArray(v)) {
      out[k] = deepMerge({}, v as Record<string, unknown>);
    } else {
      out[k] = v;
    }
  }
  return out;
}

function loadEnvOverride(): Record<string, unknown> | null {
  const raw = process.env.MESSAGES_OVERRIDE;
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Ignore malformed MESSAGES_OVERRIDE; request.ts already logs it.
  }
  return null;
}

function escapeScriptJson(json: string): string {
  return json
    .replace(/</g, "\\u003c")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

function serializeBundleScript(
  bundleId: string,
  json: string,
  accountErrorLocale?: string | null,
  accountErrorsJson?: string | null,
): string {
  const base = `(globalThis.__SHBS_I18N__=globalThis.__SHBS_I18N__||{})[${JSON.stringify(bundleId)}]=${escapeScriptJson(json)};`;
  if (!accountErrorLocale || !accountErrorsJson) return base;
  return `${base}(globalThis.__SHBS_ACCOUNT_ERRORS__=globalThis.__SHBS_ACCOUNT_ERRORS__||{})[${JSON.stringify(accountErrorLocale)}]=${escapeScriptJson(accountErrorsJson)};`;
}

export type CompiledClientI18nBundle = {
  locale: string;
  tier: ClientI18nTier;
  hash: string;
  bundleId: string;
  scriptUrl: string;
  scriptBody: string;
  json: string;
  accountErrorLocale: string | null;
  accountErrorsJson: string | null;
  messages: AbstractIntlMessages;
};

type BaseCompiledBundle = {
  baseLocale: Locale;
  tier: ClientI18nTier;
  hash: string;
  json: string;
  messages: AbstractIntlMessages;
};

type BundleCacheState = typeof globalThis & {
  shbsCompiledI18nBaseBundles?: Map<string, BaseCompiledBundle>;
  shbsCompiledI18nBundles?: Map<string, CompiledClientI18nBundle>;
  shbsCompiledI18nEnvKey?: string;
};

/** Hard cap on per-locale derived bundle wrappers (8 built-in locales * 3 tiers = 24, plus headroom for configured custom locales). */
export const MAX_COMPILED_LOCALE_CACHE_ENTRIES = 64;

function getBundleCacheState(): {
  baseCache: Map<string, BaseCompiledBundle>;
  localeCache: Map<string, CompiledClientI18nBundle>;
} {
  const g = globalThis as BundleCacheState;
  const envKey = process.env.MESSAGES_OVERRIDE ?? "";
  if (g.shbsCompiledI18nEnvKey !== envKey) {
    g.shbsCompiledI18nEnvKey = envKey;
    g.shbsCompiledI18nBaseBundles = new Map();
    g.shbsCompiledI18nBundles = new Map();
  }
  g.shbsCompiledI18nBaseBundles ??= new Map();
  g.shbsCompiledI18nBundles ??= new Map();
  return {
    baseCache: g.shbsCompiledI18nBaseBundles,
    localeCache: g.shbsCompiledI18nBundles,
  };
}

/**
 * Accept only built-in locales or languages currently enabled in the program catalog.
 * Fast-rejects syntactically invalid locale slugs without touching the DB, preventing
 * unauthenticated requests with arbitrary slugs from allocating cache entries or querying Postgres.
 */
export async function isKnownClientI18nLocale(locale: string): Promise<boolean> {
  if (isLocale(locale)) return true;
  if (!isValidCustomLocaleCode(locale)) return false;
  const languages = await listLanguages();
  return languages.some((language) => language.code === locale);
}

/** Return the active compiled bundle cache size (for isolated unit/property tests). */
export function compiledClientI18nCacheSizeForTest(): number {
  return getBundleCacheState().localeCache.size;
}

/** Return the active compiled base-bundle cache size (for isolated unit/property tests). */
export function compiledClientI18nBaseCacheSizeForTest(): number {
  return getBundleCacheState().baseCache.size;
}

/** Clear compiled client i18n caches (for isolated unit/property tests). */
export function resetCompiledClientI18nCacheForTest(): void {
  const { baseCache, localeCache } = getBundleCacheState();
  baseCache.clear();
  localeCache.clear();
}

function pickTierMessages(
  full: AbstractIntlMessages,
  tier: ClientI18nTier,
): AbstractIntlMessages {
  if (tier === "public") {
    return pickClientMessages(full, PUBLIC_CLIENT_MESSAGE_NAMESPACES);
  }
  if (tier === "admin") {
    return pickAdminClientMessages(full);
  }
  return pickSignedInClientMessages(full);
}

function shouldBypassCompiledBundleCache(): boolean {
  // In `next dev`, bypass both global compiled maps so HMR edits to `messages/*.json`
  // take effect immediately without restarting the dev server.
  return process.env.NODE_ENV === "development";
}

async function getBaseCompiledBundle(
  baseLocale: Locale,
  tier: ClientI18nTier,
): Promise<BaseCompiledBundle> {
  const bypassCache = shouldBypassCompiledBundleCache();
  const { baseCache } = getBundleCacheState();
  const baseKey = `${baseLocale}:${tier}`;
  const existing = bypassCache ? undefined : baseCache.get(baseKey);
  if (existing) return existing;

  const base = (await LOADERS[baseLocale]()).default;
  const envOverride = loadEnvOverride();
  const mergedBase = (
    envOverride ? deepMerge(base, envOverride) : base
  ) as AbstractIntlMessages;
  const tierMessages = pickTierMessages(mergedBase, tier);
  const json = JSON.stringify(tierMessages);
  const hash = createHash("sha256").update(json).digest("hex").slice(0, 16);
  const compiledBase: BaseCompiledBundle = {
    baseLocale,
    tier,
    hash,
    json,
    messages: tierMessages,
  };
  if (!bypassCache) {
    baseCache.set(baseKey, compiledBase);
  }
  return compiledBase;
}

/**
 * Compile and cache the immutable deployment-time base locale catalog for `(locale, tier)`.
 * Heavy message parsing/JSON serialization is strictly keyed by `(baseLocale, tier)` (<= 24 entries).
 * Registers on `globalThis.__SHBS_I18N__[bundleId]` (and `globalThis.__SHBS_ACCOUNT_ERRORS__`)
 * only when `registerForSsr` is true (default).
 */
export async function getCompiledClientI18nBundle(
  locale: string,
  tier: ClientI18nTier,
  options?: { registerForSsr?: boolean },
): Promise<CompiledClientI18nBundle> {
  const registerForSsr = options?.registerForSsr ?? true;
  const bypassCache = shouldBypassCompiledBundleCache();
  const baseLocale: Locale = isLocale(locale) ? locale : DEFAULT_LOCALE;
  const cacheKey = `${locale}:${tier}`;
  const { localeCache } = getBundleCacheState();
  const existing = bypassCache ? undefined : localeCache.get(cacheKey);
  if (existing) {
    if (registerForSsr) {
      registerI18nBundle(existing.bundleId, existing.messages);
      if (existing.accountErrorLocale && existing.accountErrorsJson) {
        const registry = getAccountErrorRegistry();
        if (!Object.hasOwn(registry, existing.accountErrorLocale)) {
          const localeErrors = getAccountErrorsForLocale(
            existing.accountErrorLocale,
          );
          if (localeErrors) registry[existing.accountErrorLocale] = localeErrors;
        }
      }
    }
    return existing;
  }

  const baseCompiled = await getBaseCompiledBundle(baseLocale, tier);
  // Root bundles (public / signed-in) also carry the single active non-English locale's
  // server-error dictionary so client JS chunks never bundle ~330 KB of all 7 locales.
  const primaryLocale = locale.trim().toLowerCase().split(/[-_]/)[0] ?? "en";
  const accountErrors =
    tier !== "admin" ? getAccountErrorsForLocale(primaryLocale) : null;
  const accountErrorLocale = accountErrors ? primaryLocale : null;
  const accountErrorsJson = accountErrors ? JSON.stringify(accountErrors) : null;
  const hash = accountErrorsJson
    ? createHash("sha256")
        .update(`${baseCompiled.json}\n${accountErrorsJson}`)
        .digest("hex")
        .slice(0, 16)
    : baseCompiled.hash;
  const bundleId = `${locale}.${tier}.${hash}`;
  const scriptBody = serializeBundleScript(
    bundleId,
    baseCompiled.json,
    accountErrorLocale,
    accountErrorsJson,
  );
  const scriptUrl = `/api/i18n/bundle/${encodeURIComponent(locale)}/${tier}/${hash}.js`;

  const compiled: CompiledClientI18nBundle = {
    locale,
    tier,
    hash,
    bundleId,
    scriptUrl,
    scriptBody,
    json: baseCompiled.json,
    accountErrorLocale,
    accountErrorsJson,
    messages: baseCompiled.messages,
  };
  if (
    !bypassCache &&
    (localeCache.size < MAX_COMPILED_LOCALE_CACHE_ENTRIES || isLocale(locale))
  ) {
    localeCache.set(cacheKey, compiled);
  }
  if (registerForSsr) {
    registerI18nBundle(bundleId, baseCompiled.messages);
    if (accountErrorLocale && accountErrors) {
      getAccountErrorRegistry()[accountErrorLocale] = accountErrors;
    }
  }
  return compiled;
}

/** Build a rolling-deploy fallback script that populates a previously-requested bundleId. */
export function buildFallbackBundleScript(
  requestedBundleId: string,
  compiled: CompiledClientI18nBundle,
): string {
  return serializeBundleScript(
    requestedBundleId,
    compiled.json,
    compiled.accountErrorLocale,
    compiled.accountErrorsJson,
  );
}

async function readLocaleOverrides(
  locale: string,
): Promise<readonly MessageOverrideRow[]> {
  try {
    return await readCachedMessageOverrides(locale, () =>
      db.messageOverride.findMany({
        where: { locale },
        select: { key: true, value: true },
      }),
    );
  } catch {
    return [];
  }
}

/**
 * Prepare the tiny RSC props (`bundleId`, `scriptUrl`, `overrides`) for `RootLayout`
 * so the 118–227 KB base locale catalog is served once from an immutable cached `<script>`
 * rather than re-serialized into every SSR HTML document.
 */
export async function prepareRootClientI18nBundle(
  locale: string,
  tier: "public" | "signed-in",
): Promise<{
  bundleId: string;
  scriptUrl: string;
  overrides: readonly MessageOverrideRow[];
}> {
  const [compiled, overrides] = await Promise.all([
    getCompiledClientI18nBundle(locale, tier),
    readLocaleOverrides(locale),
  ]);
  return {
    bundleId: compiled.bundleId,
    scriptUrl: compiled.scriptUrl,
    overrides,
  };
}

/**
 * Prepare the tiny RSC props (`bundleId`, `scriptUrl`, `overrides`) for `AdminLayout`
 * so the ~230 KB admin message delta is served once from an immutable cached `<script>`
 * rather than re-serialized inline into every `/admin/*` SSR HTML response.
 */
export async function prepareAdminClientI18nBundle(locale: string): Promise<{
  bundleId: string;
  scriptUrl: string;
  overrides: readonly MessageOverrideRow[];
}> {
  const [compiled, overrides] = await Promise.all([
    getCompiledClientI18nBundle(locale, "admin"),
    readLocaleOverrides(locale),
  ]);
  return {
    bundleId: compiled.bundleId,
    scriptUrl: compiled.scriptUrl,
    overrides,
  };
}
