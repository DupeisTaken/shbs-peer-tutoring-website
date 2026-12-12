import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as password from "./password";
import {
  verifyPasswordConfirmation as confirm,
  verifyPasswordConfirmationAsync as confirmAsync,
  PASSWORD_CONFIRMATION_MAX_ATTEMPTS as LIMIT,
  PASSWORD_CONFIRMATION_WINDOW_MS as WINDOW,
} from "./password-confirmation";

const hash = password.hashPassword("  valid password  ");
beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date("2026-01-01")); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

it("reserves before hashing, including valid attempts, and expires without extending on denial", () => {
  const id = randomUUID();
  const verify = vi.spyOn(password, "verifyPassword");
  expect(confirm(id, "  valid password  ", hash)).toBe(true);
  for (let i = 1; i < LIMIT; i++) expect(confirm(id, "wrong", hash)).toBe(false);
  expect(() => confirm(id, "  valid password  ", hash)).toThrow(/Too many/);
  expect(verify).toHaveBeenCalledTimes(LIMIT);
  vi.advanceTimersByTime(WINDOW - 1);
  expect(() => confirm(id, "wrong", hash)).toThrow(/Too many/);
  vi.advanceTimersByTime(1);
  expect(confirm(id, "  valid password  ", hash)).toBe(true);
  expect(verify).toHaveBeenCalledTimes(LIMIT + 1);
});

it("bounds inputs without trimming, rejects passwordless accounts, and isolates account budgets", () => {
  const id = randomUUID();
  const verify = vi.spyOn(password, "verifyPassword");
  for (const input of ["", "x".repeat(1025)])
    expect(() => confirm(id, input, hash)).toThrow(/1.1024/);
  expect(confirm(id, "anything", null)).toBe(false);
  expect(verify).not.toHaveBeenCalled();
  expect(confirm(id, "valid password", hash)).toBe(false); // whitespace is credential data
  for (let i = 2; i < LIMIT; i++) confirm(id, "wrong", hash);
  expect(() => confirm(id, "wrong", hash)).toThrow(/Too many/);
  expect(confirm(randomUUID(), "  valid password  ", hash)).toBe(true);
  const long = "x".repeat(1024);
  expect(confirm(randomUUID(), long, password.hashPassword(long))).toBe(true);
});

it("recovers one slot at a time in a sliding window rather than resetting the whole bucket", () => {
  const id = randomUUID();
  const verify = vi.spyOn(password, "verifyPassword").mockReturnValue(true);
  confirm(id, "valid", hash);
  vi.advanceTimersByTime(60_000);
  for (let i = 1; i < LIMIT; i++) confirm(id, "valid", hash);
  vi.advanceTimersByTime(WINDOW - 60_000);
  expect(confirm(id, "valid", hash)).toBe(true);
  expect(() => confirm(id, "valid", hash)).toThrow(/Too many/);
  expect(verify).toHaveBeenCalledTimes(LIMIT + 1);
  vi.advanceTimersByTime(60_000);
  expect(confirm(id, "valid", hash)).toBe(true);
});

it("verifyPasswordConfirmationAsync reserves synchronously before awaiting async scrypt and enforces bounds/isolation", async () => {
  const id = randomUUID();
  const syncSpy = vi.spyOn(password, "verifyPassword");
  const asyncSpy = vi.spyOn(password, "verifyPasswordAsync");

  for (const bad of ["", "x".repeat(1025)]) {
    await expect(confirmAsync(id, bad, hash)).rejects.toMatchObject({
      code: "BAD_REQUEST",
    });
  }
  expect(asyncSpy).not.toHaveBeenCalled();

  // Passwordless accounts consume a slot without invoking scrypt.
  expect(await confirmAsync(id, "anything", null)).toBe(false);
  expect(asyncSpy).not.toHaveBeenCalled();

  // Remaining LIMIT - 1 slots run through async scrypt concurrently; excess calls fail closed synchronously.
  const burst = await Promise.allSettled(
    Array.from({ length: 20 }, (_, idx) =>
      confirmAsync(id, idx === 0 ? "  valid password  " : "wrong", hash),
    ),
  );
  const fulfilled = burst.filter((r) => r.status === "fulfilled");
  const rejected = burst.filter((r) => r.status === "rejected");
  expect(fulfilled).toHaveLength(LIMIT - 1);
  expect(fulfilled[0]).toEqual({ status: "fulfilled", value: true });
  expect(rejected).toHaveLength(20 - (LIMIT - 1));
  for (const r of rejected) {
    expect(r.reason).toMatchObject({ code: "TOO_MANY_REQUESTS" });
  }
  expect(asyncSpy).toHaveBeenCalledTimes(LIMIT - 1);
  expect(syncSpy).not.toHaveBeenCalled();

  // Independent account budget is unaffected; expiry recovers without sliding forward on denials.
  expect(await confirmAsync(randomUUID(), "  valid password  ", hash)).toBe(
    true,
  );
  vi.advanceTimersByTime(WINDOW - 1);
  await expect(
    confirmAsync(id, "  valid password  ", hash),
  ).rejects.toMatchObject({ code: "TOO_MANY_REQUESTS" });
  vi.advanceTimersByTime(1);
  expect(await confirmAsync(id, "  valid password  ", hash)).toBe(true);
});
