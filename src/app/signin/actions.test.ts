import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type * as TwoFactorModule from "~/server/auth/two-factor";
import {
  PENDING_2FA_COOKIE,
  PENDING_2FA_MAX_RESENDS,
  parsePendingTwoFactorCookie,
  serializePendingTwoFactorCookie,
} from "~/server/auth/pending-two-factor";
import {
  rateLimit,
  rateLimitEntryCountForTest,
  resetRateLimitsForTest,
} from "~/server/rate-limit";

const mocks = vi.hoisted(() => ({
  signIn: vi.fn(),
  candidate: vi.fn(),
  verify: vi.fn(),
  issue: vi.fn(),
  headers: new Headers(),
  cookies: new Map<string, string>(),
  setCookie: vi.fn(),
  getTranslations: vi.fn(async () => (key: string) => key),
}));
vi.mock("~/server/auth", () => ({ signIn: mocks.signIn }));
vi.mock("~/server/db", () => ({ db: {} }));
vi.mock("next/headers", () => ({
  headers: async () => mocks.headers,
  cookies: async () => ({
    get: (name: string) => {
      const value = mocks.cookies.get(name);
      return value !== undefined ? { name, value } : undefined;
    },
    set: (name: string, value: string, options?: unknown) => {
      mocks.setCookie(name, value, options);
      if (!value) mocks.cookies.delete(name);
      else mocks.cookies.set(name, value);
    },
  }),
}));
vi.mock("next-intl/server", () => ({
  getTranslations: mocks.getTranslations,
}));
vi.mock("~/server/program/features", () => ({
  getFeatures: async () => ({ EMAIL_2FA: true }),
}));
vi.mock("~/server/auth/credentials", () => ({
  SIGNIN_IDENTIFIER_MAX_LENGTH: 320,
  SIGNIN_WINDOW_MS: 15 * 60_000,
  SIGNIN_MAX_PER_IP: 1000,
  SIGNIN_MAX_PER_IDENTIFIER: 10,
  findSigninTwoFactorUser: mocks.candidate,
  verifySigninPassword: mocks.verify,
}));
vi.mock("~/server/auth/two-factor", async (importOriginal) => {
  const actual = await importOriginal<typeof TwoFactorModule>();
  return {
    LoginTwoFactorExpiredError: actual.LoginTwoFactorExpiredError,
    issueLoginCode: mocks.issue,
  };
});
vi.mock("~/server/email/sender", () => ({
  isEmailDeliveryAvailable: () => true,
}));
import { LoginTwoFactorExpiredError } from "~/server/auth/two-factor";
import { signInAction } from "./actions";

const originalTrustProxy = process.env.SIGNUP_TRUST_PROXY;

function seedPendingCookie(overrides?: Partial<Parameters<typeof serializePendingTwoFactorCookie>[0]>) {
  const now = Date.now();
  const raw = serializePendingTwoFactorCookie({
    userId: "synthetic",
    sessionVersion: 1,
    codeRowId: "row-1",
    issuedAt: now,
    expiresAt: now + 10 * 60_000,
    resendCount: 0,
    ...overrides,
  });
  mocks.cookies.set(PENDING_2FA_COOKIE, raw);
  return raw;
}

beforeEach(() => {
  vi.clearAllMocks();
  resetRateLimitsForTest();
  mocks.headers = new Headers();
  mocks.cookies.clear();
  mocks.candidate.mockResolvedValue(null);
  mocks.signIn.mockRejectedValue(new Error("NEXT_REDIRECT"));
});

afterEach(() => {
  if (originalTrustProxy === undefined) delete process.env.SIGNUP_TRUST_PROXY;
  else process.env.SIGNUP_TRUST_PROXY = originalTrustProxy;
});

it.each(["password", "code"])(
  "retains query and fragment on the %s step",
  async (step) => {
    if (step === "code") seedPendingCookie();
    const form = new FormData();
    form.set("step", step);
    form.set("callbackUrl", "/admin/approvals?request=one#details");
    await expect(signInAction({ step: "password" }, form)).rejects.toThrow(
      "NEXT_REDIRECT",
    );
    expect(mocks.signIn).toHaveBeenCalledWith(
      "credentials",
      expect.objectContaining({
        redirectTo: "/admin/approvals?request=one#details",
      }),
    );
  },
);
it.each(["password", "code"])(
  "rejects a tampered callback on the %s step",
  async (step) => {
    if (step === "code") seedPendingCookie();
    const form = new FormData();
    form.set("step", step);
    form.set("callbackUrl", "//evil.example");
    await expect(signInAction({ step: "password" }, form)).rejects.toThrow(
      "NEXT_REDIRECT",
    );
    expect(mocks.signIn).toHaveBeenCalledWith(
      "credentials",
      expect.objectContaining({ redirectTo: "/" }),
    );
  },
);
it("sets the signed pending 2FA cookie on password verify, completes without client userId, and clears the cookie on redirect", async () => {
  mocks.candidate.mockResolvedValue({ twoFactorEnabled: true });
  mocks.verify.mockResolvedValue({
    ok: true,
    user: { id: "synthetic", sessionVersion: 1 },
  });
  mocks.issue.mockResolvedValue({
    email: "synthetic@example.test",
    codeRowId: "row-issued",
    expiresAt: new Date(Date.now() + 10 * 60_000),
  });
  const form = new FormData();
  form.set("step", "password");
  form.set("callbackUrl", "/messages");
  const state = await signInAction({ step: "password" }, form);
  expect(state).toEqual({
    step: "code",
    email: "s********@example.test",
    resendsRemaining: PENDING_2FA_MAX_RESENDS,
  });
  expect(mocks.signIn).not.toHaveBeenCalled();

  const stored = parsePendingTwoFactorCookie(mocks.cookies.get(PENDING_2FA_COOKIE));
  expect(stored).toMatchObject({
    userId: "synthetic",
    sessionVersion: 1,
    codeRowId: "row-issued",
    resendCount: 0,
  });

  form.set("step", "code");
  form.set("code", "0123");
  await expect(signInAction(state, form)).rejects.toThrow("NEXT_REDIRECT");
  expect(mocks.signIn).toHaveBeenCalledWith("credentials", {
    intent: "login_2fa",
    code: "0123",
    redirectTo: "/messages",
  });
  expect(mocks.cookies.has(PENDING_2FA_COOKIE)).toBe(false);
  expect(mocks.getTranslations).not.toHaveBeenCalled();
});

it("returns to password step when pending 2FA cookie is missing or expired", async () => {
  const form = new FormData();
  form.set("step", "code");
  form.set("code", "1234");
  const state = await signInAction({ step: "code", email: "s***@example.test" }, form);
  expect(state).toEqual({ step: "password", errorKey: "twoFactor.expired" });
  expect(mocks.signIn).not.toHaveBeenCalled();
});

it("rotates the signed cookie on resend, enforces cooldown and max resends, and resets on expired challenge", async () => {
  seedPendingCookie({ codeRowId: "row-1", resendCount: 0 });
  mocks.issue.mockResolvedValueOnce({
    email: "synthetic@example.test",
    codeRowId: "row-2",
    expiresAt: new Date(Date.now() + 10 * 60_000),
  });
  const form = new FormData();
  form.set("step", "resend");
  const resent = await signInAction({ step: "code", email: "s********@example.test" }, form);
  expect(resent).toMatchObject({
    step: "code",
    email: "s********@example.test",
    noticeKey: "twoFactor.resent",
    resendsRemaining: PENDING_2FA_MAX_RESENDS - 1,
    resendCooldownSeconds: 30,
  });
  expect(mocks.issue).toHaveBeenCalledWith(
    "synthetic",
    1,
    expect.objectContaining({ expectedCodeRowId: "row-1" }),
  );
  expect(parsePendingTwoFactorCookie(mocks.cookies.get(PENDING_2FA_COOKIE))).toMatchObject({
    codeRowId: "row-2",
    resendCount: 1,
  });

  // Immediate second resend hits the cooldown rate limit.
  const throttled = await signInAction(resent, form);
  expect(throttled).toMatchObject({
    step: "code",
    errorKey: "twoFactor.resendCooldownError",
  });
  expect(mocks.issue).toHaveBeenCalledTimes(1);

  // Exhausted resend cap blocks without calling issueLoginCode.
  resetRateLimitsForTest();
  seedPendingCookie({ codeRowId: "row-2", resendCount: PENDING_2FA_MAX_RESENDS });
  const capped = await signInAction(resent, form);
  expect(capped).toEqual({
    step: "code",
    email: "s********@example.test",
    errorKey: "twoFactor.resendLimitReached",
    resendsRemaining: 0,
  });

  // Expired/superseded DB challenge clears cookie and returns to password step.
  resetRateLimitsForTest();
  seedPendingCookie({ codeRowId: "row-stale", resendCount: 0 });
  mocks.issue.mockRejectedValueOnce(new LoginTwoFactorExpiredError("expired"));
  const expired = await signInAction(resent, form);
  expect(expired).toEqual({ step: "password", errorKey: "twoFactor.expired" });
  expect(mocks.cookies.has(PENDING_2FA_COOKIE)).toBe(false);
});

it("uses trustedClientIp instead of spoofable forwarded headers for 2FA password checks", async () => {
  delete process.env.SIGNUP_TRUST_PROXY;
  mocks.headers = new Headers({
    "x-forwarded-for": "198.51.100.1",
    "x-real-ip": "198.51.100.2",
    "x-signup-client-ip": "192.0.2.9",
  });
  mocks.candidate.mockResolvedValue({ twoFactorEnabled: true });
  mocks.verify.mockResolvedValue({ ok: false, reason: "invalid" });

  const form = new FormData();
  form.set("step", "password");
  form.set("identifier", "student@example.test");
  form.set("password", "wrong");
  await signInAction({ step: "password" }, form);
  expect(mocks.verify).toHaveBeenLastCalledWith("student@example.test", "wrong", "unknown");

  process.env.SIGNUP_TRUST_PROXY = "true";
  await signInAction({ step: "password" }, form);
  expect(mocks.verify).toHaveBeenLastCalledWith("student@example.test", "wrong", "192.0.2.9");
});

it("returns structured error keys without loading server translations so client locale switches re-translate live", async () => {
  mocks.candidate.mockResolvedValue({ twoFactorEnabled: true });
  mocks.verify.mockResolvedValue({ ok: false, reason: "rate_limited" });
  const form = new FormData();
  form.set("step", "password");
  form.set("identifier", "student@example.test");
  form.set("password", "wrong");

  const state = await signInAction({ step: "password" }, form);
  expect(state).toEqual({ step: "password", errorKey: "tooManyAttempts" });
  expect(mocks.getTranslations).not.toHaveBeenCalled();
});

it("short-circuits already-throttled identifiers before querying findSigninTwoFactorUser or Auth.js", async () => {
  for (let i = 0; i < 10; i++) {
    rateLimit("signin:id:throttled@example.test", {
      max: 10,
      windowMs: 15 * 60_000,
    });
  }
  const form = new FormData();
  form.set("step", "password");
  form.set("identifier", "  Throttled@Example.Test ");
  form.set("password", "anything");

  const state = await signInAction({ step: "password" }, form);
  expect(state).toEqual({ step: "password", errorKey: "tooManyAttempts" });
  expect(mocks.candidate).not.toHaveBeenCalled();
  expect(mocks.verify).not.toHaveBeenCalled();
  expect(mocks.signIn).not.toHaveBeenCalled();
});

it("rejects oversized identifiers immediately before rate-limiting or querying Auth.js", async () => {
  for (const oversized of ["a".repeat(321), " ".repeat(10_000)]) {
    const form = new FormData();
    form.set("step", "password");
    form.set("identifier", oversized);
    form.set("password", "anything");

    const state = await signInAction({ step: "password" }, form);
    expect(state).toEqual({ step: "password", errorKey: "invalidCredentials" });
  }
  expect(mocks.candidate).not.toHaveBeenCalled();
  expect(mocks.verify).not.toHaveBeenCalled();
  expect(mocks.signIn).not.toHaveBeenCalled();
  expect(rateLimitEntryCountForTest("signin")).toBe(0);
});

it("P1-3 shares 2FA send cooldown across step='password' and step='resend' and preserves failed-delivery recovery", async () => {
  mocks.candidate.mockResolvedValue({ twoFactorEnabled: true });
  mocks.verify.mockResolvedValue({
    ok: true,
    user: { id: "shared-user", sessionVersion: 1 },
  });

  // Failed delivery on step="password" must NOT burn user cooldown so user can retry immediately.
  mocks.issue.mockRejectedValueOnce(new Error("SMTP timeout"));
  const pwForm = new FormData();
  pwForm.set("step", "password");
  pwForm.set("identifier", "shared@example.test");
  pwForm.set("password", "ValidPass123!");
  await expect(signInAction({ step: "password" }, pwForm)).resolves.toEqual({
    step: "password",
    errorKey: "twoFactor.unavailable",
  });

  // Immediate retry succeeds once SMTP recovers.
  mocks.issue.mockResolvedValueOnce({
    email: "shared@example.test",
    codeRowId: "row-shared-1",
    expiresAt: new Date(Date.now() + 10 * 60_000),
  });
  const codeState = await signInAction({ step: "password" }, pwForm);
  expect(codeState).toMatchObject({ step: "code" });

  // Immediate step="resend" is blocked by the shared cooldown from step="password".
  const resendForm = new FormData();
  resendForm.set("step", "resend");
  const blockedResend = await signInAction(codeState, resendForm);
  expect(blockedResend).toMatchObject({
    step: "code",
    errorKey: "twoFactor.resendCooldownError",
  });

  // Immediate repeat step="password" is ALSO blocked by the shared cooldown.
  const blockedPassword = await signInAction({ step: "password" }, pwForm);
  expect(blockedPassword).toEqual({
    step: "password",
    errorKey: "twoFactor.resendCooldownError",
  });
  expect(mocks.issue).toHaveBeenCalledTimes(2);
});
