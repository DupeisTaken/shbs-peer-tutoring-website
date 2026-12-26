import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import { assertIsolatedShippingTestDatabase } from "~/test/database-guard";

vi.mock("~/server/auth", () => ({ auth: async () => null }));
import { db } from "~/server/db";
import { createCaller } from "~/server/api/root";
import * as passwords from "./password";
import { authenticateEmailAction } from "./account-emails";
import { verifySigninPassword } from "./credentials";
import {
  PASSWORD_CONFIRMATION_WINDOW_MS,
  verifyPasswordConfirmationAsync,
} from "./password-confirmation";
import { hashCode } from "./registration";
import { securityStepUpScope } from "./step-up";

const prefix = `confirmation239-${randomUUID()}-`;
const password = "SyntheticConfirmation239!";
let userId: string;
let passwordHash: string;
let serial = 0;
function guardDatabase() {
  assertIsolatedShippingTestDatabase(process.env.DATABASE_URL);
}
const caller = (id = userId) => createCaller({
  db,
  headers: new Headers({ "x-forwarded-for": "127.0.0.1" }),
  session: { user: { id }, role: "VIEWER", tutorId: null, expires: "2099-01-01" },
});

beforeEach(async () => {
  guardDatabase();
  userId = `${prefix}${++serial}`;
  passwordHash = passwords.hashPassword(password);
  await db.user.create({ data: { emailVerifiedAt: new Date(),
    id: userId, email: `${userId}@example.test`, username: userId,
    role: "VIEWER", passwordHash, twoFactorEnabled: true,
  } });
});
afterEach(() => vi.restoreAllMocks());
afterAll(async () => {
  try {
    guardDatabase();
    // Only this run's synthetic accounts and their audit rows belong to this fixture.
    await db.auditLog.deleteMany({ where: { userId: { startsWith: prefix } } });
    await db.user.deleteMany({ where: { id: { startsWith: prefix } } });
  } finally {
    await db.$disconnect();
  }
});

it("cuts off real cross-action hashes, leaves state unchanged, and recovers without extending denial", async () => {
  const verify = vi.spyOn(passwords, "verifyPasswordAsync");
  const now = Date.now();
  const time = vi.spyOn(Date, "now").mockReturnValue(now);
  for (let i = 0; i < 5; i++) {
    await expect(caller().account.setTwoFactorEnabled({ enabled: false, currentPassword: "wrong" }))
      .rejects.toThrow(/incorrect/);
    expect(await verifyPasswordConfirmationAsync(userId, "wrong", passwordHash)).toBe(false);
  }
  time.mockReturnValue(now + PASSWORD_CONFIRMATION_WINDOW_MS - 1);
  await expect(caller().account.setTwoFactorEnabled({ enabled: false, currentPassword: password }))
    .rejects.toMatchObject({ code: "TOO_MANY_REQUESTS" });
  expect(verify).toHaveBeenCalledTimes(10);
  expect((await db.user.findUniqueOrThrow({ where: { id: userId } })).twoFactorEnabled).toBe(true);
  expect(await db.auditLog.count({ where: { userId, kind: { not: "ATTEMPT" } } })).toBe(0);
  expect(await db.auditLog.count({ where: { userId, kind: "ATTEMPT" } })).toBe(6);

  // Expiry uses the original admitted attempts, even after a last-millisecond denial.
  time.mockReturnValue(now + PASSWORD_CONFIRMATION_WINDOW_MS);
  // Seed a valid disable_2fa step-up code bound to sessionVersion 0 so the test measures
  // password-confirmation window recovery without adding an extra password verification.
  await db.emailVerificationCode.create({
    data: {
      userId,
      purpose: "PASSWORD_CHANGE",
      targetEmail: securityStepUpScope("disable_2fa", 0),
      codeHash: hashCode("123456"),
      expiresAt: new Date(now + PASSWORD_CONFIRMATION_WINDOW_MS + 60_000),
    },
  });
  await expect(
    caller().account.setTwoFactorEnabled({
      enabled: false,
      currentPassword: password,
      stepUpCode: "123456",
    }),
  ).resolves.toEqual({ ok: true, enabled: false });
  expect(verify).toHaveBeenCalledTimes(11);
  expect((await db.user.findUniqueOrThrow({ where: { id: userId } })).twoFactorEnabled).toBe(false);
  const audit = await db.auditLog.findMany({ where: { userId } });
  const actionAudits = audit.filter((row) => row.kind !== "ATTEMPT");
  expect(actionAudits.length).toBeGreaterThanOrEqual(1);
  expect(
    actionAudits.every((row) => row.operation === "account.setTwoFactorEnabled"),
  ).toBe(true);
  expect(actionAudits.filter((row) => row.entity === "User")).toHaveLength(1);
  expect(JSON.stringify(audit)).not.toContain(password);
  expect(JSON.stringify(audit)).not.toContain("scrypt$");
});

it("does not refund a successful password check when its enclosing transaction rolls back", async () => {
  const verify = vi.spyOn(passwords, "verifyPasswordAsync");
  for (let i = 0; i < 10; i++) {
    await expect(db.$transaction(async (tx) => {
      await authenticateEmailAction(tx, userId, password);
      await tx.user.update({ where: { id: userId }, data: { twoFactorEnabled: false } });
      throw new Error("synthetic rollback after confirmation");
    })).rejects.toThrow("synthetic rollback");
  }
  await expect(caller().account.changePassword({ currentPassword: password, newPassword: "Replacement239!" }))
    .rejects.toMatchObject({ code: "TOO_MANY_REQUESTS" });
  expect(verify).toHaveBeenCalledTimes(10);
  expect((await db.user.findUniqueOrThrow({ where: { id: userId } })).twoFactorEnabled).toBe(true);
  expect(await db.auditLog.count({ where: { userId, kind: { not: "ATTEMPT" } } })).toBe(0);
  expect(await db.auditLog.findFirst({ where: { userId, kind: "ATTEMPT" } })).toMatchObject({
    details: { outcome: "FAILED", errorCode: "TOO_MANY_REQUESTS", applied: false },
  });
});

it("keeps the same account budget after handle changes while preserving sign-in and another network peer", async () => {
  for (let i = 0; i < 10; i++)
    expect(await verifyPasswordConfirmationAsync(userId, "wrong", passwordHash)).toBe(false);
  const renamed = `${userId}-renamed`;
  await db.user.update({ where: { id: userId }, data: { username: renamed } });
  await expect(caller().account.requestPasswordChangeCode({ currentPassword: password }))
    .rejects.toMatchObject({ code: "TOO_MANY_REQUESTS" });
  await expect(verifySigninPassword(renamed, password, "school-ip"))
    .resolves.toMatchObject({ ok: true, user: { id: userId } });
  const peer = `${userId}-peer`;
  await db.user.create({ data: { emailVerifiedAt: new Date(),
    id: peer, email: `${peer}@example.test`, role: "VIEWER", passwordHash: passwords.hashPassword(password),
  } });
  await expect(caller(peer).account.setTwoFactorEnabled({ enabled: false, currentPassword: password }))
    .resolves.toEqual({ ok: true, enabled: false });
});
