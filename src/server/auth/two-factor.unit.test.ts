import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EmailMessage } from "~/server/email/sender";

const mocks = vi.hoisted(() => ({
  send: vi.fn<(message: EmailMessage) => Promise<void>>(),
  available: vi.fn(() => true),
  txFn: vi.fn(),
  queryRaw: vi.fn(),
  findUser: vi.fn(),
  findFirstCode: vi.fn(),
  deleteManyCodes: vi.fn(),
  createCode: vi.fn(),
  findProgramSettings: vi.fn(),
}));

vi.mock("~/server/email/sender", () => ({
  emailSender: { send: mocks.send },
  isEmailDeliveryAvailable: mocks.available,
}));

vi.mock("~/server/db", () => ({
  db: {
    $transaction: mocks.txFn,
    emailVerificationCode: {
      deleteMany: mocks.deleteManyCodes,
    },
  },
}));

import { issueLoginCode, LoginTwoFactorExpiredError } from "./two-factor";

describe("issueLoginCode clamped TTL email copy and deadline (#1014)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.available.mockReturnValue(true);
    mocks.send.mockResolvedValue(undefined);
    mocks.queryRaw.mockResolvedValue([{ id: "code-prev" }]);
    mocks.findFirstCode.mockResolvedValue(null);
    mocks.deleteManyCodes.mockResolvedValue({ count: 0 });
    mocks.createCode.mockResolvedValue({ id: "code-new" });
    mocks.findProgramSettings.mockResolvedValue({ timeZone: "Asia/Shanghai" });
    mocks.txFn.mockImplementation(async (cb: (tx: unknown) => Promise<unknown>) =>
      cb({
        $queryRaw: mocks.queryRaw,
        user: { findUnique: mocks.findUser },
        emailVerificationCode: {
          findFirst: mocks.findFirstCode,
          deleteMany: mocks.deleteManyCodes,
          create: mocks.createCode,
        },
        programSettings: { findUnique: mocks.findProgramSettings },
      }),
    );
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("renders unclamped 10-minute copy with explicit deadline by default", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-15T10:00:00.000Z"));
    mocks.findUser.mockResolvedValue({
      email: "user@example.test",
      emailLocale: "en",
      name: "User",
      twoFactorEnabled: true,
      sessionVersion: 1,
      mergedIntoId: null,
      recoveryVoidedAt: null,
    });

    const res = await issueLoginCode("user-1", 1);
    expect(res.expiresAt).toEqual(new Date("2026-10-15T10:10:00.000Z"));
    const msg = mocks.send.mock.calls[0]![0];
    expect(msg.text).toContain("expires in 10 minutes");
    expect(msg.text).toContain("Code expires:");
    expect(msg.text).toContain("Asia/Shanghai");
    expect(msg.presentation?.preview).toContain("within 10 minutes");
  });

  it("renders clamped remaining minutes in EN and seconds in ZH instead of hardcoded 10 minutes", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-15T10:00:00.000Z"));
    mocks.findUser.mockResolvedValue({
      email: "user@example.test",
      emailLocale: "en",
      name: "User",
      twoFactorEnabled: true,
      sessionVersion: 1,
      mergedIntoId: null,
      recoveryVoidedAt: null,
    });

    const enCeiling = new Date("2026-10-15T10:04:45.000Z");
    const enRes = await issueLoginCode("user-1", 1, {
      expectedCodeRowId: "code-prev",
      maxExpiresAt: enCeiling,
    });
    expect(enRes.expiresAt).toEqual(enCeiling);
    const enMsg = mocks.send.mock.calls.at(-1)![0];
    expect(enMsg.text).toContain("expires in 4 minutes");
    expect(enMsg.text).not.toContain("10 minutes");
    expect(enMsg.text).toContain("Code expires:");
    expect(enMsg.presentation?.preview).toContain("within 4 minutes");

    mocks.findUser.mockResolvedValue({
      email: "user@example.test",
      emailLocale: "zh",
      name: "User",
      twoFactorEnabled: true,
      sessionVersion: 1,
      mergedIntoId: null,
      recoveryVoidedAt: null,
    });
    const zhCeiling = new Date("2026-10-15T10:00:35.000Z");
    const zhRes = await issueLoginCode("user-1", 1, {
      expectedCodeRowId: "code-prev",
      maxExpiresAt: zhCeiling,
    });
    expect(zhRes.expiresAt).toEqual(zhCeiling);
    const zhMsg = mocks.send.mock.calls.at(-1)![0];
    expect(zhMsg.text).toContain("35 秒内有效");
    expect(zhMsg.text).not.toContain("10 分钟");
    expect(zhMsg.text).not.toContain("0 分钟");
    expect(zhMsg.text).toContain("验证码有效期至：");
    expect(zhMsg.presentation?.preview).toContain("请在 35 秒内");
  });

  it("rejects immediately when maxExpiresAt is already at or before now", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-15T10:00:00.000Z"));
    await expect(
      issueLoginCode("user-1", 1, {
        maxExpiresAt: new Date("2026-10-15T10:00:00.000Z"),
      }),
    ).rejects.toBeInstanceOf(LoginTwoFactorExpiredError);
    expect(mocks.txFn).not.toHaveBeenCalled();
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it("P1-3 rejects resend when attempts >= MAX_CODE_ATTEMPTS and emits 6-digit copy", async () => {
    mocks.findUser.mockResolvedValue({
      email: "user@example.test",
      emailLocale: "en",
      name: "User",
      twoFactorEnabled: true,
      sessionVersion: 1,
      mergedIntoId: null,
      recoveryVoidedAt: null,
    });
    // First verify normal issue uses 6-digit copy and 6-digit code.
    await issueLoginCode("user-1", 1);
    const issuedMsg = mocks.send.mock.calls.at(-1)![0];
    expect(issuedMsg.text).toContain("6-digit");
    expect(issuedMsg.presentation?.code).toMatch(/^[0-9]{6}$/);

    // Resend with exhausted attempts fails closed with LoginTwoFactorExpiredError.
    mocks.queryRaw
      .mockResolvedValueOnce([{ id: "user-1" }])
      .mockResolvedValueOnce([{ id: "code-prev", attempts: 5 }]);
    await expect(
      issueLoginCode("user-1", 1, { expectedCodeRowId: "code-prev" }),
    ).rejects.toBeInstanceOf(LoginTwoFactorExpiredError);
  });
});
