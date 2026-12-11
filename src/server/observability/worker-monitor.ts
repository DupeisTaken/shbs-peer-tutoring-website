/**
 * Shared globalThis-backed background worker telemetry & degraded-state detector.
 *
 * Strictly runtime-neutral: MUST NOT import `~/env` or `~/server/db`.
 */
import { extractSafeErrorMeta, logError, logInfo, logWarn } from "./logger";
import {
  recordWorkerProbeFallbackMetric,
  recordWorkerTickMetric,
  registerWorkersMetricsProvider,
} from "./metrics";

export const WORKER_NAMES = [
  "student-deadlines",
  "scheduled-refresh",
  "notifications",
  "session-planning",
  "school-hours",
] as const;

export type WorkerName = (typeof WORKER_NAMES)[number];

const DEGRADED_CONSECUTIVE_FAILURES = 3;
const STUCK_TICK_MS = 120_000;
const OVERDUE_GRACE_MS = 180_000;

interface WorkerRecord {
  name: WorkerName;
  started: boolean;
  startedAt: number | null;
  cadenceMs: number | null;
  lastTickStartedAt: number | null;
  lastTickCompletedAt: number | null;
  lastSuccessAt: number | null;
  lastErrorAt: number | null;
  consecutiveFailures: number;
  totalTicks: number;
  totalErrors: number;
  probeFallbacks: number;
  inFlight: boolean;
  inFlightStartedAt: number | null;
  nextWakeAtMs: number | null;
  lastDurationMs: number | null;
}

export interface WorkerStateSnapshot extends WorkerRecord {
  degraded: boolean;
  degradedReasons: string[];
}

export interface WorkersSnapshot {
  workers: WorkerStateSnapshot[];
  degraded: boolean;
  degradedWorkers: WorkerName[];
}

export interface WorkerTickContext {
  /** Mark this tick as failed when a worker catches sub-task errors internally to preserve isolation. */
  markFailed: (error: unknown) => void;
}

type WorkerMonitorGlobal = typeof globalThis & {
  shbsWorkerMonitorMap?: Map<WorkerName, WorkerRecord>;
};

function createEmptyRecord(name: WorkerName): WorkerRecord {
  return {
    name,
    started: false,
    startedAt: null,
    cadenceMs: null,
    lastTickStartedAt: null,
    lastTickCompletedAt: null,
    lastSuccessAt: null,
    lastErrorAt: null,
    consecutiveFailures: 0,
    totalTicks: 0,
    totalErrors: 0,
    probeFallbacks: 0,
    inFlight: false,
    inFlightStartedAt: null,
    nextWakeAtMs: null,
    lastDurationMs: null,
  };
}

function getWorkerMap(): Map<WorkerName, WorkerRecord> {
  const g = globalThis as WorkerMonitorGlobal;
  if (!g.shbsWorkerMonitorMap) {
    const map = new Map<WorkerName, WorkerRecord>();
    for (const name of WORKER_NAMES) {
      map.set(name, createEmptyRecord(name));
    }
    g.shbsWorkerMonitorMap = map;
  }
  return g.shbsWorkerMonitorMap;
}

function getRecord(name: WorkerName): WorkerRecord {
  const map = getWorkerMap();
  let record = map.get(name);
  if (!record) {
    record = createEmptyRecord(name);
    map.set(name, record);
  }
  return record;
}

function evaluateDegraded(
  record: WorkerRecord,
  nowMs: number,
): string[] {
  const reasons: string[] = [];
  if (record.consecutiveFailures >= DEGRADED_CONSECUTIVE_FAILURES) {
    reasons.push("consecutive_failures");
  }
  if (
    record.inFlight &&
    record.inFlightStartedAt !== null &&
    nowMs - record.inFlightStartedAt > STUCK_TICK_MS
  ) {
    reasons.push("tick_stuck");
  }
  if (record.started && !record.inFlight) {
    const lastCompleted = record.lastTickCompletedAt ?? record.startedAt;
    if (lastCompleted !== null) {
      const cadence = record.cadenceMs ?? 60_000;
      const cadenceBound =
        lastCompleted + Math.max(2 * cadence, OVERDUE_GRACE_MS);
      const wakeBound =
        record.nextWakeAtMs !== null
          ? record.nextWakeAtMs + OVERDUE_GRACE_MS
          : 0;
      const deadline = Math.max(cadenceBound, wakeBound);
      if (nowMs > deadline) {
        reasons.push("tick_overdue");
      }
    }
  }
  return reasons;
}

export function recordWorkerStart(name: WorkerName, cadenceMs: number): void {
  const record = getRecord(name);
  record.started = true;
  record.startedAt = Date.now();
  record.cadenceMs = cadenceMs;
  record.nextWakeAtMs = null;
}

export function recordWorkerStop(name: WorkerName): void {
  const record = getRecord(name);
  record.started = false;
  record.nextWakeAtMs = null;
}

export function recordWorkerNextWake(
  name: WorkerName,
  nextWakeAtMs: number | null,
): void {
  const record = getRecord(name);
  record.nextWakeAtMs =
    typeof nextWakeAtMs === "number" && Number.isFinite(nextWakeAtMs) && nextWakeAtMs > 0
      ? nextWakeAtMs
      : null;
}

export function recordWorkerProbeFallback(
  name: WorkerName,
  error: unknown,
): void {
  const record = getRecord(name);
  record.probeFallbacks += 1;
  recordWorkerProbeFallbackMetric(name);
  logWarn("worker", "probe_fallback", {
    worker: name,
    probeFallbacks: record.probeFallbacks,
    ...extractSafeErrorMeta(error),
  });
}

function finalizeTickFailure(
  record: WorkerRecord,
  error: unknown,
  completedAt: number,
  durationMs: number,
): void {
  record.inFlight = false;
  record.inFlightStartedAt = null;
  record.lastTickCompletedAt = completedAt;
  record.lastErrorAt = completedAt;
  record.lastDurationMs = durationMs;
  record.totalTicks += 1;
  record.totalErrors += 1;
  record.consecutiveFailures += 1;
  recordWorkerTickMetric(record.name, "error", durationMs / 1000);
  const meta = {
    worker: record.name,
    consecutiveFailures: record.consecutiveFailures,
    durationMs,
    ...extractSafeErrorMeta(error),
  };
  if (record.consecutiveFailures >= DEGRADED_CONSECUTIVE_FAILURES) {
    logError("worker", "tick_failed", { ...meta, degraded: true });
  } else {
    logWarn("worker", "tick_failed", meta);
  }
}

function finalizeTickSuccess(
  record: WorkerRecord,
  completedAt: number,
  durationMs: number,
): void {
  const previousFailures = record.consecutiveFailures;
  record.inFlight = false;
  record.inFlightStartedAt = null;
  record.lastTickCompletedAt = completedAt;
  record.lastSuccessAt = completedAt;
  record.lastDurationMs = durationMs;
  record.totalTicks += 1;
  record.consecutiveFailures = 0;
  recordWorkerTickMetric(record.name, "ok", durationMs / 1000);
  if (previousFailures > 0) {
    logInfo("worker", "tick_recovered", {
      worker: record.name,
      previousFailures,
      durationMs,
    });
  }
}

export async function recordWorkerTick<T>(
  name: WorkerName,
  fn: (ctx: WorkerTickContext) => Promise<T>,
): Promise<T> {
  const record = getRecord(name);
  const startedAt = Date.now();
  record.inFlight = true;
  record.inFlightStartedAt = startedAt;
  record.lastTickStartedAt = startedAt;

  let hasMarkedError = false;
  let markedError: unknown;
  const ctx: WorkerTickContext = {
    markFailed(error: unknown) {
      if (!hasMarkedError) {
        hasMarkedError = true;
        markedError = error;
      }
    },
  };

  try {
    const result = await fn(ctx);
    const completedAt = Date.now();
    const durationMs = Math.max(0, completedAt - startedAt);
    if (hasMarkedError) {
      finalizeTickFailure(record, markedError, completedAt, durationMs);
    } else {
      finalizeTickSuccess(record, completedAt, durationMs);
    }
    return result;
  } catch (error) {
    const completedAt = Date.now();
    const durationMs = Math.max(0, completedAt - startedAt);
    finalizeTickFailure(record, error, completedAt, durationMs);
    throw error;
  }
}

export function getWorkersSnapshot(nowMs = Date.now()): WorkersSnapshot {
  const map = getWorkerMap();
  const workers: WorkerStateSnapshot[] = [];
  const degradedWorkers: WorkerName[] = [];

  for (const name of WORKER_NAMES) {
    const record = map.get(name) ?? createEmptyRecord(name);
    const degradedReasons = evaluateDegraded(record, nowMs);
    const degraded = degradedReasons.length > 0;
    if (degraded) degradedWorkers.push(name);
    workers.push({
      ...record,
      degraded,
      degradedReasons,
    });
  }

  return {
    workers,
    degraded: degradedWorkers.length > 0,
    degradedWorkers,
  };
}

export function resetWorkerMonitorForTest(): void {
  const map = getWorkerMap();
  map.clear();
  for (const name of WORKER_NAMES) {
    map.set(name, createEmptyRecord(name));
  }
}

registerWorkersMetricsProvider(() =>
  getWorkersSnapshot().workers.map((w) => ({
    name: w.name,
    consecutiveFailures: w.consecutiveFailures,
    inFlight: w.inFlight,
    degraded: w.degraded,
    lastSuccessAt: w.lastSuccessAt,
  })),
);
