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

const RESUME_REFETCH_THROTTLE_MS = 5_000;

let installed = false;
let activityInitialized = false;
let lastActivityAt = Date.now();
let hiddenState =
  typeof document !== "undefined" && document.visibilityState === "hidden";
const listeners = new Map<ActivityListener, number>();

function emitActivity() {
  for (const listener of listeners.keys()) listener();
}

function effectiveInteractionThrottleMs(): number {
  let minThreshold = 1_000;
  for (const idleAfterMs of listeners.values()) {
    if (Number.isFinite(idleAfterMs) && idleAfterMs > 0 && idleAfterMs < minThreshold) {
      minThreshold = idleAfterMs;
    }
  }
  return minThreshold;
}

function handleUserInteraction() {
  const now = Date.now();
  const delta = now - lastActivityAt;
  // Throttle noisy events (wheel/pointer) to at most once per second (or below
  // the shortest subscribed idle threshold), while never freezing on backward clock jumps.
  if (
    delta >= 0 &&
    delta < effectiveInteractionThrottleMs() &&
    !hiddenState
  ) {
    return;
  }
  activityInitialized = true;
  lastActivityAt = now;
  hiddenState =
    typeof document !== "undefined" && document.visibilityState === "hidden";
  emitActivity();
}

function handleVisibilityChange() {
  hiddenState =
    typeof document !== "undefined" && document.visibilityState === "hidden";
  if (!hiddenState) {
    activityInitialized = true;
    lastActivityAt = Date.now();
  }
  emitActivity();
}

function ensureGlobalActivityListeners() {
  if (installed || typeof window === "undefined") return;
  installed = true;
  if (!activityInitialized) {
    activityInitialized = true;
    lastActivityAt = Date.now();
  }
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

function subscribeGlobalActivity(
  listener: ActivityListener,
  idleAfterMs: number,
): () => void {
  ensureGlobalActivityListeners();
  listeners.set(listener, idleAfterMs);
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
  activityInitialized = true;
  lastActivityAt = now;
  hiddenState =
    typeof document !== "undefined" && document.visibilityState === "hidden";
  emitActivity();
}

/**
 * Tracks whether the user is currently active on a visible tab.
 * Shares one passive set of window/document listeners across all mounted hooks.
 * When `enabled` is false (e.g. a closed retained dialog), unsubscribes and
 * clears its per-hook idle timer so hidden surfaces schedule zero work.
 */
export function useUserActivityState(
  idleAfterMs = IDLE_POLL_THRESHOLD_MS,
  enabled = true,
): { idle: boolean; hidden: boolean } {
  const [state, setState] = useState<{ idle: boolean; hidden: boolean }>(() => {
    if (!enabled) return { idle: false, hidden: false };
    const snap = getActivitySnapshot();
    const idle =
      snap.hidden ||
      ((installed || activityInitialized) &&
        Date.now() - snap.lastActivityAt >= idleAfterMs);
    return {
      hidden: snap.hidden,
      idle,
    };
  });

  if (!enabled && (state.idle || state.hidden)) {
    setState({ idle: false, hidden: false });
  }

  useEffect(() => {
    if (!enabled) return;
    let idleTimer: ReturnType<typeof setTimeout> | undefined;

    const sync = () => {
      clearTimeout(idleTimer);
      const snap = getActivitySnapshot();
      const elapsed = Math.max(0, Date.now() - snap.lastActivityAt);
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

    // Subscribe first so global listeners initialize `lastActivityAt` before the
    // initial `sync()` computes elapsed inactivity on a cold chunk mount.
    const unsubscribe = subscribeGlobalActivity(sync, idleAfterMs);
    sync();
    return () => {
      clearTimeout(idleTimer);
      unsubscribe();
    };
  }, [idleAfterMs, enabled]);

  return enabled ? state : { idle: false, hidden: false };
}

/**
 * Returns a React Query `refetchInterval` that pauses completely (`false`) while
 * the tab is hidden or the user is idle, cutting idle background polling to 0 req/hr.
 * When the user returns from idle or hidden state, invokes `onResume` once
 * (locally throttled per tab so each tab refreshes its own in-memory cache).
 */
export function useIdlePollInterval({
  enabled = true,
  activeIntervalMs = IDLE_POLL_ACTIVE_INTERVAL_MS,
  idleAfterMs = IDLE_POLL_THRESHOLD_MS,
  onResume,
}: {
  enabled?: boolean;
  activeIntervalMs?: number;
  idleAfterMs?: number;
  onResume?: () => void;
} = {}): number | false {
  const { idle, hidden } = useUserActivityState(idleAfterMs, enabled);
  const wasInactiveRef = useRef(idle || hidden);
  const wasEnabledRef = useRef(enabled);
  const onResumeRef = useRef(onResume);
  useEffect(() => {
    onResumeRef.current = onResume;
  }, [onResume]);
  const lastResumeAtRef = useRef(-Infinity);

  const inactive = idle || hidden;
  useEffect(() => {
    const wasInactive = wasInactiveRef.current;
    const wasEnabled = wasEnabledRef.current;
    wasInactiveRef.current = inactive;
    wasEnabledRef.current = enabled;
    // Only resume-refetch when the tab/user returns from idle or hidden while already enabled,
    // never when `enabled` itself toggles (e.g., explicit access-denial recovery or dialog reopen).
    if (wasEnabled && enabled && wasInactive && !inactive) {
      const now = Date.now();
      if (
        now < lastResumeAtRef.current ||
        now - lastResumeAtRef.current >= RESUME_REFETCH_THROTTLE_MS
      ) {
        lastResumeAtRef.current = now;
        onResumeRef.current?.();
      }
    }
  }, [inactive, enabled]);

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
