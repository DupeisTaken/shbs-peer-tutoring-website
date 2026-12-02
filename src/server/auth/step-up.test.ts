import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { EmailMessage } from "~/server/email/sender";

const send = vi.hoisted(() =>
  vi
    .fn<(message: EmailMessage) => Promise<void>>()
    .mockResolvedValue(undefined),
);

vi.mock("~/server/email/sender", () => ({
  emailSender: { send },
  isEmailDeliveryAvailable: () => true,
}));

import { db } from "~/server/db";
import { assertIsolatedTestDatabase } from "~/test/database-guard";
import { issueStepUpCode, verifyStepUpCode } from "./step-up";

const USER_ID = "test-step-up-user";

function extractCode(): string {
  const message = send.mock.calls.at(-1)?.[0];
  const code = message?.presentation?.code;
  if (!code) throw new Error("expected an emailed step-up code");
  return code;
}

async function cleanup() {
  await db.emailVerificationCode.deleteMany({ where: { userId: USER_ID } });
  await db.user.deleteMany({ where: { id: USER_ID } });
}

beforeEach(async () => {
  assertIsolatedTestDatabase(process.env.DATABASE_URL);
  send.mockClear();
  await cleanup();
  await db.programFeature.upsert({
    where: { key: "EMAIL_2FA" },
    create: { key: "EMAIL_2FA", enabled: true },
    update: { enabled: true },
  });
  await db.user.create({
    data: {
      id: USER_ID,
      email: "step-up@example.com",
      name: "Step-up User",
      emailVerifiedAt: new Date(),
      passwordHash: "hashed-step-up-password",
    },
  });
});

afterAll(async () => {
  try {
    assertIsolatedTestDatabase(process.env.DATABASE_URL);
    await cleanup();
  } finally {
    await db.$disconnect();
  }
});

describe("step-up verification codes", () => {
  it("allows exactly one concurrent consumer", async () => {
    await issueStepUpCode(USER_ID, "PASSWORD_CHANGE");
    const code = extractCode();
    expect(code).toMatch(/^[0-9]{4}$/);
    const message = send.mock.calls.at(-1)![0];
    expect(message.subject).toContain("change your password");
    expect(message.presentation?.locale).toBe("en");
    expect(message.text).toContain("change your password");
    expect(message.text).not.toContain("更改密码");
    expect(message.text).toContain("15 minutes");
    expect(message.text).toContain("Nothing changes until you enter the code");

    const results = await Promise.all(
      Array.from({ length: 8 }, () =>
        verifyStepUpCode(USER_ID, "PASSWORD_CHANGE", code),
      ),
    );

    expect(results.filter((result) => result.ok)).toHaveLength(1);
  });

  it("uses only the saved Chinese language while retaining operation, expiry and non-completion guidance", async () => {
    await db.user.update({ where: { id: USER_ID }, data: { emailLocale: "zh" } });
    await issueStepUpCode(USER_ID, "PASSWORD_CHANGE");
    const message = send.mock.calls.at(-1)![0];
    expect(message.presentation?.locale).toBe("zh");
    expect(message.subject).toBe("修改密码验证码");
    expect(message.text).toContain("以修改密码");
    expect(message.text).toContain("15 分钟内有效");
    expect(message.text).toContain("输入验证码前不会生效");
    expect(message.text).not.toContain("Enter this code");
  });

  it("invalidates an older code when a replacement is issued", async () => {
    await issueStepUpCode(USER_ID, "PASSWORD_CHANGE");
    const oldCode = extractCode();
    await issueStepUpCode(USER_ID, "PASSWORD_CHANGE");
    const newCode = extractCode();

    await expect(
      verifyStepUpCode(USER_ID, "PASSWORD_CHANGE", oldCode),
    ).resolves.toEqual({
      ok: false,
      error: "incorrect",
    });
    await expect(
      verifyStepUpCode(USER_ID, "PASSWORD_CHANGE", newCode),
    ).resolves.toEqual({
      ok: true,
    });
  });

  it("throws typed TRPCError on suspended or retired users without consuming a valid code", async () => {
    await issueStepUpCode(USER_ID, "PASSWORD_CHANGE");
    const code = extractCode();

    await db.user.update({
      where: { id: USER_ID },
      data: { suspendedAt: new Date() },
    });
    await expect(
      verifyStepUpCode(USER_ID, "PASSWORD_CHANGE", code),
    ).rejects.toMatchObject({
      code: "FORBIDDEN",
      message: "This login is suspended.",
    });
    expect(
      await db.emailVerificationCode.count({
        where: { userId: USER_ID, consumedAt: null },
      }),
    ).toBe(1);

    await db.user.update({
      where: { id: USER_ID },
      data: { suspendedAt: null, recoveryVoidedAt: new Date() },
    });
    await expect(
      verifyStepUpCode(USER_ID, "PASSWORD_CHANGE", code),
    ).rejects.toMatchObject({
      code: "UNAUTHORIZED",
      message: "This login has been retired.",
    });
  });

  it("short-circuits empty or oversized codes before hashing or incrementing attempts", async () => {
    await issueStepUpCode(USER_ID, "PASSWORD_CHANGE");
    const validCode = extractCode();

    for (const invalidCode of ["", "1".repeat(31)]) {
      await expect(
        verifyStepUpCode(USER_ID, "PASSWORD_CHANGE", invalidCode),
      ).resolves.toEqual({
        ok: false,
        error: "incorrect",
      });
    }

    const row = await db.emailVerificationCode.findFirstOrThrow({
      where: { userId: USER_ID, purpose: "PASSWORD_CHANGE", consumedAt: null },
    });
    expect(row.attempts).toBe(0);

    await expect(
      verifyStepUpCode(USER_ID, "PASSWORD_CHANGE", validCode),
    ).resolves.toEqual({ ok: true });
  });

  it("re-verifies EMAIL_2FA, mustChangePassword, emailVerifiedAt, and passwordHash inside the locked transaction", async () => {
    await db.user.update({
      where: { id: USER_ID },
      data: { mustChangePassword: true },
    });
    await expect(
      issueStepUpCode(USER_ID, "PASSWORD_CHANGE", db),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    await db.user.update({
      where: { id: USER_ID },
      data: { mustChangePassword: false, emailVerifiedAt: null },
    });
    await expect(
      issueStepUpCode(USER_ID, "PASSWORD_CHANGE", db),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    await db.user.update({
      where: { id: USER_ID },
      data: { emailVerifiedAt: new Date(), passwordHash: null },
    });
    await expect(
      issueStepUpCode(USER_ID, "PASSWORD_CHANGE", db),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    await db.user.update({
      where: { id: USER_ID },
      data: { passwordHash: "hashed-step-up-password" },
    });
    await db.programFeature.upsert({
      where: { key: "EMAIL_2FA" },
      create: { key: "EMAIL_2FA", enabled: false },
      update: { enabled: false },
    });
    await expect(
      issueStepUpCode(USER_ID, "PASSWORD_CHANGE", db),
    ).rejects.toMatchObject({
      code: "BAD_REQUEST",
      message: "Email two-factor authentication is disabled for this program.",
    });
    await db.programFeature.deleteMany({ where: { key: "EMAIL_2FA" } });
    expect(send).not.toHaveBeenCalled();
  });

  it("rejects with CONFLICT when passwordHash rotates concurrently after verification", async () => {
    await db.user.update({
      where: { id: USER_ID },
      data: { passwordHash: "rotated-step-up-password-hash" },
    });
    await expect(
      issueStepUpCode(USER_ID, "PASSWORD_CHANGE", db, {
        expectedPasswordHash: "hashed-step-up-password",
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      message:
        "Your credentials changed. Sign in again before requesting a code.",
    });
    expect(send).not.toHaveBeenCalled();
    expect(
      await db.emailVerificationCode.count({
        where: { userId: USER_ID, consumedAt: null },
      }),
    ).toBe(0);

    // Matching expectedPasswordHash still succeeds.
    await expect(
      issueStepUpCode(USER_ID, "PASSWORD_CHANGE", db, {
        expectedPasswordHash: "rotated-step-up-password-hash",
      }),
    ).resolves.toEqual({ email: "step-up@example.com" });
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("fails closed when a stored codeHash has an invalid or mismatched length", async () => {
    await db.emailVerificationCode.create({
      data: {
        userId: USER_ID,
        purpose: "PASSWORD_CHANGE",
        codeHash: "not-a-valid-hex-digest",
        expiresAt: new Date(Date.now() + 60_000),
      },
    });
    await expect(
      verifyStepUpCode(USER_ID, "PASSWORD_CHANGE", "1234"),
    ).resolves.toEqual({
      ok: false,
      error: "incorrect",
    });
  });
});
