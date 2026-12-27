export interface LatencySummary {
  count: number;
  okCount: number;
  errorCount: number;
  statusCounts: Record<string, number>;
  minMs: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  maxMs: number;
  meanMs: number;
  durationMs: number;
  rps: number;
}

export interface PgStatementTopQuery {
  query: string;
  calls: number;
  totalExecTimeMs: number;
  meanExecTimeMs: number;
  rows: number;
}

export interface PgStatementsSnapshot {
  available: boolean;
  totalCalls: number;
  totalExecTimeMs: number;
  totalRows: number;
  queriesPerRequest: number;
  topQueries: PgStatementTopQuery[];
}

export interface WorkloadResult {
  name: string;
  category:
    | "ssr-public"
    | "ssr-auth"
    | "trpc-batch"
    | "rest-live"
    | "backpressure";
  method: "GET";
  path: string;
  concurrency: number;
  measuredRequests: number;
  warmupRequests: number;
  latency: LatencySummary;
  sql: PgStatementsSnapshot;
  notes?: string;
}

export interface DbMicrobenchResult {
  name: string;
  measuredIterations: number;
  warmupIterations: number;
  cohortPairings: number;
  cohortGroups: number;
  lockDagAssertEnabled: boolean;
  lockDagViolations: number;
  latency: LatencySummary;
  sql: PgStatementsSnapshot;
  notes?: string;
}

export interface SseFanoutWaveResult {
  wave: number;
  expectedClients: number;
  deliveredClients: number;
  deliveryRate: number;
  latency: LatencySummary;
}

export interface SseMutationFanoutWaveResult {
  wave: number;
  mutationPath: string;
  mutationStatus: number;
  mutationLatencyMs: number;
  expectedClients: number;
  deliveredClients: number;
  deliveryRate: number;
  latency: LatencySummary;
}

export interface SseReconnectWaveResult {
  wave: number;
  cycledClients: number;
  reconnectedOk: number;
  failedReconnects: number;
  activeStreamsAfter: number;
  durationMs: number;
}

export interface PgDropResyncResult {
  terminatedBackends: number;
  reconnected: boolean;
  reconnectDurationMs: number;
  disconnectCountBefore: number;
  disconnectCountAfter: number;
  expectedClients: number;
  resyncReceivedClients: number;
  resyncDeliveryRate: number;
}

export interface MemorySoakSample {
  elapsedSec: number;
  rssMiB: number;
  heapUsedMiB: number;
  heapTotalMiB: number;
  externalMiB: number;
  eventLoopP95Ms: number;
  eventLoopMaxMs: number;
  sseActiveStreams: number;
  sseActiveUsers: number;
  dbPoolTotal: number;
  dbPoolActive: number;
  dbPoolIdle: number;
  dbPoolWaiting: number;
  dbPoolErrorsTotal: number;
}

export interface SseSoakReport {
  targetClients: number;
  connectedClients: number;
  connectDurationMs: number;
  activeStreamsReported: number;
  activeUsersReported: number;
  lockDagAssertEnabled: boolean;
  lockDagViolationsDetected: number;
  fanoutWaves: SseFanoutWaveResult[];
  mutationFanoutWaves: SseMutationFanoutWaveResult[];
  reconnectWaves: SseReconnectWaveResult[];
  pgDropResync: PgDropResyncResult;
  soak: {
    durationSeconds: number;
    sampleIntervalSeconds: number;
    samples: MemorySoakSample[];
    backgroundRequestsSent: number;
    backgroundRequestErrors: number;
    backgroundMutationsSent: number;
    backgroundMutationErrors: number;
    backgroundFanoutsSent: number;
    warmupRssMiB: number;
    endRssMiB: number;
    peakRssMiB: number;
    rssDeltaMiB: number;
    rssSlopeMiBPerMin: number;
    warmupHeapUsedMiB: number;
    endHeapUsedMiB: number;
    peakHeapUsedMiB: number;
    heapUsedDeltaMiB: number;
    heapUsedSlopeMiBPerMin: number;
    maxEventLoopP95Ms: number;
    peakDbPoolTotal: number;
    peakDbPoolActive: number;
    peakDbPoolWaiting: number;
    dbPoolErrorsTotal: number;
    postDrainSseActiveStreams: number;
    postDrainSseActiveUsers: number;
    postDrainRssMiB: number;
    postDrainHeapUsedMiB: number;
  };
}

export interface ColdStartBurstResult {
  configuredPoolMax: number;
  postgresMaxConnections: number;
  burstRequests: number;
  okCount: number;
  errorCount: number;
  statusCounts: Record<string, number>;
  latency: LatencySummary;
  peakAppConnections: number;
  peakListenerConnections: number;
  peakTotalDatabaseConnections: number;
  finalPoolMetrics: {
    total: number;
    active: number;
    idle: number;
    waiting: number;
    max: number;
    errorsTotal: number;
  } | null;
}

export interface SigtermDrainResult {
  mode: "native-posix" | "docker-linux-standalone" | "skipped";
  skipReason?: string;
  openSseBeforeSignal: number;
  sseClosedWithinMs: number | null;
  sseAllClosed: boolean;
  inFlightRequestsFired: number;
  inFlightOutstandingAtSignal: number;
  inFlightRequestsCompletedOk: number;
  inFlightRequestsFailed: number;
  healthStatusDuringDrain: number | null;
  internalStatusDuringDrain: number | null;
  exitCode: number | null;
  exitSignal: string | null;
  drainDurationMs: number;
  gracefulLogObserved: boolean;
  shutdownLogs: string[];
}

export interface OperatorRecoveryRoundtripResult {
  mode: "docker-pg16-live" | "skipped";
  skipReason?: string;
  planDurationMs: number;
  stageDurationMs: number;
  reconcilePlanDurationMs: number;
  reconcileApplyDurationMs: number;
  totalDurationMs: number;
  stageState: string | null;
  reconcileState: string | null;
  accountsReconciled: number;
  accountsQuarantined: number;
  targetSealedAfter: boolean;
  restoredPasswordsRemaining: number | null;
  sourceEvidenceSha256Verified: boolean;
  maintenanceCleanedUp: boolean;
}

export interface BackupRecoveryTimingResult {
  mode: "docker-compose-live" | "skipped";
  skipReason?: string;
  backupDurationMs: number;
  backupArchiveBytes: number;
  backupArchiveSha256Verified: boolean;
  backupStatusPromVerified: boolean;
  restoreRehearsalDurationMs: number;
  restoreStatusOk: boolean;
  appliedMigrations: number | null;
  coreTables: number | null;
  totalTables: number | null;
  disposableDbCleanedUp: boolean;
  ageEncryptionTested: boolean;
  ageEncryptionSkipReason?: string;
  ageBackupDurationMs?: number;
  ageRestoreDurationMs?: number;
  ageRestoreStatusOk?: boolean;
  operatorRecovery: OperatorRecoveryRoundtripResult | null;
}

export interface ThresholdCheck {
  id: string;
  passed: boolean;
  severity: "error" | "warn";
  detail: string;
}

export interface LiveBenchReport {
  schemaVersion: 1;
  runId: string;
  startedAt: string;
  finishedAt: string;
  totalDurationMs: number;
  gitRevision: string;
  gitBranch: string;
  runtime: {
    node: string;
    platform: NodeJS.Platform;
    arch: string;
    cpuModel: string;
    logicalCpus: number;
    totalMemoryGiB: number;
  };
  config: {
    soakSeconds: number;
    sseClients: number;
    concurrency: number;
    requestsPerWorkload: number;
    databasePoolMax: number;
    postgresMaxConnections: number;
    pgPort: number;
    serverPort: number;
    lockDagAssert: boolean;
    quick: boolean;
  };
  scaleSeed: {
    durationMs: number;
    benchUsers: number;
    totalUsers: number;
    totalTutors: number;
    totalTutees: number;
    totalPairings: number;
    totalSessions: number;
    totalNotifications: number;
    totalDirectMessages?: number;
  };
  workloads: WorkloadResult[];
  dbMicrobenches: DbMicrobenchResult[];
  sseSoak: SseSoakReport | null;
  chaos: {
    coldStartBurst: ColdStartBurstResult | null;
    sigtermDrain: SigtermDrainResult | null;
    backupRecovery: BackupRecoveryTimingResult | null;
  };
  lockDagViolationsTotal: number;
  checks: ThresholdCheck[];
  status: "PASS" | "FAIL";
}

export interface InternalStatusSnapshot {
  ok: boolean;
  ready: boolean;
  degraded: boolean;
  shuttingDown: boolean;
  uptimeSeconds: number;
  dbPool: {
    configured: boolean;
    total: number;
    idle: number;
    waiting: number;
    active: number;
    max: number;
    errorsTotal: number;
  } | null;
  pgListener: {
    started: boolean;
    stopped: boolean;
    connected: boolean;
    hasConnectedOnce: boolean;
    disconnectCount: number;
    reconnectAttempts: number;
    publishErrors: number;
    subscriberErrors: number;
  };
  workers: Record<
    string,
    {
      consecutiveFailures: number;
      inFlight: boolean;
      degraded: boolean;
      lastSuccessAt: number | null;
    }
  >;
  sse: {
    activeStreams: number;
    activeUsers: number;
    maxGlobalStreams: number;
    maxStreamsPerUser: number;
    rejections: {
      globalCap: number;
      userCap: number;
    };
  };
  ingress: {
    authInFlight: number;
    publicInFlight: number;
    authMax: number;
    publicMax: number;
  };
  runtime: {
    memoryBytes: {
      rss: number;
      heapTotal: number;
      heapUsed: number;
      external: number;
    };
    eventLoopLagMs: {
      enabled: boolean;
      meanMs: number;
      p50Ms: number;
      p95Ms: number;
      p99Ms: number;
      maxMs: number;
    };
  };
}
