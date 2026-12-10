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
  studentDeadlineNextFastProbeAt?: number;
};

const RECONCILE_CONTINUATIONS_INTERVAL_MS = 15 * 60_000;
const PRUNE_CONFIRMATIONS_INTERVAL_MS = 15 * 60_000;
const IDLE_PROBE_BACKOFF_MS = 3 * 60_000;

/** Clear adaptive idle backoff on this instance after local student workflow writes. */
export function wakeStudentDeadlineWorker() {
  state.studentDeadlineNextFastProbeAt = 0;
}

/** One lightweight worker per process; database locks make multiple instances safe. */
export function startStudentDeadlineWorker() {
  if (state.studentDeadlineWorker) return;
  state.studentDeadlineShutdown = false;
  state.studentDeadlineNextFastProbeAt = 0;
  let running = false;
  let nextReconcileAt = 0;
  let nextPruneAt = 0;
  const run = async () => {
    if (running || state.studentDeadlineShutdown) return;
    running = true;
    const now = Date.now();
    const tick = (async () => {
      try {
        let runOpening = true;
        let runExpire = true;
        let runNotices = true;
        const canCombinedProbe =
          typeof (db as { $queryRaw?: unknown }).$queryRaw === "function";
        if (canCombinedProbe) {
          if (now < (state.studentDeadlineNextFastProbeAt ?? 0)) {
            runOpening = false;
            runExpire = false;
            runNotices = false;
          } else {
            try {
              const [probe] = await db.$queryRaw<
                { openingDue: boolean; expiryDue: boolean; noticesDue: boolean }[]
              >`
                SELECT
                  EXISTS (
                    SELECT 1 FROM "Term"
                    WHERE active = true
                      AND "signupFirstOpenedAt" IS NULL
                      AND "signupOpeningStateSince" IS NOT NULL
                      AND "signupEnabled" = true
                      AND GREATEST("signupOpeningStateSince", COALESCE("signupOpensAt", "signupOpeningStateSince")) <= NOW()
                      AND ("signupClosesAt" IS NULL OR GREATEST("signupOpeningStateSince", COALESCE("signupOpensAt", "signupOpeningStateSince")) < "signupClosesAt")
                  ) AS "openingDue",
                  EXISTS (
                    SELECT 1 FROM "StudentSurvey"
                    WHERE state = 'OPEN'
                      AND "confirmedAt" IS NULL
                      AND "verificationDueAt" <= NOW()
                  ) AS "expiryDue",
                  EXISTS (
                    SELECT 1 FROM "StudentSignupNotice"
                    WHERE kind <> 'INVALID_FLAGGED'
                      AND state IN ('PENDING', 'FAILED')
                      AND attempts < 6
                      AND ("lastAttemptAt" IS NULL OR "lastAttemptAt" <= NOW() - INTERVAL '5 minutes')
                  ) AS "noticesDue"`;
              if (probe) {
                runOpening = probe.openingDue;
                runExpire = probe.expiryDue;
                runNotices = probe.noticesDue;
                state.studentDeadlineNextFastProbeAt =
                  !probe.openingDue && !probe.expiryDue && !probe.noticesDue
                    ? Date.now() + IDLE_PROBE_BACKOFF_MS
                    : 0;
              }
            } catch {
              // Fall back to individual tasks if probe fails.
              state.studentDeadlineNextFastProbeAt = 0;
            }
          }
        }
        const tasks: readonly (readonly [string, () => Promise<unknown>])[] = [
          ...(runOpening
            ? ([
                [
                  "continuation-opening",
                  () => settleActiveContinuationOpening(db),
                ],
              ] as const)
            : []),
          ...(runExpire
            ? ([["expire-requests", () => expireStudentRequests(db)]] as const)
            : []),
          ...(now >= nextReconcileAt
            ? ([
                [
                  "reconcile-continuations",
                  async () => {
                    const res = await reconcileStudentContinuations(db);
                    nextReconcileAt =
                      Date.now() + RECONCILE_CONTINUATIONS_INTERVAL_MS;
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
          ...(runNotices
            ? ([
                [
                  "deliver-signup-notices",
                  () =>
                    deliverSignupNotices(db, undefined, undefined, () =>
                      Boolean(state.studentDeadlineShutdown),
                    ),
                ],
              ] as const)
            : []),
        ];
        for (const [label, task] of tasks) {
          if (state.studentDeadlineShutdown) break;
          try {
            await task();
          } catch (error) {
            state.studentDeadlineNextFastProbeAt = 0;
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
