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
import * as codeHelpers from "./code";
import { hashCode } from "./registration";
import { EMAIL_CODE_LENGTH } from "./code";
import {
  issueLoginCode,
  MAX_CODE_ATTEMPTS,
  verifyLoginCode,
} from "./two-factor";

const USER_ID = "test-login-2fa-user";
const EMAIL = "login-2fa@example.com";

it("uses the established recipient's Chinese preference for sign-in mail", async () => {
  await db.user.update({ where: { id: USER_ID }, data: { emailLocale: "zh" } });
  await issueLoginCode(USER_ID, 0);
  const message = send.mock.calls.at(-1)![0];
  expect(message.presentation?.locale).toBe("zh");
  expect(message.subject).toBe("你的登录验证码");
  expect(message.text).toContain("10 分钟");
  expect(message.text).not.toContain("Enter this");
  expect(message.text).toContain("请立即修改密码或联系项目团队");
});

it("uses English alone by default for sign-in instructions and unexpected-activity guidance", async () => {
  await issueLoginCode(USER_ID, 0);
  const message = send.mock.calls.at(-1)![0];
  expect(message.presentation?.locale).toBe("en");
  expect(message.subject).toBe("Your sign-in code");
  expect(message.text).toContain("10 minutes");
  expect(message.text).toContain("Change your password right away or contact the program team");
  expect(message.text).not.toContain("验证码");
});

function extractCode(): string {
  const message = send.mock.calls.at(-1)?.[0];
  const code = message?.presentation?.code;
  if (!code) throw new Error("expected an emailed login code");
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
  await db.user.create({
    data: {
      id: USER_ID,
      email: EMAIL,
      name: "Login 2FA User",
      twoFactorEnabled: true,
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

describe("login 2FA codes", () => {
  it("resamples a repeated short code so a resend cannot revive the old value", async () => {
    const generator = vi
      .spyOn(codeHelpers, "generateEmailVerificationCode")
      .mockReturnValueOnce("0001")
      .mockReturnValueOnce("0001")
      .mockReturnValueOnce("0110");
    try {
      await issueLoginCode(USER_ID, 0);
      expect(extractCode()).toBe("0001");
      await issueLoginCode(USER_ID, 0);
      expect(extractCode()).toBe("0110");
      expect(await verifyLoginCode(USER_ID, "0001")).toBe(false);
      expect(await verifyLoginCode(USER_ID, " 0-1 10 ")).toBe(true);
    } finally {
      generator.mockRestore();
    }
  });

  it("accepts an outstanding legacy challenge and retains purpose, expiry and single use", async () => {
    const row = await db.emailVerificationCode.create({
      data: {
        userId: USER_ID,
        purpose: "LOGIN_2FA",
        codeHash: hashCode("ABI0D"),
        expiresAt: new Date(Date.now() + 60000),
      },
    });
    expect(await verifyLoginCode(USER_ID, "ab10d")).toBe(true);
    expect(await verifyLoginCode(USER_ID, "ABI0D")).toBe(false);
    await db.emailVerificationCode.update({
      where: { id: row.id },
      data: { purpose: "PASSWORD_CHANGE", consumedAt: null },
    });
    expect(await verifyLoginCode(USER_ID, "ABI0D")).toBe(false);
    await db.emailVerificationCode.update({
      where: { id: row.id },
      data: { purpose: "LOGIN_2FA", expiresAt: new Date(0) },
    });
    expect(await verifyLoginCode(USER_ID, "ABI0D")).toBe(false);
  });

  it("emails a hashed, single-use login code", async () => {
    const result = await issueLoginCode(USER_ID, 0);
    const code = extractCode();
    expect(code).toMatch(/^[0-9]{4}$/);

    expect(result.email).toBe(EMAIL);
    expect(code).toHaveLength(EMAIL_CODE_LENGTH);
    expect(send).toHaveBeenCalledTimes(1);

    const row = await db.emailVerificationCode.findFirstOrThrow({
      where: { userId: USER_ID, purpose: "LOGIN_2FA" },
    });
    expect(row.codeHash).toBe(hashCode(code));
    expect(row.codeHash).toMatch(/^[a-f0-9]{64}$/);
    expect(row.codeHash).not.toBe(code);
    expect(row.consumedAt).toBeNull();
    expect(row.expiresAt.getTime()).toBeGreaterThan(Date.now());

    await expect(verifyLoginCode(USER_ID, code.toLowerCase())).resolves.toBe(
      true,
    );
    await expect(verifyLoginCode(USER_ID, code)).resolves.toBe(false);

    const consumed = await db.emailVerificationCode.findUniqueOrThrow({
      where: { id: row.id },
    });
    expect(consumed.consumedAt).toBeInstanceOf(Date);
  });

  it("rejects a code after the attempt cap", async () => {
    await issueLoginCode(USER_ID, 0);
    const code = extractCode();
    expect(code).toMatch(/^[0-9]{4}$/);
    const wrong = code === "AAAAA" ? "BBBBB" : "AAAAA";

    for (let i = 0; i < MAX_CODE_ATTEMPTS; i++) {
      await expect(verifyLoginCode(USER_ID, wrong)).resolves.toBe(false);
    }
    await expect(verifyLoginCode(USER_ID, code)).resolves.toBe(false);

    const row = await db.emailVerificationCode.findFirstOrThrow({
      where: { userId: USER_ID, purpose: "LOGIN_2FA" },
    });
    expect(row.attempts).toBe(MAX_CODE_ATTEMPTS);
    expect(row.consumedAt).toBeNull();
  });

  it("allows only one concurrent consumer of the same code", async () => {
    await issueLoginCode(USER_ID, 0);
    const code = extractCode();
    expect(code).toMatch(/^[0-9]{4}$/);

    const results = await Promise.all(
      Array.from({ length: 8 }, () => verifyLoginCode(USER_ID, code)),
    );

    expect(results.filter(Boolean)).toHaveLength(1);
  });

  it("fails closed when a stored codeHash is empty or non-hex mismatched length", async () => {
    await db.emailVerificationCode.create({
      data: {
        userId: USER_ID,
        purpose: "LOGIN_2FA",
        codeHash: "non-hex-corrupted",
        expiresAt: new Date(Date.now() + 60_000),
      },
    });
    await expect(verifyLoginCode(USER_ID, "1234")).resolves.toBe(false);
  });

  it("returns false for empty or >30-char codes without touching the database", async () => {
    const txSpy = vi.spyOn(db, "$transaction");
    try {
      await expect(verifyLoginCode(USER_ID, "")).resolves.toBe(false);
      await expect(verifyLoginCode(USER_ID, "0".repeat(31))).resolves.toBe(
        false,
      );
      await expect(
        verifyLoginCode(USER_ID, `${" ".repeat(28)}1234`),
      ).resolves.toBe(false);
      expect(txSpy).not.toHaveBeenCalled();
    } finally {
      txSpy.mockRestore();
    }
  });

  it("#1014 reflects clamped maxExpiresAt accurately in EN and ZH email copy with explicit deadline instead of hardcoded 10 minutes", async () => {
    const ceilingEn = new Date(Date.now() + 4 * 60_000 + 30_000);
    const enRes = await issueLoginCode(USER_ID, 0, { maxExpiresAt: ceilingEn });
    expect(enRes.expiresAt).toEqual(ceilingEn);
    const enMessage = send.mock.calls.at(-1)![0];
    expect(enMessage.text).toContain("4 minutes");
    expect(enMessage.text).not.toContain("10 minutes");
    expect(enMessage.text).toContain("Code expires:");
    expect(enMessage.presentation?.preview).toContain("4 minutes");

    await db.user.update({ where: { id: USER_ID }, data: { emailLocale: "zh" } });
    const ceilingZh = new Date(Date.now() + 45_000);
    const zhRes = await issueLoginCode(USER_ID, 0, { maxExpiresAt: ceilingZh });
    expect(zhRes.expiresAt).toEqual(ceilingZh);
    const zhMessage = send.mock.calls.at(-1)![0];
    expect(zhMessage.text).toMatch(/\d+ 秒内有效/);
    expect(zhMessage.text).not.toContain("10 分钟");
    expect(zhMessage.text).not.toContain("0 分钟");
    expect(zhMessage.text).toContain("验证码有效期至：");
  });
});
