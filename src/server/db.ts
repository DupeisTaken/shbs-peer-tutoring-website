import { PrismaPg } from "@prisma/adapter-pg";
import { Pool, type PoolConfig } from "pg";

import { env } from "~/env";
import * as generatedPrisma from "../../generated/prisma";
import type { PrismaClient } from "../../generated/prisma";
import { scopedDatabase } from "./db-scope";
import { utcDatabaseUrl } from "./database-url";
import { schedulingPgOptions } from "./database-options";
import { assertIsolatedTestDatabase } from "./database-test-safety";
import { safeErrorMeta } from "./transactions";
import { logWarn } from "./observability/logger";
import {
  observeDbPoolAcquireDuration,
  recordDbPoolError,
  registerDbPoolMetricsProvider,
} from "./observability/metrics";

export const DEFAULT_DB_POOL_MAX = 20;
export const MIN_DB_POOL_MAX = 1;
export const MAX_DB_POOL_MAX = 50;
const DB_POOL_PRESSURE_WARN_INTERVAL_MS = 10_000;

/**
 * Resolve the bounded `pg.Pool` connection cap from `DATABASE_POOL_MAX`.
 * Defaults to 20 (safe for local/CI); production Compose sets 15 to match
 * PostgreSQL `max_connections=40` on a 2 GiB host with headroom for
 * LISTEN/NOTIFY, migrations, backups, and blue/green overlap.
 */
export function resolveDatabasePoolMax(raw?: string): number {
  if (!raw) return DEFAULT_DB_POOL_MAX;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return DEFAULT_DB_POOL_MAX;
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed)) return DEFAULT_DB_POOL_MAX;
  return Math.min(MAX_DB_POOL_MAX, Math.max(MIN_DB_POOL_MAX, parsed));
}

export const PRISMA_GLOBAL_OMIT = {
  user: {
    passwordHash: true,
  },
} as const;

export type AppPrismaClient = PrismaClient<
  { omit: typeof PRISMA_GLOBAL_OMIT },
  "error"
>;

const globalForPrisma = globalThis as unknown as {
  prisma: AppPrismaClient | undefined;
  prismaSql: typeof generatedPrisma.Prisma.sql | undefined;
  prismaPool: Pool | undefined;
  prismaPoolMax: number | undefined;
  prismaDatabaseUrl: string | undefined;
  prismaPoolPressureWarnAt: number | undefined;
};

function checkPoolPressure(pool: Pool, poolMax: number): void {
  const total = pool.totalCount;
  const idle = pool.idleCount;
  const waiting = pool.waitingCount;
  const active = Math.max(0, total - idle);
  // Only treat queued waiters as pool pressure once the pool has actually ramped
  // to `poolMax`; during cold-start lazy ramp-up (`total < poolMax`), concurrent
  // queries briefly queue while pg.Pool opens additional sockets.
  if ((waiting > 0 && total >= poolMax) || active / poolMax >= 0.8) {
    const now = Date.now();
    if (
      now - (globalForPrisma.prismaPoolPressureWarnAt ?? 0) >=
      DB_POOL_PRESSURE_WARN_INTERVAL_MS
    ) {
      globalForPrisma.prismaPoolPressureWarnAt = now;
      logWarn("db", "pool_pressure", {
        total,
        idle,
        active,
        waiting,
        max: poolMax,
      });
    }
  }
}

function instrumentPool(pool: Pool, poolMax: number): Pool {
  pool.on("acquire", () => {
    checkPoolPressure(pool, poolMax);
  });
  const originalConnect = pool.connect.bind(pool);
  pool.connect = ((callback?: unknown) => {
    const startedAt = performance.now();
    if (typeof callback === "function") {
      return (
        originalConnect as (
          cb: (err: Error | undefined, client: unknown, done: unknown) => void,
        ) => void
      )((err, client, done) => {
        observeDbPoolAcquireDuration((performance.now() - startedAt) / 1000);
        checkPoolPressure(pool, poolMax);
        (
          callback as (
            err: Error | undefined,
            client: unknown,
            done: unknown,
          ) => void
        )(err, client, done);
      });
    }
    const pending = (originalConnect as () => Promise<unknown>)();
    return pending.then(
      (client) => {
        observeDbPoolAcquireDuration((performance.now() - startedAt) / 1000);
        checkPoolPressure(pool, poolMax);
        return client;
      },
      (error: unknown) => {
        observeDbPoolAcquireDuration((performance.now() - startedAt) / 1000);
        throw error;
      },
    );
  }) as Pool["connect"];
  return pool;
}

// Prisma 7 connects through a driver adapter (the connection URL is no longer in the schema).
const createPrismaClient = (connectionString: string | undefined) => {
  const poolMax = resolveDatabasePoolMax(process.env.DATABASE_POOL_MAX);
  const poolConfig: PoolConfig = {
    // Docker builds skip env validation and import server routes without secrets.
    // Leave the pool unconfigured until runtime; importing never needs a connection.
    // Normal runtime env validation still requires a valid DATABASE_URL.
    connectionString,
    max: poolMax,
    connectionTimeoutMillis: 10_000,
    idleTimeoutMillis: 30_000,
    statement_timeout: 30_000,
    lock_timeout: 15_000,
    idle_in_transaction_session_timeout: 30_000,
    application_name: "shbs-web",
  };
  const onPoolError = (error: Error) => {
    recordDbPoolError();
    console.error("[db] pool error", safeErrorMeta(error));
  };

  let pool: Pool | undefined;
  let adapter: PrismaPg;
  if (connectionString) {
    pool = instrumentPool(new Pool(poolConfig), poolMax);
    adapter = new PrismaPg(pool, {
      ...schedulingPgOptions,
      disposeExternalPool: true,
      onPoolError,
    });
  } else {
    adapter = new PrismaPg(poolConfig, {
      ...schedulingPgOptions,
      onPoolError,
    });
  }

  // Explicit `AppPrismaClient` prevents TS from structurally diffing the concrete
  // `{ adapter, log }` generic instantiation against `AppPrismaClient` / `TransactionDb`
  // while preserving `PRISMA_GLOBAL_OMIT` and `"error"` event typing.
  const client: AppPrismaClient = new generatedPrisma.PrismaClient({
    adapter,
    omit: PRISMA_GLOBAL_OMIT,
    transactionOptions: {
      maxWait: 10_000,
      timeout: 20_000,
    },
    log:
      env.NODE_ENV === "development"
        ? ["query", "warn", { emit: "event", level: "error" }]
        : [{ emit: "event", level: "error" }],
  });
  if (typeof client.$on === "function") {
    client.$on("error", (event) => {
      console.error(
        "[db] prisma error",
        safeErrorMeta(
          event instanceof Error
            ? event
            : { name: "PrismaClientError", ...(event as object) },
        ),
      );
    });
  }
  return { client, pool, poolMax };
};

/** Under tests, a rejected database URL must never instantiate a driver pool or
 * reach PostgreSQL during setup, import-time queries or afterAll cleanup, while
 * allowing unit tests that import routes/modules without querying DB (or calling
 * $disconnect in teardown) to run without PostgreSQL. */
function createRejectedTestDatabase(guardError: Error): AppPrismaClient {
  const rejectOperation = () => Promise.reject(guardError);
  const delegateProxy = new Proxy(
    {},
    {
      get(_target, prop) {
        if (
          prop === "then" ||
          typeof prop === "symbol" ||
          prop === "constructor" ||
          prop === "$$typeof"
        ) {
          return undefined;
        }
        return rejectOperation;
      },
    },
  );
  return new Proxy({} as AppPrismaClient, {
    has(_target, prop) {
      if (
        prop === "then" ||
        typeof prop === "symbol" ||
        prop === "constructor" ||
        prop === "$$typeof"
      ) {
        return false;
      }
      return true;
    },
    get(_target, prop) {
      if (prop === "$disconnect") return async () => undefined;
      if (
        prop === "then" ||
        typeof prop === "symbol" ||
        prop === "constructor" ||
        prop === "$$typeof"
      ) {
        return undefined;
      }
      if (prop === "$extends") {
        return () => {
          throw guardError;
        };
      }
      if (typeof prop === "string" && prop.startsWith("$")) {
        return rejectOperation;
      }
      return delegateProxy;
    },
  });
}

// Validate URL syntax eagerly when present (preserves malformed-URL build checks).
const normalizedUrl = env.DATABASE_URL
  ? utcDatabaseUrl(env.DATABASE_URL)
  : undefined;

// Check raw process env so tests mocking ~/env to NODE_ENV="production" stay guarded.
const isTestRuntime =
  Boolean(process.env.VITEST) || process.env.NODE_ENV === "test";

let testDatabaseGuardError: Error | undefined;
if (isTestRuntime) {
  try {
    assertIsolatedTestDatabase(env.DATABASE_URL);
  } catch (error) {
    testDatabaseGuardError =
      error instanceof Error ? error : new Error(String(error));
  }
}

let resolvedDb: AppPrismaClient;
if (testDatabaseGuardError) {
  resolvedDb = createRejectedTestDatabase(testDatabaseGuardError);
} else {
  // In test mode, only reuse a cached client when its bound DATABASE_URL matches.
  const cachedDb =
    !isTestRuntime || globalForPrisma.prismaDatabaseUrl === env.DATABASE_URL
      ? globalForPrisma.prisma
      : undefined;
  let baseDb: AppPrismaClient;
  if (cachedDb) {
    baseDb = cachedDb;
  } else {
    const created = createPrismaClient(normalizedUrl);
    baseDb = created.client;
    globalForPrisma.prismaPool = created.pool;
    globalForPrisma.prismaPoolMax = created.poolMax;
    if ("Prisma" in generatedPrisma) {
      globalForPrisma.prismaSql = generatedPrisma.Prisma?.sql;
    }
  }
  resolvedDb = scopedDatabase(baseDb);

  // Cache on globalThis in all environments (including production) so separate
  // Next.js server entry bundles share one bounded pool and graceful shutdown
  // disconnects the single live pool cleanly.
  globalForPrisma.prisma = baseDb;
  if (!cachedDb) globalForPrisma.prismaDatabaseUrl = env.DATABASE_URL;
}

registerDbPoolMetricsProvider(() => {
  const pool = globalForPrisma.prismaPool;
  const max =
    globalForPrisma.prismaPoolMax ??
    resolveDatabasePoolMax(process.env.DATABASE_POOL_MAX);
  if (!pool) {
    return {
      configured: false,
      total: 0,
      idle: 0,
      waiting: 0,
      active: 0,
      max,
    };
  }
  const total = pool.totalCount;
  const idle = pool.idleCount;
  const waiting = pool.waitingCount;
  const active = Math.max(0, total - idle);
  return {
    configured: true,
    total,
    idle,
    waiting,
    active,
    max,
  };
});

export const db: AppPrismaClient = resolvedDb;
