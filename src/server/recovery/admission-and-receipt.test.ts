import { beforeEach, describe, expect, it, vi } from "vitest";
import { UsernameSnapshotConflict } from "~/server/auth/username-snapshot";
import type { DomainDb, TransactionDb } from "~/server/transactions";
import { databaseScope } from "~/server/db-scope";

const {
  mockLockEntity,
  mockLockUsernameNamespace,
  mockCancelRecoveryDeliveryEffects,
  mockLockRecoveryDeliveryRoots,
  mockReadRecoveryDeliveryInventory,
  mockReadRecoveryReceipt,
} = vi.hoisted(() => ({
  mockLockEntity: vi.fn(),
  mockLockUsernameNamespace: vi.fn(),
  mockCancelRecoveryDeliveryEffects: vi.fn(async () => ({
    version: 1 as const,
    effects: [],
  })),
  mockLockRecoveryDeliveryRoots: vi.fn(async () => undefined),
  mockReadRecoveryDeliveryInventory: vi.fn(async () => ({
    version: 1 as const,
    coverage: "COMPLETE" as const,
    blockers: [],
    warnings: [],
    effects: [],
    compensatedEventIds: [],
  })),
  mockReadRecoveryReceipt: vi.fn(),
}));

vi.mock("~/server/transactions", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    lockEntity: mockLockEntity,
  };
});

vi.mock("~/server/auth/username-namespace", () => ({
  lockUsernameNamespace: mockLockUsernameNamespace,
}));

vi.mock("~/server/recovery/admission-root-policy", () => ({
  validateAdmissionRootChanges: vi.fn(() => ({
    supported: true,
    unsupportedChangeIndexes: [],
  })),
}));

vi.mock("~/server/recovery/delivery-effects", () => ({
  cancelRecoveryDeliveryEffects: mockCancelRecoveryDeliveryEffects,
  lockRecoveryDeliveryRoots: mockLockRecoveryDeliveryRoots,
  inspectRecoveryDeliveryEffects: mockReadRecoveryDeliveryInventory,
  readRecoveryDeliveryInventory: mockReadRecoveryDeliveryInventory,
}));

vi.mock("~/server/recovery/receipt", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    readRecoveryReceipt: mockReadRecoveryReceipt,
  };
});

import {
  applyAdmissionRecovery,
  inspectAdmissionRecovery,
  unsupportedDependentTables,
} from "./admission";
import { recoveryEventPrefix } from "~/lib/recovery-evidence";
import { recoveryRouter } from "~/server/api/routers/recovery";

const validClientKey = "dd2fb7bb-268a-4d7e-aeea-c81b7b534888";
const validFingerprint = "a".repeat(64);

function makeAdmissionTx(overrides?: {
  source?: {
    id: string;
    kind: string;
    applicationId: string | null;
    before?: unknown;
    createdAt?: Date;
  } | null;
  principal?: {
    id?: string;
    name: string | null;
    username: string | null;
    role: string;
    suspendedAt: Date | null;
    mergedIntoId: string | null;
    recoveryVoidedAt: Date | null;
  } | null;
  compensatingSetting?: string | null;
  targetAccountIds?: string[];
  fingerprint?: string;
}) {
  const ops: string[] = [];
  const before = {
    application: {
      id: "app-1",
      status: "PENDING",
      decisionComment: null,
      decidedAt: null,
      decidedByTutorId: null,
      promotedTutorId: null,
    },
    tutor: null,
    account: null,
  };
  const source =
    overrides?.source === undefined
      ? {
          id: "action-1",
          kind: "INITIAL_ADMISSION",
          applicationId: "app-1",
          before,
          after: {
            tutor: { id: "tutor-1", status: "ACTIVE" },
            account: null,
            codeIds: ["code-1"],
          },
          createdAt: new Date("2026-09-01T00:00:00Z"),
        }
      : overrides.source;
  const principal =
    overrides?.principal === undefined
      ? {
          id: "admin-1",
          name: "Head Admin",
          username: "head",
          role: "HEAD",
          suspendedAt: null,
          mergedIntoId: null,
          recoveryVoidedAt: null,
        }
      : overrides.principal;

  const tx = {
    $queryRaw: vi.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const sql = strings.join("?").replace(/\s+/g, " ").trim();
      if (sql.includes('FROM "User"') && sql.includes("FOR UPDATE")) {
        ops.push(`user:FOR_UPDATE:${String(values[0])}`);
        return [{ id: values[0] }];
      }
      if (sql.includes('FROM "User"') && sql.includes("FOR SHARE")) {
        ops.push(`user:FOR_SHARE:${String(values[0])}`);
        return [{ id: values[0] }];
      }
      if (sql.includes('FROM "TutorApplication"')) {
        ops.push(`application:FOR_UPDATE:${String(values[0])}`);
        return [{ id: values[0] }];
      }
      if (sql.includes("current_setting('shbs.recovery_compensating'")) {
        ops.push("guc:read");
        return [{ compensating: overrides?.compensatingSetting ?? "" }];
      }
      if (sql.includes("set_config('shbs.recovery_compensating'")) {
        const val = typeof values[0] === "string" ? values[0] : "";
        ops.push(`guc:set:${val}`);
        return [{ set_config: val }];
      }
      if (sql.includes("session_replication_role")) {
        return [{ mode: "origin" }];
      }
      if (sql.includes("pg_trigger")) {
        // Empty means zero tables missing recovery_change_journal coverage
        return [];
      }
      return [];
    }),
    $executeRaw: vi.fn(async (strings: TemplateStringsArray) => {
      const sql = strings.join("?").replace(/\s+/g, " ").trim();
      if (sql.includes('"RecoveryFence"')) ops.push("fence:upsert");
      return 1;
    }),
    recoveryAction: {
      findUnique: vi.fn(async () => source),
    },
    recoveryTrackedEntity: {
      findMany: vi.fn(async () =>
        (overrides?.targetAccountIds ?? []).map((recordId) => ({
          entity: "User",
          recordId,
        })),
      ),
    },
    recoveryChange: {
      findMany: vi.fn(
        async (args?: { where?: { entity?: string } }) =>
          args?.where?.entity === "User"
            ? (overrides?.targetAccountIds ?? []).map((id) => ({
                recordKey: { id },
              }))
            : [],
      ),
    },
    studentSurvey: {
      findMany: vi.fn(async () => []),
    },
    recoveryEvent: {
      findMany: vi.fn(async (args?: { where?: { kind?: string } }) =>
        args?.where?.kind === "REGISTRATION"
          ? []
          : [
              {
                id: "ev-admission-1",
                actionId: "action-1",
                transactionId: "tx-1",
                kind: "ADMISSION",
                createdAt: new Date("2026-09-01T00:00:00Z"),
                payload: null,
              },
            ],
      ),
    },
    recoveryReceipt: {
      findUnique: vi.fn(async () => null),
      create: vi.fn(async () => {
        ops.push("receipt:create");
        return { id: "receipt-1" };
      }),
    },
    registrationCode: {
      findMany: vi.fn(async () => [
        {
          id: "code-1",
          tutorId: "tutor-1",
          usedAt: null,
          usedByUserId: null,
          expiresAt: new Date("2026-10-01T00:00:00Z"),
          role: "TUTOR",
        },
      ]),
      updateMany: vi.fn(async () => {
        ops.push("registrationCode:updateMany");
        return { count: 1 };
      }),
    },
    tutor: {
      findUnique: vi.fn(async () => ({
        id: "tutor-1",
        status: "ACTIVE",
        personId: null,
        preferredAssignedBlocks: null,
      })),
      update: vi.fn(async () => {
        ops.push("tutor:update");
        return { id: "tutor-1" };
      }),
    },
    tutorApplication: {
      findUnique: vi.fn(async () => ({
        id: "app-1",
        type: "INITIAL",
        name: "Applicant One",
        status: "ACCEPTED",
        email: "applicant@example.edu",
        updatedAt: new Date("2026-09-01T00:00:00Z"),
        promotedTutorId: "tutor-1",
        invalidatedAt: null,
      })),
      count: vi.fn(async () => 0),
      update: vi.fn(async () => {
        ops.push("tutorApplication:update");
        return { id: "app-1" };
      }),
    },
    user: {
      findUnique: vi.fn(async () => principal),
      findMany: vi.fn(async () => []),
    },
    auditLog: {
      create: vi.fn(async () => {
        ops.push("auditLog:create");
        return { id: "audit-1" };
      }),
    },
    pairing: {
      findMany: vi.fn(async () => []),
      updateMany: vi.fn(async () => ({ count: 0 })),
      deleteMany: vi.fn(async () => ({ count: 0 })),
    },
    pairingTutee: { deleteMany: vi.fn(async () => ({ count: 0 })) },
    tutorFirstAssignmentDeadline: {
      findMany: vi.fn(async () => []),
      deleteMany: vi.fn(async () => ({ count: 0 })),
    },
    tutee: {
      findMany: vi.fn(async () => []),
      updateMany: vi.fn(async () => ({ count: 0 })),
    },
    session: { findMany: vi.fn(async () => []) },
  };

  return { tx: tx as unknown as TransactionDb, rawTx: tx, ops };
}

describe("applyAdmissionRecovery (#1098)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockLockEntity.mockImplementation(async () => undefined);
    mockLockUsernameNamespace.mockImplementation(async () => undefined);
  });

  it("rejects unauthorized, suspended, merged, or recovery-voided actors with FORBIDDEN before checking action existence or kind", async () => {
    const unauthorizedActors = [
      null,
      {
        name: "Coord",
        username: "coord",
        role: "COORDINATOR",
        suspendedAt: null,
        mergedIntoId: null,
        recoveryVoidedAt: null,
      },
      {
        name: "Suspended",
        username: "susp",
        role: "HEAD",
        suspendedAt: new Date(),
        mergedIntoId: null,
        recoveryVoidedAt: null,
      },
      {
        name: "Merged",
        username: "merged",
        role: "ADMIN",
        suspendedAt: null,
        mergedIntoId: "other-user",
        recoveryVoidedAt: null,
      },
      {
        name: "Voided",
        username: "voided",
        role: "HEAD",
        suspendedAt: null,
        mergedIntoId: null,
        recoveryVoidedAt: new Date(),
      },
    ];

    for (const principal of unauthorizedActors) {
      // Missing actionId must still return FORBIDDEN (no existence oracle, no P2025 500)
      const missing = makeAdmissionTx({ source: null, principal });
      await expect(
        applyAdmissionRecovery(
          missing.tx,
          {
            actionId: "unknown-id",
            expectedFingerprint: validFingerprint,
            clientKey: validClientKey,
            reason: "Attempt unauthorized probe",
          },
          { id: "actor-1" },
        ),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
      expect(missing.ops).not.toContain("fence:upsert");

      // Non-INITIAL_ADMISSION actionId must also return FORBIDDEN (no kind oracle)
      const wrongKind = makeAdmissionTx({
        source: {
          id: "checkpoint-action",
          kind: "DOMAIN_CHECKPOINT",
          applicationId: null,
        },
        principal,
      });
      await expect(
        applyAdmissionRecovery(
          wrongKind.tx,
          {
            actionId: "checkpoint-action",
            expectedFingerprint: validFingerprint,
            clientKey: validClientKey,
            reason: "Attempt unauthorized kind probe",
          },
          { id: "actor-1" },
        ),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
    }
  });

  it("returns NOT_FOUND for authorized actors on unknown actionId and PRECONDITION_FAILED for non-admission kind", async () => {
    const missing = makeAdmissionTx({ source: null });
    await expect(
      applyAdmissionRecovery(
        missing.tx,
        {
          actionId: "missing-action",
          expectedFingerprint: validFingerprint,
          clientKey: validClientKey,
          reason: "Valid admin missing lookup",
        },
        { id: "admin-1" },
      ),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });

    const wrongKind = makeAdmissionTx({
      source: {
        id: "checkpoint-action",
        kind: "DOMAIN_CHECKPOINT",
        applicationId: null,
      },
    });
    await expect(
      applyAdmissionRecovery(
        wrongKind.tx,
        {
          actionId: "checkpoint-action",
          expectedFingerprint: validFingerprint,
          clientKey: validClientKey,
          reason: "Valid admin wrong kind",
        },
        { id: "admin-1" },
      ),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  });

  it("locks targets and actor in canonical sorted order (FOR UPDATE for targets, FOR SHARE for non-target actor)", async () => {
    const lockOrder: string[] = [];
    mockLockEntity.mockImplementation(async (_tx: unknown, key: string) => {
      lockOrder.push(`entity:${key}`);
    });
    mockLockUsernameNamespace.mockImplementation(async () => {
      lockOrder.push("username-namespace");
    });

    const { tx, ops } = makeAdmissionTx({
      targetAccountIds: ["user-z", "user-a"],
      principal: {
        id: "user-m",
        name: "Head",
        username: "head",
        role: "HEAD",
        suspendedAt: null,
        mergedIntoId: null,
        recoveryVoidedAt: null,
      },
    });
    // Force early stop right after RecoveryFence via existing receipt with mismatched hash
    (
      tx as unknown as {
        recoveryReceipt: { findUnique: ReturnType<typeof vi.fn> };
      }
    ).recoveryReceipt.findUnique.mockResolvedValueOnce({
      id: "prev",
      actionId: "action-1",
      inputHash: "different",
    });

    await expect(
      applyAdmissionRecovery(
        tx,
        {
          actionId: "action-1",
          expectedFingerprint: validFingerprint,
          clientKey: validClientKey,
          reason: "Lock order check",
        },
        { id: "user-m" },
      ),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    expect(lockOrder).toEqual([
      "entity:program:period",
      "username-namespace",
      "entity:account-profile:user-a",
      "entity:account-profile:user-z",
      "entity:interview:app-1",
    ]);
    expect(ops).toEqual([
      "user:FOR_UPDATE:user-a",
      "user:FOR_SHARE:user-m",
      "user:FOR_UPDATE:user-z",
      "application:FOR_UPDATE:app-1",
      "fence:upsert",
    ]);
  });

  it("rejects nested shbs.recovery_compensating with CONFLICT and resets it to empty string before receipt/audit writes", async () => {
    const inspectFixture = makeAdmissionTx();
    const plan = await inspectAdmissionRecovery(inspectFixture.tx, {
      actionId: "action-1",
    });
    expect(plan.blockers).toEqual([]);
    expect(plan.coverage).toBe("COMPLETE");

    // 1. Nested shbs.recovery_compensating is rejected with CONFLICT
    const nested = makeAdmissionTx({ compensatingSetting: "other-action" });
    await expect(
      applyAdmissionRecovery(
        nested.tx,
        {
          actionId: "action-1",
          expectedFingerprint: plan.fingerprint,
          clientKey: validClientKey,
          reason: "Nested compensation check",
        },
        { id: "admin-1" },
      ),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(nested.ops).not.toContain("guc:set:action-1");
    expect(nested.ops).not.toContain("receipt:create");

    // 2. Normal apply sets GUC -> runs domain writes + delivery cancellation -> resets GUC to '' -> creates receipt & auditLog
    const normal = makeAdmissionTx({ compensatingSetting: "" });
    const result = await applyAdmissionRecovery(
      normal.tx,
      {
        actionId: "action-1",
        expectedFingerprint: plan.fingerprint,
        clientKey: validClientKey,
        reason: "Valid admission void",
      },
      { id: "admin-1" },
    );
    expect(result).toEqual({
      actionId: "action-1",
      receiptId: "receipt-1",
      replayed: false,
    });
    const setIdx = normal.ops.indexOf("guc:set:action-1");
    const appUpdateIdx = normal.ops.indexOf("tutorApplication:update");
    const resetIdx = normal.ops.indexOf("guc:set:");
    const receiptIdx = normal.ops.indexOf("receipt:create");
    const auditIdx = normal.ops.indexOf("auditLog:create");
    expect(setIdx).toBeGreaterThan(-1);
    expect(appUpdateIdx).toBeGreaterThan(setIdx);
    expect(resetIdx).toBeGreaterThan(appUpdateIdx);
    expect(receiptIdx).toBeGreaterThan(resetIdx);
    expect(auditIdx).toBeGreaterThan(receiptIdx);
  });

  it("blocks admission recovery when SessionTuteeExcuse appears in dependent changes (#1447)", async () => {
    expect(unsupportedDependentTables.has("SessionTuteeExcuse")).toBe(true);
    const fixture = makeAdmissionTx();
    fixture.rawTx.recoveryChange.findMany.mockImplementation(
      async (args?: { where?: { entity?: string } }) =>
        args?.where?.entity === "User"
          ? []
          : [
              {
                id: 1n,
                actionId: "action-1",
                eventId: "ev-admission-1",
                entity: "SessionTuteeExcuse",
                operation: "INSERT",
                recordKey: {
                  id: "excuse-1",
                  cohortId: "cohort-1",
                  tuteeId: "tutee-1",
                  submittedById: "user-1",
                  reviewedById: null,
                },
                before: null,
                after: {
                  id: "excuse-1",
                  cohortId: "cohort-1",
                  tuteeId: "tutee-1",
                  submittedById: "user-1",
                  status: "EXCUSED",
                  isLate: false,
                  version: 1,
                },
                changedFields: null,
                createdAt: new Date("2026-09-01T00:00:00Z"),
              },
            ],
    );

    const plan = await inspectAdmissionRecovery(fixture.tx, {
      actionId: "action-1",
    });
    expect(plan).toMatchObject({
      coverage: "UNKNOWN",
      websiteEligible: false,
    });
    expect(plan.blockers).toContain(recoveryEventPrefix + "UNSUPPORTED.");
  });
});

describe("recoveryRouter.receipt (#1141)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  function makeCaller(db: DomainDb) {
    return recoveryRouter.createCaller({
      db,
      session: {
        user: {
          id: "admin-1",
          role: "ADMIN",
          name: "Admin",
          email: "admin@example.edu",
        },
        role: "ADMIN",
        expires: new Date(Date.now() + 3600_000).toISOString(),
      },
      headers: new Headers(),
    } as unknown as Parameters<typeof recoveryRouter.createCaller>[0]);
  }

  it("wraps receipt reads in a read-only RepeatableRead transaction and throws NOT_FOUND on missing IDs", async () => {
    const executedSql: string[] = [];
    let observedIsolation: string | undefined;
    const tx = {
      $executeRaw: vi.fn(async (strings: TemplateStringsArray) => {
        executedSql.push(strings.join("?").trim());
        return 0;
      }),
    };
    const rootDb = {
      user: {
        findUnique: vi.fn(async () => ({
          id: "admin-1",
          role: "ADMIN",
          name: "Admin",
          email: "admin@example.edu",
          username: "admin",
          suspendedAt: null,
          mergedIntoId: null,
          recoveryVoidedAt: null,
          sessionVersion: 0,
          tutorAccessRevoked: false,
          tuteeMember: false,
          crewStatus: null,
          translatorMember: false,
          studentId: null,
          tutorId: null,
          historyAccessRevision: 0,
        })),
      },
      $transaction: vi.fn(
        async (
          fn: (client: unknown) => Promise<unknown>,
          opts?: { isolationLevel?: string },
        ) => {
          observedIsolation = opts?.isolationLevel;
          return fn(tx);
        },
      ),
    } as unknown as DomainDb;

    mockReadRecoveryReceipt.mockResolvedValueOnce(null);
    const caller = makeCaller(rootDb);
    await expect(caller.receipt({ id: "missing-receipt" })).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
    expect(observedIsolation).toBe("RepeatableRead");
    expect(executedSql).toEqual(["SET TRANSACTION READ ONLY"]);
    expect(mockReadRecoveryReceipt).toHaveBeenCalledWith(
      tx,
      "missing-receipt",
      "admin-1",
    );

    // Valid receipt returns cleanly
    const fakeReceipt = { version: 1, id: "receipt-1" };
    mockReadRecoveryReceipt.mockResolvedValueOnce(fakeReceipt);
    const found = await caller.receipt({ id: "receipt-1" });
    expect(found).toEqual(fakeReceipt);
  });

  it("skips SET TRANSACTION READ ONLY when composed inside an active databaseScope transaction", async () => {
    const executedSql: string[] = [];
    const scopedTx = {
      user: {
        findUnique: vi.fn(async () => ({
          id: "admin-1",
          role: "ADMIN",
          name: "Admin",
          email: "admin@example.edu",
          username: "admin",
          suspendedAt: null,
          mergedIntoId: null,
          recoveryVoidedAt: null,
          sessionVersion: 0,
          tutorAccessRevoked: false,
          tuteeMember: false,
          crewStatus: null,
          translatorMember: false,
          studentId: null,
          tutorId: null,
          historyAccessRevision: 0,
        })),
      },
      $executeRaw: vi.fn(async (strings: TemplateStringsArray) => {
        executedSql.push(strings.join("?").trim());
        return 0;
      }),
    } as unknown as TransactionDb;
    const rootDb = {
      user: scopedTx.user,
      $transaction: vi.fn(),
    } as unknown as DomainDb;

    const fakeReceipt = { version: 1, id: "receipt-scoped" };
    mockReadRecoveryReceipt.mockResolvedValueOnce(fakeReceipt);

    const caller = makeCaller(rootDb);
    const found = await databaseScope.run(scopedTx, () =>
      caller.receipt({ id: "receipt-scoped" }),
    );
    expect(found).toEqual(fakeReceipt);
    expect(executedSql).toEqual([]);
  });

  it("applyAdmissionRecovery retries UsernameSnapshotConflict at the outer boundary and exempts ApprovalRequest in coverage SQL (Bugs 2A & 4)", async () => {
    let attempts = 0;
    let coverageExemptParam: unknown = null;
    const { tx, rawTx } = makeAdmissionTx();
    (rawTx as Record<string, unknown>).$executeRawUnsafe = vi.fn(async () => 0);
    const baseQueryRaw = rawTx.$queryRaw;
    rawTx.$queryRaw = vi.fn(
      async (strings: TemplateStringsArray, ...values: unknown[]) => {
        const sql = strings.join("?");
        if (sql.includes("FROM pg_tables")) {
          coverageExemptParam = values[0] ?? null;
          return [];
        }
        return baseQueryRaw(strings, ...values);
      },
    );
    mockLockUsernameNamespace.mockImplementationOnce(async () => {
      attempts += 1;
      throw new UsernameSnapshotConflict(new Error("40001"));
    });
    const txSpy = vi.fn(
      async (work: (client: TransactionDb) => Promise<unknown>) => work(tx),
    );
    const rootDb = {
      $transaction: txSpy,
    } as unknown as DomainDb;

    const plan = await inspectAdmissionRecovery(rootDb, {
      actionId: "action-1",
    });
    expect(coverageExemptParam).toContain("ApprovalRequest");

    const result = await applyAdmissionRecovery(
      rootDb,
      {
        actionId: "action-1",
        expectedFingerprint: plan.fingerprint,
        clientKey: "22222222-2222-4222-8222-222222222222",
        reason: "Retry namespace snapshot conflict during admission recovery",
      },
      { id: "admin-1" },
    );
    expect(attempts).toBe(1);
    expect(result.receiptId).toBe("receipt-1");
    // 1 for inspect + 2 for apply (1 failed snapshot + 1 retry)
    expect(txSpy).toHaveBeenCalledTimes(3);
  });
});
