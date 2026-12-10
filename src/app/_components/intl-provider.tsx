"use client";

import { useEffect, useMemo, useState } from "react";
import { type AbstractIntlMessages, NextIntlClientProvider } from "next-intl";

import {
  applyClientMessageOverrides,
  getI18nBundleRegistry,
  type ClientMessageOverrideRow,
} from "~/i18n/apply-overrides";
import { DEFAULT_TIME_ZONE } from "~/i18n/config";
import { getMessageFallback, onIntlError } from "~/i18n/fallback";

const EMPTY_MESSAGES: AbstractIntlMessages = {};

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
  timeZone = DEFAULT_TIME_ZONE,
  children,
}: {
  locale: string;
  timeZone?: string;
  messages?: AbstractIntlMessages;
  bundleId?: string;
  scriptUrl?: string;
  overrides?: readonly ClientMessageOverrideRow[];
  children: React.ReactNode;
}) {
  const registryMessages = bundleId
    ? getI18nBundleRegistry()[bundleId]
    : undefined;

  const [cachedBundle, setCachedBundle] = useState<{
    id: string;
    messages: AbstractIntlMessages;
  } | null>(() =>
    bundleId && registryMessages
      ? { id: bundleId, messages: registryMessages }
      : null,
  );

  useEffect(() => {
    if (!bundleId || !scriptUrl || typeof document === "undefined") return;
    if (getI18nBundleRegistry()[bundleId]) return;
    let cancelled = false;
    const script = document.createElement("script");
    script.src = scriptUrl;
    script.async = true;
    script.onload = () => {
      if (cancelled) return;
      const loaded = getI18nBundleRegistry()[bundleId];
      if (loaded) {
        setCachedBundle({ id: bundleId, messages: loaded });
      }
    };
    document.head.appendChild(script);
    return () => {
      cancelled = true;
    };
  }, [bundleId, scriptUrl]);

  const resolvedMessages = useMemo(() => {
    if (messages) return messages;
    const base = registryMessages ?? cachedBundle?.messages ?? EMPTY_MESSAGES;
    if (!overrides?.length) return base;
    return applyClientMessageOverrides(base, overrides);
  }, [messages, registryMessages, cachedBundle, overrides]);

  return (
    <NextIntlClientProvider
      locale={locale}
      messages={resolvedMessages}
      timeZone={timeZone}
      getMessageFallback={getMessageFallback}
      onError={onIntlError}
    >
      {children}
    </NextIntlClientProvider>
  );
}
