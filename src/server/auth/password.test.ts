import { expect, it } from "vitest";

import {
  hashPassword,
  hashPasswordAsync,
  verifyPassword,
  verifyPasswordAsync,
} from "./password";

it("verifies sync and async scrypt hashes interchangeably", async () => {
  const syncHash = hashPassword("SyncPassword123!");
  const asyncHash = await hashPasswordAsync("AsyncPassword456!");

  expect(verifyPassword("SyncPassword123!", syncHash)).toBe(true);
  expect(await verifyPasswordAsync("SyncPassword123!", syncHash)).toBe(true);
  expect(verifyPassword("AsyncPassword456!", asyncHash)).toBe(true);
  expect(await verifyPasswordAsync("AsyncPassword456!", asyncHash)).toBe(true);

  expect(verifyPassword("WrongPassword", syncHash)).toBe(false);
  expect(await verifyPasswordAsync("WrongPassword", asyncHash)).toBe(false);
});

it("rejects malformed stored hashes without throwing", async () => {
  for (const invalid of ["", "scrypt$", "scrypt$onlysalt", "bcrypt$a$b", "scrypt$aa$zz"]) {
    expect(verifyPassword("Password123!", invalid)).toBe(false);
    expect(await verifyPasswordAsync("Password123!", invalid)).toBe(false);
  }
});
