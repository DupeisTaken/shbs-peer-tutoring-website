import { z } from "zod";

const emailAddressSchema = z.string().trim().email();

/**
 * Shared client-side email check aligned with server `z.string().email()` schemas.
 * Trims surrounding whitespace so client validation matches trimmed payloads.
 */
export function isValidEmailAddress(value: string): boolean {
  return emailAddressSchema.safeParse(value).success;
}
