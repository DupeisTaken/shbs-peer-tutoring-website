import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TRPCError } from "@trpc/server";
import { resetRateLimitsForTest } from "~/server/rate-limit";
import {
  getInFlightRequestCount,
  resetShutdownStateForTest,
} from "~/server/shutdown";

const mocks = vi.hoisted(() => ({
  resetPassword: vi.fn(),
  requestHeaders: new Headers(),
}));

vi.mock("next/headers", () => ({
  headers: async () => mocks.requestHeaders,
}));
vi.mock("~/server/auth/password-reset", () => ({
  resetPassword: mocks.resetPassword,
}));

import { resetPasswordAction } from "./actions";

beforeEach(() => {
  vi.clearAllMocks();
  resetRateLimitsForTest();
  resetShutdownStateForTest();
  vi.stubEnv("SIGNUP_TRUST_PROXY", "true");
  mocks.requestHeaders = new Headers({ "x-signup-client-ip": "192.0.2.88" });
  mocks.resetPassword.mockResolvedValue(null);
});

afterEach(() => {
  vi.unstubAllEnvs();
  resetShutdownStateForTest();
});

const validHexToken = (seed = "a") => seed.repeat(64);

function makeForm(token = validHexToken()) {
  const form = new FormData();
  form.set("token", token);
  form.set("password", "ValidPassword123!");
  form.set("confirm", "ValidPassword123!");
  return form;
}

it("rate-limits resetPasswordAction per trusted IP (60 / 15 min) and returns code rate-limited", async () => {
  const form = makeForm();

  for (let i = 0; i < 60; i++) {
    const res = await resetPasswordAction(undefined, form);
    expect(res).toMatchObject({ code: "invalid-link" });
  }
  const blocked = await resetPasswordAction(undefined, form);
  expect(blocked).toMatchObject({ code: "rate-limited" });
  expect(mocks.resetPassword).toHaveBeenCalledTimes(60);
});

it("rejects common weak passwords with code password-too-common before consuming global budget or calling resetPassword", async () => {
  const form = new FormData();
  form.set("token", validHexToken());
  form.set("password", "password123");
  form.set("confirm", "password123");
  const res = await resetPasswordAction(undefined, form);
  expect(res).toMatchObject({ code: "password-too-common" });
  expect(mocks.resetPassword).not.toHaveBeenCalled();
});

it("maps identity-matching password errors from resetPassword to password-matches-identity", async () => {
  for (const message of [
    "Password cannot match your email address.",
    "Password cannot match your username.",
  ]) {
    mocks.resetPassword.mockRejectedValueOnce(
      new TRPCError({ code: "BAD_REQUEST", message }),
    );
    const res = await resetPasswordAction(undefined, makeForm());
    expect(res).toMatchObject({ code: "password-matches-identity" });
  }
});

it.each([
  "",
  "bad-token",
  "a".repeat(63),
  "a".repeat(65),
  "g".repeat(64),
  "a".repeat(63) + "!",
])(
  "rejects malformed token %j before resetPassword or global rate-limit consumption",
  async (badToken) => {
    const res = await resetPasswordAction(undefined, makeForm(badToken));
    expect(res).toMatchObject({ code: "invalid-link" });
    expect(mocks.resetPassword).not.toHaveBeenCalled();
  },
);

it("enforces a global pwreset:complete:global cap across rotating IPs without letting malformed tokens drain it", async () => {
  // 150 malformed tokens across rotating IPs must never consume the global cap.
  for (let i = 0; i < 150; i++) {
    mocks.requestHeaders = new Headers({
      "x-signup-client-ip": `198.51.100.${(i % 200) + 1}`,
    });
    const res = await resetPasswordAction(undefined, makeForm(`malformed-${i}`));
    expect(res).toMatchObject({ code: "invalid-link" });
  }
  expect(mocks.resetPassword).not.toHaveBeenCalled();

  // 120 well-formed tokens across rotating IPs saturate the global cap.
  for (let i = 0; i < 120; i++) {
    mocks.requestHeaders = new Headers({
      "x-signup-client-ip": `203.0.113.${(i % 200) + 1}`,
    });
    const res = await resetPasswordAction(undefined, makeForm(validHexToken("b")));
    expect(res).toMatchObject({ code: "invalid-link" });
  }
  expect(mocks.resetPassword).toHaveBeenCalledTimes(120);

  mocks.requestHeaders = new Headers({ "x-signup-client-ip": "192.0.2.250" });
  const blocked = await resetPasswordAction(undefined, makeForm(validHexToken("c")));
  expect(blocked).toMatchObject({ code: "rate-limited" });
  expect(mocks.resetPassword).toHaveBeenCalledTimes(120);
});

it("tracks resetPasswordAction in the shutdown in-flight request barrier across completion and error", async () => {
  expect(getInFlightRequestCount()).toBe(0);

  let resolveReset!: (value: { username: string | null; email: string } | null) => void;
  let notifyOkStarted!: () => void;
  const okStarted = new Promise<void>((resolve) => {
    notifyOkStarted = resolve;
  });
  mocks.resetPassword.mockImplementationOnce(() => {
    notifyOkStarted();
    return new Promise<{ username: string | null; email: string } | null>(
      (resolve) => {
        resolveReset = resolve;
      },
    );
  });
  const pendingOk = resetPasswordAction(undefined, makeForm());
  await okStarted;
  expect(getInFlightRequestCount()).toBe(1);
  resolveReset({ username: "alice", email: "alice@example.test" });
  await expect(pendingOk).resolves.toEqual({
    ok: true,
    username: "alice",
    email: "alice@example.test",
  });
  expect(getInFlightRequestCount()).toBe(0);

  let rejectReset!: (reason?: unknown) => void;
  let notifyErrStarted!: () => void;
  const errStarted = new Promise<void>((resolve) => {
    notifyErrStarted = resolve;
  });
  mocks.resetPassword.mockImplementationOnce(() => {
    notifyErrStarted();
    return new Promise((_resolve, reject) => {
      rejectReset = reject;
    });
  });
  const pendingErr = resetPasswordAction(undefined, makeForm());
  await errStarted;
  expect(getInFlightRequestCount()).toBe(1);
  rejectReset(new Error("database unavailable"));
  await expect(pendingErr).rejects.toThrow("database unavailable");
  expect(getInFlightRequestCount()).toBe(0);
});
