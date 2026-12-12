import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DomainDb, TransactionDb } from "~/server/transactions";

const callOrder: string[] = [];

vi.mock("~/server/auth/username-namespace", () => ({
  lockUsernameNamespace: vi.fn(async () => {
    callOrder.push("lockUsernameNamespace");
  }),
}));

vi.mock("~/server/account-profile", () => ({
  lockAccountProfile: vi.fn(async (_tx: TransactionDb, id: string) => {
    callOrder.push(`lockAccountProfile:${id}`);
  }),
}));

vi.mock("~/server/transactions", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    inTransaction: vi.fn(async (db: DomainDb, fn: (tx: TransactionDb) => Promise<unknown>) =>
      fn(db),
    ),
    lockEntity: vi.fn(async (_tx: TransactionDb, key: string) => {
      callOrder.push(`lockEntity:${key}`);
    }),
  };
});

vi.mock("./account-emails", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    assertEmailAvailable: vi.fn(async () => undefined),
    associatedAccountEmails: vi.fn(),
  };
});

import { associatedAccountEmails, MAX_SECONDARY_EMAILS } from "./account-emails";
import { hashCode } from "./registration";
import { confirmEmailChange } from "./email-change";

function makeTx(options: {
  secondaryEmailBindingEnabled: boolean;
  previousEmail?: string;
  targetEmail?: string;
}) {
  const code = "1234";
  const tx = {
    emailVerificationCode: {
      findFirst: vi.fn(async () => ({
        id: "code-1",
        userId: "user-1",
        purpose: "EMAIL_CHANGE",
        targetEmail: options.targetEmail ?? "new@example.test",
        codeHash: hashCode(code),
        expiresAt: new Date(Date.now() + 60_000),
        attempts: 0,
      })),
      update: vi.fn(async () => ({})),
      updateMany: vi.fn(async () => ({ count: 1 })),
    },
    user: {
      findUniqueOrThrow: vi.fn(async () => ({
        id: "user-1",
        email: options.previousEmail ?? "old@example.test",
        emailVerifiedAt: new Date("2026-01-01T00:00:00Z"),
        mustChangePassword: false,
        mergedIntoId: null,
        recoveryVoidedAt: null,
        suspendedAt: null,
        tutorId: null,
        studentId: null,
        name: "Test User",
        username: "testuser",
      })),
      update: vi.fn(async () => {
        callOrder.push("user.update");
        return {};
      }),
    },
    programSettings: {
      findUnique: vi.fn(async () => ({
        secondaryEmailBindingEnabled: options.secondaryEmailBindingEnabled,
      })),
    },
    accountEmail: {
      deleteMany: vi.fn(async () => {
        callOrder.push("accountEmail.deleteMany");
        return { count: 1 };
      }),
    },
    passwordResetToken: {
      updateMany: vi.fn(async () => ({ count: 1 })),
    },
    auditLog: {
      create: vi.fn(async () => ({})),
    },
  };
  return { tx, code };
}

describe("confirmEmailChange secondary-email policy & locks (#1133)", () => {
  beforeEach(() => {
    callOrder.length = 0;
    vi.clearAllMocks();
  });

  it("acquires canonical locks and removes old primary email when secondaryEmailBindingEnabled is false (even at MAX_SECONDARY_EMAILS)", async () => {
    const grandfathered = [
      { email: "old@example.test", verifiedAt: new Date() },
      ...Array.from({ length: MAX_SECONDARY_EMAILS }, (_, index) => ({
        email: `legacy${index}@example.test`,
        verifiedAt: new Date(),
      })),
      // Pending unverified challenge for target must NOT count as already owned.
      { email: "new@example.test", verifiedAt: null },
    ];
    vi.mocked(associatedAccountEmails).mockResolvedValueOnce(grandfathered);

    const { tx, code } = makeTx({ secondaryEmailBindingEnabled: false });
    await expect(
      confirmEmailChange("user-1", code, tx as unknown as DomainDb),
    ).resolves.toBe(true);

    expect(callOrder.slice(0, 4)).toEqual([
      "lockUsernameNamespace",
      "lockEntity:secondary-email-binding-setting",
      "lockAccountProfile:user-1",
      "lockEntity:email-change:user-1",
    ]);
    // Must delete old primary AFTER user.update so trigger inserts new primary first.
    expect(callOrder.indexOf("user.update")).toBeLessThan(
      callOrder.indexOf("accountEmail.deleteMany"),
    );
    expect(tx.accountEmail.deleteMany).toHaveBeenCalledWith({
      where: { userId: "user-1", email: "old@example.test" },
    });
    expect(tx.passwordResetToken.updateMany).toHaveBeenCalledOnce();
    const resetArg = (tx.passwordResetToken.updateMany.mock.calls as unknown[][])[0]?.[0] as {
      where: Record<string, unknown>;
      data: { consumedAt: Date };
    };
    expect(resetArg.where).toEqual({
      userId: "user-1",
      targetEmail: "old@example.test",
      consumedAt: null,
    });
    expect(resetArg.data.consumedAt).toBeInstanceOf(Date);

    const codeUpdateCalls = (tx.emailVerificationCode.updateMany.mock.calls as unknown[][]).map(
      (args) => args[0] as { where: Record<string, unknown>; data: { consumedAt: Date } },
    );
    const revokeCall = codeUpdateCalls.find((arg) => "OR" in arg.where);
    expect(revokeCall?.where).toEqual({
      userId: "user-1",
      consumedAt: null,
      OR: [
        { targetEmail: "old@example.test" },
        { purpose: { in: ["LOGIN_2FA", "PASSWORD_CHANGE"] } },
      ],
    });
    expect(revokeCall?.data.consumedAt).toBeInstanceOf(Date);
  });

  it("retains old primary when secondaryEmailBindingEnabled is true and enforces MAX_SECONDARY_EMAILS + 1", async () => {
    vi.mocked(associatedAccountEmails).mockResolvedValueOnce([
      { email: "old@example.test", verifiedAt: new Date() },
    ]);
    const { tx, code } = makeTx({ secondaryEmailBindingEnabled: true });
    await expect(
      confirmEmailChange("user-1", code, tx as unknown as DomainDb),
    ).resolves.toBe(true);
    expect(tx.accountEmail.deleteMany).not.toHaveBeenCalled();

    vi.mocked(associatedAccountEmails).mockResolvedValueOnce([
      { email: "old@example.test", verifiedAt: new Date() },
      ...Array.from({ length: MAX_SECONDARY_EMAILS }, (_, index) => ({
        email: `sec${index}@example.test`,
        verifiedAt: new Date(),
      })),
    ]);
    const { tx: fullTx, code: code2 } = makeTx({
      secondaryEmailBindingEnabled: true,
    });
    await expect(
      confirmEmailChange("user-1", code2, fullTx as unknown as DomainDb),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });
});
