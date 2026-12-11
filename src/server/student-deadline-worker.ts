import { db } from "./db";
import { expireStudentRequests } from "./student-request-state";
import { deliverSignupNotices } from "./student-signup-appeals";
import { settleActiveContinuationOpening } from "./program/continuation-opening";
import { reconcileStudentContinuations } from "./student-continuation-assignment";
import { safeErrorMeta } from "./transactions";
import { isPgListenerConnected } from "./realtime/notify-bus";
import {
  recordWorkerNextWake,
  recordWorkerProbeFallback,
  recordWorkerStart,
  recordWorkerStop,
  recordWorkerTick,
} from "./observability/worker-monitor";
import {
  STORAGE_RETENTION_INITIAL_DELAY_MS,
  STORAGE_RETENTION_INTERVAL_MS,
  runStorageRetentionSweep,
} from "./storage-retention";

const state = globalThis as typeof globalThis & {
  studentDeadlineWorker?: ReturnType<typeof setInterval>;
  studentDeadlineShutdown?: boolean;
  studentDeadlineActiveTick?: Promise<void>;
  studentDeadlineNextFastProbeAt?: number;
  studentDeadlineNextReconcileAt?: number;
  studentDeadlineNextPruneAt?: number;
  studentDeadlineNextRetentionAt?: number;
  studentDeadlineRunNow?: () => void;
};

const RECONCILE_CONTINUATIONS_INTERVAL_MS = 15 * 60_000;
const PRUNE_CONFIRMATIONS_INTERVAL_MS = 15 * 60_000;
const IDLE_PROBE_BACKOFF_MS = 3 * 60_000;
const NOTIFY_SAFETY_CAP_MS = 60 * 60_000;

/** Clear adaptive idle backoff on this instance after local or PG-notified student workflow writes. */
export function wakeStudentDeadlineWorker(options?: { immediate?: boolean }) {
  state.studentDeadlineNextFastProbeAt = 0;
  state.studentDeadlineNextReconcileAt = 0;
  state.studentDeadlineNextPruneAt = 0;
  recordWorkerNextWake("student-deadlines", Date.now());
  if (options?.immediate && state.studentDeadlineWorker && !state.studentDeadlineShutdown) {
    state.studentDeadlineRunNow?.();
  }
}

/** One lightweight worker per process; database locks make multiple instances safe. */
export function startStudentDeadlineWorker() {
  if (state.studentDeadlineWorker) return;
  state.studentDeadlineShutdown = false;
  state.studentDeadlineNextFastProbeAt = 0;
  state.studentDeadlineNextReconcileAt = 0;
  state.studentDeadlineNextPruneAt = 0;
  state.studentDeadlineNextRetentionAt =
    Date.now() + STORAGE_RETENTION_INITIAL_DELAY_MS;
  recordWorkerStart("student-deadlines", 60_000);
  let running = false;
  const run = async () => {
    if (running || state.studentDeadlineShutdown) return;
    running = true;
    const now = Date.now();
    const tick = (async () => {
      try {
        await recordWorkerTick("student-deadlines", async ({ markFailed }) => {
          let runOpening = true;
          let runExpire = true;
          let runNotices = true;
          let runReconcile = now >= (state.studentDeadlineNextReconcileAt ?? 0);
          let runPrune = now >= (state.studentDeadlineNextPruneAt ?? 0);
          const canRunRetention =
            typeof (db as { $transaction?: unknown }).$transaction === "function";
          const runRetention =
            canRunRetention && now >= (state.studentDeadlineNextRetentionAt ?? 0);
          const canCombinedProbe =
            typeof (db as { $queryRaw?: unknown }).$queryRaw === "function";
          const notifyActive = canCombinedProbe && isPgListenerConnected();
          if (canCombinedProbe) {
            if (now < (state.studentDeadlineNextFastProbeAt ?? 0)) {
              runOpening = false;
              runExpire = false;
              runNotices = false;
              if (notifyActive) {
                runReconcile = false;
                runPrune = false;
              }
            } else {
              try {
                const [probe] = await db.$queryRaw<
                  {
                    openingDue: boolean;
                    expiryDue: boolean;
                    noticesDue: boolean;
                    pruneDue: boolean;
                    hasAssignedContinuations: boolean;
                    nextWakeAt: Date | null;
                  }[]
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
                    ) AS "noticesDue",
                    EXISTS (
                      SELECT 1 FROM "StudentActionConfirmation"
                      WHERE "expiresAt" < NOW()
                    ) AS "pruneDue",
                    EXISTS (
                      SELECT 1 FROM "StudentContinuationAssignment" a
                      JOIN "Term" t ON t.id = a."targetTermId"
                      WHERE t.active = true
                        AND a.status = 'ASSIGNED'
                        AND a."tutorId" IS NOT NULL
                    ) AS "hasAssignedContinuations",
                    LEAST(
                      (
                        SELECT MIN(GREATEST("signupOpeningStateSince", COALESCE("signupOpensAt", "signupOpeningStateSince")))
                        FROM "Term"
                        WHERE active = true
                          AND "signupFirstOpenedAt" IS NULL
                          AND "signupOpeningStateSince" IS NOT NULL
                          AND "signupEnabled" = true
                          AND GREATEST("signupOpeningStateSince", COALESCE("signupOpensAt", "signupOpeningStateSince")) > NOW()
                          AND ("signupClosesAt" IS NULL OR GREATEST("signupOpeningStateSince", COALESCE("signupOpensAt", "signupOpeningStateSince")) < "signupClosesAt")
                      ),
                      (
                        SELECT MIN("verificationDueAt")
                        FROM "StudentSurvey"
                        WHERE state = 'OPEN'
                          AND "confirmedAt" IS NULL
                          AND "verificationDueAt" > NOW()
                      ),
                      (
                        SELECT MIN("lastAttemptAt" + INTERVAL '5 minutes')
                        FROM "StudentSignupNotice"
                        WHERE kind <> 'INVALID_FLAGGED'
                          AND state IN ('PENDING', 'FAILED')
                          AND attempts < 6
                          AND "lastAttemptAt" IS NOT NULL
                          AND "lastAttemptAt" > NOW() - INTERVAL '5 minutes'
                      ),
                      (
                        SELECT MIN("expiresAt")
                        FROM "StudentActionConfirmation"
                        WHERE "expiresAt" > NOW()
                      )
                    ) AS "nextWakeAt"`;
                if (probe) {
                  runOpening = probe.openingDue;
                  runExpire = probe.expiryDue;
                  runNotices = probe.noticesDue;
                  runPrune = probe.pruneDue;
                  if (!probe.hasAssignedContinuations) {
                    runReconcile = false;
                  }
                  const allIdle =
                    !probe.openingDue &&
                    !probe.expiryDue &&
                    !probe.noticesDue &&
                    !probe.pruneDue &&
                    !runReconcile;
                  if (allIdle) {
                    const cap = notifyActive
                      ? NOTIFY_SAFETY_CAP_MS
                      : IDLE_PROBE_BACKOFF_MS;
                    const untilDue = probe.nextWakeAt
                      ? Math.max(60_000, probe.nextWakeAt.getTime() - Date.now())
                      : cap;
                    state.studentDeadlineNextFastProbeAt =
                      Date.now() + Math.min(cap, untilDue);
                    recordWorkerNextWake(
                      "student-deadlines",
                      state.studentDeadlineNextFastProbeAt,
                    );
                  } else {
                    state.studentDeadlineNextFastProbeAt = 0;
                    recordWorkerNextWake("student-deadlines", null);
                  }
                }
              } catch (error) {
                // Fall back to individual tasks if probe fails.
                state.studentDeadlineNextFastProbeAt = 0;
                recordWorkerNextWake("student-deadlines", null);
                recordWorkerProbeFallback("student-deadlines", error);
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
            ...(runReconcile
              ? ([
                  [
                    "reconcile-continuations",
                    async () => {
                      const res = await reconcileStudentContinuations(db);
                      state.studentDeadlineNextReconcileAt =
                        Date.now() +
                        (notifyActive
                          ? NOTIFY_SAFETY_CAP_MS
                          : RECONCILE_CONTINUATIONS_INTERVAL_MS);
                      return res;
                    },
                  ],
                ] as const)
              : []),
            ...(runPrune
              ? ([
                  [
                    "prune-confirmations",
                    async () => {
                      const res = await db.studentActionConfirmation.deleteMany({
                        where: { expiresAt: { lt: new Date() } },
                      });
                      state.studentDeadlineNextPruneAt =
                        Date.now() +
                        (notifyActive
                          ? NOTIFY_SAFETY_CAP_MS
                          : PRUNE_CONFIRMATIONS_INTERVAL_MS);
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
            ...(runRetention
              ? ([
                  [
                    "storage-retention",
                    async () => {
                      const summary = await runStorageRetentionSweep(db, {
                        shouldStop: () => Boolean(state.studentDeadlineShutdown),
                      });
                      state.studentDeadlineNextRetentionAt =
                        Date.now() + STORAGE_RETENTION_INTERVAL_MS;
                      return summary;
                    },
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
              recordWorkerNextWake("student-deadlines", null);
              markFailed(error);
              console.error(
                `[student-deadlines] ${label} failed`,
                safeErrorMeta(error),
              );
            }
          }
        });
      } finally {
        running = false;
        state.studentDeadlineActiveTick = undefined;
      }
    })();
    state.studentDeadlineActiveTick = tick;
    await tick;
  };
  state.studentDeadlineRunNow = () => void run();
  state.studentDeadlineWorker = setInterval(() => void run(), 60_000);
  state.studentDeadlineWorker.unref();
  void run();
}

export function stopStudentDeadlineWorker(): Promise<void> {
  state.studentDeadlineShutdown = true;
  state.studentDeadlineRunNow = undefined;
  recordWorkerStop("student-deadlines");
  if (state.studentDeadlineWorker) {
    clearInterval(state.studentDeadlineWorker);
    state.studentDeadlineWorker = undefined;
  }
  return state.studentDeadlineActiveTick ?? Promise.resolve();
}
