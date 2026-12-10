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

const RECONCILE_CONTINUATIONS_INTERVAL_MS = 15 * 60_000;
const PRUNE_CONFIRMATIONS_INTERVAL_MS = 15 * 60_000;

/** One lightweight worker per process; database locks make multiple instances safe. */
export function startStudentDeadlineWorker() {
  if (state.studentDeadlineWorker) return;
  state.studentDeadlineShutdown = false;
  let running = false;
  let nextReconcileAt = 0;
  let nextPruneAt = 0;
  const run = async () => {
    if (running || state.studentDeadlineShutdown) return;
    running = true;
    const now = Date.now();
    const tasks: readonly (readonly [string, () => Promise<unknown>])[] = [
      ["continuation-opening", () => settleActiveContinuationOpening(db)],
      ["expire-requests", () => expireStudentRequests(db)],
      ...(now >= nextReconcileAt
        ? ([
            [
              "reconcile-continuations",
              async () => {
                const res = await reconcileStudentContinuations(db);
                nextReconcileAt = Date.now() + RECONCILE_CONTINUATIONS_INTERVAL_MS;
                return res;
              },
            ],
          ] as const)
        : []),
      ...(now >= nextPruneAt
        ? ([
            [
              "prune-confirmations",
              async () => {
                const res = await db.studentActionConfirmation.deleteMany({
                  where: { expiresAt: { lt: new Date() } },
                });
                nextPruneAt = Date.now() + PRUNE_CONFIRMATIONS_INTERVAL_MS;
                return res;
              },
            ],
          ] as const)
        : []),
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
