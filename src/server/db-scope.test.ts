import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "../../generated/prisma";
import { db } from "~/server/db";
import { scopedDatabase, unwrapDatabaseClient } from "~/server/db-scope";
import {
  getPgListenerStatus,
  resetNotifyBusForTest,
  subscribeNotifyChannel,
} from "~/server/realtime/notify-bus";
import { inTransaction } from "~/server/transactions";
import { assertIsolatedTestDatabase } from "~/test/database-guard";
import { resetTestDatabase } from "~/test/db-reset";

assertIsolatedTestDatabase(process.env.DATABASE_URL);

afterEach(() => {
  resetNotifyBusForTest();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

afterAll(async () => {
  try {
    await resetTestDatabase(db);
  } finally {
    await db.$disconnect();
  }
});

describe("db-scope nested savepoint pg_notify coalescing", () => {
  it("merges committed nested savepoint notifications into outer commit on the root client and discards rolled-back savepoints", async () => {
    const received: string[] = [];
    const unsubSchedule = subscribeNotifyChannel("shbs_schedule", (payload) => {
      received.push(`schedule:${payload}`);
    });
    const unsubI18n = subscribeNotifyChannel("shbs_i18n", (payload) => {
      received.push(`i18n:${payload}`);
    });

    const PRISMA_TX_SCOPE_SYMBOL = Symbol.for(
      "prisma.client.transaction.scope_context",
    );
    const sharedScopeState = { stack: [] as string[] };
    const rootExecuteRawUnsafe = vi.fn().mockResolvedValue(1);
    const outerTxExecuteRawUnsafe = vi
      .fn()
      .mockRejectedValue(new Error("P2028: Transaction already closed"));

    const makeMockTx = (scopeId: string) => {
      const txObj: Record<string | symbol, unknown> = {
        [PRISMA_TX_SCOPE_SYMBOL]: {
          txId: "tx-1",
          scopeId,
          scopeState: sharedScopeState,
        },
        $executeRawUnsafe: outerTxExecuteRawUnsafe,
        sessionPlanCohort: {
          update: vi.fn().mockResolvedValue({ id: "c1" }),
        },
        messageOverride: {
          upsert: vi.fn().mockResolvedValue({ id: "m1" }),
        },
        $transaction: vi.fn(
          async (work: (inner: unknown) => Promise<unknown>) =>
            work(makeMockTx(`${scopeId}-child`)),
        ),
      };
      return txObj;
    };

    const rootClient = {
      $executeRawUnsafe: rootExecuteRawUnsafe,
      $transaction: vi.fn(
        async (work: (outer: unknown) => Promise<unknown>) =>
          work(makeMockTx("outer")),
      ),
    };

    const scoped = scopedDatabase(rootClient as unknown as PrismaClient);

    try {
      vi.stubEnv("VITEST", "");
      vi.stubEnv("NODE_ENV", "production");

      // 1. Committed nested savepoint merges into outer; rolled-back nested savepoint is discarded.
      await scoped.$transaction(async (outerTx) => {
        await outerTx.sessionPlanCohort.update({
          where: { id: "c1" },
          data: {},
        });

        // Inner savepoint 1: commits -> should NOT dispatch yet, should merge into outer.
        await outerTx.$transaction(async (innerTx) => {
          await innerTx.messageOverride.upsert({
            where: { id: "m1" } as never,
            create: {} as never,
            update: {} as never,
          });
        });

        // Nothing must have fired before outer commits!
        expect(received).toEqual([]);
        expect(rootExecuteRawUnsafe).not.toHaveBeenCalled();
        expect(outerTxExecuteRawUnsafe).not.toHaveBeenCalled();

        // Inner savepoint 2: rolls back -> notifications from it must be discarded.
        await expect(
          outerTx.$transaction(async (innerTx) => {
            await (
              innerTx as unknown as {
                sessionTuteeExcuse?: { create: (arg: unknown) => Promise<unknown> };
              }
            ).sessionTuteeExcuse?.create({});
            // Also mutate a tracked model inside the rolled-back savepoint.
            await innerTx.sessionPlanCohort.update({
              where: { id: "c2" },
              data: {},
            });
            throw new Error("INNER_SAVEPOINT_ROLLBACK");
          }),
        ).rejects.toThrow("INNER_SAVEPOINT_ROLLBACK");
      });

      // Outer committed: notifications from outer + committed savepoint delivered ONCE via root client.
      await vi.waitFor(
        () => {
          expect(received).toEqual([
            "schedule:sessionPlanCohort",
            "i18n:override",
          ]);
          expect(rootExecuteRawUnsafe).toHaveBeenCalledTimes(1);
        },
        { timeout: 5_000, interval: 15 },
      );
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(outerTxExecuteRawUnsafe).not.toHaveBeenCalled();
      expect(getPgListenerStatus().publishErrors).toBe(0);

      // 2. Outer rollback discards BOTH outer and previously-committed nested savepoint notifications.
      received.length = 0;
      rootExecuteRawUnsafe.mockClear();

      await expect(
        scoped.$transaction(async (outerTx) => {
          await outerTx.$transaction(async (innerTx) => {
            await innerTx.messageOverride.upsert({
              where: { id: "m2" } as never,
              create: {} as never,
              update: {} as never,
            });
          });
          throw new Error("OUTER_ROLLBACK");
        }),
      ).rejects.toThrow("OUTER_ROLLBACK");

      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(received).toEqual([]);
      expect(rootExecuteRawUnsafe).not.toHaveBeenCalled();
      expect(outerTxExecuteRawUnsafe).not.toHaveBeenCalled();
    } finally {
      unsubSchedule();
      unsubI18n();
    }
  }, 10_000);

  it("real PostgreSQL nested savepoints emit pg_notify via root client with zero P2028 errors and suppress rolled-back inner/outer writes", async () => {
    await resetTestDatabase(db);
    const receivedI18n: string[] = [];
    const receivedSchedule: string[] = [];
    const unsubI18n = subscribeNotifyChannel("shbs_i18n", (payload) => {
      receivedI18n.push(payload);
    });
    const unsubSchedule = subscribeNotifyChannel("shbs_schedule", (payload) => {
      receivedSchedule.push(payload);
    });

    const rawRoot = unwrapDatabaseClient(db) as {
      $executeRawUnsafe: (
        query: string,
        ...values: unknown[]
      ) => Promise<unknown>;
    };
    const originalExecuteRawUnsafe = rawRoot.$executeRawUnsafe;
    const pendingPublishes: Promise<unknown>[] = [];
    const executeSpy = vi
      .spyOn(rawRoot, "$executeRawUnsafe")
      .mockImplementation((query: string, ...values: unknown[]) => {
        const promise = originalExecuteRawUnsafe.call(
          rawRoot,
          query,
          ...values,
        );
        if (query.includes("pg_notify")) {
          pendingPublishes.push(promise);
        }
        return promise;
      });

    try {
      // Enable actual SQL SELECT pg_notify(...) execution against PostgreSQL 16.
      vi.stubEnv("VITEST", "");
      vi.stubEnv("NODE_ENV", "production");

      const errorsBefore = getPgListenerStatus().publishErrors;

      // Case A: outer commits with one committed savepoint and one rolled-back savepoint.
      await inTransaction(db, async (tx) => {
        await tx.room.create({
          data: { id: "outer-room", name: "Outer Room" },
        });

        // Committed nested savepoint (tracked i18n mutation).
        await inTransaction(tx, async (sp1) => {
          await sp1.messageOverride.create({
            data: {
              locale: "en",
              key: "savepoint.committed",
              value: "Committed",
            },
          });
        });

        // Must NOT have emitted before outer commits.
        expect(receivedI18n).toEqual([]);
        expect(receivedSchedule).toEqual([]);

        // Rolled-back nested savepoint (tracked schedule mutation).
        await expect(
          inTransaction(tx, async (sp2) => {
            await sp2.schoolCalendarDay.create({
              data: {
                date: "2027-06-15",
                isSchoolDay: false,
                note: "Should rollback",
              },
            });
            throw new Error("SAVEPOINT_ABORT");
          }),
        ).rejects.toThrow("SAVEPOINT_ABORT");
      });

      await vi.waitFor(
        () => {
          expect(receivedI18n).toContain("override");
          expect(receivedSchedule).toContain("room");
          expect(pendingPublishes.length).toBeGreaterThan(0);
        },
        { timeout: 5_000, interval: 15 },
      );
      await Promise.allSettled(pendingPublishes);
      await Promise.resolve();

      expect(getPgListenerStatus().publishErrors).toBe(errorsBefore);
      expect(receivedI18n).toContain("override");
      // Outer room mutation committed, while rolled-back savepoint's schoolCalendarDay must NOT leak.
      expect(receivedSchedule).toContain("room");
      expect(receivedSchedule).not.toContain("schoolCalendarDay");

      // Case B: nested savepoint commits inside an outer transaction that then rolls back.
      receivedI18n.length = 0;
      pendingPublishes.length = 0;
      await expect(
        inTransaction(db, async (tx) => {
          await inTransaction(tx, async (sp) => {
            await sp.messageOverride.create({
              data: {
                locale: "en",
                key: "savepoint.outer_rollback",
                value: "Should never broadcast",
              },
            });
          });
          throw new Error("OUTER_ABORT");
        }),
      ).rejects.toThrow("OUTER_ABORT");

      await new Promise<void>((resolve) => setImmediate(resolve));

      expect(pendingPublishes).toEqual([]);
      expect(receivedI18n).toEqual([]);
      expect(getPgListenerStatus().publishErrors).toBe(errorsBefore);
    } finally {
      executeSpy.mockRestore();
      unsubI18n();
      unsubSchedule();
    }
  }, 15_000);
});
