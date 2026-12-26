import { scryptSync } from "crypto";
import { afterEach, expect, it } from "vitest";
import { PASSWORD_MAX_LENGTH } from "~/lib/password-contract";

import {
  configureScryptGateForTest,
  CURRENT_SCRYPT_PARAMS,
  hashPassword,
  hashPasswordAsync,
  newPasswordPolicyError,
  ScryptOverloadedError,
  verifyPassword,
  verifyPasswordAsync,
} from "./password";

afterEach(() => {
  configureScryptGateForTest();
});

it("emits versioned scrypt2 hashes and verifies sync and async interchangeably", async () => {
  const syncHash = hashPassword("SyncPassword123!");
  const asyncHash = await hashPasswordAsync("AsyncPassword456!");

  const prefix = `scrypt2$${CURRENT_SCRYPT_PARAMS.N}$${CURRENT_SCRYPT_PARAMS.r}$${CURRENT_SCRYPT_PARAMS.p}$`;
  expect(syncHash.startsWith(prefix)).toBe(true);
  expect(asyncHash.startsWith(prefix)).toBe(true);

  expect(verifyPassword("SyncPassword123!", syncHash)).toBe(true);
  expect(await verifyPasswordAsync("SyncPassword123!", syncHash)).toBe(true);
  expect(verifyPassword("AsyncPassword456!", asyncHash)).toBe(true);
  expect(await verifyPasswordAsync("AsyncPassword456!", asyncHash)).toBe(true);

  expect(verifyPassword("WrongPassword", syncHash)).toBe(false);
  expect(await verifyPasswordAsync("WrongPassword", asyncHash)).toBe(false);
});

it("retains compatibility with legacy scrypt$<salt>$<hash> stored hashes", async () => {
  const salt = "0123456789abcdef0123456789abcdef";
  const derived = scryptSync("LegacyPassword99!", salt, 64).toString("hex");
  const legacyStored = `scrypt$${salt}$${derived}`;

  expect(verifyPassword("LegacyPassword99!", legacyStored)).toBe(true);
  expect(await verifyPasswordAsync("LegacyPassword99!", legacyStored)).toBe(true);
  expect(verifyPassword("WrongPassword", legacyStored)).toBe(false);
  expect(await verifyPasswordAsync("WrongPassword", legacyStored)).toBe(false);
});

it("rejects malformed or out-of-bounds stored hashes without throwing", async () => {
  const validSalt = "00".repeat(16);
  const validHash = "00".repeat(64);
  for (const invalid of [
    "",
    "scrypt$",
    "scrypt$onlysalt",
    "bcrypt$a$b",
    "scrypt$aa$zz",
    `scrypt2$1024$8$1$${validSalt}$${validHash}`, // N too low
    `scrypt2$131072$8$1$${validSalt}$${validHash}`, // N too high
    `scrypt2$30000$8$1$${validSalt}$${validHash}`, // N not power of two
    `scrypt2$32768$32$1$${validSalt}$${validHash}`, // working set > 64 MiB
    `scrypt2$32768$8$5$${validSalt}$${validHash}`, // p too high
  ]) {
    expect(verifyPassword("Password123!", invalid)).toBe(false);
    expect(await verifyPasswordAsync("Password123!", invalid)).toBe(false);
  }
});

it("rejects oversized passwords exceeding PASSWORD_MAX_LENGTH before scrypt", async () => {
  const stored = hashPassword("Password123!");
  const oversized = "x".repeat(PASSWORD_MAX_LENGTH + 1);
  expect(verifyPassword(oversized, stored)).toBe(false);
  expect(await verifyPasswordAsync(oversized, stored)).toBe(false);
});

it("bounds async scrypt concurrency and fails fast with ScryptOverloadedError when queue is saturated", async () => {
  const stored = hashPassword("BurstPassword123!");
  configureScryptGateForTest({ maxConcurrent: 1, maxQueue: 1 });

  const results = await Promise.allSettled([
    verifyPasswordAsync("BurstPassword123!", stored),
    verifyPasswordAsync("BurstPassword123!", stored),
    verifyPasswordAsync("BurstPassword123!", stored),
  ]);

  const fulfilled = results.filter((r) => r.status === "fulfilled");
  const rejected = results.filter((r) => r.status === "rejected");
  expect(fulfilled).toHaveLength(2);
  expect(rejected).toHaveLength(1);
  expect(rejected[0]!.reason).toBeInstanceOf(
    ScryptOverloadedError,
  );
});

it("rejects common weak passwords and passwords matching email or username", () => {
  expect(newPasswordPolicyError("password123")).toMatch(/less common/i);
  expect(newPasswordPolicyError("  QwErTy123  ")).toMatch(/less common/i);
  expect(newPasswordPolicyError("12345678")).toMatch(/less common/i);
  expect(
    newPasswordPolicyError("Student@Example.Test", {
      email: "student@example.test",
      username: "student1",
    }),
  ).toMatch(/email/i);
  expect(
    newPasswordPolicyError("ALICE_TUTOR", {
      email: "alice@example.test",
      username: "alice_tutor",
    }),
  ).toMatch(/username/i);
  expect(
    newPasswordPolicyError("StrongUniquePass9!", {
      email: "alice@example.test",
      username: "alice_tutor",
    }),
  ).toBeNull();
});
