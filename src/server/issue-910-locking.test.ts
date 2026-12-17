import { beforeEach, describe, expect, it, vi } from "vitest";
import { Prisma } from "../../generated/prisma";
import { approvalScope, databaseScope } from "./db-scope";
import type { TransactionDb } from "./transactions";

const mocks = vi.hoisted(() => ({
  emailSend: vi.fn(),
}));

vi.mock("~/server/email/sender", () => ({
  emailSender: { send: mocks.emailSend },
  isEmailDeliveryAvailable: () => true,
  isEmailConfigured: () => true,
}));

import { expireStudentRequests } from "./student-request-state";
import { studentWorkflowCheckpointAdapter } from "./recovery/adapters/student-workflow";
import { stageCrewVerification } from "./crew/signup";
import {
  continuationReceipt,
  continuationStatus,
  joinContinuation,
} from "./student-continuation";

function makeLockRecorder(lockKeys: string[]) {
  return vi.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const sql = strings.join("?");
    if (sql.includes("pg_advisory_xact_lock") && typeof values[0] === "string") {
      lockKeys.push(values[0]);
    }
    return 0;
  });
}

describe("Issue #910 concurrency, locking, and continuation guards", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("expireStudentRequests skips nested DB checkout inside active databaseScope or approvalScope", async () => {
    const fakeDb = {
      $transaction: vi.fn(),
      studentSurvey: { findMany: vi.fn() },
    };

    const inDbScope = await databaseScope.run(
      fakeDb as unknown as TransactionDb,
      () => expireStudentRequests(fakeDb as never),
    );
    expect(inDbScope).toBe(0);
    expect(fakeDb.$transaction).not.toHaveBeenCalled();
    expect(fakeDb.studentSurvey.findMany).not.toHaveBeenCalled();

    const inApprovalScope = await approvalScope.run(
      {
        actorId: "actor-1",
        actorRole: "HEAD",
        replay: false,
      } as never,
      () => expireStudentRequests(fakeDb as never),
    );
    expect(inApprovalScope).toBe(0);
    expect(fakeDb.$transaction).not.toHaveBeenCalled();
  });

  it("studentWorkflowCheckpointAdapter.lock acquires lockSessionPlanning before student-survey:<email> and signup-fields when tuteeId is null", async () => {
    const lockKeys: string[] = [];
    const tx = {
      $executeRaw: makeLockRecorder(lockKeys),
      $queryRaw: vi.fn().mockResolvedValue([{ id: "req-1" }]),
      studentSurvey: {
        findUnique: vi.fn().mockResolvedValue({
          id: "req-1",
          email: "student@example.test",
          tuteeId: null,
        }),
        findUniqueOrThrow: vi.fn().mockResolvedValue({
          id: "req-1",
          email: "student@example.test",
          tuteeId: null,
        }),
      },
    } as unknown as TransactionDb;

    await studentWorkflowCheckpointAdapter.lock(tx, "req-1", null);

    const sessionPlanningIdx = lockKeys.indexOf("session-planning");
    const surveyIdx = lockKeys.indexOf("student-survey:student@example.test");
    const fieldsIdx = lockKeys.indexOf("signup-fields");
    expect(sessionPlanningIdx).toBeGreaterThan(-1);
    expect(surveyIdx).toBeGreaterThan(sessionPlanningIdx);
    expect(fieldsIdx).toBeGreaterThan(surveyIdx);
  });

  it("studentWorkflowCheckpointAdapter.lock acquires lockSessionPlanning via lockParticipantDomain before student-survey:<email> when tuteeId is set", async () => {
    const lockKeys: string[] = [];
    const tx = {
      $executeRaw: makeLockRecorder(lockKeys),
      $queryRaw: vi.fn().mockResolvedValue([{ id: "req-1" }]),
      studentSurvey: {
        findUnique: vi.fn().mockResolvedValue({
          id: "req-2",
          email: "linked@example.test",
          tuteeId: "tutee-7",
        }),
        findUniqueOrThrow: vi.fn().mockResolvedValue({
          id: "req-2",
          email: "linked@example.test",
          tuteeId: "tutee-7",
        }),
      },
      term: {
        findFirst: vi.fn().mockResolvedValue(null),
      },
      tutee: {
        findUnique: vi.fn().mockResolvedValue({
          id: "tutee-7",
          personId: "person-7",
          historyIdentityRevision: 0,
        }),
        findUniqueOrThrow: vi.fn().mockResolvedValue({
          id: "tutee-7",
          personId: "person-7",
          historyIdentityRevision: 0,
        }),
      },
      user: {
        findUnique: vi.fn().mockResolvedValue(null),
        findMany: vi.fn().mockResolvedValue([]),
      },
      historyRowOwnership: {
        findUnique: vi.fn().mockResolvedValue(null),
      },
      personCombineReceipt: {
        findMany: vi.fn().mockResolvedValue([]),
      },
      studentOwnership: {
        findMany: vi.fn().mockResolvedValue([]),
      },
      studentProfileOwnership: {
        findUnique: vi.fn().mockResolvedValue(null),
      },
      person: {
        findUnique: vi.fn().mockResolvedValue(null),
      },
      tutorSessionCohort: {
        findMany: vi.fn().mockResolvedValue([]),
      },
      pairing: {
        findMany: vi.fn().mockResolvedValue([]),
      },
      tutorSessionTutee: {
        findMany: vi.fn().mockResolvedValue([]),
      },
    } as unknown as TransactionDb;

    await studentWorkflowCheckpointAdapter.lock(tx, "req-2", null);

    const sessionPlanningIdx = lockKeys.indexOf("session-planning");
    const surveyIdx = lockKeys.indexOf("student-survey:linked@example.test");
    const tuteeIdx = lockKeys.indexOf("tutee:tutee-7");
    const fieldsIdx = lockKeys.indexOf("signup-fields");
    expect(sessionPlanningIdx).toBeGreaterThan(-1);
    expect(surveyIdx).toBeGreaterThan(sessionPlanningIdx);
    expect(tuteeIdx).toBeGreaterThan(surveyIdx);
    expect(fieldsIdx).toBeGreaterThan(tuteeIdx);
  });

  it("stageCrewVerification commits DB staging (releasing lockUsernameNamespace) before awaiting emailSender.send", async () => {
    const events: string[] = [];
    const lockKeys: string[] = [];
    mocks.emailSend.mockImplementation(async () => {
      events.push("smtp:send");
    });

    const tx = {
      $executeRaw: makeLockRecorder(lockKeys),
      programFeature: {
        findMany: vi
          .fn()
          .mockResolvedValue([{ key: "CREW", enabled: true }]),
      },
      crewSignupVerification: {
        findUnique: vi.fn().mockResolvedValue(null),
        upsert: vi.fn(async () => {
          events.push("db:upsert");
        }),
      },
      user: {
        findFirst: vi.fn().mockResolvedValue(null),
      },
      crewApplication: {
        findFirst: vi.fn().mockResolvedValue({ id: "app-1", emailLocale: "en" }),
      },
      registrationCode: {
        findMany: vi.fn().mockResolvedValue([]),
      },
    };
    const db = {
      $transaction: vi.fn(
        async (fn: (client: typeof tx) => Promise<unknown>) => {
          events.push("tx:begin");
          const result = await fn(tx);
          events.push("tx:commit");
          return result;
        },
      ),
    };

    const result = await stageCrewVerification(
      db as never,
      "crew@example.test",
      undefined,
      false,
      "en",
    );

    expect(result).toEqual({ ok: true });
    expect(lockKeys).toContain("identity:username-namespace");
    expect(events).toEqual(["tx:begin", "db:upsert", "tx:commit", "smtp:send"]);
  });

  it("stageCrewVerification compensates on SMTP failure without clobbering a concurrent newer challenge", async () => {
    let stored: {
      email: string;
      emailLocale: string;
      applicationId: string | null;
      draft: unknown;
      codeHash: string;
      codeExpiresAt: Date;
      verifiedAt: Date | null;
      attempts: number;
    } | null = {
      email: "crew@example.test",
      emailLocale: "zh",
      applicationId: "app-1",
      draft: null,
      codeHash: "prior-hash",
      codeExpiresAt: new Date("2026-10-01T00:00:00Z"),
      verifiedAt: new Date("2026-09-30T00:00:00Z"),
      attempts: 1,
    };

    const lockKeys: string[] = [];
    const tx = {
      $executeRaw: makeLockRecorder(lockKeys),
      $queryRaw: vi.fn().mockResolvedValue([{ id: "v1" }]),
      programFeature: {
        findMany: vi
          .fn()
          .mockResolvedValue([{ key: "CREW", enabled: true }]),
      },
      crewSignupVerification: {
        findUnique: vi.fn(async () => stored),
        upsert: vi.fn(
          async ({ update }: { update: NonNullable<typeof stored> }) => {
            stored = {
              ...update,
              draft: update.draft === Prisma.DbNull ? null : update.draft,
              email: "crew@example.test",
            };
          },
        ),
        update: vi.fn(
          async ({ data }: { data: NonNullable<typeof stored> }) => {
            stored = {
              ...data,
              draft: data.draft === Prisma.DbNull ? null : data.draft,
              email: "crew@example.test",
            };
          },
        ),
        delete: vi.fn(async () => {
          stored = null;
        }),
      },
      user: { findFirst: vi.fn().mockResolvedValue(null) },
      crewApplication: {
        findUnique: vi.fn().mockResolvedValue({ id: "app-1", emailLocale: "zh" }),
        findFirst: vi.fn().mockResolvedValue({ id: "app-1", emailLocale: "zh" }),
      },
      registrationCode: { findMany: vi.fn().mockResolvedValue([]) },
    };
    const db = {
      $transaction: vi.fn(async (fn: (client: typeof tx) => Promise<unknown>) =>
        fn(tx),
      ),
      studentSurvey: {
        findMany: vi.fn().mockResolvedValue([]),
      },
    };

    // Case 1: SMTP fails while our staged codeHash is still current -> restores prior row.
    mocks.emailSend.mockRejectedValueOnce(new Error("SMTP timeout"));
    await expect(
      stageCrewVerification(db as never, "crew@example.test", undefined, true, "en"),
    ).rejects.toThrow("SMTP timeout");
    expect(tx.crewSignupVerification.update).toHaveBeenCalledTimes(1);
    expect(stored?.codeHash).toBe("prior-hash");
    expect(stored?.verifiedAt).toEqual(new Date("2026-09-30T00:00:00Z"));

    // Case 2: Another concurrent resend replaces codeHash before SMTP fails -> skip rollback.
    mocks.emailSend.mockImplementationOnce(async () => {
      stored = { ...stored!, codeHash: "newer-concurrent-hash" };
      throw new Error("SMTP lost");
    });
    await expect(
      stageCrewVerification(db as never, "crew@example.test", undefined, true, "en"),
    ).rejects.toThrow("SMTP lost");
    expect(tx.crewSignupVerification.update).toHaveBeenCalledTimes(1);
    expect(stored?.codeHash).toBe("newer-concurrent-hash");
  });

  it("student-continuation rejects VIEWER in lock-free read-only reads and locks User row on cached write replay without escalating role", async () => {
    const queryRawCalls: string[] = [];
    const executeRawSql: string[] = [];
    const lockKeys: string[] = [];
    const isolations: Array<string | undefined> = [];
    const viewerUser = {
      id: "viewer-1",
      role: "VIEWER",
      suspendedAt: null,
      mergedIntoId: null,
      recoveryVoidedAt: null,
      email: "viewer@example.test",
      academicProfile: null,
    };
    const lockRecorder = makeLockRecorder(lockKeys);
    const tx = {
      $executeRaw: vi.fn(
        async (strings: TemplateStringsArray, ...values: unknown[]) => {
          executeRawSql.push(strings.join("?"));
          return lockRecorder(strings, ...values);
        },
      ),
      $queryRaw: vi.fn(async (strings: TemplateStringsArray) => {
        queryRawCalls.push(strings.join("?"));
        return [{ id: "viewer-1" }];
      }),
      user: {
        findUnique: vi.fn().mockResolvedValue(viewerUser),
        update: vi.fn(),
      },
      studentContinuationReceipt: {
        findUnique: vi.fn().mockResolvedValue(null),
      },
    };
    const db = {
      $transaction: vi.fn(
        async (
          fn: (client: typeof tx) => Promise<unknown>,
          options?: { isolationLevel?: string },
        ) => {
          isolations.push(options?.isolationLevel);
          return fn(tx);
        },
      ),
      studentSurvey: {
        findMany: vi.fn().mockResolvedValue([]),
      },
    };

    // Read-only continuationStatus runs in RepeatableRead READ ONLY with zero locks.
    await expect(continuationStatus(db as never, "viewer-1")).rejects.toMatchObject({
      code: "FORBIDDEN",
    });
    expect(isolations).toEqual(["RepeatableRead"]);
    expect(executeRawSql).toContain("SET TRANSACTION READ ONLY");
    expect(lockKeys).toEqual([]);
    expect(queryRawCalls.some((sql) => sql.includes("FOR SHARE"))).toBe(false);

    // Read-only continuationReceipt rejects VIEWER in READ ONLY BEFORE any advisory lock.
    queryRawCalls.length = 0;
    executeRawSql.length = 0;
    lockKeys.length = 0;
    isolations.length = 0;
    await expect(
      continuationReceipt(db as never, "viewer-1", "client-key-1"),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(isolations).toEqual([undefined]);
    expect(executeRawSql).toContain("SET TRANSACTION READ ONLY");
    expect(lockKeys).toEqual([]);
    expect(queryRawCalls.some((sql) => sql.includes("FOR SHARE"))).toBe(false);

    // Fresh joinContinuation rejects VIEWER immediately without locking User FOR UPDATE
    // ahead of lockStudentRequestReview (preserving deadlock-free ordering with legacy writers).
    queryRawCalls.length = 0;
    await expect(
      joinContinuation(db as never, "viewer-1", {
        clientKey: "client-key-1",
        revision: "rev-1",
        sourcePairingIds: ["pairing-1"],
        policyRevision: "rev-1",
        agreed: true,
        signatureName: "Viewer Name",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(tx.user.update).not.toHaveBeenCalled();

    // Cached receipt replay takes User FOR SHARE before rejecting VIEWER.
    queryRawCalls.length = 0;
    tx.studentContinuationReceipt.findUnique.mockResolvedValueOnce({
      inputHash: "any",
      result: { requestId: "req-1", version: 1, results: [] },
    });
    await expect(
      joinContinuation(db as never, "viewer-1", {
        clientKey: "client-key-1",
        revision: "rev-1",
        sourcePairingIds: ["pairing-1"],
        policyRevision: "rev-1",
        agreed: true,
        signatureName: "Viewer Name",
      }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(queryRawCalls.some((sql) => sql.includes("FOR SHARE"))).toBe(true);
    expect(tx.user.update).not.toHaveBeenCalled();
  });
});
