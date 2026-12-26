import { TRPCError } from "@trpc/server";
import type { TransactionDb } from "~/server/transactions";
import type { Prisma } from "../../../../generated/prisma";

export interface ProposalEvidenceOptions {
  includeRoomBlockContext?: boolean;
  includeAuthorityContext?: boolean;
  actorId?: string;
  includeReviewPresentation?: boolean;
  includeReviewReferences?: boolean;
  prelockedScope?: boolean;
}

export interface TargetCaptureContext {
  client: TransactionDb;
  operation: string;
  primary: string;
  input: unknown;
  fields: Record<string, unknown>;
  evidence: ProposalEvidenceOptions;
  capturedTargets: (
    targets: Record<string, unknown>,
  ) => Promise<Record<string, Prisma.InputJsonValue>>;
}

export function toTimestampMs(value: unknown): number | null {
  if (value instanceof Date) return value.getTime();
  if (typeof value === "string" || typeof value === "number") {
    const parsed = new Date(value).getTime();
    return Number.isNaN(parsed) ? null : parsed;
  }
  return null;
}

/** Verify that both the caller's optional expected order snapshot and submitted
 * full-permutation IDs match the live ordered IDs, throwing CONFLICT otherwise. */
export function assertExpectedOrderIds(
  currentIds: readonly string[],
  expectedIds: unknown,
  submittedIds: unknown,
  message: string,
  submittedMismatchMessage = message,
): void {
  if (
    Array.isArray(expectedIds) &&
    JSON.stringify(currentIds) !== JSON.stringify(expectedIds)
  ) {
    throw new TRPCError({ code: "CONFLICT", message });
  }
  const ids = Array.isArray(submittedIds)
    ? submittedIds.filter((id): id is string => typeof id === "string")
    : [];
  if (
    ids.length !== currentIds.length ||
    new Set(ids).size !== currentIds.length ||
    currentIds.some((id) => !ids.includes(id))
  ) {
    throw new TRPCError({
      code: "CONFLICT",
      message: submittedMismatchMessage,
    });
  }
}
