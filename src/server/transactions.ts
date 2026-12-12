import { AsyncLocalStorage } from "node:async_hooks";
import { TRPCError } from "@trpc/server";
import type { Prisma, PrismaClient } from "../../generated/prisma";
import {
  isSerializationFailure,
  UsernameSnapshotConflict,
} from "./auth/username-snapshot";
import { databaseScope, scopedDatabase } from "./db-scope";
export type TransactionDb = Prisma.TransactionClient;
export type DomainDb = PrismaClient | TransactionDb;

export const SERIALIZATION_CONFLICT_MESSAGE =
  "A concurrent change conflicted with this operation. Reload and try again.";

function hasUsernameSnapshotConflict(error: unknown): boolean {
  if (error instanceof UsernameSnapshotConflict) return true;
  if (!error || typeof error !== "object") return false;
  const record = error as { cause?: unknown };
  return hasUsernameSnapshotConflict(record.cause);
}

/** Detect PostgreSQL SSI/serialization errors (P2034 / SQLSTATE 40001) and username-namespace
 * snapshot conflicts, including when nested inside error causes or Prisma adapter wrappers. */
export function isSerializationOrSnapshotConflict(error: unknown): boolean {
  return isSerializationFailure(error) || hasUsernameSnapshotConflict(error);
}

/** Convert a serialization or snapshot conflict into an HTTP 409 tRPC CONFLICT error. */
export function serializationConflictError(
  cause: unknown,
  message = SERIALIZATION_CONFLICT_MESSAGE,
): TRPCError {
  return new TRPCError({ code: "CONFLICT", message, cause });
}

export type TransactionOptions = {
  isolationLevel?: Prisma.TransactionIsolationLevel;
  timeout?: number;
  maxWait?: number;
  /** Opt-in bounded retry on P2034/40001/UsernameSnapshotConflict at the outer boundary.
   * Disabled by default so non-idempotent side-effecting writers never double-execute. */
  retrySerialization?: boolean | number;
};

const isolationRank: Record<Prisma.TransactionIsolationLevel, number> = {
  ReadUncommitted: 1,
  ReadCommitted: 2,
  RepeatableRead: 3,
  Serializable: 4,
};

const isolationScope =
  new AsyncLocalStorage<Prisma.TransactionIsolationLevel>();

/** Track the isolation level of an externally started transaction in this async context. */
export function withIsolationScope<T>(
  level: Prisma.TransactionIsolationLevel,
  work: () => Promise<T>,
): Promise<T> {
  return isolationScope.run(level, work);
}

/** Return true when executing inside an `inTransaction` or `withIsolationScope` transaction boundary. */
export function hasActiveTransactionScope(): boolean {
  return Boolean(isolationScope.getStore());
}

export function assertCompatibleIsolation(
  requested?: Prisma.TransactionIsolationLevel,
): void {
  const active = isolationScope.getStore();
  if (active && requested && isolationRank[requested] > isolationRank[active]) {
    throw new Error(
      `Cannot nest ${requested} transaction inside active ${active} transaction.`,
    );
  }
}

/** Extract safe, non-PII diagnostic metadata from an unknown error for server logs. */
export function safeErrorMeta(
  error: unknown,
): Record<string, string | number> {
  if (!error || typeof error !== "object") return { type: typeof error };
  const record = error as Record<string, unknown>;
  const meta: Record<string, string | number> = {};
  if (typeof record.name === "string" && record.name.length <= 64) {
    meta.name = record.name;
  }
  for (const key of ["code", "errno", "syscall", "command"] as const) {
    const value = record[key];
    if (typeof value === "string" && value.length <= 64) meta[key] = value;
    else if (typeof value === "number" && Number.isFinite(value))
      meta[key] = value;
  }
  for (const key of ["responseCode", "statusCode"] as const) {
    const value = record[key];
    if (typeof value === "number" && Number.isFinite(value)) meta[key] = value;
  }
  const cause = record.cause;
  if (cause && typeof cause === "object" && "code" in cause) {
    const causeCode = (cause as Record<string, unknown>).code;
    if (typeof causeCode === "string" && causeCode.length <= 64) {
      meta.causeCode = causeCode;
    }
  }
  return Object.keys(meta).length ? meta : { name: "UnknownError" };
}

/** Compose helpers with an existing decision transaction instead of opening a nested one. */
export async function inTransaction<T>(
  client: DomainDb,
  work: (tx: TransactionDb) => Promise<T>,
  options?: TransactionOptions,
): Promise<T> {
  assertCompatibleIsolation(options?.isolationLevel);
  const scoped = databaseScope.getStore();
  if (scoped) return work(scopedDatabase(scoped as PrismaClient));
  if (!("$transaction" in client)) return work(client);
  const level = options?.isolationLevel ?? "ReadCommitted";
  const { retrySerialization, ...prismaOptions } = options ?? {};
  const maxRetries =
    retrySerialization === true
      ? 2
      : typeof retrySerialization === "number"
        ? Math.max(0, Math.min(5, Math.floor(retrySerialization)))
        : 0;
  const txOptions = { timeout: 20000, ...prismaOptions };
  for (let attempt = 0; ; attempt++) {
    try {
      return await client.$transaction(
        (tx) => isolationScope.run(level, () => work(tx)),
        txOptions,
      );
    } catch (error) {
      if (attempt >= maxRetries || !isSerializationOrSnapshotConflict(error)) {
        throw error;
      }
    }
  }
}

/** Database locks serialize repeated submissions and decisions across server instances. */
export async function lockEntity(
  client: TransactionDb,
  key: string,
): Promise<void> {
  await client.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
}
