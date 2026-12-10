import { db } from "./db";
import { sweepSchoolHours } from "./school-hours";
import { safeErrorMeta } from "./transactions";

const state = globalThis as typeof globalThis & {
  schoolHoursWorker?: ReturnType<typeof setInterval>;
  schoolHoursShutdown?: boolean;
  schoolHoursActiveTick?: Promise<void>;
};

const BLOCKED_BACKOFF_MS = 10 * 60_000;

/** One bounded domain sweep per tick. The persisted occurrence and predecessor,
 * not the timer or delivery success, own the financial reporting chain. */
export function startSchoolHoursWorker() {
  if (state.schoolHoursWorker) return;
  state.schoolHoursShutdown = false;
  let running = false;
  let backoffUntil = 0;
  const run = async () => {
    if (running || state.schoolHoursShutdown) return;
    if (Date.now() < backoffUntil) return;
    running = true;
    const tick = (async () => {
      try {
        const result = await sweepSchoolHours(db);
        backoffUntil =
          result && typeof result === "object" && "blocked" in result && result.blocked
            ? Date.now() + BLOCKED_BACKOFF_MS
            : 0;
      } catch (error) {
        backoffUntil = 0;
        console.error(
          "[school-hours] Issue sweep failed; check database and reporting configuration.",
          safeErrorMeta(error),
        );
      } finally {
        running = false;
        state.schoolHoursActiveTick = undefined;
      }
    })();
    state.schoolHoursActiveTick = tick;
    await tick;
  };
  state.schoolHoursWorker = setInterval(() => void run(), 60_000);
  state.schoolHoursWorker.unref();
  void run();
}

export function stopSchoolHoursWorker(): Promise<void> {
  state.schoolHoursShutdown = true;
  if (state.schoolHoursWorker) {
    clearInterval(state.schoolHoursWorker);
    state.schoolHoursWorker = undefined;
  }
  return state.schoolHoursActiveTick ?? Promise.resolve();
}
