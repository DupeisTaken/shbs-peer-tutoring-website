"use client";

import { useMemo, type ReactNode } from "react";
import * as nextIntl from "next-intl";
import type { AbstractIntlMessages } from "next-intl";
import {
  applyClientMessageOverrides,
  type ClientMessageOverrideRow,
} from "~/i18n/apply-overrides";
import { useI18nBundle } from "~/i18n/use-i18n-bundle";

const EMPTY_MESSAGES: AbstractIntlMessages = {};

const readParentMessages: () => AbstractIntlMessages = (() => {
  try {
    return typeof nextIntl.useMessages === "function"
      ? nextIntl.useMessages
      : () => ({});
  } catch {
    return () => ({});
  }
})();

const readParentLocale: () => string | undefined = (() => {
  try {
    return typeof nextIntl.useLocale === "function"
      ? nextIntl.useLocale
      : () => undefined;
  } catch {
    return () => undefined;
  }
})();

const readParentTimeZone: () => string | undefined = (() => {
  try {
    return typeof nextIntl.useTimeZone === "function"
      ? nextIntl.useTimeZone
      : () => undefined;
  } catch {
    return () => undefined;
  }
})();

function mergeMessageMaps(
  parent: AbstractIntlMessages,
  overrides: AbstractIntlMessages,
): AbstractIntlMessages {
  const merged: AbstractIntlMessages = { ...parent };
  for (const [key, value] of Object.entries(overrides)) {
    const existing = merged[key];
    if (
      existing &&
      typeof existing === "object" &&
      !Array.isArray(existing) &&
      value &&
      typeof value === "object" &&
      !Array.isArray(value)
    ) {
      merged[key] = mergeMessageMaps(existing, value);
    } else {
      merged[key] = value;
    }
  }
  return merged;
}

/**
 * `next-intl` v4 replaces (rather than merges) `messages` in nested providers.
 * This client boundary deep-merges route-scoped namespaces on top of the parent
 * provider so layouts only serialize their own incremental message subset — or
 * load it from a content-hashed, immutable cached `<script>` bundle (`bundleId`
 * + `scriptUrl`) with tiny inline DB `overrides`.
 */
export function MergedIntlProvider({
  messages,
  bundleId,
  scriptUrl,
  overrides,
  children,
}: {
  messages?: AbstractIntlMessages;
  bundleId?: string;
  scriptUrl?: string;
  overrides?: readonly ClientMessageOverrideRow[];
  children: ReactNode;
}) {
  let parentMessages: AbstractIntlMessages = EMPTY_MESSAGES;
  let locale: string | undefined;
  let timeZone: string | undefined;
  try {
    parentMessages = readParentMessages();
  } catch {
    parentMessages = EMPTY_MESSAGES;
  }
  try {
    locale = readParentLocale();
  } catch {
    locale = undefined;
  }
  try {
    timeZone = readParentTimeZone();
  } catch {
    timeZone = undefined;
  }

  const bundle = useI18nBundle(
    messages ? undefined : bundleId,
    messages ? undefined : scriptUrl,
  );

  const deltaMessages = useMemo(() => {
    if (messages) return messages;
    const base = bundle.messages ?? EMPTY_MESSAGES;
    if (!bundle.isCurrent || !overrides?.length) return base;
    return applyClientMessageOverrides(base, overrides);
  }, [messages, bundle.messages, bundle.isCurrent, overrides]);

  const merged = useMemo(
    () => mergeMessageMaps(parentMessages, deltaMessages),
    [parentMessages, deltaMessages],
  );
  const Provider = nextIntl.NextIntlClientProvider;
  if (!Provider) return <>{children}</>;
  return (
    <Provider locale={locale} timeZone={timeZone} messages={merged}>
      {children}
    </Provider>
  );
}
