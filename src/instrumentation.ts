const WORKER_DRAIN_GRACE_MS = 10_000;
const DB_DISCONNECT_GRACE_MS = 5_000;

type WorkerHooks = {
  wakeStudentDeadline?: (opts?: { immediate?: boolean }) => unknown;
  wakeScheduledRefresh?: (opts?: { immediate?: boolean }) => unknown;
  wakeNotification?: (opts?: { immediate?: boolean }) => unknown;
  wakeSessionPlanning?: (opts?: {
    immediate?: boolean;
    prep?: boolean;
  }) => unknown;
  wakeSchoolHours?: (opts?: { immediate?: boolean }) => unknown;
  stopWorkers?: Array<() => unknown>;
};

type ShutdownState = typeof globalThis & {
  shbsShutdownRegistered?: boolean;
  shbsUnhandledRejectionRegistered?: boolean;
  shbsShuttingDown?: boolean;
  shbsShutdownPromise?: Promise<void>;
  shbsResourcesClosed?: boolean;
  shbsWorkersStarted?: boolean;
  shbsWorkerHooks?: WorkerHooks;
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
      const { stopEventLoopMonitor } =
        await import("./server/observability/metrics");
      stopEventLoopMonitor();
    } catch {
      /* Ignore event loop monitor teardown errors during shutdown. */
    }
    try {
      const { closeTransports } = await import("./server/email/sender");
      closeTransports();
    } catch {
      /* Ignore transport close errors during shutdown. */
    }
    try {
      const { stopPgListener } = await import("./server/realtime/notify-bus");
      await stopPgListener();
    } catch {
      /* Ignore PG listener teardown errors during shutdown. */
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
        const shutdownMod = await import("./server/shutdown");
        const {
          getInFlightRequestCount,
          markShuttingDown,
          waitForInFlightRequests,
          abortAllSseStreams,
        } = shutdownMod;
        markShuttingDown();
        abortAllSseStreams?.();

        const drainDeadline = Date.now() + WORKER_DRAIN_GRACE_MS;

        // Drain only workers that were actually started by registration so
        // shutdown never disagrees with registration if env vars changed.
        const shouldDrainWorkers =
          shutdownState.shbsWorkersStarted ??
          !(
            process.env.NODE_ENV === "development" &&
            process.env.SHBS_DISABLE_DEV_WORKERS === "1"
          );

        const workersDrain = !shouldDrainWorkers
          ? Promise.resolve()
          : (async () => {
              let stopFns = shutdownState.shbsWorkerHooks?.stopWorkers;
              if (!stopFns) {
                const [
                  { stopStudentDeadlineWorker },
                  { stopScheduledRefreshWorker },
                  { stopNotificationWorker },
                  { stopSessionPlanningWorker },
                  { stopSchoolHoursWorker },
                ] = await Promise.all([
                  import("./server/student-deadline-worker"),
                  import("./server/program/scheduled-refresh-worker"),
                  import("./server/email/notification-delivery"),
                  import("./server/session-planning-delivery"),
                  import("./server/school-hours-worker"),
                ]);
                stopFns = [
                  stopStudentDeadlineWorker,
                  stopScheduledRefreshWorker,
                  stopNotificationWorker,
                  stopSessionPlanningWorker,
                  stopSchoolHoursWorker,
                ];
              }
              let graceTimer: ReturnType<typeof setTimeout> | undefined;
              try {
                const outcome = await Promise.race([
                  Promise.allSettled(
                    stopFns.map((stop) => Promise.resolve().then(() => stop())),
                  ).then(() => "drained" as const),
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
    const shutdownState = globalThis as ShutdownState;
    const isShutdownStarted = () =>
      Boolean(shutdownState.shbsShuttingDown) ||
      shutdownState.shbsShutdownPromise !== undefined;
    if (isShutdownStarted()) return;

    // Register the root tRPC router dispatch before any non-tRPC route (such as
    // Auth.js sign-in role bumps) or background worker validates approval payloads.
    await import("./server/api/root");
    if (isShutdownStarted()) return;

    // Workers stay enabled by default in development so live queues and schedules
    // match production. Developers doing pure UI iteration can explicitly opt out
    // with `SHBS_DISABLE_DEV_WORKERS=1` while keeping PG LISTEN, SSE, and caches alive.
    const disableDevWorkers =
      process.env.NODE_ENV === "development" &&
      process.env.SHBS_DISABLE_DEV_WORKERS === "1";

    if (!disableDevWorkers) {
      // Resolve all worker modules concurrently before starting any worker so
      // shutdown can never observe partially imported state, and check for an
      // intervening shutdown before starting each worker.
      const [
        studentDeadlineMod,
        scheduledRefreshMod,
        notificationMod,
        sessionPlanningMod,
        schoolHoursMod,
      ] = await Promise.all([
        import("./server/student-deadline-worker"),
        import("./server/program/scheduled-refresh-worker"),
        import("./server/email/notification-delivery"),
        import("./server/session-planning-delivery"),
        import("./server/school-hours-worker"),
      ]);

      if (isShutdownStarted()) {
        return;
      }

      const previousWorkersStarted = shutdownState.shbsWorkersStarted;
      const previousHooks: WorkerHooks | undefined =
        shutdownState.shbsWorkerHooks
          ? {
              ...shutdownState.shbsWorkerHooks,
              ...(shutdownState.shbsWorkerHooks.stopWorkers
                ? {
                    stopWorkers: [...shutdownState.shbsWorkerHooks.stopWorkers],
                  }
                : {}),
            }
          : undefined;
      const stopSet = new Set(shutdownState.shbsWorkerHooks?.stopWorkers ?? []);
      const startedThisCall: Array<() => unknown> = [];
      const registerStop = (stopFn: () => unknown) => {
        stopSet.add(stopFn);
        shutdownState.shbsWorkersStarted = true;
        shutdownState.shbsWorkerHooks = {
          ...shutdownState.shbsWorkerHooks,
          stopWorkers: [...stopSet],
        };
      };

      const startSequence: Array<{
        start: () => unknown;
        stop: () => unknown;
        wireWake: (hooks: WorkerHooks) => void;
      }> = [
        {
          start: () => studentDeadlineMod.startStudentDeadlineWorker(),
          stop: studentDeadlineMod.stopStudentDeadlineWorker,
          wireWake: (hooks) => {
            hooks.wakeStudentDeadline =
              "wakeStudentDeadlineWorker" in studentDeadlineMod
                ? studentDeadlineMod.wakeStudentDeadlineWorker
                : undefined;
          },
        },
        {
          start: () => scheduledRefreshMod.startScheduledRefreshWorker(),
          stop: scheduledRefreshMod.stopScheduledRefreshWorker,
          wireWake: (hooks) => {
            hooks.wakeScheduledRefresh =
              "wakeScheduledRefreshWorker" in scheduledRefreshMod
                ? scheduledRefreshMod.wakeScheduledRefreshWorker
                : undefined;
          },
        },
        {
          start: () => notificationMod.startNotificationWorker(),
          stop: notificationMod.stopNotificationWorker,
          wireWake: (hooks) => {
            hooks.wakeNotification =
              "wakeNotificationWorker" in notificationMod
                ? notificationMod.wakeNotificationWorker
                : undefined;
          },
        },
        {
          start: () => sessionPlanningMod.startSessionPlanningWorker(),
          stop: sessionPlanningMod.stopSessionPlanningWorker,
          wireWake: (hooks) => {
            hooks.wakeSessionPlanning =
              "wakeSessionPlanningWorker" in sessionPlanningMod
                ? sessionPlanningMod.wakeSessionPlanningWorker
                : undefined;
          },
        },
        {
          start: () => schoolHoursMod.startSchoolHoursWorker(),
          stop: schoolHoursMod.stopSchoolHoursWorker,
          wireWake: (hooks) => {
            hooks.wakeSchoolHours =
              "wakeSchoolHoursWorker" in schoolHoursMod
                ? schoolHoursMod.wakeSchoolHoursWorker
                : undefined;
          },
        },
      ];

      try {
        for (const entry of startSequence) {
          if (isShutdownStarted()) {
            break;
          }
          // Register stop hook BEFORE starting so an exception or concurrent
          // shutdown drains every worker that has begun starting.
          registerStop(entry.stop);
          startedThisCall.push(entry.stop);
          entry.start();
          const hooks: WorkerHooks = {
            ...shutdownState.shbsWorkerHooks,
            stopWorkers: [...stopSet],
          };
          entry.wireWake(hooks);
          shutdownState.shbsWorkerHooks = hooks;
        }
      } catch (error) {
        // Automatically drain every worker started during this failed
        // registration so no orphaned background timers remain running even
        // before signal handlers are installed.
        await Promise.allSettled(startedThisCall.map((stop) => stop()));
        shutdownState.shbsWorkersStarted = previousWorkersStarted ?? false;
        shutdownState.shbsWorkerHooks = previousHooks;
        throw error;
      }

      if (isShutdownStarted()) {
        return;
      }
    } else {
      shutdownState.shbsWorkersStarted ??= false;
    }

    try {
      const { startEventLoopMonitor } =
        await import("./server/observability/metrics");
      if (isShutdownStarted()) {
        return;
      }
      startEventLoopMonitor();
    } catch {
      /* Ignore optional event loop monitor initialization errors. */
    }

    if (isShutdownStarted()) {
      return;
    }

    // Wire cross-instance PostgreSQL LISTEN/NOTIFY fan-out so workers sleep until
    // exact deadlines and multi-replica caches invalidate in <100ms on commit.
    try {
      const [
        { startPgListener, subscribeNotifyChannel, subscribePgReconnect },
        { invalidateMessageOverridesCache },
        { invalidateLanguagesCache },
        { invalidateProgramTimeZoneCache },
        { invalidateFeaturesCache },
        { invalidateHomeCache },
      ] = await Promise.all([
        import("./server/realtime/notify-bus"),
        import("./server/i18n/message-overrides-cache"),
        import("./server/i18n/languages"),
        import("./server/program/time-zone"),
        import("./server/program/features"),
        import("./server/home/cache"),
      ]);
      if (isShutdownStarted()) {
        return;
      }
      const busState = globalThis as ShutdownState & {
        shbsRealtimeWired?: boolean;
      };
      if (!busState.shbsRealtimeWired) {
        busState.shbsRealtimeWired = true;
        subscribeNotifyChannel("shbs_workers", (target) => {
          const hooks = busState.shbsWorkerHooks;
          if (target === "session_planning" || target === "*") {
            hooks?.wakeSessionPlanning?.({ immediate: true });
          } else if (target === "session_planning_delivery") {
            hooks?.wakeSessionPlanning?.({ immediate: true, prep: false });
          }
          if (target === "notifications" || target === "*") {
            hooks?.wakeNotification?.({ immediate: true });
          }
          if (target === "student_deadlines" || target === "*") {
            hooks?.wakeStudentDeadline?.({ immediate: true });
          }
          if (target === "scheduled_refresh" || target === "*") {
            hooks?.wakeScheduledRefresh?.({ immediate: true });
          }
          if (target === "school_hours" || target === "*") {
            hooks?.wakeSchoolHours?.({ immediate: true });
          }
        });
        subscribeNotifyChannel("shbs_i18n", (tag) => {
          if (tag === "override" || tag === "*") {
            invalidateMessageOverridesCache();
          }
          if (tag === "language" || tag === "*") {
            invalidateLanguagesCache();
          }
          if (tag === "timezone" || tag === "*") {
            invalidateProgramTimeZoneCache();
          }
          if (tag === "features" || tag === "*") {
            invalidateFeaturesCache();
          }
          if (tag === "home" || tag === "*") {
            invalidateHomeCache();
          }
        });
        subscribePgReconnect(() => {
          invalidateMessageOverridesCache();
          invalidateLanguagesCache();
          invalidateProgramTimeZoneCache();
          invalidateFeaturesCache();
          invalidateHomeCache();
          const hooks = busState.shbsWorkerHooks;
          hooks?.wakeSessionPlanning?.({ immediate: true });
          hooks?.wakeNotification?.({ immediate: true });
          hooks?.wakeStudentDeadline?.({ immediate: true });
          hooks?.wakeScheduledRefresh?.({ immediate: true });
          hooks?.wakeSchoolHours?.({ immediate: true });
        });
      }
      if (isShutdownStarted()) {
        return;
      }
      startPgListener();
    } catch (error) {
      // Never prevent server startup if optional realtime bus fails to initialize.
      try {
        const { extractSafeErrorMeta, logWarn } =
          await import("./server/observability/logger");
        logWarn("realtime", "init_failed", extractSafeErrorMeta(error));
      } catch {
        /* Ignore logging errors during startup. */
      }
    }

    if (isShutdownStarted()) {
      return;
    }

    if (!shutdownState.shbsUnhandledRejectionRegistered) {
      try {
        const { extractSafeErrorMeta, logError } =
          await import("./server/observability/logger");
        if (isShutdownStarted()) {
          return;
        }
        if (!shutdownState.shbsUnhandledRejectionRegistered) {
          shutdownState.shbsUnhandledRejectionRegistered = true;
          process.on("unhandledRejection", (reason) => {
            logError(
              "process",
              "unhandled_rejection",
              extractSafeErrorMeta(reason),
            );
            // Preserve Node 22's fail-fast crash behavior: attaching an
            // unhandledRejection listener suppresses Node's default termination,
            // so exit non-zero after logging sanitized error metadata.
            process.exit(1);
          });
        }
      } catch {
        /* Ignore optional unhandledRejection logger setup failure. */
      }
    }
    if (!shutdownState.shbsShutdownRegistered && !isShutdownStarted()) {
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
