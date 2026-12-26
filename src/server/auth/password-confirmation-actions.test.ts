import { randomUUID } from "node:crypto";
import type { Session } from "next-auth";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

// Exercise real procedure middleware and shared password budgets without a database/server.
const mocks = vi.hoisted(() => ({
  findUser: vi.fn(), updateUser: vi.fn(), audit: vi.fn(), hash: vi.fn(),
  features: vi.fn(), issueCode: vi.fn(), verifyCode: vi.fn(), change: vi.fn(), delivery: vi.fn(),
}));
vi.mock("~/server/auth", () => ({ auth: async () => null }));
vi.mock("~/server/db", () => ({ db: {
  user: { findFirst: mocks.findUser, findUnique: mocks.findUser, findUniqueOrThrow: mocks.findUser, update: mocks.updateUser },
  auditLog: { create: mocks.audit }, $executeRaw: vi.fn(), $queryRaw: vi.fn(),
} }));
vi.mock("./password", () => ({
  verifyPassword: mocks.hash,
  verifyPasswordAsync: mocks.hash,
}));
vi.mock("./step-up", () => ({ issueStepUpCode: mocks.issueCode, verifyStepUpCode: mocks.verifyCode }));
vi.mock("./session-version", () => ({ changeVerifiedPassword: mocks.change }));
vi.mock("~/server/program/features", () => ({ getFeatures: mocks.features }));
vi.mock("~/server/email/sender", () => ({ isEmailDeliveryAvailable: mocks.delivery, emailSender: { send: vi.fn() } }));
vi.mock("~/server/account-profile", () => ({ lockAccountProfile: vi.fn(), updateAccountProfile: vi.fn() }));
vi.mock("./username-namespace", () => ({ lockUsernameNamespace: vi.fn() }));
vi.mock("./username", () => ({ lockUsernameNamespace: vi.fn(), ensureUserUsername: vi.fn() }));

import { TRPCError } from "@trpc/server";
import { db } from "~/server/db";
import { createTRPCRouter } from "~/server/api/trpc";
import { accountRouter } from "~/server/api/routers/account";
import { tutorRouter } from "~/server/api/routers/tutor";
import { adminRouter } from "~/server/api/routers/admin";
import { verifySigninPassword } from "./credentials";
import { authenticateEmailAction } from "./account-emails";
import { requestEmailChange } from "./email-change";
import { deleteAccount } from "~/server/delete-account";
import type { TransactionDb } from "~/server/transactions";
import {
  PASSWORD_CONFIRMATION_WINDOW_MS,
  verifyPasswordConfirmationAsync,
} from "./password-confirmation";

const router = createTRPCRouter({ account: accountRouter, tutor: tutorRouter, admin: adminRouter });
const historyAccessRevision = 7;
const currentAccount = () => ({
  role: "HEAD", tutorId: "tutor", passwordHash: "stored", name: "Test",
  historyAccessRevision, mergedIntoId: null, recoveryVoidedAt: null, suspendedAt: null,
});
const caller = (id: string, role: Session["role"] = "HEAD") => router.createCaller({
  db, headers: new Headers(),
  session: { user: { id }, role, tutorId: "tutor", historyAccessRevision, expires: "2099-01-01" },
});
const transaction = { user: db.user, $executeRaw: vi.fn() } as unknown as TransactionDb;
beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers(); vi.setSystemTime(new Date("2026-01-01"));
  mocks.findUser.mockImplementation(() => Promise.resolve(currentAccount()));
  mocks.hash.mockReturnValue(false);
  mocks.features.mockResolvedValue({ EMAIL_2FA: true });
  mocks.delivery.mockReturnValue(true);
  mocks.issueCode.mockResolvedValue({ email: "test@example.test" });
  mocks.verifyCode.mockResolvedValue({ ok: true });
});
afterEach(() => vi.useRealTimers());

it("shares failures across every authenticated password-check path, including legacy tutor APIs", async () => {
  const id = randomUUID(); const api = caller(id);
  const attempts = [
    () => api.account.setTwoFactorEnabled({ enabled: false, currentPassword: "wrong" }),
    () => api.account.requestPasswordChangeCode({ currentPassword: "wrong" }),
    () => api.account.changePassword({ currentPassword: "wrong", newPassword: "NewPassword" }),
    () => api.tutor.requestPasswordChangeCode({ currentPassword: "wrong" }),
    () => api.tutor.changePassword({ currentPassword: "wrong", newPassword: "NewPassword" }),
    async () => {
      if (!(await verifyPasswordConfirmationAsync(id, "wrong", "stored")))
        throw new TRPCError({ code: "FORBIDDEN", message: "Password is incorrect." });
    },
    () => authenticateEmailAction(transaction, id, "wrong"),
    () => requestEmailChange(id, "new@example.test", "wrong"),
    () => deleteAccount(transaction, id, { userId: "a", fingerprint: "unused", confirmPassword: "wrong" }),
    () => api.account.setTwoFactorEnabled({ enabled: true, currentPassword: "wrong" }),
  ];
  for (const attempt of attempts) await expect(attempt()).rejects.toThrow(/incorrect/);
  expect(mocks.hash).toHaveBeenCalledTimes(10);
  for (const attempt of attempts) await expect(attempt()).rejects.toMatchObject({ code: "TOO_MANY_REQUESTS" });
  expect(mocks.hash).toHaveBeenCalledTimes(10);
  expect(mocks.updateUser).not.toHaveBeenCalled();
  expect(mocks.issueCode).not.toHaveBeenCalled();
  expect(mocks.change).not.toHaveBeenCalled();
  vi.advanceTimersByTime(PASSWORD_CONFIRMATION_WINDOW_MS);
  mocks.hash.mockReturnValue(true);
  await expect(api.account.setTwoFactorEnabled({ enabled: false, currentPassword: "valid" })).resolves.toMatchObject({ enabled: false });
});

it("keeps MFA and delivery checks after valid confirmation and permits normal password change", async () => {
  mocks.hash.mockReturnValue(true);
  const api = caller(randomUUID());
  await expect(api.account.requestPasswordChangeCode({ currentPassword: "valid" })).resolves.toMatchObject({ sent: true });
  await expect(api.account.changePassword({ currentPassword: "valid", newPassword: "NewPassword" })).rejects.toThrow(/Request a verification/);
  expect(mocks.change).not.toHaveBeenCalled();
  await api.account.changePassword({ currentPassword: "valid", newPassword: "NewPassword", code: "12345" });
  expect(mocks.verifyCode).toHaveBeenCalledTimes(1);
  expect(mocks.change).toHaveBeenCalledTimes(1);
  mocks.delivery.mockReturnValue(false);
  await expect(api.account.setTwoFactorEnabled({ enabled: true, currentPassword: "valid" })).rejects.toThrow(/delivery/);
  await expect(api.account.changePassword({ currentPassword: "valid", newPassword: "NewPassword", code: "12345" })).rejects.toThrow(/delivery/);
  expect(mocks.change).toHaveBeenCalledTimes(1);
  await expect(api.account.setTwoFactorEnabled({ enabled: false, currentPassword: "valid" })).resolves.toMatchObject({ enabled: false });
});

it("rejects oversized input and unauthorized callers before verification", async () => {
  const api = caller(randomUUID());
  await expect(api.account.requestPasswordChangeCode({ currentPassword: "x".repeat(1025) })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  await expect(api.account.changePassword({ currentPassword: "valid", newPassword: "x".repeat(1025) })).rejects.toMatchObject({ code: "BAD_REQUEST" });
  mocks.findUser.mockImplementation(() => Promise.resolve({ ...currentAccount(), role: "VIEWER", tutorId: null }));
  await expect(api.tutor.requestPasswordChangeCode({ currentPassword: "wrong" })).rejects.toMatchObject({ code: "FORBIDDEN" });
  await expect(api.admin.deleteUser({ fingerprint: "a".repeat(64), userId: "cjld2cjxh0000qzrmn831i7rn", confirmPassword: "wrong" })).rejects.toMatchObject({ code: "FORBIDDEN" });
  expect(mocks.hash).not.toHaveBeenCalled();
});

it("shares concurrent attempts across fresh sessions without exceeding ten hashes", async () => {
  const id = randomUUID();
  // Each caller represents a separate session; reservation must happen before any hash.
  const results = await Promise.allSettled(Array.from({ length: 25 }, () =>
    caller(id).account.setTwoFactorEnabled({ enabled: false, currentPassword: "wrong" }),
  ));
  const codes = results.map((result) => result.status === "rejected"
    ? (result.reason as { code: string }).code : "unexpected-success");
  expect(codes.filter((code) => code === "BAD_REQUEST")).toHaveLength(10);
  expect(codes.filter((code) => code === "TOO_MANY_REQUESTS")).toHaveLength(15);
  expect(mocks.hash).toHaveBeenCalledTimes(10);
});

it("keys privileged confirmations to the caller even when actions and targets rotate", async () => {
  const actorId = randomUUID();
  const api = caller(actorId);
  const target = "cjld2cjxh0000qzrmn831i7rn";
  // The locked actor read supplies the password-budget identity. Keep each target
  // eligible so target validation cannot short-circuit the confirmation check.
  mocks.findUser.mockImplementation(async ({ where }: { where: { id: string } }) => ({
    ...currentAccount(),
    id: where.id,
    role: where.id === actorId ? "HEAD" : "ADMIN",
    passwordHash: "stored",
    name: "Test",
  }));
  for (let i = 0; i < 10; i++) {
    await expect(api.admin.setUserRole({
      userId: `${target.slice(0, -1)}${i}`, role: "ADMIN", confirmPassword: "wrong",
    })).rejects.toThrow(/incorrect/);
  }
  await expect(api.admin.transferHead({ userId: target, confirmPassword: "wrong" }))
    .rejects.toMatchObject({ code: "TOO_MANY_REQUESTS" });
  await expect(api.admin.deleteUser({ fingerprint: "a".repeat(64), userId: `${target.slice(0, -1)}x`, confirmPassword: "wrong" }))
    .rejects.toMatchObject({ code: "TOO_MANY_REQUESTS" });
  expect(mocks.hash).toHaveBeenCalledTimes(10);
  expect(mocks.updateUser).not.toHaveBeenCalled();
});

it("charges valid passwords even when later MFA verification rejects the action", async () => {
  const api = caller(randomUUID());
  mocks.hash.mockReturnValue(true);
  mocks.verifyCode.mockResolvedValue({ ok: false, error: "incorrect" });
  for (let i = 0; i < 10; i++) {
    await expect(api.account.changePassword({
      currentPassword: "valid", newPassword: "NewPassword", code: "WRONG",
    })).rejects.toThrow(/code is incorrect/);
  }
  mocks.verifyCode.mockResolvedValue({ ok: true });
  await expect(api.account.changePassword({
    currentPassword: "valid", newPassword: "NewPassword", code: "VALID",
  })).rejects.toMatchObject({ code: "TOO_MANY_REQUESTS" });
  expect(mocks.hash).toHaveBeenCalledTimes(10);
  expect(mocks.verifyCode).toHaveBeenCalledTimes(10);
  expect(mocks.change).not.toHaveBeenCalled();
});

it("preserves the stricter email-change budget without consuming a hash on its denial", async () => {
  const id = randomUUID();
  for (let i = 0; i < 5; i++)
    await expect(requestEmailChange(id, `alias${i}@example.test`, "wrong")).rejects.toThrow(/incorrect/);
  await expect(requestEmailChange(id, "other@example.test", "wrong"))
    .rejects.toMatchObject({ code: "TOO_MANY_REQUESTS" });
  expect(mocks.hash).toHaveBeenCalledTimes(5);
  for (let i = 0; i < 5; i++)
    expect(await verifyPasswordConfirmationAsync(id, "wrong", "stored")).toBe(false);
  await expect(verifyPasswordConfirmationAsync(id, "wrong", "stored")).rejects.toMatchObject({ code: "TOO_MANY_REQUESTS" });
  expect(mocks.hash).toHaveBeenCalledTimes(10);
});

it("keeps normal sign-in and confirmation budgets independent in both directions", async () => {
  const id = randomUUID();
  const identifier = `${id}@example.test`;
  for (let i = 0; i < 10; i++)
    expect(await verifyPasswordConfirmationAsync(id, "wrong", "stored")).toBe(false);
  mocks.hash.mockReturnValue(true);
  for (let i = 0; i < 10; i++)
    await expect(verifySigninPassword(identifier, "valid", "school-ip")).resolves.toMatchObject({ ok: true });
  await expect(verifySigninPassword(identifier, "valid", "another-ip"))
    .resolves.toEqual({ ok: false, reason: "rate_limited" });
  await expect(verifyPasswordConfirmationAsync(id, "valid", "stored")).rejects.toMatchObject({ code: "TOO_MANY_REQUESTS" });
  await expect(verifyPasswordConfirmationAsync(randomUUID(), "valid", "stored")).resolves.toBe(true);
  // A sign-in bucket alone cannot exhaust a second account's confirmation bucket.
  const secondId = randomUUID();
  for (let i = 0; i < 10; i++) await verifySigninPassword(secondId, "valid", "school-ip");
  await expect(verifyPasswordConfirmationAsync(secondId, "valid", "stored")).resolves.toBe(true);
});

it.each([
  { role: "VIEWER", tutorId: null },
  { role: "HEAD", tutorId: "tutor", suspendedAt: new Date() },
  { role: "HEAD", tutorId: "tutor", mergedIntoId: "survivor" },
])("rechecks live privileges before privileged hashing: %j", async (current) => {
  mocks.findUser.mockImplementation(() => Promise.resolve({ ...currentAccount(), ...current }));
  await expect(caller(randomUUID()).admin.deleteUser({ fingerprint: "a".repeat(64),
    userId: "cjld2cjxh0000qzrmn831i7rn", confirmPassword: "valid",
  })).rejects.toMatchObject({ code: current.mergedIntoId ? "UNAUTHORIZED" : "FORBIDDEN" });
  expect(mocks.hash).not.toHaveBeenCalled();
});
