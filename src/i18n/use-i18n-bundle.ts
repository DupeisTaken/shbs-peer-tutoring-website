"use client";

import { useEffect, useState } from "react";
import type { AbstractIntlMessages } from "next-intl";

import { getI18nBundleRegistry } from "./apply-overrides";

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

/**
 * Loads an external content-hashed i18n bundle `<script>` when it is not already present
 * in the browser registry (e.g., during soft locale switches or public-to-signed-in transitions).
 *
 * - Performs zero network requests when `getI18nBundleRegistry()[bundleId]` is already populated.
 * - Retains the last loaded bundle's base messages (with `isCurrent: false`) while a new
 *   `bundleId` downloads so soft locale switches avoid flashing `⟦...⟧` fallback keys, while
 *   preventing the new locale's DB `overrides` from mixing onto prior-locale messages.
 * - Cleans up failed `<script>` elements (on `onerror` or on `onload` without registry population)
 *   and schedules bounded retries, with a single online-reconnect recovery attempt if offline.
 * - Cancels timers, listeners, and in-flight scripts cleanly on unmount or bundle change.
 */
export function useI18nBundle(
  bundleId: string | undefined,
  scriptUrl: string | undefined,
  retryDelaysMs: readonly number[] = I18N_BUNDLE_RETRY_DELAYS_MS,
): I18nBundleState {
  const registryMessages = bundleId
    ? getI18nBundleRegistry()[bundleId]
    : undefined;

  const [loadedBundle, setLoadedBundle] = useState<{
    id: string;
    messages: AbstractIntlMessages;
  } | null>(() =>
    bundleId && registryMessages
      ? { id: bundleId, messages: registryMessages }
      : null,
  );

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

    let activeScript: HTMLScriptElement | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let attempt = 0;
    let retryIndex = 0;
    let exhausted = false;
    let onlineRecoveryUsed = false;
    let onlineListenerAttached = false;

    const detachScript = (script: HTMLScriptElement, remove: boolean) => {
      script.onload = null;
      script.onerror = null;
      if (remove) script.remove();
    };

    const clearRetryTimer = () => {
      if (retryTimer !== null) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
    };

    const detachOnline = () => {
      if (onlineListenerAttached && typeof window !== "undefined") {
        window.removeEventListener("online", handleOnline);
        onlineListenerAttached = false;
      }
    };

    const adoptIfLoaded = (): boolean => {
      const loaded = getI18nBundleRegistry()[bundleId];
      if (!loaded) return false;
      clearRetryTimer();
      detachOnline();
      if (!cancelled) {
        setLoadedBundle({ id: bundleId, messages: loaded });
      }
      return true;
    };

    const scheduleRetry = () => {
      if (cancelled || adoptIfLoaded()) return;
      const delay = retryDelaysMs[retryIndex];
      if (delay === undefined) {
        exhausted = true;
        if (onlineRecoveryUsed) detachOnline();
        return;
      }
      retryIndex += 1;
      clearRetryTimer();
      retryTimer = setTimeout(() => {
        retryTimer = null;
        if (cancelled || adoptIfLoaded()) return;
        loadAttempt();
      }, delay);
    };

    const loadAttempt = () => {
      if (cancelled) return;
      const script = document.createElement("script");
      script.src = buildRetryUrl(scriptUrl, attempt);
      script.async = true;
      script.dataset.i18nBundleId = bundleId;
      attempt += 1;
      activeScript = script;

      const handleFailure = () => {
        if (activeScript === script) activeScript = null;
        detachScript(script, true);
        if (cancelled) return;
        if (onlineRecoveryUsed && exhausted) {
          detachOnline();
          return;
        }
        scheduleRetry();
      };

      script.onload = () => {
        if (activeScript === script) activeScript = null;
        if (cancelled) {
          detachScript(script, true);
          return;
        }
        if (adoptIfLoaded()) {
          detachScript(script, false);
          return;
        }
        // Treat an onload that did not populate the expected bundle (e.g. corrupt/empty response)
        // the same as a network error so we clean up the tag and retry.
        detachScript(script, true);
        if (onlineRecoveryUsed && exhausted) {
          detachOnline();
          return;
        }
        scheduleRetry();
      };

      script.onerror = handleFailure;
      document.head.appendChild(script);
    };

    function handleOnline() {
      if (cancelled || activeScript || adoptIfLoaded()) return;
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

    // If the bundle landed in the registry between render and effect commit, adopt it
    // asynchronously (avoiding synchronous setState-in-effect) with zero extra requests.
    if (getI18nBundleRegistry()[bundleId]) {
      queueMicrotask(() => {
        if (!cancelled) adoptIfLoaded();
      });
      return () => {
        cancelled = true;
      };
    }

    if (typeof window !== "undefined") {
      window.addEventListener("online", handleOnline);
      onlineListenerAttached = true;
    }

    loadAttempt();

    return () => {
      cancelled = true;
      clearRetryTimer();
      detachOnline();
      if (activeScript) {
        detachScript(activeScript, true);
        activeScript = null;
      }
    };
  }, [bundleId, scriptUrl, registryMessages, loadedBundle?.id, retryDelaysMs]);

  if (!bundleId) return { messages: undefined, isCurrent: true };
  if (registryMessages) return { messages: registryMessages, isCurrent: true };
  if (loadedBundle?.id === bundleId) {
    return { messages: loadedBundle.messages, isCurrent: true };
  }
  return { messages: loadedBundle?.messages, isCurrent: false };
}
