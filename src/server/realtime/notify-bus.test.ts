import { afterEach, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "../../../generated/prisma";
import { scopedDatabase } from "~/server/db-scope";
import { notificationsForModelMutation } from "./model-channels";
import {
  dispatchLocalNotify,
  getPgListenerStatus,
  isPgListenerConnected,
  publishPgNotifications,
  resetNotifyBusForTest,
  setPgListenerConnectedForTest,
  stopPgListener,
  subscribeNotifyChannel,
} from "./notify-bus";
import {
  renderPrometheusMetrics,
  resetObservabilityForTest,
} from "~/server/observability/metrics";

afterEach(() => {
  resetNotifyBusForTest();
  resetObservabilityForTest();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("realtime notify bus", () => {
  it("maps Prisma model write methods to exact channels and ignores read methods", () => {
    expect(notificationsForModelMutation("sessionPlanCohort", "findMany", [])).toEqual([]);
    expect(notificationsForModelMutation("sessionPlanCohort", "update", [])).toEqual([
      { channel: "shbs_schedule", payload: "sessionPlanCohort" },
      { channel: "shbs_workers", payload: "session_planning" },
      { channel: "shbs_workers", payload: "notifications" },
    ]);
    expect(
      notificationsForModelMutation("user", "update", [{ where: { id: "user-42" } }]),
    ).toEqual([
      { channel: "shbs_workers", payload: "scheduled_refresh" },
      { channel: "shbs_auth_revoke", payload: "user-42" },
    ]);
    expect(notificationsForModelMutation("user", "updateMany", [{}])).toEqual([
      { channel: "shbs_workers", payload: "scheduled_refresh" },
      { channel: "shbs_auth_revoke", payload: "*" },
    ]);
    expect(notificationsForModelMutation("messageOverride", "upsert", [])).toEqual([
      { channel: "shbs_i18n", payload: "override" },
    ]);
  });

  it("deduplicates entries and fans out locally across subscribers without throwing", async () => {
    const received: string[] = [];
    const unsub1 = subscribeNotifyChannel("shbs_workers", (payload) => {
      received.push(`a:${payload}`);
    });
    const unsub2 = subscribeNotifyChannel("shbs_workers", () => {
      throw new Error("subscriber failure must be isolated");
    });

    await publishPgNotifications({}, [
      { channel: "shbs_workers", payload: "notifications" },
      { channel: "shbs_workers", payload: "notifications" },
      { channel: "shbs_workers", payload: "school_hours" },
    ]);
    expect(received).toEqual(["a:notifications", "a:school_hours"]);

    unsub1();
    unsub2();
    dispatchLocalNotify("shbs_workers", "ignored");
    expect(received).toEqual(["a:notifications", "a:school_hours"]);
  });

  it("stops cleanly with zero timers when never started", async () => {
    vi.useFakeTimers();
    setPgListenerConnectedForTest(true);
    expect(isPgListenerConnected()).toBe(true);
    await stopPgListener();
    expect(isPgListenerConnected()).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    vi.useRealTimers();
  });

  it("emits post-commit notifications through scopedDatabase without altering untracked delegates", async () => {
    const received: string[] = [];
    const mockTx = {
      sessionPlanCohort: {
        update: vi.fn().mockResolvedValue({ id: "c1" }),
      },
      auditLog: {
        create: vi.fn().mockResolvedValue({ id: "a1" }),
      },
    };
    const mockClient = {
      sessionPlanCohort: {
        findMany: vi.fn().mockResolvedValue([]),
        update: vi.fn().mockResolvedValue({ id: "c1" }),
      },
      auditLog: {
        create: vi.fn().mockResolvedValue({ id: "a1" }),
      },
      $transaction: vi.fn(async (work: (tx: typeof mockTx) => Promise<unknown>) =>
        work(mockTx),
      ),
    };
    const scoped = scopedDatabase(mockClient as unknown as PrismaClient);

    // Without active listeners in Vitest, delegates stay unwrapped for mock identity.
    expect(scoped.sessionPlanCohort).toBe(mockClient.sessionPlanCohort);

    const unsubSchedule = subscribeNotifyChannel("shbs_schedule", (payload) => {
      received.push(`schedule:${payload}`);
    });
    const unsubWorkers = subscribeNotifyChannel("shbs_workers", (payload) => {
      received.push(`workers:${payload}`);
    });
    try {
      // Untracked models remain unwrapped even when listeners are active.
      expect(scoped.auditLog).toBe(mockClient.auditLog);
      // Tracked model proxy is cached and keeps read method identity intact.
      expect(scoped.sessionPlanCohort).toBe(scoped.sessionPlanCohort);
      expect(Reflect.get(scoped.sessionPlanCohort, "findMany")).toBe(
        mockClient.sessionPlanCohort.findMany,
      );

      // Standalone write notifies after resolution.
      await scoped.sessionPlanCohort.update({
        where: { id: "c1" },
        data: {},
      });
      await Promise.resolve();
      expect(received).toEqual([
        "schedule:sessionPlanCohort",
        "workers:session_planning",
        "workers:notifications",
      ]);

      // Rolled-back transaction suppresses notifications.
      received.length = 0;
      await expect(
        scoped.$transaction(async (tx) => {
          await tx.sessionPlanCohort.update({ where: { id: "c1" }, data: {} });
          throw new Error("rollback");
        }),
      ).rejects.toThrow("rollback");
      await Promise.resolve();
      expect(received).toEqual([]);

      // Committed transaction notifies once after commit.
      await scoped.$transaction(async (tx) => {
        await tx.sessionPlanCohort.update({ where: { id: "c1" }, data: {} });
      });
      await Promise.resolve();
      expect(received).toEqual([
        "schedule:sessionPlanCohort",
        "workers:session_planning",
        "workers:notifications",
      ]);
    } finally {
      unsubSchedule();
      unsubWorkers();
    }
  });

  it("records structured warnings and counters for subscriber errors and pg_notify publish errors without leaking secrets", async () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);

    const unsub = subscribeNotifyChannel("shbs_workers", () => {
      throw Object.assign(new Error("SENSITIVE_SUBSCRIBER_SECRET"), {
        code: "ERR_SUB",
      });
    });
    try {
      dispatchLocalNotify("shbs_workers", "notifications");
    } finally {
      unsub();
    }

    expect(getPgListenerStatus().subscriberErrors).toBe(1);
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy.mock.calls[0]![0]).toContain('"event":"subscriber_error"');
    expect(warnSpy.mock.calls[0]![0]).not.toContain("SENSITIVE_SUBSCRIBER_SECRET");

    // Exercise cross-process publish failure telemetry in non-test mode.
    vi.stubEnv("VITEST", "");
    vi.stubEnv("NODE_ENV", "production");
    const failingDb = {
      $executeRawUnsafe: vi.fn().mockRejectedValueOnce(
        Object.assign(
          new Error("postgres://user:super-secret@db:5432/prod"),
          { code: "57P01" },
        ),
      ),
    };
    await publishPgNotifications(failingDb, [
      { channel: "shbs_workers", payload: "notifications" },
    ]);

    const status = getPgListenerStatus();
    expect(status.publishErrors).toBe(1);
    expect(warnSpy).toHaveBeenCalledTimes(2);
    expect(warnSpy.mock.calls[1]![0]).toContain('"event":"publish_error"');
    expect(warnSpy.mock.calls[1]![0]).not.toContain("super-secret");

    const prom = renderPrometheusMetrics();
    expect(prom).toContain('shbs_pg_notify_errors_total{kind="subscriber"} 1');
    expect(prom).toContain('shbs_pg_notify_errors_total{kind="publish"} 1');
  });
});
