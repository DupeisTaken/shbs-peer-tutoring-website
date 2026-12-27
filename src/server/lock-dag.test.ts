import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "../../generated/prisma";
import {
  databaseScope,
  resolveTransactionClientIdentity,
  scopedDatabase,
} from "./db-scope";
import {
  classifyLockNode,
  classifySortedLockFamily,
  LockDagViolationError,
  redactLockKey,
  TransactionLockLedger,
  withTrackedAdvisoryLock,
  type CanonicalLockNode,
} from "./lock-dag";
import {
  inTransaction,
  lockEntity,
  type TransactionDb,
} from "./transactions";
import { lockAttendanceSchedule } from "./attendance-schedule-lock";

const PRISMA_TX_SCOPE_SYMBOL = Symbol.for(
  "prisma.client.transaction.scope_context",
);

const NODE_SAMPLE_KEYS: Record<CanonicalLockNode, string> = {
  ATTENDANCE_BARRIER: "attendance:catalogue-propagation",
  PROGRAM_PERIOD: "program:period",
  USERNAME_NAMESPACE: "identity:username-namespace",
  PROGRAM_LEADERSHIP: "program:leadership",
  TRANSLATION_DESTINATIONS: "translation:destinations",
  EMAIL_NOTIFICATIONS_SETTING: "email-notifications-setting",
  SECONDARY_EMAIL_BINDING_SETTING: "secondary-email-binding-setting",
  ACCOUNT_PROFILE: "account-profile:user-1",
  POLICY: "policy:tutee-policy",
  COURSE_CATALOGUE: "course-catalogue",
  PLANNED_ROOM_SCHEDULE: "planned-room-schedule",
  SESSION_PLANNING: "session-planning",
};

const ALL_NODES = Object.keys(NODE_SAMPLE_KEYS) as CanonicalLockNode[];

/**
 * Independent expected partial-order edge matrix (transitive closure of
 * documented canonical lock ordering, deliberately excluding operation-specific
 * exceptions like late `account-profile:*` in `student-continuation.ts`).
 */
const EXPECTED_DIRECT_EDGES: ReadonlyArray<
  readonly [CanonicalLockNode, CanonicalLockNode]
> = [
  ["ATTENDANCE_BARRIER", "PROGRAM_PERIOD"],
  ["PROGRAM_PERIOD", "USERNAME_NAMESPACE"],
  ["USERNAME_NAMESPACE", "PROGRAM_LEADERSHIP"],
  ["USERNAME_NAMESPACE", "TRANSLATION_DESTINATIONS"],
  ["USERNAME_NAMESPACE", "EMAIL_NOTIFICATIONS_SETTING"],
  ["USERNAME_NAMESPACE", "SECONDARY_EMAIL_BINDING_SETTING"],
  ["USERNAME_NAMESPACE", "ACCOUNT_PROFILE"],
  ["USERNAME_NAMESPACE", "POLICY"],
  ["USERNAME_NAMESPACE", "COURSE_CATALOGUE"],
  ["PROGRAM_LEADERSHIP", "ACCOUNT_PROFILE"],
  ["TRANSLATION_DESTINATIONS", "ACCOUNT_PROFILE"],
  ["EMAIL_NOTIFICATIONS_SETTING", "ACCOUNT_PROFILE"],
  ["SECONDARY_EMAIL_BINDING_SETTING", "ACCOUNT_PROFILE"],
  ["COURSE_CATALOGUE", "PLANNED_ROOM_SCHEDULE"],
  ["PLANNED_ROOM_SCHEDULE", "SESSION_PLANNING"],
];

function computeExpectedReachablePairs(): Set<string> {
  const adj = new Map<CanonicalLockNode, CanonicalLockNode[]>();
  for (const [u, v] of EXPECTED_DIRECT_EDGES) {
    const list = adj.get(u) ?? [];
    list.push(v);
    adj.set(u, list);
  }
  const reachable = new Set<string>();
  for (const start of ALL_NODES) {
    const queue = [...(adj.get(start) ?? [])];
    const seen = new Set<CanonicalLockNode>();
    while (queue.length > 0) {
      const cur = queue.shift()!;
      if (seen.has(cur)) continue;
      seen.add(cur);
      reachable.add(`${start}->${cur}`);
      for (const next of adj.get(cur) ?? []) queue.push(next);
    }
  }
  return reachable;
}

const EXPECTED_PRECEDENCE = computeExpectedReachablePairs();

function mockTx(withPrismaSymbol = false) {
  const executed: string[] = [];
  const base: Record<PropertyKey, unknown> = {
    $executeRaw: vi.fn(
      async (_strings: TemplateStringsArray, ...vals: unknown[]) => {
        const first = vals[0];
        executed.push(typeof first === "string" ? first : "");
        return 1;
      },
    ),
  };
  if (withPrismaSymbol) {
    base.$transaction = vi.fn();
    base[PRISMA_TX_SCOPE_SYMBOL] = { id: Symbol("tx") };
  }
  return { tx: base as unknown as TransactionDb, executed };
}

describe("TransactionLockLedger partial-order Lock-DAG invariants", () => {
  it("matches the independent expected-edge matrix for every pair of canonical nodes", () => {
    for (const first of ALL_NODES) {
      for (const second of ALL_NODES) {
        const ledger = new TransactionLockLedger();
        const firstKey = NODE_SAMPLE_KEYS[first];
        const secondKey = NODE_SAMPLE_KEYS[second];
        ledger.beginAcquisition(firstKey, "EXCLUSIVE");
        ledger.commitAcquisition(firstKey, "EXCLUSIVE");

        const shouldInvert = EXPECTED_PRECEDENCE.has(`${second}->${first}`);
        if (shouldInvert) {
          expect(() =>
            ledger.beginAcquisition(secondKey, "EXCLUSIVE"),
          ).toThrow(LockDagViolationError);
          try {
            ledger.beginAcquisition(secondKey, "EXCLUSIVE");
          } catch (err) {
            expect((err as LockDagViolationError).violation.code).toBe(
              "ORDER_INVERSION",
            );
          }
        } else {
          expect(() =>
            ledger.beginAcquisition(secondKey, "EXCLUSIVE"),
          ).not.toThrow();
          ledger.commitAcquisition(secondKey, "EXCLUSIVE");
        }
      }
    }
  });

  it("enforces leadership/translation-destinations/email-settings before account-profile while preserving continuation exceptions", () => {
    // Documented inversions: account-profile before Phase-4 barriers, or email settings before username-namespace.
    for (const laterKey of [
      "program:leadership",
      "translation:destinations",
      "email-notifications-setting",
      "secondary-email-binding-setting",
    ]) {
      const ledger = new TransactionLockLedger();
      ledger.beginAcquisition("account-profile:u1", "EXCLUSIVE");
      ledger.commitAcquisition("account-profile:u1", "EXCLUSIVE");
      expect(() => ledger.beginAcquisition(laterKey, "EXCLUSIVE")).toThrow(
        LockDagViolationError,
      );
    }
    for (const settingKey of [
      "email-notifications-setting",
      "secondary-email-binding-setting",
    ]) {
      const ledger = new TransactionLockLedger();
      ledger.beginAcquisition(settingKey, "EXCLUSIVE");
      ledger.commitAcquisition(settingKey, "EXCLUSIVE");
      expect(() =>
        ledger.beginAcquisition("identity:username-namespace", "EXCLUSIVE"),
      ).toThrow(LockDagViolationError);
    }

    // Preserved legitimate sequences (including student-continuation late account-profile).
    const ledger = new TransactionLockLedger();
    for (const key of [
      "program:period",
      "identity:username-namespace",
      "program:leadership",
      "translation:destinations",
      "translation:draft-001",
      "course-catalogue",
      "planned-room-schedule",
      "session-planning",
      "signup-fields",
      "policy:tutee-policy",
      "policy:tutor-policy",
      "account-profile:u1",
      "account-profile:u2",
      "proposal:prop-1",
    ]) {
      ledger.beginAcquisition(key, "EXCLUSIVE");
      ledger.commitAcquisition(key, "EXCLUSIVE");
    }
    expect(ledger.size).toBe(14);
  });

  it("handles re-entrancy (including after later tiers) and flags SHARED -> EXCLUSIVE upgrades", () => {
    const ledger = new TransactionLockLedger();
    ledger.beginAcquisition("attendance:catalogue-propagation", "SHARED");
    ledger.commitAcquisition("attendance:catalogue-propagation", "SHARED");
    ledger.beginAcquisition("program:period", "EXCLUSIVE");
    ledger.commitAcquisition("program:period", "EXCLUSIVE");
    ledger.beginAcquisition("course-catalogue", "EXCLUSIVE");
    ledger.commitAcquisition("course-catalogue", "EXCLUSIVE");

    ledger.beginAcquisition("attendance:catalogue-propagation", "SHARED");
    ledger.commitAcquisition("attendance:catalogue-propagation", "SHARED");
    ledger.beginAcquisition("program:period", "EXCLUSIVE");
    ledger.commitAcquisition("program:period", "EXCLUSIVE");
    ledger.beginAcquisition("program:period", "SHARED");
    ledger.commitAcquisition("program:period", "SHARED");

    expect(() =>
      ledger.beginAcquisition("attendance:catalogue-propagation", "EXCLUSIVE"),
    ).toThrow(LockDagViolationError);
    try {
      ledger.beginAcquisition("attendance:catalogue-propagation", "EXCLUSIVE");
    } catch (err) {
      expect((err as LockDagViolationError).violation.code).toBe(
        "LOCK_UPGRADE_HAZARD",
      );
    }
  });

  it("enforces ascending sort order for explicit sorted families and allows re-entry", () => {
    fc.assert(
      fc.property(
        fc.constantFrom(
          "account-profile",
          "policy",
          "meeting-record",
          "meeting-hours",
          "session-flag",
        ),
        fc.string({ minLength: 1, maxLength: 12 }),
        fc.string({ minLength: 1, maxLength: 12 }),
        (family, idA, idB) => {
          const ledger = new TransactionLockLedger();
          const keyA = `${family}:${idA}`;
          const keyB = `${family}:${idB}`;
          ledger.beginAcquisition(keyA, "EXCLUSIVE");
          ledger.commitAcquisition(keyA, "EXCLUSIVE");
          if (idB < idA) {
            expect(() =>
              ledger.beginAcquisition(keyB, "EXCLUSIVE"),
            ).toThrow(LockDagViolationError);
          } else {
            ledger.beginAcquisition(keyB, "EXCLUSIVE");
            ledger.commitAcquisition(keyB, "EXCLUSIVE");
          }
        },
      ),
      { numRuns: 150 },
    );
  });

  it("rejects overlapping concurrent lock acquisitions on the same ledger and clears pending on failure", async () => {
    const txIdentity = {};
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const firstPromise = withTrackedAdvisoryLock(
      txIdentity,
      "program:period",
      "EXCLUSIVE",
      async () => {
        await firstGate;
      },
    );

    await expect(
      withTrackedAdvisoryLock(
        txIdentity,
        "identity:username-namespace",
        "EXCLUSIVE",
        async () => undefined,
      ),
    ).rejects.toMatchObject({
      violation: { code: "CONCURRENT_LOCK_ACQUISITION" },
    });

    releaseFirst();
    await firstPromise;

    await expect(
      withTrackedAdvisoryLock(
        txIdentity,
        "session-planning",
        "EXCLUSIVE",
        async () => {
          throw new Error("simulated pg error");
        },
      ),
    ).rejects.toThrow("simulated pg error");

    await expect(
      withTrackedAdvisoryLock(
        txIdentity,
        "course-catalogue",
        "EXCLUSIVE",
        async () => "ok",
      ),
    ).resolves.toBe("ok");
  });

  it("redacts both known dynamic suffixes and unknown prefixes (preventing email-before-colon leaks)", () => {
    const secretEmail = "student.private@shbs.edu";
    const redactedKnown = redactLockKey(`account-profile:${secretEmail}`);
    expect(redactedKnown).not.toContain(secretEmail);
    expect(redactedKnown).toMatch(/^account-profile:<[0-9a-f]{8}>$/);
    expect(redactLockKey("program:period")).toBe("program:period");

    // Arbitrary prefix containing an email before the colon must be hashed in full.
    const unknownPrefix = redactLockKey("email@example.invalid:123");
    expect(unknownPrefix).not.toContain("email@example.invalid");
    expect(unknownPrefix).not.toContain("123");
    expect(unknownPrefix).toMatch(/^<key:[0-9a-f]{8}>$/);

    const ledger = new TransactionLockLedger();
    ledger.beginAcquisition("account-profile:z-secret@example.com", "EXCLUSIVE");
    ledger.commitAcquisition("account-profile:z-secret@example.com", "EXCLUSIVE");
    try {
      ledger.beginAcquisition("account-profile:a-secret@example.com", "EXCLUSIVE");
      expect.unreachable("expected LockDagViolationError");
    } catch (err) {
      expect(err).toBeInstanceOf(LockDagViolationError);
      const msg = (err as Error).message;
      expect(msg).not.toContain("a-secret@example.com");
      expect(msg).not.toContain("z-secret@example.com");
    }
  });

  it("does not classify arbitrary prefix:id keys into sorted families", () => {
    expect(classifySortedLockFamily("program:period")).toBeNull();
    expect(classifySortedLockFamily("program:leadership")).toBeNull();
    expect(classifySortedLockFamily("translation:destinations")).toBeNull();
    expect(classifyLockNode("signup-fields")).toBeNull();
    expect(classifyLockNode("proposal:abc")).toBeNull();
  });
});

describe("Transaction identity resolution, zero-overhead bypass, and hook integration", () => {
  it("isolates reused mocks across independent inTransaction calls, isolates unrelated roots, and unifies bare vs proxied databaseScope", async () => {
    const fakeRoot = { $transaction: vi.fn() } as unknown as PrismaClient;
    const proxiedRoot = scopedDatabase(fakeRoot);
    const bareMock = { $executeRaw: vi.fn() };
    expect(resolveTransactionClientIdentity(fakeRoot)).toBeNull();
    expect(resolveTransactionClientIdentity(proxiedRoot)).toBeNull();
    expect(resolveTransactionClientIdentity(bareMock)).toBeNull();

    // Reusing the EXACT SAME bare mock across two independent inTransaction calls
    // must get distinct per-attempt tokens (no cross-transaction ledger leak).
    const sharedMockTx = {
      $executeRaw: vi.fn(async () => 1),
    } as unknown as TransactionDb;
    const mockRoot = {
      $transaction: async <T>(fn: (tx: TransactionDb) => Promise<T>) =>
        fn(sharedMockTx),
    } as unknown as PrismaClient;

    await inTransaction(mockRoot, async (tx) => {
      await lockEntity(tx, "course-catalogue");
      // Passing an unrelated root client inside inTransaction must NOT inherit the tx ledger.
      expect(resolveTransactionClientIdentity(fakeRoot)).toBeNull();
    });
    // Second independent transaction reusing sharedMockTx can acquire earlier tier cleanly.
    await inTransaction(mockRoot, async (tx) => {
      await lockEntity(tx, "program:period");
      await lockEntity(tx, "course-catalogue");
    });

    // Bare scoped mock and its redirected scopedDatabase proxy MUST resolve identically,
    // while separate sequential `databaseScope.run(reusedMock, ...)` calls stay isolated.
    const { tx: bareScoped } = mockTx(false);
    let firstScopeId: object | null = null;
    await databaseScope.run(bareScoped, async () => {
      firstScopeId = resolveTransactionClientIdentity(bareScoped);
      expect(firstScopeId).not.toBeNull();
      expect(resolveTransactionClientIdentity(proxiedRoot)).toBe(firstScopeId);

      await lockEntity(bareScoped, "identity:username-namespace");
      await lockEntity(bareScoped, "program:leadership");
      await expect(
        lockEntity(proxiedRoot as unknown as TransactionDb, "program:period"),
      ).rejects.toMatchObject({ violation: { code: "ORDER_INVERSION" } });
    });
    await databaseScope.run(bareScoped, async () => {
      const secondScopeId = resolveTransactionClientIdentity(bareScoped);
      expect(secondScopeId).not.toBeNull();
      expect(secondScopeId).not.toBe(firstScopeId);
      await lockEntity(bareScoped, "identity:username-namespace");
      await lockEntity(bareScoped, "program:leadership");
    });

    // Direct Prisma 7 interactive client carrying PRISMA_TX_SCOPE_SYMBOL shares one ledger across proxies.
    const { tx: txA } = mockTx(true);
    const proxyA1 = scopedDatabase(txA as unknown as PrismaClient);
    const proxyA2 = scopedDatabase(txA as unknown as PrismaClient);
    expect(resolveTransactionClientIdentity(txA)).toBe(txA);
    expect(resolveTransactionClientIdentity(proxyA1)).toBe(txA);
    expect(resolveTransactionClientIdentity(proxyA2)).toBe(txA);
  });

  it("short-circuits directly to SQL with zero identity/symbol probing when enforcement is disabled", async () => {
    const prev = process.env.SHBS_LOCK_DAG_ASSERT;
    process.env.SHBS_LOCK_DAG_ASSERT = "0";
    try {
      let symbolProbed = false;
      const target = {
        $executeRaw: vi.fn(async () => 1),
      };
      const spyingTx = new Proxy(target, {
        get(t, prop, receiver) {
          if (prop === PRISMA_TX_SCOPE_SYMBOL) symbolProbed = true;
          return Reflect.get(t, prop, receiver) as unknown;
        },
      }) as unknown as TransactionDb;

      await lockEntity(spyingTx, "course-catalogue");
      await lockEntity(spyingTx, "program:period");
      await lockAttendanceSchedule(spyingTx, false);
      await lockAttendanceSchedule(spyingTx, true);

      expect(symbolProbed).toBe(false);
      expect(target.$executeRaw).toHaveBeenCalledTimes(4);
    } finally {
      if (prev === undefined) delete process.env.SHBS_LOCK_DAG_ASSERT;
      else process.env.SHBS_LOCK_DAG_ASSERT = prev;
    }
  });

  it("integrates lockAttendanceSchedule + lockEntity inside inTransaction and resets cleanly on serialization retry", async () => {
    let attempts = 0;
    const rootClient = {
      $transaction: async <T>(fn: (tx: TransactionDb) => Promise<T>) => {
        attempts += 1;
        const { tx } = mockTx(true);
        return fn(tx);
      },
    } as unknown as PrismaClient;

    await inTransaction(
      rootClient,
      async (tx) => {
        await lockAttendanceSchedule(tx, false);
        await lockEntity(tx, "program:period");
        await lockEntity(tx, "identity:username-namespace");
        if (attempts === 1) {
          throw Object.assign(new Error("serialization"), { code: "P2034" });
        }
        await lockEntity(tx, "program:period");
      },
      { retrySerialization: 1 },
    );
    expect(attempts).toBe(2);

    await expect(
      inTransaction(rootClient, async (tx) => {
        await lockAttendanceSchedule(tx, false);
        await lockAttendanceSchedule(tx, true);
      }),
    ).rejects.toMatchObject({ violation: { code: "LOCK_UPGRADE_HAZARD" } });

    await expect(
      inTransaction(rootClient, async (tx) => {
        await lockEntity(tx, "program:period");
        await lockAttendanceSchedule(tx, false);
      }),
    ).rejects.toMatchObject({ violation: { code: "ORDER_INVERSION" } });
  });

  it("preserves a single ledger across inTransaction -> databaseScope.run(tx) transitions", async () => {
    const sharedTx = {
      $executeRaw: vi.fn().mockResolvedValue(1),
    } as unknown as TransactionDb;
    const rootDb = {
      $transaction: async <T>(fn: (tx: TransactionDb) => Promise<T>) =>
        fn(sharedTx),
    } as unknown as PrismaClient;
    const scopedProxy = scopedDatabase(rootDb);

    // Pre-scope locks acquired on tx remain visible inside databaseScope.run(tx),
    // so re-entering canonical outer locks succeeds and inversions are still caught.
    await inTransaction(rootDb, async (tx) => {
      await lockEntity(tx, "identity:username-namespace");
      await lockEntity(tx, "translation:destinations");
      await databaseScope.run(tx, async () => {
        await lockEntity(tx, "account-profile:user-1");
        // Re-entrant acquisition through both bare tx and redirected scopedProxy succeeds.
        await lockEntity(tx, "identity:username-namespace");
        await lockEntity(scopedProxy, "translation:destinations");
      });
    });

    // Conversely, acquiring an inner lock before databaseScope.run and an outer
    // lock inside databaseScope.run must still fail as ORDER_INVERSION.
    await expect(
      inTransaction(rootDb, async (tx) => {
        await lockEntity(tx, "account-profile:user-1");
        await databaseScope.run(tx, async () => {
          await lockEntity(scopedProxy, "translation:destinations");
        });
      }),
    ).rejects.toMatchObject({ violation: { code: "ORDER_INVERSION" } });
  });

  it("preserves ledger identity across nested Prisma 7 savepoints, restores on rollback, and isolates independent attempts", async () => {
    const makeInteractiveTx = (): PrismaClient => {
      const txObj: Record<PropertyKey, unknown> = {
        $executeRaw: vi.fn().mockResolvedValue(1),
        [PRISMA_TX_SCOPE_SYMBOL]: { id: Symbol("prisma-tx") },
      };
      // Prisma 7 interactive tx retains `$transaction` for nested savepoints.
      txObj.$transaction = async <T>(
        fn: (inner: TransactionDb) => Promise<T>,
      ) => fn(makeInteractiveTx());
      return txObj as unknown as PrismaClient;
    };

    const rootDb = {
      $transaction: async <T>(fn: (tx: TransactionDb) => Promise<T>) =>
        fn(makeInteractiveTx()),
    } as unknown as PrismaClient;

    // 1. Outer `course-catalogue` -> nested savepoint `program:period` MUST fail as ORDER_INVERSION.
    await expect(
      inTransaction(rootDb, async (tx) => {
        await lockEntity(tx, "course-catalogue");
        await inTransaction(tx, async (innerTx) => {
          await lockEntity(innerTx, "program:period");
        });
      }),
    ).rejects.toMatchObject({ violation: { code: "ORDER_INVERSION" } });

    // 2. Rolled-back savepoint restores outer ledger (subtransaction locks released,
    //    outer locks still enforced).
    await inTransaction(rootDb, async (tx) => {
      await lockEntity(tx, "course-catalogue");
      await expect(
        inTransaction(tx, async (innerTx) => {
          await lockEntity(innerTx, "session-planning");
          throw new Error("savepoint-rollback");
        }),
      ).rejects.toThrow("savepoint-rollback");

      // Because `session-planning` rolled back with the savepoint, outer `tx` can
      // legitimately acquire `planned-room-schedule` (which precedes `session-planning`).
      await lockEntity(tx, "planned-room-schedule");
      // Outer `course-catalogue` is still held, so acquiring `program:period` still fails.
      await expect(lockEntity(tx, "program:period")).rejects.toMatchObject({
        violation: { code: "ORDER_INVERSION" },
      });
    });

    // 3. Committed savepoint merges locks into outer ledger.
    await expect(
      inTransaction(rootDb, async (tx) => {
        await lockEntity(tx, "course-catalogue");
        await inTransaction(tx, async (innerTx) => {
          await lockEntity(innerTx, "session-planning");
        });
        await lockEntity(tx, "planned-room-schedule");
      }),
    ).rejects.toMatchObject({ violation: { code: "ORDER_INVERSION" } });

    // 4. Independent nested call on rootDb (separate connection/tx) gets a fresh ledger.
    await inTransaction(rootDb, async (tx) => {
      await lockEntity(tx, "course-catalogue");
      await inTransaction(rootDb, async (otherTx) => {
        await lockEntity(otherTx, "program:period");
      });
    });
  });

  it("tracks direct Prisma 7 outer.$transaction savepoint commit/rollback and keeps distinct transaction IDs isolated", async () => {
    let txSeq = 0;
    let scopeSeq = 0;
    const engine = {
      transaction: vi.fn(
        async (
          action: string,
          _headers: unknown,
          payload: { newTxId?: string; id?: string },
        ) => {
          if (action === "start") {
            return { id: payload.newTxId ?? `tx-${++txSeq}` };
          }
          return undefined;
        },
      ),
    };

    const makePrisma7Tx = (
      txId: string,
      scopeId: string,
      scopeState: { stack: string[] },
    ): PrismaClient => {
      const txObj: Record<PropertyKey, unknown> = {
        $executeRaw: vi.fn().mockResolvedValue(1),
        _engine: engine,
        [PRISMA_TX_SCOPE_SYMBOL]: {
          kind: "nested",
          txId,
          scopeId,
          scopeState,
        },
      };
      txObj.$transaction = async <T>(
        fn: (inner: TransactionDb) => Promise<T>,
      ) => {
        const innerScopeId = `scope-${++scopeSeq}`;
        scopeState.stack.push(innerScopeId);
        const started = (await engine.transaction("start", {}, { newTxId: txId })) as {
          id: string;
        };
        try {
          const out = await fn(
            makePrisma7Tx(started.id, innerScopeId, scopeState),
          );
          await engine.transaction("commit", {}, started);
          return out;
        } catch (err) {
          await engine.transaction("rollback", {}, started);
          throw err;
        } finally {
          scopeState.stack.pop();
        }
      };
      return txObj as unknown as PrismaClient;
    };

    const runDirectPrismaTx = async <T>(
      fn: (tx: PrismaClient) => Promise<T>,
    ): Promise<T> => {
      const scopeId = `scope-${++scopeSeq}`;
      const scopeState = { stack: [scopeId] };
      const started = (await engine.transaction("start", {}, {})) as {
        id: string;
      };
      try {
        const out = await fn(makePrisma7Tx(started.id, scopeId, scopeState));
        await engine.transaction("commit", {}, started);
        return out;
      } catch (err) {
        await engine.transaction("rollback", {}, started);
        throw err;
      } finally {
        scopeState.stack.pop();
      }
    };

    // 1. Direct outer.$transaction inversion MUST be caught (same Prisma txId/scopeState).
    await expect(
      runDirectPrismaTx(async (outer) => {
        await lockEntity(outer, "course-catalogue");
        await outer.$transaction(async (inner) => {
          await lockEntity(inner, "program:period");
        });
      }),
    ).rejects.toMatchObject({ violation: { code: "ORDER_INVERSION" } });

    // 2. Direct outer.$transaction savepoint ROLLBACK discards subtransaction locks
    //    while keeping outer locks enforced.
    await runDirectPrismaTx(async (outer) => {
      await lockEntity(outer, "course-catalogue");
      await expect(
        outer.$transaction(async (inner) => {
          await lockEntity(inner, "session-planning");
          throw new Error("direct-savepoint-abort");
        }),
      ).rejects.toThrow("direct-savepoint-abort");
      // Rolled-back `session-planning` no longer blocks `planned-room-schedule`.
      await lockEntity(outer, "planned-room-schedule");
      // Outer `course-catalogue` is still active.
      await expect(lockEntity(outer, "program:period")).rejects.toMatchObject({
        violation: { code: "ORDER_INVERSION" },
      });
    });

    // 3. Direct outer.$transaction savepoint COMMIT retains subtransaction locks
    //    on the enclosing transaction ledger.
    await expect(
      runDirectPrismaTx(async (outer) => {
        await lockEntity(outer, "course-catalogue");
        await outer.$transaction(async (inner) => {
          await lockEntity(inner, "session-planning");
        });
        await lockEntity(outer, "planned-room-schedule");
      }),
    ).rejects.toMatchObject({ violation: { code: "ORDER_INVERSION" } });

    // 4. Independent Prisma transaction IDs MUST NOT trigger false positives
    //    even when executed inside another active `inTransaction` callback.
    const rootWithPrisma7Tx = {
      $transaction: async <T>(fn: (tx: TransactionDb) => Promise<T>) =>
        runDirectPrismaTx((tx) => fn(tx)),
    } as unknown as PrismaClient;

    await inTransaction(rootWithPrisma7Tx, async (outerTx) => {
      await lockEntity(outerTx, "course-catalogue");
      await runDirectPrismaTx(async (independentTx) => {
        // Different txId/scopeState -> completely independent ledger.
        await lockEntity(independentTx, "program:period");
        // Even passing independentTx through inTransaction must NOT merge into outerTx.
        await inTransaction(independentTx, async (nestedIndependent) => {
          await lockEntity(nestedIndependent, "identity:username-namespace");
        });
      });

      // 5. Cross-context stability: enter independent transaction B via `inTransaction`,
      //    then call `outerTx.$transaction` (A) inside B's async context -> A MUST still
      //    resolve to A's stable `scopeState` ledger and catch `course-catalogue` -> `program:period`.
      await inTransaction(rootWithPrisma7Tx, async (txB) => {
        await lockEntity(txB, "program:period");
        await expect(
          (outerTx as unknown as PrismaClient).$transaction(async (innerA) => {
            await lockEntity(innerA, "program:period");
          }),
        ).rejects.toMatchObject({ violation: { code: "ORDER_INVERSION" } });
      });
    });
  });
});
