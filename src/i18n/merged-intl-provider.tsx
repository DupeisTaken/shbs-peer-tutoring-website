"use client";

import type { ReactNode } from "react";
import * as nextIntl from "next-intl";
import type { AbstractIntlMessages } from "next-intl";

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
 * provider so layouts only serialize their own incremental message subset.
 */
export function MergedIntlProvider({
  messages,
  children,
}: {
  messages: AbstractIntlMessages;
  children: ReactNode;
}) {
  let parentMessages: AbstractIntlMessages = {};
  let locale: string | undefined;
  let timeZone: string | undefined;
  try {
    parentMessages = readParentMessages();
  } catch {
    parentMessages = {};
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
  const merged = mergeMessageMaps(parentMessages, messages);
  const Provider = nextIntl.NextIntlClientProvider;
  if (!Provider) return <>{children}</>;
  return (
    <Provider locale={locale} timeZone={timeZone} messages={merged}>
      {children}
    </Provider>
  );
}
