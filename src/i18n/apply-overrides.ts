import type { AbstractIntlMessages } from "next-intl";

export type ClientMessageOverrideRow = {
  key: string;
  value: string;
};

const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
export const MAX_SSR_I18N_REGISTRY_ENTRIES = 64;

type GlobalI18nRegistry = typeof globalThis & {
  __SHBS_I18N__?: Record<string, AbstractIntlMessages>;
};

export function getI18nBundleRegistry(): Record<string, AbstractIntlMessages> {
  const g = globalThis as GlobalI18nRegistry;
  g.__SHBS_I18N__ ??= {};
  return g.__SHBS_I18N__;
}

/**
 * Register a compiled base bundle on `globalThis.__SHBS_I18N__` with a strict
 * FIFO ceiling so SSR hydration registries cannot grow unboundedly across
 * arbitrary locale slugs or rolling hash changes.
 */
export function registerI18nBundle(
  bundleId: string,
  messages: AbstractIntlMessages,
): void {
  const registry = getI18nBundleRegistry();
  if (!Object.hasOwn(registry, bundleId)) {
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
