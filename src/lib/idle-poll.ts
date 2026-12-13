/**
 * Pure scheduling helpers for idle-aware, visibility-aware foreground polling.
 *
 * Non-schedule surfaces (messaging inbox, admin request queues, program settings,
 * delivery status, scheduled refresh, continuation windows) must stop issuing
 * background polling requests once a tab is hidden or idle so idle browser tabs
 * produce 0 background polling traffic while still refreshing promptly on user
 * return, focus, or scheduled time boundaries.
 */

/** Default user-inactivity threshold before foreground polling pauses (2 minutes). */
export const IDLE_POLL_THRESHOLD_MS = 120_000;

/** Default active-tab polling interval for non-schedule live lists (60 seconds). */
export const IDLE_POLL_ACTIVE_INTERVAL_MS = 60_000;

/** Scheduled-refresh polling only engages when execution is within 5 minutes. */
export const SCHEDULED_REFRESH_POLL_WINDOW_MS = 300_000;

/** Cap single boundary timers at 24h to stay well below JS 32-bit setTimeout overflow. */
export const MAX_SCHEDULED_WAKEUP_DELAY_MS = 24 * 60 * 60 * 1000;

/** Bounded exponential backoff steps for in-flight email delivery checks. */
export const IN_FLIGHT_DELIVERY_BACKOFF_STEPS_MS = [
  15_000,
  30_000,
  60_000,
  120_000,
] as const;

export function computeIdlePollInterval({
  enabled,
  hidden,
  idle,
  activeIntervalMs = IDLE_POLL_ACTIVE_INTERVAL_MS,
}: {
  enabled: boolean;
  hidden: boolean;
  idle: boolean;
  activeIntervalMs?: number;
}): number | false {
  if (!enabled || hidden || idle) return false;
  if (!Number.isFinite(activeIntervalMs) || activeIntervalMs <= 0) return false;
  return activeIntervalMs;
}

export function computeScheduledRefreshPollInterval({
  state,
  executeAt,
  nowMs,
  hidden,
  idle,
  activeIntervalMs = 30_000,
}: {
  state?: string | null;
  executeAt?: string | Date | null;
  nowMs: number;
  hidden: boolean;
  idle: boolean;
  activeIntervalMs?: number;
}): number | false {
  if (state !== "SCHEDULED" || hidden || idle) return false;
  if (executeAt != null) {
    const executeMs =
      executeAt instanceof Date
        ? executeAt.getTime()
        : new Date(executeAt).getTime();
    if (
      Number.isFinite(executeMs) &&
      executeMs - nowMs > SCHEDULED_REFRESH_POLL_WINDOW_MS
    ) {
      // Schedule is far in the future; avoid polling every 30s for hours/days.
      return false;
    }
  }
  return activeIntervalMs;
}

/**
 * Computes the one-shot wakeup delay (ms) for an active visible tab watching a
 * `SCHEDULED` program refresh so it wakes when crossing into the 5-minute
 * polling window (`executeAt - 5 min`) and again at `executeAt` itself.
 * Returns `null` when no boundary timer is needed (non-SCHEDULED, hidden/idle,
 * missing/invalid `executeAt`, or already at/past `executeAt`).
 */
export function computeScheduledRefreshBoundaryDelayMs({
  state,
  executeAt,
  nowMs,
  hidden,
  idle,
}: {
  state?: string | null;
  executeAt?: string | Date | null;
  nowMs: number;
  hidden: boolean;
  idle: boolean;
}): number | null {
  if (state !== "SCHEDULED" || hidden || idle || executeAt == null) {
    return null;
  }
  const executeMs =
    executeAt instanceof Date
      ? executeAt.getTime()
      : new Date(executeAt).getTime();
  if (!Number.isFinite(executeMs)) return null;
  const remainingMs = executeMs - nowMs;
  if (remainingMs <= 0) return null;
  if (remainingMs > SCHEDULED_REFRESH_POLL_WINDOW_MS) {
    return Math.min(
      Math.max(1, remainingMs - SCHEDULED_REFRESH_POLL_WINDOW_MS),
      MAX_SCHEDULED_WAKEUP_DELAY_MS,
    );
  }
  return Math.max(1, remainingMs);
}

export type InFlightDeliveryBackoffState = {
  attempt: number;
  lastUpdatedAt: number;
};

/**
 * Advances in-flight email delivery backoff strictly when a new fetch completes
 * (`updatedAt` changes from a previously observed positive timestamp), so
 * component re-renders and keystrokes never burn backoff tiers.
 */
export function stepInFlightDeliveryBackoff({
  previous,
  status,
  updatedAt,
  hidden,
  idle,
}: {
  previous: InFlightDeliveryBackoffState;
  status?: string | null;
  updatedAt: number;
  hidden: boolean;
  idle: boolean;
}): { next: InFlightDeliveryBackoffState; delay: number | false } {
  const inFlight = status === "PENDING" || status === "SENDING";
  if (!inFlight) {
    return {
      next: { attempt: 0, lastUpdatedAt: 0 },
      delay: false,
    };
  }
  if (hidden || idle) {
    return {
      next: {
        attempt: 0,
        lastUpdatedAt: updatedAt > 0 ? updatedAt : previous.lastUpdatedAt,
      },
      delay: false,
    };
  }
  let attempt = previous.attempt;
  let lastUpdatedAt = previous.lastUpdatedAt;
  if (updatedAt > 0 && updatedAt !== lastUpdatedAt) {
    if (lastUpdatedAt > 0) {
      attempt = Math.min(
        attempt + 1,
        IN_FLIGHT_DELIVERY_BACKOFF_STEPS_MS.length - 1,
      );
    }
    lastUpdatedAt = updatedAt;
  }
  return {
    next: { attempt, lastUpdatedAt },
    delay: computeInFlightDeliveryBackoffMs({
      status,
      attempt,
      hidden,
      idle,
    }),
  };
}

export function computeInFlightDeliveryBackoffMs({
  status,
  attempt,
  hidden,
  idle,
}: {
  status?: string | null;
  attempt: number;
  hidden: boolean;
  idle: boolean;
}): number | false {
  if ((status !== "PENDING" && status !== "SENDING") || hidden || idle) {
    return false;
  }
  const index = Math.min(
    Math.max(0, Math.floor(Number.isFinite(attempt) ? attempt : 0)),
    IN_FLIGHT_DELIVERY_BACKOFF_STEPS_MS.length - 1,
  );
  return IN_FLIGHT_DELIVERY_BACKOFF_STEPS_MS[index]!;
}

export function hasActiveEmailDeliveryWork(
  status?: { retrying?: number } | null,
): boolean {
  return (status?.retrying ?? 0) > 0;
}
