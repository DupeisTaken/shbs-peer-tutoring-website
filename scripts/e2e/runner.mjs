import { randomBytes } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  E2E_CANONICAL_AUTH_URL,
  loadIsolatedAxeSource,
  loadIsolatedPlaywright,
  startLoopbackAuthProxy,
} from "./browser.mjs";
import { buildIsolatedChildEnv, provisionE2eDatabase } from "./database.mjs";
import { prepareE2eFixtures } from "./fixtures.mjs";
import { runApprovalsReplayScenario } from "./approvals.test.mjs";
import { runIdentityAndModalScenario } from "./identity.test.mjs";
import { runPreferencesRaceScenario } from "./preferences.test.mjs";
import { runPublicSignupScenarios } from "./signup.test.mjs";
import { runAuthBoundariesScenario } from "./specs/auth-boundaries.test.mjs";
import { runApprovalsRecoveryScenario } from "./specs/approvals-recovery.test.mjs";
import { runAttendanceContentionScenario } from "./specs/attendance-contention.test.mjs";
import { runVisualA11ySweepScenario } from "./specs/visual-a11y-sweep.test.mjs";
import { runWorkflowsChaosScenario } from "./specs/workflows-chaos.test.mjs";

const SCENARIO_TIMEOUT_MS = 60_000;
const EXPANDED_SCENARIO_TIMEOUT_MS = 90_000;
const LOCK_DAG_ERROR_PATTERN =
  /LockDagViolationError|Canonical lock-DAG inversion|Lock upgrade hazard|Concurrent lock acquisition on the same transaction|Unsorted [a-z-]+:\* lock order/i;

export function parseFilterArg(argv = process.argv.slice(2)) {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith("--filter=")) {
      return arg.slice("--filter=".length).trim() || null;
    }
    if (
      arg === "--filter" &&
      argv[i + 1] &&
      !String(argv[i + 1]).startsWith("--")
    ) {
      return String(argv[i + 1]).trim() || null;
    }
  }
  return null;
}

export function selectScenarios(scenarios, filter) {
  if (!filter) return scenarios;
  const needle = filter.toLowerCase();
  return scenarios.filter((s) => s.name.toLowerCase().includes(needle));
}

export function detectLockDagViolations(lines) {
  return lines.filter((line) => LOCK_DAG_ERROR_PATTERN.test(line));
}

export function resolveE2eLockDagEnv(baseEnv = process.env) {
  const explicit = baseEnv?.SHBS_LOCK_DAG_ASSERT;
  if (explicit === "0" || explicit === "false") return explicit;
  return "1";
}

async function findFreeLoopbackPort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

async function waitForHealth(baseUrl, timeoutMs = 45_000, signal) {
  const deadline = Date.now() + timeoutMs;
  let lastStatus = "unreachable";
  while (Date.now() < deadline) {
    if (signal?.aborted) {
      throw signal.reason ?? new Error("Health check aborted.");
    }
    try {
      const res = await fetch(`${baseUrl}/api/trpc/health`, { signal });
      if (res.ok) return;
      lastStatus = `HTTP ${res.status}`;
    } catch (err) {
      lastStatus = err instanceof Error ? err.message : String(err);
    }
    await new Promise((r) => setTimeout(r, 400));
  }
  throw new Error(
    `Owned Next.js server at ${baseUrl} did not become healthy within ${timeoutMs}ms (last: ${lastStatus}).`,
  );
}

function defaultIsProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

function defaultWinKillTree(pid) {
  execFileSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
    stdio: "ignore",
  });
}

function waitForProcessExit(proc, timeoutMs) {
  if (proc.exitCode !== null || proc.signalCode !== null) {
    return Promise.resolve(true);
  }
  return new Promise((resolve) => {
    let settled = false;
    const finish = (exited) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      proc.off?.("exit", onExit);
      resolve(exited);
    };
    const onExit = () => finish(true);
    const timer = setTimeout(() => finish(false), timeoutMs);
    proc.once("exit", onExit);
  });
}

/**
 * Stop the owned Next.js server process, await confirmed process exit, and
 * throw if termination fails or the process remains alive so cleanup errors
 * propagate to the runner exit code.
 */
export async function stopOwnedServer(
  proc,
  {
    platform = process.platform,
    graceMs = 5_000,
    forceWaitMs = 2_000,
    killFn = (pid, sig) => process.kill(pid, sig),
    winKillTreeFn = defaultWinKillTree,
    isAliveFn = defaultIsProcessAlive,
  } = {},
) {
  if (!proc || !proc.pid) return;
  if (proc.exitCode !== null || proc.signalCode !== null) return;
  const pid = proc.pid;
  let killError = null;

  if (platform === "win32") {
    try {
      winKillTreeFn(pid);
    } catch (err) {
      killError = err;
    }
    const exited = await waitForProcessExit(proc, forceWaitMs);
    if (
      !exited &&
      proc.exitCode === null &&
      proc.signalCode === null &&
      isAliveFn(pid)
    ) {
      throw new Error(
        `Failed to terminate owned server process ${pid}: ${killError instanceof Error ? killError.message : "process still alive"}`,
      );
    }
    return;
  }

  try {
    killFn(pid, "SIGTERM");
  } catch (err) {
    if (err?.code !== "ESRCH") killError = err;
  }
  const exitedGracefully = await waitForProcessExit(proc, graceMs);
  if (exitedGracefully || proc.exitCode !== null || proc.signalCode !== null) {
    return;
  }

  try {
    killFn(pid, "SIGKILL");
  } catch (err) {
    if (err?.code !== "ESRCH") killError = killError ?? err;
  }
  const exitedForce = await waitForProcessExit(proc, forceWaitMs);
  if (
    !exitedForce &&
    proc.exitCode === null &&
    proc.signalCode === null &&
    isAliveFn(pid)
  ) {
    throw new Error(
      `Failed to terminate owned server process ${pid} after SIGTERM/SIGKILL: ${killError instanceof Error ? killError.message : "process still alive"}`,
    );
  }
}

function runBuildAsync(env, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error("Build aborted before start."));
      return;
    }
    const isWin = process.platform === "win32";
    const proc = spawn(
      isWin ? "cmd.exe" : "npm",
      isWin ? ["/d", "/s", "/c", "npm", "run", "build"] : ["run", "build"],
      { stdio: "inherit", env },
    );
    const onAbort = () => {
      void stopOwnedServer(proc).catch(() => undefined);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    proc.once("error", (err) => {
      signal?.removeEventListener("abort", onAbort);
      reject(err);
    });
    proc.once("exit", (code, sig) => {
      signal?.removeEventListener("abort", onAbort);
      if (signal?.aborted) {
        reject(signal.reason ?? new Error("Next.js build aborted."));
      } else if (code === 0) {
        resolve();
      } else {
        reject(
          new Error(
            `Next.js build failed with ${sig ? `signal ${sig}` : `exit code ${code}`}.`,
          ),
        );
      }
    });
  });
}

/**
 * Run one scenario with an isolated browser context tracker AND an AbortSignal
 * bound to non-browser operations (e.g. DB queries). On timeout, aborts the
 * signal, closes all tracked contexts, and bounds teardown settling so a
 * stalled non-browser promise can never hang the runner indefinitely.
 */
export async function runScenarioIsolated(
  name,
  browser,
  fn,
  timeoutMs,
  { settleGraceMs = 1_500 } = {},
) {
  const trackedContexts = new Set();
  const scopedBrowser = {
    async newContext(opts) {
      const ctx = await browser.newContext(opts);
      trackedContexts.add(ctx);
      const origClose = ctx.close.bind(ctx);
      ctx.close = async () => {
        trackedContexts.delete(ctx);
        return origClose();
      };
      return ctx;
    },
  };

  const controller = new AbortController();
  let timer;
  let timedOut = false;
  const scenarioPromise = Promise.resolve().then(() =>
    fn(scopedBrowser, controller.signal),
  );
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => {
      timedOut = true;
      const err = new Error(
        `Scenario "${name}" timed out after ${timeoutMs}ms.`,
      );
      controller.abort(err);
      for (const ctx of [...trackedContexts]) {
        void ctx.close().catch(() => undefined);
      }
      reject(err);
    }, timeoutMs);
  });

  try {
    return await Promise.race([scenarioPromise, timeoutPromise]);
  } finally {
    clearTimeout(timer);
    if (timedOut) {
      await Promise.race([
        scenarioPromise.catch(() => undefined),
        new Promise((r) => setTimeout(r, settleGraceMs)),
      ]);
    }
    for (const ctx of [...trackedContexts]) {
      await ctx.close().catch(() => undefined);
    }
  }
}

function bindDbToSignal(db, signal) {
  return {
    ...db,
    query(sql, params = [], opts = {}) {
      return db.query(sql, params, { ...opts, signal });
    },
  };
}

async function main() {
  const skipBuild = process.argv.includes("--skip-build");
  const filter = parseFilterArg(process.argv.slice(2));
  const runId = randomBytes(4).toString("hex");
  const playwright = loadIsolatedPlaywright();
  const axeSource = loadIsolatedAxeSource();

  const runController = new AbortController();
  let db = null;
  let provisioningPromise = null;
  let serverProc = null;
  let authProxy = null;
  let browser = null;
  let cleanupPromise = null;
  const serverLogLines = [];

  const cleanup = () => {
    if (cleanupPromise) return cleanupPromise;
    cleanupPromise = (async () => {
      let cleanupError = null;
      if (provisioningPromise) {
        // Wait for provisioning to finish settling (signal abort already terminates
        // any active db:migrate / db:seed subprocess) so a late CREATE DATABASE
        // cannot complete after cleanup exits and strand a database.
        await provisioningPromise.catch(() => undefined);
      }
      if (browser) {
        const b = browser;
        browser = null;
        await b.close().catch((err) => {
          cleanupError = cleanupError ?? err;
        });
      }
      if (authProxy) {
        const p = authProxy;
        authProxy = null;
        await p.close().catch((err) => {
          cleanupError = cleanupError ?? err;
        });
      }
      if (serverProc) {
        const proc = serverProc;
        serverProc = null;
        try {
          await stopOwnedServer(proc);
        } catch (err) {
          console.error("[e2e] Failed to stop owned server:", err);
          cleanupError = cleanupError ?? err;
        }
      }
      if (db) {
        const ownedDb = db;
        db = null;
        try {
          await ownedDb.drop();
        } catch (err) {
          console.error(
            `[e2e] Incomplete DB cleanup for ${ownedDb.dbName}:`,
            err,
          );
          cleanupError = cleanupError ?? err;
        }
      }
      if (cleanupError) {
        process.exitCode = 1;
      }
    })();
    return cleanupPromise;
  };

  const onSignal = (sig) => {
    console.error(`[e2e] Received ${sig}, aborting and cleaning up...`);
    runController.abort(new Error(`Aborted by ${sig}`));
    void cleanup().finally(() => process.exit(130));
  };
  // Register signal handlers BEFORE provisioning so interrupts mid-setup still clean up.
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  try {
    console.log(`[e2e] Provisioning disposable database (runId=${runId})...`);
    provisioningPromise = provisionE2eDatabase({
      runId,
      signal: runController.signal,
      onCreated: (ownedDb) => {
        db = ownedDb;
      },
    });
    db = await provisioningPromise;
    provisioningPromise = null;
    console.log(`[e2e] Ready database: ${db.dbName}`);

    const fixtures = await prepareE2eFixtures(db);
    const port = await findFreeLoopbackPort();
    const internalBaseUrl = `http://127.0.0.1:${port}`;
    const authSecret = randomBytes(32).toString("hex");

    const lockDagAssert = resolveE2eLockDagEnv(process.env);
    const runtimeEnv = buildIsolatedChildEnv(process.env, {
      DATABASE_URL: db.databaseUrl,
      NODE_ENV: "production",
      AUTH_SECRET: authSecret,
      AUTH_TRUST_HOST: "true",
      AUTH_URL: E2E_CANONICAL_AUTH_URL,
      NEXTAUTH_URL: E2E_CANONICAL_AUTH_URL,
      SHBS_BUILD_CPUS: "1",
      SHBS_LOCK_DAG_ASSERT: lockDagAssert,
    });

    if (!skipBuild) {
      console.log(
        "[e2e] Building production Next.js app (SHBS_BUILD_CPUS=1)...",
      );
      const buildEnv = {
        ...runtimeEnv,
        NODE_OPTIONS: [runtimeEnv.NODE_OPTIONS, "--max-old-space-size=8192"]
          .filter(Boolean)
          .join(" "),
      };
      await runBuildAsync(buildEnv, runController.signal);
    }

    console.log(
      `[e2e] Launching owned next start on ${internalBaseUrl} (SHBS_LOCK_DAG_ASSERT=${lockDagAssert})...`,
    );
    const nextBin = path.resolve("node_modules/next/dist/bin/next");
    serverProc = spawn(
      process.execPath,
      [nextBin, "start", "-H", "127.0.0.1", "-p", String(port)],
      { stdio: ["ignore", "pipe", "pipe"], env: runtimeEnv },
    );
    const captureServerChunk = (chunk, stream) => {
      for (const rawLine of chunk.toString().split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line) continue;
        serverLogLines.push(line);
        if (stream === "stderr") {
          console.error(`[next-stderr] ${line}`);
        }
      }
    };
    serverProc.stdout?.on("data", (chunk) =>
      captureServerChunk(chunk, "stdout"),
    );
    serverProc.stderr?.on("data", (chunk) =>
      captureServerChunk(chunk, "stderr"),
    );

    await waitForHealth(internalBaseUrl, 45_000, runController.signal);
    authProxy = await startLoopbackAuthProxy({
      targetUrl: internalBaseUrl,
      authUrl: E2E_CANONICAL_AUTH_URL,
    });
    const baseUrl = authProxy.baseUrl;
    console.log(
      `[e2e] Health endpoint ready (loopback proxy ${baseUrl} -> ${internalBaseUrl}). Launching Chromium...`,
    );

    browser = await playwright.chromium.launch({ headless: true });

    const allScenarios = [
      {
        name: "preferences-two-tab-race",
        fn: runPreferencesRaceScenario,
        timeoutMs: SCENARIO_TIMEOUT_MS,
      },
      {
        name: "coordinator-approval-replay",
        fn: runApprovalsReplayScenario,
        timeoutMs: SCENARIO_TIMEOUT_MS,
      },
      {
        name: "public-signup-state-and-overflow",
        fn: runPublicSignupScenarios,
        timeoutMs: SCENARIO_TIMEOUT_MS,
      },
      {
        name: "identity-modal-and-cross-tab-signout",
        fn: runIdentityAndModalScenario,
        timeoutMs: SCENARIO_TIMEOUT_MS,
      },
      {
        name: "track1-auth-boundaries-and-sse",
        fn: runAuthBoundariesScenario,
        timeoutMs: EXPANDED_SCENARIO_TIMEOUT_MS,
      },
      {
        name: "track2-approvals-parity-and-recovery",
        fn: runApprovalsRecoveryScenario,
        timeoutMs: EXPANDED_SCENARIO_TIMEOUT_MS,
      },
      {
        name: "track3-attendance-hours-and-contention",
        fn: runAttendanceContentionScenario,
        timeoutMs: EXPANDED_SCENARIO_TIMEOUT_MS,
      },
      {
        name: "track4-worst-case-visual-a11y-sweep",
        fn: runVisualA11ySweepScenario,
        timeoutMs: EXPANDED_SCENARIO_TIMEOUT_MS,
      },
      {
        name: "track5-workflows-sse-resilience-chaos",
        fn: runWorkflowsChaosScenario,
        timeoutMs: 120_000,
      },
    ];
    const scenarios = selectScenarios(allScenarios, filter);
    if (scenarios.length === 0) {
      throw new Error(`No E2E scenarios matched --filter="${filter}".`);
    }

    let failed = 0;
    for (const scenario of scenarios) {
      const started = Date.now();
      const logStartIdx = serverLogLines.length;
      try {
        await runScenarioIsolated(
          scenario.name,
          browser,
          (scopedBrowser, signal) =>
            scenario.fn({
              browser: scopedBrowser,
              baseUrl,
              db: bindDbToSignal(db, signal),
              fixtures,
              runId,
              signal,
              axeSource,
            }),
          scenario.timeoutMs ?? SCENARIO_TIMEOUT_MS,
        );
        const scenarioLockDagErrors = detectLockDagViolations(
          serverLogLines.slice(logStartIdx),
        );
        if (scenarioLockDagErrors.length > 0) {
          throw new Error(
            `Server emitted ${scenarioLockDagErrors.length} Lock-DAG violation(s) during "${scenario.name}": ${scenarioLockDagErrors[0]}`,
          );
        }
        console.log(`  PASS ${scenario.name} (${Date.now() - started}ms)`);
      } catch (err) {
        failed += 1;
        const artifactDir =
          err && typeof err === "object" && "__e2eArtifactDir" in err
            ? err.__e2eArtifactDir
            : null;
        console.error(`  FAIL ${scenario.name}:`, err);
        if (artifactDir) {
          console.error(`       Diagnostics saved under ${artifactDir}`);
        }
      }
    }

    const totalLockDagErrors = detectLockDagViolations(serverLogLines);
    if (totalLockDagErrors.length > 0) {
      failed += 1;
      console.error(
        `[e2e] Detected ${totalLockDagErrors.length} Lock-DAG violation(s) in server logs:\n  - ${totalLockDagErrors.join("\n  - ")}`,
      );
    }

    if (failed > 0) {
      process.exitCode = 1;
    } else {
      console.log(
        `[e2e] All ${scenarios.length} multi-session E2E scenarios passed (SHBS_LOCK_DAG_ASSERT=${lockDagAssert}, 0 Lock-DAG violations).`,
      );
    }
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    await cleanup();
  }
}

const isDirectRun =
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectRun) {
  main().catch((err) => {
    console.error("[e2e] Fatal runner error:", err);
    process.exitCode = 1;
  });
}
