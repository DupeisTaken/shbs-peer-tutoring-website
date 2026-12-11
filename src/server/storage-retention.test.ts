import { describe, expect, it, vi } from "vitest";
import {
  PROTECTED_EMAIL_DELIVERY_CATEGORIES,
  PROTECTED_EMAIL_DELIVERY_STATUSES,
  RETENTION_TABLES,
  STORAGE_RETENTION_INITIAL_DELAY_MS,
  STORAGE_RETENTION_INTERVAL_MS,
  STORAGE_RETENTION_POLICY,
  UNSUBSCRIBE_TTL_DAYS,
  isEmailDeliveryEligibleForPruning,
  isRetentionPolicySafe,
  runStorageRetentionSweep,
  type EmailDeliveryRetentionCandidate,
} from "./storage-retention";

const DAY_MS = 24 * 60 * 60_000;
const NOW = new Date("2026-12-11T03:00:00.000Z");

function makeCandidate(
  overrides: Partial<EmailDeliveryRetentionCandidate> = {},
): EmailDeliveryRetentionCandidate {
  return {
    status: "SENT",
    category: "reminder",
    createdAt: new Date(NOW.getTime() - 120 * DAY_MS),
    completedAt: new Date(NOW.getTime() - 120 * DAY_MS),
    schoolHoursReportId: null,
    monthlyHoursReportId: null,
    schoolHoursReminderSourceId: null,
    requestKind: null,
    requestId: null,
    hasRequestAppeal: false,
    hasChildReminder: false,
    hasRecoveryEffect: false,
    hasRecoveryTracking: false,
    hasHistoryRowOwnership: false,
    ...overrides,
  };
}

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
  });

  it("never marks protected categories, active/uncertain states, report/request rows, or referenced rows eligible", () => {
    for (const status of PROTECTED_EMAIL_DELIVERY_STATUSES) {
      expect(
        isEmailDeliveryEligibleForPruning(makeCandidate({ status }), NOW),
      ).toBe(false);
    }
    for (const category of PROTECTED_EMAIL_DELIVERY_CATEGORIES) {
      expect(
        isEmailDeliveryEligibleForPruning(makeCandidate({ category }), NOW),
      ).toBe(false);
    }
    const protectedMutations: Partial<EmailDeliveryRetentionCandidate>[] = [
      { schoolHoursReportId: "rep-1" },
      { monthlyHoursReportId: "rep-2" },
      { schoolHoursReminderSourceId: "del-1" },
      { requestKind: "survey" },
      { requestId: "req-1" },
      { hasRequestAppeal: true },
      { hasChildReminder: true },
      { hasRecoveryEffect: true },
      { hasRecoveryTracking: true },
      { hasHistoryRowOwnership: true },
      { status: "UNKNOWN_CUSTOM" },
    ];
    for (const mutation of protectedMutations) {
      expect(
        isEmailDeliveryEligibleForPruning(makeCandidate(mutation), NOW),
      ).toBe(false);
    }
  });

  it("enforces tiered grace windows for SKIPPED (7d), security (30d), and optional mail (95d)", () => {
    expect(
      isEmailDeliveryEligibleForPruning(
        makeCandidate({
          status: "SKIPPED",
          completedAt: new Date(NOW.getTime() - 6 * DAY_MS),
        }),
        NOW,
      ),
    ).toBe(false);
    expect(
      isEmailDeliveryEligibleForPruning(
        makeCandidate({
          status: "SKIPPED",
          completedAt: new Date(NOW.getTime() - 7 * DAY_MS),
        }),
        NOW,
      ),
    ).toBe(true);
    expect(
      isEmailDeliveryEligibleForPruning(
        makeCandidate({
          category: "security",
          completedAt: new Date(NOW.getTime() - 29 * DAY_MS),
        }),
        NOW,
      ),
    ).toBe(false);
    expect(
      isEmailDeliveryEligibleForPruning(
        makeCandidate({
          category: "security",
          completedAt: new Date(NOW.getTime() - 30 * DAY_MS),
        }),
        NOW,
      ),
    ).toBe(true);
    expect(
      isEmailDeliveryEligibleForPruning(
        makeCandidate({
          category: "messages",
          completedAt: new Date(NOW.getTime() - 94 * DAY_MS),
        }),
        NOW,
      ),
    ).toBe(false);
    expect(
      isEmailDeliveryEligibleForPruning(
        makeCandidate({
          category: "messages",
          completedAt: new Date(NOW.getTime() - 95 * DAY_MS),
        }),
        NOW,
      ),
    ).toBe(true);
  });
});

describe("runStorageRetentionSweep", () => {
  it("prunes every retention table in bounded batches with advisory locks and SKIP LOCKED", async () => {
    const executedSql: string[] = [];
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
      $executeRaw: vi.fn(async (strings: TemplateStringsArray) => {
        const sql = strings.join("?");
        executedSql.push(sql);
        // Simulate 2 full batches + 1 partial batch on EmailDelivery, 1 partial batch elsewhere.
        if (sql.includes('"EmailDelivery"')) {
          const emailCalls = executedSql.filter((s) =>
            s.includes('"EmailDelivery"'),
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
    for (const sql of executedSql) {
      expect(sql).toContain("FOR UPDATE SKIP LOCKED");
      expect(sql).toContain("LIMIT");
    }
    const emailSql = executedSql.find((s) => s.includes('"EmailDelivery"'));
    expect(emailSql).toContain("request_service");
    expect(emailSql).toContain("school_hours");
    expect(emailSql).toContain("monthly_hours");
    expect(emailSql).toContain('"RequestInvalidityAppeal"');
    expect(emailSql).toContain('"RecoveryDeliveryEffect"');
    expect(emailSql).toContain('"RecoveryTrackedEntity"');
    expect(emailSql).toContain('"HistoryRowOwnership"');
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
