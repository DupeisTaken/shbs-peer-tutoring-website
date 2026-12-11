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

export type QueueBacklogDb = {
  $queryRaw?: <T = unknown>(
    query: TemplateStringsArray,
    ...values: unknown[]
  ) => Promise<T>;
};

export type QueueBacklogSnapshot =
  | {
      available: true;
      fetchedAt: number;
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
    }
  | {
      available: false;
      fetchedAt: number;
    };

interface RawBacklogRow {
  emailPending: number | bigint | null;
  emailFailed: number | bigint | null;
  emailUncertain: number | bigint | null;
  emailOldestPendingSeconds: number | string | null;
  sessionNoticePending: number | bigint | null;
  sessionNoticeFailed: number | bigint | null;
  sessionNoticeBlocked: number | bigint | null;
  sessionNoticeOldestPendingSeconds: number | string | null;
  signupNoticePending: number | bigint | null;
  signupNoticeFailed: number | bigint | null;
  signupNoticeOldestPendingSeconds: number | string | null;
  refreshDue: number | bigint | null;
  refreshBlocked: number | bigint | null;
  refreshFailed: number | bigint | null;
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
          SELECT
            (SELECT COUNT(*)::int FROM "EmailDelivery" WHERE status = 'PENDING') AS "emailPending",
            (SELECT COUNT(*)::int FROM "EmailDelivery" WHERE status = 'FAILED') AS "emailFailed",
            (SELECT COUNT(*)::int FROM "EmailDelivery" WHERE status = 'UNCERTAIN') AS "emailUncertain",
            (SELECT COALESCE(EXTRACT(EPOCH FROM (NOW() - MIN("createdAt")))::double precision, 0) FROM "EmailDelivery" WHERE status = 'PENDING') AS "emailOldestPendingSeconds",
            (SELECT COUNT(*)::int FROM "SessionNotice" WHERE status = 'PENDING') AS "sessionNoticePending",
            (SELECT COUNT(*)::int FROM "SessionNotice" WHERE status = 'FAILED') AS "sessionNoticeFailed",
            (SELECT COUNT(*)::int FROM "SessionNotice" WHERE status = 'BLOCKED') AS "sessionNoticeBlocked",
            (SELECT COALESCE(EXTRACT(EPOCH FROM (NOW() - MIN("createdAt")))::double precision, 0) FROM "SessionNotice" WHERE status = 'PENDING') AS "sessionNoticeOldestPendingSeconds",
            (SELECT COUNT(*)::int FROM "StudentSignupNotice" WHERE state = 'PENDING') AS "signupNoticePending",
            (SELECT COUNT(*)::int FROM "StudentSignupNotice" WHERE state = 'FAILED') AS "signupNoticeFailed",
            (SELECT COALESCE(EXTRACT(EPOCH FROM (NOW() - MIN("createdAt")))::double precision, 0) FROM "StudentSignupNotice" WHERE state = 'PENDING') AS "signupNoticeOldestPendingSeconds",
            (SELECT COUNT(*)::int FROM "ScheduledProgramRefresh" WHERE state = 'SCHEDULED' AND "executeAt" <= NOW()) AS "refreshDue",
            (SELECT COUNT(*)::int FROM "ScheduledProgramRefresh" WHERE state = 'BLOCKED') AS "refreshBlocked",
            (SELECT COUNT(*)::int FROM "ScheduledProgramRefresh" WHERE state = 'FAILED') AS "refreshFailed",
            (SELECT COALESCE(EXTRACT(EPOCH FROM (NOW() - MIN("executeAt")))::double precision, 0) FROM "ScheduledProgramRefresh" WHERE state = 'SCHEDULED' AND "executeAt" <= NOW()) AS "refreshOldestDueSeconds"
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
