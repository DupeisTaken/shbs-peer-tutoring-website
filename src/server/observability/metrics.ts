/**
 * Zero-dependency globalThis-backed Prometheus & operational metrics registry.
 *
 * Strictly DB-only / runtime-neutral: MUST NOT import `~/env` or `~/server/db`
 * because it is transitively imported by `notify-bus.ts` and operator CLIs.
 */
import { monitorEventLoopDelay, type IntervalHistogram } from "node:perf_hooks";

export type Labels = Record<string, string>;

export interface DbPoolMetrics {
  configured: boolean;
  total: number;
  idle: number;
  waiting: number;
  active: number;
  max: number;
  errorsTotal: number;
}

export interface PgListenerMetrics {
  started: boolean;
  stopped: boolean;
  connected: boolean;
  hasConnectedOnce: boolean;
  disconnectCount: number;
  reconnectAttempts: number;
  lastConnectedAt: number | null;
  lastDisconnectedAt: number | null;
  disconnectedSeconds: number;
  publishErrors: number;
  subscriberErrors: number;
}

export interface WorkerMetricsEntry {
  name: string;
  consecutiveFailures: number;
  inFlight: boolean;
  degraded: boolean;
  lastSuccessAt: number | null;
}

export interface QueueBacklogMetrics {
  available: boolean;
  emailDelivery?: {
    pending: number;
    failed: number;
    uncertain: number;
    oldestPendingSeconds: number;
  };
  sessionNotice?: {
    pending: number;
    failed: number;
    blocked: number;
    oldestPendingSeconds: number;
  };
  studentSignupNotice?: {
    pending: number;
    failed: number;
    oldestPendingSeconds: number;
  };
  scheduledProgramRefresh?: {
    due: number;
    blocked: number;
    failed: number;
    oldestDueSeconds: number;
  };
}

export interface EventLoopLagSnapshot {
  enabled: boolean;
  meanMs: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  maxMs: number;
}

type CounterEntry = {
  labels: Labels;
  value: number;
};

type HistogramEntry = {
  labels: Labels;
  bucketCounts: number[];
  count: number;
  sum: number;
};

interface CounterMetric {
  name: string;
  help: string;
  values: Map<string, CounterEntry>;
}

interface GaugeMetric {
  name: string;
  help: string;
  values: Map<string, CounterEntry>;
}

interface HistogramMetric {
  name: string;
  help: string;
  buckets: readonly number[];
  values: Map<string, HistogramEntry>;
}

export const MAX_TRPC_PATH_CARDINALITY = 200;
export const EVENT_LOOP_WINDOW_MS = 60_000;

const DB_ACQUIRE_BUCKETS = [
  0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10,
] as const;

const TRPC_DURATION_BUCKETS = [
  0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10,
] as const;

const SMTP_DURATION_BUCKETS = [
  0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 20, 35,
] as const;

const WORKER_DURATION_BUCKETS = [
  0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60,
] as const;

interface ObservabilityRegistry {
  counters: Map<string, CounterMetric>;
  gauges: Map<string, GaugeMetric>;
  histograms: Map<string, HistogramMetric>;
  seenTrpcPaths: Set<string>;
  dbPoolErrorsTotal: number;
  dbPoolProvider: (() => Omit<DbPoolMetrics, "errorsTotal"> | null) | null;
  pgListenerProvider: (() => PgListenerMetrics) | null;
  workersProvider: (() => WorkerMetricsEntry[]) | null;
  queueBacklog: QueueBacklogMetrics | null;
  eventLoopMonitor: IntervalHistogram | null;
  eventLoopWindowStartedAt: number;
  eventLoopLastCompletedWindow: Omit<EventLoopLagSnapshot, "enabled"> | null;
}

type ObservabilityGlobal = typeof globalThis & {
  shbsObservabilityRegistry?: ObservabilityRegistry;
};

function createRegistry(): ObservabilityRegistry {
  const registry: ObservabilityRegistry = {
    counters: new Map(),
    gauges: new Map(),
    histograms: new Map(),
    seenTrpcPaths: new Set(),
    dbPoolErrorsTotal: 0,
    dbPoolProvider: null,
    pgListenerProvider: null,
    workersProvider: null,
    queueBacklog: null,
    eventLoopMonitor: null,
    eventLoopWindowStartedAt: 0,
    eventLoopLastCompletedWindow: null,
  };
  ensureCoreMetrics(registry);
  return registry;
}

function getRegistry(): ObservabilityRegistry {
  const g = globalThis as ObservabilityGlobal;
  g.shbsObservabilityRegistry ??= createRegistry();
  return g.shbsObservabilityRegistry;
}

function labelKey(labels?: Labels): string {
  if (!labels) return "";
  const keys = Object.keys(labels).sort();
  if (!keys.length) return "";
  return keys.map((k) => `${k}=${labels[k] ?? ""}`).join("\0");
}

function cloneLabels(labels?: Labels): Labels {
  if (!labels) return {};
  const out: Labels = {};
  for (const key of Object.keys(labels).sort()) {
    out[key] = labels[key] ?? "";
  }
  return out;
}

function ensureCounter(
  registry: ObservabilityRegistry,
  name: string,
  help: string,
): CounterMetric {
  let metric = registry.counters.get(name);
  if (!metric) {
    metric = { name, help, values: new Map() };
    registry.counters.set(name, metric);
  }
  return metric;
}

function ensureGauge(
  registry: ObservabilityRegistry,
  name: string,
  help: string,
): GaugeMetric {
  let metric = registry.gauges.get(name);
  if (!metric) {
    metric = { name, help, values: new Map() };
    registry.gauges.set(name, metric);
  }
  return metric;
}

function ensureHistogram(
  registry: ObservabilityRegistry,
  name: string,
  help: string,
  buckets: readonly number[],
): HistogramMetric {
  let metric = registry.histograms.get(name);
  if (!metric) {
    metric = { name, help, buckets, values: new Map() };
    registry.histograms.set(name, metric);
  }
  return metric;
}

function ensureCoreMetrics(registry: ObservabilityRegistry): void {
  ensureCounter(
    registry,
    "shbs_db_pool_errors_total",
    "Total PostgreSQL pool idle client errors.",
  );
  ensureHistogram(
    registry,
    "shbs_db_pool_acquire_duration_seconds",
    "Duration of PostgreSQL pool connection checkout in seconds.",
    DB_ACQUIRE_BUCKETS,
  );
  ensureCounter(
    registry,
    "shbs_pg_notify_errors_total",
    "Total PostgreSQL LISTEN/NOTIFY errors by kind.",
  );
  ensureCounter(
    registry,
    "shbs_worker_ticks_total",
    "Total background worker ticks by worker and outcome.",
  );
  ensureHistogram(
    registry,
    "shbs_worker_tick_duration_seconds",
    "Background worker tick execution duration in seconds.",
    WORKER_DURATION_BUCKETS,
  );
  ensureCounter(
    registry,
    "shbs_worker_probe_fallbacks_total",
    "Total background worker combined-probe fallbacks by worker.",
  );
  ensureGauge(
    registry,
    "shbs_ingress_inflight",
    "Current in-flight HTTP requests in each ingress pool.",
  );
  ensureCounter(
    registry,
    "shbs_ingress_rejected_total",
    "Total ingress requests rejected before handler execution.",
  );
  ensureGauge(
    registry,
    "shbs_sse_active_streams",
    "Current number of active SSE event streams.",
  );
  ensureCounter(
    registry,
    "shbs_sse_rejected_total",
    "Total SSE stream admission rejections by reason.",
  );
  ensureCounter(
    registry,
    "shbs_trpc_requests_total",
    "Total tRPC procedure invocations by path, type, and status.",
  );
  ensureHistogram(
    registry,
    "shbs_trpc_duration_seconds",
    "tRPC procedure execution duration in seconds.",
    TRPC_DURATION_BUCKETS,
  );
  ensureCounter(
    registry,
    "shbs_smtp_sends_total",
    "Total SMTP email send attempts by category and outcome.",
  );
  ensureHistogram(
    registry,
    "shbs_smtp_duration_seconds",
    "SMTP send duration in seconds.",
    SMTP_DURATION_BUCKETS,
  );
}

export function incrementCounter(
  name: string,
  help: string,
  labels?: Labels,
  delta = 1,
): void {
  if (!Number.isFinite(delta) || delta < 0) return;
  const registry = getRegistry();
  const metric = ensureCounter(registry, name, help);
  const key = labelKey(labels);
  const existing = metric.values.get(key);
  if (existing) {
    existing.value += delta;
  } else {
    metric.values.set(key, { labels: cloneLabels(labels), value: delta });
  }
}

export function setGauge(
  name: string,
  help: string,
  value: number,
  labels?: Labels,
): void {
  if (!Number.isFinite(value)) return;
  const registry = getRegistry();
  const metric = ensureGauge(registry, name, help);
  const key = labelKey(labels);
  const existing = metric.values.get(key);
  if (existing) {
    existing.value = value;
  } else {
    metric.values.set(key, { labels: cloneLabels(labels), value });
  }
}

export function observeHistogram(
  name: string,
  help: string,
  buckets: readonly number[],
  value: number,
  labels?: Labels,
): void {
  if (!Number.isFinite(value) || value < 0) return;
  const registry = getRegistry();
  const metric = ensureHistogram(registry, name, help, buckets);
  const key = labelKey(labels);
  let entry = metric.values.get(key);
  if (!entry) {
    entry = {
      labels: cloneLabels(labels),
      bucketCounts: new Array<number>(metric.buckets.length).fill(0),
      count: 0,
      sum: 0,
    };
    metric.values.set(key, entry);
  }
  entry.count += 1;
  entry.sum += value;
  for (let i = 0; i < metric.buckets.length; i++) {
    if (value <= metric.buckets[i]!) {
      entry.bucketCounts[i]! += 1;
    }
  }
}

// --- DB Pool Telemetry ---

export function registerDbPoolMetricsProvider(
  provider: (() => Omit<DbPoolMetrics, "errorsTotal"> | null) | null,
): void {
  getRegistry().dbPoolProvider = provider;
}

export function recordDbPoolError(): void {
  const registry = getRegistry();
  registry.dbPoolErrorsTotal += 1;
  incrementCounter(
    "shbs_db_pool_errors_total",
    "Total PostgreSQL pool idle client errors.",
  );
}

export function observeDbPoolAcquireDuration(seconds: number): void {
  observeHistogram(
    "shbs_db_pool_acquire_duration_seconds",
    "Duration of PostgreSQL pool connection checkout in seconds.",
    DB_ACQUIRE_BUCKETS,
    seconds,
  );
}

export function getDbPoolMetrics(): DbPoolMetrics | null {
  const registry = getRegistry();
  const snapshot = registry.dbPoolProvider?.();
  if (!snapshot) return null;
  return {
    ...snapshot,
    errorsTotal: registry.dbPoolErrorsTotal,
  };
}

// --- PG-LISTEN Telemetry ---

export function registerPgListenerMetricsProvider(
  provider: (() => PgListenerMetrics) | null,
): void {
  getRegistry().pgListenerProvider = provider;
}

export function recordPgNotifyError(
  kind: "publish" | "subscriber" | "reconnect" | "connect" | "client",
): void {
  incrementCounter(
    "shbs_pg_notify_errors_total",
    "Total PostgreSQL LISTEN/NOTIFY errors by kind.",
    { kind },
  );
}

// --- Worker Telemetry ---

export function registerWorkersMetricsProvider(
  provider: (() => WorkerMetricsEntry[]) | null,
): void {
  getRegistry().workersProvider = provider;
}

export function recordWorkerTickMetric(
  worker: string,
  outcome: "ok" | "error",
  durationSeconds: number,
): void {
  incrementCounter(
    "shbs_worker_ticks_total",
    "Total background worker ticks by worker and outcome.",
    { worker, outcome },
  );
  observeHistogram(
    "shbs_worker_tick_duration_seconds",
    "Background worker tick execution duration in seconds.",
    WORKER_DURATION_BUCKETS,
    durationSeconds,
    { worker },
  );
}

export function recordWorkerProbeFallbackMetric(worker: string): void {
  incrementCounter(
    "shbs_worker_probe_fallbacks_total",
    "Total background worker combined-probe fallbacks by worker.",
    { worker },
  );
}

// --- Ingress & SSE Telemetry ---

export function setIngressInFlight(
  pool: "auth" | "public",
  count: number,
): void {
  setGauge(
    "shbs_ingress_inflight",
    "Current in-flight HTTP requests in each ingress pool.",
    count,
    { pool },
  );
}

export function recordIngressRejection(
  pool: "auth" | "public" | "unknown",
  status: number,
): void {
  incrementCounter(
    "shbs_ingress_rejected_total",
    "Total ingress requests rejected before handler execution.",
    { pool, status: String(status) },
  );
}

export function setSseActiveStreams(count: number): void {
  setGauge(
    "shbs_sse_active_streams",
    "Current number of active SSE event streams.",
    count,
  );
}

export function recordSseRejection(reason: "global_cap" | "user_cap"): void {
  incrementCounter(
    "shbs_sse_rejected_total",
    "Total SSE stream admission rejections by reason.",
    { reason },
  );
}

// --- tRPC Telemetry ---

export function boundTrpcPathLabel(path: string): string {
  const registry = getRegistry();
  const normalized = path || "unknown";
  if (registry.seenTrpcPaths.has(normalized)) return normalized;
  if (registry.seenTrpcPaths.size < MAX_TRPC_PATH_CARDINALITY) {
    registry.seenTrpcPaths.add(normalized);
    return normalized;
  }
  return "__other__";
}

export function recordTrpcRequest(
  path: string,
  type: string,
  ok: boolean,
  durationSeconds: number,
): void {
  const boundedPath = boundTrpcPathLabel(path);
  incrementCounter(
    "shbs_trpc_requests_total",
    "Total tRPC procedure invocations by path, type, and status.",
    {
      path: boundedPath,
      type,
      status: ok ? "ok" : "error",
    },
  );
  observeHistogram(
    "shbs_trpc_duration_seconds",
    "tRPC procedure execution duration in seconds.",
    TRPC_DURATION_BUCKETS,
    durationSeconds,
    { type },
  );
}

// --- SMTP Telemetry ---

export function recordSmtpSend(
  category: string,
  outcome: "delivered" | "failed" | "unavailable",
  durationSeconds?: number,
): void {
  incrementCounter(
    "shbs_smtp_sends_total",
    "Total SMTP email send attempts by category and outcome.",
    { category, outcome },
  );
  if (durationSeconds !== undefined) {
    observeHistogram(
      "shbs_smtp_duration_seconds",
      "SMTP send duration in seconds.",
      SMTP_DURATION_BUCKETS,
      durationSeconds,
      { category },
    );
  }
}

// --- Queue Backlog Telemetry ---

export function setQueueBacklogMetrics(snapshot: QueueBacklogMetrics): void {
  getRegistry().queueBacklog = snapshot;
}

// --- Node Runtime / Event Loop Lag Telemetry ---

export function startEventLoopMonitor(): boolean {
  const registry = getRegistry();
  if (registry.eventLoopMonitor) return false;
  const monitor = monitorEventLoopDelay({ resolution: 20 });
  monitor.enable();
  registry.eventLoopMonitor = monitor;
  registry.eventLoopWindowStartedAt = Date.now();
  registry.eventLoopLastCompletedWindow = null;
  return true;
}

export function stopEventLoopMonitor(): void {
  const registry = getRegistry();
  if (!registry.eventLoopMonitor) return;
  try {
    registry.eventLoopMonitor.disable();
  } catch {
    /* Ignore already-disabled monitor errors. */
  }
  registry.eventLoopMonitor = null;
  registry.eventLoopWindowStartedAt = 0;
  registry.eventLoopLastCompletedWindow = null;
}

function nsToMs(ns: number): number {
  if (!Number.isFinite(ns) || ns <= 0) return 0;
  return Math.round((ns / 1_000_000) * 1000) / 1000;
}

function readMonitorWindow(
  monitor: IntervalHistogram,
): Omit<EventLoopLagSnapshot, "enabled"> {
  return {
    meanMs: nsToMs(monitor.mean),
    p50Ms: nsToMs(monitor.percentile(50)),
    p95Ms: nsToMs(monitor.percentile(95)),
    p99Ms: nsToMs(monitor.percentile(99)),
    maxMs: nsToMs(monitor.max),
  };
}

export function getEventLoopLagSnapshot(
  nowMs = Date.now(),
): EventLoopLagSnapshot {
  const registry = getRegistry();
  const monitor = registry.eventLoopMonitor;
  if (!monitor) {
    return {
      enabled: false,
      meanMs: 0,
      p50Ms: 0,
      p95Ms: 0,
      p99Ms: 0,
      maxMs: 0,
    };
  }
  if (nowMs - registry.eventLoopWindowStartedAt >= EVENT_LOOP_WINDOW_MS) {
    const completed = readMonitorWindow(monitor);
    registry.eventLoopLastCompletedWindow = completed;
    monitor.reset();
    registry.eventLoopWindowStartedAt = nowMs;
    return { enabled: true, ...completed };
  }
  if (monitor.count > 0) {
    return { enabled: true, ...readMonitorWindow(monitor) };
  }
  if (registry.eventLoopLastCompletedWindow) {
    return { enabled: true, ...registry.eventLoopLastCompletedWindow };
  }
  return {
    enabled: true,
    meanMs: 0,
    p50Ms: 0,
    p95Ms: 0,
    p99Ms: 0,
    maxMs: 0,
  };
}

// --- Prometheus 0.0.4 Exposition ---

function escapeHelp(text: string): string {
  return text.replace(/\\/g, "\\\\").replace(/\n/g, "\\n");
}

function escapeLabelValue(value: string): string {
  return value
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\n/g, "\\n");
}

function formatLabels(labels: Labels, extra?: [string, string]): string {
  const entries = Object.entries(labels);
  if (extra) entries.push(extra);
  if (!entries.length) return "";
  return `{${entries
    .map(([k, v]) => `${k}="${escapeLabelValue(v)}"`)
    .join(",")}}`;
}

function formatNumber(n: number): string {
  if (!Number.isFinite(n)) return "0";
  return String(n);
}

function pushMetricBlock(
  lines: string[],
  name: string,
  help: string,
  type: "counter" | "gauge" | "histogram",
  samples: string[],
): void {
  lines.push(`# HELP ${name} ${escapeHelp(help)}`);
  lines.push(`# TYPE ${name} ${type}`);
  for (const sample of samples) {
    lines.push(sample);
  }
}

export function renderPrometheusMetrics(): string {
  const registry = getRegistry();
  const lines: string[] = [];

  // 1. Registered counters
  for (const counter of registry.counters.values()) {
    const samples: string[] = [];
    for (const entry of counter.values.values()) {
      samples.push(
        `${counter.name}${formatLabels(entry.labels)} ${formatNumber(entry.value)}`,
      );
    }
    if (samples.length === 0 && counter.name === "shbs_db_pool_errors_total") {
      samples.push(`${counter.name} 0`);
    }
    pushMetricBlock(lines, counter.name, counter.help, "counter", samples);
  }

  // 2. Registered gauges
  for (const gauge of registry.gauges.values()) {
    const samples: string[] = [];
    for (const entry of gauge.values.values()) {
      samples.push(
        `${gauge.name}${formatLabels(entry.labels)} ${formatNumber(entry.value)}`,
      );
    }
    if (samples.length === 0 && gauge.name === "shbs_sse_active_streams") {
      samples.push(`${gauge.name} 0`);
    }
    pushMetricBlock(lines, gauge.name, gauge.help, "gauge", samples);
  }

  // 3. Registered histograms
  for (const hist of registry.histograms.values()) {
    const samples: string[] = [];
    for (const entry of hist.values.values()) {
      for (let i = 0; i < hist.buckets.length; i++) {
        samples.push(
          `${hist.name}_bucket${formatLabels(entry.labels, ["le", String(hist.buckets[i])])}` +
            ` ${formatNumber(entry.bucketCounts[i] ?? 0)}`,
        );
      }
      samples.push(
        `${hist.name}_bucket${formatLabels(entry.labels, ["le", "+Inf"])} ${formatNumber(entry.count)}`,
      );
      samples.push(
        `${hist.name}_sum${formatLabels(entry.labels)} ${formatNumber(entry.sum)}`,
      );
      samples.push(
        `${hist.name}_count${formatLabels(entry.labels)} ${formatNumber(entry.count)}`,
      );
    }
    pushMetricBlock(lines, hist.name, hist.help, "histogram", samples);
  }

  // 4. Live DB pool gauges
  const dbPool = getDbPoolMetrics();
  if (dbPool) {
    pushMetricBlock(
      lines,
      "shbs_db_pool_connections",
      "Current PostgreSQL connection pool counts by state.",
      "gauge",
      [
        `shbs_db_pool_connections{state="total"} ${formatNumber(dbPool.total)}`,
        `shbs_db_pool_connections{state="idle"} ${formatNumber(dbPool.idle)}`,
        `shbs_db_pool_connections{state="waiting"} ${formatNumber(dbPool.waiting)}`,
        `shbs_db_pool_connections{state="active"} ${formatNumber(dbPool.active)}`,
        `shbs_db_pool_connections{state="max"} ${formatNumber(dbPool.max)}`,
      ],
    );
  }

  // 5. Live PG-LISTEN gauges & counters
  const pgListener = registry.pgListenerProvider?.();
  if (pgListener) {
    pushMetricBlock(
      lines,
      "shbs_pg_listener_connected",
      "Whether the dedicated PostgreSQL LISTEN client is connected (1 or 0).",
      "gauge",
      [`shbs_pg_listener_connected ${pgListener.connected ? 1 : 0}`],
    );
    pushMetricBlock(
      lines,
      "shbs_pg_listener_disconnects_total",
      "Total PostgreSQL LISTEN client disconnections.",
      "counter",
      [
        `shbs_pg_listener_disconnects_total ${formatNumber(pgListener.disconnectCount)}`,
      ],
    );
    pushMetricBlock(
      lines,
      "shbs_pg_listener_reconnect_attempts",
      "Current consecutive PostgreSQL LISTEN reconnect attempts.",
      "gauge",
      [
        `shbs_pg_listener_reconnect_attempts ${formatNumber(pgListener.reconnectAttempts)}`,
      ],
    );
    pushMetricBlock(
      lines,
      "shbs_pg_listener_disconnected_seconds",
      "Seconds elapsed since the PostgreSQL LISTEN client disconnected (0 when connected).",
      "gauge",
      [
        `shbs_pg_listener_disconnected_seconds ${formatNumber(pgListener.disconnectedSeconds)}`,
      ],
    );
  }

  // 6. Live worker gauges
  const workers = registry.workersProvider?.();
  if (workers?.length) {
    pushMetricBlock(
      lines,
      "shbs_worker_consecutive_failures",
      "Current consecutive tick failures per background worker.",
      "gauge",
      workers.map(
        (w) =>
          `shbs_worker_consecutive_failures{worker="${escapeLabelValue(w.name)}"} ${formatNumber(w.consecutiveFailures)}`,
      ),
    );
    pushMetricBlock(
      lines,
      "shbs_worker_in_flight",
      "Whether a background worker currently has an active tick in flight (1 or 0).",
      "gauge",
      workers.map(
        (w) =>
          `shbs_worker_in_flight{worker="${escapeLabelValue(w.name)}"} ${w.inFlight ? 1 : 0}`,
      ),
    );
    pushMetricBlock(
      lines,
      "shbs_worker_degraded",
      "Whether a background worker is currently degraded (1 or 0).",
      "gauge",
      workers.map(
        (w) =>
          `shbs_worker_degraded{worker="${escapeLabelValue(w.name)}"} ${w.degraded ? 1 : 0}`,
      ),
    );
    pushMetricBlock(
      lines,
      "shbs_worker_last_success_timestamp_seconds",
      "Unix timestamp in seconds of the last successful tick per worker (0 if none).",
      "gauge",
      workers.map(
        (w) =>
          `shbs_worker_last_success_timestamp_seconds{worker="${escapeLabelValue(w.name)}"} ${formatNumber(w.lastSuccessAt ? Math.floor(w.lastSuccessAt / 1000) : 0)}`,
      ),
    );
  }

  // 7. Cached queue backlog gauges
  const queues = registry.queueBacklog;
  if (queues?.available) {
    const itemSamples: string[] = [];
    const ageSamples: string[] = [];
    if (queues.emailDelivery) {
      itemSamples.push(
        `shbs_queue_backlog_items{queue="email_delivery",state="pending"} ${formatNumber(queues.emailDelivery.pending)}`,
        `shbs_queue_backlog_items{queue="email_delivery",state="failed"} ${formatNumber(queues.emailDelivery.failed)}`,
        `shbs_queue_backlog_items{queue="email_delivery",state="uncertain"} ${formatNumber(queues.emailDelivery.uncertain)}`,
      );
      ageSamples.push(
        `shbs_queue_oldest_pending_seconds{queue="email_delivery"} ${formatNumber(queues.emailDelivery.oldestPendingSeconds)}`,
      );
    }
    if (queues.sessionNotice) {
      itemSamples.push(
        `shbs_queue_backlog_items{queue="session_notice",state="pending"} ${formatNumber(queues.sessionNotice.pending)}`,
        `shbs_queue_backlog_items{queue="session_notice",state="failed"} ${formatNumber(queues.sessionNotice.failed)}`,
        `shbs_queue_backlog_items{queue="session_notice",state="blocked"} ${formatNumber(queues.sessionNotice.blocked)}`,
      );
      ageSamples.push(
        `shbs_queue_oldest_pending_seconds{queue="session_notice"} ${formatNumber(queues.sessionNotice.oldestPendingSeconds)}`,
      );
    }
    if (queues.studentSignupNotice) {
      itemSamples.push(
        `shbs_queue_backlog_items{queue="student_signup_notice",state="pending"} ${formatNumber(queues.studentSignupNotice.pending)}`,
        `shbs_queue_backlog_items{queue="student_signup_notice",state="failed"} ${formatNumber(queues.studentSignupNotice.failed)}`,
      );
      ageSamples.push(
        `shbs_queue_oldest_pending_seconds{queue="student_signup_notice"} ${formatNumber(queues.studentSignupNotice.oldestPendingSeconds)}`,
      );
    }
    if (queues.scheduledProgramRefresh) {
      itemSamples.push(
        `shbs_queue_backlog_items{queue="scheduled_program_refresh",state="due"} ${formatNumber(queues.scheduledProgramRefresh.due)}`,
        `shbs_queue_backlog_items{queue="scheduled_program_refresh",state="blocked"} ${formatNumber(queues.scheduledProgramRefresh.blocked)}`,
        `shbs_queue_backlog_items{queue="scheduled_program_refresh",state="failed"} ${formatNumber(queues.scheduledProgramRefresh.failed)}`,
      );
      ageSamples.push(
        `shbs_queue_oldest_pending_seconds{queue="scheduled_program_refresh"} ${formatNumber(queues.scheduledProgramRefresh.oldestDueSeconds)}`,
      );
    }
    pushMetricBlock(
      lines,
      "shbs_queue_backlog_items",
      "Number of items in durable operational queues by state.",
      "gauge",
      itemSamples,
    );
    pushMetricBlock(
      lines,
      "shbs_queue_oldest_pending_seconds",
      "Age in seconds of the oldest pending/due item in each durable queue.",
      "gauge",
      ageSamples,
    );
  }

  // 8. Node.js runtime metrics
  const mem = process.memoryUsage();
  pushMetricBlock(
    lines,
    "shbs_nodejs_memory_bytes",
    "Node.js process memory usage in bytes.",
    "gauge",
    [
      `shbs_nodejs_memory_bytes{type="rss"} ${formatNumber(mem.rss)}`,
      `shbs_nodejs_memory_bytes{type="heapTotal"} ${formatNumber(mem.heapTotal)}`,
      `shbs_nodejs_memory_bytes{type="heapUsed"} ${formatNumber(mem.heapUsed)}`,
      `shbs_nodejs_memory_bytes{type="external"} ${formatNumber(mem.external)}`,
    ],
  );
  pushMetricBlock(
    lines,
    "shbs_process_uptime_seconds",
    "Node.js process uptime in seconds.",
    "gauge",
    [`shbs_process_uptime_seconds ${formatNumber(process.uptime())}`],
  );

  const lag = getEventLoopLagSnapshot();
  if (lag.enabled) {
    pushMetricBlock(
      lines,
      "shbs_nodejs_eventloop_lag_seconds",
      "Node.js event loop delay in seconds.",
      "gauge",
      [
        `shbs_nodejs_eventloop_lag_seconds{quantile="mean"} ${formatNumber(lag.meanMs / 1000)}`,
        `shbs_nodejs_eventloop_lag_seconds{quantile="p50"} ${formatNumber(lag.p50Ms / 1000)}`,
        `shbs_nodejs_eventloop_lag_seconds{quantile="p95"} ${formatNumber(lag.p95Ms / 1000)}`,
        `shbs_nodejs_eventloop_lag_seconds{quantile="p99"} ${formatNumber(lag.p99Ms / 1000)}`,
        `shbs_nodejs_eventloop_lag_seconds{quantile="max"} ${formatNumber(lag.maxMs / 1000)}`,
      ],
    );
  }

  return `${lines.join("\n")}\n`;
}

/** Reset all metric series, cardinality sets, and runtime monitor for clean unit tests. */
export function resetObservabilityForTest(): void {
  const registry = getRegistry();
  stopEventLoopMonitor();
  registry.counters.clear();
  registry.gauges.clear();
  registry.histograms.clear();
  registry.seenTrpcPaths.clear();
  registry.dbPoolErrorsTotal = 0;
  registry.queueBacklog = null;
  ensureCoreMetrics(registry);
}
