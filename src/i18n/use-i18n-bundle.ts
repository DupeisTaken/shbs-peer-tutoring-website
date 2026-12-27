"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { AbstractIntlMessages } from "next-intl";

import {
  getI18nBundleRegistry,
  resolveI18nBundleMessages,
} from "./apply-overrides";

/** Bounded retry delays for dynamic client i18n bundle script loads (1 initial + 3 retries = 4 max). */
export const I18N_BUNDLE_RETRY_DELAYS_MS = [250, 750, 1500] as const;

export type I18nBundleState = {
  /** Resolved base messages (current bundle when loaded, or last loaded bundle while switching). */
  messages: AbstractIntlMessages | undefined;
  /** True when `messages` belongs to the current `bundleId` (safe to merge current `overrides`). */
  isCurrent: boolean;
};

function buildRetryUrl(scriptUrl: string, attempt: number): string {
  if (attempt <= 0) return scriptUrl;
  const separator = scriptUrl.includes("?") ? "&" : "?";
  return `${scriptUrl}${separator}retry=${attempt}`;
}

type BundleListener = (messages: AbstractIntlMessages) => void;

type ActiveBundleLoader = {
  subscribers: Set<BundleListener>;
  restartIfExhaustedIdle: (nextRetryDelaysMs: readonly number[]) => void;
  dispose: () => void;
};

const activeBundleLoaders = new Map<string, ActiveBundleLoader>();

function readRegistryBundle(bundleId: string): AbstractIntlMessages | undefined {
  const registry = getI18nBundleRegistry();
  return Object.hasOwn(registry, bundleId) ? registry[bundleId] : undefined;
}

function detachScript(script: HTMLScriptElement, remove: boolean): void {
  script.onload = null;
  script.onerror = null;
  if (remove) script.remove();
}

function subscribeBundleLoader(
  bundleId: string,
  scriptUrl: string,
  retryDelaysMs: readonly number[],
  onLoaded: BundleListener,
): () => void {
  const key = `${bundleId}\0${scriptUrl}`;
  const existing = activeBundleLoaders.get(key);
  if (existing) {
    existing.subscribers.add(onLoaded);
    // A brand-new subscriber joining after an earlier subscriber exhausted its
    // bounded retry budget (while waiting for an `online` event) should get a
    // fresh load cycle instead of remaining permanently stuck with no script.
    existing.restartIfExhaustedIdle(retryDelaysMs);
    return () => {
      existing.subscribers.delete(onLoaded);
      if (existing.subscribers.size === 0) {
        existing.dispose();
      }
    };
  }

  const subscribers = new Set<BundleListener>([onLoaded]);
  let activeRetryDelaysMs = retryDelaysMs;
  let activeScript: HTMLScriptElement | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let attempt = 0;
  let retryIndex = 0;
  let exhausted = false;
  let onlineRecoveryUsed = false;
  let onlineListenerAttached = false;
  let disposed = false;

  const clearRetryTimer = () => {
    if (retryTimer !== null) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
  };

  const attachOnline = () => {
    if (!onlineListenerAttached && typeof window !== "undefined") {
      window.addEventListener("online", handleOnline);
      onlineListenerAttached = true;
    }
  };

  const detachOnline = () => {
    if (onlineListenerAttached && typeof window !== "undefined") {
      window.removeEventListener("online", handleOnline);
      onlineListenerAttached = false;
    }
  };

  const finishLoader = () => {
    disposed = true;
    clearRetryTimer();
    detachOnline();
    if (activeBundleLoaders.get(key) === loader) {
      activeBundleLoaders.delete(key);
    }
    if (activeScript) {
      detachScript(activeScript, true);
      activeScript = null;
    }
  };

  const adoptIfLoaded = (): boolean => {
    const loaded = readRegistryBundle(bundleId);
    if (!loaded) return false;
    const listeners = Array.from(subscribers);
    subscribers.clear();
    finishLoader();
    for (const listener of listeners) {
      listener(loaded);
    }
    return true;
  };

  const scheduleRetry = () => {
    if (disposed || adoptIfLoaded()) return;
    const delay = activeRetryDelaysMs[retryIndex];
    if (delay === undefined) {
      exhausted = true;
      if (onlineRecoveryUsed) finishLoader();
      return;
    }
    retryIndex += 1;
    clearRetryTimer();
    retryTimer = setTimeout(() => {
      retryTimer = null;
      if (disposed || adoptIfLoaded()) return;
      loadAttempt();
    }, delay);
  };

  const loadAttempt = () => {
    if (disposed) return;
    const script = document.createElement("script");
    script.src = buildRetryUrl(scriptUrl, attempt);
    script.async = true;
    script.dataset.i18nBundleId = bundleId;
    attempt += 1;
    activeScript = script;

    const handleFailure = () => {
      if (activeScript === script) activeScript = null;
      detachScript(script, true);
      if (disposed) return;
      if (onlineRecoveryUsed && exhausted) {
        finishLoader();
        return;
      }
      scheduleRetry();
    };

    script.onload = () => {
      if (activeScript === script) activeScript = null;
      // Remove completed `<script>` elements from `document.head` once executed
      // (messages live in `globalThis.__SHBS_I18N__`) so locale/tier switches do
      // not accumulate leaked script tags (#1149).
      detachScript(script, true);
      if (disposed) return;
      if (adoptIfLoaded()) return;
      // Treat an onload that did not populate the expected bundle (e.g. corrupt/empty response)
      // the same as a network error so we clean up the tag and retry.
      if (onlineRecoveryUsed && exhausted) {
        finishLoader();
        return;
      }
      scheduleRetry();
    };

    script.onerror = handleFailure;
    document.head.appendChild(script);
  };

  function handleOnline() {
    if (disposed || activeScript || adoptIfLoaded()) return;
    if (retryTimer !== null) {
      clearRetryTimer();
      loadAttempt();
      return;
    }
    if (exhausted && !onlineRecoveryUsed) {
      onlineRecoveryUsed = true;
      detachOnline();
      loadAttempt();
    }
  }

  const loader: ActiveBundleLoader = {
    subscribers,
    restartIfExhaustedIdle: (nextRetryDelaysMs) => {
      if (disposed || activeScript || retryTimer !== null || !exhausted) return;
      if (adoptIfLoaded()) return;
      activeRetryDelaysMs = nextRetryDelaysMs;
      retryIndex = 0;
      exhausted = false;
      onlineRecoveryUsed = false;
      attachOnline();
      loadAttempt();
    },
    dispose: () => {
      subscribers.clear();
      finishLoader();
    },
  };

  activeBundleLoaders.set(key, loader);

  attachOnline();

  loadAttempt();

  return () => {
    subscribers.delete(onLoaded);
    if (subscribers.size === 0) {
      loader.dispose();
    }
  };
}

/**
 * Loads an external content-hashed i18n bundle `<script>` when it is not already present
 * in the browser registry (e.g., during soft locale switches or public-to-signed-in transitions).
 *
 * - Performs zero network requests when `getI18nBundleRegistry()[bundleId]` is already populated.
 * - Retains the last loaded bundle's base messages (with `isCurrent: false`) while a new
 *   `bundleId` downloads so soft locale switches avoid flashing `⟦...⟧` fallback keys, while
 *   preventing the new locale's DB `overrides` from mixing onto prior-locale messages.
 * - Deduplicates concurrent loads for the same `(bundleId, scriptUrl)`, removes injected
 *   `<script>` elements on completion, failure, or unmount so `document.head` does not leak
 *   DOM nodes, and schedules bounded retries with a single online-reconnect recovery attempt.
 */
export function useI18nBundle(
  bundleId: string | undefined,
  scriptUrl: string | undefined,
  retryDelaysMs: readonly number[] = I18N_BUNDLE_RETRY_DELAYS_MS,
): I18nBundleState {
  const rawRegistryMessages = bundleId
    ? (readRegistryBundle(bundleId) ??
      (typeof window === "undefined"
        ? resolveI18nBundleMessages(bundleId)
        : undefined))
    : undefined;
  const registryMessages =
    rawRegistryMessages && typeof rawRegistryMessages === "object"
      ? rawRegistryMessages
      : undefined;

  const [loadedBundle, setLoadedBundle] = useState<{
    id: string;
    messages: AbstractIntlMessages;
  } | null>(() =>
    bundleId && registryMessages
      ? { id: bundleId, messages: registryMessages }
      : null,
  );

  const retryDelaysRef = useRef(retryDelaysMs);
  useLayoutEffect(() => {
    retryDelaysRef.current = retryDelaysMs;
  }, [retryDelaysMs]);

  useEffect(() => {
    if (!bundleId || typeof document === "undefined") return;

    let cancelled = false;

    // Keep `loadedBundle` synced with preloaded registry hits asynchronously (zero network
    // requests) so a subsequent transition to an unloaded bundle retains the latest locale.
    if (registryMessages) {
      if (loadedBundle?.id !== bundleId) {
        queueMicrotask(() => {
          if (!cancelled) {
            setLoadedBundle({ id: bundleId, messages: registryMessages });
          }
        });
      }
      return () => {
        cancelled = true;
      };
    }

    if (!scriptUrl) return;

    // If the bundle landed in the registry between render and effect commit, adopt it
    // asynchronously (avoiding synchronous setState-in-effect) with zero extra requests.
    const lateRegistryMessages = readRegistryBundle(bundleId);
    if (lateRegistryMessages) {
      queueMicrotask(() => {
        if (!cancelled) {
          setLoadedBundle({ id: bundleId, messages: lateRegistryMessages });
        }
      });
      return () => {
        cancelled = true;
      };
    }

    const unsubscribe = subscribeBundleLoader(
      bundleId,
      scriptUrl,
      retryDelaysRef.current,
      (loaded) => {
        if (!cancelled) {
          setLoadedBundle({ id: bundleId, messages: loaded });
        }
      },
    );

    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [bundleId, scriptUrl, registryMessages, loadedBundle?.id]);

  if (!bundleId) return { messages: undefined, isCurrent: true };
  if (registryMessages) return { messages: registryMessages, isCurrent: true };
  if (loadedBundle?.id === bundleId) {
    return { messages: loadedBundle.messages, isCurrent: true };
  }
  return { messages: loadedBundle?.messages, isCurrent: false };
}
