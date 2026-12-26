import { describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "../../../generated/prisma";
import { UsernameSnapshotConflict } from "~/server/auth/username-snapshot";
import { inTransaction } from "~/server/transactions";
import {
  applyRecoveryCheckpoint,
  captureRecoveryCheckpoint,
  inspectRecoveryCheckpoint,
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
        id: "survey-1",
        email: "student@example.test",
        tuteeId: null,
        intakeTermId: "term-1",
        payload: {},
        currentPayload: null,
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
      findUnique: vi.fn(async () => ({
        id: "term-1",
        active: true,
      })),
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

  it("withAutomaticRecoveryCheckpoint with prelockedProfiles: true acquires zero account-profile:* or User locks for PARTICIPANT_TUTEE and PARTICIPANT_TUTOR (#1391)", async () => {
    const createParticipantCaptureTx = () => {
      const locks: string[] = [];
      const settings: Record<string, string> = {};
      const ownerByTutor = new Map([["tutor-ext", "user-ext-tutor"]]);
      const ownerByTutee = new Map([
        ["tutee-main", "user-main-tutee"],
        ["tutee-co", "user-ext-cotutee"],
      ]);
      const pairing = {
        id: "pairing-1",
        tutorId: "tutor-ext",
        termId: "term-1",
        subject: "Physics",
        dayOfWeek: 3,
        startMin: 600,
        endMin: 645,
        roomId: null,
        roomMode: "NONE",
        timeSlotId: null,
        groupId: null,
        scheduleConfirmed: true,
        tutor: { status: "ACTIVE" },
        tutees: [{ tuteeId: "tutee-co" }, { tuteeId: "tutee-main" }],
      };
      const tx = {
        $executeRaw: vi.fn(
          async (parts: TemplateStringsArray, ...values: unknown[]) => {
            const sql = parts.join("?");
            if (
              sql.includes("pg_advisory_xact_lock") &&
              typeof values[0] === "string"
            ) {
              locks.push(`lock:${values[0]}`);
            }
            return 1;
          },
        ),
        $queryRaw: vi.fn(
          async (parts: TemplateStringsArray, ...values: unknown[]) => {
            const sql = parts.join("?").replace(/\s+/g, " ").trim();
            if (sql.includes("AS action,current_setting")) {
              return [
                {
                  action: settings.action ?? null,
                  kind: settings.kind ?? null,
                  compensating: null,
                },
              ];
            }
            if (sql.includes("txid_current()")) {
              return [{ transactionId: "tx-1391" }];
            }
            if (sql.includes("set_config('shbs.recovery_action'")) {
              settings.action = typeof values[0] === "string" ? values[0] : "";
              settings.kind = typeof values[1] === "string" ? values[1] : "";
              return [];
            }
            const tableMatch = /FROM\s+"([^"]+)"/.exec(sql);
            const mode = sql.includes("FOR UPDATE")
              ? "UPDATE"
              : sql.includes("FOR SHARE")
                ? "SHARE"
                : null;
            if (tableMatch && mode && typeof values[0] === "string") {
              locks.push(`row:${tableMatch[1]}:${mode}:${values[0]}`);
              return [{ id: values[0] }];
            }
            return [];
          },
        ),
        term: {
          findFirst: vi.fn(async () => ({ id: "term-1", active: true })),
        },
        pairing: {
          findMany: vi.fn(async () => [pairing]),
          findUniqueOrThrow: vi.fn(async () => ({
            ...pairing,
            term: { id: "term-1", active: true, schoolYear: "26-27", quarter: "Q1" },
          })),
        },
        tutor: {
          findUnique: vi.fn(async ({ where }: { where: { id: string } }) =>
            where.id === "tutor-ext" ? { id: "tutor-ext" } : null,
          ),
          findUniqueOrThrow: vi.fn(async ({ where }: { where: { id: string } }) => ({
            id: where.id,
            status: "ACTIVE",
            updatedAt: new Date("2026-10-01T00:00:00Z"),
            preferredAssignedBlocks: 1,
            workloadPreferenceVersion: 0,
            personId: null,
            historyIdentityRevision: 0,
          })),
        },
        tutee: {
          findUnique: vi.fn(async ({ where }: { where: { id: string } }) =>
            ownerByTutee.has(where.id) ? { id: where.id } : null,
          ),
          findUniqueOrThrow: vi.fn(async ({ where }: { where: { id: string } }) => ({
            id: where.id,
            status: "ACTIVE",
            updatedAt: new Date("2026-10-01T00:00:00Z"),
            personId: null,
            historyIdentityRevision: 0,
            intakeTermId: "term-1",
          })),
          findMany: vi.fn(async () => [
            { id: "tutee-co", status: "ACTIVE" },
            { id: "tutee-main", status: "ACTIVE" },
          ]),
        },
        user: {
          findUnique: vi.fn(
            async ({
              where,
            }: {
              where: { id?: string; tutorId?: string; studentId?: string };
            }) => {
              if (where.id === "admin-1") {
                return {
                  id: "admin-1",
                  name: "Admin",
                  username: "admin",
                  role: "ADMIN",
                  suspendedAt: null,
                  mergedIntoId: null,
                  recoveryVoidedAt: null,
                };
              }
              if (where.tutorId) {
                const id = ownerByTutor.get(where.tutorId);
                return id ? { id } : null;
              }
              if (where.studentId) {
                const id = ownerByTutee.get(where.studentId);
                return id ? { id } : null;
              }
              return null;
            },
          ),
          findMany: vi.fn(
            async ({
              where,
            }: {
              where?: {
                tutorId?: string;
                studentId?: string;
                id?: { in?: string[] };
              };
            } = {}) => {
              if (where?.tutorId) {
                const id = ownerByTutor.get(where.tutorId);
                return id ? [{ id }] : [];
              }
              if (where?.studentId) {
                const id = ownerByTutee.get(where.studentId);
                return id ? [{ id }] : [];
              }
              if (where?.id?.in) {
                return where.id.in.map((id) => ({
                  id,
                  role: "STUDENT",
                  tutorId: null,
                  studentId: null,
                  tuteeMember: true,
                  mergedIntoId: null,
                  suspendedAt: null,
                  tutorAccessRevoked: false,
                  recoveryVoidedAt: null,
                  sessionVersion: 1,
                  academicProfile: null,
                  schoolDeparture: null,
                }));
              }
              return [];
            },
          ),
        },
        tutorProfileOwnership: { findUnique: vi.fn(async () => null) },
        studentProfileOwnership: { findUnique: vi.fn(async () => null) },
        historyRowOwnership: { findUnique: vi.fn(async () => null) },
        personCombineReceipt: { findMany: vi.fn(async () => []) },
        studentSurvey: { findUnique: vi.fn(async () => null) },
        studentRequestExecutionAssignment: { findMany: vi.fn(async () => []) },
        pairingExecutionSuccessor: { findMany: vi.fn(async () => []) },
        participantConsolidation: {
          findUnique: vi.fn(async () => null),
          findMany: vi.fn(async () => []),
        },
        legacySignupDecline: { findUnique: vi.fn(async () => null) },
        tuteeRequestInvalidity: { findUnique: vi.fn(async () => null) },
        studentRequestReview: { findFirst: vi.fn(async () => null) },
        recoveryAction: {
          create: vi.fn(async () => ({ id: "action-1391" })),
          update: vi.fn(async () => ({ id: "action-1391" })),
        },
        recoveryCheckpoint: {
          create: vi.fn(async () => ({ id: "cp-1391" })),
          findUnique: vi.fn(async () => null),
        },
        recoveryTrackedEntity: {
          createMany: vi.fn(async () => ({ count: 1 })),
        },
        recoveryEvent: { create: vi.fn(async () => ({})) },
      } as unknown as TransactionDb;
      return { tx, locks };
    };

    for (const target of [
      { adapter: "PARTICIPANT_TUTEE" as const, sourceId: "tutee-main" },
      { adapter: "PARTICIPANT_TUTOR" as const, sourceId: "tutor-ext" },
    ]) {
      // Prelocked caller: zero account-profile:* / username-namespace / User row locks after domain locks.
      const prelocked = createParticipantCaptureTx();
      const result = await withAutomaticRecoveryCheckpoint(
        prelocked.tx,
        target,
        { id: "admin-1" },
        async () => "ok",
        { prelockedProfiles: true },
      );
      expect(result).toBe("ok");
      expect(
        prelocked.locks.filter(
          (entry) =>
            entry === "lock:program:period" ||
            entry === "lock:identity:username-namespace" ||
            entry.startsWith("lock:account-profile:") ||
            entry.startsWith("row:User:"),
        ),
      ).toEqual([]);
      expect(prelocked.locks).toContain("lock:course-catalogue");
      expect(prelocked.locks).toContain("lock:session-planning");

      // Non-prelocked caller: acquires all profile and User locks strictly BEFORE domain locks.
      const standalone = createParticipantCaptureTx();
      await withAutomaticRecoveryCheckpoint(
        standalone.tx,
        target,
        { id: "admin-1" },
        async () => "ok",
      );
      const catalogueIdx = standalone.locks.indexOf("lock:course-catalogue");
      expect(catalogueIdx).toBeGreaterThan(0);
      const beforeCatalogue = standalone.locks.slice(0, catalogueIdx);
      const afterCatalogue = standalone.locks.slice(catalogueIdx);
      expect(beforeCatalogue).toContain("lock:account-profile:user-ext-cotutee");
      expect(beforeCatalogue).toContain("lock:account-profile:user-ext-tutor");
      expect(beforeCatalogue).toContain("lock:account-profile:user-main-tutee");
      expect(beforeCatalogue).toContain("row:User:SHARE:admin-1");
      expect(beforeCatalogue).toContain("row:User:UPDATE:user-ext-cotutee");
      expect(beforeCatalogue).toContain("row:User:UPDATE:user-ext-tutor");
      expect(beforeCatalogue).toContain("row:User:UPDATE:user-main-tutee");
      expect(
        afterCatalogue.filter(
          (entry) =>
            entry.startsWith("lock:account-profile:") ||
            entry.startsWith("row:User:"),
        ),
      ).toEqual([]);
    }
  });

  it("inspectRecoveryCheckpoint throws TRPCError NOT_FOUND on missing checkpoint ID (Bug 5)", async () => {
    const tx = {
      $executeRawUnsafe: vi.fn(async () => 0),
      recoveryCheckpoint: {
        findUnique: vi.fn(async () => null),
      },
    } as unknown as TransactionDb;
    const rootDb = {
      $transaction: vi.fn(
        async (work: (client: TransactionDb) => Promise<unknown>) => work(tx),
      ),
    } as unknown as PrismaClient;

    await expect(
      inspectRecoveryCheckpoint(rootDb, { checkpointId: "missing-cp" }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("inspectRecoveryCheckpoint exempts ApprovalRequest from journal coverage SQL (Bug 2A)", async () => {
    let coverageExemptParam: unknown = null;
    const tx = {
      $executeRawUnsafe: vi.fn(async () => 0),
      $queryRaw: vi.fn(async (parts: TemplateStringsArray, ...values: unknown[]) => {
        const sql = parts.join("?");
        if (sql.includes("FROM pg_tables")) {
          coverageExemptParam = values[0] ?? null;
          return [];
        }
        if (sql.includes("session_replication_role")) {
          return [{ mode: "origin" }];
        }
        if (sql.includes("pg_trigger")) {
          return [{ complete: true }];
        }
        return [];
      }),
      recoveryCheckpoint: {
        findUnique: vi.fn(async () => ({
          id: "cp-1",
          actionId: "act-1",
          schemaVersion: 0,
          adapter: "CARD",
          adapterVersion: 1,
          sourceEntity: "DisciplinaryCard",
          sourceId: "card-1",
          capturedById: "admin-1",
          captureTransactionId: "tx-1",
          scope: [],
          createdAt: new Date("2026-10-01T00:00:00Z"),
          action: {
            id: "act-1",
            kind: "DOMAIN_CHECKPOINT",
            before: { unsupportedSnapshot: true },
          },
        })),
      },
      recoveryEvent: { findMany: vi.fn(async () => []) },
      recoveryChange: { findMany: vi.fn(async () => []) },
      recoveryTrackedEntity: { findMany: vi.fn(async () => []) },
      recoveryReceipt: { findUnique: vi.fn(async () => null) },
      recoveryDeliveryCoverage: { findMany: vi.fn(async () => []) },
    } as unknown as TransactionDb;
    const rootDb = {
      $transaction: vi.fn(
        async (work: (client: TransactionDb) => Promise<unknown>) => work(tx),
      ),
    } as unknown as PrismaClient;

    await inspectRecoveryCheckpoint(rootDb, { checkpointId: "cp-1" });
    expect(coverageExemptParam).toContain("ApprovalRequest");
  });

  it("applyRecoveryCheckpoint retries UsernameSnapshotConflict before surfacing NOT_FOUND/success (Bug 4)", async () => {
    let attempts = 0;
    const tx = {
      $executeRaw: vi.fn(async (parts: TemplateStringsArray) => {
        const sql = parts.join("?");
        if (sql.includes('"UsernameNamespaceGuard"')) {
          attempts += 1;
          if (attempts === 1) {
            throw new UsernameSnapshotConflict(new Error("40001"));
          }
        }
        return 1;
      }),
      $queryRaw: vi.fn(async () => []),
      recoveryCheckpoint: {
        findUnique: vi.fn(async () => null),
      },
      user: {
        findUnique: vi.fn(async () => ({
          id: "admin-1",
          name: "Admin",
          username: "admin",
          role: "HEAD",
          suspendedAt: null,
          mergedIntoId: null,
          recoveryVoidedAt: null,
        })),
      },
    } as unknown as TransactionDb;
    const txSpy = vi.fn(
      async (work: (client: TransactionDb) => Promise<unknown>) => work(tx),
    );
    const rootDb = {
      $transaction: txSpy,
    } as unknown as PrismaClient;

    await expect(
      applyRecoveryCheckpoint(
        rootDb,
        {
          checkpointId: "missing-cp",
          expectedFingerprint: "a".repeat(64),
          clientKey: "11111111-1111-4111-8111-111111111111",
          reason: "Retry username snapshot conflict",
        },
        { id: "admin-1" },
      ),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(txSpy).toHaveBeenCalledTimes(2);
  });
});
