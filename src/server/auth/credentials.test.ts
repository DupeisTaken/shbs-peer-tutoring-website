import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PASSWORD_MAX_LENGTH } from "~/lib/password-contract";
const mocks = vi.hoisted(() => ({
  findFirst: vi.fn(),
  verifyPassword: vi.fn(),
}));
vi.mock("~/server/db", () => ({
  db: { user: { findFirst: mocks.findFirst } },
}));
vi.mock("./password", () => ({ verifyPasswordAsync: mocks.verifyPassword }));
import { clientIpFromRequest, verifySigninPassword } from "./credentials";

const originalTrustProxy = process.env.SIGNUP_TRUST_PROXY;

afterEach(() => {
  if (originalTrustProxy === undefined) delete process.env.SIGNUP_TRUST_PROXY;
  else process.env.SIGNUP_TRUST_PROXY = originalTrustProxy;
});

beforeEach(() => {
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

it("rejects a voided admission account even if a credential read contains an old hash", async () => {
  mocks.findFirst.mockResolvedValueOnce({
    id: "voided",
    passwordHash: "old-hash",
    recoveryVoidedAt: new Date(),
  });
  expect(
    await verifySigninPassword("voided@example.test", "password", "voided-ip"),
  ).toEqual({ ok: false, reason: "invalid" });
  expect(mocks.verifyPassword).not.toHaveBeenCalled();
  const query = mocks.findFirst.mock.calls[0]?.[0] as {
    where: { recoveryVoidedAt: Date | null };
  };
  expect(query.where.recoveryVoidedAt).toBeNull();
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
