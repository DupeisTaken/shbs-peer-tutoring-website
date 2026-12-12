import { randomUUID } from "node:crypto";
import type { Session } from "next-auth";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type * as TransactionsModule from "~/server/transactions";
import { resetRateLimitsForTest } from "~/server/rate-limit";

const mocks = vi.hoisted(() => ({
  events: [] as string[],
  findFirstUser: vi.fn(),
  findUniqueUser: vi.fn(),
  findUniqueOrThrowUser: vi.fn(),
  updateTutor: vi.fn(),
  auditCreate: vi.fn(),
  verifyPasswordAsync: vi.fn(),
  verifyPassword: vi.fn(),
  issueStepUpCode: vi.fn(),
  verifyStepUpCode: vi.fn(),
  changeVerifiedPassword: vi.fn(),
  getFeatures: vi.fn(),
  isEmailDeliveryAvailable: vi.fn(),
  lockEntity: vi.fn(),
  lockAccountProfile: vi.fn(),
  lockUsernameNamespace: vi.fn(),
  updateAccountProfile: vi.fn(),
}));

vi.mock("~/server/auth", () => ({ auth: async () => null }));
vi.mock("~/server/db", () => ({
  db: {
    user: {
      findFirst: mocks.findFirstUser,
      findUnique: mocks.findUniqueUser,
      findUniqueOrThrow: mocks.findUniqueOrThrowUser,
    },
    tutor: {
      update: mocks.updateTutor,
    },
    auditLog: { create: mocks.auditCreate },
    $executeRaw: vi.fn(),
    $queryRaw: vi.fn(),
  },
}));
vi.mock("~/server/auth/password", () => ({
  verifyPassword: mocks.verifyPassword,
  verifyPasswordAsync: mocks.verifyPasswordAsync,
}));
vi.mock("~/server/auth/step-up", () => ({
  issueStepUpCode: mocks.issueStepUpCode,
  verifyStepUpCode: mocks.verifyStepUpCode,
}));
vi.mock("~/server/auth/session-version", () => ({
  changeVerifiedPassword: mocks.changeVerifiedPassword,
}));
vi.mock("~/server/program/features", () => ({
  getFeatures: mocks.getFeatures,
  assertFeatureEnabled: vi.fn(),
}));
vi.mock("~/server/email/sender", () => ({
  isEmailDeliveryAvailable: mocks.isEmailDeliveryAvailable,
  emailSender: { send: vi.fn() },
}));
vi.mock("~/server/transactions", async (importOriginal) => {
  const actual = await importOriginal<typeof TransactionsModule>();
  return {
    ...actual,
    lockEntity: async (...args: unknown[]) => {
      mocks.events.push(`lockEntity:${String(args[1])}`);
      await Promise.resolve(mocks.lockEntity(...args));
    },
  };
});
vi.mock("~/server/account-profile", () => ({
  lockAccountProfile: async (...args: unknown[]) => {
    mocks.events.push(`lockAccountProfile:${String(args[1])}`);
    await Promise.resolve(mocks.lockAccountProfile(...args));
  },
  updateAccountProfile: mocks.updateAccountProfile,
}));
vi.mock("~/server/auth/username-namespace", () => ({
  lockUsernameNamespace: mocks.lockUsernameNamespace,
}));
vi.mock("~/server/auth/username", () => ({
  lockUsernameNamespace: mocks.lockUsernameNamespace,
  ensureUserUsername: vi.fn(),
}));

import { db } from "~/server/db";
import { createTRPCRouter } from "~/server/api/trpc";
import { tutorRouter } from "./tutor";

const router = createTRPCRouter({ tutor: tutorRouter });
const historyAccessRevision = 3;

const baseUser = (overrides: Record<string, unknown> = {}) => ({
  id: "tutor-user-1",
  role: "TUTOR" as const,
  tutorId: "tutor-1",
  email: "self@example.test",
  passwordHash: "scrypt$stored-hash",
  name: "Tutor Self",
  historyAccessRevision,
  mergedIntoId: null,
  recoveryVoidedAt: null,
  suspendedAt: null,
  mustChangePassword: false,
  emailVerifiedAt: new Date("2026-01-01T00:00:00Z"),
  schoolDeparture: null,
  ...overrides,
});

const caller = (userId = "tutor-user-1") =>
  router.createCaller({
    db,
    headers: new Headers(),
    session: {
      user: { id: userId },
      role: "TUTOR" as Session["role"],
      tutorId: "tutor-1",
      historyAccessRevision,
      expires: "2099-01-01",
    },
  });

describe("tutor router security guards (#1051, #1052, #1061)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.events.length = 0;
    resetRateLimitsForTest();
    mocks.findUniqueUser.mockResolvedValue(baseUser());
    mocks.findUniqueOrThrowUser.mockResolvedValue(baseUser());
    mocks.verifyPasswordAsync.mockResolvedValue(true);
    mocks.getFeatures.mockResolvedValue({ EMAIL_2FA: true });
    mocks.isEmailDeliveryAvailable.mockReturnValue(true);
    mocks.issueStepUpCode.mockResolvedValue({ email: "self@example.test" });
    mocks.verifyStepUpCode.mockResolvedValue({ ok: true });
    mocks.changeVerifiedPassword.mockResolvedValue(undefined);
  });

  it("#1051: tutor.updateProfile returns identical BAD_REQUEST for registered and unregistered emails without querying other accounts", async () => {
    const api = caller();

    await expect(
      api.tutor.updateProfile({ email: "alice@example.test" }),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message:
        "Verify the new email using account email settings before changing it.",
    });

    await expect(
      api.tutor.updateProfile({ email: "unused@example.test" }),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message:
        "Verify the new email using account email settings before changing it.",
    });

    // Zero lookups against other users' emails.
    expect(mocks.findFirstUser).not.toHaveBeenCalled();

    // Caller's own email (case-insensitive) is accepted as a no-op.
    await expect(
      api.tutor.updateProfile({ email: "SELF@EXAMPLE.TEST" }),
    ).resolves.toEqual({ ok: true });
  });

  it("#1052 & #1061: tutor.requestPasswordChangeCode verifies password asynchronously and binds expectedPasswordHash + ctx.db", async () => {
    const userId = `tutor-${randomUUID()}`;
    const api = caller(userId);

    await expect(
      api.tutor.requestPasswordChangeCode({ currentPassword: "valid-pw" }),
    ).resolves.toEqual({ sent: true, email: "s***@example.test" });

    expect(mocks.verifyPasswordAsync).toHaveBeenCalledWith(
      "valid-pw",
      "scrypt$stored-hash",
    );
    expect(mocks.verifyPassword).not.toHaveBeenCalled();
    expect(mocks.issueStepUpCode).toHaveBeenCalledWith(
      userId,
      "PASSWORD_CHANGE",
      expect.anything(),
      { expectedPasswordHash: "scrypt$stored-hash" },
    );
  });

  it("#1052: tutor.changePassword caps code length at 30 chars before touching DB", async () => {
    const api = caller(`tutor-${randomUUID()}`);
    await expect(
      api.tutor.changePassword({
        currentPassword: "valid-pw",
        newPassword: "NewPassword123!",
        code: "1".repeat(31),
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(mocks.verifyPasswordAsync).not.toHaveBeenCalled();
  });

  it("#1052: tutor.changePassword acquires program:period -> lockAccountProfile and executes under lock", async () => {
    const userId = `tutor-${randomUUID()}`;
    const api = caller(userId);

    await expect(
      api.tutor.changePassword({
        currentPassword: "valid-pw",
        newPassword: "NewPassword123!",
        code: "1234",
      }),
    ).resolves.toEqual({ ok: true });

    expect(mocks.events.slice(0, 2)).toEqual([
      "lockEntity:program:period",
      `lockAccountProfile:${userId}`,
    ]);
    expect(mocks.verifyStepUpCode).toHaveBeenCalledWith(
      userId,
      "PASSWORD_CHANGE",
      "1234",
      expect.anything(),
    );
    expect(mocks.changeVerifiedPassword).toHaveBeenCalledWith(
      expect.anything(),
      userId,
      "scrypt$stored-hash",
      "NewPassword123!",
    );
    expect(mocks.verifyPassword).not.toHaveBeenCalled();
  });

  it.each([
    ["suspended", { suspendedAt: new Date("2026-02-01T00:00:00Z") }, "FORBIDDEN"],
    ["merged", { mergedIntoId: "survivor-1" }, "UNAUTHORIZED"],
    ["voided", { recoveryVoidedAt: new Date("2026-02-01T00:00:00Z") }, "UNAUTHORIZED"],
    ["mustChangePassword", { mustChangePassword: true }, "FORBIDDEN"],
    ["unverified", { emailVerifiedAt: null }, "FORBIDDEN"],
  ] as const)(
    "#1052: tutor.changePassword rejects account that becomes %s after acquiring lock",
    async (_label, postLockOverrides, expectedCode) => {
      const userId = `tutor-${randomUUID()}`;
      const api = caller(userId);
      // 1st findUniqueOrThrow (pre-lock password check) sees active account;
      // 2nd findUniqueOrThrow (post-lock live re-read) sees changed account state.
      mocks.findUniqueOrThrowUser
        .mockResolvedValueOnce(baseUser({ id: userId }))
        .mockResolvedValueOnce(baseUser({ id: userId, ...postLockOverrides }));

      await expect(
        api.tutor.changePassword({
          currentPassword: "valid-pw",
          newPassword: "NewPassword123!",
          code: "1234",
        }),
      ).rejects.toMatchObject({ code: expectedCode });

      expect(mocks.verifyStepUpCode).not.toHaveBeenCalled();
      expect(mocks.changeVerifiedPassword).not.toHaveBeenCalled();
    },
  );
});
