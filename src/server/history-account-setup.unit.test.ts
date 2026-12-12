import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DomainDb, TransactionDb } from "./transactions";

vi.mock("./auth/username", () => ({
  lockUsernameNamespace: vi.fn(async () => undefined),
}));
vi.mock("./exact-history-invitations", () => ({
  exactSetupInvitation: vi.fn(async () => null),
  bindExactHistoryRecipient: vi.fn(async () => undefined),
}));
vi.mock("./tutee-history", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./tutee-history")>();
  return {
    ...actual,
    requireHistoryManager: vi.fn(async () => undefined),
  };
});
vi.mock("./transactions", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./transactions")>();
  return {
    ...actual,
    inTransaction: vi.fn(async (db: DomainDb, fn: (tx: TransactionDb) => Promise<unknown>) =>
      fn(db as unknown as TransactionDb),
    ),
    lockEntity: vi.fn(async () => undefined),
  };
});

import { hashCode, registrationCompletionProof } from "./auth/registration";
import { completeHistoryAccount, verifyHistoryAccount } from "./history-account-setup";

const token = "a".repeat(64);
const email = "alumni@example.test";
const verifiedAt = new Date("2026-10-01T12:00:00.000Z");
const expectedUpdatedAt = new Date("2026-09-01T00:00:00.000Z");

function makeTx(options?: {
  setupCodeHash?: string;
  setupVerifiedAt?: Date | null;
  setupUserId?: string | null;
}) {
  const invite = {
    tuteeId: "tutee-1",
    email,
    tokenHash: "token-hash-1",
    expectedUpdatedAt,
    expiresAt: new Date(Date.now() + 600_000),
    issuedById: "admin-1",
    emailLocale: "en",
    setupCodeHash: options?.setupCodeHash ?? hashCode("4821"),
    setupCodeExpiresAt: new Date(Date.now() + 600_000),
    setupAttempts: 0,
    setupVerifiedAt: options?.setupVerifiedAt ?? null,
    setupUserId: options?.setupUserId ?? null,
  };
  return {
    invite,
    tx: {
      $queryRaw: vi.fn(async () => []),
      tuteeHistoryInvitation: {
        findUnique: vi.fn(async () => invite),
        update: vi.fn(async () => invite),
      },
      tutee: {
        findUnique: vi.fn(async () => ({
          id: "tutee-1",
          englishName: "Alumni Student",
          status: "INACTIVE",
          intakeTermId: "old-term",
          updatedAt: expectedUpdatedAt,
          user: null,
        })),
      },
      studentProfileOwnership: { findUnique: vi.fn(async () => null) },
      term: { findFirst: vi.fn(async () => ({ id: "active-term" })) },
      user: {
        findUnique: vi.fn(async () => ({
          id: "existing-user",
          email,
          mergedIntoId: null,
        })),
      },
    },
  };
}

describe("history-account-setup constant-time comparisons (#1136)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("verifyHistoryAccount handles matching, mismatched, and different-length setupCodeHash safely", async () => {
    const { tx: matchTx, invite } = makeTx();
    const res = await verifyHistoryAccount(matchTx as unknown as DomainDb, {
      token,
      email,
      code: "4821",
    });
    expect(res.completionProof).toMatch(/^[a-f0-9]{64}$/);

    const { tx: mismatchTx } = makeTx();
    await expect(
      verifyHistoryAccount(mismatchTx as unknown as DomainDb, {
        token,
        email,
        code: "0000",
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST", message: "HISTORY_CODE_MISMATCH" });
    expect(mismatchTx.tuteeHistoryInvitation.update).toHaveBeenCalledWith({
      where: { tuteeId: invite.tuteeId },
      data: { setupAttempts: { increment: 1 } },
    });

    // Different-length stored digest must never throw RangeError from timingSafeEqual.
    const { tx: diffLenTx } = makeTx({ setupCodeHash: "short-legacy" });
    await expect(
      verifyHistoryAccount(diffLenTx as unknown as DomainDb, {
        token,
        email,
        code: "4821",
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST", message: "HISTORY_CODE_MISMATCH" });
  });

  it("completeHistoryAccount handles matching, mismatched, and different-length completionProof safely", async () => {
    const setupCodeHash = hashCode("4821");
    const validProof = registrationCompletionProof(
      "history",
      "token-hash-1",
      setupCodeHash,
      verifiedAt,
    );

    const { tx: matchTx } = makeTx({
      setupCodeHash,
      setupVerifiedAt: verifiedAt,
      setupUserId: "existing-user",
    });
    await expect(
      completeHistoryAccount(matchTx as unknown as DomainDb, {
        token,
        email,
        completionProof: validProof,
        password: "StrongPassword123!",
      }),
    ).resolves.toEqual({ ok: true });

    for (const badProof of [
      "0".repeat(validProof.length),
      "short",
      `${validProof}extra`,
      "",
    ]) {
      const { tx: badTx } = makeTx({
        setupCodeHash,
        setupVerifiedAt: verifiedAt,
      });
      await expect(
        completeHistoryAccount(badTx as unknown as DomainDb, {
          token,
          email,
          completionProof: badProof,
          password: "StrongPassword123!",
        }),
      ).rejects.toMatchObject({
        code: "BAD_REQUEST",
        message: "HISTORY_CODE_EXPIRED",
      });
    }
  });
});
