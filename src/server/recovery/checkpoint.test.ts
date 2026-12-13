import { describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "../../../generated/prisma";
import { inTransaction } from "~/server/transactions";
import {
  applyRecoveryCheckpoint,
  captureRecoveryCheckpoint,
  lockCheckpointActorAndProfiles,
  resolveCheckpointProfileLockIds,
  withAutomaticRecoveryCheckpoint,
  withParticipantLifecycleCheckpoint,
} from "./checkpoint";
import type { TransactionDb } from "~/server/transactions";

function createCheckpointTx() {
  const settings: Record<string, string> = {};
  let actionSeq = 0;
  let checkpointSeq = 0;
  const tx = {
    $executeRaw: vi.fn(async () => 1),
    $queryRaw: vi.fn(async (parts: TemplateStringsArray, ...values: unknown[]) => {
      const sql = parts.join("?");
      if (sql.includes("AS action,current_setting")) {
        return [
          {
            action: settings.action ?? null,
            kind: settings.kind ?? null,
            compensating: settings.compensating ?? null,
          },
        ];
      }
      if (sql.includes("txid_current()")) {
        return [{ transactionId: "tx-1001" }];
      }
      if (sql.includes("set_config('shbs.recovery_action'")) {
        settings.action = typeof values[0] === "string" ? values[0] : "";
        settings.kind = typeof values[1] === "string" ? values[1] : "";
        return [];
      }
      return [];
    }),
    studentSurvey: {
      findUnique: vi.fn(async () => ({
        tuteeId: null,
      })),
      findUniqueOrThrow: vi.fn(async () => ({
        id: "survey-1",
        email: "student@example.test",
        tuteeId: null,
        intakeTermId: "term-1",
        payload: {},
        currentPayload: null,
      })),
    },
    term: {
      findUniqueOrThrow: vi.fn(async () => ({
        id: "term-1",
        active: true,
      })),
    },
    studentRequestReview: {
      findMany: vi.fn(async () => []),
    },
    recoveryAction: {
      create: vi.fn(async () => ({ id: `action-${++actionSeq}` })),
      update: vi.fn(async () => ({ id: `action-${actionSeq}` })),
    },
    recoveryCheckpoint: {
      create: vi.fn(async () => ({ id: `checkpoint-${++checkpointSeq}` })),
      findUnique: vi.fn(async () => null),
    },
    recoveryTrackedEntity: {
      createMany: vi.fn(async () => ({ count: 1 })),
    },
    recoveryEvent: {
      create: vi.fn(async () => ({})),
    },
  };
  return { tx, settings };
}

describe("recovery checkpoint isolation", () => {
  it("allows withAutomaticRecoveryCheckpoint inside an active ReadCommitted inTransaction", async () => {
    const { tx, settings } = createCheckpointTx();
    const seenIsolation: Array<string | undefined> = [];
    const rootDb = {
      $transaction: vi.fn(
        async (
          work: (client: typeof tx) => Promise<unknown>,
          options?: { isolationLevel?: string },
        ) => {
          seenIsolation.push(options?.isolationLevel);
          return work(tx);
        },
      ),
    } as unknown as PrismaClient;

    const result = await inTransaction(rootDb, async (activeTx) => {
      return withAutomaticRecoveryCheckpoint(
        activeTx,
        { adapter: "STUDENT_WORKFLOW", sourceId: "survey-1" },
        null,
        async () => {
          expect(settings.action).toBe("action-1");
          expect(settings.kind).toBe("STUDENT_WORKFLOW");
          return "completed";
        },
      );
    });

    expect(result).toBe("completed");
    expect(seenIsolation).toEqual([undefined]);
    expect(tx.recoveryCheckpoint.create).toHaveBeenCalledOnce();
    expect(settings.action).toBe("");
    expect(settings.kind).toBe("");
  });

  it("retains Serializable isolation for standalone captureRecoveryCheckpoint", async () => {
    const { tx } = createCheckpointTx();
    const seenIsolation: Array<string | undefined> = [];
    const rootDb = {
      $transaction: vi.fn(
        async (
          work: (client: typeof tx) => Promise<unknown>,
          options?: { isolationLevel?: string },
        ) => {
          seenIsolation.push(options?.isolationLevel);
          return work(tx);
        },
      ),
    } as unknown as PrismaClient;

    // Nested manual capture inside an active ReadCommitted transaction still fails closed.
    await expect(
      inTransaction(rootDb, async (activeTx) =>
        captureRecoveryCheckpoint(
          activeTx,
          { adapter: "STUDENT_WORKFLOW", sourceId: "survey-1" },
          { id: "admin-1" },
        ),
      ),
    ).rejects.toThrow(
      "Cannot nest Serializable transaction inside active ReadCommitted transaction.",
    );

    // Standalone manual capture requests Serializable isolation.
    const txWithActor = {
      ...tx,
      user: {
        findUnique: vi.fn(async () => null),
      },
    };
    const standaloneDb = {
      $transaction: vi.fn(
        async (
          work: (client: typeof txWithActor) => Promise<unknown>,
          options?: { isolationLevel?: string },
        ) => {
          seenIsolation.push(options?.isolationLevel);
          return work(txWithActor);
        },
      ),
    } as unknown as PrismaClient;

    await expect(
      captureRecoveryCheckpoint(
        standaloneDb,
        { adapter: "STUDENT_WORKFLOW", sourceId: "survey-1" },
        { id: "admin-1" },
      ),
    ).rejects.toThrow("Current management authority is required");
    expect(seenIsolation).toEqual([undefined, "Serializable"]);
  });
});

describe("checkpoint profile lock resolution and under-lock anti-oracle", () => {
  it("resolves STUDENT_QUARTER_WITHDRAWAL owner IDs and locks actor + targets in ascending order without FOR SHARE -> FOR UPDATE upgrade", async () => {
    const events: string[] = [];
    const tx = {
      $executeRaw: vi.fn(async (parts: TemplateStringsArray, key?: string) => {
        if (parts.join("?").includes("pg_advisory_xact_lock") && key) {
          events.push(`lock:${key}`);
        }
        return 1;
      }),
      $queryRaw: vi.fn(
        async (parts: TemplateStringsArray, ...values: unknown[]) => {
          const sql = parts.join("?").replace(/\s+/g, " ").trim();
          events.push(`sql:${sql}:${values.map(String).join(",")}`);
          return [];
        },
      ),
      studentRequestReview: {
        findUnique: vi.fn(async () => ({
          kind: "STUDENT_ABORT",
          surveyId: "survey-1",
          legacyTuteeId: null,
          requestedByUserId: "user-b",
        })),
      },
      studentSurvey: {
        findUnique: vi.fn(async () => ({ tuteeId: "tutee-1" })),
      },
      user: {
        findUnique: vi.fn(async () => ({ studentId: "tutee-1" })),
        findMany: vi.fn(async () => [{ id: "user-a" }]),
      },
      studentProfileOwnership: {
        findMany: vi.fn(async () => [{ userId: "user-c", tuteeId: "tutee-1" }]),
      },
      participantConsolidation: {
        findUnique: vi.fn(async () => null),
      },
    } as unknown as TransactionDb;

    const ownerIds = await resolveCheckpointProfileLockIds(
      tx,
      "STUDENT_QUARTER_WITHDRAWAL",
      "review-1",
      undefined,
      "user-b",
    );
    expect(ownerIds).toEqual(["user-a", "user-b", "user-c"]);

    // Case 1: actor IS one of the withdrawal owners (user-b) -> locked FOR UPDATE directly, NEVER FOR SHARE.
    await lockCheckpointActorAndProfiles(tx, "user-b", ownerIds);
    expect(events).toEqual([
      "lock:account-profile:user-a",
      "lock:account-profile:user-b",
      "lock:account-profile:user-c",
      'sql:SELECT id FROM "User" WHERE id=? FOR UPDATE:user-a',
      'sql:SELECT id FROM "User" WHERE id=? FOR UPDATE:user-b',
      'sql:SELECT id FROM "User" WHERE id=? FOR UPDATE:user-c',
    ]);

    // Case 2: actor is distinct (user-ab) -> sorted jointly with targets, FOR SHARE only for non-target actor.
    events.length = 0;
    await lockCheckpointActorAndProfiles(tx, "user-ab", ownerIds);
    expect(events).toEqual([
      "lock:account-profile:user-a",
      "lock:account-profile:user-b",
      "lock:account-profile:user-c",
      'sql:SELECT id FROM "User" WHERE id=? FOR UPDATE:user-a',
      'sql:SELECT id FROM "User" WHERE id=? FOR SHARE:user-ab',
      'sql:SELECT id FROM "User" WHERE id=? FOR UPDATE:user-b',
      'sql:SELECT id FROM "User" WHERE id=? FOR UPDATE:user-c',
    ]);
  });

  it("rejects unauthorized actor with FORBIDDEN before throwing NOT_FOUND on missing checkpoint or participant", async () => {
    const events: string[] = [];
    const tx = {
      $executeRaw: vi.fn(async (parts: TemplateStringsArray, key?: string) => {
        if (parts.join("?").includes("pg_advisory_xact_lock") && key) {
          events.push(`lock:${key}`);
        }
        return 1;
      }),
      $queryRaw: vi.fn(
        async (parts: TemplateStringsArray, ...values: unknown[]) => {
          const sql = parts.join("?").replace(/\s+/g, " ").trim();
          events.push(`sql:${sql}:${values.map(String).join(",")}`);
          return [];
        },
      ),
      recoveryCheckpoint: {
        findUnique: vi.fn(async () => null),
      },
      term: { findFirst: vi.fn(async () => null) },
      tutor: { findUnique: vi.fn(async () => null) },
      tutee: { findUnique: vi.fn(async () => null) },
      user: {
        findUnique: vi.fn(async () => ({
          id: "suspended-admin",
          name: "Suspended",
          username: "suspended",
          role: "ADMIN",
          suspendedAt: new Date("2026-10-01T00:00:00.000Z"),
          mergedIntoId: null,
          recoveryVoidedAt: null,
        })),
      },
    } as unknown as TransactionDb;

    // 1. applyRecoveryCheckpoint: suspended admin gets FORBIDDEN, never NOT_FOUND
    await expect(
      applyRecoveryCheckpoint(
        tx,
        {
          checkpointId: "missing-cp-1",
          expectedFingerprint: "a".repeat(64),
          clientKey: "11111111-1111-4111-8111-111111111111",
          reason: "Attempt restore on missing checkpoint",
        },
        { id: "suspended-admin" },
      ),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(events).toContain("lock:program:period");
    expect(events).toContain("lock:identity:username-namespace");
    expect(events).toContain(
      'sql:SELECT id FROM "User" WHERE id=? FOR SHARE:suspended-admin',
    );

    // 2. withParticipantLifecycleCheckpoint: suspended admin gets FORBIDDEN, never NOT_FOUND
    events.length = 0;
    await expect(
      withParticipantLifecycleCheckpoint(
        tx,
        {
          adapter: "PARTICIPANT_TUTOR",
          sourceId: "missing-tutor-1",
          status: "INACTIVE",
        },
        { id: "suspended-admin" },
        async () => "ok",
      ),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(events).toContain("lock:program:period");
    expect(events).toContain("lock:identity:username-namespace");
    expect(events).toContain(
      'sql:SELECT id FROM "User" WHERE id=? FOR SHARE:suspended-admin',
    );

    // 3. Live ADMIN gets NOT_FOUND on missing checkpoint and missing tutor
    (tx.user.findUnique as ReturnType<typeof vi.fn>).mockResolvedValue({
      id: "live-admin",
      name: "Live Admin",
      username: "admin1",
      role: "ADMIN",
      suspendedAt: null,
      mergedIntoId: null,
      recoveryVoidedAt: null,
    });
    await expect(
      applyRecoveryCheckpoint(
        tx,
        {
          checkpointId: "missing-cp-1",
          expectedFingerprint: "a".repeat(64),
          clientKey: "11111111-1111-4111-8111-111111111111",
          reason: "Restore missing checkpoint as live admin",
        },
        { id: "live-admin" },
      ),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    await expect(
      withParticipantLifecycleCheckpoint(
        tx,
        {
          adapter: "PARTICIPANT_TUTOR",
          sourceId: "missing-tutor-1",
          status: "INACTIVE",
        },
        { id: "live-admin" },
        async () => "ok",
      ),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });
});
