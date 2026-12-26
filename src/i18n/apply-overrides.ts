import type { AbstractIntlMessages } from "next-intl";

export type ClientMessageOverrideRow = {
  key: string;
  value: string;
};

const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
/** Bounded LRU cap aligned with 4 active locales * 4 tiers so evicted rare locales
 * release all parsed catalog subtrees rather than staying pinned on `globalThis`. */
export const MAX_SSR_I18N_REGISTRY_ENTRIES = 16;

type SsrI18nBundleResolver = (
  bundleId: string,
) => AbstractIntlMessages | undefined;

type GlobalI18nRegistry = typeof globalThis & {
  __SHBS_I18N__?: Record<string, AbstractIntlMessages>;
  __SHBS_I18N_SSR_RESOLVE__?: SsrI18nBundleResolver;
};

export function getI18nBundleRegistry(): Record<string, AbstractIntlMessages> {
  const g = globalThis as GlobalI18nRegistry;
  g.__SHBS_I18N__ ??= {};
  return g.__SHBS_I18N__;
}

/** Register a server-only synchronous fallback resolver used by SSR renders if a
 * concurrent locale rotation evicts an active request's bundle from `__SHBS_I18N__`. */
export function setSsrI18nBundleResolver(
  resolver: SsrI18nBundleResolver | undefined,
): void {
  (globalThis as GlobalI18nRegistry).__SHBS_I18N_SSR_RESOLVE__ = resolver;
}

/** Read an SSR bundle, invoking the server-only fallback resolver on cache miss. */
export function resolveI18nBundleMessages(
  bundleId: string,
): AbstractIntlMessages | undefined {
  const registry = getI18nBundleRegistry();
  const cached = registry[bundleId];
  if (cached) return cached;
  if (typeof window === "undefined") {
    return (globalThis as GlobalI18nRegistry).__SHBS_I18N_SSR_RESOLVE__?.(
      bundleId,
    );
  }
  return undefined;
}

/** Remove every SSR registry entry matching a predicate (e.g. when a rare locale is evicted). */
export function evictI18nBundlesWhere(
  predicate: (bundleId: string) => boolean,
): void {
  const registry = getI18nBundleRegistry();
  for (const key of Object.keys(registry)) {
    if (predicate(key)) delete registry[key];
  }
}

/** Clear `globalThis.__SHBS_I18N__` (for isolated unit/property tests). */
export function resetI18nBundleRegistryForTest(): void {
  const registry = getI18nBundleRegistry();
  for (const key of Object.keys(registry)) delete registry[key];
}

/**
 * Register a compiled base bundle on `globalThis.__SHBS_I18N__` with a strict
 * LRU ceiling so SSR hydration registries cannot grow unboundedly or keep
 * evicted rare locale trees pinned in memory.
 */
export function registerI18nBundle(
  bundleId: string,
  messages: AbstractIntlMessages,
): void {
  const registry = getI18nBundleRegistry();
  if (Object.hasOwn(registry, bundleId)) {
    delete registry[bundleId];
  } else {
    const keys = Object.keys(registry);
    while (keys.length >= MAX_SSR_I18N_REGISTRY_ENTRIES) {
      const oldest = keys.shift();
      if (oldest !== undefined) delete registry[oldest];
    }
  }
  registry[bundleId] = messages;
}

/**
 * Copy-on-write deep-set for dot-path DB translation overrides.
 * Clones only touched ancestor objects so immutable base bundles stay untouched.
 */
export function applyClientMessageOverrides(
  base: AbstractIntlMessages,
  rows: readonly ClientMessageOverrideRow[],
): AbstractIntlMessages {
  if (rows.length === 0) return base;
  const root: Record<string, unknown> = { ...base };
  const cloned = new WeakSet<object>([root]);
  for (const { key, value } of rows) {
    const parts = key.split(".");
    if (parts.some((part) => !part || UNSAFE_KEYS.has(part))) continue;
    let node = root;
    for (let i = 0; i < parts.length - 1; i++) {
      const part = parts[i]!;
      const existing = node[part];
      let next: Record<string, unknown>;
      if (existing && typeof existing === "object" && !Array.isArray(existing)) {
        if (cloned.has(existing)) {
          next = existing as Record<string, unknown>;
        } else {
          next = { ...(existing as Record<string, unknown>) };
          cloned.add(next);
          node[part] = next;
        }
      } else {
        next = {};
        cloned.add(next);
        node[part] = next;
      }
      node = next;
    }
    node[parts[parts.length - 1]!] = value;
  }
  return root as AbstractIntlMessages;
}
