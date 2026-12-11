import { db } from "./db";
import { isPgListenerConnected } from "./realtime/notify-bus";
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
  schoolHoursShutdown?: boolean;
  schoolHoursActiveTick?: Promise<void>;
  schoolHoursNextAllowedAt?: number;
  schoolHoursRunNow?: () => void;
};

const BLOCKED_BACKOFF_MS = 10 * 60_000;
const NOTIFY_SAFETY_CAP_MS = 60 * 60_000;

/** Clear adaptive idle backoff on this instance after a local or PG-notified schedule/settings write. */
export function wakeSchoolHoursWorker(options?: { immediate?: boolean }) {
  state.schoolHoursNextAllowedAt = 0;
  recordWorkerNextWake("school-hours", Date.now());
  if (
    options?.immediate &&
    state.schoolHoursWorker &&
    !state.schoolHoursShutdown
  ) {
    state.schoolHoursRunNow?.();
  }
}

/** One bounded domain sweep per tick. The persisted occurrence and predecessor,
 * not the timer or delivery success, own the financial reporting chain. */
export function startSchoolHoursWorker() {
  if (state.schoolHoursWorker) return;
  state.schoolHoursShutdown = false;
  state.schoolHoursNextAllowedAt = 0;
  recordWorkerStart("school-hours", 60_000);
  let running = false;
  const run = async () => {
    if (running || state.schoolHoursShutdown) return;
    if (Date.now() < (state.schoolHoursNextAllowedAt ?? 0)) return;
    running = true;
    const tick = (async () => {
      try {
        await recordWorkerTick("school-hours", async ({ markFailed }) => {
          try {
            const result = await sweepSchoolHours(db);
            const nowMs = Date.now();
            if (
              result &&
              typeof result === "object" &&
              "blocked" in result &&
              result.blocked
            ) {
              state.schoolHoursNextAllowedAt = nowMs + BLOCKED_BACKOFF_MS;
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
              state.schoolHoursNextAllowedAt =
                sleepMs > 60_000 ? nowMs + sleepMs : 0;
            } else if (
              result &&
              typeof result === "object" &&
              "nextCheckDelayMs" in result &&
              typeof result.nextCheckDelayMs === "number" &&
              result.nextCheckDelayMs > 60_000
            ) {
              state.schoolHoursNextAllowedAt = nowMs + result.nextCheckDelayMs;
            } else {
              state.schoolHoursNextAllowedAt = 0;
            }
            recordWorkerNextWake(
              "school-hours",
              state.schoolHoursNextAllowedAt || null,
            );
          } catch (error) {
            state.schoolHoursNextAllowedAt = 0;
            recordWorkerNextWake("school-hours", null);
            markFailed(error);
            console.error(
              "[school-hours] Issue sweep failed; check database and reporting configuration.",
              safeErrorMeta(error),
            );
          }
        });
      } finally {
        running = false;
        state.schoolHoursActiveTick = undefined;
      }
    })();
    state.schoolHoursActiveTick = tick;
    await tick;
  };
  state.schoolHoursRunNow = () => void run();
  state.schoolHoursWorker = setInterval(() => void run(), 60_000);
  state.schoolHoursWorker.unref();
  void run();
}

export function stopSchoolHoursWorker(): Promise<void> {
  state.schoolHoursShutdown = true;
  state.schoolHoursRunNow = undefined;
  recordWorkerStop("school-hours");
  if (state.schoolHoursWorker) {
    clearInterval(state.schoolHoursWorker);
    state.schoolHoursWorker = undefined;
  }
  return state.schoolHoursActiveTick ?? Promise.resolve();
}
