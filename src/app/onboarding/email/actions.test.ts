import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Session } from "next-auth";
import type { EmailMessage } from "~/server/email/sender";
import { rateLimit, resetRateLimitsForTest } from "~/server/rate-limit";
import {
  getInFlightRequestCount,
  resetShutdownStateForTest,
} from "~/server/shutdown";
import { assertIsolatedTestDatabase } from "~/test/database-guard";

const mocks = vi.hoisted(() => ({
  session: null as Session | null,
  available: true,
  auth: vi.fn<() => Promise<Session | null>>(),
  send: vi.fn<(message: EmailMessage) => Promise<void>>(),
}));
vi.mock("~/server/auth", () => ({ auth: mocks.auth, signOut: vi.fn() }));
vi.mock("~/server/email/sender", () => ({
  emailSender: { send: mocks.send }, isEmailConfigured: () => true,
  isEmailDeliveryAvailable: () => mocks.available,
}));
vi.mock("next/navigation", () => ({ redirect: (path: string) => { throw new Error(`redirect:${path}`); } }));
vi.mock("next-intl/server", () => ({ getTranslations: async () => (key: string) => key }));
vi.mock("~/server/branding-metadata", () => ({ brandingMetadata: vi.fn() }));
vi.mock("./onboarding-form", () => ({ OnboardingForm: () => null }));
vi.mock("~/app/_components/floating-language-switcher", () => ({ FloatingLanguageSwitcher: () => null }));
import { db } from "~/server/db";
import { verifyPassword } from "~/server/auth/password";
import { hashPasswordForTest } from "~/test/password-fixture";
import { resetPassword } from "~/server/auth/password-reset";
import { isSessionCurrent } from "~/server/auth/session-version";
import { completeOnboardingAction } from "./actions";
import OnboardingPage from "./page";

let serial = 0;
let id = "";
const password = "OnboardingOldPassword123!";
function assertOnboardingTestDatabase() {
  assertIsolatedTestDatabase(process.env.DATABASE_URL);
  const url = new URL(process.env.DATABASE_URL!);
  if (!["localhost", "127.0.0.1"].includes(url.hostname) || url.pathname !== "/shbs_shipping_test")
    throw new Error("Use the isolated local shbs_shipping_test database.");
}
beforeEach(async () => {
  assertOnboardingTestDatabase();
  id = `onboarding126-${++serial}`;
  mocks.available = true;
  mocks.auth.mockReset().mockImplementation(async () => mocks.session);
  mocks.send.mockReset().mockResolvedValue(undefined);
  resetShutdownStateForTest();
  await db.user.create({ data: {
    id, email: `${id}@example.test`, username: id, role: "VIEWER",
    passwordHash: hashPasswordForTest(password), twoFactorEnabled: true,
    emailVerifiedAt: null, mustChangePassword: true,
  } });
  mocks.session = { user: { id, email: `${id}@example.test` }, role: "VIEWER", tutorId: null, expires: "2099-01-01" };
});
afterEach(() => {
  vi.useRealTimers();
  resetRateLimitsForTest();
  resetShutdownStateForTest();
});
afterAll(async () => {
  try {
    // Vitest still runs cleanup after a failed beforeEach; guard destructive queries again.
    assertOnboardingTestDatabase();
    await db.user.deleteMany({ where: { id: { startsWith: "onboarding126-" } } });
  } finally {
    await db.$disconnect();
  }
});
function forgedFields() {
  const form = new FormData();
  // Even a configured-but-unused bootstrap alias cannot be claimed by this endpoint.
  form.set("email", "unused-bootstrap-admin@example.test");
  form.set("password", "AttackerPassword123!");
  form.set("confirm", "AttackerPassword123!");
  return form;
}
function emailedToken() {
  const token = /token=([a-f0-9]+)/.exec(mocks.send.mock.calls.at(-1)?.[0].text ?? "")?.[1];
  if (!token) throw new Error("Expected a mailbox-proof link");
  return token;
}

it("cannot change or verify arbitrary credentials through a forged onboarding POST", async () => {
  expect(await completeOnboardingAction(undefined, forgedFields())).toEqual({ sent: true });
  const user = await db.user.findUniqueOrThrow({ where: { id } });
  expect(user).toMatchObject({ email: `${id}@example.test`, emailVerifiedAt: null,
    mustChangePassword: true, twoFactorEnabled: true, role: "VIEWER", sessionVersion: 0 });
  expect(verifyPassword(password, user.passwordHash!)).toBe(true);
  expect(mocks.send).toHaveBeenCalledOnce();
  expect(mocks.send.mock.calls[0]![0].to).toBe(`${id}@example.test`);
  expect(await db.accountEmail.findUnique({ where: { email: "unused-bootstrap-admin@example.test" } })).toBeNull();

  // Only consuming the real primary mailbox's link can complete setup and rotate credentials.
  expect(await resetPassword(emailedToken(), "OwnerChosenPassword456!")).toBeTruthy();
  const confirmed = await db.user.findUniqueOrThrow({ where: { id } });
  expect(confirmed).toMatchObject({ email: `${id}@example.test`, mustChangePassword: false,
    twoFactorEnabled: true, role: "VIEWER", sessionVersion: 1 });
  expect(confirmed.emailVerifiedAt).toBeInstanceOf(Date);
  expect(await isSessionCurrent(db, { sub: id, sessionVersion: 0 })).toBe(false);
});

it("rejects already-onboarded callers even when they invoke the action directly", async () => {
  await db.user.update({ where: { id }, data: { emailVerifiedAt: new Date(), mustChangePassword: false } });
  expect(await completeOnboardingAction(undefined, forgedFields())).toEqual({ sent: false });
  expect(mocks.send).not.toHaveBeenCalled();
  const user = await db.user.findUniqueOrThrow({ where: { id } });
  expect(user.twoFactorEnabled).toBe(true);
  expect(verifyPassword(password, user.passwordHash!)).toBe(true);
});

it("lets an email-verified account complete a required password rotation without a dashboard loop", async () => {
  await db.user.update({ where: { id }, data: { emailVerifiedAt: new Date() } });
  await expect(OnboardingPage()).resolves.toBeTruthy();
  expect(await completeOnboardingAction(undefined, new FormData())).toEqual({ sent: true });
  await resetPassword(emailedToken(), "OwnerChosenPassword456!");
  await expect(OnboardingPage()).rejects.toThrow("redirect:/admin");
});

it("cannot use a paused onboarding form to overwrite a recovered password or reuse its proof", async () => {
  await completeOnboardingAction(undefined, new FormData());
  const token = emailedToken();
  await resetPassword(token, "RecoveredPassword456!");
  expect(await completeOnboardingAction(undefined, forgedFields())).toEqual({ sent: false });
  expect(await resetPassword(token, "AttackerPassword123!")).toBeNull();
  const user = await db.user.findUniqueOrThrow({ where: { id } });
  expect(verifyPassword("RecoveredPassword456!", user.passwordHash!)).toBe(true);
});

it("fails closed without delivery and limits repeated emails", async () => {
  mocks.available = false;
  expect(await completeOnboardingAction(undefined, new FormData())).toEqual({ sent: false });
  expect(mocks.send).not.toHaveBeenCalled();
  mocks.available = true;
  expect(await completeOnboardingAction(undefined, new FormData())).toEqual({ sent: true });
  expect(await completeOnboardingAction(undefined, new FormData())).toMatchObject({
    sent: false,
    reason: "rate_limited",
  });
  expect(mocks.send).toHaveBeenCalledOnce();
});

it("redirects suspended, voided, and stale historyAccessRevision accounts away from onboarding", async () => {
  await db.user.update({ where: { id }, data: { suspendedAt: new Date() } });
  await expect(OnboardingPage()).rejects.toThrow("redirect:/suspended");
  await expect(completeOnboardingAction(undefined, new FormData())).rejects.toThrow("redirect:/suspended");

  await db.user.update({
    where: { id },
    data: { suspendedAt: null, historyAccessRevision: 1 },
  });
  await expect(OnboardingPage()).rejects.toThrow("redirect:/signin");
  await expect(completeOnboardingAction(undefined, new FormData())).rejects.toThrow("redirect:/signin");

  mocks.session = { ...mocks.session!, historyAccessRevision: 1 };
  await expect(OnboardingPage()).resolves.toBeTruthy();

  await db.user.update({ where: { id }, data: { recoveryVoidedAt: new Date() } });
  await expect(OnboardingPage()).rejects.toThrow("redirect:/signin");
  await expect(completeOnboardingAction(undefined, new FormData())).rejects.toThrow("redirect:/signin");
  expect(mocks.send).not.toHaveBeenCalled();
});

it("requires a signed-in identity before exposing or sending a setup link", async () => {
  mocks.session = null;
  await expect(completeOnboardingAction(undefined, forgedFields())).rejects.toThrow("redirect:/signin");
  expect(mocks.send).not.toHaveBeenCalled();
});

it("isolates onboarding hourly quota from unauthenticated recovery rate-limit buckets", async () => {
  // Saturate the unauthenticated recovery bucket for this user's email.
  for (let i = 0; i < 3; i++) {
    rateLimit(`pwreset:id:${id}@example.test`, {
      max: 3,
      windowMs: 60 * 60_000,
    });
  }
  expect(
    rateLimit(`pwreset:id:${id}@example.test`, {
      max: 3,
      windowMs: 60 * 60_000,
    }).ok,
  ).toBe(false);

  // Onboarding still succeeds because it uses onboarding:hourly:<userId> in "authenticated".
  expect(await completeOnboardingAction(undefined, new FormData())).toEqual({
    sent: true,
  });
  expect(mocks.send).toHaveBeenCalledOnce();

  // Exhausting the authenticated hourly quota (3/hour) blocks subsequent onboarding sends.
  vi.useFakeTimers({ toFake: ["Date"] });
  const base = Date.now();
  vi.setSystemTime(base + 61_000);
  expect(await completeOnboardingAction(undefined, new FormData())).toEqual({
    sent: true,
  });
  vi.setSystemTime(base + 122_000);
  expect(await completeOnboardingAction(undefined, new FormData())).toEqual({
    sent: true,
  });
  vi.setSystemTime(base + 183_000);
  expect(await completeOnboardingAction(undefined, new FormData())).toMatchObject({
    sent: false,
    reason: "rate_limited",
  });
  expect(mocks.send).toHaveBeenCalledTimes(3);
});

it("tracks completeOnboardingAction in the shutdown in-flight request barrier across completion, error, and redirect", async () => {
  expect(getInFlightRequestCount()).toBe(0);

  // 1. Completion path: increments while async mail/DB work is pending and resets to 0.
  let resolveSend!: () => void;
  let notifyOkStarted!: () => void;
  const okStarted = new Promise<void>((resolve) => {
    notifyOkStarted = resolve;
  });
  mocks.send.mockImplementationOnce(() => {
    notifyOkStarted();
    return new Promise<void>((resolve) => {
      resolveSend = resolve;
    });
  });
  const pendingOk = completeOnboardingAction(undefined, new FormData());
  await okStarted;
  expect(getInFlightRequestCount()).toBe(1);
  resolveSend();
  await expect(pendingOk).resolves.toEqual({ sent: true });
  expect(getInFlightRequestCount()).toBe(0);

  // 2. Error path: resets to 0 when downstream email delivery rejects.
  resetRateLimitsForTest();
  let rejectSend!: (reason?: unknown) => void;
  let notifyErrStarted!: () => void;
  const errStarted = new Promise<void>((resolve) => {
    notifyErrStarted = resolve;
  });
  mocks.send.mockImplementationOnce(() => {
    notifyErrStarted();
    return new Promise<void>((_resolve, reject) => {
      rejectSend = reject;
    });
  });
  const pendingErr = completeOnboardingAction(undefined, new FormData());
  await errStarted;
  expect(getInFlightRequestCount()).toBe(1);
  rejectSend(new Error("SMTP transport down"));
  await expect(pendingErr).resolves.toEqual({ sent: false });
  expect(getInFlightRequestCount()).toBe(0);

  // 3. Redirect path: increments during auth check and resets to 0 when redirect() throws.
  let resolveAuth!: (value: Session | null) => void;
  mocks.auth.mockImplementationOnce(
    () =>
      new Promise<Session | null>((resolve) => {
        resolveAuth = resolve;
      }),
  );
  const pendingRedirect = completeOnboardingAction(undefined, new FormData());
  expect(getInFlightRequestCount()).toBe(1);
  resolveAuth(null);
  await expect(pendingRedirect).rejects.toThrow("redirect:/signin");
  expect(getInFlightRequestCount()).toBe(0);
});

it("re-verifies suspension and onboarding completion under User FOR UPDATE and truthfully returns sent: false", async () => {
  // 1. Concurrent suspension between the pre-lock check and User FOR UPDATE
  //    must neither mint a setup token nor falsely report { sent: true }.
  const origTransaction = db.$transaction.bind(db);
  const suspendSpy = vi
    .spyOn(db, "$transaction")
    .mockImplementationOnce(async (...args) => {
      await db.user.update({
        where: { id },
        data: { suspendedAt: new Date() },
      });
      return origTransaction(...args);
    });
  try {
    expect(await completeOnboardingAction(undefined, new FormData())).toEqual({
      sent: false,
    });
  } finally {
    suspendSpy.mockRestore();
  }
  expect(mocks.send).not.toHaveBeenCalled();
  expect(
    await db.passwordResetToken.count({ where: { userId: id } }),
  ).toBe(0);

  // 2. Concurrent onboarding completion between the pre-lock check and User FOR UPDATE
  //    must also refuse token issuance and return { sent: false }.
  resetRateLimitsForTest();
  await db.user.update({
    where: { id },
    data: { suspendedAt: null, emailVerifiedAt: null, mustChangePassword: true },
  });
  const completeSpy = vi
    .spyOn(db, "$transaction")
    .mockImplementationOnce(async (...args) => {
      await db.user.update({
        where: { id },
        data: { emailVerifiedAt: new Date(), mustChangePassword: false },
      });
      return origTransaction(...args);
    });
  try {
    expect(await completeOnboardingAction(undefined, new FormData())).toEqual({
      sent: false,
    });
  } finally {
    completeSpy.mockRestore();
  }
  expect(mocks.send).not.toHaveBeenCalled();
  expect(
    await db.passwordResetToken.count({ where: { userId: id } }),
  ).toBe(0);
});
