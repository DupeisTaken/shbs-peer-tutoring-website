import { describe, expect, it, vi } from "vitest";
import {
  PRUNABLE_EMAIL_DELIVERY_STATUSES,
  PROTECTED_EMAIL_DELIVERY_CATEGORIES,
  PROTECTED_EMAIL_DELIVERY_STATUSES,
  RETENTION_TABLES,
  STORAGE_RETENTION_INITIAL_DELAY_MS,
  STORAGE_RETENTION_INTERVAL_MS,
  STORAGE_RETENTION_POLICY,
  UNSUBSCRIBE_TTL_DAYS,
  computeRetentionCutoffs,
  isRetentionPolicySafe,
  runStorageRetentionSweep,
} from "./storage-retention";

const DAY_MS = 24 * 60 * 60_000;
const HOUR_MS = 60 * 60_000;
const NOW = new Date("2026-12-11T03:00:00.000Z");

describe("storage retention policy invariants", () => {
  it("validates the default policy and keeps optional outbox retention strictly beyond the 90-day unsubscribe TTL", () => {
    expect(isRetentionPolicySafe(STORAGE_RETENTION_POLICY)).toBe(true);
    expect(STORAGE_RETENTION_INITIAL_DELAY_MS).toBeGreaterThan(90_000);
    expect(STORAGE_RETENTION_INITIAL_DELAY_MS).toBeLessThan(
      STORAGE_RETENTION_INTERVAL_MS,
    );
    expect(STORAGE_RETENTION_POLICY.emailDeliveryOptionalGraceDays).toBeGreaterThan(
      UNSUBSCRIBE_TTL_DAYS,
    );
    expect(
      isRetentionPolicySafe({
        ...STORAGE_RETENTION_POLICY,
        emailDeliveryOptionalGraceDays: UNSUBSCRIBE_TTL_DAYS,
      }),
    ).toBe(false);
    expect(
      isRetentionPolicySafe({
        ...STORAGE_RETENTION_POLICY,
        authTokenGraceHours: 12,
      }),
    ).toBe(false);
    for (const protectedStatus of PROTECTED_EMAIL_DELIVERY_STATUSES) {
      expect(
        (PRUNABLE_EMAIL_DELIVERY_STATUSES as readonly string[]).includes(
          protectedStatus,
        ),
      ).toBe(false);
    }
  });

  it("computes tiered retention cutoffs directly from the validated policy and fails closed on invalid inputs", () => {
    const cutoffs = computeRetentionCutoffs(NOW);
    expect(NOW.getTime() - cutoffs.authCutoff.getTime()).toBe(
      STORAGE_RETENTION_POLICY.authTokenGraceHours * HOUR_MS,
    );
    expect(NOW.getTime() - cutoffs.usedConfirmationCutoff.getTime()).toBe(
      STORAGE_RETENTION_POLICY.usedConfirmationGraceHours * HOUR_MS,
    );
    expect(NOW.getTime() - cutoffs.stagingCutoff.getTime()).toBe(
      STORAGE_RETENTION_POLICY.signupStagingGraceDays * DAY_MS,
    );
    expect(NOW.getTime() - cutoffs.revokedCalendarCutoff.getTime()).toBe(
      STORAGE_RETENTION_POLICY.revokedCalendarTokenGraceDays * DAY_MS,
    );
    expect(NOW.getTime() - cutoffs.skippedMailCutoff.getTime()).toBe(
      STORAGE_RETENTION_POLICY.emailDeliverySkippedGraceDays * DAY_MS,
    );
    expect(NOW.getTime() - cutoffs.securityMailCutoff.getTime()).toBe(
      STORAGE_RETENTION_POLICY.emailDeliverySecurityGraceDays * DAY_MS,
    );
    expect(NOW.getTime() - cutoffs.optionalMailCutoff.getTime()).toBe(
      STORAGE_RETENTION_POLICY.emailDeliveryOptionalGraceDays * DAY_MS,
    );
    expect(() => computeRetentionCutoffs(new Date(Number.NaN))).toThrow(
      "Invalid retention reference timestamp.",
    );
    expect(() =>
      computeRetentionCutoffs(NOW, {
        ...STORAGE_RETENTION_POLICY,
        emailDeliveryOptionalGraceDays: UNSUBSCRIBE_TTL_DAYS,
      }),
    ).toThrow("Unsafe storage retention policy configuration.");
  });
});

describe("runStorageRetentionSweep", () => {
  it("prunes every retention table in bounded batches with advisory locks, SKIP LOCKED, and attemptStartedAt guard", async () => {
    const executedCalls: Array<{ sql: string; values: unknown[] }> = [];
    const lockKeys: string[] = [];

    const fakeTx = {
      $queryRaw: vi.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
        const sql = strings.join("?");
        if (sql.includes("pg_try_advisory_xact_lock")) {
          lockKeys.push(String(values[0]));
          return [{ locked: true }];
        }
        return [];
      }),
      $executeRaw: vi.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
        const sql = strings.join("?");
        executedCalls.push({ sql, values });
        // Simulate 2 full batches + 1 partial batch on EmailDelivery, 1 partial batch elsewhere.
        if (sql.includes('"EmailDelivery"')) {
          const emailCalls = executedCalls.filter((c) =>
            c.sql.includes('"EmailDelivery"'),
          ).length;
          return emailCalls <= 2 ? 10 : 4;
        }
        return 3;
      }),
    };

    const fakeDb = {
      $transaction: vi.fn(
        async (fn: (tx: typeof fakeTx) => Promise<unknown>) => fn(fakeTx),
      ),
    };

    const summary = await runStorageRetentionSweep(fakeDb as never, {
      now: NOW,
      batchSize: 10,
      maxBatchesPerTable: 5,
    });

    expect(summary.stoppedEarly).toBe(false);
    expect(summary.skippedByLock).toEqual([]);
    expect(summary.deletedByTable.EmailDelivery).toBe(24);
    expect(summary.deletedByTable.EmailVerificationCode).toBe(3);
    expect(summary.deletedByTable.PasswordResetToken).toBe(3);
    expect(summary.deletedByTable.StudentSignupIntent).toBe(3);
    expect(summary.deletedByTable.SessionCalendarToken).toBe(3);
    expect(summary.totalDeleted).toBe(24 + 3 * (RETENTION_TABLES.length - 1));
    for (const { sql } of executedCalls) {
      expect(sql).toContain("FOR UPDATE SKIP LOCKED");
      expect(sql).toContain("LIMIT");
    }
    const emailCall = executedCalls.find((c) => c.sql.includes('"EmailDelivery"'));
    expect(emailCall).toBeDefined();
    expect(emailCall!.sql).toContain(
      `(d.status = 'SENT' OR d."attemptStartedAt" IS NULL)`,
    );
    expect(emailCall!.values[0]).toEqual([...PRUNABLE_EMAIL_DELIVERY_STATUSES]);
    expect(emailCall!.values[1]).toEqual([...PROTECTED_EMAIL_DELIVERY_CATEGORIES]);
    expect(emailCall!.sql).toContain('"RequestInvalidityAppeal"');
    expect(emailCall!.sql).toContain('"RecoveryDeliveryEffect"');
    expect(emailCall!.sql).toContain('"RecoveryTrackedEntity"');
    expect(emailCall!.sql).toContain('"HistoryRowOwnership"');
    expect(new Set(lockKeys).size).toBe(RETENTION_TABLES.length);
  });

  it("respects contended advisory locks, bounds maxBatchesPerTable, and halts cleanly on shutdown", async () => {
    let batchesRun = 0;
    const fakeTx = {
      $queryRaw: vi.fn(async (_strings: TemplateStringsArray, key: unknown) => {
        if (key === "shbs:storage-retention:PasswordResetToken") {
          return [{ locked: false }];
        }
        return [{ locked: true }];
      }),
      $executeRaw: vi.fn(async () => {
        batchesRun++;
        return 10; // always full batch to test maxBatchesPerTable cap
      }),
    };
    const fakeDb = {
      $transaction: vi.fn(
        async (fn: (tx: typeof fakeTx) => Promise<unknown>) => fn(fakeTx),
      ),
    };

    const summary = await runStorageRetentionSweep(fakeDb as never, {
      now: NOW,
      batchSize: 10,
      maxBatchesPerTable: 2,
      shouldStop: () => batchesRun >= 4,
    });

    expect(summary.skippedByLock).toEqual(["PasswordResetToken"]);
    expect(summary.deletedByTable.EmailVerificationCode).toBe(20);
    expect(summary.deletedByTable.PasswordResetToken).toBe(0);
    expect(summary.stoppedEarly).toBe(true);
    expect(batchesRun).toBe(4);
  });

  it("isolates per-table failures so remaining tables still prune cleanly", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const fakeTx = {
        $queryRaw: vi.fn(async () => [{ locked: true }]),
        $executeRaw: vi.fn(async (strings: TemplateStringsArray) => {
          if (strings.join("?").includes('"SignupQuota"')) {
            throw Object.assign(new Error("transient timeout"), { code: "57014" });
          }
          return 1;
        }),
      };
      const fakeDb = {
        $transaction: vi.fn(
          async (fn: (tx: typeof fakeTx) => Promise<unknown>) => fn(fakeTx),
        ),
      };

      const summary = await runStorageRetentionSweep(fakeDb as never, {
        now: NOW,
      });

      expect(summary.deletedByTable.SignupQuota).toBe(0);
      expect(summary.deletedByTable.EmailDelivery).toBe(1);
      expect(summary.totalDeleted).toBe(RETENTION_TABLES.length - 1);
      expect(errorSpy).toHaveBeenCalledWith(
        "[storage-retention] prune failed for SignupQuota",
        expect.objectContaining({ code: "57014" }),
      );
    } finally {
      errorSpy.mockRestore();
    }
  });
});
