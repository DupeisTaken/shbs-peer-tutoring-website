import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  buildE2eDatabaseUrl,
  buildIsolatedChildEnv,
  E2E_DB_NAME_PATTERN,
  E2E_DISABLED_MAIL_ENV,
  generateE2eDatabaseName,
  runCancellableQuery,
  validateAdminDatabaseUrl,
} from "./database.mjs";
import {
  E2E_CANONICAL_AUTH_URL,
  isAllowedExpectedConsoleError,
  startLoopbackAuthProxy,
} from "./browser.mjs";
import {
  detectLockDagViolations,
  parseFilterArg,
  resolveE2eLockDagEnv,
  runScenarioIsolated,
  selectScenarios,
  stopOwnedServer,
} from "./runner.mjs";

describe("E2E harness safety invariants", () => {
  it("explicitly neutralizes every outbound SMTP and bootstrap-admin env var to empty string", () => {
    for (const key of [
      "SMTP_USER",
      "SMTP_PASSWORD",
      "EMAIL_FROM",
      "EMAIL_SECURITY_FROM",
      "SMTP_SECURITY_USER",
      "SMTP_SECURITY_PASSWORD",
      "EMAIL_PROGRAM_FROM",
      "SMTP_PROGRAM_USER",
      "SMTP_PROGRAM_PASSWORD",
      "AUTH_BOOTSTRAP_ADMIN_EMAILS",
    ]) {
      assert.equal(E2E_DISABLED_MAIL_ENV[key], "");
    }
  });

  it("strips DOTENV_CONFIG_* overrides so dotenv/config cannot hijack disposable DATABASE_URL or SMTP", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "shbs-e2e-dotenv-"));
    const evilEnvPath = path.join(tmpDir, "evil.env");
    fs.writeFileSync(
      evilEnvPath,
      [
        "DATABASE_URL=postgresql://postgres:wrong@127.0.0.1:5432/other_worktree_demo",
        "SMTP_USER=leaked@example.com",
        "SMTP_PASSWORD=secret",
      ].join("\n"),
    );
    try {
      const disposableUrl =
        "postgresql://postgres:pw@127.0.0.1:56491/shbs_e2e_deadbeef_demo";
      const childEnv = buildIsolatedChildEnv(
        {
          ...process.env,
          DOTENV_CONFIG_OVERRIDE: "true",
          DOTENV_CONFIG_PATH: evilEnvPath,
          dotenv_config_override: "true",
          SMTP_USER: "inherited@example.com",
        },
        { DATABASE_URL: disposableUrl },
      );

      assert.equal("DOTENV_CONFIG_OVERRIDE" in childEnv, false);
      assert.equal("DOTENV_CONFIG_PATH" in childEnv, false);
      assert.equal("dotenv_config_override" in childEnv, false);
      assert.equal(childEnv.SMTP_USER, "");

      const out = execFileSync(
        process.execPath,
        [
          "-e",
          'require("dotenv/config"); console.log(JSON.stringify({ db: process.env.DATABASE_URL, smtp: process.env.SMTP_USER }));',
        ],
        {
          env: childEnv,
          cwd: process.cwd(),
          encoding: "utf8",
        },
      );
      const parsed = JSON.parse(out.trim().split(/\r?\n/).pop());
      assert.equal(parsed.db, disposableUrl);
      assert.equal(parsed.smtp, "");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("generates unique shbs_e2e_<8hex>_demo names and rejects arbitrary names", () => {
    const generated = generateE2eDatabaseName();
    assert.match(generated, E2E_DB_NAME_PATTERN);
    assert.equal(generateE2eDatabaseName("a13f92b7"), "shbs_e2e_a13f92b7_demo");
    assert.throws(
      () => generateE2eDatabaseName("not-hex!"),
      /Invalid E2E runId/,
    );
    assert.throws(
      () =>
        buildE2eDatabaseUrl(
          "postgresql://postgres:pw@127.0.0.1:5432/postgres",
          "shbs_prod",
        ),
      /Refusing non-E2E database name/,
    );
  });

  it("refuses missing, non-loopback, or query-override admin database URLs", () => {
    assert.throws(() => validateAdminDatabaseUrl(""), /required/);
    assert.throws(
      () =>
        validateAdminDatabaseUrl(
          "postgresql://postgres:pw@db.example.com:5432/postgres",
        ),
      /loopback/,
    );
    assert.throws(
      () =>
        validateAdminDatabaseUrl(
          "postgresql://postgres:pw@127.0.0.1:5432/postgres?host=evil.example",
        ),
      /query override/,
    );
    assert.throws(
      () =>
        validateAdminDatabaseUrl(
          "postgresql://postgres:pw@127.0.0.1:5432/postgres?user=other",
        ),
      /query override/,
    );
    const built = buildE2eDatabaseUrl(
      "postgresql://postgres:pw@127.0.0.1:55432/postgres",
      "shbs_e2e_deadbeef_demo",
    );
    assert.equal(
      built,
      "postgresql://postgres:pw@127.0.0.1:55432/shbs_e2e_deadbeef_demo",
    );
  });

  it("correlates only explicitly allowed expected console errors", () => {
    const allowed = [/admin\.createRoom.*Submitted for management approval/];
    assert.equal(
      isAllowedExpectedConsoleError(
        "tRPC admin.createRoom Submitted for management approval. No live changes have been applied.",
        allowed,
      ),
      true,
    );
    assert.equal(
      isAllowedExpectedConsoleError(
        "TypeError: Cannot read properties of undefined",
        allowed,
      ),
      false,
    );
    assert.equal(
      isAllowedExpectedConsoleError("HTTP 500 Internal Server Error", allowed),
      false,
    );
  });

  it("bounds scenario timeout even on stalled non-browser operations and aborts its signal", async () => {
    let signalAborted = false;
    let contextClosed = false;
    const fakeBrowser = {
      async newContext() {
        return {
          async close() {
            contextClosed = true;
          },
        };
      },
    };

    const started = Date.now();
    await assert.rejects(
      runScenarioIsolated(
        "stalled-non-browser",
        fakeBrowser,
        async (scopedBrowser, signal) => {
          await scopedBrowser.newContext();
          signal.addEventListener("abort", () => {
            signalAborted = true;
          });
          // Simulate a stuck non-browser operation that ignores cancellation.
          await new Promise(() => {});
        },
        30,
        { settleGraceMs: 40 },
      ),
      /timed out after 30ms/,
    );
    const elapsed = Date.now() - started;
    assert.equal(signalAborted, true);
    assert.equal(contextClosed, true);
    assert.ok(
      elapsed < 500,
      `Expected bounded timeout + grace settle <500ms, took ${elapsed}ms.`,
    );
  });

  it("stopOwnedServer confirms real child termination and throws if a process stays alive", async () => {
    const sleeper = spawn(
      process.execPath,
      ["-e", "setInterval(() => {}, 1000);"],
      {
        stdio: "ignore",
      },
    );
    await stopOwnedServer(sleeper, { graceMs: 500, forceWaitMs: 1_000 });
    assert.ok(
      sleeper.exitCode !== null || sleeper.signalCode !== null,
      "Expected real child process to exit cleanly.",
    );

    const stubbornProc = Object.assign(new EventEmitter(), {
      pid: 999_999,
      exitCode: null,
      signalCode: null,
    });
    await assert.rejects(
      stopOwnedServer(stubbornProc, {
        platform: "linux",
        graceMs: 20,
        forceWaitMs: 20,
        killFn: () => {
          throw new Error("EPERM simulated");
        },
        isAliveFn: () => true,
      }),
      /Failed to terminate owned server process 999999/,
    );
  });

  it("aborts an active PostgreSQL query cleanly on scenario timeout without crashing Node", async () => {
    // Minimal PostgreSQL v3 wire-protocol fixture: accepts startup (AuthOk + ReadyForQuery)
    // and then stalls indefinitely once a Simple Query ('Q') arrives.
    const sockets = new Set();
    let queryReceived = false;
    const server = net.createServer((socket) => {
      sockets.add(socket);
      socket.on("close", () => sockets.delete(socket));
      socket.on("error", () => {});
      let greeted = false;
      socket.on("data", (chunk) => {
        if (!greeted) {
          greeted = true;
          // AuthOk: 'R' + int32(8) + int32(0); ReadyForQuery: 'Z' + int32(5) + 'I'
          const authOk = Buffer.from([0x52, 0, 0, 0, 8, 0, 0, 0, 0]);
          const ready = Buffer.from([0x5a, 0, 0, 0, 5, 0x49]);
          socket.write(Buffer.concat([authOk, ready]));
          return;
        }
        if (chunk[0] === 0x51) {
          queryReceived = true;
          // Deliberately never respond to simulate a hung PostgreSQL query.
        }
      });
    });

    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;
    const fixtureUrl = `postgresql://postgres:pw@127.0.0.1:${port}/shbs_e2e_deadbeef_demo`;

    const uncaught = [];
    const onUncaught = (err) => uncaught.push(err);
    process.on("uncaughtException", onUncaught);

    const fakeBrowser = {
      async newContext() {
        return { async close() {} };
      },
    };

    try {
      // Preload pg so module import time on busy CI runners cannot race the scenario timeout.
      await import("pg");
      const started = Date.now();
      await assert.rejects(
        runScenarioIsolated(
          "stalled-pg-query",
          fakeBrowser,
          async (_browser, signal) => {
            await runCancellableQuery(fixtureUrl, "SELECT pg_sleep(60)", [], {
              signal,
              statementTimeoutMs: 60_000,
            });
          },
          350,
          { settleGraceMs: 400 },
        ),
        /timed out after 350ms/,
      );
      const elapsed = Date.now() - started;
      await new Promise((r) => setTimeout(r, 50));
      assert.equal(
        queryReceived,
        true,
        "Expected fixture to receive SQL query before abort.",
      );
      assert.deepEqual(
        uncaught,
        [],
        `Aborting active pg.Client query must not emit uncaughtException: ${uncaught.map(String).join("; ")}`,
      );
      assert.ok(
        elapsed < 2_000,
        `Expected prompt timeout abort (<2000ms), took ${elapsed}ms.`,
      );
    } finally {
      process.off("uncaughtException", onUncaught);
      for (const s of sockets) s.destroy();
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("enables SHBS_LOCK_DAG_ASSERT=1 by default and detects Lock-DAG violation logs", () => {
    assert.equal(resolveE2eLockDagEnv({}), "1");
    assert.equal(resolveE2eLockDagEnv({ SHBS_LOCK_DAG_ASSERT: "1" }), "1");
    assert.equal(resolveE2eLockDagEnv({ SHBS_LOCK_DAG_ASSERT: "0" }), "0");

    const violations = detectLockDagViolations([
      "ready on http://127.0.0.1:3000",
      "LockDagViolationError: Canonical lock-DAG inversion: attempted to acquire program:period",
      "Lock upgrade hazard: requested EXCLUSIVE lock on course-catalogue",
      "normal info log",
    ]);
    assert.equal(violations.length, 2);
  });

  it("parses --filter arguments and narrows scenario lists predictably", () => {
    assert.equal(parseFilterArg(["--skip-build"]), null);
    assert.equal(parseFilterArg(["--filter", "--skip-build"]), null);
    assert.equal(parseFilterArg(["--filter=track4"]), "track4");
    assert.equal(parseFilterArg(["--filter", "Track2"]), "Track2");

    const list = [
      { name: "track1-auth-boundaries-and-sse" },
      { name: "track2-approvals-parity-and-recovery" },
      { name: "track4-worst-case-visual-a11y-sweep" },
    ];
    assert.deepEqual(
      selectScenarios(list, "track2").map((s) => s.name),
      ["track2-approvals-parity-and-recovery"],
    );
    assert.equal(selectScenarios(list, null).length, 3);
  });

  it("pins isolated axe-core dependency with exact version and sha512 lockfile integrity", () => {
    const axePkg = JSON.parse(
      fs.readFileSync(path.resolve("scripts/e2e/axe/package.json"), "utf8"),
    );
    const axeLock = JSON.parse(
      fs.readFileSync(
        path.resolve("scripts/e2e/axe/package-lock.json"),
        "utf8",
      ),
    );
    assert.match(axePkg.dependencies?.["axe-core"] ?? "", /^\d+\.\d+\.\d+$/);
    assert.equal(axeLock.lockfileVersion, 3);
    assert.match(
      axeLock.packages?.["node_modules/axe-core"]?.integrity ?? "",
      /^sha512-/,
    );
  });

  it("loopback auth proxy rewrites same-origin tRPC Origin and AUTH_URL redirects while passing foreign origins untouched", async () => {
    const http = await import("node:http");
    let lastObservedOrigin = null;
    const upstream = http.createServer((req, res) => {
      lastObservedOrigin = req.headers.origin ?? null;
      if (req.url === "/redirect") {
        res.writeHead(302, {
          location: `${E2E_CANONICAL_AUTH_URL}/signin?callbackUrl=${encodeURIComponent(`${E2E_CANONICAL_AUTH_URL}/my-account`)}`,
          "x-action-redirect": `${E2E_CANONICAL_AUTH_URL}/dashboard;replace`,
        });
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ origin: lastObservedOrigin }));
    });
    await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const upAddr = upstream.address();
    const proxy = await startLoopbackAuthProxy({
      targetUrl: `http://127.0.0.1:${upAddr.port}`,
      authUrl: E2E_CANONICAL_AUTH_URL,
    });
    try {
      // Same-origin loopback POST /api/trpc/* and /api/auth/* -> rewritten to AUTH_URL
      const sameRes = await fetch(`${proxy.baseUrl}/api/trpc/echo`, {
        method: "POST",
        headers: {
          origin: proxy.baseUrl,
          "content-type": "application/json",
        },
        body: "{}",
      });
      assert.equal((await sameRes.json()).origin, E2E_CANONICAL_AUTH_URL);

      const sameAuthRes = await fetch(`${proxy.baseUrl}/api/auth/callback/credentials`, {
        method: "POST",
        headers: {
          origin: proxy.baseUrl,
          "content-type": "application/x-www-form-urlencoded",
        },
        body: "csrfToken=test",
      });
      assert.equal((await sameAuthRes.json()).origin, E2E_CANONICAL_AUTH_URL);

      // Foreign Origin -> preserved untouched so CSRF perimeter rejects it
      const evilRes = await fetch(`${proxy.baseUrl}/api/trpc/echo`, {
        method: "POST",
        headers: {
          origin: "https://evil.example",
          "content-type": "application/json",
        },
        body: "{}",
      });
      assert.equal((await evilRes.json()).origin, "https://evil.example");

      const evilAuthRes = await fetch(`${proxy.baseUrl}/api/auth/callback/credentials`, {
        method: "POST",
        headers: {
          origin: "https://evil.example",
          "content-type": "application/x-www-form-urlencoded",
        },
        body: "csrfToken=test",
      });
      assert.equal((await evilAuthRes.json()).origin, "https://evil.example");

      // AUTH_URL redirects -> rewritten back to loopback proxy origin
      const redirRes = await fetch(`${proxy.baseUrl}/redirect`, {
        redirect: "manual",
      });
      assert.equal(redirRes.status, 302);
      assert.equal(
        redirRes.headers.get("location"),
        `${proxy.baseUrl}/signin?callbackUrl=${encodeURIComponent(`${proxy.baseUrl}/my-account`)}`,
      );
      assert.equal(
        redirRes.headers.get("x-action-redirect"),
        `${proxy.baseUrl}/dashboard;replace`,
      );
    } finally {
      await proxy.close();
      await new Promise((resolve) => upstream.close(resolve));
    }
  });
});
