import { randomBytes } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadIsolatedPlaywright } from "./browser.mjs";
import { buildIsolatedChildEnv, provisionE2eDatabase } from "./database.mjs";
import { prepareE2eFixtures } from "./fixtures.mjs";
import { runApprovalsReplayScenario } from "./approvals.test.mjs";
import { runIdentityAndModalScenario } from "./identity.test.mjs";
import { runPreferencesRaceScenario } from "./preferences.test.mjs";
import { runPublicSignupScenarios } from "./signup.test.mjs";

const SCENARIO_TIMEOUT_MS = 60_000;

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
    if (!exited && proc.exitCode === null && proc.signalCode === null && isAliveFn(pid)) {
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
  if (!exitedForce && proc.exitCode === null && proc.signalCode === null && isAliveFn(pid)) {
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
  const runId = randomBytes(4).toString("hex");
  const playwright = loadIsolatedPlaywright();

  const runController = new AbortController();
  let db = null;
  let provisioningPromise = null;
  let serverProc = null;
  let browser = null;
  let cleanupPromise = null;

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
    const baseUrl = `http://127.0.0.1:${port}`;
    const authSecret = randomBytes(32).toString("hex");

    const runtimeEnv = buildIsolatedChildEnv(process.env, {
      DATABASE_URL: db.databaseUrl,
      NODE_ENV: "production",
      AUTH_SECRET: authSecret,
      AUTH_TRUST_HOST: "true",
      AUTH_URL: baseUrl,
      NEXTAUTH_URL: baseUrl,
      SHBS_BUILD_CPUS: "1",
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

    console.log(`[e2e] Launching owned next start on ${baseUrl}...`);
    const nextBin = path.resolve("node_modules/next/dist/bin/next");
    serverProc = spawn(
      process.execPath,
      [nextBin, "start", "-H", "127.0.0.1", "-p", String(port)],
      { stdio: ["ignore", "pipe", "pipe"], env: runtimeEnv },
    );
    serverProc.stderr?.on("data", (chunk) => {
      const line = chunk.toString().trim();
      if (line) console.error(`[next-stderr] ${line}`);
    });

    await waitForHealth(baseUrl, 45_000, runController.signal);
    console.log("[e2e] Health endpoint ready. Launching Chromium...");

    browser = await playwright.chromium.launch({ headless: true });

    const scenarios = [
      { name: "preferences-two-tab-race", fn: runPreferencesRaceScenario },
      { name: "coordinator-approval-replay", fn: runApprovalsReplayScenario },
      { name: "public-signup-state-and-overflow", fn: runPublicSignupScenarios },
      {
        name: "identity-modal-and-cross-tab-signout",
        fn: runIdentityAndModalScenario,
      },
    ];

    let failed = 0;
    for (const scenario of scenarios) {
      const started = Date.now();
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
            }),
          SCENARIO_TIMEOUT_MS,
        );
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

    if (failed > 0) {
      process.exitCode = 1;
    } else {
      console.log(
        `[e2e] All ${scenarios.length} multi-session E2E scenarios passed.`,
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
