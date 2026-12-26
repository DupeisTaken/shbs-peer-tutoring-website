import { beforeEach, describe, expect, it, vi } from "vitest";
import type { EmailMessage } from "~/server/email/sender";
import { hashPasswordForTest } from "~/test/password-fixture";
import { resetRateLimitsForTest } from "~/server/rate-limit";

const mocks = vi.hoisted(() => ({
  send: vi.fn<(message: EmailMessage) => Promise<void>>(),
  deliveryAvailable: true,
  email2faEnabled: true,
  lockEntity: vi.fn(),
  lockAccountProfile: vi.fn(),
  lockUsernameNamespace: vi.fn(),
}));

vi.mock("~/server/auth", () => ({ auth: async () => null }));
vi.mock("~/server/email/sender", () => ({
  emailSender: { send: mocks.send },
  isEmailDeliveryAvailable: () => mocks.deliveryAvailable,
}));
vi.mock("~/server/program/features", () => ({
  getFeatures: async () => ({ EMAIL_2FA: mocks.email2faEnabled }),
}));
vi.mock("~/server/account-profile", () => ({
  lockAccountProfile: mocks.lockAccountProfile,
  updateAccountProfile: vi.fn(),
}));
vi.mock("~/server/auth/username-namespace", () => ({
  lockUsernameNamespace: mocks.lockUsernameNamespace,
}));
vi.mock("~/server/transactions", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    lockEntity: mocks.lockEntity,
    inTransaction: async (db: unknown, fn: (tx: unknown) => Promise<unknown>) =>
      fn(db),
  };
});

import { createCallerFactory } from "~/server/api/trpc";
import { accountRouter } from "./account";
import { securityStepUpScope } from "~/server/auth/step-up";
import { hashCode } from "~/server/auth/registration";

const createCaller = createCallerFactory(accountRouter);
const PASSWORD = "AccountSecurity99!";
const PASSWORD_HASH = hashPasswordForTest(PASSWORD);

interface CodeRow {
  id: string;
  userId: string;
  purpose: string;
  targetEmail: string | null;
  codeHash: string;
  expiresAt: Date;
  consumedAt: Date | null;
  attempts: number;
  createdAt: Date;
}

function makeFakeDb(userOverrides?: Partial<{
  twoFactorEnabled: boolean;
  sessionVersion: number;
}>) {
  const user = {
    id: "user-sec-1",
    name: "Security Tester",
    username: "sectester",
    email: "primary@example.test",
    emailLocale: "en",
    passwordHash: PASSWORD_HASH,
    emailVerifiedAt: new Date("2026-01-01T00:00:00Z"),
    mustChangePassword: false,
    twoFactorEnabled: userOverrides?.twoFactorEnabled ?? true,
    sessionVersion: userOverrides?.sessionVersion ?? 3,
    historyAccessRevision: 0,
    sessionRevokedAt: null as Date | null,
    suspendedAt: null,
    mergedIntoId: null,
    recoveryVoidedAt: null,
    tutorId: null,
    studentId: null,
  };
  const codes: CodeRow[] = [];
  const audits: Array<Record<string, unknown>> = [];
  const accountEmails: Array<{ email: string; userId: string; verifiedAt: Date | null }> = [
    { email: "primary@example.test", userId: user.id, verifiedAt: new Date("2026-01-01T00:00:00Z") },
    { email: "secondary@example.test", userId: user.id, verifiedAt: new Date("2026-01-02T00:00:00Z") },
  ];
  let seq = 0;

  const db = {
    user: {
      findUnique: vi.fn(async () => ({ ...user })),
      findUniqueOrThrow: vi.fn(async () => ({ ...user })),
      update: vi.fn(async (args: { data: Record<string, unknown> }) => {
        Object.assign(user, args.data);
        if ("twoFactorEnabled" in args.data || "sessionRevokedAt" in args.data) {
          user.sessionVersion += 1;
        }
        return { ...user };
      }),
    },
    programSettings: {
      findUnique: vi.fn(async () => ({ secondaryEmailBindingEnabled: true })),
    },
    accountEmail: {
      findUnique: vi.fn(async (args: { where: { email: string } }) =>
        accountEmails.find((e) => e.email === args.where.email) ?? null,
      ),
      findMany: vi.fn(async () => accountEmails),
      delete: vi.fn(async (args: { where: { email: string } }) => {
        const idx = accountEmails.findIndex((e) => e.email === args.where.email);
        if (idx >= 0) accountEmails.splice(idx, 1);
      }),
    },
    tutor: { findFirst: vi.fn(async () => null), update: vi.fn() },
    tutee: { findFirst: vi.fn(async () => null), update: vi.fn() },
    passwordResetToken: { updateMany: vi.fn(async () => ({ count: 0 })) },
    emailVerificationCode: {
      findFirst: vi.fn(async (args: { where: Record<string, unknown> }) => {
        return (
          codes.find((c) => {
            if (args.where.userId && c.userId !== args.where.userId) return false;
            if (args.where.purpose && c.purpose !== args.where.purpose) return false;
            if (args.where.consumedAt === null && c.consumedAt !== null) return false;
            if (typeof args.where.targetEmail === "string" && c.targetEmail !== args.where.targetEmail) return false;
            if (
              args.where.targetEmail &&
              typeof args.where.targetEmail === "object" &&
              "startsWith" in args.where.targetEmail
            ) {
              const prefix = (args.where.targetEmail as { startsWith: string }).startsWith;
              if (!c.targetEmail?.startsWith(prefix)) return false;
            }
            if (
              args.where.createdAt &&
              typeof args.where.createdAt === "object" &&
              "gt" in args.where.createdAt
            ) {
              const gt = (args.where.createdAt as { gt: Date }).gt;
              if (!(c.createdAt > gt)) return false;
            }
            return true;
          }) ?? null
        );
      }),
      findMany: vi.fn(async () => []),
      findUnique: vi.fn(async (args: { where: { id: string } }) =>
        codes.find((c) => c.id === args.where.id) ?? null,
      ),
      deleteMany: vi.fn(async (args: { where: Record<string, unknown> }) => {
        let count = 0;
        for (let i = codes.length - 1; i >= 0; i--) {
          const c = codes[i]!;
          const matchPrefix =
            args.where.targetEmail &&
            typeof args.where.targetEmail === "object" &&
            "startsWith" in args.where.targetEmail
              ? c.targetEmail?.startsWith(
                  (args.where.targetEmail as { startsWith: string }).startsWith,
                )
              : true;
          if (
            (!args.where.id || c.id === args.where.id) &&
            (!args.where.userId || c.userId === args.where.userId) &&
            (!args.where.purpose || c.purpose === args.where.purpose) &&
            (args.where.consumedAt !== null || c.consumedAt === null) &&
            matchPrefix
          ) {
            codes.splice(i, 1);
            count++;
          }
        }
        return { count };
      }),
      create: vi.fn(async (args: { data: Partial<CodeRow> }) => {
        const row: CodeRow = {
          id: `code-${++seq}`,
          userId: args.data.userId!,
          purpose: args.data.purpose ?? "PASSWORD_CHANGE",
          targetEmail: args.data.targetEmail ?? null,
          codeHash: args.data.codeHash!,
          expiresAt: args.data.expiresAt!,
          consumedAt: null,
          attempts: 0,
          createdAt: new Date(),
        };
        codes.push(row);
        return row;
      }),
      update: vi.fn(async (args: { where: { id: string }; data: Record<string, unknown> }) => {
        const row = codes.find((c) => c.id === args.where.id)!;
        if (args.data.attempts && typeof args.data.attempts === "object" && "increment" in args.data.attempts) {
          row.attempts += (args.data.attempts as { increment: number }).increment;
        }
        if ("consumedAt" in args.data) row.consumedAt = args.data.consumedAt as Date;
        return row;
      }),
      updateMany: vi.fn(async (args: { where: Record<string, unknown>; data: { consumedAt?: Date } }) => {
        let count = 0;
        for (const c of codes) {
          if (args.where.userId && c.userId !== args.where.userId) continue;
          if (args.where.consumedAt === null && c.consumedAt !== null) continue;
          if (typeof args.where.purpose === "string" && c.purpose !== args.where.purpose) continue;
          if (
            args.where.purpose &&
            typeof args.where.purpose === "object" &&
            "in" in args.where.purpose &&
            !(args.where.purpose as { in: string[] }).in.includes(c.purpose)
          ) {
            continue;
          }
          if (args.data.consumedAt) c.consumedAt = args.data.consumedAt;
          count++;
        }
        return { count };
      }),
    },
    auditLog: {
      create: vi.fn(async (args: { data: Record<string, unknown> }) => {
        audits.push(args.data);
        return { id: `audit-${audits.length}` };
      }),
    },
    $executeRaw: vi.fn(async () => 1),
    $queryRaw: vi.fn(async (_sql: TemplateStringsArray, userIdArg: string, scopeArg: string) => {
      const matching = codes
        .filter(
          (c) =>
            c.userId === userIdArg &&
            c.purpose === "PASSWORD_CHANGE" &&
            c.targetEmail === scopeArg &&
            c.consumedAt === null,
        )
        .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
      return matching[0] ? [{ id: matching[0].id }] : [];
    }),
  };

  const caller = createCaller({
    db: db as never,
    headers: new Headers(),
    session: {
      user: { id: user.id, email: user.email, name: user.name },
      role: "TUTOR",
      tutorId: null,
      expires: "2099-01-01",
    },
  });

  return { db, user, codes, audits, caller };
}

beforeEach(() => {
  vi.clearAllMocks();
  resetRateLimitsForTest();
  mocks.deliveryAvailable = true;
  mocks.email2faEnabled = true;
  mocks.send.mockResolvedValue(undefined);
});

describe("P1-2 existing-factor step-up for security settings & P2-1 session revocation", () => {
  it("requires step-up code bound to (userId, operation, sessionVersion) to disable 2FA, fails closed on SMTP outage, and revokes LOGIN_2FA codes", async () => {
    const { caller, user, codes } = makeFakeDb({ twoFactorEnabled: true, sessionVersion: 3 });
    codes.push({
      id: "pending-login-2fa",
      userId: user.id,
      purpose: "LOGIN_2FA",
      targetEmail: null,
      codeHash: hashCode("123456"),
      expiresAt: new Date(Date.now() + 60_000),
      consumedAt: null,
      attempts: 0,
      createdAt: new Date(),
    });

    // Missing step-up code is rejected.
    await expect(
      caller.setTwoFactorEnabled({ enabled: false, currentPassword: PASSWORD }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    // Request step-up code for a DIFFERENT operation -> cannot disable 2FA.
    await caller.requestSecurityStepUpCode({
      operation: "request_email_change",
      currentPassword: PASSWORD,
    });
    const wrongOpCode = mocks.send.mock.calls.at(-1)![0].presentation!.code!;
    expect(wrongOpCode).toMatch(/^[0-9]{6}$/);
    expect(mocks.send.mock.calls.at(-1)![0].to).toBe("primary@example.test");
    await expect(
      caller.setTwoFactorEnabled({
        enabled: false,
        currentPassword: PASSWORD,
        stepUpCode: wrongOpCode,
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    // Request step-up code for disable_2fa.
    await caller.requestSecurityStepUpCode({
      operation: "disable_2fa",
      currentPassword: PASSWORD,
    });
    const disableCode = mocks.send.mock.calls.at(-1)![0].presentation!.code!;

    // No silent SMTP-outage downgrade.
    mocks.deliveryAvailable = false;
    await expect(
      caller.setTwoFactorEnabled({
        enabled: false,
        currentPassword: PASSWORD,
        stepUpCode: disableCode,
      }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    expect(user.twoFactorEnabled).toBe(true);
    mocks.deliveryAvailable = true;

    // SessionVersion bump invalidates earlier step-up code.
    user.sessionVersion = 4;
    await expect(
      caller.setTwoFactorEnabled({
        enabled: false,
        currentPassword: PASSWORD,
        stepUpCode: disableCode,
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    // Fresh code at current sessionVersion succeeds, disables 2FA, and revokes LOGIN_2FA codes.
    await caller.requestSecurityStepUpCode({
      operation: "disable_2fa",
      currentPassword: PASSWORD,
    });
    const freshCode = mocks.send.mock.calls.at(-1)![0].presentation!.code!;
    await expect(
      caller.setTwoFactorEnabled({
        enabled: false,
        currentPassword: PASSWORD,
        stepUpCode: freshCode,
      }),
    ).resolves.toEqual({ ok: true, enabled: false });
    expect(user.twoFactorEnabled).toBe(false);
    expect(codes.find((c) => c.id === "pending-login-2fa")?.consumedAt).toBeInstanceOf(Date);
  });

  it("enforces step-up for requestEmailChange, requestSecondaryEmail, and manageSecondaryEmail when 2FA is on, and preserves flows when 2FA is off", async () => {
    const { caller, user } = makeFakeDb({ twoFactorEnabled: true, sessionVersion: 2 });

    // All three email mutations reject without stepUpCode when 2FA is enabled.
    await expect(
      caller.requestEmailChange({
        email: "newprimary@example.test",
        currentPassword: PASSWORD,
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(
      caller.requestSecondaryEmail({
        email: "newsec@example.test",
        currentPassword: PASSWORD,
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(
      caller.manageSecondaryEmail({
        email: "secondary@example.test",
        currentPassword: PASSWORD,
        action: "remove",
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    // With matching step-up code, each succeeds.
    await caller.requestSecurityStepUpCode({
      operation: "request_email_change",
      currentPassword: PASSWORD,
    });
    const emailChangeCode = mocks.send.mock.calls.at(-1)![0].presentation!.code!;
    await expect(
      caller.requestEmailChange({
        email: "newprimary@example.test",
        currentPassword: PASSWORD,
        stepUpCode: emailChangeCode,
      }),
    ).resolves.toEqual({ ok: true });

    // Single-use: replaying the consumed code fails.
    await expect(
      caller.requestEmailChange({
        email: "another@example.test",
        currentPassword: PASSWORD,
        stepUpCode: emailChangeCode,
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    await caller.requestSecurityStepUpCode({
      operation: "manage_secondary_email",
      currentPassword: PASSWORD,
    });
    const manageCode = mocks.send.mock.calls.at(-1)![0].presentation!.code!;
    await expect(
      caller.manageSecondaryEmail({
        email: "secondary@example.test",
        currentPassword: PASSWORD,
        action: "remove",
        stepUpCode: manageCode,
      }),
    ).resolves.toEqual({ ok: true });

    // When 2FA is off, existing password-only flows still work seamlessly.
    user.twoFactorEnabled = false;
    await expect(
      caller.requestSecondaryEmail({
        email: "newsec2@example.test",
        currentPassword: PASSWORD,
      }),
    ).resolves.toEqual({ ok: true });
  });

  it("P2-1 account.revokeAllSessions stamps sessionRevokedAt, revokes codes, and records an AuditLog entry", async () => {
    const { caller, user, codes, audits } = makeFakeDb({
      twoFactorEnabled: true,
      sessionVersion: 5,
    });
    codes.push({
      id: "step-up-row",
      userId: user.id,
      purpose: "PASSWORD_CHANGE",
      targetEmail: securityStepUpScope("disable_2fa", 5),
      codeHash: hashCode("654321"),
      expiresAt: new Date(Date.now() + 60_000),
      consumedAt: null,
      attempts: 0,
      createdAt: new Date(),
    });

    const res = await caller.revokeAllSessions();
    expect(res.ok).toBe(true);
    expect(res.revokedAt).toBeInstanceOf(Date);
    expect(user.sessionRevokedAt).toBeInstanceOf(Date);
    expect(user.sessionVersion).toBe(6);
    expect(codes[0]?.consumedAt).toBeInstanceOf(Date);
    expect(audits).toContainEqual(
      expect.objectContaining({
        userId: user.id,
        operation: "account.revokeAllSessions",
        entity: "User",
        entityId: user.id,
      }),
    );
  });
});
