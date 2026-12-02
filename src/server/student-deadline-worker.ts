import { db } from "./db";
import { expireStudentRequests } from "./student-request-state";
import { deliverSignupNotices } from "./student-signup-appeals";
import { settleActiveContinuationOpening } from "./program/continuation-opening";
import { reconcileStudentContinuations } from "./student-continuation-assignment";
import { safeErrorMeta } from "./transactions";

const state = globalThis as typeof globalThis & {
  studentDeadlineWorker?: ReturnType<typeof setInterval>;
  studentDeadlineShutdown?: boolean;
  studentDeadlineActiveTick?: Promise<void>;
};

/** One lightweight worker per process; database locks make multiple instances safe. */
export function startStudentDeadlineWorker() {
  if (state.studentDeadlineWorker) return;
  state.studentDeadlineShutdown = false;
  let running = false;
  const run = async () => {
    if (running || state.studentDeadlineShutdown) return;
    running = true;
    const tasks: readonly [string, () => Promise<unknown>][] = [
      ["continuation-opening", () => settleActiveContinuationOpening(db)],
      ["expire-requests", () => expireStudentRequests(db)],
      ["reconcile-continuations", () => reconcileStudentContinuations(db)],
      [
        "prune-confirmations",
        () =>
          db.studentActionConfirmation.deleteMany({
            where: { expiresAt: { lt: new Date() } },
          }),
      ],
      [
        "deliver-signup-notices",
        () =>
          deliverSignupNotices(db, undefined, undefined, () =>
            Boolean(state.studentDeadlineShutdown),
          ),
      ],
    ];
    const tick = (async () => {
      try {
        for (const [label, task] of tasks) {
          if (state.studentDeadlineShutdown) break;
          try {
            await task();
          } catch (error) {
            console.error(
              `[student-deadlines] ${label} failed`,
              safeErrorMeta(error),
            );
          }
        }
      } finally {
        running = false;
        state.studentDeadlineActiveTick = undefined;
      }
    })();
    state.studentDeadlineActiveTick = tick;
    await tick;
  };
  state.studentDeadlineWorker = setInterval(() => void run(), 60_000);
  state.studentDeadlineWorker.unref();
  void run();
}

export function stopStudentDeadlineWorker(): Promise<void> {
  state.studentDeadlineShutdown = true;
  if (state.studentDeadlineWorker) {
    clearInterval(state.studentDeadlineWorker);
    state.studentDeadlineWorker = undefined;
  }
  return state.studentDeadlineActiveTick ?? Promise.resolve();
}
