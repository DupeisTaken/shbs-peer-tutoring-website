const WORKER_DRAIN_GRACE_MS = 10_000;
const DB_DISCONNECT_GRACE_MS = 5_000;

type ShutdownState = typeof globalThis & {
  shbsShutdownRegistered?: boolean;
  shbsShuttingDown?: boolean;
  shbsShutdownPromise?: Promise<void>;
  shbsResourcesClosed?: boolean;
};

function signalExitCode(signal?: NodeJS.Signals): number {
  switch (signal) {
    case "SIGINT":
      return 130;
    case "SIGTERM":
      return 143;
    default:
      return 0;
  }
}

async function closeSharedResources(
  shutdownState: ShutdownState,
  signalLabel: string,
) {
  // Keep Node-only imports inside the positive runtime branch so Edge bundling drops them.
  if (process.env.NEXT_RUNTIME === "nodejs") {
    if (shutdownState.shbsResourcesClosed) return;
    shutdownState.shbsResourcesClosed = true;
    try {
      const { closeTransports } = await import("./server/email/sender");
      closeTransports();
    } catch {
      /* Ignore transport close errors during shutdown. */
    }
    let disconnectTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      const { db } = await import("./server/db");
      const outcome = await Promise.race([
        db.$disconnect().then(
          () => "disconnected" as const,
          () => "error" as const,
        ),
        new Promise<"timeout">((resolve) => {
          disconnectTimer = setTimeout(
            () => resolve("timeout"),
            DB_DISCONNECT_GRACE_MS,
          );
          disconnectTimer.unref?.();
        }),
      ]);
      if (outcome === "timeout") {
        console.warn("[shutdown] db disconnect timed out", {
          component: "shutdown",
          signal: signalLabel,
          timeoutMs: DB_DISCONNECT_GRACE_MS,
        });
      }
    } catch {
      /* Ignore DB import or disconnect errors during shutdown. */
    } finally {
      clearTimeout(disconnectTimer);
    }
  }
}

/**
 * Drain all background workers and in-flight HTTP requests (bounded by a 10 s
 * grace timeout inside Compose's 20 s stop_grace_period) and close shared
 * SMTP/PostgreSQL pools (bounded by a 5 s DB disconnect timeout) before exit.
 *
 * Idempotent: concurrent or duplicate signals share the same in-flight teardown
 * promise and never close resources or call `process.exit` twice.
 */
export async function gracefulShutdown(signal?: NodeJS.Signals): Promise<void> {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    const shutdownState = globalThis as ShutdownState;
    if (shutdownState.shbsShutdownPromise) {
      return shutdownState.shbsShutdownPromise;
    }
    // Mark shutdown synchronously before any async import so readiness probes
    // immediately return 503 with zero race window.
    shutdownState.shbsShuttingDown = true;

    const signalLabel = signal ?? "manual";
    const startedAt = Date.now();
    console.info("[shutdown] starting graceful shutdown", {
      component: "shutdown",
      signal: signalLabel,
    });

    const task = (async () => {
      let workerTimedOut = false;
      let httpTimedOut = false;
      let remainingRequests = 0;

      try {
        const [
          { getInFlightRequestCount, markShuttingDown, waitForInFlightRequests },
          { stopStudentDeadlineWorker },
          { stopScheduledRefreshWorker },
          { stopNotificationWorker },
          { stopSessionPlanningWorker },
          { stopSchoolHoursWorker },
        ] = await Promise.all([
          import("./server/shutdown"),
          import("./server/student-deadline-worker"),
          import("./server/program/scheduled-refresh-worker"),
          import("./server/email/notification-delivery"),
          import("./server/session-planning-delivery"),
          import("./server/school-hours-worker"),
        ]);
        markShuttingDown();

        const drainDeadline = Date.now() + WORKER_DRAIN_GRACE_MS;

        const workersDrain = (async () => {
          let graceTimer: ReturnType<typeof setTimeout> | undefined;
          try {
            const outcome = await Promise.race([
              Promise.allSettled([
                Promise.resolve().then(() => stopStudentDeadlineWorker()),
                Promise.resolve().then(() => stopScheduledRefreshWorker()),
                Promise.resolve().then(() => stopNotificationWorker()),
                Promise.resolve().then(() => stopSessionPlanningWorker()),
                Promise.resolve().then(() => stopSchoolHoursWorker()),
              ]).then(() => "drained" as const),
              new Promise<"timeout">((resolve) => {
                graceTimer = setTimeout(
                  () => resolve("timeout"),
                  WORKER_DRAIN_GRACE_MS,
                );
                graceTimer.unref?.();
              }),
            ]);
            if (outcome === "timeout") {
              workerTimedOut = true;
              console.warn("[shutdown] worker drain timed out", {
                component: "shutdown",
                signal: signalLabel,
                timeoutMs: WORKER_DRAIN_GRACE_MS,
              });
            }
          } finally {
            clearTimeout(graceTimer);
          }
        })();

        const httpDrain = (async () => {
          const result = await waitForInFlightRequests(WORKER_DRAIN_GRACE_MS);
          if (!result.drained) {
            httpTimedOut = true;
            remainingRequests = result.remaining;
            console.warn("[shutdown] http drain timed out", {
              component: "shutdown",
              signal: signalLabel,
              timeoutMs: WORKER_DRAIN_GRACE_MS,
              remainingRequests: result.remaining,
            });
          }
        })();

        await Promise.all([workersDrain, httpDrain]);

        // Re-check in-flight requests after workers finish so any HTTP request or
        // Server Action that started while `workersDrain` was still running is
        // drained cleanly within the remaining shared grace budget.
        while (!httpTimedOut && getInFlightRequestCount() > 0) {
          const remainingGraceMs = drainDeadline - Date.now();
          if (remainingGraceMs <= 0) {
            httpTimedOut = true;
            remainingRequests = getInFlightRequestCount();
            console.warn("[shutdown] http drain timed out", {
              component: "shutdown",
              signal: signalLabel,
              timeoutMs: WORKER_DRAIN_GRACE_MS,
              remainingRequests,
            });
            break;
          }
          const result = await waitForInFlightRequests(remainingGraceMs);
          if (!result.drained) {
            httpTimedOut = true;
            remainingRequests = result.remaining;
            console.warn("[shutdown] http drain timed out", {
              component: "shutdown",
              signal: signalLabel,
              timeoutMs: WORKER_DRAIN_GRACE_MS,
              remainingRequests: result.remaining,
            });
            break;
          }
        }
      } finally {
        try {
          await closeSharedResources(shutdownState, signalLabel);
        } finally {
          const exitCode =
            process.env.NEXT_MANUAL_SIG_HANDLE && signal
              ? signalExitCode(signal)
              : undefined;
          console.info("[shutdown] graceful shutdown complete", {
            component: "shutdown",
            signal: signalLabel,
            durationMs: Date.now() - startedAt,
            workerTimedOut,
            httpTimedOut,
            remainingRequests,
            ...(exitCode !== undefined ? { exitCode } : {}),
          });
          // When NEXT_MANUAL_SIG_HANDLE is set (production Docker/Compose), Next.js skips
          // its own SIGTERM/SIGINT handlers so workers and pools drain first; we own the
          // final signal exit code (143/130) so the listening HTTP server does not hang.
          if (exitCode !== undefined) {
            process.exit(exitCode);
          }
        }
      }
    })();

    shutdownState.shbsShutdownPromise = task;
    return task;
  }
}

/** Durable deadlines are checked once a minute and on access. Timers never own the deadline. */
export async function register() {
  // Keep the Node-only import inside the positive runtime branch so both webpack
  // and Turbopack can exclude PostgreSQL/fs from the Edge instrumentation bundle.
  if (process.env.NEXT_RUNTIME === "nodejs") {
    if (process.env.NODE_ENV === "test") return;
    const { startStudentDeadlineWorker } =
      await import("./server/student-deadline-worker");
    startStudentDeadlineWorker();
    const { startScheduledRefreshWorker } =
      await import("./server/program/scheduled-refresh-worker");
    startScheduledRefreshWorker();
    const { startNotificationWorker } =
      await import("./server/email/notification-delivery");
    startNotificationWorker();
    const { startSessionPlanningWorker } =
      await import("./server/session-planning-delivery");
    startSessionPlanningWorker();
    const { startSchoolHoursWorker } =
      await import("./server/school-hours-worker");
    startSchoolHoursWorker();

    const shutdownState = globalThis as ShutdownState;
    if (!shutdownState.shbsShutdownRegistered) {
      shutdownState.shbsShutdownRegistered = true;
      // Use `process.on` rather than `process.once` so a duplicate signal arriving
      // mid-drain is absorbed by `gracefulShutdown` instead of triggering Node's
      // default immediate termination.
      process.on("SIGTERM", () => {
        void gracefulShutdown("SIGTERM");
      });
      process.on("SIGINT", () => {
        void gracefulShutdown("SIGINT");
      });
    }
  }
}
