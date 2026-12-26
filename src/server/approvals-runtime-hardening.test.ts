import { TRPCError } from "@trpc/server";
import type { Session } from "next-auth";
import superjson from "superjson";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "../../generated/prisma";
import { UsernameSnapshotConflict } from "~/server/auth/username-snapshot";
import type { TransactionDb } from "~/server/transactions";

const mocks = vi.hoisted(() => ({
  txFn: vi.fn<
    (work: (client: TransactionDb) => Promise<unknown>) => Promise<unknown>
  >(),
  lockUsernameNamespace: vi.fn<(...args: unknown[]) => Promise<void>>(),
  recordAuditAttempt: vi.fn<(...args: unknown[]) => Promise<undefined>>(
    async () => undefined,
  ),
}));

vi.mock("./db", () => ({
  db: {
    $transaction: (
      work: (client: TransactionDb) => Promise<unknown>,
    ): Promise<unknown> => mocks.txFn(work),
  },
}));

vi.mock("./auth/username-namespace", () => ({
  lockUsernameNamespace: (...args: unknown[]): unknown =>
    mocks.lockUsernameNamespace(...args),
}));

vi.mock("~/server/audit/evidence", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    recordAuditAttempt: mocks.recordAuditAttempt,
  };
});

import "~/server/api/root";
import { proposalTargets, queueProposal } from "./approvals";
import { createTRPCRouter, protectedProcedure } from "./api/trpc";

function makeProposalTx(overrides?: {
  rooms?: Array<{ id: string; name: string }>;
  offeredGrades?: number[];
  primaryNameMode?: "LATIN_ONLY" | "ANY_SCRIPT";
}) {
  const rooms = overrides?.rooms ?? [{ id: "room-1", name: "Room 101" }];
  const tx = {
    $executeRaw: vi.fn(async () => 1),
    $queryRaw: vi.fn(async () => []),
    $queryRawUnsafe: vi.fn(async () => []),
    programSettings: {
      findUnique: vi.fn(async () => ({
        id: "program",
        nameFields: null,
        nameFieldsVersion: 0,
        offeredGrades: overrides?.offeredGrades ?? [9, 10, 11, 12],
        usePreferredNames: true,
        showAlternateNames: true,
      })),
    },
    room: {
      findUnique: vi.fn(
        async ({ where }: { where: { id?: string; name?: string } }) =>
          rooms.find(
            (r) =>
              (where.id !== undefined && r.id === where.id) ||
              (where.name !== undefined && r.name === where.name),
          ) ?? null,
      ),
      findMany: vi.fn(async () => rooms),
    },
    term: {
      findFirst: vi.fn(async () => ({
        id: "term-1",
        schoolYear: "26-27",
        quarter: "Q1",
      })),
      findMany: vi.fn(async () => [
        { id: "term-1", schoolYear: "26-27", quarter: "Q1", active: true },
      ]),
    },
    programFeature: {
      findMany: vi.fn(async () => []),
    },
    user: {
      findUnique: vi.fn(async () => ({
        id: "coord-1",
        name: "Coordinator",
        username: "coord",
        role: "COORDINATOR",
        suspendedAt: null,
        mergedIntoId: null,
        recoveryVoidedAt: null,
      })),
      findUniqueOrThrow: vi.fn(async () => ({
        id: "coord-1",
        name: "Coordinator",
        username: "coord",
        role: "COORDINATOR",
        suspendedAt: null,
        mergedIntoId: null,
        recoveryVoidedAt: null,
      })),
      findMany: vi.fn(async () => []),
    },
    approvalRequest: {
      findFirst: vi.fn(async () => null),
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({
        id: "req-created",
        ...data,
      })),
    },
    auditLog: {
      create: vi.fn(async () => ({ id: "audit-1" })),
    },
    notification: {
      createMany: vi.fn(async () => ({ count: 0 })),
    },
  };
  return tx as unknown as TransactionDb;
}

describe("proposalTargets DB-dependent preflight validations (Bug 6)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.lockUsernameNamespace.mockResolvedValue(undefined);
  });

  it("rejects non-Latin primary names, unoffered grades, and graduated+grade on admin.createTutor", async () => {
    const tx = makeProposalTx({
      offeredGrades: [10, 11, 12],
      primaryNameMode: "LATIN_ONLY",
    });

    await expect(
      proposalTargets(
        tx,
        "admin.createTutor",
        superjson.serialize({
          firstName: "张三",
          lastName: "李四",
          gradeLevel: 10,
          status: "ACTIVE",
        }),
      ),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    await expect(
      proposalTargets(
        tx,
        "admin.createTutor",
        superjson.serialize({
          firstName: "Alice",
          lastName: "Smith",
          gradeLevel: 9,
          status: "ACTIVE",
        }),
      ),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    await expect(
      proposalTargets(
        tx,
        "admin.createTutor",
        superjson.serialize({
          firstName: "Alice",
          lastName: "Smith",
          gradeLevel: 10,
          academicallyGraduated: true,
          status: "ACTIVE",
        }),
      ),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "Graduated cannot have a current grade.",
    });

    // Valid tutor passes preflight cleanly
    await expect(
      proposalTargets(
        tx,
        "admin.createTutor",
        superjson.serialize({
          firstName: "Alice",
          lastName: "Smith",
          gradeLevel: 10,
          status: "ACTIVE",
        }),
      ),
    ).resolves.toBeDefined();
  });

  it("rejects non-Latin primary names, unoffered grades, and graduated+grade on admin.createTutee", async () => {
    const tx = makeProposalTx({
      offeredGrades: [10, 11, 12],
      primaryNameMode: "LATIN_ONLY",
    });

    await expect(
      proposalTargets(
        tx,
        "admin.createTutee",
        superjson.serialize({
          englishName: "王小明",
          gradeLevel: "10",
          status: "ACTIVE",
        }),
      ),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    await expect(
      proposalTargets(
        tx,
        "admin.createTutee",
        superjson.serialize({
          firstName: "Bob",
          lastName: "Lee",
          englishName: "Bob Lee",
          gradeLevel: "9",
          status: "ACTIVE",
        }),
      ),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    await expect(
      proposalTargets(
        tx,
        "admin.createTutee",
        superjson.serialize({
          englishName: "Bob Lee",
          gradeLevel: "10",
          academicallyGraduated: true,
          status: "ACTIVE",
        }),
      ),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "Graduated cannot have a current grade.",
    });

    // Valid tutee passes preflight cleanly
    await expect(
      proposalTargets(
        tx,
        "admin.createTutee",
        superjson.serialize({
          firstName: "Bob",
          lastName: "Lee",
          englishName: "Bob Lee",
          gradeLevel: "10",
          status: "ACTIVE",
        }),
      ),
    ).resolves.toBeDefined();
  });

  it("rejects duplicate room names on admin.createRoom and missing/duplicate rooms on admin.updateRoom & admin.deleteRoom", async () => {
    const tx = makeProposalTx({
      rooms: [
        { id: "room-1", name: "Room 101" },
        { id: "room-2", name: "Room 102" },
      ],
    });

    await expect(
      proposalTargets(
        tx,
        "admin.createRoom",
        superjson.serialize({ name: "Room 101" }),
      ),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    await expect(
      proposalTargets(
        tx,
        "admin.createRoom",
        superjson.serialize({ name: "Room 999" }),
      ),
    ).resolves.toBeDefined();

    await expect(
      proposalTargets(
        tx,
        "admin.updateRoom",
        superjson.serialize({ id: "missing-room", name: "Room 200" }),
      ),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });

    await expect(
      proposalTargets(
        tx,
        "admin.updateRoom",
        superjson.serialize({
          id: "missing-room",
          name: "Room 200",
          expectedName: "Room 101",
        }),
      ),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    await expect(
      proposalTargets(
        tx,
        "admin.updateRoom",
        superjson.serialize({ id: "room-1", name: "Room 102" }),
      ),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    await expect(
      proposalTargets(
        tx,
        "admin.deleteRoom",
        superjson.serialize({ id: "missing-room" }),
      ),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });

    const inUseTx = {
      ...tx,
      pairing: { count: vi.fn(async () => 1) },
      session: { count: vi.fn(async () => 0) },
      patrolObservation: { count: vi.fn(async () => 0) },
      sessionPlanCohort: { count: vi.fn(async () => 0) },
      sessionPlanningOffer: { count: vi.fn(async () => 0) },
      sessionPlanningSuggestion: { count: vi.fn(async () => 0) },
    } as unknown as TransactionDb;

    await expect(
      proposalTargets(
        inUseTx,
        "admin.deleteRoom",
        superjson.serialize({ id: "room-1" }),
      ),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });
});

describe("queueProposal retryUsernameSnapshot & protectedProcedure CONFLICT audit normalization (Bug 4)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("retries UsernameSnapshotConflict inside queueProposal and succeeds on fresh transaction", async () => {
    const tx = makeProposalTx({ rooms: [] });
    let txAttempts = 0;
    mocks.txFn.mockImplementation(
      async (work: (client: TransactionDb) => Promise<unknown>) => {
        txAttempts += 1;
        return work(tx);
      },
    );
    mocks.lockUsernameNamespace
      .mockRejectedValueOnce(new UsernameSnapshotConflict(new Error("40001")))
      .mockResolvedValue(undefined);

    const session = {
      user: { id: "coord-1", name: "Coordinator", email: "c@example.test" },
      role: "COORDINATOR",
      expires: new Date(Date.now() + 60_000).toISOString(),
    } as Session;

    const req = await queueProposal(session, "admin.createRoom", {
      name: "Room 303",
    });

    expect(txAttempts).toBe(2);
    expect(req.id).toBe("req-created");
  });

  it("normalizes UsernameSnapshotConflict to CONFLICT before recordAuditAttempt in protectedProcedure", async () => {
    const testRouter = createTRPCRouter({
      boom: protectedProcedure.mutation(async () => {
        throw new UsernameSnapshotConflict(new Error("40001"));
      }),
    });
    const fakeDb = {
      user: {
        findUnique: vi.fn(async () => ({
          id: "admin-1",
          role: "HEAD",
          name: "Head Admin",
          username: "head",
          suspendedAt: null,
          mergedIntoId: null,
          recoveryVoidedAt: null,
          mustChangePassword: false,
          emailVerifiedAt: new Date("2026-01-01T00:00:00Z"),
          historyAccessRevision: 0,
          tutorId: null,
          studentId: null,
          tutorAccessRevoked: false,
          tuteeMember: false,
          crewStatus: null,
          canTranslate: false,
          schoolDeparture: null,
        })),
      },
    } as unknown as PrismaClient;

    const caller = testRouter.createCaller({
      db: fakeDb,
      headers: new Headers(),
      session: {
        user: { id: "admin-1", name: "Head Admin", email: "h@example.test" },
        role: "HEAD",
        historyAccessRevision: 0,
        expires: new Date(Date.now() + 60_000).toISOString(),
      } as Session,
    });

    await expect(caller.boom()).rejects.toMatchObject({ code: "CONFLICT" });
    expect(mocks.recordAuditAttempt).toHaveBeenCalledTimes(1);
    const recordedError: unknown = mocks.recordAuditAttempt.mock.calls[0]?.[3];
    expect(recordedError).toBeInstanceOf(TRPCError);
    expect((recordedError as TRPCError).code).toBe("CONFLICT");
  });
});
