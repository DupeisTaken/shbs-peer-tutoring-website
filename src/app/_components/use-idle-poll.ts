"use client";

import { useEffect, useRef, useState } from "react";
import {
  IDLE_POLL_ACTIVE_INTERVAL_MS,
  IDLE_POLL_THRESHOLD_MS,
  computeIdlePollInterval,
} from "~/lib/idle-poll";

type ActivitySnapshot = {
  lastActivityAt: number;
  hidden: boolean;
};

type ActivityListener = () => void;

let installed = false;
let lastActivityAt = Date.now();
let hiddenState =
  typeof document !== "undefined" && document.visibilityState === "hidden";
const listeners = new Set<ActivityListener>();

function emitActivity() {
  for (const listener of listeners) listener();
}

function handleUserInteraction() {
  const now = Date.now();
  // Throttle noisy events (wheel/pointer) to at most once per second.
  if (now - lastActivityAt < 1_000 && !hiddenState) return;
  lastActivityAt = now;
  hiddenState =
    typeof document !== "undefined" && document.visibilityState === "hidden";
  emitActivity();
}

function handleVisibilityChange() {
  hiddenState =
    typeof document !== "undefined" && document.visibilityState === "hidden";
  if (!hiddenState) {
    lastActivityAt = Date.now();
  }
  emitActivity();
}

function ensureGlobalActivityListeners() {
  if (installed || typeof window === "undefined") return;
  installed = true;
  lastActivityAt = Date.now();
  hiddenState =
    typeof document !== "undefined" && document.visibilityState === "hidden";
  window.addEventListener("pointerdown", handleUserInteraction, {
    passive: true,
  });
  window.addEventListener("keydown", handleUserInteraction, { passive: true });
  window.addEventListener("wheel", handleUserInteraction, { passive: true });
  window.addEventListener("touchstart", handleUserInteraction, {
    passive: true,
  });
  window.addEventListener("focus", handleVisibilityChange);
  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", handleVisibilityChange);
  }
}

function subscribeGlobalActivity(listener: ActivityListener): () => void {
  ensureGlobalActivityListeners();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function getActivitySnapshot(): ActivitySnapshot {
  return {
    lastActivityAt,
    hidden:
      typeof document !== "undefined"
        ? document.visibilityState === "hidden"
        : hiddenState,
  };
}

/** Test-only reset for deterministic idle-timer tests. */
export function resetUserActivityForTest(now = Date.now()): void {
  lastActivityAt = now;
  hiddenState =
    typeof document !== "undefined" && document.visibilityState === "hidden";
  emitActivity();
}

/**
 * Tracks whether the user is currently active on a visible tab.
 * Shares one passive set of window/document listeners across all mounted hooks.
 */
export function useUserActivityState(
  idleAfterMs = IDLE_POLL_THRESHOLD_MS,
): { idle: boolean; hidden: boolean } {
  const [state, setState] = useState<{ idle: boolean; hidden: boolean }>(() => {
    const snap = getActivitySnapshot();
    return {
      hidden: snap.hidden,
      idle: snap.hidden || Date.now() - snap.lastActivityAt >= idleAfterMs,
    };
  });

  useEffect(() => {
    let idleTimer: ReturnType<typeof setTimeout> | undefined;

    const sync = () => {
      clearTimeout(idleTimer);
      const snap = getActivitySnapshot();
      const elapsed = Date.now() - snap.lastActivityAt;
      const idle = snap.hidden || elapsed >= idleAfterMs;
      setState((prev) =>
        prev.idle === idle && prev.hidden === snap.hidden
          ? prev
          : { idle, hidden: snap.hidden },
      );
      if (!idle && !snap.hidden) {
        const remaining = Math.max(1, idleAfterMs - elapsed);
        idleTimer = setTimeout(() => {
          setState((prev) => (prev.idle ? prev : { ...prev, idle: true }));
        }, remaining);
      }
    };

    sync();
    const unsubscribe = subscribeGlobalActivity(sync);
    return () => {
      clearTimeout(idleTimer);
      unsubscribe();
    };
  }, [idleAfterMs]);

  return state;
}

/**
 * Returns a React Query `refetchInterval` that pauses completely (`false`) while
 * the tab is hidden or the user is idle, cutting idle background polling to 0 req/hr.
 * When the user returns from idle or hidden state, invokes `onResume` once (throttled
 * and optionally coalesced across sibling tabs via BroadcastChannel).
 */
export function useIdlePollInterval({
  enabled = true,
  activeIntervalMs = IDLE_POLL_ACTIVE_INTERVAL_MS,
  idleAfterMs = IDLE_POLL_THRESHOLD_MS,
  onResume,
  channelKey,
}: {
  enabled?: boolean;
  activeIntervalMs?: number;
  idleAfterMs?: number;
  onResume?: () => void;
  channelKey?: string;
} = {}): number | false {
  const { idle, hidden } = useUserActivityState(idleAfterMs);
  const wasInactiveRef = useRef(idle || hidden);
  const onResumeRef = useRef(onResume);
  useEffect(() => {
    onResumeRef.current = onResume;
  }, [onResume]);
  const lastRemoteSyncRef = useRef(0);

  useEffect(() => {
    if (!channelKey || typeof BroadcastChannel !== "function") return;
    let channel: BroadcastChannel | null = null;
    try {
      channel = new BroadcastChannel(`shbs-poll:${channelKey}`);
      channel.onmessage = (event: MessageEvent<unknown>) => {
        const data = event.data as { at?: unknown } | null;
        if (typeof data?.at === "number") {
          lastRemoteSyncRef.current = Math.max(
            lastRemoteSyncRef.current,
            data.at,
          );
        }
      };
    } catch {
      channel = null;
    }
    return () => {
      try {
        channel?.close();
      } catch {
        // Ignore close errors.
      }
    };
  }, [channelKey]);

  const inactive = idle || hidden;
  useEffect(() => {
    const wasInactive = wasInactiveRef.current;
    wasInactiveRef.current = inactive;
    // Only resume-refetch when the tab/user returns from idle or hidden while already enabled,
    // never when `enabled` itself toggles (e.g., explicit access-denial recovery).
    if (wasInactive && !inactive && enabled) {
      const now = Date.now();
      if (now - lastRemoteSyncRef.current >= 5_000) {
        lastRemoteSyncRef.current = now;
        if (channelKey && typeof BroadcastChannel === "function") {
          try {
            const ch = new BroadcastChannel(`shbs-poll:${channelKey}`);
            ch.postMessage({ at: now });
            ch.close();
          } catch {
            // Ignore BroadcastChannel errors.
          }
        }
        onResumeRef.current?.();
      }
    }
  }, [inactive, enabled, channelKey]);

  return computeIdlePollInterval({
    enabled,
    hidden,
    idle,
    activeIntervalMs,
  });
}

/**
 * Visibility-aware replacement for `window.setInterval` for local UI clocks.
 * Stops waking up background tabs while still refreshing immediately on focus/visibility return.
 */
export function useVisibilityAwareInterval(
  callback: () => void,
  intervalMs: number,
  enabled = true,
): void {
  const callbackRef = useRef(callback);
  useEffect(() => {
    callbackRef.current = callback;
  }, [callback]);

  useEffect(() => {
    if (!enabled || typeof window === "undefined") return;
    let timer: number | undefined;

    const start = () => {
      if (timer !== undefined) window.clearInterval(timer);
      if (
        typeof document !== "undefined" &&
        document.visibilityState === "hidden"
      ) {
        timer = undefined;
        return;
      }
      timer = window.setInterval(() => callbackRef.current(), intervalMs);
    };

    const onWake = () => {
      if (
        typeof document !== "undefined" &&
        document.visibilityState === "hidden"
      ) {
        if (timer !== undefined) {
          window.clearInterval(timer);
          timer = undefined;
        }
        return;
      }
      callbackRef.current();
      start();
    };

    start();
    window.addEventListener("focus", onWake);
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onWake);
    }
    return () => {
      if (timer !== undefined) window.clearInterval(timer);
      window.removeEventListener("focus", onWake);
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onWake);
      }
    };
  }, [intervalMs, enabled]);
}
