import { getRequestConfig } from "next-intl/server";
import { cookies } from "next/headers";

import { getProgramTimeZone } from "~/server/program/time-zone";
import { db } from "~/server/db";
import { listLanguages } from "~/server/i18n/languages";
import {
  getCachedMessageOverrides,
  setCachedMessageOverrides,
  type MessageOverrideRow,
} from "~/server/i18n/message-overrides-cache";
import {
  DEFAULT_LOCALE,
  isLocale,
  resolveActiveLocale,
  type Locale,
} from "./config";
import { getMessageFallback, onIntlError } from "./fallback";

/**
 * Request-scoped i18n config (no locale routing — the active locale comes from the
 * `NEXT_LOCALE` cookie, so the auth middleware matcher is untouched). Messages live in
 * /messages/<locale>.json. An optional `MESSAGES_OVERRIDE` env (deep-merged JSON) lets an
 * org white-label any string without editing the locale files.
 */
const LOADERS: Record<
  Locale,
  () => Promise<{ default: Record<string, unknown> }>
> = {
  en: () => import("../../messages/en.json"),
  zh: () => import("../../messages/zh.json"),
  es: () => import("../../messages/es.json"),
  ja: () => import("../../messages/ja.json"),
  ko: () => import("../../messages/ko.json"),
  el: () => import("../../messages/el.json"),
  de: () => import("../../messages/de.json"),
  fr: () => import("../../messages/fr.json"),
};

const COOKIE = "NEXT_LOCALE";

const UNSAFE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/** Recursively merge `override` onto `base` (override wins for non-object leaves). */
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

/** Copy-on-write deep-set for dot-path overrides: clones only touched parent objects
 * so the cached bundled JSON modules are never mutated and untouched subtrees stay shared. */
function applyOverridesImmutable(
  base: Record<string, unknown>,
  rows: readonly MessageOverrideRow[],
): Record<string, unknown> {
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
  return root;
}

/**
 * In-app translation overrides (edited on /localization). Applied on top of the bundled JSON +
 * env override. Wrapped so a missing table / DB hiccup never breaks rendering — text just falls
 * back to the bundled messages without caching the failure.
 */
async function loadDbOverrides(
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
    // No overrides table yet / transient DB error — fall back to bundled messages.
    return [];
  }
}

function loadOverride(): Record<string, unknown> | null {
  const raw = process.env.MESSAGES_OVERRIDE;
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (
      parsed &&
      typeof parsed === "object" &&
      !Array.isArray(parsed) &&
      Object.keys(parsed).length > 0
    )
      return parsed as Record<string, unknown>;
  } catch {
    // ignore malformed override
  }
  return null;
}

export default getRequestConfig(async () => {
  const [store, languages, timeZone] = await Promise.all([
    cookies(),
    listLanguages(),
    getProgramTimeZone(),
  ]);
  const cookieLocale = store.get(COOKIE)?.value;

  // The active locale must be a known, Intl-valid language (built-in or translator-added);
  // invalid legacy DB codes fall back to DEFAULT_LOCALE instead of crashing Intl formatters.
  const known = new Set(languages.map((l) => l.code));
  const locale: string = resolveActiveLocale(cookieLocale, known);

  // Built-ins load their bundled JSON; added languages use English as the base (then DB overrides).
  const loader = isLocale(locale) ? LOADERS[locale] : LOADERS[DEFAULT_LOCALE];
  const [{ default: base }, dbOverrides] = await Promise.all([
    loader(),
    loadDbOverrides(locale),
  ]);
  const envOverride = loadOverride();
  const withEnv = envOverride ? deepMerge(base, envOverride) : base;
  const messages = applyOverridesImmutable(withEnv, dbOverrides);

  // Missing keys render as a highlighted placeholder of their original key (see ./fallback).
  return {
    locale,
    messages,
    timeZone,
    getMessageFallback,
    onError: onIntlError,
  };
});
