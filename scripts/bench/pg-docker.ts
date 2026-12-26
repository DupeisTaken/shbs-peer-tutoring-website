import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { Pool } from "pg";
import type { PgStatementTopQuery, PgStatementsSnapshot } from "./types";

export const BENCH_DB_NAME = "shbs_bench_test";
export const BENCH_DB_USER = "postgres";
export const BENCH_PG_MAX_CONNECTIONS = 40;

export async function allocateFreeLoopbackPort(): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const server = net.createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (!address || typeof address === "string") {
        server.close(() =>
          reject(new Error("Failed to allocate loopback port.")),
        );
        return;
      }
      const { port } = address;
      server.close((err) => {
        if (err) reject(err);
        else resolve(port);
      });
    });
  });
}

export interface IsolatedPgInstance {
  runId: string;
  projectName: string;
  composeFile: string;
  workDir: string;
  networkName: string;
  port: number;
  password: string;
  databaseName: string;
  user: string;
  databaseUrl: string;
  containerDatabaseUrl: string;
  maxConnections: number;
  pool: Pool;
  resetPgStatStatements: () => Promise<void>;
  snapshotPgStatStatements: (
    measuredRequests: number,
  ) => Promise<PgStatementsSnapshot>;
  queryActiveConnections: () => Promise<{
    appConnections: number;
    listenerConnections: number;
    totalConnections: number;
  }>;
  sendPgNotify: (channel: string, payload: string) => Promise<void>;
  terminatePgListenerBackend: () => Promise<number>;
  databaseExists: (dbName: string) => Promise<boolean>;
  cleanup: () => Promise<void>;
}

function runDocker(args: string[], env?: NodeJS.ProcessEnv): string {
  return execFileSync("docker", args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: env ?? process.env,
    maxBuffer: 16 * 1024 * 1024,
  }).trim();
}

export async function startIsolatedPostgres16(options: {
  repoRoot: string;
  runId: string;
  maxConnections?: number;
  registerCleanup?: (fn: () => Promise<void>) => () => void;
}): Promise<IsolatedPgInstance> {
  const maxConnections = options.maxConnections ?? BENCH_PG_MAX_CONNECTIONS;
  const port = await allocateFreeLoopbackPort();
  const password = `bench_${randomBytes(12).toString("hex")}`;
  const projectName = `shbs-bench-${options.runId.toLowerCase().replace(/[^a-z0-9]/g, "")}`;
  const workDir = path.join(
    options.repoRoot,
    ".validation",
    `bench-${options.runId}`,
  );
  mkdirSync(workDir, { recursive: true });

  const composeFile = path.join(workDir, "docker-compose.bench.yml");
  const composeYaml = `services:
  db:
    image: postgres:16-alpine
    shm_size: 128m
    ports:
      - "127.0.0.1:${port}:5432"
    command:
      - postgres
      - -c
      - max_connections=${maxConnections}
      - -c
      - shared_buffers=128MB
      - -c
      - effective_cache_size=384MB
      - -c
      - work_mem=4MB
      - -c
      - maintenance_work_mem=64MB
      - -c
      - temp_buffers=8MB
      - -c
      - wal_buffers=4MB
      - -c
      - max_wal_size=256MB
      - -c
      - min_wal_size=64MB
      - -c
      - wal_compression=pglz
      - -c
      - shared_preload_libraries=pg_stat_statements
      - -c
      - pg_stat_statements.max=5000
      - -c
      - pg_stat_statements.track=all
      - -c
      - log_min_duration_statement=500
      - -c
      - log_lock_waits=on
      - -c
      - deadlock_timeout=1s
    environment:
      POSTGRES_USER: ${BENCH_DB_USER}
      POSTGRES_PASSWORD: ${password}
      POSTGRES_DB: ${BENCH_DB_NAME}
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U ${BENCH_DB_USER} -d ${BENCH_DB_NAME}"]
      interval: 1s
      timeout: 3s
      retries: 30
`;
  writeFileSync(composeFile, composeYaml, "utf8");

  const composeEnv: NodeJS.ProcessEnv = {
    ...process.env,
    COMPOSE_FILE: composeFile,
    COMPOSE_PROJECT_NAME: projectName,
  };

  let pool: Pool | undefined;
  let cleaned = false;

  const cleanup = async () => {
    if (cleaned) return;
    cleaned = true;
    try {
      await pool?.end();
    } catch {
      /* ignore pool close errors during teardown */
    }
    try {
      runDocker(
        [
          "compose",
          "-p",
          projectName,
          "-f",
          composeFile,
          "down",
          "-v",
          "--remove-orphans",
        ],
        composeEnv,
      );
    } catch {
      /* best-effort container cleanup */
    }
    try {
      rmSync(workDir, { recursive: true, force: true });
    } catch {
      /* ignore directory cleanup errors */
    }
  };

  const databaseUrl = `postgresql://${BENCH_DB_USER}:${password}@127.0.0.1:${port}/${BENCH_DB_NAME}`;
  const containerDatabaseUrl = `postgresql://${BENCH_DB_USER}:${password}@db:5432/${BENCH_DB_NAME}`;
  const networkName = `${projectName}_default`;
  let pgStatStatementsAvailable = false;

  // Register cleanup BEFORE `docker compose up` so SIGINT/SIGTERM during PG boot tears down cleanly.
  const unregisterCleanup = options.registerCleanup?.(cleanup);

  try {
    runDocker(
      [
        "compose",
        "-p",
        projectName,
        "-f",
        composeFile,
        "up",
        "-d",
        "--wait",
        "db",
      ],
      composeEnv,
    );

    pool = new Pool({
      connectionString: databaseUrl,
      max: 4,
      application_name: "shbs-bench-observer",
      connectionTimeoutMillis: 10_000,
    });

    // Enable pg_stat_statements for exact SQL query counting and timing.
    // Retry briefly because postgres:16-alpine performs a one-time restart right
    // after initdb finishes, which can terminate the very first connection.
    let lastStatErr: unknown;
    for (let attempt = 1; attempt <= 8; attempt++) {
      try {
        await pool.query("CREATE EXTENSION IF NOT EXISTS pg_stat_statements");
        await pool.query("SELECT pg_stat_statements_reset()");
        pgStatStatementsAvailable = true;
        break;
      } catch (error) {
        lastStatErr = error;
        await new Promise((resolve) => setTimeout(resolve, 400 * attempt));
      }
    }
    if (!pgStatStatementsAvailable) {
      console.warn(
        "[bench] pg_stat_statements unavailable after retries:",
        lastStatErr instanceof Error
          ? lastStatErr.message
          : String(lastStatErr),
      );
    }
  } catch (error) {
    unregisterCleanup?.();
    await cleanup();
    throw error;
  }

  const activePool = pool;

  return {
    runId: options.runId,
    projectName,
    composeFile,
    workDir,
    networkName,
    port,
    password,
    databaseName: BENCH_DB_NAME,
    user: BENCH_DB_USER,
    databaseUrl,
    containerDatabaseUrl,
    maxConnections,
    pool: activePool,

    async resetPgStatStatements() {
      if (!pgStatStatementsAvailable) return;
      await activePool.query("SELECT pg_stat_statements_reset()");
    },

    async snapshotPgStatStatements(
      measuredRequests: number,
    ): Promise<PgStatementsSnapshot> {
      if (!pgStatStatementsAvailable) {
        return {
          available: false,
          totalCalls: 0,
          totalExecTimeMs: 0,
          totalRows: 0,
          queriesPerRequest: 0,
          topQueries: [],
        };
      }
      const { rows } = await activePool.query<{
        query: string;
        calls: string;
        total_exec_time: number;
        mean_exec_time: number;
        rows: string;
      }>(`
        SELECT
          regexp_replace(query, '\\s+', ' ', 'g') AS query,
          calls::text AS calls,
          total_exec_time,
          mean_exec_time,
          rows::text AS rows
        FROM pg_stat_statements
        WHERE dbid = (SELECT oid FROM pg_database WHERE datname = current_database())
          AND query NOT ILIKE '%pg_stat_statements%'
          AND query NOT ILIKE '%pg_stat_activity%'
          AND query NOT ILIKE '%pg_notify%'
          AND query NOT ILIKE '%pg_terminate_backend%'
        ORDER BY total_exec_time DESC
      `);

      let totalCalls = 0;
      let totalExecTimeMs = 0;
      let totalRows = 0;
      const topQueries: PgStatementTopQuery[] = [];

      for (const row of rows) {
        const calls = Number.parseInt(row.calls, 10) || 0;
        const execMs = Number(row.total_exec_time) || 0;
        const meanMs = Number(row.mean_exec_time) || 0;
        const rowCount = Number.parseInt(row.rows, 10) || 0;
        totalCalls += calls;
        totalExecTimeMs += execMs;
        totalRows += rowCount;
        if (topQueries.length < 5) {
          topQueries.push({
            query: row.query.slice(0, 180),
            calls,
            totalExecTimeMs: Math.round(execMs * 100) / 100,
            meanExecTimeMs: Math.round(meanMs * 100) / 100,
            rows: rowCount,
          });
        }
      }

      const denom = Math.max(1, measuredRequests);
      return {
        available: true,
        totalCalls,
        totalExecTimeMs: Math.round(totalExecTimeMs * 100) / 100,
        totalRows,
        queriesPerRequest: Math.round((totalCalls / denom) * 100) / 100,
        topQueries,
      };
    },

    async queryActiveConnections() {
      const { rows } = await activePool.query<{
        application_name: string;
        cnt: string;
      }>(`
        SELECT application_name, count(*)::text AS cnt
        FROM pg_stat_activity
        WHERE datname = current_database()
        GROUP BY application_name
      `);
      let appConnections = 0;
      let listenerConnections = 0;
      let totalConnections = 0;
      for (const row of rows) {
        const n = Number.parseInt(row.cnt, 10) || 0;
        totalConnections += n;
        if (row.application_name === "shbs-web") appConnections += n;
        if (row.application_name === "shbs-pg-listener")
          listenerConnections += n;
      }
      return { appConnections, listenerConnections, totalConnections };
    },

    async sendPgNotify(channel: string, payload: string) {
      await activePool.query("SELECT pg_notify($1, $2)", [channel, payload]);
    },

    async terminatePgListenerBackend() {
      const { rows } = await activePool.query<{ terminated: boolean }>(`
        SELECT pg_terminate_backend(pid) AS terminated
        FROM pg_stat_activity
        WHERE datname = current_database()
          AND application_name = 'shbs-pg-listener'
          AND pid <> pg_backend_pid()
      `);
      return rows.filter((r) => r.terminated).length;
    },

    async databaseExists(dbName: string) {
      const { rows } = await activePool.query<{ exists: boolean }>(
        "SELECT EXISTS(SELECT 1 FROM pg_database WHERE datname = $1) AS exists",
        [dbName],
      );
      return Boolean(rows[0]?.exists);
    },

    async cleanup() {
      unregisterCleanup?.();
      await cleanup();
    },
  };
}
