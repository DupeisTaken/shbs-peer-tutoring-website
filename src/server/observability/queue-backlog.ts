/**
 * 30s-cached single-SQL operational queue backlog snapshot collector.
 *
 * Bounded to 3 seconds (matching HEALTH_DB_TIMEOUT_MS), coalesced in-flight,
 * and fail-safe on errors or mock DB clients.
 */
import { extractSafeErrorMeta, logWarn } from "./logger";
import { setQueueBacklogMetrics } from "./metrics";

export const QUEUE_BACKLOG_CACHE_TTL_MS = 30_000;
export const QUEUE_BACKLOG_TIMEOUT_MS = 3_000;
/** Recency window (24 h) for terminal FAILED/UNCERTAIN/BLOCKED counts to degrade status. */
export const QUEUE_FAILURE_WINDOW_SECONDS = 24 * 60 * 60;
/** Age threshold (5 min) after which oldest pending/due items signal backlog degradation. */
export const QUEUE_STALE_THRESHOLD_SECONDS = 300;

export type QueueBacklogDb = {
  $queryRaw?: <T = unknown>(
    query: TemplateStringsArray,
    ...values: unknown[]
  ) => Promise<T>;
};

export interface HistoricalQueueBacklog {
  emailDelivery: {
    failed: number;
    uncertain: number;
  };
  sessionNotice: {
    failed: number;
    blocked: number;
  };
  studentSignupNotice: {
    failed: number;
  };
  scheduledProgramRefresh: {
    blocked: number;
    failed: number;
  };
}

export type QueueBacklogSnapshot =
  | {
      available: true;
      fetchedAt: number;
      windowSeconds: number;
      emailDelivery: {
        pending: number;
        failed: number;
        uncertain: number;
        oldestPendingSeconds: number;
      };
      sessionNotice: {
        pending: number;
        failed: number;
        blocked: number;
        oldestPendingSeconds: number;
      };
      studentSignupNotice: {
        pending: number;
        failed: number;
        oldestPendingSeconds: number;
      };
      scheduledProgramRefresh: {
        due: number;
        blocked: number;
        failed: number;
        oldestDueSeconds: number;
      };
      historical: HistoricalQueueBacklog;
    }
  | {
      available: false;
      fetchedAt: number;
    };

export interface OperationalStatusInput {
  shuttingDown: boolean;
  dbPool: {
    configured: boolean;
    waiting: number;
    active: number;
    max: number;
  } | null;
  pgListener: {
    started: boolean;
    connected: boolean;
  };
  workers: {
    degraded: boolean;
    degradedWorkers: readonly string[];
  };
  queues: QueueBacklogSnapshot;
}

export interface OperationalStatusEvaluation {
  ok: boolean;
  /** True when this process/slot can safely serve traffic (independent of business-queue alerts). */
  ready: boolean;
  degraded: boolean;
  reasons: string[];
  readinessReasons: string[];
  queueReasons: string[];
}

export function evaluateQueueBacklogReasons(
  queues: QueueBacklogSnapshot,
  staleThresholdSeconds = QUEUE_STALE_THRESHOLD_SECONDS,
): string[] {
  if (!queues.available) return [];
  const reasons: string[] = [];
  if (
    queues.emailDelivery.oldestPendingSeconds > staleThresholdSeconds ||
    queues.emailDelivery.failed > 0 ||
    queues.emailDelivery.uncertain > 0
  ) {
    reasons.push("queue_backlog:email_delivery");
  }
  if (
    queues.sessionNotice.oldestPendingSeconds > staleThresholdSeconds ||
    queues.sessionNotice.failed > 0 ||
    queues.sessionNotice.blocked > 0
  ) {
    reasons.push("queue_backlog:session_notice");
  }
  if (
    queues.studentSignupNotice.oldestPendingSeconds > staleThresholdSeconds ||
    queues.studentSignupNotice.failed > 0
  ) {
    reasons.push("queue_backlog:student_signup_notice");
  }
  if (
    queues.scheduledProgramRefresh.due > 0 ||
    queues.scheduledProgramRefresh.blocked > 0 ||
    queues.scheduledProgramRefresh.failed > 0
  ) {
    reasons.push("queue_backlog:scheduled_program_refresh");
  }
  return reasons;
}

/**
 * Separates process/DB/worker slot readiness from windowed business-queue alerts
 * so historical or transient delivery backlogs never block blue/green rollouts.
 */
export function evaluateOperationalStatus(
  input: OperationalStatusInput,
  staleThresholdSeconds = QUEUE_STALE_THRESHOLD_SECONDS,
): OperationalStatusEvaluation {
  const readinessReasons: string[] = [];
  if (input.shuttingDown) {
    readinessReasons.push("shutting_down");
  }
  if (input.dbPool?.configured) {
    if (input.dbPool.waiting > 0) {
      readinessReasons.push("db_pool_waiting");
    }
    if (input.dbPool.max > 0 && input.dbPool.active / input.dbPool.max >= 0.9) {
      readinessReasons.push("db_pool_saturated");
    }
  }
  if (input.pgListener.started && !input.pgListener.connected) {
    readinessReasons.push("pg_listener_disconnected");
  }
  if (input.workers.degraded) {
    if (input.workers.degradedWorkers.length > 0) {
      for (const workerName of input.workers.degradedWorkers) {
        readinessReasons.push(`worker_degraded:${workerName}`);
      }
    } else {
      readinessReasons.push("worker_degraded");
    }
  }
  if (!input.queues.available) {
    readinessReasons.push("queues_unavailable");
  }

  const queueReasons = evaluateQueueBacklogReasons(
    input.queues,
    staleThresholdSeconds,
  );
  const reasons = [...readinessReasons, ...queueReasons];
  const ready = !input.shuttingDown && readinessReasons.length === 0;
  const degraded = reasons.length > 0;
  const ok = !input.shuttingDown && !degraded;

  return {
    ok,
    ready,
    degraded,
    reasons,
    readinessReasons,
    queueReasons,
  };
}

interface RawBacklogRow {
  emailPending: number | bigint | null;
  emailFailed: number | bigint | null;
  emailUncertain: number | bigint | null;
  emailHistoricalFailed?: number | bigint | null;
  emailHistoricalUncertain?: number | bigint | null;
  emailOldestPendingSeconds: number | string | null;
  sessionNoticePending: number | bigint | null;
  sessionNoticeFailed: number | bigint | null;
  sessionNoticeBlocked: number | bigint | null;
  sessionNoticeHistoricalFailed?: number | bigint | null;
  sessionNoticeHistoricalBlocked?: number | bigint | null;
  sessionNoticeOldestPendingSeconds: number | string | null;
  signupNoticePending: number | bigint | null;
  signupNoticeFailed: number | bigint | null;
  signupNoticeHistoricalFailed?: number | bigint | null;
  signupNoticeOldestPendingSeconds: number | string | null;
  refreshDue: number | bigint | null;
  refreshBlocked: number | bigint | null;
  refreshFailed: number | bigint | null;
  refreshHistoricalBlocked?: number | bigint | null;
  refreshHistoricalFailed?: number | bigint | null;
  refreshOldestDueSeconds: number | string | null;
}

type QueueBacklogCacheState = typeof globalThis & {
  shbsQueueBacklogCached?: QueueBacklogSnapshot;
  shbsQueueBacklogCacheUntil?: number;
  shbsQueueBacklogInFlight?: Promise<QueueBacklogSnapshot>;
  shbsQueueBacklogSeq?: number;
};

function getCacheState(): QueueBacklogCacheState {
  return globalThis;
}

function toSafeInt(value: number | bigint | string | null | undefined): number {
  const n = typeof value === "bigint" ? Number(value) : Number(value ?? 0);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.floor(n);
}

function toSafeSeconds(
  value: number | bigint | string | null | undefined,
): number {
  const n = typeof value === "bigint" ? Number(value) : Number(value ?? 0);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.round(n * 100) / 100;
}

/**
 * Return the last cached queue backlog snapshot without executing any SQL.
 * Used on shutdown fast paths so internal probes never compete for DB slots.
 */
export function getCachedQueueBacklogSnapshot(): QueueBacklogSnapshot {
  const cached = getCacheState().shbsQueueBacklogCached;
  if (cached?.available) {
    return cached;
  }
  return { available: false, fetchedAt: Date.now() };
}

export async function getQueueBacklogSnapshot(
  dbClient: QueueBacklogDb | null | undefined,
): Promise<QueueBacklogSnapshot> {
  if (!dbClient || typeof dbClient.$queryRaw !== "function") {
    return { available: false, fetchedAt: Date.now() };
  }

  const state = getCacheState();
  const now = Date.now();
  if (
    state.shbsQueueBacklogCached?.available &&
    now < (state.shbsQueueBacklogCacheUntil ?? 0)
  ) {
    return state.shbsQueueBacklogCached;
  }

  if (state.shbsQueueBacklogInFlight) {
    return state.shbsQueueBacklogInFlight;
  }

  const seq = (state.shbsQueueBacklogSeq ?? 0) + 1;
  state.shbsQueueBacklogSeq = seq;

  const task = (async (): Promise<QueueBacklogSnapshot> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const query = Promise.resolve(
        dbClient.$queryRaw!<RawBacklogRow[]>`
          WITH cutoff AS (
            SELECT NOW() - (${QUEUE_FAILURE_WINDOW_SECONDS} * INTERVAL '1 second') AS ts
          ),
          ed AS (
            SELECT
              COUNT(*) FILTER (WHERE status = 'PENDING' AND "availableAt" <= NOW())::int AS "emailPending",
              COUNT(*) FILTER (
                WHERE status = 'FAILED'
                  AND ("attemptStartedAt" IS NULL OR category IN ('security', 'request_service', 'monthly_hours', 'school_hours'))
                  AND COALESCE("completedAt", "attemptStartedAt", "createdAt") >= (SELECT ts FROM cutoff)
              )::int AS "emailFailed",
              COUNT(*) FILTER (
                WHERE "outcomeReviewedAt" IS NULL
                  AND (
                    status IN ('UNCERTAIN', 'UNCERTAIN_RECOVERY')
                    OR (
                      status IN ('PENDING', 'FAILED')
                      AND "attemptStartedAt" IS NOT NULL
                      AND category NOT IN ('security', 'request_service', 'monthly_hours', 'school_hours')
                    )
                  )
                  AND COALESCE("completedAt", "attemptStartedAt", "createdAt") >= (SELECT ts FROM cutoff)
              )::int AS "emailUncertain",
              COUNT(*) FILTER (
                WHERE status = 'FAILED'
                  AND ("attemptStartedAt" IS NULL OR category IN ('security', 'request_service', 'monthly_hours', 'school_hours'))
                  AND COALESCE("completedAt", "attemptStartedAt", "createdAt") < (SELECT ts FROM cutoff)
              )::int AS "emailHistoricalFailed",
              COUNT(*) FILTER (
                WHERE (
                  status IN ('UNCERTAIN', 'UNCERTAIN_RECOVERY')
                  OR (
                    status IN ('PENDING', 'FAILED')
                    AND "attemptStartedAt" IS NOT NULL
                    AND category NOT IN ('security', 'request_service', 'monthly_hours', 'school_hours')
                  )
                )
                  AND (
                    "outcomeReviewedAt" IS NOT NULL
                    OR COALESCE("completedAt", "attemptStartedAt", "createdAt") < (SELECT ts FROM cutoff)
                  )
              )::int AS "emailHistoricalUncertain",
              COALESCE(
                EXTRACT(EPOCH FROM (NOW() - MIN("availableAt") FILTER (WHERE status = 'PENDING' AND "availableAt" <= NOW())))::double precision,
                0
              ) AS "emailOldestPendingSeconds"
            FROM "EmailDelivery"
            WHERE status IN ('PENDING', 'FAILED', 'UNCERTAIN', 'UNCERTAIN_RECOVERY')
          ),
          sn AS (
            SELECT
              COUNT(*) FILTER (WHERE status = 'PENDING' AND "availableAt" <= NOW())::int AS "sessionNoticePending",
              COUNT(*) FILTER (
                WHERE status = 'FAILED'
                  AND COALESCE("completedAt", "updatedAt", "createdAt") >= (SELECT ts FROM cutoff)
              )::int AS "sessionNoticeFailed",
              COUNT(*) FILTER (
                WHERE status = 'BLOCKED'
                  AND COALESCE("completedAt", "updatedAt", "createdAt") >= (SELECT ts FROM cutoff)
              )::int AS "sessionNoticeBlocked",
              COUNT(*) FILTER (
                WHERE status = 'FAILED'
                  AND COALESCE("completedAt", "updatedAt", "createdAt") < (SELECT ts FROM cutoff)
              )::int AS "sessionNoticeHistoricalFailed",
              COUNT(*) FILTER (
                WHERE status = 'BLOCKED'
                  AND COALESCE("completedAt", "updatedAt", "createdAt") < (SELECT ts FROM cutoff)
              )::int AS "sessionNoticeHistoricalBlocked",
              COALESCE(
                EXTRACT(EPOCH FROM (NOW() - MIN("availableAt") FILTER (WHERE status = 'PENDING' AND "availableAt" <= NOW())))::double precision,
                0
              ) AS "sessionNoticeOldestPendingSeconds"
            FROM "SessionNotice"
            WHERE status IN ('PENDING', 'FAILED', 'BLOCKED')
          ),
          ssn AS (
            SELECT
              COUNT(*) FILTER (WHERE state = 'PENDING')::int AS "signupNoticePending",
              COUNT(*) FILTER (
                WHERE state = 'FAILED'
                  AND (
                    (kind <> 'INVALID_FLAGGED' AND attempts < 6)
                    OR COALESCE("lastAttemptAt", "createdAt") >= (SELECT ts FROM cutoff)
                  )
              )::int AS "signupNoticeFailed",
              COUNT(*) FILTER (
                WHERE state = 'FAILED'
                  AND NOT (kind <> 'INVALID_FLAGGED' AND attempts < 6)
                  AND COALESCE("lastAttemptAt", "createdAt") < (SELECT ts FROM cutoff)
              )::int AS "signupNoticeHistoricalFailed",
              COALESCE(
                EXTRACT(EPOCH FROM (NOW() - MIN("createdAt") FILTER (WHERE state = 'PENDING')))::double precision,
                0
              ) AS "signupNoticeOldestPendingSeconds"
            FROM "StudentSignupNotice"
            WHERE state IN ('PENDING', 'FAILED')
          ),
          spr AS (
            SELECT
              COUNT(*) FILTER (WHERE state = 'SCHEDULED' AND "executeAt" <= NOW())::int AS "refreshDue",
              COUNT(*) FILTER (
                WHERE state = 'BLOCKED'
                  AND COALESCE("completedAt", "updatedAt", "createdAt") >= (SELECT ts FROM cutoff)
              )::int AS "refreshBlocked",
              COUNT(*) FILTER (
                WHERE state = 'FAILED'
                  AND COALESCE("completedAt", "updatedAt", "createdAt") >= (SELECT ts FROM cutoff)
              )::int AS "refreshFailed",
              COUNT(*) FILTER (
                WHERE state = 'BLOCKED'
                  AND COALESCE("completedAt", "updatedAt", "createdAt") < (SELECT ts FROM cutoff)
              )::int AS "refreshHistoricalBlocked",
              COUNT(*) FILTER (
                WHERE state = 'FAILED'
                  AND COALESCE("completedAt", "updatedAt", "createdAt") < (SELECT ts FROM cutoff)
              )::int AS "refreshHistoricalFailed",
              COALESCE(
                EXTRACT(EPOCH FROM (NOW() - MIN("executeAt") FILTER (WHERE state = 'SCHEDULED' AND "executeAt" <= NOW())))::double precision,
                0
              ) AS "refreshOldestDueSeconds"
            FROM "ScheduledProgramRefresh"
            WHERE state IN ('SCHEDULED', 'BLOCKED', 'FAILED')
          )
          SELECT ed.*, sn.*, ssn.*, spr.*
          FROM ed, sn, ssn, spr
        `,
      );
      void query.catch(() => undefined);

      const rows = await Promise.race([
        query,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            reject(new Error("Queue backlog query timed out"));
          }, QUEUE_BACKLOG_TIMEOUT_MS);
          timer.unref?.();
        }),
      ]);

      const row = Array.isArray(rows) ? rows[0] : undefined;
      if (!row) {
        return { available: false, fetchedAt: Date.now() };
      }

      const fetchedAt = Date.now();
      const snapshot: QueueBacklogSnapshot = {
        available: true,
        fetchedAt,
        windowSeconds: QUEUE_FAILURE_WINDOW_SECONDS,
        emailDelivery: {
          pending: toSafeInt(row.emailPending),
          failed: toSafeInt(row.emailFailed),
          uncertain: toSafeInt(row.emailUncertain),
          oldestPendingSeconds: toSafeSeconds(row.emailOldestPendingSeconds),
        },
        sessionNotice: {
          pending: toSafeInt(row.sessionNoticePending),
          failed: toSafeInt(row.sessionNoticeFailed),
          blocked: toSafeInt(row.sessionNoticeBlocked),
          oldestPendingSeconds: toSafeSeconds(
            row.sessionNoticeOldestPendingSeconds,
          ),
        },
        studentSignupNotice: {
          pending: toSafeInt(row.signupNoticePending),
          failed: toSafeInt(row.signupNoticeFailed),
          oldestPendingSeconds: toSafeSeconds(
            row.signupNoticeOldestPendingSeconds,
          ),
        },
        scheduledProgramRefresh: {
          due: toSafeInt(row.refreshDue),
          blocked: toSafeInt(row.refreshBlocked),
          failed: toSafeInt(row.refreshFailed),
          oldestDueSeconds: toSafeSeconds(row.refreshOldestDueSeconds),
        },
        historical: {
          emailDelivery: {
            failed: toSafeInt(row.emailHistoricalFailed),
            uncertain: toSafeInt(row.emailHistoricalUncertain),
          },
          sessionNotice: {
            failed: toSafeInt(row.sessionNoticeHistoricalFailed),
            blocked: toSafeInt(row.sessionNoticeHistoricalBlocked),
          },
          studentSignupNotice: {
            failed: toSafeInt(row.signupNoticeHistoricalFailed),
          },
          scheduledProgramRefresh: {
            blocked: toSafeInt(row.refreshHistoricalBlocked),
            failed: toSafeInt(row.refreshHistoricalFailed),
          },
        },
      };

      if (state.shbsQueueBacklogSeq === seq) {
        state.shbsQueueBacklogCached = snapshot;
        state.shbsQueueBacklogCacheUntil =
          fetchedAt + QUEUE_BACKLOG_CACHE_TTL_MS;
        setQueueBacklogMetrics(snapshot);
      }
      return snapshot;
    } catch (error) {
      logWarn(
        "observability",
        "queue_backlog_query_failed",
        extractSafeErrorMeta(error),
      );
      return { available: false, fetchedAt: Date.now() };
    } finally {
      clearTimeout(timer);
      if (state.shbsQueueBacklogSeq === seq) {
        state.shbsQueueBacklogInFlight = undefined;
      }
    }
  })();

  state.shbsQueueBacklogInFlight = task;
  return task;
}

export function resetQueueBacklogCacheForTest(): void {
  const state = getCacheState();
  state.shbsQueueBacklogCached = undefined;
  state.shbsQueueBacklogCacheUntil = 0;
  state.shbsQueueBacklogInFlight = undefined;
  state.shbsQueueBacklogSeq = (state.shbsQueueBacklogSeq ?? 0) + 1;
}
