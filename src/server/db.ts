import { PrismaPg } from "@prisma/adapter-pg";
import { Pool, type PoolConfig } from "pg";

import { env } from "~/env";
import { PrismaClient } from "../../generated/prisma";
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

const DB_POOL_MAX = 20;
const DB_POOL_PRESSURE_WARN_INTERVAL_MS = 10_000;

const globalForPrisma = globalThis as unknown as {
  prisma: PrismaClient | undefined;
  prismaPool: Pool | undefined;
  prismaDatabaseUrl: string | undefined;
  prismaPoolPressureWarnAt: number | undefined;
};

function checkPoolPressure(pool: Pool): void {
  const total = pool.totalCount;
  const idle = pool.idleCount;
  const waiting = pool.waitingCount;
  const active = Math.max(0, total - idle);
  if (waiting > 0 || active / DB_POOL_MAX >= 0.8) {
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
        max: DB_POOL_MAX,
      });
    }
  }
}

function instrumentPool(pool: Pool): Pool {
  pool.on("acquire", () => {
    checkPoolPressure(pool);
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
        checkPoolPressure(pool);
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
        checkPoolPressure(pool);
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
  const poolConfig: PoolConfig = {
    // Docker builds skip env validation and import server routes without secrets.
    // Leave the pool unconfigured until runtime; importing never needs a connection.
    // Normal runtime env validation still requires a valid DATABASE_URL.
    connectionString,
    max: DB_POOL_MAX,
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
    pool = instrumentPool(new Pool(poolConfig));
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

  const client = new PrismaClient({
    adapter,
    log:
      env.NODE_ENV === "development" ? ["query", "error", "warn"] : ["error"],
  });
  return { client, pool };
};

/** Under tests, a rejected database URL must never instantiate a driver pool or
 * reach PostgreSQL during setup, import-time queries or afterAll cleanup, while
 * allowing unit tests that import routes/modules without querying DB (or calling
 * $disconnect in teardown) to run without PostgreSQL. */
function createRejectedTestDatabase(guardError: Error): PrismaClient {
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
  return new Proxy({} as PrismaClient, {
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

let resolvedDb: PrismaClient;
if (testDatabaseGuardError) {
  resolvedDb = createRejectedTestDatabase(testDatabaseGuardError);
} else {
  // In test mode, only reuse a cached client when its bound DATABASE_URL matches.
  const cachedDb =
    !isTestRuntime || globalForPrisma.prismaDatabaseUrl === env.DATABASE_URL
      ? globalForPrisma.prisma
      : undefined;
  let baseDb: PrismaClient;
  if (cachedDb) {
    baseDb = cachedDb;
  } else {
    const created = createPrismaClient(normalizedUrl);
    baseDb = created.client;
    globalForPrisma.prismaPool = created.pool;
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
  if (!pool) {
    return {
      configured: false,
      total: 0,
      idle: 0,
      waiting: 0,
      active: 0,
      max: DB_POOL_MAX,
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
    max: DB_POOL_MAX,
  };
});

export const db: PrismaClient = resolvedDb;
