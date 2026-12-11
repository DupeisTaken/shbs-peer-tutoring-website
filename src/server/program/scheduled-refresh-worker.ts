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
  scheduledRefreshShutdown?: boolean;
  scheduledRefreshActiveTick?: Promise<void>;
  scheduledRefreshNextAllowedAt?: number;
  scheduledRefreshRunNow?: () => void;
};

const NOTIFY_SAFETY_CAP_MS = 60 * 60_000;

/** Clear adaptive idle backoff on this instance after scheduling a refresh or PG NOTIFY. */
export function wakeScheduledRefreshWorker(options?: { immediate?: boolean }) {
  state.scheduledRefreshNextAllowedAt = 0;
  recordWorkerNextWake("scheduled-refresh", Date.now());
  if (
    options?.immediate &&
    state.scheduledRefreshWorker &&
    !state.scheduledRefreshShutdown
  ) {
    state.scheduledRefreshRunNow?.();
  }
}

/** Process guards bound local work; database transactions own cross-instance admission. */
export function startScheduledRefreshWorker() {
  if (state.scheduledRefreshWorker) return;
  state.scheduledRefreshShutdown = false;
  state.scheduledRefreshNextAllowedAt = 0;
  recordWorkerStart("scheduled-refresh", 30_000);
  let running = false;
  const run = async () => {
    if (running || state.scheduledRefreshShutdown) return;
    if (Date.now() < (state.scheduledRefreshNextAllowedAt ?? 0)) return;
    running = true;
    const tick = (async () => {
      try {
        await recordWorkerTick("scheduled-refresh", async ({ markFailed }) => {
          try {
            const result = await sweepScheduledRefreshes(db);
            const nowMs = Date.now();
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
              state.scheduledRefreshNextAllowedAt =
                sleepMs > 30_000 ? nowMs + sleepMs : 0;
            } else {
              const delay =
                result &&
                typeof result === "object" &&
                "nextCheckDelayMs" in result &&
                typeof result.nextCheckDelayMs === "number" &&
                result.nextCheckDelayMs > 30_000
                  ? result.nextCheckDelayMs
                  : 0;
              state.scheduledRefreshNextAllowedAt =
                delay > 0 ? nowMs + delay : 0;
            }
            recordWorkerNextWake(
              "scheduled-refresh",
              state.scheduledRefreshNextAllowedAt || null,
            );
          } catch (error) {
            state.scheduledRefreshNextAllowedAt = 0;
            recordWorkerNextWake("scheduled-refresh", null);
            markFailed(error);
            console.error(
              "[scheduled-refresh] sweep failed; schedules will retry on the next sweep.",
              safeErrorMeta(error),
            );
          }
        });
      } finally {
        running = false;
        state.scheduledRefreshActiveTick = undefined;
      }
    })();
    state.scheduledRefreshActiveTick = tick;
    await tick;
  };
  state.scheduledRefreshRunNow = () => void run();
  state.scheduledRefreshWorker = setInterval(() => void run(), 30_000);
  state.scheduledRefreshWorker.unref();
  void run();
}

export function stopScheduledRefreshWorker(): Promise<void> {
  state.scheduledRefreshShutdown = true;
  state.scheduledRefreshRunNow = undefined;
  recordWorkerStop("scheduled-refresh");
  if (state.scheduledRefreshWorker) {
    clearInterval(state.scheduledRefreshWorker);
    state.scheduledRefreshWorker = undefined;
  }
  return state.scheduledRefreshActiveTick ?? Promise.resolve();
}
