import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  getInFlightRequestCount,
  resetShutdownStateForTest,
} from "~/server/shutdown";

const mocks = vi.hoisted(() => ({
  issue: vi.fn(),
  available: vi.fn(),
  limit: vi.fn(),
}));
vi.mock("next/headers", () => ({
  headers: async () => new Headers({ "x-forwarded-for": "192.0.2.1" }),
}));
vi.mock("~/server/auth/password-reset", () => ({
  issuePasswordReset: mocks.issue,
}));
vi.mock("~/server/email/sender", () => ({
  isEmailDeliveryAvailable: mocks.available,
}));
vi.mock("~/server/rate-limit", () => ({ rateLimit: mocks.limit }));

import { forgotPasswordAction } from "./actions";

beforeEach(() => {
  resetShutdownStateForTest();
  mocks.issue.mockReset().mockResolvedValue(undefined);
  mocks.available.mockReset().mockReturnValue(true);
  mocks.limit.mockReset().mockReturnValue({ ok: true });
});

afterEach(() => {
  resetShutdownStateForTest();
});

function request(identifier = "person@example.test") {
  const form = new FormData();
  form.set("identifier", identifier);
  return forgotPasswordAction(undefined, form);
}

it("returns the generic recovery receipt after an accepted request", async () => {
  await expect(request()).resolves.toEqual({ sent: true });
  expect(mocks.issue).toHaveBeenCalledWith("person@example.test");
});

it("keeps transient delivery failure inside the generic recovery result", async () => {
  // The sender throws this sanitized failure after configured SMTP rejects or
  // times out. Recovery must not send only matched accounts to an error boundary.
  mocks.issue.mockRejectedValueOnce(
    new Error("Email delivery failed. Please try again later."),
  );
  await expect(request()).resolves.toEqual({ sent: true });
});

it("does not expose or log issuer details when containing an unexpected failure", async () => {
  const errorLog = vi
    .spyOn(console, "error")
    .mockImplementation(() => undefined);
  const warningLog = vi
    .spyOn(console, "warn")
    .mockImplementation(() => undefined);
  try {
    mocks.issue.mockRejectedValueOnce(
      new Error("person@example.test synthetic-token synthetic-provider-secret"),
    );
    await expect(request()).resolves.toEqual({ sent: true });
    expect(errorLog).not.toHaveBeenCalled();
    expect(warningLog).not.toHaveBeenCalled();
  } finally {
    errorLog.mockRestore();
    warningLog.mockRestore();
  }
});

it("explains globally unavailable delivery without issuing a token", async () => {
  mocks.available.mockReturnValue(false);
  await expect(request()).resolves.toEqual({ sent: false, unavailable: true });
  expect(mocks.issue).not.toHaveBeenCalled();
});

it("retains the generic response when recovery admission is throttled", async () => {
  mocks.limit.mockReturnValue({ ok: false });
  await expect(request()).resolves.toEqual({ sent: true });
  expect(mocks.issue).not.toHaveBeenCalled();
});

it("short-circuits per-identifier rate limiting when the caller IP is already blocked", async () => {
  mocks.limit.mockReturnValue({ ok: false });
  await expect(request("victim@example.test")).resolves.toEqual({ sent: true });
  expect(mocks.limit).toHaveBeenCalledTimes(1);
  expect(mocks.limit).toHaveBeenCalledWith(
    expect.stringMatching(/^pwreset:ip:/),
    { max: 40, windowMs: 15 * 60_000 },
  );
  expect(mocks.issue).not.toHaveBeenCalled();
});

it("silently rejects identifiers longer than 320 characters before rate-limit keying or issuance", async () => {
  const oversized = `${"a".repeat(310)}@example.test`;
  expect(oversized.length).toBeGreaterThan(320);
  await expect(request(oversized)).resolves.toEqual({ sent: true });
  expect(mocks.limit).not.toHaveBeenCalled();
  expect(mocks.issue).not.toHaveBeenCalled();
});

it("short-circuits empty, whitespace-only, and whitespace-padded oversized identifiers before charging IP quota", async () => {
  for (const invalid of ["", "   \t\n  ", `${" ".repeat(321)}a@example.test`]) {
    await expect(request(invalid)).resolves.toEqual({ sent: true });
  }
  expect(mocks.limit).not.toHaveBeenCalled();
  expect(mocks.issue).not.toHaveBeenCalled();
});

it("passes trimmed lowercase identifier to rate-limit keying and issuePasswordReset", async () => {
  await expect(request("  Person@Example.TEST  ")).resolves.toEqual({
    sent: true,
  });
  expect(mocks.limit).toHaveBeenCalledWith("pwreset:id:person@example.test", {
    max: 3,
    windowMs: 60 * 60_000,
  });
  expect(mocks.issue).toHaveBeenCalledWith("person@example.test");
});

it("tracks forgotPasswordAction in the shutdown in-flight request barrier across completion and errors", async () => {
  expect(getInFlightRequestCount()).toBe(0);

  // 1. Completion path: increments to 1 while issuePasswordReset is pending and resets to 0.
  let resolveIssue!: () => void;
  let notifyOkStarted!: () => void;
  const okStarted = new Promise<void>((resolve) => {
    notifyOkStarted = resolve;
  });
  mocks.issue.mockImplementationOnce(() => {
    notifyOkStarted();
    return new Promise<void>((resolve) => {
      resolveIssue = resolve;
    });
  });
  const pendingOk = request();
  await okStarted;
  expect(getInFlightRequestCount()).toBe(1);
  resolveIssue();
  await expect(pendingOk).resolves.toEqual({ sent: true });
  expect(getInFlightRequestCount()).toBe(0);

  // 2. Caught issuer error path: increments to 1 while pending and resets to 0.
  let rejectIssue!: (reason?: unknown) => void;
  let notifyErrStarted!: () => void;
  const errStarted = new Promise<void>((resolve) => {
    notifyErrStarted = resolve;
  });
  mocks.issue.mockImplementationOnce(() => {
    notifyErrStarted();
    return new Promise<void>((_resolve, reject) => {
      rejectIssue = reject;
    });
  });
  const pendingCaught = request();
  await errStarted;
  expect(getInFlightRequestCount()).toBe(1);
  rejectIssue(new Error("SMTP transport down"));
  await expect(pendingCaught).resolves.toEqual({ sent: true });
  expect(getInFlightRequestCount()).toBe(0);

  // 3. Uncaught throw path: resets to 0 even if an unexpected exception escapes.
  let countDuringThrow = -1;
  mocks.limit.mockImplementationOnce(() => {
    countDuringThrow = getInFlightRequestCount();
    throw new Error("rate-limit store failure");
  });
  await expect(request()).rejects.toThrow("rate-limit store failure");
  expect(countDuringThrow).toBe(1);
  expect(getInFlightRequestCount()).toBe(0);
});

it("enforces the global password-reset cap silently without issuing or leaking account state", async () => {
  mocks.limit
    .mockReturnValueOnce({ ok: true })
    .mockReturnValueOnce({ ok: true })
    .mockReturnValueOnce({ ok: false });
  await expect(request("global-cap@example.test")).resolves.toEqual({
    sent: true,
  });
  expect(mocks.limit).toHaveBeenCalledWith("pwreset:global", {
    max: 100,
    windowMs: 15 * 60_000,
  });
  expect(mocks.issue).not.toHaveBeenCalled();
});
