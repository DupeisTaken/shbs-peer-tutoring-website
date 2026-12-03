import { timingSafeEqual } from "crypto";

/**
 * Constant-time comparison of two hash or HMAC digest strings using UTF-8 bytes.
 * Guards byte length before calling `crypto.timingSafeEqual` so mismatched lengths
 * return `false` without throwing.
 */
export function hashesEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  return bufA.length === bufB.length && timingSafeEqual(bufA, bufB);
}
