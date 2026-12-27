#!/usr/bin/env tsx
/**
 * Repeatable Live Load, Soak & Chaos Benchmark Harness for shbs-peer-tutoring-website.
 *
 * Boots an isolated PostgreSQL 16 Docker container (`shbs_bench_test`, with
 * `pg_stat_statements`), runs real Prisma migrations + demo seed + school-scale
 * seed, spawns a real production `next start` server, and executes:
 *   1. Concurrent HTTP/SSR/tRPC/REST latency + real PostgreSQL query counts
 *   2. 100-client concurrent SSE fanout + reconnect/jitter + PG drop/resync +
 *      multi-minute RSS/heap memory soak
 *   3. Chaos & lifecycle checks: cold-start DB connection pool cap burst,
 *      mid-flight POSIX SIGTERM graceful drain, and unmodified `scripts/backup.sh`
 *      + `scripts/restore-rehearsal.sh` timing.
 *
 * Usage:
 *   npm run bench:live
 *   npm run bench:live -- --quick
 *   npm run bench:live -- --soak-seconds 180 --sse-clients 100 --output outputs/bench/report.json
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import {
  runBackupAndRestoreRehearsal,
  runColdStartConnectionBurst,
  runSigtermGracefulDrainCheck,
} from "./chaos-lifecycle";
import { runAllocateSlotCohortBenchmark } from "./db-microbench";
import { runHttpAndTrpcWorkloads } from "./load-http-trpc";
import {
  BENCH_PG_MAX_CONNECTIONS,
  startIsolatedPostgres16,
  type IsolatedPgInstance,
} from "./pg-docker";
import { BENCH_PASSWORD, seedBenchmarkScaleData } from "./seed-scale";
import {
  detectLockDagViolations,
  startProductionNextServer,
  type RunningNextServer,
} from "./server-process";
import { runSseFanoutAndMemorySoak } from "./sse-soak";
import { evaluateBenchThresholds, roundMetric } from "./stats";
import type { LiveBenchReport } from "./types";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);

interface CliOptions {
  soakSeconds: number;
  sseClients: number;
  concurrency: number;
  requestsPerWorkload: number;
  databasePoolMax: number;
  pgPort?: number;
  serverPort?: number;
  quick: boolean;
  skipBackup: boolean;
  skipSigterm: boolean;
  skipColdStart: boolean;
  skipSseSoak: boolean;
  outputPath: string;
}

function parseCliArgs(argv: readonly string[]): CliOptions {
  const quick = argv.includes("--quick");
  const getValue = (flag: string): string | undefined => {
    const idx = argv.indexOf(flag);
    if (idx === -1) return undefined;
    const next = argv[idx + 1];
    if (!next || next.startsWith("--")) {
      throw new Error(`Missing value for ${flag}`);
    }
    return next;
  };
  const parsePosInt = (flag: string, fallback: number, min = 1): number => {
    const raw = getValue(flag);
    if (!raw) return fallback;
    if (!/^\d+$/.test(raw)) {
      throw new Error(`${flag} must be a positive integer (got "${raw}")`);
    }
    const parsed = Number.parseInt(raw, 10);
    if (!Number.isSafeInteger(parsed) || parsed < min) {
      throw new Error(`${flag} must be an integer >= ${min} (got "${raw}")`);
    }
    return parsed;
  };

  const timestamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const defaultOut = path.join(
    REPO_ROOT,
    "outputs",
    "bench",
    `live-bench-${timestamp}.json`,
  );

  const parseOptionalPort = (flag: string): number | undefined => {
    const raw = getValue(flag);
    if (!raw) return undefined;
    if (!/^\d+$/.test(raw)) {
      throw new Error(`${flag} must be a valid TCP port (got "${raw}")`);
    }
    const parsed = Number.parseInt(raw, 10);
    if (!Number.isSafeInteger(parsed) || parsed < 1024 || parsed > 65535) {
      throw new Error(
        `${flag} must be an integer between 1024 and 65535 (got "${raw}")`,
      );
    }
    return parsed;
  };

  return {
    soakSeconds: parsePosInt("--soak-seconds", quick ? 30 : 150, 15),
    sseClients: parsePosInt("--sse-clients", quick ? 40 : 100, 10),
    concurrency: parsePosInt("--concurrency", quick ? 8 : 12, 1),
    requestsPerWorkload: parsePosInt("--requests", quick ? 24 : 60, 4),
    databasePoolMax: parsePosInt("--pool-max", 15, 1),
    pgPort: parseOptionalPort("--pg-port"),
    serverPort: parseOptionalPort("--server-port"),
    quick,
    skipBackup: argv.includes("--skip-backup"),
    skipSigterm: argv.includes("--skip-sigterm"),
    skipColdStart: argv.includes("--skip-cold-start"),
    skipSseSoak: argv.includes("--skip-sse-soak"),
    outputPath: path.resolve(REPO_ROOT, getValue("--output") ?? defaultOut),
  };
}

function runGit(args: string[]): string {
  try {
    return execFileSync("git", args, {
      cwd: REPO_ROOT,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return "unknown";
  }
}

function runPrismaMigrateAndSeed(databaseUrl: string): void {
  const prismaCli = path.join(
    REPO_ROOT,
    "node_modules",
    "prisma",
    "build",
    "index.js",
  );
  const tsxCli = path.join(REPO_ROOT, "node_modules", "tsx", "dist", "cli.mjs");
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    DATABASE_URL: databaseUrl,
    NODE_ENV: "development",
    SHBS_DEMO_SEED: "1",
    AUTH_SECRET:
      process.env.AUTH_SECRET ??
      "bench-seed-ephemeral-secret-at-least-32-characters",
  };

  console.info("[bench] Running prisma migrate deploy on isolated PG16 DB...");
  execFileSync(process.execPath, [prismaCli, "migrate", "deploy"], {
    cwd: REPO_ROOT,
    env,
    stdio: "inherit",
  });

  console.info("[bench] Running prisma/seed.ts (base demo dataset)...");
  execFileSync(
    process.execPath,
    [tsxCli, "--conditions=react-server", "prisma/seed.ts"],
    {
      cwd: REPO_ROOT,
      env,
      stdio: "inherit",
    },
  );
}

function printSummaryTable(report: LiveBenchReport): void {
  console.info("\n=== LIVE BENCHMARK SUMMARY ===");
  console.info(
    `Status: ${report.status} | Duration: ${Math.round(report.totalDurationMs / 1000)}s | Git: ${report.gitRevision.slice(0, 9)} (${report.gitBranch})`,
  );
  console.info(
    `Dataset: ${report.scaleSeed.totalUsers} users, ${report.scaleSeed.totalTutors} tutors, ${report.scaleSeed.totalTutees} tutees, ${report.scaleSeed.totalPairings} pairings, ${report.scaleSeed.totalSessions} sessions`,
  );

  console.info("\n-- HTTP / SSR / tRPC Workloads --");
  for (const w of report.workloads) {
    console.info(
      `  ${w.name.padEnd(34)} p50=${String(w.latency.p50Ms).padStart(6)}ms  p95=${String(w.latency.p95Ms).padStart(6)}ms  p99=${String(w.latency.p99Ms).padStart(6)}ms  rps=${String(w.latency.rps).padStart(6)}  sql/req=${String(w.sql.queriesPerRequest).padStart(5)}  err=${w.latency.errorCount}`,
    );
  }

  if (report.dbMicrobenches.length > 0) {
    console.info("\n-- Real-PG16 Direct DB Microbenchmarks --");
    for (const m of report.dbMicrobenches) {
      console.info(
        `  ${m.name.padEnd(34)} p50=${String(m.latency.p50Ms).padStart(6)}ms  p95=${String(m.latency.p95Ms).padStart(6)}ms  p99=${String(m.latency.p99Ms).padStart(6)}ms  sql/call=${String(m.sql.queriesPerRequest).padStart(5)}  pairings=${m.cohortPairings} groups=${m.cohortGroups} err=${m.latency.errorCount} lockDagViol=${m.lockDagViolations}`,
      );
    }
  }

  if (report.sseSoak) {
    const sse = report.sseSoak;
    console.info("\n-- SSE Fanout & Mutation Memory Soak --");
    console.info(
      `  Connected: ${sse.connectedClients}/${sse.targetClients} in ${sse.connectDurationMs}ms (server reported ${sse.activeStreamsReported} streams / ${sse.activeUsersReported} users, SHBS_LOCK_DAG_ASSERT=${sse.lockDagAssertEnabled ? "1" : "0"}, violations=${sse.lockDagViolationsDetected})`,
    );
    for (const wave of sse.fanoutWaves) {
      console.info(
        `  PG NOTIFY wave ${wave.wave}: ${wave.deliveredClients}/${wave.expectedClients} delivered | p50=${wave.latency.p50Ms}ms p95=${wave.latency.p95Ms}ms p99=${wave.latency.p99Ms}ms max=${wave.latency.maxMs}ms`,
      );
    }
    for (const wave of sse.mutationFanoutWaves) {
      console.info(
        `  Auth mutation wave ${wave.wave} (${wave.mutationPath}, HTTP ${wave.mutationStatus}, ${wave.mutationLatencyMs}ms): ${wave.deliveredClients}/${wave.expectedClients} delivered | p50=${wave.latency.p50Ms}ms p95=${wave.latency.p95Ms}ms max=${wave.latency.maxMs}ms`,
      );
    }
    console.info(
      `  PG drop/resync: reconnected=${sse.pgDropResync.reconnected} in ${sse.pgDropResync.reconnectDurationMs}ms, resync=${sse.pgDropResync.resyncReceivedClients}/${sse.pgDropResync.expectedClients}`,
    );
    console.info(
      `  Soak (${sse.soak.durationSeconds}s): reqs=${sse.soak.backgroundRequestsSent} (err=${sse.soak.backgroundRequestErrors}), mutations=${sse.soak.backgroundMutationsSent} (err=${sse.soak.backgroundMutationErrors}), RSS ${sse.soak.warmupRssMiB}->${sse.soak.endRssMiB} MiB (peak ${sse.soak.peakRssMiB}, slope ${sse.soak.rssSlopeMiBPerMin} MiB/min), heapUsed ${sse.soak.warmupHeapUsedMiB}->${sse.soak.endHeapUsedMiB} MiB (slope ${sse.soak.heapUsedSlopeMiBPerMin} MiB/min), EL p95 max=${sse.soak.maxEventLoopP95Ms}ms, pool peak=${sse.soak.peakDbPoolTotal} (active=${sse.soak.peakDbPoolActive}, wait=${sse.soak.peakDbPoolWaiting}, err=${sse.soak.dbPoolErrorsTotal}), post-drain SSE=${sse.soak.postDrainSseActiveStreams}`,
    );
  }

  console.info("\n-- Chaos & Lifecycle Checks --");
  if (report.chaos.coldStartBurst) {
    const c = report.chaos.coldStartBurst;
    console.info(
      `  Cold-start burst (${c.burstRequests} reqs): ok=${c.okCount} err=${c.errorCount} p95=${c.latency.p95Ms}ms | peak PG conns: shbs-web=${c.peakAppConnections}/${c.configuredPoolMax}, listener=${c.peakListenerConnections}, total=${c.peakTotalDatabaseConnections}/${c.postgresMaxConnections}`,
    );
  }
  if (report.chaos.sigtermDrain) {
    const s = report.chaos.sigtermDrain;
    console.info(
      `  SIGTERM drain (${s.mode}): health=${s.healthStatusDuringDrain}, sseClosed=${s.sseClosedWithinMs}ms, inFlight=${s.inFlightRequestsCompletedOk}/${s.inFlightRequestsFired}, exitCode=${s.exitCode}, drainMs=${s.drainDurationMs}, gracefulLog=${s.gracefulLogObserved}`,
    );
  }
  if (report.chaos.backupRecovery) {
    const b = report.chaos.backupRecovery;
    console.info(
      `  Backup/Restore (${b.mode}): backup=${b.backupDurationMs}ms (${b.backupArchiveBytes} bytes), restore=${b.restoreRehearsalDurationMs}ms, RESTORE_OK=${b.restoreStatusOk}, migrations=${b.appliedMigrations}, tables=${b.totalTables}, cleaned=${b.disposableDbCleanedUp}, age=${b.ageEncryptionTested ? `ok(${b.ageRestoreStatusOk})` : `skipped(${b.ageEncryptionSkipReason ?? "unavailable"})`}`,
    );
    if (b.operatorRecovery) {
      const o = b.operatorRecovery;
      console.info(
        `  Operator DR (${o.mode}): plan=${o.planDurationMs}ms stage=${o.stageDurationMs}ms (${o.stageState}) reconcilePlan=${o.reconcilePlanDurationMs}ms reconcileApply=${o.reconcileApplyDurationMs}ms (${o.reconcileState}), accounts=${o.accountsReconciled}, pwRemaining=${o.restoredPasswordsRemaining}, sealed=${o.targetSealedAfter}, cleaned=${o.maintenanceCleanedUp}`,
      );
    }
  }

  console.info("\n-- Threshold Checks --");
  for (const check of report.checks) {
    console.info(
      `  [${check.passed ? "PASS" : "FAIL"}] ${check.id}: ${check.detail}`,
    );
  }
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  if (!existsSync(path.join(REPO_ROOT, ".next", "BUILD_ID"))) {
    throw new Error(
      "Missing production build (.next/BUILD_ID). Run `npm run build` before `npm run bench:live`.",
    );
  }

  const startedAtIso = new Date().toISOString();
  const totalStart = performance.now();
  const runId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;

  let pg: IsolatedPgInstance | null = null;
  let mainServer: RunningNextServer | null = null;
  const activeCleanups = new Set<() => Promise<void>>();
  const registerCleanup = (fn: () => Promise<void>) => {
    activeCleanups.add(fn);
    return () => {
      activeCleanups.delete(fn);
    };
  };

  let signalHandling = false;
  const handleSignal = (signal: NodeJS.Signals) => {
    if (signalHandling) return;
    signalHandling = true;
    void (async () => {
      // Tear down in LIFO order so child containers attached to pg.networkName
      // stop before `docker compose down -v` removes the network.
      for (const fn of [...activeCleanups].reverse()) {
        await fn().catch(() => undefined);
      }
      await mainServer?.stop().catch(() => undefined);
      await pg?.cleanup().catch(() => undefined);
      process.exit(signal === "SIGTERM" ? 143 : 130);
    })();
  };
  process.on("SIGINT", handleSignal);
  process.on("SIGTERM", handleSignal);

  try {
    console.info(
      `[bench] Starting isolated PostgreSQL 16 container (runId=${runId})...`,
    );
    pg = await startIsolatedPostgres16({
      repoRoot: REPO_ROOT,
      runId,
      port: opts.pgPort,
      maxConnections: BENCH_PG_MAX_CONNECTIONS,
      registerCleanup,
    });
    console.info(
      `[bench] PG16 ready on 127.0.0.1:${pg.port}/${pg.databaseName} (max_connections=${pg.maxConnections}).`,
    );

    runPrismaMigrateAndSeed(pg.databaseUrl);

    console.info(
      `[bench] Seeding school-scale dataset + ${opts.sseClients} SSE bench users...`,
    );
    const scaleSeed = await seedBenchmarkScaleData({
      databaseUrl: pg.databaseUrl,
      sseUserCount: opts.sseClients,
    });
    console.info(
      `[bench] Scale seed complete in ${scaleSeed.durationMs}ms (${scaleSeed.totalUsers} users, ${scaleSeed.totalPairings} pairings, ${scaleSeed.totalSessions} sessions).`,
    );

    // Phase 1: Cold-start DB connection burst on a fresh production server.
    let coldStartBurst = null;
    if (!opts.skipColdStart) {
      console.info(
        "[bench] Running Phase 1: Cold-start DB connection count burst...",
      );
      coldStartBurst = await runColdStartConnectionBurst({
        repoRoot: REPO_ROOT,
        pg,
        databasePoolMax: opts.databasePoolMax,
        adminCredentials: { identifier: "admin", password: BENCH_PASSWORD },
        adminCredentialsPool: [
          { identifier: "admin", password: BENCH_PASSWORD },
          { identifier: "manager@example.test", password: BENCH_PASSWORD },
          { identifier: "chair@example.test", password: BENCH_PASSWORD },
        ],
        registerCleanup,
      });
    }

    // Phase 2: Main production `next start` server for HTTP/SSR/tRPC + SSE soak.
    console.info(
      "[bench] Booting production `next start` server for load + SSE soak...",
    );
    mainServer = await startProductionNextServer({
      repoRoot: REPO_ROOT,
      databaseUrl: pg.databaseUrl,
      port: opts.serverPort,
      databasePoolMax: opts.databasePoolMax,
      lockDagAssert: true,
      registerCleanup,
    });
    const mainServerPort = mainServer.port;
    console.info(
      `[bench] Production server ready at ${mainServer.baseUrl} (SHBS_LOCK_DAG_ASSERT=1)`,
    );

    // Let initial startup worker sweeps (e.g. session-planning publication for
    // newly seeded pairings) finish completely so pg_stat_statements captures
    // request SQL cleanly without background worker noise.
    const settleDeadline = Date.now() + 30_000;
    while (Date.now() < settleDeadline) {
      const [st, dirtyRes] = await Promise.all([
        mainServer.fetchStatus(),
        pg.pool.query<{ cnt: string }>(
          'SELECT count(*)::text AS cnt FROM public."SchedulingDirtyEvent" WHERE "publicationPending" = true',
        ),
      ]);
      const anyWorkerInFlight = Object.values(st.workers).some(
        (w) => w.inFlight,
      );
      const dirtyPending = Number.parseInt(dirtyRes.rows[0]?.cnt ?? "0", 10);
      const spWorker = st.workers.session_planning;
      const spSettled =
        !spWorker || (spWorker.lastSuccessAt !== null && !spWorker.inFlight);
      if (!anyWorkerInFlight && spSettled && dirtyPending === 0 && st.uptimeSeconds >= 3) {
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }

    const [
      adminCookie,
      managerCookie,
      chairCookie,
      tutorCookie,
      carolCookie,
      studentCookie,
      frankCookie,
      translatorCookie,
    ] = await Promise.all([
      mainServer.signIn({
        identifier: "admin",
        password: BENCH_PASSWORD,
        clientIp: "10.10.0.1",
      }),
      mainServer.signIn({
        identifier: "manager@example.test",
        password: BENCH_PASSWORD,
        clientIp: "10.10.0.2",
      }),
      mainServer.signIn({
        identifier: "chair@example.test",
        password: BENCH_PASSWORD,
        clientIp: "10.10.0.3",
      }),
      mainServer.signIn({
        identifier: "alice@example.edu",
        password: BENCH_PASSWORD,
        clientIp: "10.10.0.4",
      }),
      mainServer.signIn({
        identifier: "carol@example.edu",
        password: BENCH_PASSWORD,
        clientIp: "10.10.0.5",
      }),
      mainServer.signIn({
        identifier: "emma@example.test",
        password: BENCH_PASSWORD,
        clientIp: "10.10.0.6",
      }),
      mainServer.signIn({
        identifier: "frank@example.test",
        password: BENCH_PASSWORD,
        clientIp: "10.10.0.7",
      }),
      mainServer.signIn({
        identifier: "translator@example.test",
        password: BENCH_PASSWORD,
        clientIp: "10.10.0.8",
      }),
    ]);

    console.info(
      `[bench] Running Phase 2: Concurrent HTTP/SSR/tRPC/REST workloads (concurrency=${opts.concurrency}, requests=${opts.requestsPerWorkload})...`,
    );
    const workloads = await runHttpAndTrpcWorkloads({
      server: mainServer,
      pg,
      concurrency: opts.concurrency,
      requestsPerWorkload: opts.requestsPerWorkload,
      cookies: {
        admins: [adminCookie, managerCookie, chairCookie],
        tutors: [tutorCookie, carolCookie],
        students: [studentCookie, frankCookie],
        translator: translatorCookie,
      },
    });

    // Phase 2b: Direct real-PG16 allocateSlotCohort microbenchmark.
    console.info(
      "[bench] Running Phase 2b: Real-PG16 allocateSlotCohort cohort allocation microbenchmark...",
    );
    const allocateSlotCohortBench = await runAllocateSlotCohortBenchmark({
      pg,
      iterations: opts.quick ? 15 : 30,
      warmupIterations: 4,
    });
    const dbMicrobenches = [allocateSlotCohortBench];

    // Phase 3: 100-client concurrent SSE fanout + real authenticated mutations + reconnect/jitter + PG drop/resync + memory soak.
    let sseSoak = null;
    if (!opts.skipSseSoak) {
      console.info(
        `[bench] Authenticating ${opts.sseClients} distinct bench users for SSE fanout & ${opts.soakSeconds}s soak...`,
      );
      const selectedUsers = scaleSeed.benchUsers.slice(0, opts.sseClients);
      const sseCookies: string[] = [];
      const authBatchSize = 15;
      for (let i = 0; i < selectedUsers.length; i += authBatchSize) {
        const chunk = selectedUsers.slice(i, i + authBatchSize);
        const batchCookies = await Promise.all(
          chunk.map((u, idx) =>
            mainServer!.signIn({
              identifier: u.email,
              password: u.password,
              clientIp: `10.76.${Math.floor((i + idx) / 200)}.${((i + idx) % 200) + 1}`,
            }),
          ),
        );
        sseCookies.push(...batchCookies);
      }

      console.info(
        `[bench] Running Phase 3: ${opts.sseClients}-client SSE fanout, real auth mutations, reconnect/jitter, PG drop/resync & ${opts.soakSeconds}s RSS soak...`,
      );
      sseSoak = await runSseFanoutAndMemorySoak({
        server: mainServer,
        pg,
        sseCookies,
        adminCookie,
        adminCookies: [adminCookie, managerCookie, chairCookie],
        tutorCookie,
        soakSeconds: opts.soakSeconds,
        lockDagAssertEnabled: true,
      });
    }

    const mainServerLockDagViolations = detectLockDagViolations(
      mainServer.getLogs(),
    ).length;

    // Stop main server before SIGTERM and backup/restore checks so PG connections stay clean.
    await mainServer.stop();
    mainServer = null;

    // Phase 4: Mid-flight SIGTERM graceful drain check.
    let sigtermDrain = null;
    if (!opts.skipSigterm) {
      console.info(
        "[bench] Running Phase 4: Mid-flight SIGTERM graceful drain check...",
      );
      sigtermDrain = await runSigtermGracefulDrainCheck({
        repoRoot: REPO_ROOT,
        pg,
        databasePoolMax: opts.databasePoolMax,
        adminCredentials: { identifier: "admin", password: BENCH_PASSWORD },
        sseUsers: scaleSeed.benchUsers.slice(0, 20),
        registerCleanup,
      });
    }

    // Phase 5: Full unmodified scripts/backup.sh + scripts/restore-rehearsal.sh + operator-site/reconcile DR.
    let backupRecovery = null;
    if (!opts.skipBackup) {
      console.info(
        "[bench] Running Phase 5: Full scripts/backup.sh + scripts/restore-rehearsal.sh + operator-site/reconcile DR roundtrip...",
      );
      backupRecovery = await runBackupAndRestoreRehearsal({
        repoRoot: REPO_ROOT,
        pg,
        registerCleanup,
      });
    }

    const sigtermLockDagViolations = sigtermDrain
      ? detectLockDagViolations(sigtermDrain.shutdownLogs).length
      : 0;
    const microbenchLockDagViolations = dbMicrobenches.reduce(
      (sum, m) => sum + m.lockDagViolations,
      0,
    );
    const lockDagViolationsTotal =
      mainServerLockDagViolations +
      sigtermLockDagViolations +
      microbenchLockDagViolations;

    const checks = evaluateBenchThresholds({
      workloads,
      dbMicrobenches,
      sseSoak,
      chaos: {
        coldStartBurst,
        sigtermDrain,
        backupRecovery,
      },
      lockDagViolationsTotal,
      databasePoolMax: opts.databasePoolMax,
    });
    const status = checks.every((c) => c.passed) ? "PASS" : "FAIL";

    const report: LiveBenchReport = {
      schemaVersion: 1,
      runId,
      startedAt: startedAtIso,
      finishedAt: new Date().toISOString(),
      totalDurationMs: roundMetric(performance.now() - totalStart),
      gitRevision: runGit(["rev-parse", "HEAD"]),
      gitBranch: runGit(["branch", "--show-current"]),
      runtime: {
        node: process.version,
        platform: process.platform,
        arch: process.arch,
        cpuModel: os.cpus()[0]?.model ?? "unknown",
        logicalCpus: os.cpus().length,
        totalMemoryGiB: roundMetric(os.totalmem() / 1024 ** 3, 1),
      },
      config: {
        soakSeconds: opts.soakSeconds,
        sseClients: opts.sseClients,
        concurrency: opts.concurrency,
        requestsPerWorkload: opts.requestsPerWorkload,
        databasePoolMax: opts.databasePoolMax,
        postgresMaxConnections: pg.maxConnections,
        pgPort: pg.port,
        serverPort: mainServerPort,
        lockDagAssert: true,
        quick: opts.quick,
      },
      scaleSeed: {
        durationMs: scaleSeed.durationMs,
        benchUsers: scaleSeed.benchUsers.length,
        totalUsers: scaleSeed.totalUsers,
        totalTutors: scaleSeed.totalTutors,
        totalTutees: scaleSeed.totalTutees,
        totalPairings: scaleSeed.totalPairings,
        totalSessions: scaleSeed.totalSessions,
        totalNotifications: scaleSeed.totalNotifications,
        totalDirectMessages: scaleSeed.totalDirectMessages,
      },
      workloads,
      dbMicrobenches,
      sseSoak,
      chaos: {
        coldStartBurst,
        sigtermDrain,
        backupRecovery,
      },
      lockDagViolationsTotal,
      checks,
      status,
    };

    mkdirSync(path.dirname(opts.outputPath), { recursive: true });
    writeFileSync(
      opts.outputPath,
      `${JSON.stringify(report, null, 2)}\n`,
      "utf8",
    );
    printSummaryTable(report);
    console.info(`\n[bench] Full JSON report written to: ${opts.outputPath}`);

    if (status !== "PASS") {
      process.exitCode = 1;
    }
  } finally {
    process.removeListener("SIGINT", handleSignal);
    process.removeListener("SIGTERM", handleSignal);
    await mainServer?.stop().catch(() => undefined);
    await pg?.cleanup().catch(() => undefined);
  }
}

await main();
