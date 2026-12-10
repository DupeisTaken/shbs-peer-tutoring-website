import { db } from "~/server/db";
import { safeErrorMeta } from "~/server/transactions";
import { sweepScheduledRefreshes } from "./scheduled-refresh";

const state = globalThis as typeof globalThis & {
  scheduledRefreshWorker?: ReturnType<typeof setInterval>;
  scheduledRefreshShutdown?: boolean;
  scheduledRefreshActiveTick?: Promise<void>;
  scheduledRefreshNextAllowedAt?: number;
};

/** Clear adaptive idle backoff on this instance after scheduling a refresh. */
export function wakeScheduledRefreshWorker() {
  state.scheduledRefreshNextAllowedAt = 0;
}

/** Process guards bound local work; database transactions own cross-instance admission. */
export function startScheduledRefreshWorker() {
  if (state.scheduledRefreshWorker) return;
  state.scheduledRefreshShutdown = false;
  state.scheduledRefreshNextAllowedAt = 0;
  let running = false;
  const run = async () => {
    if (running || state.scheduledRefreshShutdown) return;
    if (Date.now() < (state.scheduledRefreshNextAllowedAt ?? 0)) return;
    running = true;
    const tick = (async () => {
      try {
        const result = await sweepScheduledRefreshes(db);
        const delay =
          result &&
          typeof result === "object" &&
          "nextCheckDelayMs" in result &&
          typeof result.nextCheckDelayMs === "number" &&
          result.nextCheckDelayMs > 30_000
            ? result.nextCheckDelayMs
            : 0;
        state.scheduledRefreshNextAllowedAt = delay > 0 ? Date.now() + delay : 0;
      } catch (error) {
        state.scheduledRefreshNextAllowedAt = 0;
        console.error(
          "[scheduled-refresh] sweep failed; schedules will retry on the next sweep.",
          safeErrorMeta(error),
        );
      } finally {
        running = false;
        state.scheduledRefreshActiveTick = undefined;
      }
    })();
    state.scheduledRefreshActiveTick = tick;
    await tick;
  };
  state.scheduledRefreshWorker = setInterval(() => void run(), 30_000);
  state.scheduledRefreshWorker.unref();
  void run();
}

export function stopScheduledRefreshWorker(): Promise<void> {
  state.scheduledRefreshShutdown = true;
  if (state.scheduledRefreshWorker) {
    clearInterval(state.scheduledRefreshWorker);
    state.scheduledRefreshWorker = undefined;
  }
  return state.scheduledRefreshActiveTick ?? Promise.resolve();
}
