import { randomBytes } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const DISALLOWED_QUERY_KEYS = new Set([
  "host",
  "hostaddr",
  "port",
  "dbname",
  "service",
  "user",
  "password",
  "passfile",
]);

export const E2E_DB_NAME_PATTERN = /^shbs_e2e_[0-9a-f]{8}_demo$/;

/**
 * Explicitly neutralize every outbound SMTP credential and admin-bootstrap env
 * variable with empty strings so neither inherited shell environment nor `.env`
 * fallbacks can send real outbound email during synthetic E2E runs (`src/env.js`
 * maps empty strings to `undefined`).
 */
export const E2E_DISABLED_MAIL_ENV = Object.freeze({
  SMTP_USER: "",
  SMTP_PASSWORD: "",
  EMAIL_FROM: "",
  EMAIL_SECURITY_FROM: "",
  SMTP_SECURITY_USER: "",
  SMTP_SECURITY_PASSWORD: "",
  EMAIL_PROGRAM_FROM: "",
  SMTP_PROGRAM_USER: "",
  SMTP_PROGRAM_PASSWORD: "",
  AUTH_BOOTSTRAP_ADMIN_EMAILS: "",
});

const STRIPPED_ENV_PATTERNS = [/^DOTENV_CONFIG_/i, /^DOTENV_PRIVATE_KEY/i];

/**
 * Build an isolated child-process environment that strips dotenv override knobs
 * (`DOTENV_CONFIG_OVERRIDE`, `DOTENV_CONFIG_PATH`, etc.) so `dotenv/config`
 * loaded by Prisma/seed/scripts cannot hijack `DATABASE_URL` or SMTP credentials,
 * neutralizes all outbound mail env vars, and applies explicit overrides.
 */
export function buildIsolatedChildEnv(baseEnv, overrides = {}) {
  const clean = {};
  for (const [key, value] of Object.entries(baseEnv ?? {})) {
    if (STRIPPED_ENV_PATTERNS.some((pattern) => pattern.test(key))) continue;
    clean[key] = value;
  }
  return {
    ...clean,
    ...E2E_DISABLED_MAIL_ENV,
    ...overrides,
  };
}

const require = createRequire(path.resolve("package.json"));

export function generateE2eDatabaseName(runId = randomBytes(4).toString("hex")) {
  const normalized = String(runId).toLowerCase();
  if (!/^[0-9a-f]{8}$/.test(normalized)) {
    throw new Error(`Invalid E2E runId "${runId}": expected 8 lowercase hex chars.`);
  }
  return `shbs_e2e_${normalized}_demo`;
}

/**
 * Validate an explicit admin PostgreSQL connection URL for disposable E2E DB creation.
 * Refuses non-loopback hosts, connection-target query overrides, and non-postgres schemes.
 */
export function validateAdminDatabaseUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== "string") {
    throw new Error(
      "SHBS_E2E_ADMIN_DATABASE_URL is required (explicit local PostgreSQL 16 admin URL; root .env DATABASE_URL is never inherited).",
    );
  }
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error("SHBS_E2E_ADMIN_DATABASE_URL is not a valid URL.");
  }
  if (parsed.protocol !== "postgresql:" && parsed.protocol !== "postgres:") {
    throw new Error(
      `SHBS_E2E_ADMIN_DATABASE_URL must use postgresql:// (got ${parsed.protocol}).`,
    );
  }
  if (!LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) {
    throw new Error(
      `SHBS_E2E_ADMIN_DATABASE_URL must target loopback (got ${parsed.hostname}).`,
    );
  }
  for (const key of parsed.searchParams.keys()) {
    if (DISALLOWED_QUERY_KEYS.has(key.toLowerCase())) {
      throw new Error(
        `SHBS_E2E_ADMIN_DATABASE_URL must not include query override "${key}".`,
      );
    }
  }
  return parsed;
}

export function buildE2eDatabaseUrl(adminUrlString, dbName) {
  if (!E2E_DB_NAME_PATTERN.test(dbName)) {
    throw new Error(`Refusing non-E2E database name "${dbName}".`);
  }
  const parsed = validateAdminDatabaseUrl(adminUrlString);
  const next = new URL(parsed.toString());
  next.pathname = `/${dbName}`;
  next.search = "";
  return next.toString();
}

function getPgClientCtor() {
  const pg = require("pg");
  return pg.Client;
}

function terminateChildTree(proc) {
  if (!proc || !proc.pid || proc.exitCode !== null || proc.signalCode !== null) {
    return;
  }
  if (process.platform === "win32") {
    try {
      execFileSync("taskkill", ["/PID", String(proc.pid), "/T", "/F"], {
        stdio: "ignore",
      });
    } catch {
      // Child already exited.
    }
    return;
  }
  try {
    process.kill(proc.pid, "SIGTERM");
  } catch {
    // Child already exited.
  }
}

function runNpmCommandAsync(args, env, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error("E2E command aborted before start."));
      return;
    }
    const isWin = process.platform === "win32";
    const bin = isWin ? "cmd.exe" : "npm";
    const fullArgs = isWin ? ["/d", "/s", "/c", "npm", ...args] : args;
    const proc = spawn(bin, fullArgs, { stdio: "inherit", env });

    const onAbort = () => {
      terminateChildTree(proc);
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    proc.once("error", (err) => {
      signal?.removeEventListener("abort", onAbort);
      reject(err);
    });
    proc.once("exit", (code, sig) => {
      signal?.removeEventListener("abort", onAbort);
      if (signal?.aborted) {
        reject(signal.reason ?? new Error(`npm ${args.join(" ")} aborted.`));
      } else if (code === 0) {
        resolve();
      } else {
        reject(
          new Error(
            `npm ${args.join(" ")} failed with ${sig ? `signal ${sig}` : `exit code ${code}`}.`,
          ),
        );
      }
    });
  });
}

/**
 * Execute one cancellable PostgreSQL query against `databaseUrl`.
 * Attaches an error listener to the `pg.Client` before connecting so destroying
 * the underlying socket on `AbortSignal` rejects the query cleanly instead of
 * emitting an unhandled `'error'` event that crashes Node.
 */
export async function runCancellableQuery(
  databaseUrl,
  sql,
  params = [],
  { signal: querySignal, statementTimeoutMs = 15_000 } = {},
) {
  if (querySignal?.aborted) {
    throw querySignal.reason ?? new Error("E2E DB query aborted.");
  }
  const Client = getPgClientCtor();
  const client = new Client({
    connectionString: databaseUrl,
    statement_timeout: statementTimeoutMs,
    query_timeout: statementTimeoutMs,
  });
  // Swallow post-abort socket/stream errors on the EventEmitter; the awaited
  // connect()/query() promise still rejects cleanly for the caller.
  client.on("error", () => {});

  const onAbort = () => {
    try {
      client.connection?.stream?.destroy(new Error("E2E DB query aborted"));
    } catch {
      // Ignore stream teardown errors.
    }
    void client.end().catch(() => undefined);
  };
  querySignal?.addEventListener("abort", onAbort, { once: true });
  try {
    await client.connect();
    if (querySignal?.aborted) {
      throw querySignal.reason ?? new Error("E2E DB query aborted.");
    }
    return await client.query(sql, params);
  } finally {
    querySignal?.removeEventListener("abort", onAbort);
    await client.end().catch(() => undefined);
  }
}

/**
 * Provision an isolated, UTF-8 disposable E2E database (`shbs_e2e_<8hex>_demo`),
 * migrate it, and seed it with `SHBS_DEMO_SEED=1`. Calls `onCreated(handle)`
 * immediately upon `CREATE DATABASE` completion (before admin connection close
 * or migrations) so callers own cleanup even if interrupted mid-provisioning.
 */
export async function provisionE2eDatabase({
  adminUrl,
  runId,
  onCreated,
  signal,
} = {}) {
  const adminParsed = validateAdminDatabaseUrl(
    adminUrl ?? process.env.SHBS_E2E_ADMIN_DATABASE_URL,
  );
  const dbName = generateE2eDatabaseName(runId);
  const databaseUrl = buildE2eDatabaseUrl(adminParsed.toString(), dbName);
  const Client = getPgClientCtor();

  if (signal?.aborted) {
    throw signal.reason ?? new Error("E2E DB provisioning aborted.");
  }

  let created = false;
  let dropPromise = null;
  const drop = () => {
    if (!created) return Promise.resolve();
    if (dropPromise) return dropPromise;
    dropPromise = (async () => {
      const dropClient = new Client({ connectionString: adminParsed.toString() });
      dropClient.on("error", () => {});
      await dropClient.connect();
      try {
        await dropClient.query(
          "SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()",
          [dbName],
        );
        await dropClient.query(`DROP DATABASE IF EXISTS "${dbName}"`);
      } finally {
        await dropClient.end();
      }
    })();
    return dropPromise;
  };

  const handle = {
    dbName,
    databaseUrl,
    drop,
    query(sql, params = [], opts = {}) {
      return runCancellableQuery(databaseUrl, sql, params, opts);
    },
  };

  const adminClient = new Client({ connectionString: adminParsed.toString() });
  adminClient.on("error", () => {});
  await adminClient.connect();
  try {
    const existing = await adminClient.query(
      "SELECT 1 FROM pg_database WHERE datname = $1",
      [dbName],
    );
    if (existing.rowCount > 0) {
      throw new Error(`Refusing to reuse pre-existing database "${dbName}".`);
    }
    await adminClient.query(
      `CREATE DATABASE "${dbName}" TEMPLATE template0 ENCODING 'UTF8' LC_COLLATE 'C' LC_CTYPE 'C'`,
    );
    created = true;
    // Register ownership immediately upon CREATE DATABASE success, BEFORE
    // awaiting adminClient.end(), so a concurrent signal can never miss `db`.
    if (typeof onCreated === "function") {
      onCreated(handle);
    }
  } finally {
    await adminClient.end();
  }

  try {
    const setupEnv = buildIsolatedChildEnv(process.env, {
      DATABASE_URL: databaseUrl,
      NODE_ENV: "development",
      SHBS_DEMO_SEED: "1",
      AUTH_SECRET: process.env.AUTH_SECRET || randomBytes(32).toString("hex"),
      AUTH_URL: process.env.AUTH_URL || "https://demo.shbs-tutoring.example",
      AUTH_TRUST_HOST: "true",
    });
    await runNpmCommandAsync(["run", "db:migrate"], setupEnv, signal);
    await runNpmCommandAsync(["run", "db:seed"], setupEnv, signal);
  } catch (error) {
    await drop().catch((cleanupErr) => {
      console.error("[e2e] Failed to drop E2E DB after setup error:", cleanupErr);
    });
    throw error;
  }

  return handle;
}
