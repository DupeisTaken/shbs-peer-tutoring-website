import { createHash } from "node:crypto";
import type { AbstractIntlMessages } from "next-intl";
import { db } from "~/server/db";
import {
  loadMessageCatalog,
  loadMessageCatalogSync,
  onMessageCatalogEvicted,
} from "~/server/i18n/catalog-loader";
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
import {
  evictI18nBundlesWhere,
  registerI18nBundle,
  setSsrI18nBundleResolver,
} from "~/i18n/apply-overrides";
import {
  PUBLIC_CLIENT_MESSAGE_NAMESPACES,
  pickAccountReviewClientMessages,
  pickAdminClientMessages,
  pickClientMessages,
  pickSignedInClientMessages,
} from "~/i18n/public-namespaces";
import { getAccountErrorsForLocale } from "~/lib/account-error-catalog";
import { getAccountErrorRegistry } from "~/lib/account-error-message";

export type ClientI18nTier =
  | "public"
  | "signed-in"
  | "admin"
  | "account-review";

const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const BUNDLE_ASSIGN_PREFIX =
  "(globalThis.__SHBS_I18N__=globalThis.__SHBS_I18N__||{})[";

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
  const base = `${BUNDLE_ASSIGN_PREFIX}${JSON.stringify(bundleId)}]=${escapeScriptJson(json)};`;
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
  accountErrorLocale: string | null;
  messages: AbstractIntlMessages;
};

type BaseCompiledBundle = {
  baseLocale: Locale;
  tier: ClientI18nTier;
  hash: string;
  messages: AbstractIntlMessages;
};

type BundleCacheState = typeof globalThis & {
  shbsCompiledI18nBaseBundles?: Map<string, BaseCompiledBundle>;
  shbsCompiledI18nBundles?: Map<string, CompiledClientI18nBundle>;
  shbsCompiledI18nEnvKey?: string;
  shbsCompiledI18nHooksInstalled?: boolean;
};

const CLIENT_I18N_TIERS = new Set<ClientI18nTier>([
  "public",
  "signed-in",
  "admin",
  "account-review",
]);

function purgeEvictedBaseLocaleFromBundleCaches(evictedLocale: Locale): void {
  const { baseCache, localeCache } = getBundleCacheState();
  for (const [key, entry] of baseCache) {
    if (entry.baseLocale === evictedLocale) {
      baseCache.delete(key);
    }
  }
  const evictedBundleIds = new Set<string>();
  for (const [key, entry] of localeCache) {
    const entryBase: Locale = isLocale(entry.locale)
      ? entry.locale
      : DEFAULT_LOCALE;
    if (entryBase === evictedLocale) {
      evictedBundleIds.add(entry.bundleId);
      localeCache.delete(key);
    }
  }
  evictI18nBundlesWhere((bundleId) => {
    if (evictedBundleIds.has(bundleId)) return true;
    const firstDot = bundleId.indexOf(".");
    if (firstDot <= 0) return false;
    const bundleLocale = bundleId.slice(0, firstDot);
    const bundleBase: Locale = isLocale(bundleLocale)
      ? bundleLocale
      : DEFAULT_LOCALE;
    return bundleBase === evictedLocale;
  });
}

function resolveEvictedSsrBundleSync(
  bundleId: string,
): AbstractIntlMessages | undefined {
  const lastDot = bundleId.lastIndexOf(".");
  if (lastDot <= 0) return undefined;
  const hash = bundleId.slice(lastDot + 1);
  if (!/^[0-9a-f]{16}$/.test(hash)) return undefined;
  const beforeHash = bundleId.slice(0, lastDot);
  const tierDot = beforeHash.lastIndexOf(".");
  if (tierDot <= 0) return undefined;
  const tier = beforeHash.slice(tierDot + 1) as ClientI18nTier;
  if (!CLIENT_I18N_TIERS.has(tier)) return undefined;
  const locale = beforeHash.slice(0, tierDot);
  if (!isLocale(locale) && !isValidCustomLocaleCode(locale)) return undefined;
  const baseLocale: Locale = isLocale(locale) ? locale : DEFAULT_LOCALE;
  const rawCatalog = loadMessageCatalogSync(baseLocale);
  const envOverride = loadEnvOverride();
  const mergedBase = (
    envOverride ? deepMerge(rawCatalog, envOverride) : rawCatalog
  ) as AbstractIntlMessages;
  const tierMessages = pickTierMessages(mergedBase, tier);
  registerI18nBundle(bundleId, tierMessages);
  return tierMessages;
}

function ensureBundleCacheHooks(): void {
  const g = globalThis as BundleCacheState;
  if (g.shbsCompiledI18nHooksInstalled) return;
  g.shbsCompiledI18nHooksInstalled = true;
  onMessageCatalogEvicted(purgeEvictedBaseLocaleFromBundleCaches);
  setSsrI18nBundleResolver(resolveEvictedSsrBundleSync);
}

/** Bounded LRU cap on compiled base tier slices (4 active locales * 4 tiers = 16). */
export const MAX_COMPILED_BASE_CACHE_ENTRIES = 16;

/** Bounded LRU cap on per-locale derived bundle wrappers (4 active locales * 4 tiers = 16),
 * aligned with `MAX_LOADED_MESSAGE_CATALOGS` and `MAX_SSR_I18N_REGISTRY_ENTRIES` so evicted
 * rare locales release all parsed catalog subtrees for GC. */
export const MAX_COMPILED_LOCALE_CACHE_ENTRIES = 16;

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
  ensureBundleCacheHooks();
  return {
    baseCache: g.shbsCompiledI18nBaseBundles,
    localeCache: g.shbsCompiledI18nBundles,
  };
}

function touchLru<K, V>(map: Map<K, V>, key: K, value: V, maxSize: number): void {
  if (map.has(key)) {
    map.delete(key);
  } else {
    while (map.size >= maxSize) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  }
  map.set(key, value);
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
  if (tier === "account-review") {
    return pickAccountReviewClientMessages(full);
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
): Promise<{ base: BaseCompiledBundle; json?: string }> {
  const bypassCache = shouldBypassCompiledBundleCache();
  const { baseCache } = getBundleCacheState();
  const baseKey = `${baseLocale}:${tier}`;
  const existing = bypassCache ? undefined : baseCache.get(baseKey);
  if (existing) {
    touchLru(baseCache, baseKey, existing, MAX_COMPILED_BASE_CACHE_ENTRIES);
    return { base: existing };
  }

  const rawCatalog = await loadMessageCatalog(baseLocale);
  const envOverride = loadEnvOverride();
  const mergedBase = (
    envOverride ? deepMerge(rawCatalog, envOverride) : rawCatalog
  ) as AbstractIntlMessages;
  const tierMessages = pickTierMessages(mergedBase, tier);
  const json = JSON.stringify(tierMessages);
  const hash = createHash("sha256").update(json).digest("hex").slice(0, 16);
  const compiledBase: BaseCompiledBundle = {
    baseLocale,
    tier,
    hash,
    messages: tierMessages,
  };
  if (!bypassCache) {
    touchLru(baseCache, baseKey, compiledBase, MAX_COMPILED_BASE_CACHE_ENTRIES);
  }
  return { base: compiledBase, json };
}

/**
 * Compile and cache the immutable deployment-time base locale catalog for `(locale, tier)`.
 * Heavy message parsing is bounded via shared LRU caches and stores only `scriptBody`
 * (eliminating redundant long-term `json` + `accountErrorsJson` string duplication).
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
    touchLru(localeCache, cacheKey, existing, MAX_COMPILED_LOCALE_CACHE_ENTRIES);
    if (registerForSsr) {
      registerI18nBundle(existing.bundleId, existing.messages);
      if (existing.accountErrorLocale) {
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

  const { base: baseCompiled, json: freshJson } = await getBaseCompiledBundle(
    baseLocale,
    tier,
  );
  const baseJson = freshJson ?? JSON.stringify(baseCompiled.messages);
  // Root bundles (`public` / `signed-in`) carry the single active non-English locale's
  // server-error dictionary so client JS chunks never bundle ~330 KB of all 7 locales.
  // Nested delta bundles (`admin` / `account-review`) NEVER duplicate `account-error-catalog`.
  const primaryLocale = locale.trim().toLowerCase().split(/[-_]/)[0] ?? "en";
  const accountErrors =
    tier === "public" || tier === "signed-in"
      ? getAccountErrorsForLocale(primaryLocale)
      : null;
  const accountErrorLocale = accountErrors ? primaryLocale : null;
  const accountErrorsJson = accountErrors ? JSON.stringify(accountErrors) : null;
  const hash = accountErrorsJson
    ? createHash("sha256")
        .update(`${baseJson}\n${accountErrorsJson}`)
        .digest("hex")
        .slice(0, 16)
    : baseCompiled.hash;
  const bundleId = `${locale}.${tier}.${hash}`;
  const scriptBody = serializeBundleScript(
    bundleId,
    baseJson,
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
    accountErrorLocale,
    messages: baseCompiled.messages,
  };
  if (
    !bypassCache &&
    (localeCache.size < MAX_COMPILED_LOCALE_CACHE_ENTRIES || isLocale(locale))
  ) {
    touchLru(localeCache, cacheKey, compiled, MAX_COMPILED_LOCALE_CACHE_ENTRIES);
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
  const expectedPrefix = `${BUNDLE_ASSIGN_PREFIX}${JSON.stringify(compiled.bundleId)}]=`;
  if (compiled.scriptBody.startsWith(expectedPrefix)) {
    return `${BUNDLE_ASSIGN_PREFIX}${JSON.stringify(requestedBundleId)}]=${compiled.scriptBody.slice(expectedPrefix.length)}`;
  }
  const accountErrors = compiled.accountErrorLocale
    ? getAccountErrorsForLocale(compiled.accountErrorLocale)
    : null;
  return serializeBundleScript(
    requestedBundleId,
    JSON.stringify(compiled.messages),
    compiled.accountErrorLocale,
    accountErrors ? JSON.stringify(accountErrors) : null,
  );
}

/** Check whether a dot-path resolves to an actual string leaf inside a tier's message tree. */
function hasLeafMessagePath(
  messages: AbstractIntlMessages,
  key: string,
): boolean {
  const parts = key.split(".");
  if (
    parts.length === 0 ||
    parts.some((part) => !part || UNSAFE_KEYS.has(part))
  ) {
    return false;
  }
  let current: unknown = messages;
  for (const part of parts) {
    if (!current || typeof current !== "object" || Array.isArray(current)) {
      return false;
    }
    if (!Object.hasOwn(current, part)) return false;
    current = (current as Record<string, unknown>)[part];
  }
  return typeof current === "string";
}

/**
 * Scope inline DB `overrides` strictly to exact permitted leaf paths of `tier`
 * (never coarse top-level namespace keys). Shared leaves present in both parent
 * and nested bundles (e.g. `admin.meetings.exempt`, `approvals.queued`,
 * `admin.rooms.reviewSummary`) are naturally retained in both tiers so nested
 * `MergedIntlProvider` merges never overwrite a base-layer DB override with an
 * un-overridden nested base string.
 */
async function filterOverridesForTier(
  compiled: CompiledClientI18nBundle,
  overrides: readonly MessageOverrideRow[],
): Promise<readonly MessageOverrideRow[]> {
  if (overrides.length === 0) return overrides;
  let englishTierMessages: AbstractIntlMessages | null | undefined;
  const scoped: MessageOverrideRow[] = [];
  for (const row of overrides) {
    if (hasLeafMessagePath(compiled.messages, row.key)) {
      scoped.push(row);
      continue;
    }
    // If a built-in non-English catalog omits a key that exists in English for this tier,
    // check English's tier tree lazily so valid overrides are never dropped.
    if (compiled.locale !== DEFAULT_LOCALE) {
      if (englishTierMessages === undefined) {
        const enBase = await getBaseCompiledBundle(DEFAULT_LOCALE, compiled.tier);
        englishTierMessages = enBase.base.messages;
      }
      if (
        englishTierMessages &&
        hasLeafMessagePath(englishTierMessages, row.key)
      ) {
        scoped.push(row);
      }
    }
  }
  return scoped;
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

function registerCompiledBundleForSsr(
  compiled: CompiledClientI18nBundle,
): void {
  registerI18nBundle(compiled.bundleId, compiled.messages);
  if (compiled.accountErrorLocale) {
    const registry = getAccountErrorRegistry();
    if (!Object.hasOwn(registry, compiled.accountErrorLocale)) {
      const localeErrors = getAccountErrorsForLocale(
        compiled.accountErrorLocale,
      );
      if (localeErrors) registry[compiled.accountErrorLocale] = localeErrors;
    }
  }
}

async function prepareTierClientI18nBundle(
  locale: string,
  tier: ClientI18nTier,
): Promise<{
  bundleId: string;
  scriptUrl: string;
  overrides: readonly MessageOverrideRow[];
}> {
  const [compiled, overrides] = await Promise.all([
    getCompiledClientI18nBundle(locale, tier, { registerForSsr: false }),
    readLocaleOverrides(locale),
  ]);
  const scopedOverrides = await filterOverridesForTier(compiled, overrides);
  // Register right before returning to React SSR (after async override reads settle)
  // so concurrent locale rotations cannot evict the bundle while waiting on Postgres.
  registerCompiledBundleForSsr(compiled);
  return {
    bundleId: compiled.bundleId,
    scriptUrl: compiled.scriptUrl,
    overrides: scopedOverrides,
  };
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
  return prepareTierClientI18nBundle(locale, tier);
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
  return prepareTierClientI18nBundle(locale, "admin");
}

/**
 * Prepare the tiny RSC props (`bundleId`, `scriptUrl`, `overrides`) for `/my-account`
 * and un-enrolled `/student` so the account-review message delta is served once from an
 * immutable private cached `<script>` rather than re-serialized inline into every SSR HTML response.
 */
export async function prepareAccountReviewClientI18nBundle(
  locale: string,
): Promise<{
  bundleId: string;
  scriptUrl: string;
  overrides: readonly MessageOverrideRow[];
}> {
  return prepareTierClientI18nBundle(locale, "account-review");
}
