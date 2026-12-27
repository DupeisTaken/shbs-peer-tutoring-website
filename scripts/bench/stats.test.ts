import assert from "node:assert/strict";
import test from "node:test";
import {
  buildTrpcBatchUrl,
  computeLinearSlopePerMinute,
  evaluateBenchThresholds,
  parsePromMetricValue,
  percentileSorted,
  summarizeLatencies,
} from "./stats";

void test("percentileSorted and summarizeLatencies compute nearest-rank percentiles cleanly", () => {
  assert.equal(percentileSorted([], 50), 0);
  assert.equal(percentileSorted([10], 99), 10);
  const samples = Array.from({ length: 100 }, (_, i) => i + 1);
  const summary = summarizeLatencies(samples, {
    okCount: 100,
    errorCount: 0,
    statusCounts: { "200": 100 },
    durationMs: 2000,
  });
  assert.equal(summary.minMs, 1);
  assert.equal(summary.p50Ms, 50);
  assert.equal(summary.p95Ms, 95);
  assert.equal(summary.p99Ms, 99);
  assert.equal(summary.maxMs, 100);
  assert.equal(summary.meanMs, 50.5);
  assert.equal(summary.rps, 50);
});

void test("computeLinearSlopePerMinute computes exact MiB/min growth rate", () => {
  assert.equal(computeLinearSlopePerMinute([]), 0);
  assert.equal(computeLinearSlopePerMinute([{ elapsedSec: 0, value: 100 }]), 0);
  // +6 MiB over 120 seconds => +3 MiB/min
  const slope = computeLinearSlopePerMinute([
    { elapsedSec: 0, value: 100 },
    { elapsedSec: 60, value: 103 },
    { elapsedSec: 120, value: 106 },
  ]);
  assert.equal(slope, 3);
});

void test("buildTrpcBatchUrl encodes SuperJSON undefined and JSON inputs", () => {
  const url = buildTrpcBatchUrl("http://127.0.0.1:3001/", [
    { path: "program.features" },
    { path: "tutee.surveyPolicy", input: { locale: "en" } },
  ]);
  const parsed = new URL(url);
  assert.equal(
    parsed.pathname,
    "/api/trpc/program.features,tutee.surveyPolicy",
  );
  assert.equal(parsed.searchParams.get("batch"), "1");
  const decoded = JSON.parse(
    parsed.searchParams.get("input") ?? "{}",
  ) as Record<string, unknown>;
  assert.deepEqual(decoded, {
    "0": { json: null, meta: { values: ["undefined"] } },
    "1": { json: { locale: "en" } },
  });
});

void test("parsePromMetricValue extracts labelled and unlabelled metrics", () => {
  const body = [
    "# HELP shbs_sse_active_streams active streams",
    "# TYPE shbs_sse_active_streams gauge",
    "shbs_sse_active_streams 100",
    'shbs_db_pool_connections{state="active"} 7',
    'shbs_db_pool_connections{state="max"} 15',
  ].join("\n");
  assert.equal(parsePromMetricValue(body, "shbs_sse_active_streams"), 100);
  assert.equal(
    parsePromMetricValue(body, "shbs_db_pool_connections", { state: "active" }),
    7,
  );
  assert.equal(
    parsePromMetricValue(body, "shbs_db_pool_connections", {
      state: "waiting",
    }),
    null,
  );
});

void test("evaluateBenchThresholds flags listener leaks and pool cap violations", () => {
  const checks = evaluateBenchThresholds({
    workloads: [
      {
        name: "ssr-home",
        category: "ssr-public",
        method: "GET",
        path: "/",
        concurrency: 8,
        measuredRequests: 20,
        warmupRequests: 5,
        latency: summarizeLatencies([10, 12, 15], {
          okCount: 20,
          errorCount: 0,
          statusCounts: { "200": 20 },
          durationMs: 100,
        }),
        sql: {
          available: true,
          totalCalls: 40,
          totalExecTimeMs: 12,
          totalRows: 40,
          queriesPerRequest: 2,
          topQueries: [],
        },
      },
    ],
    sseSoak: {
      targetClients: 100,
      connectedClients: 100,
      connectDurationMs: 500,
      activeStreamsReported: 100,
      activeUsersReported: 100,
      lockDagAssertEnabled: true,
      lockDagViolationsDetected: 0,
      fanoutWaves: [
        {
          wave: 1,
          expectedClients: 100,
          deliveredClients: 100,
          deliveryRate: 1,
          latency: summarizeLatencies([160], {
            okCount: 100,
            errorCount: 0,
            statusCounts: { "200": 100 },
            durationMs: 200,
          }),
        },
      ],
      mutationFanoutWaves: [
        {
          wave: 1,
          mutationPath: "admin.createRoom",
          mutationStatus: 200,
          mutationLatencyMs: 22,
          expectedClients: 100,
          deliveredClients: 100,
          deliveryRate: 1,
          latency: summarizeLatencies([165], {
            okCount: 100,
            errorCount: 0,
            statusCounts: { "200": 100 },
            durationMs: 220,
          }),
        },
      ],
      reconnectWaves: [
        {
          wave: 1,
          cycledClients: 30,
          reconnectedOk: 30,
          failedReconnects: 0,
          activeStreamsAfter: 100,
          durationMs: 400,
        },
      ],
      pgDropResync: {
        terminatedBackends: 1,
        reconnected: true,
        reconnectDurationMs: 1200,
        disconnectCountBefore: 0,
        disconnectCountAfter: 1,
        expectedClients: 100,
        resyncReceivedClients: 100,
        resyncDeliveryRate: 1,
      },
      soak: {
        durationSeconds: 120,
        sampleIntervalSeconds: 5,
        samples: [],
        backgroundRequestsSent: 500,
        backgroundRequestErrors: 0,
        backgroundMutationsSent: 60,
        backgroundMutationErrors: 0,
        backgroundFanoutsSent: 10,
        warmupRssMiB: 210,
        endRssMiB: 225,
        peakRssMiB: 240,
        rssDeltaMiB: 15,
        rssSlopeMiBPerMin: 2.1,
        warmupHeapUsedMiB: 90,
        endHeapUsedMiB: 94,
        peakHeapUsedMiB: 110,
        heapUsedDeltaMiB: 4,
        heapUsedSlopeMiBPerMin: 1.2,
        maxEventLoopP95Ms: 18,
        peakDbPoolTotal: 12,
        peakDbPoolActive: 5,
        peakDbPoolWaiting: 0,
        dbPoolErrorsTotal: 0,
        postDrainSseActiveStreams: 2,
        postDrainSseActiveUsers: 2,
        postDrainRssMiB: 220,
        postDrainHeapUsedMiB: 91,
      },
    },
    chaos: {
      coldStartBurst: {
        configuredPoolMax: 15,
        postgresMaxConnections: 40,
        burstRequests: 40,
        okCount: 40,
        errorCount: 0,
        statusCounts: { "200": 40 },
        latency: summarizeLatencies([25], {
          okCount: 40,
          errorCount: 0,
          statusCounts: { "200": 40 },
          durationMs: 200,
        }),
        peakAppConnections: 16,
        peakListenerConnections: 1,
        peakTotalDatabaseConnections: 18,
        finalPoolMetrics: {
          total: 15,
          active: 0,
          idle: 15,
          waiting: 0,
          max: 15,
          errorsTotal: 0,
        },
      },
      sigtermDrain: {
        mode: "docker-linux-standalone",
        openSseBeforeSignal: 20,
        sseClosedWithinMs: 250,
        sseAllClosed: true,
        inFlightRequestsFired: 8,
        inFlightOutstandingAtSignal: 0,
        inFlightRequestsCompletedOk: 8,
        inFlightRequestsFailed: 0,
        healthStatusDuringDrain: 503,
        internalStatusDuringDrain: 503,
        exitCode: 143,
        exitSignal: null,
        drainDurationMs: 1200,
        gracefulLogObserved: true,
        shutdownLogs: [],
      },
      backupRecovery: null,
    },
  });

  const leakCheck = checks.find((c) => c.id === "sse.zero-listener-leak");
  assert.equal(leakCheck?.passed, false);
  const poolCheck = checks.find((c) => c.id === "chaos.cold-start-db-pool-cap");
  assert.equal(poolCheck?.passed, false);
  const sigtermCheck = checks.find(
    (c) => c.id === "chaos.sigterm-graceful-drain",
  );
  assert.equal(sigtermCheck?.passed, false);
  const soakCheck = checks.find((c) => c.id === "soak.bounded-memory");
  assert.equal(soakCheck?.passed, true);
});

void test("evaluateBenchThresholds distinguishes short-soak delta bounds from full-soak slope bounds", () => {
  const baseSoak = {
    sampleIntervalSeconds: 5,
    samples: [],
    backgroundRequestsSent: 200,
    backgroundRequestErrors: 0,
    backgroundMutationsSent: 20,
    backgroundMutationErrors: 0,
    backgroundFanoutsSent: 4,
    warmupRssMiB: 500,
    endRssMiB: 520,
    peakRssMiB: 530,
    rssDeltaMiB: 20,
    rssSlopeMiBPerMin: 40,
    warmupHeapUsedMiB: 200,
    endHeapUsedMiB: 280,
    peakHeapUsedMiB: 290,
    heapUsedDeltaMiB: 80,
    heapUsedSlopeMiBPerMin: 160,
    maxEventLoopP95Ms: 25,
    peakDbPoolTotal: 10,
    peakDbPoolActive: 4,
    peakDbPoolWaiting: 0,
    dbPoolErrorsTotal: 0,
    postDrainSseActiveStreams: 0,
    postDrainSseActiveUsers: 0,
    postDrainRssMiB: 515,
    postDrainHeapUsedMiB: 220,
  };
  const makeReport = (
    durationSeconds: number,
    overrides: Partial<typeof baseSoak> = {},
  ) => ({
    workloads: [],
    sseSoak: {
      targetClients: 40,
      connectedClients: 40,
      connectDurationMs: 120,
      activeStreamsReported: 40,
      activeUsersReported: 40,
      lockDagAssertEnabled: true,
      lockDagViolationsDetected: 0,
      fanoutWaves: [],
      mutationFanoutWaves: [],
      reconnectWaves: [],
      pgDropResync: {
        terminatedBackends: 1,
        reconnected: true,
        reconnectDurationMs: 1000,
        disconnectCountBefore: 0,
        disconnectCountAfter: 1,
        expectedClients: 40,
        resyncReceivedClients: 40,
        resyncDeliveryRate: 1,
      },
      soak: { ...baseSoak, durationSeconds, ...overrides },
    },
    chaos: { coldStartBurst: null, sigtermDrain: null, backupRecovery: null },
  });

  // Short (<60s) soak tolerates noisy extrapolated OLS slopes when deltas stay bounded.
  const shortOk = evaluateBenchThresholds(makeReport(30)).find(
    (c) => c.id === "soak.bounded-memory",
  );
  assert.equal(shortOk?.passed, true);

  // Short (<60s) soak still rejects unbounded RSS delta.
  const shortLeak = evaluateBenchThresholds(
    makeReport(30, { rssDeltaMiB: 150 }),
  ).find((c) => c.id === "soak.bounded-memory");
  assert.equal(shortLeak?.passed, false);

  // Full (>=60s) soak enforces strict OLS slope limits when heap/RSS actually grow.
  const fullSlopeFail = evaluateBenchThresholds(makeReport(120)).find(
    (c) => c.id === "soak.bounded-memory",
  );
  assert.equal(fullSlopeFail?.passed, false);

  // Full (>=60s) soak allows GC-sawtooth positive heap OLS slope only when net
  // heap delta is flat/negative (<=20 MiB) AND RSS slope stays bounded (<=15 MiB/min).
  const fullSawtoothOk = evaluateBenchThresholds(
    makeReport(150, {
      rssSlopeMiBPerMin: 8.5,
      rssDeltaMiB: 18,
      heapUsedDeltaMiB: -5,
      heapUsedSlopeMiBPerMin: 20,
    }),
  ).find((c) => c.id === "soak.bounded-memory");
  assert.equal(fullSawtoothOk?.passed, true);
});

void test("evaluateBenchThresholds validates Lock-DAG, DB microbenches, and operator DR roundtrip", () => {
  const checks = evaluateBenchThresholds({
    workloads: [],
    dbMicrobenches: [
      {
        name: "db-allocate-slot-cohort",
        measuredIterations: 20,
        warmupIterations: 4,
        cohortPairings: 12,
        cohortGroups: 1,
        lockDagAssertEnabled: true,
        lockDagViolations: 1,
        latency: summarizeLatencies([15], {
          okCount: 19,
          errorCount: 1,
          statusCounts: { ok: 19, lock_dag_violation: 1 },
          durationMs: 300,
        }),
        sql: {
          available: true,
          totalCalls: 140,
          totalExecTimeMs: 25,
          totalRows: 200,
          queriesPerRequest: 7,
          topQueries: [],
        },
      },
    ],
    lockDagViolationsTotal: 1,
    sseSoak: null,
    chaos: {
      coldStartBurst: null,
      sigtermDrain: null,
      backupRecovery: {
        mode: "docker-compose-live",
        backupDurationMs: 2000,
        backupArchiveBytes: 500_000,
        backupArchiveSha256Verified: true,
        backupStatusPromVerified: true,
        restoreRehearsalDurationMs: 5000,
        restoreStatusOk: true,
        appliedMigrations: 184,
        coreTables: 3,
        totalTables: 168,
        disposableDbCleanedUp: true,
        ageEncryptionTested: false,
        operatorRecovery: {
          mode: "docker-pg16-live",
          planDurationMs: 200,
          stageDurationMs: 4000,
          reconcilePlanDurationMs: 300,
          reconcileApplyDurationMs: 500,
          totalDurationMs: 5000,
          stageState: "SEALED_STAGING_ONLY",
          reconcileState: "SECURITY_RECONCILED_SEALED",
          accountsReconciled: 158,
          accountsQuarantined: 0,
          targetSealedAfter: true,
          restoredPasswordsRemaining: 0,
          sourceEvidenceSha256Verified: true,
          maintenanceCleanedUp: true,
        },
      },
    },
  });

  assert.equal(
    checks.find((c) => c.id === "db-microbench.zero-errors")?.passed,
    false,
  );
  assert.equal(
    checks.find((c) => c.id === "lock-dag.zero-violations")?.passed,
    false,
  );
  assert.equal(
    checks.find((c) => c.id === "chaos.operator-site-reconcile-dr")?.passed,
    true,
  );
});
