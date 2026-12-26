/** Pure request invalidity schemas, types, and predicates; no DB locks or notice dispatch. */
import { TRPCError } from "@trpc/server";
import { z } from "zod";

/** Reasons are required even when clearing a flag, so both directions remain explainable. */
export const requestInvalidityInput = z.object({
  id: z.string().min(1).max(128),
  invalid: z.boolean(),
  reason: z.string().trim().min(1).max(1000),
  expectedInvalidityVersion: z.number().int().nonnegative(),
});

export const emptyRequestInvalidity = {
  isInvalid: false,
  invalidReason: null,
  invalidatedAt: null,
  invalidatedById: null,
  invalidatedByName: null,
  invalidityVersion: 0,
};

export type Invalidity = {
  invalidReason: string | null;
  invalidatedAt: Date | null;
  invalidatedById: string | null;
  invalidatedByName: string | null;
  invalidityVersion: number;
};

/** Return review text only to authorized staff; a badge alone is safe for read-only lists. */
export function requestInvalidity(row: Invalidity, privateDetails = true) {
  return {
    isInvalid: !!row.invalidatedAt,
    invalidReason: privateDetails ? row.invalidReason : null,
    invalidatedAt: privateDetails ? row.invalidatedAt : null,
    invalidatedById: privateDetails ? row.invalidatedById : null,
    invalidatedByName: privateDetails ? row.invalidatedByName : null,
    invalidityVersion: privateDetails ? row.invalidityVersion : 0,
  };
}

export function assertRequestProcessable(row: { invalidatedAt: Date | null }) {
  if (row.invalidatedAt)
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message:
        "This request is flagged as invalid. Clear its flag before processing it.",
    });
}
