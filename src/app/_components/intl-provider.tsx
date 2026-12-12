"use client";

import { createContext, useContext, useEffect, useMemo } from "react";
import { type AbstractIntlMessages, NextIntlClientProvider } from "next-intl";

import {
  applyClientMessageOverrides,
  type ClientMessageOverrideRow,
} from "~/i18n/apply-overrides";
import {
  DEFAULT_ENABLED_LOCALES,
  DEFAULT_TIME_ZONE,
  LOCALE_LABELS,
  localeDirection,
} from "~/i18n/config";
import { getMessageFallback, onIntlError } from "~/i18n/fallback";
import { useI18nBundle } from "~/i18n/use-i18n-bundle";

function syncDocumentLocale(locale: string): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  const nextDir = localeDirection(locale);
  if (root.dir !== nextDir) root.dir = nextDir;
  if (root.lang !== locale) root.lang = locale;
}

const EMPTY_MESSAGES: AbstractIntlMessages = {};

export type EnabledLanguageOption = { code: string; label: string };

const DEFAULT_LANGUAGE_OPTIONS: readonly EnabledLanguageOption[] =
  DEFAULT_ENABLED_LOCALES.map((code) => ({
    code,
    label: LOCALE_LABELS[code] ?? code,
  }));

const EnabledLanguagesContext = createContext<
  readonly EnabledLanguageOption[]
>(DEFAULT_LANGUAGE_OPTIONS);

export function EnabledLanguagesProvider({
  languages,
  children,
}: {
  languages?: readonly EnabledLanguageOption[];
  children: React.ReactNode;
}) {
  const value =
    languages && languages.length > 0 ? languages : DEFAULT_LANGUAGE_OPTIONS;
  return (
    <EnabledLanguagesContext.Provider value={value}>
      {children}
    </EnabledLanguagesContext.Provider>
  );
}

export function useEnabledLanguages(): readonly EnabledLanguageOption[] {
  return useContext(EnabledLanguagesContext);
}

/**
 * Client wrapper around NextIntlClientProvider that applies shared missing-key handling.
 * Supports either direct inline `messages` (tests / incremental layouts) or a zero-serialization
 * external content-hashed `bundleId` populated synchronously on Node SSR and via a cached
 * `<script>` tag in `<head>` on browser hydration, merged with tiny inline DB `overrides`.
 */
export function IntlProvider({
  locale,
  messages,
  bundleId,
  scriptUrl,
  overrides,
  languages,
  timeZone = DEFAULT_TIME_ZONE,
  children,
}: {
  locale: string;
  timeZone?: string;
  messages?: AbstractIntlMessages;
  bundleId?: string;
  scriptUrl?: string;
  overrides?: readonly ClientMessageOverrideRow[];
  languages?: readonly EnabledLanguageOption[];
  children: React.ReactNode;
}) {
  const bundle = useI18nBundle(
    messages ? undefined : bundleId,
    messages ? undefined : scriptUrl,
  );

  useEffect(() => {
    syncDocumentLocale(locale);
  }, [locale]);

  const resolvedMessages = useMemo(() => {
    if (messages) return messages;
    const base = bundle.messages ?? EMPTY_MESSAGES;
    if (!bundle.isCurrent || !overrides?.length) return base;
    return applyClientMessageOverrides(base, overrides);
  }, [messages, bundle.messages, bundle.isCurrent, overrides]);

  return (
    <NextIntlClientProvider
      locale={locale}
      messages={resolvedMessages}
      timeZone={timeZone}
      getMessageFallback={getMessageFallback}
      onError={onIntlError}
    >
      <EnabledLanguagesProvider languages={languages}>
        {children}
      </EnabledLanguagesProvider>
    </NextIntlClientProvider>
  );
}
