/**
 * Password hashing for the Credentials provider. Dependency-free (Node's built-in
 * `crypto` scrypt) so there is no native module to build on Windows/Docker.
 *
 * Node runtime only — never import this into edge code (e.g. `middleware.ts`).
 *
 * Stored formats:
 * - Current: `scrypt2$<N>$<r>$<p>$<salt-hex>$<hash-hex>` (default N=32768, r=8, p=1)
 * - Legacy:  `scrypt$<salt-hex>$<hash-hex>` (Node defaults: N=16384, r=8, p=1)
 */
import {
  randomBytes,
  scrypt,
  scryptSync,
  timingSafeEqual,
  type ScryptOptions,
} from "crypto";
import {
  newPasswordLengthError,
  PASSWORD_MAX_LENGTH,
} from "~/lib/password-contract";

const KEY_LENGTH = 64;
const LEGACY_SCHEME = "scrypt";
const CURRENT_SCHEME = "scrypt2";

/** Safe parameters within Node's memory budget and 1 GiB container cap (32 MiB working set). */
export const CURRENT_SCRYPT_PARAMS = {
  N: 32768,
  r: 8,
  p: 1,
  maxmem: 64 * 1024 * 1024,
} as const;

const MIN_SCRYPT_N = 16384;
const MAX_SCRYPT_N = 65536;
const MAX_SCRYPT_R = 16;
const MAX_SCRYPT_P = 4;
const MAX_SCRYPT_WORKING_SET_BYTES = 64 * 1024 * 1024;
const HEX_RE = /^[0-9a-f]+$/i;

/** Bounded async scrypt admission gate: bounds peak RSS (~4 * 32 MiB = 128 MiB) and fails fast on burst saturation. */
const DEFAULT_SCRYPT_MAX_CONCURRENT = 4;
const DEFAULT_SCRYPT_MAX_QUEUE = 32;

let scryptMaxConcurrent = DEFAULT_SCRYPT_MAX_CONCURRENT;
let scryptMaxQueue = DEFAULT_SCRYPT_MAX_QUEUE;
let scryptActiveCount = 0;
const scryptWaitQueue: Array<() => void> = [];

export class ScryptOverloadedError extends Error {
  constructor() {
    super("Password verification capacity exceeded; retry shortly.");
    this.name = "ScryptOverloadedError";
  }
}

/** Test-only helper to exercise bounded scrypt concurrency and queue saturation deterministically. */
export function configureScryptGateForTest(options?: {
  maxConcurrent?: number;
  maxQueue?: number;
}): void {
  scryptMaxConcurrent = options?.maxConcurrent ?? DEFAULT_SCRYPT_MAX_CONCURRENT;
  scryptMaxQueue = options?.maxQueue ?? DEFAULT_SCRYPT_MAX_QUEUE;
}

async function withScryptSlot<T>(work: () => Promise<T>): Promise<T> {
  if (scryptActiveCount >= scryptMaxConcurrent) {
    if (scryptWaitQueue.length >= scryptMaxQueue) {
      throw new ScryptOverloadedError();
    }
    await new Promise<void>((resolve) => {
      scryptWaitQueue.push(resolve);
    });
  }
  scryptActiveCount++;
  try {
    return await work();
  } finally {
    scryptActiveCount--;
    const next = scryptWaitQueue.shift();
    if (next) next();
  }
}

function deriveScryptAsync(
  password: string,
  salt: string,
  options?: ScryptOptions,
): Promise<Buffer> {
  return withScryptSlot(
    () =>
      new Promise((resolve, reject) => {
        const callback = (err: Error | null, derivedKey: Buffer) => {
          if (err) reject(err);
          else resolve(derivedKey);
        };
        if (options) {
          scrypt(password, salt, KEY_LENGTH, options, callback);
        } else {
          scrypt(password, salt, KEY_LENGTH, callback);
        }
      }),
  );
}

interface ParsedStoredHash {
  salt: string;
  expected: Buffer;
  options?: ScryptOptions;
}

function isPowerOfTwo(n: number): boolean {
  return Number.isSafeInteger(n) && n > 0 && (n & (n - 1)) === 0;
}

function parseStoredHash(stored: string): ParsedStoredHash | null {
  const parts = stored.split("$");
  if (parts.length === 3 && parts[0] === LEGACY_SCHEME) {
    const [, salt, hash] = parts;
    if (!salt || !hash || !HEX_RE.test(hash) || hash.length !== KEY_LENGTH * 2) {
      return null;
    }
    return { salt, expected: Buffer.from(hash, "hex") };
  }
  if (parts.length === 6 && parts[0] === CURRENT_SCHEME) {
    const [, nStr, rStr, pStr, salt, hash] = parts;
    if (!nStr || !rStr || !pStr || !salt || !hash) return null;
    if (
      !/^\d+$/.test(nStr) ||
      !/^\d+$/.test(rStr) ||
      !/^\d+$/.test(pStr) ||
      !HEX_RE.test(salt) ||
      !HEX_RE.test(hash) ||
      hash.length !== KEY_LENGTH * 2
    ) {
      return null;
    }
    const N = Number(nStr);
    const r = Number(rStr);
    const p = Number(pStr);
    if (
      !isPowerOfTwo(N) ||
      N < MIN_SCRYPT_N ||
      N > MAX_SCRYPT_N ||
      !Number.isSafeInteger(r) ||
      r < 1 ||
      r > MAX_SCRYPT_R ||
      !Number.isSafeInteger(p) ||
      p < 1 ||
      p > MAX_SCRYPT_P
    ) {
      return null;
    }
    const workingSet = 128 * N * r;
    if (workingSet > MAX_SCRYPT_WORKING_SET_BYTES) return null;
    return {
      salt,
      expected: Buffer.from(hash, "hex"),
      options: {
        N,
        r,
        p,
        maxmem: Math.max(32 * 1024 * 1024, workingSet * 2),
      },
    };
  }
  return null;
}

const COMMON_WEAK_PASSWORDS: ReadonlySet<string> = new Set([
  "password",
  "password1",
  "password12",
  "password123",
  "password1234",
  "password!",
  "passw0rd",
  "p@ssword",
  "p@ssw0rd",
  "12345678",
  "123456789",
  "1234567890",
  "12341234",
  "12344321",
  "87654321",
  "00000000",
  "11111111",
  "22222222",
  "66666666",
  "88888888",
  "99999999",
  "aaaaaaaa",
  "qwerty12",
  "qwerty123",
  "qwertyui",
  "qwertyuiop",
  "asdfghjk",
  "asdf1234",
  "zxcvbnm1",
  "abcd1234",
  "abcdefgh",
  "abc12345",
  "1qaz2wsx",
  "qazwsxedc",
  "letmein1",
  "letmein123",
  "welcome1",
  "welcome123",
  "admin123",
  "admin1234",
  "administrator",
  "changeme",
  "changeme1",
  "changeme123",
  "iloveyou",
  "sunshine",
  "princess",
  "football",
  "football1",
  "baseball",
  "baseball1",
  "trustno1",
  "superman",
  "monkey12",
  "dragon12",
  "master12",
  "shadow12",
  "shbs1234",
  "peertutoring",
  "tutoring",
  "student1",
  "student123",
  "tutor123",
  "teacher1",
  "school123",
]);

/**
 * Policy validation for newly created, changed, or reset passwords.
 * Never apply this to sign-in verification so existing accounts remain able to authenticate.
 */
export function newPasswordPolicyError(
  password: string,
  context?: {
    email?: string | null;
    username?: string | null;
    minimum?: number;
  },
): string | null {
  const lengthError = newPasswordLengthError(password, context?.minimum);
  if (lengthError) return lengthError;

  const normalized = password.trim().toLowerCase();
  if (COMMON_WEAK_PASSWORDS.has(normalized)) {
    return "Choose a less common password.";
  }

  const email = context?.email?.trim().toLowerCase();
  if (email && normalized === email) {
    return "Password cannot match your email address.";
  }

  const username = context?.username?.trim().toLowerCase();
  if (username && normalized === username) {
    return "Password cannot match your username.";
  }

  return null;
}

/** Hash a plaintext password with a fresh random salt (synchronous; for CLI/scripts/tests). */
export function hashPassword(password: string): string {
  const salt = randomBytes(16).toString("hex");
  const { N, r, p, maxmem } = CURRENT_SCRYPT_PARAMS;
  const derived = scryptSync(password, salt, KEY_LENGTH, {
    N,
    r,
    p,
    maxmem,
  }).toString("hex");
  return `${CURRENT_SCHEME}$${N}$${r}$${p}$${salt}$${derived}`;
}

/** Non-blocking password hash on Node's libuv threadpool for web requests. */
export async function hashPasswordAsync(password: string): Promise<string> {
  const salt = randomBytes(16).toString("hex");
  const { N, r, p, maxmem } = CURRENT_SCRYPT_PARAMS;
  const derived = (
    await deriveScryptAsync(password, salt, { N, r, p, maxmem })
  ).toString("hex");
  return `${CURRENT_SCHEME}$${N}$${r}$${p}$${salt}$${derived}`;
}

/** Constant-time verify of a plaintext password against a stored hash (synchronous). */
export function verifyPassword(password: string, stored: string): boolean {
  if (password.length > PASSWORD_MAX_LENGTH) return false;
  const parsed = parseStoredHash(stored);
  if (!parsed) return false;

  const derived = parsed.options
    ? scryptSync(password, parsed.salt, KEY_LENGTH, parsed.options)
    : scryptSync(password, parsed.salt, KEY_LENGTH);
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

  const derived = await deriveScryptAsync(password, parsed.salt, parsed.options);
  // timingSafeEqual throws on length mismatch — guard first.
  return (
    derived.length === parsed.expected.length &&
    timingSafeEqual(derived, parsed.expected)
  );
}
