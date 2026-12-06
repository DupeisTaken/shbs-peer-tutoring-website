/**
 * Password hashing for the Credentials provider. Dependency-free (Node's built-in
 * `crypto` scrypt) so there is no native module to build on Windows/Docker.
 *
 * Node runtime only — never import this into edge code (e.g. `middleware.ts`).
 *
 * Stored format: `scrypt$<salt-hex>$<hash-hex>`.
 */
import { randomBytes, scrypt, scryptSync, timingSafeEqual } from "crypto";
import { PASSWORD_MAX_LENGTH } from "~/lib/password-contract";

const KEY_LENGTH = 64;
const SCHEME = "scrypt";

function deriveScryptAsync(password: string, salt: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, KEY_LENGTH, (err, derivedKey) => {
      if (err) reject(err);
      else resolve(derivedKey);
    });
  });
}

function parseStoredHash(
  stored: string,
): { salt: string; expected: Buffer } | null {
  const [scheme, salt, hash] = stored.split("$");
  if (scheme !== SCHEME || !salt || !hash) return null;
  return { salt, expected: Buffer.from(hash, "hex") };
}

/** Hash a plaintext password with a fresh random salt (synchronous; for CLI/scripts/tests). */
export function hashPassword(password: string): string {
  const salt = randomBytes(16).toString("hex");
  const derived = scryptSync(password, salt, KEY_LENGTH).toString("hex");
  return `${SCHEME}$${salt}$${derived}`;
}

/** Non-blocking password hash on Node's libuv threadpool for web requests. */
export async function hashPasswordAsync(password: string): Promise<string> {
  const salt = randomBytes(16).toString("hex");
  const derived = (await deriveScryptAsync(password, salt)).toString("hex");
  return `${SCHEME}$${salt}$${derived}`;
}

/** Constant-time verify of a plaintext password against a stored hash (synchronous). */
export function verifyPassword(password: string, stored: string): boolean {
  if (password.length > PASSWORD_MAX_LENGTH) return false;
  const parsed = parseStoredHash(stored);
  if (!parsed) return false;

  const derived = scryptSync(password, parsed.salt, KEY_LENGTH);
  // timingSafeEqual throws on length mismatch — guard first.
  return (
    derived.length === parsed.expected.length &&
    timingSafeEqual(derived, parsed.expected)
  );
}

/** Non-blocking constant-time password verify on Node's libuv threadpool for web requests. */
export async function verifyPasswordAsync(
  password: string,
  stored: string,
): Promise<boolean> {
  if (password.length > PASSWORD_MAX_LENGTH) return false;
  const parsed = parseStoredHash(stored);
  if (!parsed) return false;

  const derived = await deriveScryptAsync(password, parsed.salt);
  // timingSafeEqual throws on length mismatch — guard first.
  return (
    derived.length === parsed.expected.length &&
    timingSafeEqual(derived, parsed.expected)
  );
}
