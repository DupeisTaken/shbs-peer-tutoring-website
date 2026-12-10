import { createHash } from "node:crypto";
import type { AbstractIntlMessages } from "next-intl";
import { db } from "~/server/db";
import {
  getCachedMessageOverrides,
  setCachedMessageOverrides,
  type MessageOverrideRow,
} from "~/server/i18n/message-overrides-cache";
import { DEFAULT_LOCALE, isLocale, type Locale } from "~/i18n/config";
import { getI18nBundleRegistry } from "~/i18n/apply-overrides";
import {
  PUBLIC_CLIENT_MESSAGE_NAMESPACES,
  pickAdminClientMessages,
  pickClientMessages,
  pickSignedInClientMessages,
} from "~/i18n/public-namespaces";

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

function serializeBundleScript(bundleId: string, json: string): string {
  return `(globalThis.__SHBS_I18N__=globalThis.__SHBS_I18N__||{})[${JSON.stringify(bundleId)}]=${escapeScriptJson(json)};`;
}

export type CompiledClientI18nBundle = {
  locale: string;
  tier: ClientI18nTier;
  hash: string;
  bundleId: string;
  scriptUrl: string;
  scriptBody: string;
  json: string;
  messages: AbstractIntlMessages;
};

type BundleCacheState = typeof globalThis & {
  shbsCompiledI18nBundles?: Map<string, CompiledClientI18nBundle>;
  shbsCompiledI18nEnvKey?: string;
};

function getBundleCache(): Map<string, CompiledClientI18nBundle> {
  const g = globalThis as BundleCacheState;
  const envKey = process.env.MESSAGES_OVERRIDE ?? "";
  if (g.shbsCompiledI18nEnvKey !== envKey) {
    g.shbsCompiledI18nEnvKey = envKey;
    g.shbsCompiledI18nBundles = new Map();
  }
  g.shbsCompiledI18nBundles ??= new Map();
  return g.shbsCompiledI18nBundles;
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

/**
 * Compile and cache the immutable deployment-time base locale catalog for `(locale, tier)`.
 * Registers the exact object on `globalThis.__SHBS_I18N__[bundleId]` for zero-serialization SSR.
 */
export async function getCompiledClientI18nBundle(
  locale: string,
  tier: ClientI18nTier,
): Promise<CompiledClientI18nBundle> {
  const baseLocale: Locale = isLocale(locale) ? locale : DEFAULT_LOCALE;
  const cacheKey = `${locale}:${tier}`;
  const cache = getBundleCache();
  const existing = cache.get(cacheKey);
  if (existing) {
    getI18nBundleRegistry()[existing.bundleId] = existing.messages;
    return existing;
  }

  const base = (await LOADERS[baseLocale]()).default;
  const envOverride = loadEnvOverride();
  const mergedBase = (
    envOverride ? deepMerge(base, envOverride) : base
  ) as AbstractIntlMessages;
  const tierMessages = pickTierMessages(mergedBase, tier);
  const json = JSON.stringify(tierMessages);
  const hash = createHash("sha256").update(json).digest("hex").slice(0, 16);
  const bundleId = `${locale}.${tier}.${hash}`;
  const scriptBody = serializeBundleScript(bundleId, json);
  const scriptUrl = `/api/i18n/bundle/${encodeURIComponent(locale)}/${tier}/${hash}.js`;

  const compiled: CompiledClientI18nBundle = {
    locale,
    tier,
    hash,
    bundleId,
    scriptUrl,
    scriptBody,
    json,
    messages: tierMessages,
  };
  cache.set(cacheKey, compiled);
  getI18nBundleRegistry()[bundleId] = tierMessages;
  return compiled;
}

/** Build a rolling-deploy fallback script that populates a previously-requested bundleId. */
export function buildFallbackBundleScript(
  requestedBundleId: string,
  compiled: CompiledClientI18nBundle,
): string {
  return serializeBundleScript(requestedBundleId, compiled.json);
}

async function readLocaleOverrides(
  locale: string,
): Promise<readonly MessageOverrideRow[]> {
  const cached = getCachedMessageOverrides(locale);
  if (cached) return cached;
  try {
    const rows = await db.messageOverride.findMany({
      where: { locale },
      select: { key: true, value: true },
    });
    setCachedMessageOverrides(locale, rows);
    return rows;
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
