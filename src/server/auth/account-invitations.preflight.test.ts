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

  it("sendInvitationVerification executes SMTP send outside global locks, rolls back under per-invitation lock, and leaves zero phantom audit logs on failure", async () => {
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
    mocks.lockEntity.mockImplementation(async (_tx: unknown, key: string) => {
      events.push(`lock:${key}`);
    });
    mocks.txFn
      .mockImplementationOnce(async (cb: (tx: unknown) => Promise<unknown>) => {
        events.push("stage-tx:start");
        const res = await cb({
          accountInvitation: {
            findUnique: mocks.findInvitation,
            update: vi.fn(
              async (args: {
                data: { emailCodeHash: string; emailCodeExpiresAt: Date };
              }) => {
                events.push("stage-tx:update");
                return {
                  ...row,
                  emailCodeHash: args.data.emailCodeHash,
                  emailCodeExpiresAt: args.data.emailCodeExpiresAt,
                };
              },
            ),
          },
          auditLog: { create: mocks.createAudit },
          user: { findFirst: mocks.findUser, findUnique: mocks.findUser },
          viewerSignup: { findUnique: mocks.findViewer },
          $queryRaw: mocks.queryRaw,
        });
        events.push("stage-tx:commit");
        return res;
      })
      .mockImplementationOnce(async (cb: (tx: unknown) => Promise<unknown>) => {
        events.push("rollback-tx:start");
        const res = await cb({
          accountInvitation: {
            updateMany: mocks.updateManyInvitations,
          },
          auditLog: { create: mocks.createAudit },
        });
        events.push("rollback-tx:commit");
        return res;
      });
    mocks.emailSend.mockImplementationOnce(async () => {
      events.push("smtp:send");
      throw new Error("SMTP transport failure");
    });
    mocks.updateManyInvitations.mockImplementationOnce(async () => {
      events.push("rollback-tx:restore");
      return { count: 1 };
    });

    await expect(
      sendInvitationVerification(fakeClient, {
        invitationId: row.id,
        code: "AB3D7",
        email: row.email,
      }),
    ).rejects.toThrow("SMTP transport failure");

    // SMTP must run strictly AFTER staging transaction commit (locks released),
    // rollback must acquire ONLY `account-invitation-id:${id}`, and ZERO phantom audit log may be written.
    expect(events).toEqual([
      "stage-tx:start",
      "lock:program:period",
      `lock:account-invitation-id:${row.id}`,
      "stage-tx:update",
      "stage-tx:commit",
      "smtp:send",
      "rollback-tx:start",
      `lock:account-invitation-id:${row.id}`,
      "rollback-tx:restore",
      "rollback-tx:commit",
    ]);
    expect(mocks.createAudit).not.toHaveBeenCalled();
    expect(mocks.updateManyInvitations).toHaveBeenCalledTimes(1);
    const restoreCall = mocks.updateManyInvitations.mock.calls[0]?.[0] as {
      where: {
        id: string;
        completedAt: null;
        loginUsedAt: Date | null;
        verifiedAt: Date | null;
        emailCodeHash: string;
      };
      data: { emailCodeHash: string; emailCodeExpiresAt: Date };
    };
    expect(restoreCall.where).toMatchObject({
      id: row.id,
      completedAt: null,
      loginUsedAt: null,
      verifiedAt,
    });
    expect(typeof restoreCall.where.emailCodeHash).toBe("string");
    expect(restoreCall.where.emailCodeHash.length).toBeGreaterThan(0);
    expect(restoreCall.data).toEqual({
      emailCodeHash: "prev-hash",
      emailCodeExpiresAt: row.emailCodeExpiresAt,
    });
  });

  it("sendInvitationVerification does not clobber emailCodeHash on SMTP timeout when concurrent verification already set verifiedAt", async () => {
    const sourceVerifiedAt = new Date("2026-01-01T00:00:00.000Z");
    const expiresAt = new Date(Date.now() + 600_000);
    const challenge = hashCode("4321");
    // Unverified invitation row (`verifiedAt: null`) receiving a verification challenge.
    const liveRow: {
      id: string;
      kind: string;
      email: string;
      source: {
        type: "viewer";
        id: string;
        challenge: string;
        verifiedAt: string;
      };
      sourceKey: string;
      codeHash: string;
      displayedCode: boolean;
      displayCodeNonce: number;
      emailCodeHash: string | null;
      emailCodeExpiresAt: Date | null;
      expiresAt: Date;
      accountId: string | null;
      sessionVersion: number | null;
      attempts: number;
      verifiedAt: Date | null;
      completedAt: Date | null;
      completedUserId: string | null;
      loginUsedAt: Date | null;
      receipt: null;
      emailLocale: string;
      createdAt: Date;
    } = {
      id: "inv-race-1",
      kind: "VIEWER",
      email: "viewer@example.test",
      source: {
        type: "viewer",
        id: "viewer-1",
        challenge,
        verifiedAt: sourceVerifiedAt.toISOString(),
      },
      sourceKey: "viewer:race",
      codeHash: hashCode("AB3D7"),
      displayedCode: true,
      displayCodeNonce: 0,
      emailCodeHash: "old-hash",
      emailCodeExpiresAt: new Date(Date.now() + 300_000),
      expiresAt,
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
    mocks.findInvitation.mockImplementation(async () => ({ ...liveRow }));
    mocks.findViewer.mockResolvedValue({
      id: "viewer-1",
      email: liveRow.email,
      usedAt: null,
      codeHash: challenge,
      verifiedAt: sourceVerifiedAt,
      codeExpiresAt: expiresAt,
      emailLocale: "en",
    });
    mocks.findUser.mockResolvedValue(null);
    mocks.updateInvitation.mockImplementation(
      async (args: {
        data: { emailCodeHash: string; emailCodeExpiresAt: Date };
      }) => {
        liveRow.emailCodeHash = args.data.emailCodeHash;
        liveRow.emailCodeExpiresAt = args.data.emailCodeExpiresAt;
        return { ...liveRow };
      },
    );
    // Simulate a realistic SQL conditional updateMany against `liveRow`.
    mocks.updateManyInvitations.mockImplementation(
      async (args: {
        where: {
          id: string;
          completedAt: Date | null;
          loginUsedAt: Date | null;
          verifiedAt: Date | null;
          emailCodeHash: string;
        };
        data: { emailCodeHash: string | null; emailCodeExpiresAt: Date | null };
      }) => {
        const matches =
          liveRow.id === args.where.id &&
          liveRow.completedAt === args.where.completedAt &&
          liveRow.loginUsedAt === args.where.loginUsedAt &&
          liveRow.verifiedAt === args.where.verifiedAt &&
          liveRow.emailCodeHash === args.where.emailCodeHash;
        if (!matches) return { count: 0 };
        liveRow.emailCodeHash = args.data.emailCodeHash;
        liveRow.emailCodeExpiresAt = args.data.emailCodeExpiresAt;
        return { count: 1 };
      },
    );
    // Simulate SMTP delivering the mail before timing out: user concurrently verifies before catch runs.
    mocks.emailSend.mockImplementationOnce(async () => {
      liveRow.verifiedAt = new Date("2026-01-01T00:05:00.000Z");
      throw new Error("SMTP read timeout");
    });

    await expect(
      sendInvitationVerification(fakeClient, {
        invitationId: liveRow.id,
        code: "AB3D7",
        email: liveRow.email,
      }),
    ).rejects.toThrow("SMTP read timeout");

    // Rollback guarded `verifiedAt: null`, so the newly staged challenge was NOT clobbered back to "old-hash".
    expect(liveRow.emailCodeHash).not.toBe("old-hash");
    expect(liveRow.verifiedAt).toEqual(new Date("2026-01-01T00:05:00.000Z"));
    const raceRestoreCall = mocks.updateManyInvitations.mock.calls[0]?.[0] as
      | {
          where: {
            id: string;
            completedAt: Date | null;
            loginUsedAt: Date | null;
            verifiedAt: Date | null;
          };
        }
      | undefined;
    expect(raceRestoreCall?.where).toMatchObject({
      id: liveRow.id,
      completedAt: null,
      loginUsedAt: null,
      verifiedAt: null,
    });
    expect(mocks.createAudit).not.toHaveBeenCalled();
  });

  it("sendInvitationVerification records accountInvitation.challenge audit log strictly after SMTP send succeeds", async () => {
    const verifiedAt = new Date("2026-01-01T00:00:00.000Z");
    const expiresAt = new Date(Date.now() + 600_000);
    const challenge = hashCode("4321");
    const row = {
      id: "inv-smtp-ok",
      kind: "VIEWER",
      email: "viewer@example.test",
      source: {
        type: "viewer",
        id: "viewer-1",
        challenge,
        verifiedAt: verifiedAt.toISOString(),
      },
      sourceKey: "viewer:smtp-ok",
      codeHash: hashCode("AB3D7"),
      displayedCode: true,
      displayCodeNonce: 0,
      emailCodeHash: null,
      emailCodeExpiresAt: null,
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
    mocks.updateInvitation.mockImplementation(
      async (args: {
        data: { emailCodeHash: string; emailCodeExpiresAt: Date };
      }) => ({
        ...row,
        emailCodeHash: args.data.emailCodeHash,
        emailCodeExpiresAt: args.data.emailCodeExpiresAt,
      }),
    );

    const order: string[] = [];
    mocks.emailSend.mockImplementationOnce(async () => {
      order.push("smtp:send");
    });
    mocks.createAudit.mockImplementationOnce(async () => {
      order.push("audit:challenge");
      return { id: "audit-ok" };
    });

    await expect(
      sendInvitationVerification(fakeClient, {
        invitationId: row.id,
        code: "AB3D7",
        email: row.email,
      }),
    ).resolves.toEqual({ invitationId: row.id });

    expect(order).toEqual(["smtp:send", "audit:challenge"]);
    const auditCall = mocks.createAudit.mock.calls[0]?.[0] as
      | { data: { entity: string; entityId: string; operation: string } }
      | undefined;
    expect(auditCall?.data).toMatchObject({
      entity: "AccountInvitation",
      entityId: row.id,
      operation: "accountInvitation.challenge",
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
