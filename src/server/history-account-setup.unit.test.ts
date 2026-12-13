import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EmailMessage } from "./email/sender";
import type { DomainDb, TransactionDb } from "./transactions";

const mocks = vi.hoisted(() => ({
  send: vi.fn<(message: EmailMessage) => Promise<void>>(),
  available: vi.fn(() => true),
}));

vi.mock("./auth/username", () => ({
  lockUsernameNamespace: vi.fn(async () => undefined),
}));
vi.mock("./email/sender", () => ({
  emailSender: { send: mocks.send },
  isEmailDeliveryAvailable: mocks.available,
}));
vi.mock("./exact-history-invitations", () => ({
  exactSetupInvitation: vi.fn(async () => null),
  bindExactHistoryRecipient: vi.fn(async () => undefined),
}));
vi.mock("./tutee-history", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    requireHistoryManager: vi.fn(async () => undefined),
  };
});
vi.mock("./transactions", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    inTransaction: vi.fn(
      async (db: DomainDb, fn: (tx: TransactionDb) => Promise<unknown>) =>
        "$transaction" in db
          ? (db.$transaction as (cb: (tx: TransactionDb) => Promise<unknown>) => Promise<unknown>)(fn)
          : fn(db),
    ),
    lockEntity: vi.fn(async () => undefined),
  };
});

import { hashCode, registrationCompletionProof } from "./auth/registration";
import { resetRateLimitsForTest } from "./rate-limit";
import {
  completeHistoryAccount,
  startHistoryAccount,
  verifyHistoryAccount,
} from "./history-account-setup";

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

describe("startHistoryAccount off-lock SMTP, parent expiry clamping, and clamped cooldown (#1014)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetRateLimitsForTest();
    mocks.send.mockResolvedValue(undefined);
    mocks.available.mockReturnValue(true);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function makeTopLevelDb(options?: {
    parentExpiresInMs?: number;
    setupCodeHash?: string | null;
    setupCodeExpiresAt?: Date | null;
    setupVerifiedAt?: Date | null;
    emailLocale?: string;
  }) {
    const now = Date.now();
    const events: string[] = [];
    const invite = {
      tuteeId: "tutee-1",
      email,
      tokenHash: "token-hash-clamped",
      expectedUpdatedAt,
      expiresAt: new Date(now + (options?.parentExpiresInMs ?? 86_400_000)),
      issuedById: "admin-1",
      emailLocale: options?.emailLocale ?? "en",
      setupCodeHash: options?.setupCodeHash ?? null,
      setupCodeExpiresAt: options?.setupCodeExpiresAt ?? null,
      setupAttempts: 0,
      setupVerifiedAt: options?.setupVerifiedAt ?? null,
      setupUserId: null,
    };
    const update = vi.fn(async (args: { data: Record<string, unknown> }) => {
      events.push("stage-tx:update");
      Object.assign(invite, args.data);
      return { ...invite };
    });
    const updateMany = vi.fn(
      async (args: {
        where: Record<string, unknown>;
        data: Record<string, unknown>;
      }) => {
        events.push("compensate:updateMany");
        const matches =
          invite.tuteeId === args.where.tuteeId &&
          invite.tokenHash === args.where.tokenHash &&
          invite.setupCodeHash === args.where.setupCodeHash &&
          invite.setupVerifiedAt === args.where.setupVerifiedAt &&
          invite.setupUserId === args.where.setupUserId &&
          invite.setupAttempts === args.where.setupAttempts;
        if (!matches) return { count: 0 };
        Object.assign(invite, args.data);
        return { count: 1 };
      },
    );
    const innerTx = {
      $queryRaw: vi.fn(async () => []),
      programSettings: { findUnique: vi.fn(async () => null) },
      tuteeHistoryInvitation: {
        findUnique: vi.fn(async () => ({ ...invite })),
        update,
        updateMany,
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
    };
    const topDb = {
      ...innerTx,
      $transaction: vi.fn(async (cb: (tx: TransactionDb) => Promise<unknown>) => {
        events.push("stage-tx:start");
        const res = await cb(innerTx as unknown as TransactionDb);
        events.push("stage-tx:commit");
        return res;
      }),
    };
    return { topDb: topDb as unknown as DomainDb, invite, events, update, updateMany };
  }

  it("commits staging tx before SMTP I/O and conditionally restores prior state on SMTP failure without clobbering concurrent verification", async () => {
    const priorExpires = new Date(Date.now() + 300_000);
    const priorVerified = new Date(Date.now() - 60_000);
    const { topDb, invite, events, updateMany } = makeTopLevelDb({
      setupCodeHash: "prior-hash",
      setupCodeExpiresAt: priorExpires,
      setupVerifiedAt: priorVerified,
    });

    mocks.send.mockImplementationOnce(async () => {
      events.push("smtp:send-fail");
      throw new Error("SMTP timeout");
    });

    await expect(
      startHistoryAccount(topDb, { token, email }, "en"),
    ).rejects.toThrow("SMTP timeout");

    expect(events).toEqual([
      "stage-tx:start",
      "stage-tx:update",
      "stage-tx:commit",
      "smtp:send-fail",
      "compensate:updateMany",
    ]);
    expect(updateMany).toHaveBeenCalledTimes(1);
    expect(invite.setupCodeHash).toBe("prior-hash");
    expect(invite.setupCodeExpiresAt).toEqual(priorExpires);
    expect(invite.setupVerifiedAt).toEqual(priorVerified);

    // If SMTP delivered before timing out and user concurrently verified, compensation must NOT clobber it.
    const verifiedDuringSmtp = new Date();
    mocks.send.mockImplementationOnce(async () => {
      invite.setupVerifiedAt = verifiedDuringSmtp;
      throw new Error("SMTP read timeout after delivery");
    });
    await expect(
      startHistoryAccount(topDb, { token, email }, "en"),
    ).rejects.toThrow("SMTP read timeout after delivery");
    expect(invite.setupCodeHash).not.toBe("prior-hash");
    expect(invite.setupVerifiedAt).toEqual(verifiedDuringSmtp);
  });

  it("clamps setupCodeExpiresAt to parent invite.expiresAt, renders accurate EN/ZH copy + deadline, and enforces 60s resend cooldown when clamped", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-15T10:00:00.000Z"));
    // Parent invitation expires in 4 minutes 30 seconds (< 15 minutes).
    const { topDb, invite } = makeTopLevelDb({
      parentExpiresInMs: 4 * 60_000 + 30_000,
    });

    await startHistoryAccount(topDb, { token, email }, "en");
    expect(invite.setupCodeExpiresAt).toEqual(invite.expiresAt);
    const enMsg = mocks.send.mock.calls.at(-1)![0];
    expect(enMsg.text).toContain("4 minutes");
    expect(enMsg.text).not.toContain("15 minutes");
    expect(enMsg.text).toContain("Code expires:");
    expect(enMsg.presentation?.preview).toContain("4 minutes");

    // Immediate resend while clamped must still be blocked by the 60s cooldown!
    await expect(
      startHistoryAccount(topDb, { token, email }, "en"),
    ).rejects.toMatchObject({
      code: "TOO_MANY_REQUESTS",
      message: "HISTORY_RATE_LIMIT",
    });

    // Advancing 61s clears the clamped cooldown; remaining time is now 3m29s -> "3 minutes".
    vi.advanceTimersByTime(61_000);
    await startHistoryAccount(topDb, { token, email }, "zh");
    const resendMsg = mocks.send.mock.calls.at(-1)![0];
    expect(resendMsg.text).toContain("3 minutes");
    expect(resendMsg.text).not.toContain("15 minutes");

    // Failed SMTP on a clamped send rolls back AND clears the clamped cooldown so retry succeeds immediately.
    vi.advanceTimersByTime(61_000);
    mocks.send.mockRejectedValueOnce(new Error("Transient SMTP error"));
    await expect(
      startHistoryAccount(topDb, { token, email }, "en"),
    ).rejects.toThrow("Transient SMTP error");
    await expect(
      startHistoryAccount(topDb, { token, email }, "en"),
    ).resolves.toEqual({ ok: true });
  });

  it("renders Chinese clamped seconds copy when parent expires in under 1 minute", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-15T10:00:00.000Z"));
    const { topDb } = makeTopLevelDb({
      parentExpiresInMs: 45_000,
      emailLocale: "zh",
    });
    await startHistoryAccount(topDb, { token, email }, "zh");
    const zhMsg = mocks.send.mock.calls.at(-1)![0];
    expect(zhMsg.text).toContain("45 秒内有效");
    expect(zhMsg.text).not.toContain("15 分钟");
    expect(zhMsg.text).not.toContain("0 分钟");
    expect(zhMsg.text).toContain("验证码有效期至：");
    expect(zhMsg.presentation?.preview).toContain("45 秒内");
  });
});
