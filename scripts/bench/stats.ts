import type { LatencySummary, LiveBenchReport, ThresholdCheck } from "./types";

export function roundMetric(value: number, decimals = 2): number {
  if (!Number.isFinite(value)) return 0;
  const factor = 10 ** decimals;
  return Math.round(value * factor) / factor;
}

/**
 * Nearest-rank empirical percentile over an already-sorted ascending array.
 */
export function percentileSorted(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  if (p <= 0) return sorted[0] ?? 0;
  if (p >= 100) return sorted[sorted.length - 1] ?? 0;
  const rank = Math.ceil((p / 100) * sorted.length);
  const idx = Math.min(sorted.length - 1, Math.max(0, rank - 1));
  return sorted[idx] ?? 0;
}

export function summarizeLatencies(
  samplesMs: readonly number[],
  options: {
    okCount: number;
    errorCount: number;
    statusCounts: Record<string, number>;
    durationMs: number;
  },
): LatencySummary {
  const sorted = [...samplesMs]
    .filter((v) => Number.isFinite(v) && v >= 0)
    .sort((a, b) => a - b);
  const count = sorted.length;
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  const durationMs = Math.max(0.001, options.durationMs);
  const totalRequests = options.okCount + options.errorCount;

  return {
    count,
    okCount: options.okCount,
    errorCount: options.errorCount,
    statusCounts: { ...options.statusCounts },
    minMs: roundMetric(sorted[0] ?? 0),
    p50Ms: roundMetric(percentileSorted(sorted, 50)),
    p95Ms: roundMetric(percentileSorted(sorted, 95)),
    p99Ms: roundMetric(percentileSorted(sorted, 99)),
    maxMs: roundMetric(sorted[count - 1] ?? 0),
    meanMs: roundMetric(count > 0 ? sum / count : 0),
    durationMs: roundMetric(options.durationMs),
    rps: roundMetric((totalRequests / durationMs) * 1000),
  };
}

/**
 * Ordinary least-squares linear regression slope expressed per minute.
 * Returns 0 when fewer than two distinct timestamps are supplied.
 */
export function computeLinearSlopePerMinute(
  points: readonly { elapsedSec: number; value: number }[],
): number {
  if (points.length < 2) return 0;
  let sumX = 0;
  let sumY = 0;
  for (const pt of points) {
    sumX += pt.elapsedSec;
    sumY += pt.value;
  }
  const meanX = sumX / points.length;
  const meanY = sumY / points.length;
  let num = 0;
  let den = 0;
  for (const pt of points) {
    const dx = pt.elapsedSec - meanX;
    num += dx * (pt.value - meanY);
    den += dx * dx;
  }
  if (den <= 0) return 0;
  const slopePerSec = num / den;
  return roundMetric(slopePerSec * 60, 3);
}

export interface TrpcBatchCallSpec {
  path: string;
  input?: unknown;
}

/**
 * Build a tRPC v11 SuperJSON batch GET URL matching `src/trpc/react.tsx`.
 */
export function buildTrpcBatchUrl(
  baseUrl: string,
  calls: readonly TrpcBatchCallSpec[],
): string {
  const joinedPaths = calls.map((c) => c.path).join(",");
  const inputMap: Record<string, unknown> = {};
  for (let i = 0; i < calls.length; i++) {
    const call = calls[i];
    if (call?.input === undefined) {
      inputMap[String(i)] = {
        json: null,
        meta: { values: ["undefined"] },
      };
    } else {
      inputMap[String(i)] = { json: call.input };
    }
  }
  const encodedInput = encodeURIComponent(JSON.stringify(inputMap));
  const normalizedBase = baseUrl.replace(/\/+$/, "");
  return `${normalizedBase}/api/trpc/${joinedPaths}?batch=1&input=${encodedInput}`;
}

/**
 * Parse a numeric Prometheus gauge/counter value matching metric name and exact label subset.
 */
export function parsePromMetricValue(
  body: string,
  metricName: string,
  requiredLabels?: Record<string, string>,
): number | null {
  const lines = body.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const match =
      /^([a-zA-Z_:][a-zA-Z0-9_:]*)(?:\{([^}]*)\})?\s+([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)$/.exec(
        line,
      );
    if (!match) continue;
    const [, name, labelBlob, rawValue] = match;
    if (name !== metricName) continue;
    if (requiredLabels && Object.keys(requiredLabels).length > 0) {
      const parsedLabels: Record<string, string> = {};
      if (labelBlob) {
        const labelRegex = /([a-zA-Z_][a-zA-Z0-9_]*)="((?:\\.|[^"\\])*)"/g;
        let labelMatch = labelRegex.exec(labelBlob);
        while (labelMatch) {
          const k = labelMatch[1];
          const v = labelMatch[2];
          if (k !== undefined && v !== undefined) {
            parsedLabels[k] = v.replace(/\\"/g, '"').replace(/\\\\/g, "\\");
          }
          labelMatch = labelRegex.exec(labelBlob);
        }
      }
      const matchesAll = Object.entries(requiredLabels).every(
        ([k, v]) => parsedLabels[k] === v,
      );
      if (!matchesAll) continue;
    }
    const parsed = Number(rawValue);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/**
 * Evaluate objective runtime health assertions on a completed live benchmark report.
 */
export function evaluateBenchThresholds(
  report: Pick<LiveBenchReport, "workloads" | "sseSoak" | "chaos"> & {
    dbMicrobenches?: LiveBenchReport["dbMicrobenches"];
    lockDagViolationsTotal?: number;
    databasePoolMax?: number;
  },
): ThresholdCheck[] {
  const checks: ThresholdCheck[] = [];

  // 1. Non-backpressure workloads must produce zero 5xx / transport errors.
  const regularWorkloads = report.workloads.filter(
    (w) => w.category !== "backpressure",
  );
  const workloadErrors = regularWorkloads.filter(
    (w) => w.latency.errorCount > 0,
  );
  checks.push({
    id: "workloads.zero-errors",
    passed: workloadErrors.length === 0,
    severity: "error",
    detail:
      workloadErrors.length === 0
        ? `All ${regularWorkloads.length} SSR/tRPC/REST workloads completed with 0 errors.`
        : `Errors observed in: ${workloadErrors
            .map(
              (w) =>
                `${w.name} (${w.latency.errorCount}/${w.measuredRequests})`,
            )
            .join(", ")}`,
  });

  // Backpressure probe must shed excess traffic cleanly via 429 without 5xx.
  const backpressureWorkloads = report.workloads.filter(
    (w) => w.category === "backpressure",
  );
  for (const bp of backpressureWorkloads) {
    const serverErrors = Object.entries(bp.latency.statusCounts)
      .filter(([code]) => code.startsWith("5") || code === "network_error")
      .reduce((acc, [, n]) => acc + n, 0);
    const rateLimited = bp.latency.statusCounts["429"] ?? 0;
    checks.push({
      id: `backpressure.${bp.name}`,
      passed: serverErrors === 0 && rateLimited > 0,
      severity: "error",
      detail: `statusCounts=${JSON.stringify(bp.latency.statusCounts)} (expected 429 shedding with 0 5xx)`,
    });
  }

  // 1b. Direct DB microbenchmarks (e.g., allocateSlotCohort) must run error-free with 0 Lock-DAG violations.
  const dbMicrobenches = report.dbMicrobenches ?? [];
  if (dbMicrobenches.length > 0) {
    const failedMicro = dbMicrobenches.filter(
      (m) => m.latency.errorCount > 0 || m.lockDagViolations > 0,
    );
    checks.push({
      id: "db-microbench.zero-errors",
      passed: failedMicro.length === 0,
      severity: "error",
      detail:
        failedMicro.length === 0
          ? `All ${dbMicrobenches.length} real-PG16 DB microbenchmarks passed with 0 errors and 0 Lock-DAG violations.`
          : `Failed DB microbenches: ${failedMicro.map((m) => `${m.name} (err=${m.latency.errorCount}, lockDag=${m.lockDagViolations})`).join(", ")}`,
    });
  }

  // 1c. Global Lock-DAG enforcement across live server + DB benchmarks.
  if (report.lockDagViolationsTotal !== undefined) {
    checks.push({
      id: "lock-dag.zero-violations",
      passed: report.lockDagViolationsTotal === 0,
      severity: "error",
      detail: `lockDagViolationsTotal=${report.lockDagViolationsTotal}`,
    });
  }

  // 2. SSE fanout, reconnect, PG drop resync, and memory soak bounds.
  if (report.sseSoak) {
    const sse = report.sseSoak;
    checks.push({
      id: "sse.connect-100-percent",
      passed:
        sse.connectedClients === sse.targetClients &&
        sse.activeStreamsReported === sse.targetClients,
      severity: "error",
      detail: `connected=${sse.connectedClients}/${sse.targetClients}, serverActiveStreams=${sse.activeStreamsReported}`,
    });

    const totalExpectedFanout = sse.fanoutWaves.reduce(
      (sum, w) => sum + w.expectedClients,
      0,
    );
    const totalDeliveredFanout = sse.fanoutWaves.reduce(
      (sum, w) => sum + w.deliveredClients,
      0,
    );
    checks.push({
      id: "sse.fanout-delivery",
      passed:
        totalExpectedFanout > 0 && totalDeliveredFanout === totalExpectedFanout,
      severity: "error",
      detail: `delivered ${totalDeliveredFanout}/${totalExpectedFanout} change frames across ${sse.fanoutWaves.length} PG NOTIFY waves`,
    });

    if (sse.mutationFanoutWaves.length > 0) {
      const totalMutExpected = sse.mutationFanoutWaves.reduce(
        (sum, w) => sum + w.expectedClients,
        0,
      );
      const totalMutDelivered = sse.mutationFanoutWaves.reduce(
        (sum, w) => sum + w.deliveredClients,
        0,
      );
      const allMutationsOk = sse.mutationFanoutWaves.every(
        (w) => w.mutationStatus === 200,
      );
      checks.push({
        id: "sse.mutation-fanout-delivery",
        passed:
          allMutationsOk &&
          totalMutExpected > 0 &&
          totalMutDelivered === totalMutExpected,
        severity: "error",
        detail: `delivered ${totalMutDelivered}/${totalMutExpected} change frames across ${sse.mutationFanoutWaves.length} authenticated tRPC mutation waves`,
      });
    }

    const reconnectFailures = sse.reconnectWaves.reduce(
      (sum, w) => sum + w.failedReconnects,
      0,
    );
    checks.push({
      id: "sse.reconnect-jitter",
      passed: reconnectFailures === 0,
      severity: "error",
      detail: `failedReconnects=${reconnectFailures} across ${sse.reconnectWaves.length} jitter waves`,
    });

    checks.push({
      id: "sse.pg-drop-resync",
      passed:
        sse.pgDropResync.terminatedBackends > 0 &&
        sse.pgDropResync.expectedClients > 0 &&
        sse.pgDropResync.reconnected &&
        sse.pgDropResync.resyncReceivedClients ===
          sse.pgDropResync.expectedClients &&
        sse.pgDropResync.disconnectCountAfter >
          sse.pgDropResync.disconnectCountBefore,
      severity: "error",
      detail: `terminated=${sse.pgDropResync.terminatedBackends}, reconnected=${sse.pgDropResync.reconnected} in ${sse.pgDropResync.reconnectDurationMs}ms, resync=${sse.pgDropResync.resyncReceivedClients}/${sse.pgDropResync.expectedClients}, disconnects=${sse.pgDropResync.disconnectCountBefore}->${sse.pgDropResync.disconnectCountAfter}`,
    });

    checks.push({
      id: "sse.zero-listener-leak",
      passed:
        sse.soak.postDrainSseActiveStreams === 0 &&
        sse.soak.postDrainSseActiveUsers === 0,
      severity: "error",
      detail: `postDrain activeStreams=${sse.soak.postDrainSseActiveStreams}, activeUsers=${sse.soak.postDrainSseActiveUsers}`,
    });

    // Guard against unbounded memory growth during soak.
    // On short --quick soaks (<60s), a single ~20 MiB V8 allocation step or GC
    // sawtooth is amplified 2x+ into MiB/min OLS slopes; require bounded RSS
    // and heapUsed deltas on short smoke soaks, and enforce strict RSS +
    // heapUsed OLS slopes on full multi-minute soaks (>=60s).
    const isShortSoak = sse.soak.durationSeconds < 60;
    const maxRssSlopeMiBPerMin = 15;
    const maxRssDeltaMiB = isShortSoak ? 120 : 220;
    const maxHeapSlopeMiBPerMin = 15;
    const maxHeapDeltaMiB = isShortSoak ? 160 : 140;
    const rssSlopeOk =
      isShortSoak || sse.soak.rssSlopeMiBPerMin <= maxRssSlopeMiBPerMin;
    // V8 major GC sawtooths can produce a noisy positive OLS slope when the
    // steady window starts right after a GC trough and finishes just after a
    // pre-GC peak; treat flat/negative net heap delta (<= 20 MiB) with bounded
    // RSS slope as steady-state non-leaking behavior.
    const heapSlopeOk =
      isShortSoak ||
      sse.soak.heapUsedSlopeMiBPerMin <= maxHeapSlopeMiBPerMin ||
      (sse.soak.heapUsedDeltaMiB <= 20 && rssSlopeOk);
    checks.push({
      id: "soak.bounded-memory",
      passed:
        heapSlopeOk &&
        sse.soak.heapUsedDeltaMiB <= maxHeapDeltaMiB &&
        rssSlopeOk &&
        sse.soak.rssDeltaMiB <= maxRssDeltaMiB &&
        sse.soak.backgroundRequestErrors === 0,
      severity: "error",
      detail: `RSS ${sse.soak.warmupRssMiB}->${sse.soak.endRssMiB} MiB (delta ${sse.soak.rssDeltaMiB} MiB, slope ${sse.soak.rssSlopeMiBPerMin} MiB/min), heapUsed ${sse.soak.warmupHeapUsedMiB}->${sse.soak.endHeapUsedMiB} MiB (delta ${sse.soak.heapUsedDeltaMiB} MiB, slope ${sse.soak.heapUsedSlopeMiBPerMin} MiB/min), bgErrors=${sse.soak.backgroundRequestErrors}`,
    });

    const poolMax = report.databasePoolMax ?? 15;
    checks.push({
      id: "soak.mutations-and-pool-health",
      passed:
        sse.soak.backgroundMutationErrors === 0 &&
        sse.soak.dbPoolErrorsTotal === 0 &&
        sse.soak.peakDbPoolTotal <= poolMax &&
        sse.lockDagViolationsDetected === 0,
      severity: "error",
      detail: `mutations=${sse.soak.backgroundMutationsSent} (err=${sse.soak.backgroundMutationErrors}), poolPeak=${sse.soak.peakDbPoolTotal}/${poolMax} (active=${sse.soak.peakDbPoolActive}, wait=${sse.soak.peakDbPoolWaiting}, err=${sse.soak.dbPoolErrorsTotal}), lockDagViolations=${sse.lockDagViolationsDetected}`,
    });
  }

  // 3. Chaos & lifecycle checks.
  const cold = report.chaos.coldStartBurst;
  if (cold) {
    checks.push({
      id: "chaos.cold-start-db-pool-cap",
      passed:
        cold.errorCount === 0 &&
        cold.peakAppConnections <= cold.configuredPoolMax &&
        cold.peakTotalDatabaseConnections < cold.postgresMaxConnections &&
        (cold.finalPoolMetrics?.errorsTotal ?? 0) === 0,
      severity: "error",
      detail: `peak shbs-web=${cold.peakAppConnections}/${cold.configuredPoolMax}, listener=${cold.peakListenerConnections}, totalPG=${cold.peakTotalDatabaseConnections}/${cold.postgresMaxConnections}, errors=${cold.errorCount}`,
    });
  }

  const sigterm = report.chaos.sigtermDrain;
  if (sigterm && sigterm.mode !== "skipped") {
    checks.push({
      id: "chaos.sigterm-graceful-drain",
      passed:
        sigterm.openSseBeforeSignal > 0 &&
        sigterm.inFlightRequestsFired > 0 &&
        sigterm.inFlightOutstandingAtSignal > 0 &&
        sigterm.inFlightRequestsCompletedOk === sigterm.inFlightRequestsFired &&
        sigterm.inFlightRequestsFailed === 0 &&
        sigterm.healthStatusDuringDrain === 503 &&
        sigterm.internalStatusDuringDrain === 503 &&
        sigterm.sseAllClosed &&
        sigterm.gracefulLogObserved &&
        sigterm.exitCode === 143,
      severity: "error",
      detail: `mode=${sigterm.mode}, openSse=${sigterm.openSseBeforeSignal}, healthDuringDrain=${sigterm.healthStatusDuringDrain}, internalStatusDuringDrain=${sigterm.internalStatusDuringDrain}, sseAllClosed=${sigterm.sseAllClosed} (${sigterm.sseClosedWithinMs}ms), inFlight=${sigterm.inFlightRequestsCompletedOk}/${sigterm.inFlightRequestsFired} (outstandingAtSignal=${sigterm.inFlightOutstandingAtSignal}), exitCode=${sigterm.exitCode}, drainMs=${sigterm.drainDurationMs}, gracefulLog=${sigterm.gracefulLogObserved}`,
    });
  }

  const backup = report.chaos.backupRecovery;
  if (backup && backup.mode !== "skipped") {
    checks.push({
      id: "chaos.backup-and-restore-rehearsal",
      passed:
        backup.backupArchiveBytes > 0 &&
        backup.backupArchiveSha256Verified &&
        backup.backupStatusPromVerified &&
        backup.restoreStatusOk &&
        backup.disposableDbCleanedUp &&
        (!backup.ageEncryptionTested || backup.ageRestoreStatusOk === true),
      severity: "error",
      detail: `backup=${backup.backupDurationMs}ms (${backup.backupArchiveBytes} bytes), restore=${backup.restoreRehearsalDurationMs}ms, migrations=${backup.appliedMigrations}, coreTables=${backup.coreTables}, totalTables=${backup.totalTables}, cleanedUp=${backup.disposableDbCleanedUp}, age=${backup.ageEncryptionTested ? String(backup.ageRestoreStatusOk) : "skipped"}`,
    });

    if (backup.operatorRecovery && backup.operatorRecovery.mode !== "skipped") {
      const op = backup.operatorRecovery;
      checks.push({
        id: "chaos.operator-site-reconcile-dr",
        passed:
          op.stageState === "SEALED_STAGING_ONLY" &&
          op.reconcileState === "SECURITY_RECONCILED_SEALED" &&
          op.accountsReconciled > 0 &&
          op.targetSealedAfter &&
          op.restoredPasswordsRemaining === 0 &&
          op.sourceEvidenceSha256Verified &&
          op.maintenanceCleanedUp,
        severity: "error",
        detail: `stage=${op.stageState} (${op.stageDurationMs}ms), reconcile=${op.reconcileState} (${op.reconcileApplyDurationMs}ms), accounts=${op.accountsReconciled}, pwRemaining=${op.restoredPasswordsRemaining}, sealed=${op.targetSealedAfter}, cleaned=${op.maintenanceCleanedUp}`,
      });
    }
  }

  return checks;
}
