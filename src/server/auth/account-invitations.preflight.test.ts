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
  findFirstInvitation: vi.fn(),
  upsertInvitation: vi.fn(),
  updateInvitation: vi.fn(),
  updateManyInvitations: vi.fn(),
  deleteManyInvitations: vi.fn(),
  createAudit: vi.fn(),
  findUser: vi.fn(),
  executeRaw: vi.fn(),
  queryRaw: vi.fn(),
  findViewer: vi.fn(),
  setupInvitation: vi.fn(),
  validSurvey: vi.fn(),
  recordPublicSignupEmailConfirmation: vi.fn(),
  findSurvey: vi.fn(),
  lockCatalogue: vi.fn(),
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

vi.mock("~/server/history-account-setup", () => ({
  setupInvitation: mocks.setupInvitation,
  completeHistoryAccount: vi.fn(),
}));

vi.mock("~/server/qualifications", () => ({
  lockCatalogue: mocks.lockCatalogue,
}));

vi.mock("~/server/student-survey", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    validSurvey: mocks.validSurvey,
    recordPublicSignupEmailConfirmation:
      mocks.recordPublicSignupEmailConfirmation,
  };
});

vi.mock("~/server/db", () => ({
  db: {
    $transaction: mocks.txFn,
    registrationCode: { findUnique: mocks.findRegCode },
    accountInvitation: {
      findMany: mocks.findInvitations,
      findUnique: mocks.findInvitation,
      findFirst: mocks.findFirstInvitation,
      upsert: mocks.upsertInvitation,
      update: mocks.updateInvitation,
      updateMany: mocks.updateManyInvitations,
      deleteMany: mocks.deleteManyInvitations,
    },
    studentSurvey: { findUnique: mocks.findSurvey },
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
  deliverAccountInvitation,
  dispatchStagedAccountInvitation,
  enterDisplayedInvitation,
  inspectAccountInvitation,
  issueHistoryAccountInvitation,
  redeemAccountInvitation,
  sendInvitationVerification,
  stageAccountInvitation,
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
    mocks.lockCatalogue.mockResolvedValue(undefined);
    mocks.recordPublicSignupEmailConfirmation.mockResolvedValue(undefined);
    mocks.findFirstInvitation.mockResolvedValue(null);
    mocks.deleteManyInvitations.mockResolvedValue({ count: 1 });
    mocks.executeRaw.mockResolvedValue(1);
    mocks.queryRaw.mockResolvedValue([{ id: "viewer-1" }]);
    mocks.txFn.mockImplementation(async (cb: (tx: unknown) => Promise<unknown>) =>
      cb({
        registrationCode: { findUnique: mocks.findRegCode },
        accountInvitation: {
          findMany: mocks.findInvitations,
          findUnique: mocks.findInvitation,
          findFirst: mocks.findFirstInvitation,
          upsert: mocks.upsertInvitation,
          update: mocks.updateInvitation,
          updateMany: mocks.updateManyInvitations,
          deleteMany: mocks.deleteManyInvitations,
        },
        studentSurvey: { findUnique: mocks.findSurvey },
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
      createdCredentialsAt: new Date(),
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

  it("P1-1 rejects consumeInvitationLogin when createdCredentialsAt is null (established password-bearing account)", async () => {
    const verifiedAt = new Date("2026-01-01T00:00:00.000Z");
    const codeHash = hashCode("AB3D7");
    const establishedRow = {
      id: "inv-established",
      kind: "VIEWER",
      email: "established@example.test",
      source: {
        type: "viewer",
        id: "viewer-1",
        challenge: hashCode("4321"),
        verifiedAt: verifiedAt.toISOString(),
      },
      sourceKey: "viewer:established",
      codeHash,
      displayedCode: true,
      displayCodeNonce: 0,
      emailCodeHash: null,
      emailCodeExpiresAt: null,
      expiresAt: new Date(Date.now() + 600_000),
      accountId: "user-existing",
      sessionVersion: 2,
      attempts: 0,
      verifiedAt,
      createdCredentialsAt: null,
      completedAt: new Date(),
      completedUserId: "user-existing",
      loginUsedAt: null,
      receipt: null,
      emailLocale: "en",
      createdAt: new Date(),
    };
    const validProof = registrationCompletionProof(
      "invitation",
      `account:${establishedRow.id}`,
      codeHash,
      verifiedAt,
    );
    mocks.findInvitation.mockResolvedValue(establishedRow);

    await expect(
      consumeInvitationLogin(establishedRow.id, validProof),
    ).resolves.toBeNull();
    expect(mocks.txFn).not.toHaveBeenCalled();
  });

  it("#1014 rejects uncompleted attempt-exhausted invitations in inspectAccountInvitation and consumeInvitationLogin (preflight and locked tx) while preserving completed receipts", async () => {
    const verifiedAt = new Date("2026-01-01T00:00:00.000Z");
    const codeHash = hashCode("AB3D7");
    const exhaustedRow = {
      id: "inv-exhausted",
      kind: "VIEWER",
      email: "locked@example.test",
      source: {
        type: "viewer",
        id: "viewer-1",
        challenge: hashCode("4321"),
        verifiedAt: verifiedAt.toISOString(),
      },
      sourceKey: "viewer:exhausted",
      codeHash,
      displayedCode: true,
      displayCodeNonce: 0,
      emailCodeHash: null,
      emailCodeExpiresAt: null,
      expiresAt: new Date(Date.now() + 600_000),
      accountId: "user-1",
      sessionVersion: 2,
      attempts: 6,
      verifiedAt,
      completedAt: null,
      completedUserId: null,
      loginUsedAt: null,
      receipt: null,
      emailLocale: "en",
      createdAt: new Date(),
    };
    const validProof = registrationCompletionProof(
      "invitation",
      `account:${exhaustedRow.id}`,
      codeHash,
      verifiedAt,
    );
    mocks.findInvitation.mockResolvedValue(exhaustedRow);

    // Preflight rejects with ZERO transactions or locks.
    await expect(
      inspectAccountInvitation(fakeClient, {
        invitationId: exhaustedRow.id,
        proof: validProof,
        userId: "user-1",
      }),
    ).rejects.toThrow("INVITATION_INVALID");
    await expect(
      consumeInvitationLogin(exhaustedRow.id, validProof),
    ).resolves.toBeNull();
    expect(mocks.txFn).not.toHaveBeenCalled();
    expect(mocks.lockEntity).not.toHaveBeenCalled();

    // Locked-tx path also rejects when attempts hit MAX_ATTEMPTS between preflight and lock.
    mocks.findInvitation
      .mockResolvedValueOnce({ ...exhaustedRow, attempts: 5 })
      .mockResolvedValueOnce(exhaustedRow);
    await expect(
      inspectAccountInvitation(fakeClient, {
        invitationId: exhaustedRow.id,
        proof: validProof,
      }),
    ).rejects.toThrow("INVITATION_INVALID");
    expect(mocks.txFn).toHaveBeenCalledTimes(1);

    mocks.txFn.mockClear();
    // Locked-tx path also rejects if createdCredentialsAt is cleared/revoked or loginUsedAt is set between preflight and lock.
    mocks.findInvitation
      .mockResolvedValueOnce({
        ...exhaustedRow,
        completedAt: new Date(),
        createdCredentialsAt: new Date(),
      })
      .mockResolvedValueOnce({
        ...exhaustedRow,
        completedAt: new Date(),
        createdCredentialsAt: null,
      });
    await expect(
      consumeInvitationLogin(exhaustedRow.id, validProof),
    ).resolves.toBeNull();
    expect(mocks.txFn).toHaveBeenCalledTimes(1);
    expect(mocks.updateInvitation).not.toHaveBeenCalled();

    // Completed receipt recovery remains allowed even if attempts >= MAX_ATTEMPTS.
    const completedRow = {
      ...exhaustedRow,
      completedAt: new Date(),
      completedUserId: "user-1",
      receipt: { kind: "VIEWER", userId: "user-1", academicConfirmationRequired: false },
    };
    mocks.findInvitation.mockResolvedValue(completedRow);
    mocks.findUser.mockResolvedValue({
      id: "user-1",
      name: "Locked User",
      email: completedRow.email,
      passwordHash: "scrypt$hash",
      sessionVersion: 2,
      mergedIntoId: null,
      recoveryVoidedAt: null,
      twoFactorEnabled: false,
    });
    await expect(
      inspectAccountInvitation(fakeClient, {
        invitationId: completedRow.id,
        proof: validProof,
        userId: "user-1",
      }),
    ).resolves.toMatchObject({ completed: true, kind: "VIEWER" });
  });

  it("#1014 deliverAccountInvitation runs SMTP outside global locks, compensates conditionally on failure, and writes audit only after SMTP succeeds", async () => {
    const verifiedAt = new Date("2026-01-01T00:00:00.000Z");
    const expiresAt = new Date(Date.now() + 600_000);
    const challenge = hashCode("4321");
    mocks.findUser.mockResolvedValue(null);
    mocks.findViewer.mockResolvedValue({
      id: "viewer-1",
      email: "viewer@example.test",
      usedAt: null,
      codeHash: challenge,
      verifiedAt,
      codeExpiresAt: expiresAt,
      emailLocale: "en",
    });

    const events: string[] = [];
    let stagedRow: Record<string, unknown> | null = null;
    mocks.lockEntity.mockImplementation(async (_tx: unknown, key: string) => {
      events.push(`lock:${key}`);
    });
    mocks.lockUsernameNamespace.mockImplementation(async () => {
      events.push("lock:username-namespace");
    });
    mocks.findInvitation.mockResolvedValue(null);
    mocks.upsertInvitation.mockImplementation(
      async (args: { create: Record<string, unknown> }) => {
        stagedRow = {
          id: "inv-deliver-1",
          emailLocale: "en",
          completedAt: null,
          completedUserId: null,
          receipt: null,
          ...args.create,
        };
        events.push("stage-tx:upsert");
        return stagedRow;
      },
    );
    mocks.updateInvitation.mockImplementation(
      async (args: { data: Record<string, unknown> }) => {
        stagedRow = { ...stagedRow!, ...args.data };
        events.push("stage-tx:update");
        return stagedRow;
      },
    );
    mocks.txFn.mockImplementation(
      async (cb: (tx: unknown) => Promise<unknown>) => {
        const idx = mocks.txFn.mock.calls.length;
        events.push(`tx-${idx}:start`);
        const res = await cb({
          registrationCode: { findUnique: mocks.findRegCode },
          accountInvitation: {
            findUnique: mocks.findInvitation,
            findFirst: mocks.findFirstInvitation,
            upsert: mocks.upsertInvitation,
            update: mocks.updateInvitation,
            updateMany: mocks.updateManyInvitations,
            deleteMany: mocks.deleteManyInvitations,
          },
          auditLog: { create: mocks.createAudit },
          user: { findFirst: mocks.findUser, findUnique: mocks.findUser },
          viewerSignup: { findUnique: mocks.findViewer },
          $queryRaw: mocks.queryRaw,
        });
        events.push(`tx-${idx}:commit`);
        return res;
      },
    );
    mocks.deleteManyInvitations.mockImplementation(async () => {
      events.push("compensate:deleteMany");
      return { count: 1 };
    });
    mocks.emailSend.mockImplementationOnce(async () => {
      events.push("smtp:send-fail");
      throw new Error("SMTP timeout");
    });

    await expect(
      deliverAccountInvitation(fakeClient, {
        kind: "VIEWER",
        email: "viewer@example.test",
        sourceKey: "viewer:deliver-1",
        source: {
          type: "viewer",
          id: "viewer-1",
          challenge,
          verifiedAt: verifiedAt.toISOString(),
        },
      }),
    ).rejects.toThrow("SMTP timeout");

    // SMTP runs strictly after tx-1 commits; compensation takes ONLY invitation locks (no username-namespace)
    // and leaves ZERO phantom audit logs.
    expect(events).toEqual([
      "tx-1:start",
      "lock:username-namespace",
      "lock:account-invitation:viewer:deliver-1",
      "stage-tx:upsert",
      "stage-tx:update",
      "tx-1:commit",
      "smtp:send-fail",
      "tx-2:start",
      "lock:account-invitation:viewer:deliver-1",
      "lock:account-invitation-id:inv-deliver-1",
      "compensate:deleteMany",
      "tx-2:commit",
    ]);
    expect(mocks.createAudit).not.toHaveBeenCalled();
    const deleteCall = mocks.deleteManyInvitations.mock.calls[0]?.[0] as
      | { where: Record<string, unknown> }
      | undefined;
    expect(deleteCall?.where).toMatchObject({
      id: "inv-deliver-1",
      sourceKey: "viewer:deliver-1",
      verifiedAt: null,
      completedAt: null,
      loginUsedAt: null,
      attempts: 0,
      emailCodeHash: null,
    });

    // On SMTP success, audit log is recorded strictly AFTER emailSender.send resolves.
    const successOrder: string[] = [];
    mocks.emailSend.mockImplementationOnce(async () => {
      successOrder.push("smtp:send-ok");
    });
    mocks.createAudit.mockImplementationOnce(async () => {
      successOrder.push("audit:issue");
      return { id: "audit-issue-1" };
    });

    await expect(
      deliverAccountInvitation(fakeClient, {
        kind: "VIEWER",
        email: "viewer@example.test",
        sourceKey: "viewer:deliver-1",
        source: {
          type: "viewer",
          id: "viewer-1",
          challenge,
          verifiedAt: verifiedAt.toISOString(),
        },
      }),
    ).resolves.toEqual({ invitationId: "inv-deliver-1" });
    expect(successOrder).toEqual(["smtp:send-ok", "audit:issue"]);
  });

  it("#1014 deliverAccountInvitation preserves inline SMTP inside enclosing caller transactions", async () => {
    const verifiedAt = new Date("2026-01-01T00:00:00.000Z");
    const expiresAt = new Date(Date.now() + 600_000);
    const challenge = hashCode("4321");
    mocks.findUser.mockResolvedValue(null);
    mocks.findInvitation.mockResolvedValue(null);
    mocks.findViewer.mockResolvedValue({
      id: "viewer-1",
      email: "viewer@example.test",
      usedAt: null,
      codeHash: challenge,
      verifiedAt,
      codeExpiresAt: expiresAt,
      emailLocale: "en",
    });
    mocks.upsertInvitation.mockImplementation(
      async (args: { create: Record<string, unknown> }) => ({
        id: "inv-inline-1",
        emailLocale: "en",
        completedAt: null,
        completedUserId: null,
        receipt: null,
        ...args.create,
      }),
    );
    mocks.updateInvitation.mockImplementation(
      async (args: { data: Record<string, unknown> }) => ({
        id: "inv-inline-1",
        kind: "VIEWER",
        email: "viewer@example.test",
        source: {
          type: "viewer",
          id: "viewer-1",
          challenge,
          verifiedAt: verifiedAt.toISOString(),
        },
        sourceKey: "viewer:inline-1",
        codeHash: hashCode("9999"),
        displayedCode: false,
        displayCodeNonce: null,
        emailCodeHash: null,
        emailCodeExpiresAt: null,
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
        ...args.data,
      }),
    );
    mocks.emailSend.mockRejectedValueOnce(new Error("Inline SMTP fail"));

    // A TransactionDb client has no `$transaction` property.
    const enclosingTx = {
      registrationCode: { findUnique: mocks.findRegCode },
      accountInvitation: {
        findUnique: mocks.findInvitation,
        findFirst: mocks.findFirstInvitation,
        upsert: mocks.upsertInvitation,
        update: mocks.updateInvitation,
        updateMany: mocks.updateManyInvitations,
        deleteMany: mocks.deleteManyInvitations,
      },
      auditLog: { create: mocks.createAudit },
      user: { findFirst: mocks.findUser, findUnique: mocks.findUser },
      viewerSignup: { findUnique: mocks.findViewer },
      $queryRaw: mocks.queryRaw,
    } as unknown as DomainDb;

    await expect(
      deliverAccountInvitation(enclosingTx, {
        kind: "VIEWER",
        email: "viewer@example.test",
        sourceKey: "viewer:inline-1",
        source: {
          type: "viewer",
          id: "viewer-1",
          challenge,
          verifiedAt: verifiedAt.toISOString(),
        },
      }),
    ).rejects.toThrow("Inline SMTP fail");
    // No separate compensation deleteMany — caller's transaction rolls back inline.
    expect(mocks.deleteManyInvitations).not.toHaveBeenCalled();
  });

  it("#1014 issueHistoryAccountInvitation releases global locks before SMTP and compensates on failure", async () => {
    const verifiedAt = new Date("2026-01-01T00:00:00.000Z");
    const setupCodeHash = hashCode("4321");
    const tokenHash = "h".repeat(64);
    const completionProof = registrationCompletionProof(
      "history",
      tokenHash,
      setupCodeHash,
      verifiedAt,
    );
    const historyInvite = {
      tokenHash,
      email: "alumni@example.test",
      expiresAt: new Date(Date.now() + 86_400_000),
      setupCodeHash,
      setupCodeExpiresAt: new Date(Date.now() + 600_000),
      setupVerifiedAt: verifiedAt,
      emailLocale: "en",
    };
    mocks.setupInvitation.mockResolvedValue({
      kind: "LEGACY",
      invite: historyInvite,
      record: { englishName: "Alumni" },
    });
    mocks.findUser.mockResolvedValue(null);
    mocks.findInvitation.mockResolvedValue(null);
    mocks.upsertInvitation.mockImplementation(
      async (args: { create: Record<string, unknown> }) => ({
        id: "inv-hist-1",
        emailLocale: "en",
        completedAt: null,
        completedUserId: null,
        receipt: null,
        ...args.create,
      }),
    );
    mocks.updateInvitation.mockImplementation(
      async (args: { data: Record<string, unknown> }) => ({
        id: "inv-hist-1",
        kind: "HISTORY",
        email: historyInvite.email,
        source: {
          type: "history",
          tokenHash,
          challenge: setupCodeHash,
          verifiedAt: verifiedAt.toISOString(),
        },
        sourceKey: `history:${tokenHash}:${setupCodeHash}`,
        codeHash: hashCode("7777"),
        displayedCode: false,
        displayCodeNonce: null,
        emailCodeHash: null,
        emailCodeExpiresAt: null,
        expiresAt: historyInvite.setupCodeExpiresAt,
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
        ...args.data,
      }),
    );

    const events: string[] = [];
    mocks.txFn.mockImplementation(
      async (cb: (tx: unknown) => Promise<unknown>) => {
        const idx = mocks.txFn.mock.calls.length;
        events.push(`tx-${idx}:start`);
        const res = await cb({
          registrationCode: { findUnique: mocks.findRegCode },
          accountInvitation: {
            findUnique: mocks.findInvitation,
            findFirst: mocks.findFirstInvitation,
            upsert: mocks.upsertInvitation,
            update: mocks.updateInvitation,
            updateMany: mocks.updateManyInvitations,
            deleteMany: mocks.deleteManyInvitations,
          },
          auditLog: { create: mocks.createAudit },
          user: { findFirst: mocks.findUser, findUnique: mocks.findUser },
          $queryRaw: mocks.queryRaw,
        });
        events.push(`tx-${idx}:commit`);
        return res;
      },
    );
    mocks.emailSend.mockImplementationOnce(async () => {
      events.push("smtp:send");
      throw new Error("History SMTP down");
    });

    await expect(
      issueHistoryAccountInvitation(
        fakeClient,
        {
          token: "a".repeat(64),
          email: historyInvite.email,
          completionProof,
        },
        false,
      ),
    ).rejects.toThrow("History SMTP down");

    expect(events).toEqual([
      "tx-1:start",
      "tx-1:commit",
      "smtp:send",
      "tx-2:start",
      "tx-2:commit",
    ]);
    expect(mocks.deleteManyInvitations).toHaveBeenCalledTimes(1);
    expect(mocks.createAudit).not.toHaveBeenCalled();
  });

  it("#1014 deliverAccountInvitation refreshes an expired displayed envelope while source is valid and keeps attempt-exhausted envelopes locked", async () => {
    const tokenHash = "s".repeat(64);
    const sourceKey = `tutee:${"survey-1"}:${tokenHash}`;
    const validSurveyRow = {
      id: "survey-1",
      email: "student@example.test",
      tokenHash,
      expiresAt: new Date(Date.now() + 20 * 60 * 60_000),
      verificationDueAt: null,
      emailLocale: "en",
    };
    mocks.findUser.mockResolvedValue(null);
    mocks.findRegCode.mockResolvedValue(null);
    mocks.findFirstInvitation.mockResolvedValue(null);
    mocks.findSurvey.mockResolvedValue({ email: validSurveyRow.email });
    mocks.validSurvey.mockResolvedValue(validSurveyRow);

    const expiredPrior = {
      id: "inv-disp-1",
      kind: "TUTEE",
      email: validSurveyRow.email,
      source: { type: "tutee" as const, tokenHash },
      sourceKey,
      codeHash: hashCode("OLD12"),
      displayedCode: true,
      displayCodeNonce: 2,
      emailCodeHash: null,
      emailCodeExpiresAt: null,
      expiresAt: new Date(Date.now() - 60_000),
      accountId: null,
      sessionVersion: null,
      attempts: 2,
      verifiedAt: new Date(Date.now() - 20 * 60_000),
      completedAt: null,
      completedUserId: null,
      loginUsedAt: null,
      receipt: null,
      emailLocale: "en",
      createdAt: new Date(Date.now() - 20 * 60_000),
    };
    mocks.findInvitation.mockResolvedValue(expiredPrior);
    const saved: {
      row: (typeof expiredPrior & Record<string, unknown>) | null;
    } = { row: null };
    mocks.upsertInvitation.mockImplementation(
      async (args: { update: Record<string, unknown> }) => {
        saved.row = { ...expiredPrior, ...args.update };
        return saved.row;
      },
    );
    mocks.updateInvitation.mockImplementation(
      async (args: { data: Record<string, unknown> }) => {
        saved.row = { ...saved.row!, ...args.data };
        return saved.row;
      },
    );

    const refreshed = await deliverAccountInvitation(fakeClient, {
      display: true,
      kind: "TUTEE",
      email: validSurveyRow.email,
      sourceKey,
      source: { type: "tutee", tokenHash },
    });

    expect(mocks.upsertInvitation).toHaveBeenCalledTimes(1);
    expect(refreshed.invitationId).toBe(expiredPrior.id);
    expect(refreshed.code).toMatch(/^[0-9A-Z]{5}$/);
    expect(refreshed.code).not.toBe("OLD12");
    expect(saved.row?.displayCodeNonce).toBeGreaterThan(
      expiredPrior.displayCodeNonce,
    );
    expect(saved.row?.expiresAt.getTime()).toBeGreaterThan(Date.now());
    expect(refreshed.proof).toMatch(/^[a-f0-9]{64}$/);
    expect(mocks.emailSend).not.toHaveBeenCalled();

    // Exhausted displayed envelope (`attempts >= MAX_ATTEMPTS`) stays permanently locked even if expired.
    mocks.upsertInvitation.mockClear();
    mocks.findInvitation.mockResolvedValue({
      ...expiredPrior,
      attempts: 6,
    });
    await expect(
      deliverAccountInvitation(fakeClient, {
        display: true,
        kind: "TUTEE",
        email: validSurveyRow.email,
        sourceKey,
        source: { type: "tutee", tokenHash },
      }),
    ).rejects.toThrow("INVITATION_INVALID");
    expect(mocks.upsertInvitation).not.toHaveBeenCalled();
  });

  it("#1014 concurrent deliverAccountInvitation during in-flight failing SMTP awaits delivery failure instead of returning false success", async () => {
    const verifiedAt = new Date("2026-01-01T00:00:00.000Z");
    const expiresAt = new Date(Date.now() + 600_000);
    const challenge = hashCode("4321");
    const sourceKey = "viewer:concurrent-inflight";
    mocks.findUser.mockResolvedValue(null);
    mocks.findViewer.mockResolvedValue({
      id: "viewer-1",
      email: "viewer@example.test",
      usedAt: null,
      codeHash: challenge,
      verifiedAt,
      codeExpiresAt: expiresAt,
      emailLocale: "en",
    });

    let liveRow: Record<string, unknown> | null = null;
    let req2Inspected!: () => void;
    const req2InspectedPromise = new Promise<void>((res) => {
      req2Inspected = res;
    });
    let findCalls = 0;
    mocks.findInvitation.mockImplementation(async () => {
      findCalls++;
      if (findCalls === 2) req2Inspected();
      return liveRow ? { ...liveRow } : null;
    });
    mocks.upsertInvitation.mockImplementation(
      async (args: { create: Record<string, unknown> }) => {
        liveRow = {
          id: "inv-inflight-1",
          emailLocale: "en",
          completedAt: null,
          completedUserId: null,
          receipt: null,
          ...args.create,
        };
        return { ...liveRow };
      },
    );
    mocks.updateInvitation.mockImplementation(
      async (args: { data: Record<string, unknown> }) => {
        liveRow = { ...liveRow!, ...args.data };
        return { ...liveRow };
      },
    );
    mocks.deleteManyInvitations.mockImplementation(async () => {
      liveRow = null;
      return { count: 1 };
    });

    let rejectSmtp!: (err: Error) => void;
    let smtpStarted!: () => void;
    const smtpStartedPromise = new Promise<void>((res) => {
      smtpStarted = res;
    });
    mocks.emailSend.mockImplementationOnce(
      () =>
        new Promise<void>((_res, rej) => {
          rejectSmtp = rej;
          smtpStarted();
        }),
    );

    const payload = {
      kind: "VIEWER",
      email: "viewer@example.test",
      sourceKey,
      source: {
        type: "viewer" as const,
        id: "viewer-1",
        challenge,
        verifiedAt: verifiedAt.toISOString(),
      },
    };

    const req1 = deliverAccountInvitation(fakeClient, payload);
    await smtpStartedPromise;

    // Request 2 arrives within the 60s reuse window while Request 1's SMTP is still pending.
    const req2 = deliverAccountInvitation(fakeClient, payload);
    await req2InspectedPromise;
    // Allow Request 2 to finish its staging tx and attach to Request 1's in-flight delivery handle.
    await new Promise<void>((resolve) => setTimeout(resolve, 0));

    // Request 1's SMTP now fails and compensates; BOTH req1 and req2 must reject!
    rejectSmtp(new Error("SMTP transport dropped"));
    await expect(req1).rejects.toThrow("SMTP transport dropped");
    await expect(req2).rejects.toThrow("SMTP transport dropped");
    expect(mocks.emailSend).toHaveBeenCalledTimes(1);
    expect(liveRow).toBeNull();
  });

  it("#1014 dispatchStagedAccountInvitation invokes onSendCompensated ONLY when AccountInvitation compensation actually matched", async () => {
    const verifiedAt = new Date("2026-01-01T00:00:00.000Z");
    const expiresAt = new Date(Date.now() + 600_000);
    const challenge = hashCode("4321");
    mocks.findUser.mockResolvedValue(null);
    mocks.findInvitation.mockResolvedValue(null);
    mocks.findViewer.mockResolvedValue({
      id: "viewer-1",
      email: "viewer@example.test",
      usedAt: null,
      codeHash: challenge,
      verifiedAt,
      codeExpiresAt: expiresAt,
      emailLocale: "en",
    });
    let stagedRow: Record<string, unknown> | null = null;
    mocks.upsertInvitation.mockImplementation(
      async (args: { create: Record<string, unknown> }) => {
        stagedRow = {
          id: "inv-comp-guard",
          emailLocale: "en",
          completedAt: null,
          completedUserId: null,
          receipt: null,
          ...args.create,
        };
        return { ...stagedRow };
      },
    );
    mocks.updateInvitation.mockImplementation(
      async (args: { data: Record<string, unknown> }) => {
        stagedRow = { ...stagedRow!, ...args.data };
        return { ...stagedRow };
      },
    );

    const txClient = {
      registrationCode: { findUnique: mocks.findRegCode },
      accountInvitation: {
        findUnique: mocks.findInvitation,
        findFirst: mocks.findFirstInvitation,
        upsert: mocks.upsertInvitation,
        update: mocks.updateInvitation,
        updateMany: mocks.updateManyInvitations,
        deleteMany: mocks.deleteManyInvitations,
      },
      auditLog: { create: mocks.createAudit },
      user: { findFirst: mocks.findUser, findUnique: mocks.findUser },
      viewerSignup: { findUnique: mocks.findViewer },
      $queryRaw: mocks.queryRaw,
    } as unknown as Parameters<typeof stageAccountInvitation>[0];

    // Case 1: Concurrent guess incremented attempts so deleteMany matches 0 rows -> onSendCompensated MUST NOT run.
    const staged1 = await stageAccountInvitation(
      txClient,
      {
        kind: "VIEWER",
        email: "viewer@example.test",
        sourceKey: "viewer:comp-guard-1",
        source: {
          type: "viewer",
          id: "viewer-1",
          challenge,
          verifiedAt: verifiedAt.toISOString(),
        },
      },
      { deferSend: true },
    );
    mocks.emailSend.mockRejectedValueOnce(new Error("SMTP timed out after delivery"));
    mocks.deleteManyInvitations.mockResolvedValueOnce({ count: 0 });
    const onCompensated1 = vi.fn(async () => undefined);
    await expect(
      dispatchStagedAccountInvitation(fakeClient, staged1, {
        onSendCompensated: onCompensated1,
      }),
    ).rejects.toThrow("SMTP timed out after delivery");
    expect(onCompensated1).not.toHaveBeenCalled();

    // Case 2: Post-SMTP audit insert fails -> onSendCompensated MUST NOT run.
    const staged2 = await stageAccountInvitation(
      txClient,
      {
        kind: "VIEWER",
        email: "viewer@example.test",
        sourceKey: "viewer:comp-guard-2",
        source: {
          type: "viewer",
          id: "viewer-1",
          challenge,
          verifiedAt: verifiedAt.toISOString(),
        },
      },
      { deferSend: true },
    );
    mocks.emailSend.mockResolvedValueOnce(undefined);
    mocks.createAudit.mockRejectedValueOnce(new Error("Audit insert failed"));
    const onCompensated2 = vi.fn(async () => undefined);
    await expect(
      dispatchStagedAccountInvitation(fakeClient, staged2, {
        onSendCompensated: onCompensated2,
      }),
    ).rejects.toThrow("Audit insert failed");
    expect(onCompensated2).not.toHaveBeenCalled();
  });
});
