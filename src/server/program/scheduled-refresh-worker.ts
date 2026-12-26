import { db } from "~/server/db";
import { isPgListenerConnected } from "~/server/realtime/notify-bus";
import { safeErrorMeta } from "~/server/transactions";
import {
  recordWorkerNextWake,
  recordWorkerStart,
  recordWorkerStop,
  recordWorkerTick,
} from "~/server/observability/worker-monitor";
import { sweepScheduledRefreshes } from "./scheduled-refresh";

const state = globalThis as typeof globalThis & {
  scheduledRefreshWorker?: ReturnType<typeof setInterval>;
  scheduledRefreshWorkerToken?: symbol;
  scheduledRefreshShutdown?: boolean;
  scheduledRefreshActiveTick?: Promise<void>;
  scheduledRefreshRunning?: boolean;
  scheduledRefreshNextAllowedAt?: number;
  scheduledRefreshWakeGeneration?: number;
  scheduledRefreshWakePending?: boolean;
  scheduledRefreshFollowUpTimer?: ReturnType<typeof setTimeout>;
  scheduledRefreshInitialTimer?: ReturnType<typeof setTimeout>;
  scheduledRefreshRunNow?: () => void;
};

const NOTIFY_SAFETY_CAP_MS = 60 * 60_000;

export type WorkerWakeAfterTickInput = {
  tickWakeGeneration: number;
  currentWakeGeneration: number;
  wakePending: boolean;
  shutdown: boolean;
  hasWorker: boolean;
  tickFailed: boolean;
  computedNextAllowedAt: number;
};

export type WorkerWakeAfterTickResolution = {
  wokeDuringTick: boolean;
  applyComputedBackoff: boolean;
  nextAllowedAt: number;
  scheduleFollowUp: boolean;
};

/** Pure wake/backoff arbitration so concurrent wakeups cannot be overwritten by stale tick snapshots. */
export function resolveWorkerWakeAfterTick(
  input: WorkerWakeAfterTickInput,
): WorkerWakeAfterTickResolution {
  const wokeDuringTick =
    input.currentWakeGeneration !== input.tickWakeGeneration;
  const applyComputedBackoff = !input.tickFailed && !wokeDuringTick;
  return {
    wokeDuringTick,
    applyComputedBackoff,
    nextAllowedAt: applyComputedBackoff ? input.computedNextAllowedAt : 0,
    scheduleFollowUp:
      !input.tickFailed &&
      !input.shutdown &&
      input.hasWorker &&
      input.wakePending,
  };
}

/** Clear adaptive idle backoff on this instance after scheduling a refresh or PG NOTIFY. */
export function wakeScheduledRefreshWorker(options?: { immediate?: boolean }) {
  state.scheduledRefreshWakeGeneration =
    (state.scheduledRefreshWakeGeneration ?? 0) + 1;
  state.scheduledRefreshNextAllowedAt = 0;
  recordWorkerNextWake("scheduled-refresh", Date.now());
  if (
    options?.immediate &&
    (state.scheduledRefreshWorker || state.scheduledRefreshInitialTimer) &&
    !state.scheduledRefreshShutdown
  ) {
    if (state.scheduledRefreshRunning) {
      state.scheduledRefreshWakePending = true;
    } else {
      state.scheduledRefreshRunNow?.();
    }
  }
}

/** Process guards bound local work; database transactions own cross-instance admission. */
export function startScheduledRefreshWorker(options?: {
  initialDelayMs?: number;
}) {
  if (state.scheduledRefreshWorker || state.scheduledRefreshInitialTimer) return;
  const workerToken = Symbol("scheduled-refresh-worker");
  state.scheduledRefreshWorkerToken = workerToken;
  state.scheduledRefreshShutdown = false;
  state.scheduledRefreshRunning = false;
  state.scheduledRefreshNextAllowedAt = 0;
  state.scheduledRefreshWakeGeneration =
    state.scheduledRefreshWakeGeneration ?? 0;
  state.scheduledRefreshWakePending = false;
  if (state.scheduledRefreshFollowUpTimer) {
    clearTimeout(state.scheduledRefreshFollowUpTimer);
    state.scheduledRefreshFollowUpTimer = undefined;
  }
  if (state.scheduledRefreshInitialTimer) {
    clearTimeout(state.scheduledRefreshInitialTimer);
    state.scheduledRefreshInitialTimer = undefined;
  }
  recordWorkerStart("scheduled-refresh", 30_000);
  let running = false;
  const isCurrentWorker = () =>
    state.scheduledRefreshWorkerToken === workerToken &&
    !state.scheduledRefreshShutdown;
  const ensureRecurringInterval = () => {
    if (state.scheduledRefreshWorker || !isCurrentWorker()) return;
    const worker = setInterval(() => void run(), 30_000);
    state.scheduledRefreshWorker = worker;
    worker.unref();
  };
  const run = async () => {
    if (running || !isCurrentWorker()) return;
    if (state.scheduledRefreshInitialTimer) {
      clearTimeout(state.scheduledRefreshInitialTimer);
      state.scheduledRefreshInitialTimer = undefined;
    }
    ensureRecurringInterval();
    if (Date.now() < (state.scheduledRefreshNextAllowedAt ?? 0)) return;
    running = true;
    state.scheduledRefreshRunning = true;
    const tickWakeGeneration = state.scheduledRefreshWakeGeneration ?? 0;
    state.scheduledRefreshWakePending = false;
    if (state.scheduledRefreshFollowUpTimer) {
      clearTimeout(state.scheduledRefreshFollowUpTimer);
      state.scheduledRefreshFollowUpTimer = undefined;
    }
    let tickFailed = false;
    let tickCompletedCleanly = false;
    const tickRef: { current?: Promise<void> } = {};
    const tick = (async () => {
      try {
        await recordWorkerTick("scheduled-refresh", async ({ markFailed }) => {
          try {
            const result = await sweepScheduledRefreshes(db);
            const nowMs = Date.now();
            let computedNextAllowedAt = 0;
            if (
              isPgListenerConnected() &&
              result &&
              typeof result === "object" &&
              "nextWakeAt" in result
            ) {
              const nextWakeAt = result.nextWakeAt;
              const sleepMs = nextWakeAt
                ? Math.min(
                    NOTIFY_SAFETY_CAP_MS,
                    Math.max(30_000, nextWakeAt.getTime() - nowMs),
                  )
                : NOTIFY_SAFETY_CAP_MS;
              computedNextAllowedAt = sleepMs > 30_000 ? nowMs + sleepMs : 0;
            } else {
              const delay =
                result &&
                typeof result === "object" &&
                "nextCheckDelayMs" in result &&
                typeof result.nextCheckDelayMs === "number" &&
                result.nextCheckDelayMs > 30_000
                  ? result.nextCheckDelayMs
                  : 0;
              computedNextAllowedAt = delay > 0 ? nowMs + delay : 0;
            }
            const wakeResolution = resolveWorkerWakeAfterTick({
              tickWakeGeneration,
              currentWakeGeneration: state.scheduledRefreshWakeGeneration ?? 0,
              wakePending: Boolean(state.scheduledRefreshWakePending),
              shutdown: Boolean(state.scheduledRefreshShutdown),
              hasWorker: state.scheduledRefreshWorkerToken === workerToken,
              tickFailed: false,
              computedNextAllowedAt,
            });
            if (wakeResolution.applyComputedBackoff && isCurrentWorker()) {
              state.scheduledRefreshNextAllowedAt =
                wakeResolution.nextAllowedAt;
              recordWorkerNextWake(
                "scheduled-refresh",
                state.scheduledRefreshNextAllowedAt || null,
              );
            }
          } catch (error) {
            tickFailed = true;
            if (isCurrentWorker()) {
              state.scheduledRefreshNextAllowedAt = 0;
              recordWorkerNextWake("scheduled-refresh", null);
            }
            markFailed(error);
            console.error(
              "[scheduled-refresh] sweep failed; schedules will retry on the next sweep.",
              safeErrorMeta(error),
            );
          }
        });
        tickCompletedCleanly = !tickFailed;
      } finally {
        running = false;
        if (state.scheduledRefreshActiveTick === tickRef.current) {
          state.scheduledRefreshRunning = false;
          state.scheduledRefreshActiveTick = undefined;
        }
        if (state.scheduledRefreshWorkerToken === workerToken) {
          const wakeResolution = resolveWorkerWakeAfterTick({
            tickWakeGeneration,
            currentWakeGeneration: state.scheduledRefreshWakeGeneration ?? 0,
            wakePending: Boolean(state.scheduledRefreshWakePending),
            shutdown: Boolean(state.scheduledRefreshShutdown),
            hasWorker: true,
            tickFailed: !tickCompletedCleanly,
            computedNextAllowedAt: 0,
          });
          state.scheduledRefreshWakePending = false;
          if (
            wakeResolution.scheduleFollowUp &&
            !state.scheduledRefreshFollowUpTimer
          ) {
            state.scheduledRefreshFollowUpTimer = setTimeout(() => {
              state.scheduledRefreshFollowUpTimer = undefined;
              void run();
            }, 0);
            state.scheduledRefreshFollowUpTimer.unref?.();
          }
        }
      }
    })();
    tickRef.current = tick;
    state.scheduledRefreshActiveTick = tick;
    await tick;
  };
  state.scheduledRefreshRunNow = () => void run();
  const initialDelayMs =
    typeof options?.initialDelayMs === "number" &&
    Number.isFinite(options.initialDelayMs) &&
    options.initialDelayMs > 0
      ? options.initialDelayMs
      : 0;
  if (initialDelayMs > 0) {
    const initialTimer = setTimeout(() => {
      if (state.scheduledRefreshInitialTimer === initialTimer) {
        state.scheduledRefreshInitialTimer = undefined;
      }
      void run();
    }, initialDelayMs);
    state.scheduledRefreshInitialTimer = initialTimer;
    initialTimer.unref?.();
  } else {
    ensureRecurringInterval();
    void run();
  }
}

export function stopScheduledRefreshWorker(): Promise<void> {
  state.scheduledRefreshShutdown = true;
  state.scheduledRefreshWorkerToken = undefined;
  state.scheduledRefreshWakePending = false;
  state.scheduledRefreshRunNow = undefined;
  if (state.scheduledRefreshInitialTimer) {
    clearTimeout(state.scheduledRefreshInitialTimer);
    state.scheduledRefreshInitialTimer = undefined;
  }
  if (state.scheduledRefreshFollowUpTimer) {
    clearTimeout(state.scheduledRefreshFollowUpTimer);
    state.scheduledRefreshFollowUpTimer = undefined;
  }
  recordWorkerStop("scheduled-refresh");
  if (state.scheduledRefreshWorker) {
    clearInterval(state.scheduledRefreshWorker);
    state.scheduledRefreshWorker = undefined;
  }
  return state.scheduledRefreshActiveTick ?? Promise.resolve();
}
