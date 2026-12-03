import { db } from "~/server/db";
import { safeErrorMeta } from "~/server/transactions";
import { sweepScheduledRefreshes } from "./scheduled-refresh";

const state = globalThis as typeof globalThis & {
  scheduledRefreshWorker?: ReturnType<typeof setInterval>;
  scheduledRefreshShutdown?: boolean;
  scheduledRefreshActiveTick?: Promise<void>;
};

/** Process guards bound local work; database transactions own cross-instance admission. */
export function startScheduledRefreshWorker() {
  if (state.scheduledRefreshWorker) return;
  state.scheduledRefreshShutdown = false;
  let running = false;
  const run = async () => {
    if (running || state.scheduledRefreshShutdown) return;
    running = true;
    const tick = (async () => {
      try {
        await sweepScheduledRefreshes(db);
      } catch (error) {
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
