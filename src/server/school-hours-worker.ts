import { db } from "./db";
import { sweepSchoolHours } from "./school-hours";
import { safeErrorMeta } from "./transactions";

const state = globalThis as typeof globalThis & {
  schoolHoursWorker?: ReturnType<typeof setInterval>;
  schoolHoursShutdown?: boolean;
  schoolHoursActiveTick?: Promise<void>;
  schoolHoursNextAllowedAt?: number;
};

const BLOCKED_BACKOFF_MS = 10 * 60_000;

/** Clear adaptive idle backoff on this instance after a local schedule/settings write. */
export function wakeSchoolHoursWorker() {
  state.schoolHoursNextAllowedAt = 0;
}

/** One bounded domain sweep per tick. The persisted occurrence and predecessor,
 * not the timer or delivery success, own the financial reporting chain. */
export function startSchoolHoursWorker() {
  if (state.schoolHoursWorker) return;
  state.schoolHoursShutdown = false;
  state.schoolHoursNextAllowedAt = 0;
  let running = false;
  const run = async () => {
    if (running || state.schoolHoursShutdown) return;
    if (Date.now() < (state.schoolHoursNextAllowedAt ?? 0)) return;
    running = true;
    const tick = (async () => {
      try {
        const result = await sweepSchoolHours(db);
        if (
          result &&
          typeof result === "object" &&
          "blocked" in result &&
          result.blocked
        ) {
          state.schoolHoursNextAllowedAt = Date.now() + BLOCKED_BACKOFF_MS;
        } else if (
          result &&
          typeof result === "object" &&
          "nextCheckDelayMs" in result &&
          typeof result.nextCheckDelayMs === "number" &&
          result.nextCheckDelayMs > 60_000
        ) {
          state.schoolHoursNextAllowedAt = Date.now() + result.nextCheckDelayMs;
        } else {
          state.schoolHoursNextAllowedAt = 0;
        }
      } catch (error) {
        state.schoolHoursNextAllowedAt = 0;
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
