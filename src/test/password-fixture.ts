import { hashPassword } from "~/server/auth/password";

const hashCache = new Map<string, string>();

/**
 * Memoizes `hashPassword` per plaintext value across the test worker process.
 * Produces real `scrypt$` hashes compatible with `verifyPassword`, while
 * avoiding repeated ~50-100ms `scryptSync` derivations inside `beforeEach`
 * and fixture builders.
 */
export function hashPasswordForTest(password: string): string {
  let cached = hashCache.get(password);
  if (!cached) {
    cached = hashPassword(password);
    hashCache.set(password, cached);
  }
  return cached;
}
