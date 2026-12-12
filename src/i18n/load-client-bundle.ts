"use client";

import type { AbstractIntlMessages } from "next-intl";
import { getI18nBundleRegistry } from "~/i18n/apply-overrides";

type PendingBundleEntry = {
  script: HTMLScriptElement;
  listeners: Set<(messages: AbstractIntlMessages | undefined) => void>;
  cleanupScript: () => void;
};

const pendingBundles = new Map<string, PendingBundleEntry>();

/**
 * Loads a content-hashed i18n client bundle `<script>` at most once per
 * `(bundleId, scriptUrl)` while active subscribers exist, deduplicating
 * concurrent mounts and removing the injected `<script>` node and its event
 * listeners upon completion, error, or unmount so `document.head` never leaks.
 */
export function subscribeClientI18nBundle(
  bundleId: string,
  scriptUrl: string,
  onLoaded: (messages: AbstractIntlMessages) => void,
): () => void {
  const existingMessages = getI18nBundleRegistry()[bundleId];
  if (existingMessages) {
    onLoaded(existingMessages);
    return () => undefined;
  }
  if (typeof document === "undefined") {
    return () => undefined;
  }

  let cancelled = false;
  const listener = (loaded: AbstractIntlMessages | undefined) => {
    if (cancelled || !loaded) return;
    onLoaded(loaded);
  };

  const entryKey = `${bundleId}\0${scriptUrl}`;
  const existingEntry = pendingBundles.get(entryKey);
  if (existingEntry) {
    existingEntry.listeners.add(listener);
  } else {
    const script = document.createElement("script");
    script.src = scriptUrl;
    script.async = true;
    script.dataset.shbsI18nBundle = bundleId;

    const finish = (isLoad: boolean) => {
      const current = pendingBundles.get(entryKey);
      if (current !== created) return;
      pendingBundles.delete(entryKey);
      created.cleanupScript();
      const loaded = isLoad ? getI18nBundleRegistry()[bundleId] : undefined;
      for (const cb of created.listeners) {
        cb(loaded);
      }
      created.listeners.clear();
    };

    const onLoad = () => finish(true);
    const onError = () => finish(false);

    const created: PendingBundleEntry = {
      script,
      listeners: new Set([listener]),
      cleanupScript: () => {
        script.removeEventListener("load", onLoad);
        script.removeEventListener("error", onError);
        script.remove();
      },
    };
    script.addEventListener("load", onLoad, { once: true });
    script.addEventListener("error", onError, { once: true });
    pendingBundles.set(entryKey, created);
    document.head.appendChild(script);
  }

  return () => {
    cancelled = true;
    const current = pendingBundles.get(entryKey);
    if (!current) return;
    current.listeners.delete(listener);
    if (current.listeners.size === 0) {
      pendingBundles.delete(entryKey);
      current.cleanupScript();
    }
  };
}
