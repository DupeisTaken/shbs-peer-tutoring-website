import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { allocateFreeLoopbackPort } from "./pg-docker";
import type { InternalStatusSnapshot } from "./types";

const LOCK_DAG_ERROR_PATTERN =
  /LockDagViolationError|Canonical lock-DAG inversion|Lock upgrade hazard|Concurrent lock acquisition on the same transaction|Unsorted [a-z-]+:\* lock order/i;

export function detectLockDagViolations(lines: readonly string[]): string[] {
  return lines.filter((line) => LOCK_DAG_ERROR_PATTERN.test(line));
}

export const BENCH_CANONICAL_AUTH_URL = "https://bench.shbs-tutoring.invalid";

export interface RunningNextServer {
  port: number;
  baseUrl: string;
  authOrigin: string;
  opsMetricsToken: string;
  authSecret: string;
  child: ChildProcess;
  getLogs: () => string[];
  fetchStatus: () => Promise<InternalStatusSnapshot>;
  fetchMetrics: () => Promise<string>;
  signIn: (options: {
    identifier: string;
    password: string;
    clientIp?: string;
  }) => Promise<string>;
  stop: () => Promise<{ exitCode: number | null; exitSignal: string | null }>;
}

function parseSetCookieHeaders(response: Response): Map<string, string> {
  const cookies = new Map<string, string>();
  const rawList =
    typeof response.headers.getSetCookie === "function"
      ? response.headers.getSetCookie()
      : [];
  for (const header of rawList) {
    const firstPart = header.split(";")[0]?.trim();
    if (!firstPart) continue;
    const eqIdx = firstPart.indexOf("=");
    if (eqIdx <= 0) continue;
    const name = firstPart.slice(0, eqIdx).trim();
    const val = firstPart.slice(eqIdx + 1).trim();
    if (val === "") {
      cookies.delete(name);
    } else {
      cookies.set(name, val);
    }
  }
  return cookies;
}

function serializeCookieJar(jar: Map<string, string>): string {
  return [...jar.entries()].map(([k, v]) => `${k}=${v}`).join("; ");
}

/**
 * Authenticate a user via real Auth.js HTTP endpoints (`/api/auth/csrf` +
 * `/api/auth/callback/credentials`) and return the `Cookie` header value.
 */
export async function authenticateViaHttp(options: {
  baseUrl: string;
  identifier: string;
  password: string;
  clientIp?: string;
}): Promise<string> {
  const jar = new Map<string, string>();
  const ipHeaders: Record<string, string> = options.clientIp
    ? { "x-signup-client-ip": options.clientIp }
    : {};

  const csrfRes = await fetch(`${options.baseUrl}/api/auth/csrf`, {
    headers: ipHeaders,
  });
  if (!csrfRes.ok) {
    throw new Error(
      `GET /api/auth/csrf failed (${csrfRes.status}) for ${options.identifier}`,
    );
  }
  for (const [k, v] of parseSetCookieHeaders(csrfRes)) {
    jar.set(k, v);
  }
  const csrfPayload = (await csrfRes.json()) as { csrfToken?: string };
  if (!csrfPayload.csrfToken) {
    throw new Error(`Missing csrfToken from /api/auth/csrf`);
  }

  const body = new URLSearchParams({
    identifier: options.identifier,
    password: options.password,
    csrfToken: csrfPayload.csrfToken,
    callbackUrl: `${options.baseUrl}/`,
  });

  const loginRes = await fetch(
    `${options.baseUrl}/api/auth/callback/credentials`,
    {
      method: "POST",
      redirect: "manual",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        origin: BENCH_CANONICAL_AUTH_URL,
        cookie: serializeCookieJar(jar),
        "x-auth-return-redirect": "1",
        ...ipHeaders,
      },
      body: body.toString(),
    },
  );
  for (const [k, v] of parseSetCookieHeaders(loginRes)) {
    jar.set(k, v);
  }

  const hasSession = [...jar.keys()].some(
    (k) =>
      k === "authjs.session-token" ||
      k === "__Secure-authjs.session-token" ||
      k === "__Host-authjs.session-token" ||
      k.startsWith("authjs.session-token.") ||
      k.startsWith("__Secure-authjs.session-token.") ||
      k.startsWith("__Host-authjs.session-token."),
  );
  if (!hasSession) {
    const text = await loginRes.text().catch(() => "");
    throw new Error(
      `Credentials sign-in for ${options.identifier} did not issue session cookie (status ${loginRes.status}): ${text.slice(0, 200)}`,
    );
  }

  return serializeCookieJar(jar);
}

export async function waitForServerReady(options: {
  baseUrl: string;
  opsMetricsToken: string;
  timeoutMs?: number;
  getLogs?: () => string[];
  isExited?: () => boolean;
}): Promise<InternalStatusSnapshot> {
  const deadline = Date.now() + (options.timeoutMs ?? 60_000);
  let lastError = "not ready";

  while (Date.now() < deadline) {
    if (options.isExited?.()) {
      const recentLogs = options.getLogs
        ? options.getLogs().slice(-25).join("\n")
        : "";
      throw new Error(
        `Server at ${options.baseUrl} exited before becoming ready.\nRecent logs:\n${recentLogs}`,
      );
    }
    try {
      const healthRes = await fetch(`${options.baseUrl}/api/trpc/health`, {
        signal: AbortSignal.timeout(3_000),
      });
      if (healthRes.ok) {
        const statusRes = await fetch(
          `${options.baseUrl}/api/internal/status`,
          {
            headers: {
              authorization: `Bearer ${options.opsMetricsToken}`,
            },
            signal: AbortSignal.timeout(3_000),
          },
        );
        if (statusRes.ok) {
          const status = (await statusRes.json()) as InternalStatusSnapshot;
          if (status.ready && status.pgListener.connected) {
            return status;
          }
          lastError = `ready=${String(status.ready)} pgListener.connected=${String(status.pgListener.connected)}`;
        } else {
          lastError = `/api/internal/status returned ${statusRes.status}`;
        }
      } else {
        lastError = `/api/trpc/health returned ${healthRes.status}`;
      }
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
    }
    await delay(250);
  }

  const recentLogs = options.getLogs
    ? options.getLogs().slice(-20).join("\n")
    : "";
  throw new Error(
    `Server at ${options.baseUrl} failed to become ready (${lastError}).\nRecent logs:\n${recentLogs}`,
  );
}

/**
 * Spawn a real production `next start` server on an isolated loopback port.
 */
export async function startProductionNextServer(options: {
  repoRoot: string;
  databaseUrl: string;
  port?: number;
  databasePoolMax?: number;
  authSecret?: string;
  opsMetricsToken?: string;
  maxOldSpaceSizeMb?: number;
  lockDagAssert?: boolean;
  registerCleanup?: (fn: () => Promise<void>) => () => void;
}): Promise<RunningNextServer> {
  const port = options.port ?? (await allocateFreeLoopbackPort());
  const baseUrl = `http://127.0.0.1:${port}`;
  const authSecret = options.authSecret ?? randomBytes(32).toString("hex");
  const opsMetricsToken =
    options.opsMetricsToken ?? randomBytes(24).toString("hex");
  const nextBin = path.join(
    options.repoRoot,
    "node_modules",
    "next",
    "dist",
    "bin",
    "next",
  );

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    NODE_ENV: "production",
    NEXT_TELEMETRY_DISABLED: "1",
    NEXT_MANUAL_SIG_HANDLE: "1",
    SHBS_LOCK_DAG_ASSERT: options.lockDagAssert === false ? "0" : "1",
    DATABASE_URL: options.databaseUrl,
    DATABASE_POOL_MAX: String(options.databasePoolMax ?? 15),
    AUTH_SECRET: authSecret,
    AUTH_TRUST_HOST: "true",
    AUTH_URL: BENCH_CANONICAL_AUTH_URL,
    SIGNUP_TRUST_PROXY: "true",
    OPS_METRICS_TOKEN: opsMetricsToken,
    // Match production docker-compose.yml (`NODE_OPTIONS=--max-old-space-size=640`).
    NODE_OPTIONS: `--max-old-space-size=${options.maxOldSpaceSizeMb ?? 640}`,
    // Explicitly override every SMTP/email/bootstrap variable in src/env.js with
    // empty strings (not delete) so Next.js's built-in `.env` loader cannot load
    // real mail credentials or bootstrap admins (`emptyStringAsUndefined: true`).
    AUTH_BOOTSTRAP_ADMIN_EMAILS: "",
    SMTP_HOST: "",
    SMTP_PORT: "",
    SMTP_USER: "",
    SMTP_PASSWORD: "",
    SMTP_PASS: "",
    SMTP_SECURE: "",
    SMTP_FROM: "",
    SMTP_SECURITY_USER: "",
    SMTP_SECURITY_PASSWORD: "",
    SMTP_PROGRAM_USER: "",
    SMTP_PROGRAM_PASSWORD: "",
    EMAIL_FROM: "",
    EMAIL_FROM_NAME: "",
    EMAIL_SECURITY_FROM: "",
    EMAIL_PROGRAM_FROM: "",
  };
  for (const key of Object.keys(env)) {
    if (
      /^(?:SMTP_|EMAIL_FROM(?:_|$)|EMAIL_SECURITY_FROM$|EMAIL_PROGRAM_FROM$)/.test(
        key,
      )
    ) {
      env[key] = "";
    }
  }

  const child = spawn(
    process.execPath,
    [nextBin, "start", "-H", "127.0.0.1", "-p", String(port)],
    {
      cwd: options.repoRoot,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    },
  );

  const logs: string[] = [];
  const pushChunk = (prefix: string, chunk: Buffer) => {
    for (const line of chunk.toString("utf8").split(/\r?\n/)) {
      if (!line.trim()) continue;
      logs.push(`${prefix}${line}`);
      if (logs.length > 400) logs.shift();
    }
  };
  child.stdout?.on("data", (buf: Buffer) => pushChunk("", buf));
  child.stderr?.on("data", (buf: Buffer) => pushChunk("[stderr] ", buf));

  let exited = false;
  let exitInfo: { exitCode: number | null; exitSignal: string | null } = {
    exitCode: null,
    exitSignal: null,
  };
  const exitPromise = new Promise<{
    exitCode: number | null;
    exitSignal: string | null;
  }>((resolve) => {
    child.once("error", (err) => {
      logs.push(`[spawn-error] ${err.message}`);
      exited = true;
      exitInfo = { exitCode: 1, exitSignal: null };
      resolve(exitInfo);
    });
    child.once("exit", (code, signal) => {
      exited = true;
      exitInfo = { exitCode: code, exitSignal: signal };
      resolve(exitInfo);
    });
  });

  const stopServer = async () => {
    if (exited) return exitInfo;
    child.kill("SIGTERM");
    const result = await Promise.race([
      exitPromise,
      delay(8_000, undefined, { ref: false }).then(() => null),
    ]);
    if (result) return result;
    if (!exited) {
      child.kill("SIGKILL");
      return exitPromise;
    }
    return exitInfo;
  };

  // Register cleanup BEFORE awaiting readiness so signals during server boot kill the child.
  const unregisterCleanup = options.registerCleanup?.(async () => {
    await stopServer();
  });

  try {
    await waitForServerReady({
      baseUrl,
      opsMetricsToken,
      timeoutMs: 60_000,
      getLogs: () => logs,
      isExited: () => exited,
    });
  } catch (error) {
    unregisterCleanup?.();
    if (!exited) {
      child.kill("SIGKILL");
      await Promise.race([
        exitPromise,
        delay(3_000, undefined, { ref: false }),
      ]);
    }
    throw error;
  }

  return {
    port,
    baseUrl,
    authOrigin: BENCH_CANONICAL_AUTH_URL,
    opsMetricsToken,
    authSecret,
    child,
    getLogs: () => [...logs],

    async fetchStatus(): Promise<InternalStatusSnapshot> {
      const res = await fetch(`${baseUrl}/api/internal/status`, {
        headers: { authorization: `Bearer ${opsMetricsToken}` },
        signal: AbortSignal.timeout(5_000),
      });
      if (!res.ok) {
        throw new Error(`/api/internal/status returned ${res.status}`);
      }
      return (await res.json()) as InternalStatusSnapshot;
    },

    async fetchMetrics(): Promise<string> {
      const res = await fetch(`${baseUrl}/api/internal/metrics`, {
        headers: { authorization: `Bearer ${opsMetricsToken}` },
        signal: AbortSignal.timeout(5_000),
      });
      if (!res.ok) {
        throw new Error(`/api/internal/metrics returned ${res.status}`);
      }
      return res.text();
    },

    signIn(signInOpts) {
      return authenticateViaHttp({
        baseUrl,
        ...signInOpts,
      });
    },

    async stop() {
      unregisterCleanup?.();
      return stopServer();
    },
  };
}
