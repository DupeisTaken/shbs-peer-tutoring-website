import { AsyncLocalStorage } from "node:async_hooks";
import { TRPCError } from "@trpc/server";
import type { Prisma } from "../../generated/prisma";
import type { AppPrismaClient } from "./db";
import { UsernameSnapshotConflict } from "./auth/username-snapshot";
import {
  databaseScope,
  getPrismaSavepointContext,
  getPrismaScopeStateIdentity,
  isPrismaTransactionClient,
  resolveTransactionClientIdentity,
  scopedDatabase,
  unwrapDatabaseClient,
  type ActiveTransactionBinding,
} from "./db-scope";
import {
  isLockDagEnforcementEnabled,
  withLockLedgerSavepoint,
  withTrackedAdvisoryLock,
} from "./lock-dag";
import {
  isDeadlockError,
  isLockNotAvailableError,
  isSerializationError,
  walkErrorChain,
} from "./pg-errors";
export type TransactionDb = Omit<
  AppPrismaClient,
  "$connect" | "$disconnect" | "$on" | "$use" | "$extends"
>;
export type DomainDb = AppPrismaClient | TransactionDb;

export const SERIALIZATION_CONFLICT_MESSAGE =
  "A concurrent change conflicted with this operation. Reload and try again.";

function hasUsernameSnapshotConflict(error: unknown): boolean {
  return walkErrorChain(
    error,
    (node) => node instanceof UsernameSnapshotConflict,
  );
}

/** Detect PostgreSQL SSI/serialization errors (P2034 / SQLSTATE 40001) and username-namespace
 * snapshot conflicts, including when nested inside error causes or Prisma adapter wrappers. */
export function isSerializationOrSnapshotConflict(error: unknown): boolean {
  return isSerializationError(error) || hasUsernameSnapshotConflict(error);
}

/** Detect PostgreSQL concurrency contention errors (SSI/serialization P2034/40001,
 * username-namespace snapshot conflicts, deadlocks 40P01, and lock-not-available/lock_timeout 55P03)
 * for HTTP 409 CONFLICT normalization at outer tRPC boundaries.
 *
 * Kept distinct from `isSerializationOrSnapshotConflict` so `inTransaction`'s automatic
 * `retrySerialization` loop never blindly retries long lock timeouts or deadlocks. */
export function isDatabaseContentionError(error: unknown): boolean {
  return (
    isSerializationOrSnapshotConflict(error) ||
    isDeadlockError(error) ||
    isLockNotAvailableError(error)
  );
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

type IsolationContext = {
  level: Prisma.TransactionIsolationLevel;
  token: object;
  clients: ReadonlySet<object>;
};

const isolationScope = new AsyncLocalStorage<IsolationContext>();

/** Track the isolation level of an externally started transaction in this async context. */
export function withIsolationScope<T>(
  level: Prisma.TransactionIsolationLevel,
  work: () => Promise<T>,
  client?: object,
): Promise<T> {
  const unwrapped = unwrapDatabaseClient(client);
  return isolationScope.run(
    {
      level,
      token: {},
      clients: new Set(unwrapped ? [unwrapped] : []),
    },
    work,
  );
}

/** Return true when executing inside an `inTransaction` or `withIsolationScope` transaction boundary. */
export function hasActiveTransactionScope(): boolean {
  return Boolean(isolationScope.getStore());
}

/** Return the active per-attempt transaction binding for Lock-DAG tracking. */
export function getActiveTransactionBinding():
  | ActiveTransactionBinding
  | undefined {
  const active = isolationScope.getStore();
  return active ? { token: active.token, clients: active.clients } : undefined;
}

export function assertCompatibleIsolation(
  requested?: Prisma.TransactionIsolationLevel,
): void {
  const active = isolationScope.getStore()?.level;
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
  if (scoped) return work(scopedDatabase(scoped));
  if (!("$transaction" in client)) return work(client);
  const active = isolationScope.getStore();
  const rawClient = unwrapDatabaseClient(client);
  const prismaScopeState = getPrismaScopeStateIdentity(client);
  const sameActiveMockTx = Boolean(
    active && !prismaScopeState && rawClient && active.clients.has(rawClient),
  );
  const nestedParentToken =
    prismaScopeState ??
    (sameActiveMockTx
      ? active!.token
      : rawClient && isPrismaTransactionClient(rawClient)
        ? rawClient
        : null);

  const { retrySerialization, ...prismaOptions } = options ?? {};
  const txOptions = {
    ...prismaOptions,
    maxWait: prismaOptions.maxWait ?? 10_000,
    timeout: prismaOptions.timeout ?? 20_000,
  };

  if (nestedParentToken) {
    // Nested Prisma 7 interactive `$transaction` savepoint shares the enclosing
    // PostgreSQL transaction; real Prisma transactions keep their stable
    // `scopeState` identity across async contexts while mocks keep `active.token`.
    const effectiveLevel =
      options?.isolationLevel ??
      (sameActiveMockTx ? active?.level : undefined) ??
      "ReadCommitted";
    return await client.$transaction(
      (innerTx) => {
        const nextClients = new Set(
          sameActiveMockTx ? (active?.clients ?? []) : [],
        );
        if (rawClient) nextClients.add(rawClient);
        const unwrappedInner = unwrapDatabaseClient(innerTx);
        if (unwrappedInner) nextClients.add(unwrappedInner);

        return isolationScope.run(
          {
            level: effectiveLevel,
            token: nestedParentToken,
            clients: nextClients,
          },
          () =>
            withLockLedgerSavepoint(nestedParentToken, () =>
              work(innerTx as unknown as TransactionDb),
            ),
        );
      },
      txOptions,
    );
  }

  const level = options?.isolationLevel ?? "ReadCommitted";
  const maxRetries =
    retrySerialization === true
      ? 2
      : typeof retrySerialization === "number"
        ? Math.max(0, Math.min(5, Math.floor(retrySerialization)))
        : 0;
  for (let attempt = 0; ; attempt++) {
    try {
      return await client.$transaction(
        (tx) => {
          const unwrappedTx = unwrapDatabaseClient(tx);
          return isolationScope.run(
            {
              level,
              token: {},
              clients: new Set(unwrappedTx ? [unwrappedTx] : []),
            },
            () => work(tx as unknown as TransactionDb),
          );
        },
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
  if (!isLockDagEnforcementEnabled()) {
    await client.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
    return;
  }
  const txIdentity = resolveTransactionClientIdentity(
    client,
    getActiveTransactionBinding(),
  );
  await withTrackedAdvisoryLock(
    txIdentity,
    key,
    "EXCLUSIVE",
    async () => {
      await client.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
    },
    getPrismaSavepointContext(client),
  );
}

/** Shared transaction-scoped advisory lock tracked by the Lock-DAG verifier so
 * shared-to-exclusive lock upgrades and ordering inversions are always caught. */
export async function lockEntityShared(
  client: TransactionDb,
  key: string,
): Promise<void> {
  if (!isLockDagEnforcementEnabled()) {
    await client.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtextextended(${key}, 0))`;
    return;
  }
  const txIdentity = resolveTransactionClientIdentity(
    client,
    getActiveTransactionBinding(),
  );
  await withTrackedAdvisoryLock(
    txIdentity,
    key,
    "SHARED",
    async () => {
      await client.$executeRaw`SELECT pg_advisory_xact_lock_shared(hashtextextended(${key}, 0))`;
    },
    getPrismaSavepointContext(client),
  );
}
