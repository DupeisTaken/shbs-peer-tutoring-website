import type { Prisma, PrismaClient } from "../../generated/prisma";
import { databaseScope, scopedDatabase } from "./db-scope";
export type TransactionDb = Prisma.TransactionClient;
export type DomainDb = PrismaClient | TransactionDb;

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
  options?: {
    isolationLevel?: Prisma.TransactionIsolationLevel;
    timeout?: number;
    maxWait?: number;
  },
): Promise<T> {
  const scoped = databaseScope.getStore();
  if (scoped) return work(scopedDatabase(scoped as PrismaClient));
  return "$transaction" in client
    ? client.$transaction(work, { timeout: 20000, ...options })
    : work(client);
}

/** Database locks serialize repeated submissions and decisions across server instances. */
export async function lockEntity(
  client: TransactionDb,
  key: string,
): Promise<void> {
  await client.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
}
