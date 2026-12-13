import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Prisma } from "../../generated/prisma";
import { inTransaction, type DomainDb, type TransactionDb } from "./transactions";
import type * as PersonIdentity from "./person-identity";

const mocks = vi.hoisted(() => ({
  personGraph: vi.fn(),
}));

vi.mock("./person-identity", async (importOriginal) => ({
  ...(await importOriginal<typeof PersonIdentity>()),
  personGraph: mocks.personGraph,
}));

import {
  exactHistoryInvitationReceipt,
  exactHistoryInvitationStatus,
  inspectExactHistoryClaim,
  previewExactHistoryInvitation,
} from "./exact-history-invitations";
import { historyInvitationStatus } from "./history-account-setup";

const digest = (value: string) =>
  createHash("sha256").update(value).digest("hex");

function makeExactHistoryDb() {
  const seenTxOptions: Array<{
    timeout?: number;
    isolationLevel?: Prisma.TransactionIsolationLevel;
  }> = [];
  const updatedAt = new Date("2026-06-01T00:00:00.000Z");
  const expiresAt = new Date(Date.now() + 86_400_000);
  const sources = [{ kind: "TUTEE" as const, id: "tutee-1" }];
  const recipientEvidence = [
    "learner@example.test",
    updatedAt,
    updatedAt,
    "user-1",
    2,
    "learner@example.test",
    updatedAt,
    null,
    false,
    null,
    null,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
  ];
  const scopeFingerprint = digest(
    JSON.stringify({
      sources,
      term: "term-active",
      persons: [],
      users: [],
      tutors: [],
      tutees: [
        ["tutee-1", null, 0, updatedAt, "INACTIVE", "term-old", undefined],
      ],
      ownership: [],
      assignments: [],
      tutorRequests: [],
      tuteeRequests: [],
      interviews: [],
      registrations: [],
      studentRequests: [],
      qualificationRequests: [],
      intakes: [],
    }),
  );

  const tx = {
    $executeRaw: vi.fn(async () => 1),
    $queryRaw: vi.fn(async () => []),
    user: {
      findUniqueOrThrow: vi.fn(async () => ({
        id: "admin-1",
        role: "ADMIN",
        sessionVersion: 3,
        mergedIntoId: null,
        suspendedAt: null,
        recoveryVoidedAt: null,
      })),
    },
    term: {
      findFirst: vi.fn(async () => ({ id: "term-active" })),
    },
    pairing: { findMany: vi.fn(async () => []) },
    tutorStatusRequest: { findMany: vi.fn(async () => []) },
    tuteeRemovalRequest: { findMany: vi.fn(async () => []) },
    interviewAssignment: { findMany: vi.fn(async () => []) },
    registrationCode: { findMany: vi.fn(async () => []) },
    studentRequestReview: { findMany: vi.fn(async () => []) },
    tutorApplication: { findMany: vi.fn(async () => []) },
    studentSurvey: { findMany: vi.fn(async () => []) },
    accountEmail: {
      findUnique: vi.fn(async () => ({
        email: "learner@example.test",
        createdAt: updatedAt,
        verifiedAt: updatedAt,
        user: {
          id: "user-1",
          sessionVersion: 2,
          email: "learner@example.test",
          emailVerifiedAt: updatedAt,
          passwordHash: "hashed",
          mustChangePassword: false,
          suspendedAt: null,
          mergedIntoId: null,
          recoveryVoidedAt: null,
          person: null,
        },
      })),
    },
    historicalRecordClaimReceipt: {
      findUnique: vi.fn<
        () => Promise<{
          tokenHash: string;
          sources: Array<{ kind: "TUTOR" | "TUTEE"; id: string }>;
          userId: string;
          email: string;
          sessionVersion: number;
          expiresAt: Date;
        } | null>
      >(async () => null),
    },
    historicalRecordInvitation: {
      findUnique: vi.fn(async () => ({
        tokenHash: "a".repeat(64),
        scopeKey: "scope-1",
        sources,
        scopeFingerprint,
        email: "learner@example.test",
        recipientId: "user-1",
        recipientSessionVersion: 2,
        recipientFingerprint: digest(JSON.stringify(recipientEvidence)),
        setupUserId: null,
        issuedById: "admin-1",
        issuedBySessionVersion: 3,
        expiresAt,
        claimedAt: null,
      })),
    },
    historicalRecordInvitationAttempt: {
      findUnique: vi.fn(async () => ({
        id: "11111111-1111-4111-8111-111111111111",
        issuedById: "admin-1",
        scopeKey: "scope-1",
        tokenHash: "a".repeat(64),
        status: "PUBLISHED" as const,
        email: "learner@example.test",
        expiresAt,
      })),
    },
    tutor: {
      findUnique: vi.fn(async () => null),
    },
    tutee: {
      findUnique: vi.fn(async () => ({ englishName: "Past Learner" })),
    },
    tutorProfileOwnership: {
      findUnique: vi.fn(async () => null),
    },
    studentProfileOwnership: {
      findUnique: vi.fn(async () => ({ tuteeId: "tutee-1", userId: "user-1" })),
    },
    session: {
      count: vi.fn(async () => 0),
    },
    sessionTutee: {
      count: vi.fn(async () => 4),
    },
  };

  mocks.personGraph.mockResolvedValue({
    persons: [],
    users: [],
    tutors: [],
    tutees: [
      {
        id: "tutee-1",
        englishName: "Past Learner",
        personId: null,
        historyIdentityRevision: 0,
        updatedAt,
        status: "INACTIVE",
        intakeTermId: "term-old",
        user: null,
      },
    ],
    ownership: [],
  });

  const db = {
    $transaction: vi.fn(
      async <T>(
        work: (inner: TransactionDb) => Promise<T>,
        options?: {
          timeout?: number;
          isolationLevel?: Prisma.TransactionIsolationLevel;
        },
      ) => {
        seenTxOptions.push(options ?? {});
        return work(tx as unknown as TransactionDb);
      },
    ),
  } as unknown as DomainDb;

  return { db, tx, seenTxOptions, expiresAt };
}

describe("exact-history-invitations RepeatableRead isolation and read-only claim inspection", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("inspectExactHistoryClaim({ readOnly: true }) skips all locks and UsernameNamespaceGuard writes inside RepeatableRead", async () => {
    const { db, tx, seenTxOptions } = makeExactHistoryDb();

    const result = await inTransaction(
      db,
      (outerTx) =>
        inspectExactHistoryClaim(outerTx, "user-1", "a".repeat(64), {
          readOnly: true,
        }),
      { isolationLevel: "RepeatableRead" },
    );

    expect(result).toMatchObject({
      name: "Past Learner",
      sessions: 4,
      claimed: false,
      sources: [{ kind: "TUTEE", id: "tutee-1", name: "Past Learner" }],
    });
    expect(seenTxOptions).toEqual([
      expect.objectContaining({ isolationLevel: "RepeatableRead" }),
    ]);
    expect(tx.$executeRaw).not.toHaveBeenCalled();
    expect(tx.$queryRaw).not.toHaveBeenCalled();
  });

  it("inspectExactHistoryClaim({ readOnly: true }) skips all locks when reading a claimed receipt", async () => {
    const { db, tx, seenTxOptions, expiresAt } = makeExactHistoryDb();
    tx.historicalRecordClaimReceipt.findUnique.mockResolvedValueOnce({
      tokenHash: "b".repeat(64),
      sources: [{ kind: "TUTEE", id: "tutee-1" }],
      userId: "user-1",
      email: "learner@example.test",
      sessionVersion: 2,
      expiresAt,
    });

    const result = await inspectExactHistoryClaim(
      db,
      "user-1",
      "b".repeat(64),
      { readOnly: true },
    );

    expect(result).toMatchObject({
      name: "Past Learner",
      sessions: 4,
      claimed: true,
    });
    expect(seenTxOptions).toEqual([
      expect.objectContaining({ isolationLevel: "RepeatableRead" }),
    ]);
    expect(tx.$executeRaw).not.toHaveBeenCalled();
    expect(tx.$queryRaw).not.toHaveBeenCalled();
  });

  it("wraps previewExactHistoryInvitation in RepeatableRead", async () => {
    const { db, seenTxOptions } = makeExactHistoryDb();

    const preview = await previewExactHistoryInvitation(db, "admin-1", {
      sources: [{ kind: "TUTEE", id: "tutee-1" }],
      email: "learner@example.test",
    });

    expect(seenTxOptions).toEqual([
      expect.objectContaining({ isolationLevel: "RepeatableRead" }),
    ]);
    expect(preview.canInvite).toBe(true);
    expect(preview.blocked).toEqual([]);
    expect(preview.sources).toEqual([
      { kind: "TUTEE", id: "tutee-1", name: "Past Learner" },
    ]);
  });

  it("wraps exactHistoryInvitationReceipt in RepeatableRead", async () => {
    const { db, tx, seenTxOptions } = makeExactHistoryDb();

    const receipt = await exactHistoryInvitationReceipt(
      db,
      "admin-1",
      "11111111-1111-4111-8111-111111111111",
    );

    expect(seenTxOptions).toEqual([
      expect.objectContaining({ isolationLevel: "RepeatableRead" }),
    ]);
    expect(receipt).toMatchObject({
      attemptId: "11111111-1111-4111-8111-111111111111",
      status: "PUBLISHED",
      email: "learner@example.test",
    });

    // Also verifies SUPERSEDED status when live grant differs.
    tx.historicalRecordInvitation.findUnique.mockResolvedValueOnce({
      tokenHash: "c".repeat(64),
      claimedAt: null,
    } as never);
    const superseded = await exactHistoryInvitationReceipt(
      db,
      "admin-1",
      "11111111-1111-4111-8111-111111111111",
    );
    expect(superseded).toMatchObject({
      status: "SUPERSEDED",
      expiresAt: null,
    });
  });

  it("excludes expired grants and returns serverNow from exactHistoryInvitationStatus and historyInvitationStatus (#1006)", async () => {
    const past = new Date("2020-01-01T00:00:00.000Z");
    const future = new Date("2099-01-01T00:00:00.000Z");
    const { db, tx } = makeExactHistoryDb();
    Object.assign(tx, {
      accountInvitation: { findMany: vi.fn(async () => []) },
      tuteeHistoryInvitation: { findUnique: vi.fn(async () => null) },
      tuteeHistoryInvitationAttempt: { findFirst: vi.fn(async () => null) },
    });
    Object.assign(tx.historicalRecordInvitationAttempt, {
      findFirst: vi.fn(async () => null),
    });

    // 1. exactHistoryInvitationStatus: expired grant -> invitation: null + serverNow
    tx.historicalRecordInvitation.findUnique.mockResolvedValueOnce({
      tokenHash: "a".repeat(64),
      scopeKey: "scope-1",
      sources: [{ kind: "TUTEE", id: "tutee-1" }],
      scopeFingerprint: "f".repeat(64),
      email: "expired@example.test",
      recipientId: "user-1",
      recipientSessionVersion: 2,
      recipientFingerprint: "r".repeat(64),
      setupUserId: null,
      issuedById: "admin-1",
      issuedBySessionVersion: 3,
      expiresAt: past,
      claimedAt: null,
    });
    const expiredExact = await exactHistoryInvitationStatus(
      db,
      "admin-1",
      [{ kind: "TUTEE", id: "tutee-1" }],
      { skipLock: true },
    );
    expect(expiredExact?.invitation).toBeNull();
    expect(expiredExact?.serverNow).toBeInstanceOf(Date);

    // 2. exactHistoryInvitationStatus: active grant -> returned with serverNow
    tx.historicalRecordInvitation.findUnique.mockResolvedValueOnce({
      tokenHash: "b".repeat(64),
      scopeKey: "scope-1",
      sources: [{ kind: "TUTEE", id: "tutee-1" }],
      scopeFingerprint: "f".repeat(64),
      email: "active@example.test",
      recipientId: "user-1",
      recipientSessionVersion: 2,
      recipientFingerprint: "r".repeat(64),
      setupUserId: null,
      issuedById: "admin-1",
      issuedBySessionVersion: 3,
      expiresAt: future,
      claimedAt: null,
    });
    const activeExact = await exactHistoryInvitationStatus(
      db,
      "admin-1",
      [{ kind: "TUTEE", id: "tutee-1" }],
      { skipLock: true },
    );
    expect(activeExact?.invitation).toEqual({
      email: "active@example.test",
      expiresAt: future,
    });
    expect(activeExact?.serverNow).toBeInstanceOf(Date);

    // 3. historyInvitationStatus: expired grant -> invitation: null + serverNow
    const legacyTx = tx as unknown as {
      tuteeHistoryInvitation: { findUnique: ReturnType<typeof vi.fn> };
    };
    legacyTx.tuteeHistoryInvitation.findUnique.mockResolvedValueOnce({
      tuteeId: "tutee-1",
      tokenHash: "c".repeat(64),
      email: "expired@example.test",
      expiresAt: past,
    });
    const expiredLegacy = await historyInvitationStatus(db, "tutee-1");
    expect(expiredLegacy?.invitation).toBeNull();
    expect(expiredLegacy?.serverNow).toBeInstanceOf(Date);

    // 4. historyInvitationStatus: active grant -> returned with serverNow
    legacyTx.tuteeHistoryInvitation.findUnique.mockResolvedValueOnce({
      tuteeId: "tutee-1",
      tokenHash: "d".repeat(64),
      email: "active@example.test",
      expiresAt: future,
    });
    const activeLegacy = await historyInvitationStatus(db, "tutee-1");
    expect(activeLegacy?.invitation).toEqual({
      email: "active@example.test",
      expiresAt: future,
    });
    expect(activeLegacy?.serverNow).toBeInstanceOf(Date);
  });
});
