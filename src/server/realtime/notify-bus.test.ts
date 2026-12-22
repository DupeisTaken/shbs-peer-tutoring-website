import type { EventEmitter } from "node:events";
import type * as PgModule from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "../../../generated/prisma";

type FakePgClientBehavior = {
  connectImpl?: () => Promise<void>;
  queryImpl?: (sql: string) => Promise<void>;
  endImpl?: () => Promise<void>;
};

type FakePgClientHandle = EventEmitter & {
  connect: ReturnType<typeof vi.fn<() => Promise<void>>>;
  query: ReturnType<typeof vi.fn<(sql: string) => Promise<void>>>;
  end: ReturnType<typeof vi.fn<() => Promise<void>>>;
};

const pgMock = vi.hoisted(() => ({
  clients: [] as FakePgClientHandle[],
  nextBehavior: undefined as FakePgClientBehavior | undefined,
}));

vi.mock("pg", async (importOriginal) => {
  const actual = await importOriginal<typeof PgModule>();
  const { EventEmitter: NodeEventEmitter } = await import("node:events");
  class FakePgClient extends NodeEventEmitter {
    connect = vi.fn<() => Promise<void>>();
    query = vi.fn<(sql: string) => Promise<void>>();
    end = vi.fn<() => Promise<void>>();

    constructor() {
      super();
      const behavior = pgMock.nextBehavior;
      pgMock.nextBehavior = undefined;
      this.connect.mockImplementation(
        () => behavior?.connectImpl?.() ?? Promise.resolve(),
      );
      this.query.mockImplementation(
        (sql: string) => behavior?.queryImpl?.(sql) ?? Promise.resolve(),
      );
      this.end.mockImplementation(
        () => behavior?.endImpl?.() ?? Promise.resolve(),
      );
      pgMock.clients.push(this);
    }
  }
  return {
    ...actual,
    Client: FakePgClient,
  };
});

import {
  notifyAfterCommit,
  recordTxNotifications,
  scopedDatabase,
} from "~/server/db-scope";
import { notificationsForModelMutation } from "./model-channels";
import {
  dispatchLocalNotify,
  getPgListenerStatus,
  isPgListenerConnected,
  publishPgNotifications,
  resetNotifyBusForTest,
  setPgListenerConnectedForTest,
  startPgListener,
  stopPgListener,
  subscribeNotifyChannel,
} from "./notify-bus";
import {
  renderPrometheusMetrics,
  resetObservabilityForTest,
} from "~/server/observability/metrics";

afterEach(async () => {
  await stopPgListener();
  resetNotifyBusForTest();
  resetObservabilityForTest();
  pgMock.clients.length = 0;
  pgMock.nextBehavior = undefined;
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
      { channel: "shbs_workers", payload: "session_planning" },
      { channel: "shbs_workers", payload: "scheduled_refresh" },
      { channel: "shbs_workers", payload: "notifications" },
      { channel: "shbs_auth_revoke", payload: "user-42" },
    ]);
    expect(notificationsForModelMutation("user", "updateMany", [{}])).toEqual([
      { channel: "shbs_workers", payload: "session_planning" },
      { channel: "shbs_workers", payload: "scheduled_refresh" },
      { channel: "shbs_workers", payload: "notifications" },
      { channel: "shbs_auth_revoke", payload: "*" },
    ]);
    expect(notificationsForModelMutation("messageOverride", "upsert", [])).toEqual([
      { channel: "shbs_i18n", payload: "override" },
    ]);
    expect(
      notificationsForModelMutation("sessionTuteeExcuse", "findMany", []),
    ).toEqual([]);
    expect(
      notificationsForModelMutation("sessionTuteeExcuse", "create", [{}]),
    ).toEqual([{ channel: "shbs_schedule", payload: "sessionTuteeExcuse" }]);
    expect(
      notificationsForModelMutation("sessionTuteeExcuse", "update", [{}]),
    ).toEqual([{ channel: "shbs_schedule", payload: "sessionTuteeExcuse" }]);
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

  it("closes sockets and swallows trailing error events after error/end/connect_failed disconnects (#1071)", async () => {
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.stubEnv("VITEST", "");
    vi.stubEnv("NODE_ENV", "production");

    // 1. Error-triggered disconnect calls client.end(), swallows rejected end(), and absorbs trailing errors.
    pgMock.nextBehavior = {
      endImpl: () => Promise.reject(new Error("socket already closed")),
    };
    const received: string[] = [];
    const unsub = subscribeNotifyChannel("shbs_workers", (payload) => {
      received.push(payload);
    });
    try {
      startPgListener("postgresql://postgres:password@127.0.0.1:5432/test");
      await vi.waitFor(() => expect(isPgListenerConnected()).toBe(true));
      const firstClient = pgMock.clients[0]!;

      firstClient.emit("error", Object.assign(new Error("ECONNRESET"), { code: "ECONNRESET" }));
      expect(isPgListenerConnected()).toBe(false);
      expect(firstClient.end).toHaveBeenCalledTimes(1);
      expect(getPgListenerStatus().disconnectCount).toBe(1);

      // Trailing error after handleDisconnect must NOT throw Unhandled 'error' event.
      expect(() =>
        firstClient.emit("error", new Error("trailing socket error")),
      ).not.toThrow();
      // Trailing end/notification after disconnect must be ignored.
      firstClient.emit("end");
      firstClient.emit("notification", {
        channel: "shbs_workers",
        payload: "session_planning",
      });
      expect(getPgListenerStatus().disconnectCount).toBe(1);
      expect(received).toEqual([]);
    } finally {
      unsub();
    }

    // 2. End-triggered disconnect closes socket and absorbs trailing error events.
    await stopPgListener();
    resetNotifyBusForTest();
    pgMock.clients.length = 0;

    startPgListener("postgresql://postgres:password@127.0.0.1:5432/test");
    await vi.waitFor(() => expect(isPgListenerConnected()).toBe(true));
    const secondClient = pgMock.clients[0]!;
    secondClient.emit("end");
    expect(secondClient.end).toHaveBeenCalledTimes(1);
    expect(() =>
      secondClient.emit("error", new Error("post-end error")),
    ).not.toThrow();

    // 3. connect_failed disconnects cleanly, ends client once, and absorbs trailing errors.
    await stopPgListener();
    resetNotifyBusForTest();
    pgMock.clients.length = 0;
    pgMock.nextBehavior = {
      connectImpl: () => Promise.reject(new Error("ECONNREFUSED")),
    };
    startPgListener("postgresql://postgres:password@127.0.0.1:5432/test");
    await vi.waitFor(() =>
      expect(getPgListenerStatus().disconnectCount).toBe(1),
    );
    const failedClient = pgMock.clients[0]!;
    expect(failedClient.end).toHaveBeenCalledTimes(1);
    expect(() =>
      failedClient.emit("error", new Error("post-connect-failure error")),
    ).not.toThrow();

    // 4. Error emitted while connect() is pending followed by connect() rejection still calls client.end() once.
    await stopPgListener();
    resetNotifyBusForTest();
    pgMock.clients.length = 0;
    let rejectConnect: ((err: Error) => void) | undefined;
    pgMock.nextBehavior = {
      connectImpl: () =>
        new Promise<void>((_resolve, reject) => {
          rejectConnect = reject;
        }),
    };
    startPgListener("postgresql://postgres:password@127.0.0.1:5432/test");
    await vi.waitFor(() => expect(pgMock.clients.length).toBe(1));
    const racingClient = pgMock.clients[0]!;
    racingClient.emit("error", new Error("socket reset during connect"));
    rejectConnect?.(new Error("connect aborted"));
    await Promise.resolve();
    await Promise.resolve();
    expect(racingClient.end).toHaveBeenCalledTimes(1);
    expect(getPgListenerStatus().disconnectCount).toBe(1);
  });

  it("detaches listeners before stopPgListener and handles stop during in-flight connect (#1071)", async () => {
    vi.spyOn(console, "info").mockImplementation(() => undefined);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.stubEnv("VITEST", "");
    vi.stubEnv("NODE_ENV", "production");

    // 1. Clean stop detaches listeners before end() so end/error during shutdown never count as disconnects or crash.
    let resolveEnd: (() => void) | undefined;
    pgMock.nextBehavior = {
      endImpl: () =>
        new Promise<void>((resolve) => {
          resolveEnd = resolve;
        }),
    };
    const received: string[] = [];
    const unsub = subscribeNotifyChannel("shbs_workers", (payload) => {
      received.push(payload);
    });
    try {
      startPgListener("postgresql://postgres:password@127.0.0.1:5432/test");
      await vi.waitFor(() => expect(isPgListenerConnected()).toBe(true));
      const client = pgMock.clients[0]!;

      const stopping = stopPgListener();
      expect(() =>
        client.emit("error", new Error("during-stop socket error")),
      ).not.toThrow();
      client.emit("end");
      client.emit("notification", {
        channel: "shbs_workers",
        payload: "session_planning",
      });
      resolveEnd?.();
      await stopping;

      expect(getPgListenerStatus().disconnectCount).toBe(0);
      expect(received).toEqual([]);
      expect(() =>
        client.emit("error", new Error("after-stop socket error")),
      ).not.toThrow();
    } finally {
      unsub();
    }

    // 2. Stop while connect() is still in flight never runs LISTEN or flips connected=true.
    resetNotifyBusForTest();
    pgMock.clients.length = 0;
    let resolveConnect: (() => void) | undefined;
    pgMock.nextBehavior = {
      connectImpl: () =>
        new Promise<void>((resolve) => {
          resolveConnect = resolve;
        }),
    };
    startPgListener("postgresql://postgres:password@127.0.0.1:5432/test");
    await vi.waitFor(() => expect(pgMock.clients.length).toBe(1));
    const pendingClient = pgMock.clients[0]!;
    await stopPgListener();
    resolveConnect?.();
    await Promise.resolve();
    await Promise.resolve();

    expect(pendingClient.query).not.toHaveBeenCalled();
    expect(isPgListenerConnected()).toBe(false);
    expect(() =>
      pendingClient.emit("error", new Error("post-aborted-connect error")),
    ).not.toThrow();
  });

  it("buffers raw-SQL notifications via recordTxNotifications strictly until commit and drops them on rollback", async () => {
    const received: string[] = [];
    const unsub = subscribeNotifyChannel("shbs_workers", (payload) => {
      received.push(payload);
    });
    const base = {
      $transaction: vi.fn(
        async (fn: (tx: unknown) => Promise<unknown>) => fn({}),
      ),
    } as unknown as PrismaClient;
    const scoped = scopedDatabase(base);
    try {
      await scoped.$transaction(async () => {
        expect(
          recordTxNotifications([
            { channel: "shbs_workers", payload: "notifications" },
          ]),
        ).toBe(true);
        // Must NOT fire before the transaction commits.
        expect(received).toEqual([]);
      });
      expect(received).toEqual(["notifications"]);

      received.length = 0;
      await expect(
        scoped.$transaction(async () => {
          expect(
            recordTxNotifications([
              { channel: "shbs_workers", payload: "notifications" },
            ]),
          ).toBe(true);
          throw new Error("rollback");
        }),
      ).rejects.toThrow("rollback");
      expect(received).toEqual([]);

      // Outside any transaction scope on a root client, notifyAfterCommit dispatches immediately.
      notifyAfterCommit(base, [
        { channel: "shbs_workers", payload: "notifications" },
      ]);
      expect(received).toEqual(["notifications"]);

      // A caller-owned raw TransactionDb (no `$transaction`) must NEVER emit pre-commit.
      received.length = 0;
      notifyAfterCommit({}, [
        { channel: "shbs_workers", payload: "notifications" },
      ]);
      expect(received).toEqual([]);
    } finally {
      unsub();
    }
  });
});
