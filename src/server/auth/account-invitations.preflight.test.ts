import { beforeEach, describe, expect, it, vi } from "vitest";
import type * as TransactionsModule from "~/server/transactions";
import type { DomainDb } from "~/server/transactions";
import type * as UsernameModule from "./username";

const mocks = vi.hoisted(() => ({
  lockEntity: vi.fn(),
  lockUsernameNamespace: vi.fn(),
  emailSend: vi.fn(),
  txFn: vi.fn(),
  findRegCode: vi.fn(),
  findInvitations: vi.fn(),
  findInvitation: vi.fn(),
  updateInvitation: vi.fn(),
  updateManyInvitations: vi.fn(),
  createAudit: vi.fn(),
  findUser: vi.fn(),
  executeRaw: vi.fn(),
  queryRaw: vi.fn(),
  findViewer: vi.fn(),
  getFeatures: vi.fn(),
  getProgramTimeZone: vi.fn(),
}));

vi.mock("~/server/transactions", async (importOriginal) => {
  const actual = await importOriginal<typeof TransactionsModule>();
  return {
    ...actual,
    lockEntity: mocks.lockEntity,
  };
});

vi.mock("./username", async (importOriginal) => {
  const actual = await importOriginal<typeof UsernameModule>();
  return {
    ...actual,
    lockUsernameNamespace: mocks.lockUsernameNamespace,
  };
});

vi.mock("~/server/email/sender", () => ({
  emailSender: { send: mocks.emailSend },
  isEmailDeliveryAvailable: () => true,
}));

vi.mock("~/server/program/features", () => ({
  getFeatures: mocks.getFeatures,
}));

vi.mock("~/server/program/time-zone-reader", () => ({
  getProgramTimeZone: mocks.getProgramTimeZone,
}));

vi.mock("~/server/db", () => ({
  db: {
    $transaction: mocks.txFn,
    registrationCode: { findUnique: mocks.findRegCode },
    accountInvitation: {
      findMany: mocks.findInvitations,
      findUnique: mocks.findInvitation,
      update: mocks.updateInvitation,
      updateMany: mocks.updateManyInvitations,
    },
    auditLog: { create: mocks.createAudit },
    user: { findFirst: mocks.findUser, findUnique: mocks.findUser },
    viewerSignup: { findUnique: mocks.findViewer },
    $executeRaw: mocks.executeRaw,
    $queryRaw: mocks.queryRaw,
  },
}));

import { db } from "~/server/db";
import { hashCode, registrationCompletionProof } from "./registration";
import {
  consumeInvitationLogin,
  enterDisplayedInvitation,
  inspectAccountInvitation,
  redeemAccountInvitation,
  sendInvitationVerification,
  verifyAccountInvitation,
} from "./account-invitations";

const fakeClient = db as unknown as DomainDb;

describe("account-invitations lock-free preflight & off-lock SMTP hardening", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.lockEntity.mockResolvedValue(undefined);
    mocks.lockUsernameNamespace.mockResolvedValue(undefined);
    mocks.emailSend.mockResolvedValue(undefined);
    mocks.getFeatures.mockResolvedValue({ VIEWER_SIGNUP: true, EMAIL_2FA: true });
    mocks.getProgramTimeZone.mockResolvedValue("Asia/Shanghai");
    mocks.executeRaw.mockResolvedValue(1);
    mocks.queryRaw.mockResolvedValue([{ id: "viewer-1" }]);
    mocks.txFn.mockImplementation(async (cb: (tx: unknown) => Promise<unknown>) =>
      cb({
        registrationCode: { findUnique: mocks.findRegCode },
        accountInvitation: {
          findMany: mocks.findInvitations,
          findUnique: mocks.findInvitation,
          update: mocks.updateInvitation,
          updateMany: mocks.updateManyInvitations,
        },
        auditLog: { create: mocks.createAudit },
        user: { findFirst: mocks.findUser, findUnique: mocks.findUser },
        viewerSignup: { findUnique: mocks.findViewer },
        $executeRaw: mocks.executeRaw,
        $queryRaw: mocks.queryRaw,
      }),
    );
  });

  it("rejects bogus/expired/forged requests across all 6 invitation entry points with ZERO transactions or global locks", async () => {
    mocks.findRegCode.mockResolvedValue(null);
    mocks.findInvitations.mockResolvedValue([]);
    mocks.findInvitation.mockResolvedValue(null);

    await expect(
      enterDisplayedInvitation(fakeClient, { code: "ZZ999" }),
    ).rejects.toThrow("INVITATION_INVALID");
    await expect(
      inspectAccountInvitation(fakeClient, {
        invitationId: "missing-id",
        proof: "0".repeat(64),
      }),
    ).rejects.toThrow("INVITATION_INVALID");
    await expect(
      verifyAccountInvitation(fakeClient, {
        invitationId: "missing-id",
        email: "x@example.test",
        code: "1234",
      }),
    ).rejects.toThrow("INVITATION_INVALID");
    await expect(
      consumeInvitationLogin("missing-id", "0".repeat(64)),
    ).resolves.toBeNull();
    await expect(
      redeemAccountInvitation(fakeClient, {
        invitationId: "missing-id",
        proof: "0".repeat(64),
        firstName: "A",
        lastName: "B",
        reviewed: true,
      }),
    ).rejects.toThrow("INVITATION_INVALID");
    await expect(
      sendInvitationVerification(fakeClient, {
        invitationId: "missing-id",
        code: "AB3D7",
        email: "x@example.test",
      }),
    ).rejects.toThrow("INVITATION_INVALID");

    // Even when a real verified invitation exists, a forged proof acquires ZERO locks.
    const verifiedAt = new Date("2026-01-01T00:00:00.000Z");
    const realRow = {
      id: "inv-real",
      kind: "VIEWER",
      email: "real@example.test",
      source: {
        type: "viewer",
        id: "viewer-1",
        challenge: hashCode("1234"),
        verifiedAt: verifiedAt.toISOString(),
      },
      sourceKey: "viewer:1",
      codeHash: hashCode("AB3D7"),
      displayedCode: true,
      displayCodeNonce: 0,
      emailCodeHash: null,
      emailCodeExpiresAt: null,
      expiresAt: new Date(Date.now() + 600_000),
      accountId: null,
      sessionVersion: null,
      attempts: 0,
      verifiedAt,
      completedAt: null,
      completedUserId: null,
      loginUsedAt: null,
      receipt: null,
      emailLocale: "en",
      createdAt: new Date(),
    };
    mocks.findInvitation.mockResolvedValue(realRow);

    const forgedProof = "f".repeat(64);
    await expect(
      inspectAccountInvitation(fakeClient, {
        invitationId: realRow.id,
        proof: forgedProof,
      }),
    ).rejects.toThrow("INVITATION_INVALID");
    await expect(
      consumeInvitationLogin(realRow.id, forgedProof),
    ).resolves.toBeNull();
    await expect(
      redeemAccountInvitation(fakeClient, {
        invitationId: realRow.id,
        proof: forgedProof,
        firstName: "A",
        lastName: "B",
        reviewed: true,
      }),
    ).rejects.toThrow("INVITATION_INVALID");
    await expect(
      sendInvitationVerification(fakeClient, {
        invitationId: realRow.id,
        code: "WRONG",
        email: realRow.email,
      }),
    ).rejects.toThrow("INVITATION_INVALID");

    expect(mocks.txFn).not.toHaveBeenCalled();
    expect(mocks.lockEntity).not.toHaveBeenCalled();
    expect(mocks.lockUsernameNamespace).not.toHaveBeenCalled();
  });

  it("verifyAccountInvitation acquires only the per-invitation lock (zero global locks) on wrong OTP guesses", async () => {
    const activeRow = {
      id: "inv-otp-1",
      kind: "VIEWER",
      email: "user@example.test",
      source: {
        type: "viewer",
        id: "viewer-1",
        challenge: hashCode("1234"),
        verifiedAt: new Date().toISOString(),
      },
      sourceKey: "viewer:1",
      codeHash: hashCode("9876"),
      displayedCode: false,
      displayCodeNonce: null,
      emailCodeHash: null,
      emailCodeExpiresAt: null,
      expiresAt: new Date(Date.now() + 600_000),
      accountId: null,
      sessionVersion: null,
      attempts: 0,
      verifiedAt: null,
      completedAt: null,
      completedUserId: null,
      loginUsedAt: null,
      receipt: null,
      emailLocale: "en",
      createdAt: new Date(),
    };
    mocks.findInvitation.mockResolvedValue(activeRow);
    mocks.updateInvitation.mockResolvedValue({ ...activeRow, attempts: 1 });
    mocks.createAudit.mockResolvedValue({ id: "audit-1" });

    await expect(
      verifyAccountInvitation(fakeClient, {
        invitationId: activeRow.id,
        email: activeRow.email,
        code: "0000",
      }),
    ).rejects.toThrow("INVITATION_INVALID");

    expect(mocks.txFn).toHaveBeenCalledTimes(1);
    expect(mocks.lockEntity).toHaveBeenCalledTimes(1);
    expect(mocks.lockEntity).toHaveBeenCalledWith(
      expect.anything(),
      `account-invitation-id:${activeRow.id}`,
    );
    expect(mocks.lockUsernameNamespace).not.toHaveBeenCalled();
    expect(mocks.updateInvitation).toHaveBeenCalledWith({
      where: { id: activeRow.id },
      data: { attempts: { increment: 1 } },
    });
  });

  it("sendInvitationVerification executes SMTP send outside the DB lock transaction and restores prior challenge on SMTP failure", async () => {
    const verifiedAt = new Date("2026-01-01T00:00:00.000Z");
    const expiresAt = new Date(Date.now() + 600_000);
    const challenge = hashCode("4321");
    const row = {
      id: "inv-smtp-1",
      kind: "VIEWER",
      email: "viewer@example.test",
      source: {
        type: "viewer",
        id: "viewer-1",
        challenge,
        verifiedAt: verifiedAt.toISOString(),
      },
      sourceKey: "viewer:smtp",
      codeHash: hashCode("AB3D7"),
      displayedCode: true,
      displayCodeNonce: 0,
      emailCodeHash: "prev-hash",
      emailCodeExpiresAt: new Date(Date.now() + 300_000),
      expiresAt,
      accountId: null,
      sessionVersion: null,
      attempts: 0,
      verifiedAt,
      completedAt: null,
      completedUserId: null,
      loginUsedAt: null,
      receipt: null,
      emailLocale: "en",
      createdAt: new Date(),
    };
    mocks.findInvitation.mockResolvedValue(row);
    mocks.findViewer.mockResolvedValue({
      id: "viewer-1",
      email: row.email,
      usedAt: null,
      codeHash: challenge,
      verifiedAt,
      codeExpiresAt: expiresAt,
      emailLocale: "en",
    });
    mocks.findUser.mockResolvedValue(null);

    const events: string[] = [];
    mocks.txFn.mockImplementationOnce(async (cb: (tx: unknown) => Promise<unknown>) => {
      events.push("tx:start");
      const res = await cb({
        accountInvitation: {
          findUnique: mocks.findInvitation,
          update: vi.fn(async (args: { data: { emailCodeHash: string } }) => {
            events.push("tx:update");
            return { ...row, emailCodeHash: args.data.emailCodeHash };
          }),
        },
        auditLog: { create: mocks.createAudit },
        user: { findFirst: mocks.findUser, findUnique: mocks.findUser },
        viewerSignup: { findUnique: mocks.findViewer },
        $queryRaw: mocks.queryRaw,
      });
      events.push("tx:commit");
      return res;
    });
    mocks.emailSend.mockImplementationOnce(async () => {
      events.push("smtp:send");
      throw new Error("SMTP transport failure");
    });
    mocks.updateManyInvitations.mockImplementationOnce(async () => {
      events.push("compensate:restore");
      return { count: 1 };
    });

    await expect(
      sendInvitationVerification(fakeClient, {
        invitationId: row.id,
        code: "AB3D7",
        email: row.email,
      }),
    ).rejects.toThrow("SMTP transport failure");

    // SMTP must run strictly AFTER transaction commit (locks released), and failure restores prior hash.
    expect(events).toEqual([
      "tx:start",
      "tx:update",
      "tx:commit",
      "smtp:send",
      "compensate:restore",
    ]);
    expect(mocks.updateManyInvitations).toHaveBeenCalledTimes(1);
    const restoreCall = mocks.updateManyInvitations.mock.calls[0]?.[0] as {
      where: { id: string; completedAt: null; emailCodeHash: string };
      data: { emailCodeHash: string; emailCodeExpiresAt: Date };
    };
    expect(restoreCall.where.id).toBe(row.id);
    expect(restoreCall.where.completedAt).toBeNull();
    expect(typeof restoreCall.where.emailCodeHash).toBe("string");
    expect(restoreCall.where.emailCodeHash.length).toBeGreaterThan(0);
    expect(restoreCall.data).toEqual({
      emailCodeHash: "prev-hash",
      emailCodeExpiresAt: row.emailCodeExpiresAt,
    });
  });

  it("allows valid-proof consumeInvitationLogin to enter the locked transaction", async () => {
    const verifiedAt = new Date("2026-01-01T00:00:00.000Z");
    const codeHash = hashCode("AB3D7");
    const row = {
      id: "inv-valid-login",
      kind: "VIEWER",
      email: "member@example.test",
      source: {
        type: "viewer",
        id: "viewer-1",
        challenge: hashCode("4321"),
        verifiedAt: verifiedAt.toISOString(),
      },
      sourceKey: "viewer:valid",
      codeHash,
      displayedCode: true,
      displayCodeNonce: 0,
      emailCodeHash: null,
      emailCodeExpiresAt: null,
      expiresAt: new Date(Date.now() + 600_000),
      accountId: "user-1",
      sessionVersion: 2,
      attempts: 0,
      verifiedAt,
      completedAt: new Date(),
      completedUserId: "user-1",
      loginUsedAt: null,
      receipt: null,
      emailLocale: "en",
      createdAt: new Date(),
    };
    const validProof = registrationCompletionProof(
      "invitation",
      `account:${row.id}`,
      codeHash,
      verifiedAt,
    );
    mocks.findInvitation.mockResolvedValue(row);
    mocks.findUser.mockResolvedValue({
      id: "user-1",
      name: "Member",
      email: row.email,
      passwordHash: "scrypt$hash",
      sessionVersion: 2,
      mergedIntoId: null,
      twoFactorEnabled: false,
    });
    mocks.updateInvitation.mockResolvedValue({ ...row, loginUsedAt: new Date() });

    const result = await consumeInvitationLogin(row.id, validProof);
    expect(result).toMatchObject({ id: "user-1", sessionVersion: 2 });
    expect(mocks.txFn).toHaveBeenCalledTimes(1);
    expect(mocks.lockUsernameNamespace).toHaveBeenCalledTimes(1);
  });
});
