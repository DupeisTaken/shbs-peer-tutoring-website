const WORKER_DRAIN_GRACE_MS = 10_000;
const DB_DISCONNECT_GRACE_MS = 5_000;
const MAX_SHUTDOWN_PRE_DRAIN_MS = 5_000;
const PG_LISTENER_READY_WAIT_MS = 1_000;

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
  shbsAdmissionClosed?: boolean;
  shbsShutdownPromise?: Promise<void>;
  shbsResourcesClosed?: boolean;
  shbsWorkersStarted?: boolean;
  shbsWorkerHooks?: WorkerHooks;
  shbsRealtimeWired?: boolean;
};

function resolveShutdownPreDrainMs(
  raw = process.env.SHUTDOWN_PRE_DRAIN_MS,
): number {
  if (!raw) return 0;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return 0;
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) return 0;
  return Math.min(MAX_SHUTDOWN_PRE_DRAIN_MS, parsed);
}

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
    const [metricsMod, senderMod] = await Promise.all([
      import("./server/observability/metrics").catch(() => null),
      import("./server/email/sender").catch(() => null),
    ]);
    try {
      metricsMod?.stopEventLoopMonitor();
    } catch {
      /* Ignore event loop monitor teardown errors during shutdown. */
    }
    try {
      senderMod?.closeTransports();
    } catch {
      /* Ignore transport close errors during shutdown. */
    }

    const stopPgTask = (async () => {
      try {
        const { stopPgListener } = await import("./server/realtime/notify-bus");
        await stopPgListener();
      } catch {
        /* Ignore PG listener teardown errors during shutdown. */
      }
    })();

    const disconnectDbTask = (async () => {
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
    })();

    await Promise.allSettled([stopPgTask, disconnectDbTask]);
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
      let closeAdmission: (() => void) | undefined;
      let closeHttpServers: (() => Promise<void>) | undefined;

      try {
        const shutdownMod = await import("./server/shutdown");
        const {
          closeShutdownAdmission,
          getInFlightRequestCount,
          markShuttingDown,
          waitForInFlightRequests,
          abortAllSseStreams,
          closeTrackedHttpServers,
        } = shutdownMod;
        closeAdmission = closeShutdownAdmission;
        closeHttpServers = closeTrackedHttpServers;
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

        const preDrainMs = resolveShutdownPreDrainMs();
        const preDrain =
          preDrainMs > 0
            ? (() => {
                let preDrainTimer: ReturnType<typeof setTimeout> | undefined;
                return new Promise<void>((resolve) => {
                  preDrainTimer = setTimeout(resolve, preDrainMs);
                  preDrainTimer.unref?.();
                }).finally(() => {
                  clearTimeout(preDrainTimer);
                });
              })()
            : Promise.resolve();

        await Promise.all([workersDrain, httpDrain, preDrain]);

        // Re-check in-flight requests after workers and pre-drain finish so any
        // HTTP request or Server Action that arrived mid-drain is completed
        // cleanly within the remaining shared grace budget.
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
        // Close request admission synchronously right before shared pools tear down
        // so no new top-level requests can enter while PostgreSQL disconnects.
        if (closeAdmission) {
          closeAdmission();
        } else {
          shutdownState.shbsAdmissionClosed = true;
        }
        try {
          // Stop accepting new HTTP connections BEFORE tearing down shared DB/PG
          // pools so late requests cannot enter against a closing Prisma client.
          await closeHttpServers?.();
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

    // Register SIGTERM/SIGINT synchronously FIRST so NEXT_MANUAL_SIG_HANDLE=1
    // never drops a boot-time signal while async startup work is in flight.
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

    // Workers stay enabled by default in development so live queues and schedules
    // match production. Developers doing pure UI iteration can explicitly opt out
    // with `SHBS_DISABLE_DEV_WORKERS=1` while keeping PG LISTEN, SSE, and caches alive.
    const disableDevWorkers =
      process.env.NODE_ENV === "development" &&
      process.env.SHBS_DISABLE_DEV_WORKERS === "1";

    // Resolve all required modules concurrently (including the root tRPC router
    // dispatch so non-tRPC routes and background workers can validate approval
    // payloads) while keeping optional observability and realtime modules
    // isolated so their failure never blocks server startup.
    const [, workerMods, loggerMod, metricsMod, shutdownMod, realtimeResult] =
      await Promise.all([
        import("./server/api/root"),
        disableDevWorkers
          ? Promise.resolve(null)
          : Promise.all([
              import("./server/student-deadline-worker"),
              import("./server/program/scheduled-refresh-worker"),
              import("./server/school-hours-worker"),
              import("./server/session-planning-delivery"),
              import("./server/email/notification-delivery"),
            ]),
        import("./server/observability/logger").catch(() => null),
        import("./server/observability/metrics").catch(() => null),
        import("./server/shutdown").catch(() => null),
        Promise.all([
          import("./server/realtime/notify-bus"),
          import("./server/i18n/message-overrides-cache"),
          import("./server/i18n/languages"),
          import("./server/program/time-zone"),
          import("./server/program/features"),
          import("./server/home/cache"),
        ]).then(
          (mods) => ({ ok: true as const, mods }),
          (error: unknown) => ({ ok: false as const, error }),
        ),
      ]);

    if (isShutdownStarted()) return;

    try {
      shutdownMod?.installHttpServerShutdownTracker?.();
    } catch {
      /* Ignore optional HTTP shutdown tracker setup errors. */
    }

    if (!shutdownState.shbsUnhandledRejectionRegistered && loggerMod) {
      shutdownState.shbsUnhandledRejectionRegistered = true;
      const { extractSafeErrorMeta, logError } = loggerMod;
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

    if (isShutdownStarted()) return;

    let startedEventLoopMonitorThisCall = false;
    let stopPgListenerForRollback: (() => Promise<void>) | undefined;
    let startedPgListenerThisCall = false;

    try {
      if (typeof metricsMod?.startEventLoopMonitor === "function") {
        startedEventLoopMonitorThisCall =
          (metricsMod.startEventLoopMonitor() as boolean | undefined) !== false;
      }
    } catch {
      /* Ignore optional event loop monitor initialization errors. */
    }

    if (isShutdownStarted()) return;

    // Wire cross-instance PostgreSQL LISTEN/NOTIFY fan-out BEFORE starting
    // background workers so workers enter notify-driven sleep on their first tick.
    if (realtimeResult.ok) {
      try {
        const [
          notifyBusMod,
          { invalidateMessageOverridesCache },
          { invalidateLanguagesCache },
          { invalidateProgramTimeZoneCache },
          { invalidateFeaturesCache },
          { invalidateHomeCache },
        ] = realtimeResult.mods;
        const {
          startPgListener,
          stopPgListener,
          subscribeNotifyChannel,
          subscribePgReconnect,
        } = notifyBusMod;
        const waitForPgListenerReady =
          "waitForPgListenerReady" in notifyBusMod
            ? notifyBusMod.waitForPgListenerReady
            : undefined;
        if (!shutdownState.shbsRealtimeWired) {
          shutdownState.shbsRealtimeWired = true;
          subscribeNotifyChannel("shbs_workers", (target) => {
            const hooks = shutdownState.shbsWorkerHooks;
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
            const hooks = shutdownState.shbsWorkerHooks;
            hooks?.wakeSessionPlanning?.({ immediate: true });
            hooks?.wakeNotification?.({ immediate: true });
            hooks?.wakeStudentDeadline?.({ immediate: true });
            hooks?.wakeScheduledRefresh?.({ immediate: true });
            hooks?.wakeSchoolHours?.({ immediate: true });
          });
        }
        if (isShutdownStarted()) return;
        stopPgListenerForRollback = stopPgListener;
        startedPgListenerThisCall =
          (startPgListener() as boolean | undefined) !== false;
        if (typeof waitForPgListenerReady === "function") {
          await waitForPgListenerReady(PG_LISTENER_READY_WAIT_MS);
        }
      } catch (error) {
        // Never prevent server startup if optional realtime bus fails to initialize.
        try {
          loggerMod?.logWarn(
            "realtime",
            "init_failed",
            loggerMod.extractSafeErrorMeta(error),
          );
        } catch {
          /* Ignore logging errors during startup. */
        }
      }
    } else {
      try {
        loggerMod?.logWarn(
          "realtime",
          "init_failed",
          loggerMod.extractSafeErrorMeta(realtimeResult.error),
        );
      } catch {
        /* Ignore logging errors during startup. */
      }
    }

    if (isShutdownStarted()) return;

    if (workerMods) {
      const [
        studentDeadlineMod,
        scheduledRefreshMod,
        schoolHoursMod,
        sessionPlanningMod,
        notificationMod,
      ] = workerMods;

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

      // Stagger initial worker probes to prevent a cold-start DB pool thundering herd.
      const startSequence: Array<{
        start: () => unknown;
        stop: () => unknown;
        wireWake: (hooks: WorkerHooks) => void;
      }> = [
        {
          start: () =>
            studentDeadlineMod.startStudentDeadlineWorker({
              initialDelayMs: 500,
            }),
          stop: studentDeadlineMod.stopStudentDeadlineWorker,
          wireWake: (hooks) => {
            hooks.wakeStudentDeadline =
              "wakeStudentDeadlineWorker" in studentDeadlineMod
                ? studentDeadlineMod.wakeStudentDeadlineWorker
                : undefined;
          },
        },
        {
          start: () =>
            scheduledRefreshMod.startScheduledRefreshWorker({
              initialDelayMs: 1_500,
            }),
          stop: scheduledRefreshMod.stopScheduledRefreshWorker,
          wireWake: (hooks) => {
            hooks.wakeScheduledRefresh =
              "wakeScheduledRefreshWorker" in scheduledRefreshMod
                ? scheduledRefreshMod.wakeScheduledRefreshWorker
                : undefined;
          },
        },
        {
          start: () =>
            schoolHoursMod.startSchoolHoursWorker({
              initialDelayMs: 2_500,
            }),
          stop: schoolHoursMod.stopSchoolHoursWorker,
          wireWake: (hooks) => {
            hooks.wakeSchoolHours =
              "wakeSchoolHoursWorker" in schoolHoursMod
                ? schoolHoursMod.wakeSchoolHoursWorker
                : undefined;
          },
        },
        {
          start: () =>
            sessionPlanningMod.startSessionPlanningWorker({
              initialDelayMs: 3_500,
            }),
          stop: sessionPlanningMod.stopSessionPlanningWorker,
          wireWake: (hooks) => {
            hooks.wakeSessionPlanning =
              "wakeSessionPlanningWorker" in sessionPlanningMod
                ? sessionPlanningMod.wakeSessionPlanningWorker
                : undefined;
          },
        },
        {
          start: () =>
            notificationMod.startNotificationWorker({
              initialDelayMs: 4_500,
            }),
          stop: notificationMod.stopNotificationWorker,
          wireWake: (hooks) => {
            hooks.wakeNotification =
              "wakeNotificationWorker" in notificationMod
                ? notificationMod.wakeNotificationWorker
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
        // Automatically drain every worker and clean up newly started listener/monitor
        // from this failed registration so no orphaned background resources remain.
        const rollbackTasks: Array<Promise<unknown>> = startedThisCall.map(
          (stop) => Promise.resolve().then(() => stop()),
        );
        if (startedPgListenerThisCall && stopPgListenerForRollback) {
          const stopPg = stopPgListenerForRollback;
          rollbackTasks.push(Promise.resolve().then(() => stopPg()));
        }
        if (startedEventLoopMonitorThisCall) {
          try {
            metricsMod?.stopEventLoopMonitor?.();
          } catch {
            /* Ignore monitor teardown errors during startup rollback. */
          }
        }
        await Promise.allSettled(rollbackTasks);
        shutdownState.shbsWorkersStarted = previousWorkersStarted ?? false;
        shutdownState.shbsWorkerHooks = previousHooks;
        throw error;
      }
    } else {
      shutdownState.shbsWorkersStarted ??= false;
    }
  }
}
