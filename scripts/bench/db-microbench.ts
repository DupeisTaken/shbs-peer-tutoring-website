import { performance } from "node:perf_hooks";
import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient } from "../../generated/prisma";
import type { AppPrismaClient } from "../../src/server/db";
import { assertIsolatedTestDatabase } from "../../src/server/database-test-safety";
import { utcDatabaseUrl } from "../../src/server/database-url";
import { LockDagViolationError } from "../../src/server/lock-dag";
import type { IsolatedPgInstance } from "./pg-docker";
import { summarizeLatencies } from "./stats";
import type { DbMicrobenchResult } from "./types";

class BenchRollbackSentinel extends Error {
  constructor() {
    super("BENCH_ROLLBACK_SENTINEL");
  }
}

/**
 * Measure `allocateSlotCohort` directly against real PostgreSQL 16 inside
 * rolled-back transactions with `SHBS_LOCK_DAG_ASSERT=1` enabled, capturing
 * exact `pg_stat_statements` SQL query counts and `p50`/`p95`/`p99` latency.
 */
export async function runAllocateSlotCohortBenchmark(options: {
  pg: IsolatedPgInstance;
  iterations: number;
  warmupIterations?: number;
}): Promise<DbMicrobenchResult> {
  const { pg } = options;
  assertIsolatedTestDatabase(pg.databaseUrl);

  const prevLockDag = process.env.SHBS_LOCK_DAG_ASSERT;
  const prevDatabaseUrl = process.env.DATABASE_URL;
  const prevSkipEnv = process.env.SKIP_ENV_VALIDATION;
  let db: PrismaClient | null = null;

  try {
    process.env.SHBS_LOCK_DAG_ASSERT = "1";
    process.env.DATABASE_URL = pg.databaseUrl;
    process.env.SKIP_ENV_VALIDATION = "1";

    const [{ allocateSlotCohort }, { inTransaction }] = await Promise.all([
      import("../../src/server/room-allocation"),
      import("../../src/server/transactions"),
    ]);

    db = new PrismaClient({
      adapter: new PrismaPg({
        connectionString: utcDatabaseUrl(pg.databaseUrl),
        max: 2,
      }),
    });
    const targetSlot = await db.timeSlot.findFirst({
      where: { active: true },
      orderBy: [{ dayOfWeek: "asc" }, { startMin: "asc" }],
      select: { id: true, dayOfWeek: true, startMin: true, endMin: true },
    });
    if (!targetSlot) {
      throw new Error(
        "No active time slot found for allocateSlotCohort bench.",
      );
    }

    const activePairingsInSlot = await db.pairing.findMany({
      where: {
        timeSlotId: targetSlot.id,
        scheduleConfirmed: true,
        term: { active: true },
      },
      select: { id: true, groupId: true },
    });
    const cohortPairings = activePairingsInSlot.length;
    const cohortGroups = new Set(
      activePairingsInSlot
        .map((p) => p.groupId)
        .filter((g): g is string => Boolean(g)),
    ).size;

    const warmupIterations = options.warmupIterations ?? 4;
    const measuredIterations = Math.max(5, options.iterations);

    const runOnce = async () => {
      try {
        await inTransaction(db as unknown as AppPrismaClient, async (tx) => {
          await allocateSlotCohort(tx, targetSlot, { activeOnly: true });
          throw new BenchRollbackSentinel();
        });
      } catch (err) {
        if (err instanceof BenchRollbackSentinel) return;
        throw err;
      }
    };

    for (let i = 0; i < warmupIterations; i++) {
      await runOnce();
    }

    await pg.resetPgStatStatements();
    const samplesMs: number[] = [];
    let okCount = 0;
    let errorCount = 0;
    let lockDagViolations = 0;
    const statusCounts: Record<string, number> = {};
    const startedAt = performance.now();

    for (let i = 0; i < measuredIterations; i++) {
      const iterStart = performance.now();
      try {
        await runOnce();
        samplesMs.push(performance.now() - iterStart);
        okCount += 1;
        statusCounts.ok = (statusCounts.ok ?? 0) + 1;
      } catch (err) {
        samplesMs.push(performance.now() - iterStart);
        errorCount += 1;
        if (err instanceof LockDagViolationError) {
          lockDagViolations += 1;
          statusCounts.lock_dag_violation =
            (statusCounts.lock_dag_violation ?? 0) + 1;
        } else {
          statusCounts.error = (statusCounts.error ?? 0) + 1;
        }
      }
    }

    const durationMs = performance.now() - startedAt;
    const sql = await pg.snapshotPgStatStatements(measuredIterations);
    const latency = summarizeLatencies(samplesMs, {
      okCount,
      errorCount,
      statusCounts,
      durationMs,
    });

    return {
      name: "db-allocate-slot-cohort",
      measuredIterations,
      warmupIterations,
      cohortPairings,
      cohortGroups,
      lockDagAssertEnabled: true,
      lockDagViolations,
      latency,
      sql,
      notes: `Direct real-PG16 allocateSlotCohort on slot ${targetSlot.id} (${cohortPairings} confirmed pairings, ${cohortGroups} combined groups) inside rolled-back transactions with SHBS_LOCK_DAG_ASSERT=1.`,
    };
  } finally {
    if (prevLockDag === undefined) delete process.env.SHBS_LOCK_DAG_ASSERT;
    else process.env.SHBS_LOCK_DAG_ASSERT = prevLockDag;
    if (prevDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = prevDatabaseUrl;
    if (prevSkipEnv === undefined) delete process.env.SKIP_ENV_VALIDATION;
    else process.env.SKIP_ENV_VALIDATION = prevSkipEnv;
    await db?.$disconnect();
  }
}
