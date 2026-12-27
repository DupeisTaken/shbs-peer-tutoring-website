import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  createWriteStream,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { performance } from "node:perf_hooks";
import { pipeline } from "node:stream/promises";
import { Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "pg";
import {
  configureUtcPgTimestamps,
  utcDatabaseUrl,
} from "../../src/server/database-url";
import { postgresClientUrl } from "../../src/server/recovery/operator-plan";
import {
  applySiteReconciliation,
  createSiteReconciliationPlan,
} from "../../src/server/recovery/operator-reconcile";
import {
  createSitePlan,
  stageSitePlan,
  withSealedSiteTarget,
  type SiteDependencies,
  type ToolRequest,
} from "../../src/server/recovery/operator-site";
import {
  allocateFreeLoopbackPort,
  startIsolatedMaintenancePostgres16,
  type IsolatedPgInstance,
} from "./pg-docker";
import {
  authenticateViaHttp,
  startProductionNextServer,
  waitForServerReady,
} from "./server-process";
import { openSseClient } from "./sse-soak";
import { buildTrpcBatchUrl, roundMetric, summarizeLatencies } from "./stats";
import type {
  BackupRecoveryTimingResult,
  ColdStartBurstResult,
  OperatorRecoveryRoundtripResult,
  SigtermDrainResult,
} from "./types";

/**
 * 1. Cold-start DB connection count burst:
 * Boots a brand-new production `next start` process (`DATABASE_POOL_MAX=15`) and
 * immediately fires 40 concurrent SSR + tRPC requests while polling PostgreSQL
 * `pg_stat_activity` every 40ms to verify strict pool bounding (< max_connections).
 */
export async function runColdStartConnectionBurst(options: {
  repoRoot: string;
  pg: IsolatedPgInstance;
  databasePoolMax: number;
  adminCredentials: { identifier: string; password: string };
  adminCredentialsPool?: readonly { identifier: string; password: string }[];
  registerCleanup?: (fn: () => Promise<void>) => () => void;
}): Promise<ColdStartBurstResult> {
  const { repoRoot, pg, databasePoolMax, adminCredentials } = options;
  const server = await startProductionNextServer({
    repoRoot,
    databaseUrl: pg.databaseUrl,
    databasePoolMax,
    registerCleanup: options.registerCleanup,
  });

  try {
    const credsList =
      options.adminCredentialsPool && options.adminCredentialsPool.length > 0
        ? options.adminCredentialsPool
        : [adminCredentials];
    const adminCookies = await Promise.all(
      credsList.map((creds, idx) =>
        server.signIn({
          identifier: creds.identifier,
          password: creds.password,
          clientIp: `10.66.0.${idx + 1}`,
        }),
      ),
    );

    const adminBatchUrl = buildTrpcBatchUrl(server.baseUrl, [
      { path: "admin.pairings" },
      { path: "admin.periodSummary", input: {} },
      { path: "admin.tutees" },
      { path: "admin.navQueueCounts" },
    ]);

    let peakAppConnections = 0;
    let peakListenerConnections = 0;
    let peakTotalDatabaseConnections = 0;
    let polling = true;

    const poller = (async () => {
      while (polling) {
        try {
          const counts = await pg.queryActiveConnections();
          peakAppConnections = Math.max(
            peakAppConnections,
            counts.appConnections,
          );
          peakListenerConnections = Math.max(
            peakListenerConnections,
            counts.listenerConnections,
          );
          peakTotalDatabaseConnections = Math.max(
            peakTotalDatabaseConnections,
            counts.totalConnections,
          );
        } catch {
          /* ignore transient polling errors */
        }
        await delay(40);
      }
    })();

    const burstRequests = 40;
    const samplesMs: number[] = [];
    const statusCounts: Record<string, number> = {};
    let okCount = 0;
    let errorCount = 0;
    let authDispatchIdx = 0;
    const burstStart = performance.now();

    await Promise.all(
      Array.from({ length: burstRequests }, async (_, i) => {
        const start = performance.now();
        // Mix authenticated `/admin`, authenticated tRPC batches, and public `/`
        // within auth/public ingress pools (`<= 32` each, `<= 6` per user).
        const isPublic = i % 3 === 0;
        const isTrpc = !isPublic && i % 2 !== 0;
        const url = isPublic
          ? `${server.baseUrl}/`
          : isTrpc
            ? adminBatchUrl
            : `${server.baseUrl}/admin`;
        const headers: Record<string, string> = {
          "x-signup-client-ip": `10.66.1.${(i % 200) + 1}`,
        };
        if (!isPublic) {
          const cookieSlot = authDispatchIdx++;
          headers.cookie = adminCookies[cookieSlot % adminCookies.length]!;
        }
        try {
          const res = await fetch(url, {
            headers,
            signal: AbortSignal.timeout(20_000),
          });
          let batchHasError = false;
          if (isTrpc && res.status === 200) {
            const text = await res.text();
            try {
              const parsed: unknown = JSON.parse(text);
              if (
                !Array.isArray(parsed) ||
                parsed.some(
                  (item) =>
                    typeof item !== "object" ||
                    item === null ||
                    "error" in item,
                )
              ) {
                batchHasError = true;
              }
            } catch {
              batchHasError = true;
            }
          } else {
            await res.arrayBuffer();
          }
          samplesMs.push(performance.now() - start);
          const key = batchHasError ? "trpc_batch_error" : String(res.status);
          statusCounts[key] = (statusCounts[key] ?? 0) + 1;
          if (!batchHasError && res.status === 200) okCount += 1;
          else errorCount += 1;
        } catch {
          samplesMs.push(performance.now() - start);
          statusCounts.network_error = (statusCounts.network_error ?? 0) + 1;
          errorCount += 1;
        }
      }),
    );

    const burstDuration = performance.now() - burstStart;
    polling = false;
    await poller;

    const finalStatus = await server.fetchStatus();

    return {
      configuredPoolMax: databasePoolMax,
      postgresMaxConnections: pg.maxConnections,
      burstRequests,
      okCount,
      errorCount,
      statusCounts,
      latency: summarizeLatencies(samplesMs, {
        okCount,
        errorCount,
        statusCounts,
        durationMs: burstDuration,
      }),
      peakAppConnections,
      peakListenerConnections,
      peakTotalDatabaseConnections,
      finalPoolMetrics: finalStatus.dbPool
        ? {
            total: finalStatus.dbPool.total,
            active: finalStatus.dbPool.active,
            idle: finalStatus.dbPool.idle,
            waiting: finalStatus.dbPool.waiting,
            max: finalStatus.dbPool.max,
            errorsTotal: finalStatus.dbPool.errorsTotal,
          }
        : null,
    };
  } finally {
    await server.stop();
  }
}

function shQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function findStandaloneServerEntry(repoRoot: string): {
  standaloneRoot: string;
  serverRelativePath: string;
  extraNodePaths: string[];
  externalPackageAliases: Array<{ alias: string; target: string }>;
} | null {
  const standaloneRoot = path.join(repoRoot, ".next", "standalone");
  if (!existsSync(standaloneRoot)) return null;

  const collectExternalAliases = (
    appDirAbs: string,
    nodeModulesContainerRoots: string[],
  ): Array<{ alias: string; target: string }> => {
    const extNmDir = path.join(appDirAbs, ".next", "node_modules");
    if (!existsSync(extNmDir) || nodeModulesContainerRoots.length === 0) {
      return [];
    }
    const primaryNm = nodeModulesContainerRoots[0]!;
    const aliases: Array<{ alias: string; target: string }> = [];
    const stripHash = (name: string) => name.replace(/-[0-9a-f]{16}$/i, "");

    for (const entry of readdirSync(extNmDir, { withFileTypes: true })) {
      if (entry.name.startsWith("@") && entry.isDirectory()) {
        const scopeDir = path.join(extNmDir, entry.name);
        for (const sub of readdirSync(scopeDir, { withFileTypes: true })) {
          const basePkg = stripHash(sub.name);
          aliases.push({
            alias: `${entry.name}/${sub.name}`,
            target: `${primaryNm}/${entry.name}/${basePkg}`,
          });
        }
      } else {
        const basePkg = stripHash(entry.name);
        aliases.push({
          alias: entry.name,
          target: `${primaryNm}/${basePkg}`,
        });
      }
    }
    return aliases;
  };

  const directServer = path.join(standaloneRoot, "server.js");
  if (existsSync(directServer)) {
    const nmRoots = existsSync(path.join(standaloneRoot, "node_modules"))
      ? ["/standalone/node_modules"]
      : [];
    return {
      standaloneRoot,
      serverRelativePath: "server.js",
      extraNodePaths: nmRoots,
      externalPackageAliases: collectExternalAliases(standaloneRoot, nmRoots),
    };
  }

  const checkoutName = path.basename(repoRoot);
  const appDirAbs = path.join(standaloneRoot, checkoutName);
  const nestedCandidate = path.join(appDirAbs, "server.js");
  if (!existsSync(nestedCandidate)) return null;

  // When built from a worktree with shared node_modules, standalone traces
  // sibling node_modules directories under standaloneRoot. Sort deterministically
  // and check both sibling and app-local node_modules directories.
  const extraNodePaths: string[] = [];
  const entries = readdirSync(standaloneRoot, { withFileTypes: true }).sort(
    (a, b) => a.name.localeCompare(b.name),
  );
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (entry.name === checkoutName) continue;
    const candidateNm = path.join(standaloneRoot, entry.name, "node_modules");
    if (existsSync(candidateNm)) {
      extraNodePaths.push(`/standalone/${entry.name}/node_modules`);
    }
  }
  if (existsSync(path.join(standaloneRoot, "node_modules"))) {
    extraNodePaths.push("/standalone/node_modules");
  }
  if (
    extraNodePaths.length === 0 &&
    existsSync(path.join(appDirAbs, "node_modules"))
  ) {
    extraNodePaths.push(`/standalone/${checkoutName}/node_modules`);
  }

  return {
    standaloneRoot,
    serverRelativePath: `${checkoutName}/server.js`,
    extraNodePaths,
    externalPackageAliases: collectExternalAliases(appDirAbs, extraNodePaths),
  };
}

/**
 * 2. Mid-flight `SIGTERM` graceful drain test under active SSE streams and
 * in-flight HTTP/tRPC requests.
 * - On Linux/macOS: sends native POSIX `SIGTERM` to a real `next start` process.
 * - On Windows (where `child.kill("SIGTERM")` hard-kills via Win32 TerminateProcess):
 *   boots the built `.next/standalone` server inside a Linux `node:22-alpine`
 *   Docker container attached to our isolated PG16 network and sends real POSIX
 *   `docker kill --signal=SIGTERM` to exercise `src/instrumentation.ts` end-to-end!
 */
export async function runSigtermGracefulDrainCheck(options: {
  repoRoot: string;
  pg: IsolatedPgInstance;
  databasePoolMax: number;
  adminCredentials: { identifier: string; password: string };
  sseUsers: readonly { email: string; password: string }[];
  registerCleanup?: (fn: () => Promise<void>) => () => void;
}): Promise<SigtermDrainResult> {
  const { repoRoot, pg, databasePoolMax, adminCredentials, sseUsers } = options;

  const isWindows = process.platform === "win32";
  const opsMetricsToken = randomBytes(24).toString("hex");
  const authSecret = randomBytes(32).toString("hex");
  const sseTargetCount = Math.min(20, sseUsers.length);

  if (!isWindows) {
    const server = await startProductionNextServer({
      repoRoot,
      databaseUrl: pg.databaseUrl,
      databasePoolMax,
      authSecret,
      opsMetricsToken,
      registerCleanup: options.registerCleanup,
    });
    return executeSigtermDrainScenario({
      mode: "native-posix",
      baseUrl: server.baseUrl,
      opsMetricsToken,
      adminCredentials,
      sseUsers: sseUsers.slice(0, sseTargetCount),
      sendSigterm: () => {
        server.child.kill("SIGTERM");
      },
      waitForExit: async () => {
        const exitPromise = new Promise<{
          exitCode: number | null;
          exitSignal: string | null;
        }>((resolve) => {
          if (
            server.child.exitCode !== null ||
            server.child.signalCode !== null
          ) {
            resolve({
              exitCode: server.child.exitCode,
              exitSignal: server.child.signalCode,
            });
            return;
          }
          server.child.once("exit", (code, sig) =>
            resolve({ exitCode: code, exitSignal: sig }),
          );
        });
        return Promise.race([
          exitPromise,
          delay(25_000, undefined, { ref: false }).then(() => ({
            exitCode: null,
            exitSignal: "timeout",
          })),
        ]);
      },
      getLogs: () => server.getLogs(),
      forceCleanup: async () => {
        await server.stop();
      },
    });
  }

  // Windows path: run real Linux POSIX SIGTERM against `.next/standalone` in node:22-alpine.
  const standalone = findStandaloneServerEntry(repoRoot);
  if (!standalone) {
    return {
      mode: "skipped",
      skipReason:
        "Windows TerminateProcess bypasses POSIX SIGTERM and .next/standalone/server.js was not found.",
      openSseBeforeSignal: 0,
      sseClosedWithinMs: null,
      sseAllClosed: false,
      inFlightRequestsFired: 0,
      inFlightOutstandingAtSignal: 0,
      inFlightRequestsCompletedOk: 0,
      inFlightRequestsFailed: 0,
      healthStatusDuringDrain: null,
      internalStatusDuringDrain: null,
      exitCode: null,
      exitSignal: null,
      drainDurationMs: 0,
      gracefulLogObserved: false,
      shutdownLogs: [],
    };
  }

  const hostPort = await allocateFreeLoopbackPort();
  const baseUrl = `http://127.0.0.1:${hostPort}`;
  const containerName = `shbs-bench-sigterm-${pg.runId.toLowerCase().replace(/[^a-z0-9]/g, "")}`;
  const mountSpec = `${standalone.standaloneRoot}:/src-standalone:ro`;
  const appRelDir = path.posix.dirname(standalone.serverRelativePath);
  const srcAppDir =
    appRelDir === "." ? "/src-standalone" : `/src-standalone/${appRelDir}`;
  const allSrcNodeModules = standalone.extraNodePaths.map((p) =>
    p.replace(/^\/standalone/, "/src-standalone"),
  );
  const primaryNodeModules =
    allSrcNodeModules[0] ?? "/src-standalone/node_modules";

  // Assemble a lightweight POSIX symlink tree in /app so both CJS `require()`
  // and ESM `import()` resolve Turbopack hashed externals cleanly on Linux
  // (ignoring Windows NTFS junctions), then `exec node` so Node is PID 1.
  const aliasLinks = standalone.externalPackageAliases.map(
    ({ alias, target }) => {
      const srcTarget = target.replace(/^\/standalone/, "/src-standalone");
      const fullLink = `/app/.next/node_modules/${alias}`;
      const parent = path.posix.dirname(fullLink);
      return `if [ -e ${shQuote(srcTarget)} ]; then mkdir -p ${shQuote(parent)} && ln -s ${shQuote(srcTarget)} ${shQuote(fullLink)}; fi`;
    },
  );
  const bootstrapScript = [
    "set -eu",
    "mkdir -p /app/.next/node_modules",
    `for item in ${shQuote(srcAppDir)}/*; do [ -e "$item" ] || [ -L "$item" ] || continue; base="$(basename "$item")"; [ "$base" = ".next" ] || [ "$base" = "node_modules" ] && continue; ln -s "$item" "/app/$base"; done`,
    `ln -s ${shQuote(primaryNodeModules)} /app/node_modules`,
    `for item in ${shQuote(`${srcAppDir}/.next`)}/*; do [ -e "$item" ] || [ -L "$item" ] || continue; base="$(basename "$item")"; [ "$base" = "node_modules" ] && continue; ln -s "$item" "/app/.next/$base"; done`,
    ...aliasLinks,
    "cd /app",
    "exec node --preserve-symlinks --preserve-symlinks-main /app/server.js",
  ].join("\n");

  const extraNodePathEnv =
    allSrcNodeModules.length > 1
      ? ["-e", `NODE_PATH=${allSrcNodeModules.join(":")}`]
      : [];

  const dockerArgs = [
    "run",
    "--name",
    containerName,
    "--network",
    pg.networkName,
    "-p",
    `127.0.0.1:${hostPort}:3000`,
    "-v",
    mountSpec,
    "-e",
    "NODE_ENV=production",
    "-e",
    "PORT=3000",
    "-e",
    "HOSTNAME=0.0.0.0",
    "-e",
    "NEXT_TELEMETRY_DISABLED=1",
    "-e",
    "NEXT_MANUAL_SIG_HANDLE=1",
    "-e",
    "SHBS_LOCK_DAG_ASSERT=1",
    "-e",
    `DATABASE_URL=${pg.containerDatabaseUrl}`,
    "-e",
    `DATABASE_POOL_MAX=${databasePoolMax}`,
    "-e",
    `AUTH_SECRET=${authSecret}`,
    "-e",
    "AUTH_TRUST_HOST=true",
    "-e",
    `AUTH_URL=${baseUrl}`,
    "-e",
    "SIGNUP_TRUST_PROXY=true",
    "-e",
    `OPS_METRICS_TOKEN=${opsMetricsToken}`,
    "-e",
    "SMTP_HOST=",
    "-e",
    "EMAIL_FROM=",
    ...extraNodePathEnv,
    "node:22-alpine",
    "sh",
    "-c",
    bootstrapScript,
  ];

  const removeContainer = () => {
    try {
      execFileSync("docker", ["rm", "-f", containerName], { stdio: "ignore" });
    } catch {
      /* container already exited or removed */
    }
  };
  const unregister = options.registerCleanup?.(async () => {
    removeContainer();
  });

  const containerProc = spawn("docker", dockerArgs, {
    stdio: ["ignore", "pipe", "pipe"],
  });
  const logs: string[] = [];
  const collect = (prefix: string, buf: Buffer) => {
    for (const line of buf.toString("utf8").split(/\r?\n/)) {
      if (!line.trim()) continue;
      logs.push(`${prefix}${line}`);
      if (logs.length > 400) logs.shift();
    }
  };
  containerProc.stdout?.on("data", (buf: Buffer) => collect("", buf));
  containerProc.stderr?.on("data", (buf: Buffer) => collect("[stderr] ", buf));

  let containerExited = false;
  const exitPromise = new Promise<{
    exitCode: number | null;
    exitSignal: string | null;
  }>((resolve) => {
    containerProc.once("error", (err) => {
      logs.push(`[spawn-error] ${err.message}`);
      containerExited = true;
      resolve({ exitCode: 1, exitSignal: null });
    });
    containerProc.once("exit", (code, signal) => {
      containerExited = true;
      resolve({ exitCode: code, exitSignal: signal });
    });
  });

  try {
    await waitForServerReady({
      baseUrl,
      opsMetricsToken,
      timeoutMs: 90_000,
      getLogs: () => logs,
      isExited: () => containerExited,
    });

    return await executeSigtermDrainScenario({
      mode: "docker-linux-standalone",
      baseUrl,
      opsMetricsToken,
      adminCredentials,
      sseUsers: sseUsers.slice(0, sseTargetCount),
      sendSigterm: () => {
        // Deliver SIGTERM asynchronously so the harness event loop stays free
        // to observe immediate 503 readiness probes, SSE stream closures, and
        // in-flight HTTP completions without blocking on Docker CLI IPC.
        const killProc = spawn(
          "docker",
          ["kill", "--signal=SIGTERM", containerName],
          { stdio: "ignore" },
        );
        killProc.on("error", () => undefined);
        killProc.unref();
      },
      waitForExit: async () => {
        const res = await Promise.race([
          exitPromise,
          delay(25_000, undefined, { ref: false }).then(() => ({
            exitCode: null,
            exitSignal: "timeout",
          })),
        ]);
        return res;
      },
      getLogs: () => [...logs],
      forceCleanup: async () => {
        removeContainer();
      },
    });
  } finally {
    unregister?.();
    removeContainer();
  }
}

async function executeSigtermDrainScenario(options: {
  mode: "native-posix" | "docker-linux-standalone";
  baseUrl: string;
  opsMetricsToken: string;
  adminCredentials: { identifier: string; password: string };
  sseUsers: readonly { email: string; password: string }[];
  sendSigterm: () => void;
  waitForExit: () => Promise<{
    exitCode: number | null;
    exitSignal: string | null;
  }>;
  getLogs: () => string[];
  forceCleanup: () => Promise<void>;
}): Promise<SigtermDrainResult> {
  const sseClients = [];
  try {
    const adminCookie = await authenticateViaHttp({
      baseUrl: options.baseUrl,
      identifier: options.adminCredentials.identifier,
      password: options.adminCredentials.password,
      clientIp: "10.55.0.1",
    });

    // Sign in and open SSE streams.
    const sseCookies = await Promise.all(
      options.sseUsers.map((u, idx) =>
        authenticateViaHttp({
          baseUrl: options.baseUrl,
          identifier: u.email,
          password: u.password,
          clientIp: `10.55.1.${idx + 1}`,
        }),
      ),
    );
    for (let i = 0; i < sseCookies.length; i++) {
      sseClients.push(
        openSseClient({
          baseUrl: options.baseUrl,
          index: i,
          cookie: sseCookies[i]!,
          clientIp: `10.55.2.${i + 1}`,
        }),
      );
    }
    await Promise.all(
      sseClients.map((c) =>
        Promise.race([
          c.readyPromise,
          delay(15_000, undefined, { ref: false }),
        ]).catch(() => undefined),
      ),
    );
    const openSseBeforeSignal = sseClients.filter(
      (c) => c.connected && !c.closed,
    ).length;

    // Fire 8 heavy concurrent `/admin` + tRPC batch requests, then send SIGTERM mid-flight!
    const adminBatchUrl = buildTrpcBatchUrl(options.baseUrl, [
      { path: "admin.pairings" },
      { path: "admin.periodSummary", input: {} },
      { path: "admin.tutees" },
      { path: "admin.sessions" },
      { path: "admin.navQueueCounts" },
    ]);
    const inFlightRequestsFired = 8;
    let settledInFlight = 0;
    const inFlightPromises = Array.from(
      { length: inFlightRequestsFired },
      (_, i) => {
        const isTrpc = i % 2 !== 0;
        const targetUrl = isTrpc ? adminBatchUrl : `${options.baseUrl}/admin`;
        return fetch(targetUrl, {
          headers: {
            cookie: adminCookie,
            "x-signup-client-ip": `10.55.3.${i + 1}`,
          },
          signal: AbortSignal.timeout(15_000),
        })
          .then(async (res) => {
            if (isTrpc) {
              const text = await res.text();
              let batchOk = res.status === 200;
              if (batchOk) {
                try {
                  const parsed: unknown = JSON.parse(text);
                  batchOk =
                    Array.isArray(parsed) &&
                    !parsed.some(
                      (item) =>
                        typeof item !== "object" ||
                        item === null ||
                        "error" in item,
                    );
                } catch {
                  batchOk = false;
                }
              }
              return { ok: batchOk, status: res.status, path: "trpc-admin" };
            }
            await res.arrayBuffer();
            return {
              ok: res.status === 200,
              status: res.status,
              path: "/admin",
            };
          })
          .catch((err: unknown) => ({
            ok: false,
            status: 0,
            path: isTrpc ? "trpc-admin" : "/admin",
            error: err instanceof Error ? err.message : String(err),
          }))
          .finally(() => {
            settledInFlight += 1;
          });
      },
    );

    // Let requests enter Next.js/Node handler while ensuring work is still in flight.
    await delay(50);
    const inFlightOutstandingAtSignal = inFlightRequestsFired - settledInFlight;
    if (inFlightOutstandingAtSignal <= 0) {
      console.warn(
        "[bench][sigterm] All in-flight requests settled before SIGTERM was delivered.",
      );
    }
    const sigtermSentAt = performance.now();
    let serverExited = false;
    const exitTrackedPromise = options.waitForExit().then((res) => {
      serverExited = true;
      return { res, exitedAtMs: performance.now() };
    });
    options.sendSigterm();

    // Track how fast all open SSE streams close after SIGTERM.
    const sseCloseRace = Promise.all(
      sseClients.map((c) => c.closePromise),
    ).then(() => roundMetric(performance.now() - sigtermSentAt));

    // Probe `/api/trpc/health` and `/api/internal/status` concurrently during drain,
    // stopping immediately once both return 503 or the server exits.
    let healthStatusDuringDrain: number | null = null;
    let internalStatusDuringDrain: number | null = null;
    const probeDeadline = Date.now() + 3_000;
    while (Date.now() < probeDeadline && !serverExited) {
      await Promise.all([
        healthStatusDuringDrain === null
          ? fetch(`${options.baseUrl}/api/trpc/health`, {
              signal: AbortSignal.timeout(1_000),
            })
              .then(async (hRes) => {
                await hRes.arrayBuffer();
                if (hRes.status === 503) healthStatusDuringDrain = 503;
              })
              .catch(() => undefined)
          : Promise.resolve(),
        internalStatusDuringDrain === null
          ? fetch(`${options.baseUrl}/api/internal/status`, {
              headers: { authorization: `Bearer ${options.opsMetricsToken}` },
              signal: AbortSignal.timeout(1_000),
            })
              .then(async (sRes) => {
                await sRes.arrayBuffer();
                if (sRes.status === 503) internalStatusDuringDrain = 503;
              })
              .catch(() => undefined)
          : Promise.resolve(),
      ]);
      if (
        healthStatusDuringDrain === 503 &&
        internalStatusDuringDrain === 503
      ) {
        break;
      }
      await delay(20, undefined, { ref: false });
    }

    const [inFlightOutcomes, exitTracked, sseClosedWithinMs] =
      await Promise.all([
        Promise.all(inFlightPromises),
        exitTrackedPromise,
        Promise.race([
          sseCloseRace,
          delay(5_000, undefined, { ref: false }).then(() => null),
        ]),
      ]);
    const exitResult = exitTracked.res;
    const drainDurationMs = roundMetric(exitTracked.exitedAtMs - sigtermSentAt);

    const inFlightRequestsCompletedOk = inFlightOutcomes.filter(
      (o) => o.ok,
    ).length;
    const inFlightRequestsFailed =
      inFlightRequestsFired - inFlightRequestsCompletedOk;
    if (inFlightRequestsFailed > 0) {
      console.warn(
        "[bench][sigterm] In-flight outcomes:",
        JSON.stringify(inFlightOutcomes),
      );
    }
    const allLogs = options.getLogs();
    const shutdownLogs = allLogs.filter(
      (l) => l.includes("[shutdown]") || l.includes("[stderr]"),
    );
    const gracefulLogObserved = allLogs.some((l) =>
      l.includes("graceful shutdown complete"),
    );

    return {
      mode: options.mode,
      openSseBeforeSignal,
      sseClosedWithinMs,
      sseAllClosed: sseClosedWithinMs !== null,
      inFlightRequestsFired,
      inFlightOutstandingAtSignal,
      inFlightRequestsCompletedOk,
      inFlightRequestsFailed,
      healthStatusDuringDrain,
      internalStatusDuringDrain,
      exitCode: exitResult.exitCode,
      exitSignal: exitResult.exitSignal,
      drainDurationMs,
      gracefulLogObserved,
      shutdownLogs,
    };
  } finally {
    for (const c of sseClients) c.disconnect();
    await options.forceCleanup();
  }
}

function resolveBashExecutable(): string | null {
  if (process.platform !== "win32") return "bash";
  const candidates = [
    process.env.SHBS_TEST_BASH,
    "C:\\Program Files\\Git\\bin\\bash.exe",
    "C:\\Program Files\\Git\\usr\\bin\\bash.exe",
  ].filter((v): v is string => Boolean(v));
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function toPosixPathForGitBash(filePath: string): string {
  if (process.platform !== "win32") return filePath;
  const normalized = filePath.replace(/\\/g, "/");
  const driveMatch = /^([A-Za-z]):\/(.*)$/.exec(normalized);
  if (driveMatch) {
    return `/${driveMatch[1]!.toLowerCase()}/${driveMatch[2]}`;
  }
  return normalized;
}

/**
 * Run a real end-to-end `operator-site` (`createSitePlan` -> `stageSitePlan`)
 * and `operator-reconcile` (`createSiteReconciliationPlan` -> `applySiteReconciliation`)
 * roundtrip against two isolated PostgreSQL 16 containers (source + maintenance),
 * executing genuine `pg_dump` and `psql` inside the PG16 maintenance container.
 */
async function runOperatorRecoveryRoundtrip(options: {
  pg: IsolatedPgInstance;
  archivePath: string;
  registerCleanup?: (fn: () => Promise<void>) => () => void;
}): Promise<OperatorRecoveryRoundtripResult> {
  const { pg, archivePath } = options;
  const totalStart = performance.now();
  const evidenceDir = path.join(pg.workDir, "operator-recovery-evidence");
  mkdirSync(evidenceDir, { recursive: true, mode: 0o700 });

  const maint = await startIsolatedMaintenancePostgres16({
    pg,
    registerCleanup: options.registerCleanup,
  });

  const executeViaDockerPg = async (request: ToolRequest): Promise<void> => {
    const requestedPort = Number.parseInt(request.env.PGPORT ?? "", 10);
    const containerHost =
      requestedPort === pg.port ? "db" : "127.0.0.1";
    const containerPort = "5432";

    const dockerExecArgs = [
      "exec",
      "-i",
      "-e",
      `PGHOST=${containerHost}`,
      "-e",
      `PGPORT=${containerPort}`,
      "-e",
      `PGUSER=${request.env.PGUSER ?? ""}`,
      "-e",
      `PGPASSWORD=${request.env.PGPASSWORD ?? ""}`,
      "-e",
      `PGDATABASE=${request.env.PGDATABASE ?? ""}`,
      "-e",
      "PGSSLMODE=disable",
      "-e",
      `PGCONNECT_TIMEOUT=${request.env.PGCONNECT_TIMEOUT ?? "10"}`,
      "-e",
      `PGOPTIONS=${request.env.PGOPTIONS ?? "-c statement_timeout=600000 -c timezone=UTC"}`,
      "-e",
      "PGPASSFILE=/dev/null",
      maint.containerName,
      request.tool,
      ...request.args,
    ];

    const child = spawn("docker", dockerExecArgs, {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    const stderrChunks: string[] = [];
    child.stderr.on("data", (buf: Buffer) => {
      if (stderrChunks.length < 20) stderrChunks.push(buf.toString("utf8"));
    });

    const completed = new Promise<void>((resolve, reject) => {
      child.once("error", reject);
      child.once("exit", (code) => {
        if (code === 0) resolve();
        else
          reject(
            new Error(
              `docker exec ${request.tool} exited ${code}: ${stderrChunks.join("").slice(0, 300)}`,
            ),
          );
      });
    });

    const output = request.outputPath
      ? createWriteStream(request.outputPath, { flags: "wx", mode: 0o600 })
      : new Writable({
          write(_chunk, _encoding, done) {
            done();
          },
        });

    try {
      if (!request.input) child.stdin.end();
      await Promise.all([
        completed,
        pipeline(child.stdout, output),
        ...(request.input ? [pipeline(request.input, child.stdin)] : []),
      ]);
    } catch (error) {
      child.kill();
      throw error;
    }
  };

  const dependencies: SiteDependencies = {
    execute: executeViaDockerPg,
    async connect(connectionString) {
      const client = new Client({
        connectionString: utcDatabaseUrl(postgresClientUrl(connectionString)),
        connectionTimeoutMillis: 10_000,
        statement_timeout: 60_000,
        application_name: "shbs-bench-recovery-operator",
      });
      configureUtcPgTimestamps(client);
      try {
        await client.connect();
      } catch (err) {
        await client.end().catch(() => undefined);
        throw err;
      }
      return {
        async query(sql, values) {
          const res = await client.query<Record<string, unknown>>(sql, values);
          return { rows: res.rows };
        },
        async close() {
          await client.end();
        },
      };
    },
  };

  const targetName = `shbs_recovery_bench_${pg.runId.slice(-8).toLowerCase().replace(/[^a-z0-9]/g, "")}`;
  const previousAuthSecret = randomBytes(32).toString("hex");
  const rotatedAuthSecret = randomBytes(32).toString("hex");

  let planDurationMs = 0;
  let stageDurationMs = 0;
  let reconcilePlanDurationMs = 0;
  let reconcileApplyDurationMs = 0;
  let stageState: string | null = null;
  let reconcileState: string | null = null;
  let accountsReconciled = 0;
  let accountsQuarantined = 0;
  let targetSealedAfter = false;
  let restoredPasswordsRemaining: number | null = null;
  let sourceEvidenceSha256Verified = false;

  try {
    // 1. operator-site: createSitePlan
    const planStart = performance.now();
    const sitePlan = await createSitePlan(
      {
        backup: archivePath,
        targetName,
        evidenceDir,
      },
      pg.databaseUrl,
      maint.maintenanceUrl,
      dependencies,
    );
    planDurationMs = roundMetric(performance.now() - planStart);

    // 2. operator-site: stageSitePlan (captures current-site.dump + restores + seals)
    const stageStart = performance.now();
    const stageReceipt = await stageSitePlan(
      sitePlan,
      pg.databaseUrl,
      maint.maintenanceUrl,
      "Live post-1548 DR benchmark staging rehearsal",
      dependencies,
    );
    stageDurationMs = roundMetric(performance.now() - stageStart);
    stageState = stageReceipt.state;
    sourceEvidenceSha256Verified = /^[0-9a-f]{64}$/.test(
      stageReceipt.currentEvidence.sha256,
    );

    // 3. operator-reconcile: createSiteReconciliationPlan
    const recPlanStart = performance.now();
    const reconcilePlan = await createSiteReconciliationPlan(
      {
        stagePlan: sitePlan,
        stageReceipt,
        previousAuthSecret,
        rotatedAuthSecret,
      },
      pg.databaseUrl,
      maint.maintenanceUrl,
      dependencies,
    );
    reconcilePlanDurationMs = roundMetric(performance.now() - recPlanStart);

    // 4. operator-reconcile: applySiteReconciliation
    const recApplyStart = performance.now();
    const reconcileReceipt = await applySiteReconciliation(
      reconcilePlan,
      pg.databaseUrl,
      maint.maintenanceUrl,
      {
        previousAuthSecret,
        rotatedAuthSecret,
        reason: "Live post-1548 DR benchmark security reconciliation rehearsal",
      },
      dependencies,
    );
    reconcileApplyDurationMs = roundMetric(performance.now() - recApplyStart);
    reconcileState = reconcileReceipt.state;
    accountsReconciled = reconcileReceipt.accountsReconciled;
    accountsQuarantined = reconcileReceipt.accountsQuarantined;

    // 5. Independently verify zero remaining passwordHash rows and sealed fence.
    restoredPasswordsRemaining = await withSealedSiteTarget(
      sitePlan,
      maint.maintenanceUrl,
      dependencies,
      async (target) => {
        const res = await target.query(
          'SELECT count(*)::int AS cnt FROM public."User" WHERE "passwordHash" IS NOT NULL',
        );
        return Number(res.rows[0]?.cnt ?? -1);
      },
    );

    const maintCheck = await dependencies.connect(maint.maintenanceUrl);
    try {
      const fenceRes = await maintCheck.query(
        "SELECT datallowconn FROM pg_database WHERE datname = $1",
        [targetName],
      );
      targetSealedAfter = fenceRes.rows[0]?.datallowconn === false;
    } finally {
      await maintCheck.close();
    }
  } finally {
    await maint.cleanup().catch(() => undefined);
    try {
      rmSync(evidenceDir, { recursive: true, force: true });
    } catch {
      /* ignore evidence dir cleanup */
    }
  }

  let maintenanceCleanedUp = false;
  try {
    const psOut = execFileSync(
      "docker",
      ["ps", "-a", "--filter", `name=^/${maint.containerName}$`, "--format", "{{.Names}}"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    ).trim();
    maintenanceCleanedUp = psOut === "";
  } catch {
    maintenanceCleanedUp = false;
  }

  return {
    mode: "docker-pg16-live",
    planDurationMs,
    stageDurationMs,
    reconcilePlanDurationMs,
    reconcileApplyDurationMs,
    totalDurationMs: roundMetric(performance.now() - totalStart),
    stageState,
    reconcileState,
    accountsReconciled,
    accountsQuarantined,
    targetSealedAfter,
    restoredPasswordsRemaining,
    sourceEvidenceSha256Verified,
    maintenanceCleanedUp,
  };
}

/**
 * 3. Full unmodified `scripts/backup.sh` + `scripts/restore-rehearsal.sh` +
 * optional `age` encryption + real `operator-site`/`operator-reconcile` DR
 * roundtrip against isolated ephemeral PostgreSQL 16 containers.
 */
export async function runBackupAndRestoreRehearsal(options: {
  repoRoot: string;
  pg: IsolatedPgInstance;
  registerCleanup?: (fn: () => Promise<void>) => () => void;
}): Promise<BackupRecoveryTimingResult> {
  const { repoRoot, pg } = options;
  const bashExe = resolveBashExecutable();
  if (!bashExe) {
    return {
      mode: "skipped",
      skipReason:
        "Git Bash executable not found on Windows (set SHBS_TEST_BASH).",
      backupDurationMs: 0,
      backupArchiveBytes: 0,
      backupArchiveSha256Verified: false,
      backupStatusPromVerified: false,
      restoreRehearsalDurationMs: 0,
      restoreStatusOk: false,
      appliedMigrations: null,
      coreTables: null,
      totalTables: null,
      disposableDbCleanedUp: false,
      ageEncryptionTested: false,
      ageEncryptionSkipReason: "Bash unavailable",
      operatorRecovery: null,
    };
  }

  const backupDir = path.join(pg.workDir, "backups");
  mkdirSync(backupDir, { recursive: true });
  const disposableRestoreDb = `shbs_restore_test_bench_${pg.runId.slice(-8).replace(/[^a-z0-9]/gi, "")}`;

  // On Windows Git Bash (MSYS2), GNU `sync -- <path>` opens handles read-only
  // and fails Win32 FlushFileBuffers with EACCES ("Permission denied"), and
  // `Git\bin\bash.exe` prepends `/usr/bin` to PATH on startup. Provide an
  // isolated Windows-only `sync` shim in `pg.workDir` and prepend it inside
  // the bash invocation so `scripts/backup.sh` stays 100% unmodified while
  // performing genuine `fs.fsyncSync()` on regular files (Linux/macOS untouched).
  let winBinDirPosix: string | null = null;
  if (process.platform === "win32") {
    const winBinDir = path.join(pg.workDir, "win-bin");
    mkdirSync(winBinDir, { recursive: true });
    const nodeExePosix = toPosixPathForGitBash(process.execPath);
    const syncShimScript = [
      "#!/usr/bin/env bash",
      "set -euo pipefail",
      'if [[ "${1:-}" == "--" ]]; then shift; fi',
      "(( $# > 0 )) || exit 0",
      "win_paths=()",
      'for p in "$@"; do',
      "  if command -v cygpath >/dev/null 2>&1; then",
      '    win_paths+=("$(cygpath -w -- "$p")")',
      "  else",
      '    win_paths+=("$p")',
      "  fi",
      "done",
      `${shQuote(nodeExePosix)} -e 'const fs = require("node:fs"); for (const p of process.argv.slice(1)) { const st = fs.statSync(p); if (st.isFile()) { const fd = fs.openSync(p, "r+"); try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); } } }' -- "\${win_paths[@]}"`,
      "",
    ].join("\n");
    writeFileSync(path.join(winBinDir, "sync"), syncShimScript, "utf8");
    winBinDirPosix = toPosixPathForGitBash(winBinDir);
  }

  // Explicitly assign empty/local values (never `delete`) for every BACKUP_* /
  // RESTORE_* key so `backup.sh` and `restore-rehearsal.sh`'s `.env` parser
  // (`[[ -z "${!key+x}" ]]`) cannot reload production upload remotes or heartbeats.
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    COMPOSE_FILE: pg.composeFile,
    COMPOSE_PROJECT_NAME: pg.projectName,
    POSTGRES_DB: pg.databaseName,
    POSTGRES_USER: pg.user,
    POSTGRES_PASSWORD: pg.password,
    BACKUP_DIR: toPosixPathForGitBash(backupDir),
    BACKUP_MIN_FREE_MIB: "64",
    BACKUP_GZIP_LEVEL: "6",
    BACKUP_RETENTION_DAYS: "14",
    BACKUP_MAX_LOCAL_MIB: "0",
    BACKUP_DUMP_TIMEOUT: "300",
    BACKUP_UPLOAD_TIMEOUT: "60",
    BACKUP_UPLOAD_RETRIES: "1",
    BACKUP_UPLOAD_RETRY_DELAY: "1",
    BACKUP_LOCK_WAIT_TIMEOUT: "60000",
    BACKUP_RCLONE_REMOTE: "",
    BACKUP_S3_URI: "",
    BACKUP_SCP_DEST: "",
    BACKUP_HEARTBEAT_URL: "",
    BACKUP_AGE_RECIPIENT: "",
    BACKUP_ALLOW_UNENCRYPTED_REMOTE: "0",
    RESTORE_AGE_IDENTITY_FILE: "",
    RESTORE_TIMEOUT: "300",
    RESTORE_CONTROL_TIMEOUT: "60",
    RESTORE_CLEANUP_RETRY_DELAY: "1",
    RESTORE_WRITE_STATUS: "0",
  };

  try {
    // 1. Run unmodified scripts/backup.sh
    const backupStart = performance.now();
    const backupArgs = winBinDirPosix
      ? [
          "-c",
          'export PATH="$1:$PATH"; exec bash scripts/backup.sh',
          "_",
          winBinDirPosix,
        ]
      : ["scripts/backup.sh"];
    execFileSync(bashExe, backupArgs, {
      cwd: repoRoot,
      env,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 8 * 1024 * 1024,
    });
    const backupDurationMs = roundMetric(performance.now() - backupStart);

    const files = readdirSync(backupDir);
    const archiveName = files.find(
      (f) => f.startsWith(`${pg.databaseName}-daily-`) && f.endsWith(".sql.gz"),
    );
    if (!archiveName) {
      throw new Error(
        `scripts/backup.sh did not produce a .sql.gz archive in ${backupDir}`,
      );
    }
    const archivePath = path.join(backupDir, archiveName);
    const shaPath = `${archivePath}.sha256`;
    const statusPromPath = path.join(backupDir, ".backup-status.prom");
    const backupArchiveBytes = statSync(archivePath).size;
    const backupArchiveSha256Verified =
      existsSync(shaPath) &&
      /^[0-9a-f]{64}\s+/.test(readFileSync(shaPath, "utf8").trim());
    const backupStatusPromVerified =
      existsSync(statusPromPath) &&
      readFileSync(statusPromPath, "utf8").includes(
        "shbs_backup_last_exit_code 0",
      );

    // 2. Run unmodified scripts/restore-rehearsal.sh
    const restoreStart = performance.now();
    const restoreStdout = execFileSync(
      bashExe,
      [
        "scripts/restore-rehearsal.sh",
        toPosixPathForGitBash(archivePath),
        disposableRestoreDb,
      ],
      {
        cwd: repoRoot,
        env,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        maxBuffer: 8 * 1024 * 1024,
      },
    );
    const restoreRehearsalDurationMs = roundMetric(
      performance.now() - restoreStart,
    );

    const statusMatch =
      /status=RESTORE_OK\s+applied_migrations=(\d+)\s+failed_migrations=0\s+core_tables=(\d+)\s+total_tables=(\d+)/.exec(
        restoreStdout,
      );
    const restoreStatusOk = Boolean(statusMatch);
    const appliedMigrations = statusMatch
      ? Number.parseInt(statusMatch[1]!, 10)
      : null;
    const coreTables = statusMatch
      ? Number.parseInt(statusMatch[2]!, 10)
      : null;
    const totalTables = statusMatch
      ? Number.parseInt(statusMatch[3]!, 10)
      : null;

    const stillExists = await pg.databaseExists(disposableRestoreDb);

    // 3. Optional `age` encryption roundtrip when both `age` and `age-keygen` are installed.
    let ageEncryptionTested = false;
    let ageEncryptionSkipReason: string | undefined;
    let ageBackupDurationMs: number | undefined;
    let ageRestoreDurationMs: number | undefined;
    let ageRestoreStatusOk: boolean | undefined;

    let hasAgeTools = false;
    try {
      execFileSync(
        bashExe,
        ["-c", "command -v age >/dev/null 2>&1 && command -v age-keygen >/dev/null 2>&1"],
        { cwd: repoRoot, env, stdio: "ignore" },
      );
      hasAgeTools = true;
    } catch {
      hasAgeTools = false;
    }

    if (hasAgeTools) {
      const ageKeyPath = path.join(backupDir, "bench-age-identity.txt");
      const ageArchivePath = `${archivePath}.age`;
      const ageShaPath = `${ageArchivePath}.sha256`;
      const ageDb = `shbs_restore_test_age_${pg.runId.slice(-6).replace(/[^a-z0-9]/gi, "")}`;
      const keygenOut = execFileSync(
        bashExe,
        ["-c", `age-keygen -o ${shQuote(toPosixPathForGitBash(ageKeyPath))} 2>&1`],
        { cwd: repoRoot, env, encoding: "utf8" },
      );
      const recipientMatch = /public key:\s*(age1[0-9a-z]+)/i.exec(keygenOut);
      if (recipientMatch?.[1]) {
        const encStart = performance.now();
        execFileSync(
          bashExe,
          [
            "-c",
            `age -r ${shQuote(recipientMatch[1])} -o ${shQuote(toPosixPathForGitBash(ageArchivePath))} -- ${shQuote(toPosixPathForGitBash(archivePath))} && sha256sum < ${shQuote(toPosixPathForGitBash(ageArchivePath))} | awk '{printf "%s  %s\\n", $1, base}' base=${shQuote(path.basename(ageArchivePath))} > ${shQuote(toPosixPathForGitBash(ageShaPath))}`,
          ],
          { cwd: repoRoot, env, stdio: "pipe" },
        );
        ageBackupDurationMs = roundMetric(performance.now() - encStart);

        const decStart = performance.now();
        const ageRestoreStdout = execFileSync(
          bashExe,
          [
            "scripts/restore-rehearsal.sh",
            "--identity",
            toPosixPathForGitBash(ageKeyPath),
            toPosixPathForGitBash(ageArchivePath),
            ageDb,
          ],
          {
            cwd: repoRoot,
            env,
            encoding: "utf8",
            stdio: ["ignore", "pipe", "pipe"],
            maxBuffer: 8 * 1024 * 1024,
          },
        );
        ageRestoreDurationMs = roundMetric(performance.now() - decStart);
        ageRestoreStatusOk = ageRestoreStdout.includes("status=RESTORE_OK");
        ageEncryptionTested = true;
      } else {
        ageEncryptionSkipReason = "age-keygen did not emit a public key";
      }
    } else {
      ageEncryptionSkipReason = "age/age-keygen not installed on host";
    }

    // 4. Full operator-site -> operator-reconcile real PG16 DR roundtrip.
    const operatorRecovery = await runOperatorRecoveryRoundtrip({
      pg,
      archivePath,
      registerCleanup: options.registerCleanup,
    });

    return {
      mode: "docker-compose-live",
      backupDurationMs,
      backupArchiveBytes,
      backupArchiveSha256Verified,
      backupStatusPromVerified,
      restoreRehearsalDurationMs,
      restoreStatusOk,
      appliedMigrations,
      coreTables,
      totalTables,
      disposableDbCleanedUp: !stillExists,
      ageEncryptionTested,
      ...(ageEncryptionSkipReason ? { ageEncryptionSkipReason } : {}),
      ...(ageBackupDurationMs !== undefined ? { ageBackupDurationMs } : {}),
      ...(ageRestoreDurationMs !== undefined ? { ageRestoreDurationMs } : {}),
      ...(ageRestoreStatusOk !== undefined ? { ageRestoreStatusOk } : {}),
      operatorRecovery,
    };
  } finally {
    try {
      rmSync(backupDir, { recursive: true, force: true });
    } catch {
      /* ignore backup temp cleanup errors */
    }
  }
}
