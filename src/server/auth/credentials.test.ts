import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type * as PasswordModule from "./password";
import { PASSWORD_MAX_LENGTH } from "~/lib/password-contract";
import {
  rateLimit,
  rateLimitEntryCountForTest,
  resetRateLimitsForTest,
} from "~/server/rate-limit";
const mocks = vi.hoisted(() => ({
  findFirst: vi.fn(),
  verifyPassword: vi.fn(),
}));
vi.mock("~/server/db", () => ({
  db: { user: { findFirst: mocks.findFirst } },
}));
vi.mock("./password", async (importOriginal) => {
  const actual = await importOriginal<typeof PasswordModule>();
  return {
    ...actual,
    verifyPasswordAsync: mocks.verifyPassword,
  };
});
import {
  DUMMY_SCRYPT_HASH,
  SIGNIN_IDENTIFIER_MAX_LENGTH,
  SIGNIN_MAX_GLOBAL,
  SIGNIN_WINDOW_MS,
  clientIpFromRequest,
  findSigninTwoFactorUser,
  verifySigninPassword,
} from "./credentials";
import { ScryptOverloadedError } from "./password";

const originalTrustProxy = process.env.SIGNUP_TRUST_PROXY;

afterEach(() => {
  if (originalTrustProxy === undefined) delete process.env.SIGNUP_TRUST_PROXY;
  else process.env.SIGNUP_TRUST_PROXY = originalTrustProxy;
});

beforeEach(() => {
  resetRateLimitsForTest();
  mocks.verifyPassword.mockReset().mockReturnValue(true);
  mocks.findFirst.mockReset().mockResolvedValue({
    id: "student",
    email: "student@example.test",
    name: "Student",
    passwordHash: "hash",
    sessionVersion: 0,
    twoFactorEnabled: false,
    suspendedAt: null,
  });
});

it("allows a class of students to sign in behind one school IP", async () => {
  mocks.findFirst.mockImplementation(
    async (query: { where: { OR: Array<{ email?: string }> } }) => {
      const email = query.where.OR[0]?.email ?? "student";
      return {
        id: `student-${email}`,
        email,
        name: "Student",
        passwordHash: "hash",
        sessionVersion: 0,
        twoFactorEnabled: false,
        suspendedAt: null,
      };
    },
  );
  for (let i = 0; i < 35; i++)
    expect(
      (
        await verifySigninPassword(
          `class-${i}@example.test`,
          "password",
          "school-ip",
        )
      ).ok,
    ).toBe(true);
});
it("retains the ten-attempt per-identifier limit across different IP addresses", async () => {
  for (let i = 0; i < 10; i++)
    expect(
      (
        await verifySigninPassword(
          "guarded@example.test",
          "password",
          `ip-${i}`,
        )
      ).ok,
    ).toBe(true);
  expect(
    await verifySigninPassword(
      " GUARDED@example.test ",
      "password",
      "other-ip",
    ),
  ).toEqual({ ok: false, reason: "rate_limited" });
});
it("authenticates a suspended account so it can reach the restricted appeal page", async () => {
  mocks.findFirst.mockResolvedValueOnce({
    id: "suspended",
    email: "suspended@example.test",
    passwordHash: "hash",
    sessionVersion: 0,
    suspendedAt: new Date(),
  });
  expect(
    await verifySigninPassword(
      "suspended@example.test",
      "password",
      "suspended-ip",
    ),
  ).toMatchObject({ ok: true, user: { id: "suspended" } });
});

it("still rejects incorrect credentials for a suspended account", async () => {
  mocks.findFirst.mockResolvedValueOnce({
    id: "suspended",
    passwordHash: "hash",
    suspendedAt: new Date(),
  });
  mocks.verifyPassword.mockReturnValue(false);
  expect(
    await verifySigninPassword(
      "suspended-wrong@example.test",
      "wrong",
      "suspended-wrong-ip",
    ),
  ).toEqual({ ok: false, reason: "invalid" });
});

it("rejects a voided admission account after equalized dummy scrypt work without verifying the old hash", async () => {
  mocks.findFirst.mockResolvedValueOnce({
    id: "voided",
    passwordHash: "old-hash",
    recoveryVoidedAt: new Date(),
  });
  expect(
    await verifySigninPassword("voided@example.test", "password", "voided-ip"),
  ).toEqual({ ok: false, reason: "invalid" });
  expect(mocks.verifyPassword).toHaveBeenCalledTimes(1);
  expect(mocks.verifyPassword).toHaveBeenCalledWith(
    "password",
    DUMMY_SCRYPT_HASH,
  );
  const query = mocks.findFirst.mock.calls[0]?.[0] as {
    where: { recoveryVoidedAt: Date | null };
  };
  expect(query.where.recoveryVoidedAt).toBeNull();
});

it("shares one canonical signin:user budget across distinct aliases of the same account", async () => {
  const aliases = [
    "primary@example.test",
    "alice",
    "alice_tutor",
    "secondary1@example.test",
    "secondary2@example.test",
  ];
  mocks.verifyPassword.mockResolvedValue(false);
  mocks.findFirst.mockResolvedValue({
    id: "canonical-user-1",
    email: "primary@example.test",
    name: "Alice",
    passwordHash: "real-hash",
    sessionVersion: 0,
    twoFactorEnabled: false,
    suspendedAt: null,
    recoveryVoidedAt: null,
  });
  for (let i = 0; i < 10; i++) {
    const alias = aliases[i % 4]!;
    expect(await verifySigninPassword(alias, "wrong", `198.51.100.${i}`)).toEqual(
      { ok: false, reason: "invalid" },
    );
  }
  expect(mocks.verifyPassword).toHaveBeenCalledTimes(10);
  // 11th attempt via a brand-new 5th alias hits the shared canonical per-user bucket before scrypt.
  expect(
    await verifySigninPassword(aliases[4]!, "wrong", "198.51.100.99"),
  ).toEqual({ ok: false, reason: "rate_limited" });
  expect(mocks.verifyPassword).toHaveBeenCalledTimes(10);
});

it("rejects identifiers longer than SIGNIN_IDENTIFIER_MAX_LENGTH before rate-limiting or DB lookup", async () => {
  for (const oversized of [
    "a".repeat(SIGNIN_IDENTIFIER_MAX_LENGTH + 1),
    " ".repeat(10_000),
  ]) {
    expect(
      await verifySigninPassword(oversized, "password", "192.0.2.50"),
    ).toEqual({ ok: false, reason: "invalid" });
    expect(await findSigninTwoFactorUser(oversized)).toBeNull();
  }
  expect(mocks.findFirst).not.toHaveBeenCalled();
  expect(mocks.verifyPassword).not.toHaveBeenCalled();
  expect(rateLimitEntryCountForTest("signin")).toBe(0);

  // Exact boundary (320 chars) is allowed through.
  const exact = "a".repeat(SIGNIN_IDENTIFIER_MAX_LENGTH);
  expect(
    (await verifySigninPassword(exact, "password", "192.0.2.51")).ok,
  ).toBe(true);
});

it("runs dummy scrypt equalization on missing and passwordless accounts", async () => {
  mocks.findFirst.mockResolvedValueOnce(null);
  expect(
    await verifySigninPassword("unknown@example.test", "pw", "192.0.2.60"),
  ).toEqual({ ok: false, reason: "invalid" });
  expect(mocks.verifyPassword).toHaveBeenLastCalledWith("pw", DUMMY_SCRYPT_HASH);

  mocks.findFirst.mockResolvedValueOnce({
    id: "passwordless",
    email: "nopw@example.test",
    name: "NoPw",
    passwordHash: null,
    sessionVersion: 0,
    twoFactorEnabled: false,
    suspendedAt: null,
    recoveryVoidedAt: null,
  });
  expect(
    await verifySigninPassword("nopw@example.test", "pw2", "192.0.2.61"),
  ).toEqual({ ok: false, reason: "invalid" });
  expect(mocks.verifyPassword).toHaveBeenLastCalledWith("pw2", DUMMY_SCRYPT_HASH);
});

it("uses a syntactically valid DUMMY_SCRYPT_HASH that runs real scrypt2 without throwing", async () => {
  expect(DUMMY_SCRYPT_HASH).toMatch(
    /^scrypt2\$32768\$8\$1\$[0-9a-f]{32}\$[0-9a-f]{128}$/,
  );
  const actualPassword = await vi.importActual<typeof PasswordModule>("./password");
  expect(
    await actualPassword.verifyPasswordAsync("password", DUMMY_SCRYPT_HASH),
  ).toBe(false);
});

it("enforces a shared signin:global budget across rotating IPs and identifiers", async () => {
  for (let i = 0; i < SIGNIN_MAX_GLOBAL; i++) {
    rateLimit("signin:global", {
      max: SIGNIN_MAX_GLOBAL,
      windowMs: SIGNIN_WINDOW_MS,
    });
  }
  expect(
    await verifySigninPassword("fresh@example.test", "password", "192.0.2.200"),
  ).toEqual({ ok: false, reason: "rate_limited" });
  expect(mocks.findFirst).not.toHaveBeenCalled();
  expect(mocks.verifyPassword).not.toHaveBeenCalled();
});

it("surfaces ScryptOverloadedError cleanly as rate_limited", async () => {
  mocks.verifyPassword.mockRejectedValueOnce(new ScryptOverloadedError());
  expect(
    await verifySigninPassword("busy@example.test", "password", "192.0.2.201"),
  ).toEqual({ ok: false, reason: "rate_limited" });
});

it("rejects passwords exceeding PASSWORD_MAX_LENGTH before querying or hashing", async () => {
  expect(
    await verifySigninPassword(
      "long@example.test",
      "x".repeat(PASSWORD_MAX_LENGTH + 1),
      "192.0.2.1",
    ),
  ).toEqual({ ok: false, reason: "invalid" });
  expect(mocks.findFirst).not.toHaveBeenCalled();
  expect(mocks.verifyPassword).not.toHaveBeenCalled();
});

it("resolves client IP only through trustedClientIp when SIGNUP_TRUST_PROXY=true", () => {
  delete process.env.SIGNUP_TRUST_PROXY;
  const spoofed = new Request("http://localhost/api/auth/callback/credentials", {
    headers: {
      "x-forwarded-for": "198.51.100.10",
      "x-real-ip": "198.51.100.11",
      "x-signup-client-ip": "192.0.2.5",
    },
  });
  expect(clientIpFromRequest(spoofed)).toBe("unknown");

  process.env.SIGNUP_TRUST_PROXY = "true";
  expect(clientIpFromRequest(spoofed)).toBe("192.0.2.5");
  expect(
    clientIpFromRequest(
      new Request("http://localhost/api/auth/callback/credentials", {
        headers: { "x-forwarded-for": "198.51.100.10", "x-real-ip": "198.51.100.11" },
      }),
    ),
  ).toBe("unknown");
});
