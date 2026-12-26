import { db } from "./db";
import { isPgListenerConnected } from "./realtime/notify-bus";
import { resolveWorkerWakeAfterTick } from "./program/scheduled-refresh-worker";
import { sweepSchoolHours } from "./school-hours";
import { safeErrorMeta } from "./transactions";
import {
  recordWorkerNextWake,
  recordWorkerStart,
  recordWorkerStop,
  recordWorkerTick,
} from "./observability/worker-monitor";

const state = globalThis as typeof globalThis & {
  schoolHoursWorker?: ReturnType<typeof setInterval>;
  schoolHoursWorkerToken?: symbol;
  schoolHoursShutdown?: boolean;
  schoolHoursActiveTick?: Promise<void>;
  schoolHoursRunning?: boolean;
  schoolHoursNextAllowedAt?: number;
  schoolHoursWakeGeneration?: number;
  schoolHoursWakePending?: boolean;
  schoolHoursFollowUpTimer?: ReturnType<typeof setTimeout>;
  schoolHoursInitialTimer?: ReturnType<typeof setTimeout>;
  schoolHoursRunNow?: () => void;
};

const BLOCKED_BACKOFF_MS = 10 * 60_000;
const NOTIFY_SAFETY_CAP_MS = 60 * 60_000;

/** Clear adaptive idle backoff on this instance after a local or PG-notified schedule/settings write. */
export function wakeSchoolHoursWorker(options?: { immediate?: boolean }) {
  state.schoolHoursWakeGeneration =
    (state.schoolHoursWakeGeneration ?? 0) + 1;
  state.schoolHoursNextAllowedAt = 0;
  recordWorkerNextWake("school-hours", Date.now());
  if (
    options?.immediate &&
    (state.schoolHoursWorker || state.schoolHoursInitialTimer) &&
    !state.schoolHoursShutdown
  ) {
    if (state.schoolHoursRunning) {
      state.schoolHoursWakePending = true;
    } else {
      state.schoolHoursRunNow?.();
    }
  }
}

/** One bounded domain sweep per tick. The persisted occurrence and predecessor,
 * not the timer or delivery success, own the financial reporting chain. */
export function startSchoolHoursWorker(options?: {
  initialDelayMs?: number;
}) {
  if (state.schoolHoursWorker || state.schoolHoursInitialTimer) return;
  const workerToken = Symbol("school-hours-worker");
  state.schoolHoursWorkerToken = workerToken;
  state.schoolHoursShutdown = false;
  state.schoolHoursRunning = false;
  state.schoolHoursNextAllowedAt = 0;
  state.schoolHoursWakeGeneration = state.schoolHoursWakeGeneration ?? 0;
  state.schoolHoursWakePending = false;
  if (state.schoolHoursFollowUpTimer) {
    clearTimeout(state.schoolHoursFollowUpTimer);
    state.schoolHoursFollowUpTimer = undefined;
  }
  if (state.schoolHoursInitialTimer) {
    clearTimeout(state.schoolHoursInitialTimer);
    state.schoolHoursInitialTimer = undefined;
  }
  recordWorkerStart("school-hours", 60_000);
  let running = false;
  const isCurrentWorker = () =>
    state.schoolHoursWorkerToken === workerToken && !state.schoolHoursShutdown;
  const ensureRecurringInterval = () => {
    if (state.schoolHoursWorker || !isCurrentWorker()) return;
    const worker = setInterval(() => void run(), 60_000);
    state.schoolHoursWorker = worker;
    worker.unref();
  };
  const run = async () => {
    if (running || !isCurrentWorker()) return;
    if (state.schoolHoursInitialTimer) {
      clearTimeout(state.schoolHoursInitialTimer);
      state.schoolHoursInitialTimer = undefined;
    }
    ensureRecurringInterval();
    if (Date.now() < (state.schoolHoursNextAllowedAt ?? 0)) return;
    running = true;
    state.schoolHoursRunning = true;
    const tickWakeGeneration = state.schoolHoursWakeGeneration ?? 0;
    state.schoolHoursWakePending = false;
    if (state.schoolHoursFollowUpTimer) {
      clearTimeout(state.schoolHoursFollowUpTimer);
      state.schoolHoursFollowUpTimer = undefined;
    }
    let tickFailed = false;
    let tickCompletedCleanly = false;
    const tickRef: { current?: Promise<void> } = {};
    const tick = (async () => {
      try {
        await recordWorkerTick("school-hours", async ({ markFailed }) => {
          try {
            const result = await sweepSchoolHours(db);
            const nowMs = Date.now();
            let computedNextAllowedAt = 0;
            if (
              result &&
              typeof result === "object" &&
              "blocked" in result &&
              result.blocked
            ) {
              computedNextAllowedAt = nowMs + BLOCKED_BACKOFF_MS;
            } else if (
              isPgListenerConnected() &&
              result &&
              typeof result === "object" &&
              "nextWakeAt" in result
            ) {
              const nextWakeAt = result.nextWakeAt;
              const sleepMs = nextWakeAt
                ? Math.min(
                    NOTIFY_SAFETY_CAP_MS,
                    Math.max(60_000, nextWakeAt.getTime() - nowMs),
                  )
                : NOTIFY_SAFETY_CAP_MS;
              computedNextAllowedAt = sleepMs > 60_000 ? nowMs + sleepMs : 0;
            } else if (
              result &&
              typeof result === "object" &&
              "nextCheckDelayMs" in result &&
              typeof result.nextCheckDelayMs === "number" &&
              result.nextCheckDelayMs > 60_000
            ) {
              computedNextAllowedAt = nowMs + result.nextCheckDelayMs;
            }
            const wakeResolution = resolveWorkerWakeAfterTick({
              tickWakeGeneration,
              currentWakeGeneration: state.schoolHoursWakeGeneration ?? 0,
              wakePending: Boolean(state.schoolHoursWakePending),
              shutdown: Boolean(state.schoolHoursShutdown),
              hasWorker: state.schoolHoursWorkerToken === workerToken,
              tickFailed: false,
              computedNextAllowedAt,
            });
            if (wakeResolution.applyComputedBackoff && isCurrentWorker()) {
              state.schoolHoursNextAllowedAt = wakeResolution.nextAllowedAt;
              recordWorkerNextWake(
                "school-hours",
                state.schoolHoursNextAllowedAt || null,
              );
            }
          } catch (error) {
            tickFailed = true;
            if (isCurrentWorker()) {
              state.schoolHoursNextAllowedAt = 0;
              recordWorkerNextWake("school-hours", null);
            }
            markFailed(error);
            console.error(
              "[school-hours] Issue sweep failed; check database and reporting configuration.",
              safeErrorMeta(error),
            );
          }
        });
        tickCompletedCleanly = !tickFailed;
      } finally {
        running = false;
        if (state.schoolHoursActiveTick === tickRef.current) {
          state.schoolHoursRunning = false;
          state.schoolHoursActiveTick = undefined;
        }
        if (state.schoolHoursWorkerToken === workerToken) {
          const wakeResolution = resolveWorkerWakeAfterTick({
            tickWakeGeneration,
            currentWakeGeneration: state.schoolHoursWakeGeneration ?? 0,
            wakePending: Boolean(state.schoolHoursWakePending),
            shutdown: Boolean(state.schoolHoursShutdown),
            hasWorker: true,
            tickFailed: !tickCompletedCleanly,
            computedNextAllowedAt: 0,
          });
          state.schoolHoursWakePending = false;
          if (
            wakeResolution.scheduleFollowUp &&
            !state.schoolHoursFollowUpTimer
          ) {
            state.schoolHoursFollowUpTimer = setTimeout(() => {
              state.schoolHoursFollowUpTimer = undefined;
              void run();
            }, 0);
            state.schoolHoursFollowUpTimer.unref?.();
          }
        }
      }
    })();
    tickRef.current = tick;
    state.schoolHoursActiveTick = tick;
    await tick;
  };
  state.schoolHoursRunNow = () => void run();
  const initialDelayMs =
    typeof options?.initialDelayMs === "number" &&
    Number.isFinite(options.initialDelayMs) &&
    options.initialDelayMs > 0
      ? options.initialDelayMs
      : 0;
  if (initialDelayMs > 0) {
    const initialTimer = setTimeout(() => {
      if (state.schoolHoursInitialTimer === initialTimer) {
        state.schoolHoursInitialTimer = undefined;
      }
      void run();
    }, initialDelayMs);
    state.schoolHoursInitialTimer = initialTimer;
    initialTimer.unref?.();
  } else {
    ensureRecurringInterval();
    void run();
  }
}

export function stopSchoolHoursWorker(): Promise<void> {
  state.schoolHoursShutdown = true;
  state.schoolHoursWorkerToken = undefined;
  state.schoolHoursWakePending = false;
  state.schoolHoursRunNow = undefined;
  if (state.schoolHoursInitialTimer) {
    clearTimeout(state.schoolHoursInitialTimer);
    state.schoolHoursInitialTimer = undefined;
  }
  if (state.schoolHoursFollowUpTimer) {
    clearTimeout(state.schoolHoursFollowUpTimer);
    state.schoolHoursFollowUpTimer = undefined;
  }
  recordWorkerStop("school-hours");
  if (state.schoolHoursWorker) {
    clearInterval(state.schoolHoursWorker);
    state.schoolHoursWorker = undefined;
  }
  return state.schoolHoursActiveTick ?? Promise.resolve();
}
