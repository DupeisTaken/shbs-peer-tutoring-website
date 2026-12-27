import { AsyncLocalStorage } from "node:async_hooks";
import type { AppPrismaClient } from "./db";
import type { DomainDb, TransactionDb } from "./transactions";
import {
  isNotifyTrackedModel,
  notificationsForModelMutation,
  WRITE_METHODS,
  type NotifyEntry,
} from "./realtime/model-channels";
import {
  hasActiveNotifyListeners,
  publishPgNotifications,
} from "./realtime/notify-bus";

/** Approval replay must include legacy helpers which import the shared db directly.
 * Async-local scope keeps those writes in the decision transaction without crossing requests. */
const databaseScopeToken = new AsyncLocalStorage<{
  client: object;
  token: object;
}>();
const rawDatabaseScope = new AsyncLocalStorage<TransactionDb>();
const originalDatabaseScopeRun = rawDatabaseScope.run.bind(rawDatabaseScope);
rawDatabaseScope.run = function runWithScopedLedgerToken<
  R,
  TArgs extends unknown[],
>(store: TransactionDb, callback: (...args: TArgs) => R, ...args: TArgs): R {
  const unwrapped = unwrapDatabaseClient(store);
  if (!unwrapped) {
    return originalDatabaseScopeRun(store, callback, ...args);
  }
  const existing = databaseScopeToken.getStore();
  if (existing?.client === unwrapped) {
    return originalDatabaseScopeRun(store, callback, ...args);
  }
  return databaseScopeToken.run({ client: unwrapped, token: {} }, () =>
    originalDatabaseScopeRun(store, callback, ...args),
  );
};
export const databaseScope = rawDatabaseScope;
export const approvalScope = new AsyncLocalStorage<string>();
const txNotifyScope = new AsyncLocalStorage<Map<string, NotifyEntry>>();
const pendingBatchNotifies = new WeakMap<object, NotifyEntry[]>();
const unwrappedPromises = new WeakMap<object, unknown>();
const notifyDelegateCache = new WeakMap<object, WeakMap<object, object>>();

function shouldTrackNotify(): boolean {
  return (
    (!process.env.VITEST && process.env.NODE_ENV !== "test") ||
    hasActiveNotifyListeners()
  );
}

export type AuditActor = { id: string; name: string | null; role: string };
/** Evidence interception is request-local; secrets never become transport input. */
export const auditActorScope = new AsyncLocalStorage<AuditActor>();
export const auditCaptureScope = new AsyncLocalStorage<{
  delegate: (name: string, value: object) => object;
}>();
export const afterCommitScope = new AsyncLocalStorage<{
  effects: Array<() => Promise<void>>; committed: boolean; onFailure: () => Promise<void>;
  /** Root client retained by the actual transaction owner for post-commit work. */
  database?: DomainDb;
}>();

/** Capture this only for a post-commit effect: a resolver's injected client may
 * otherwise still reference its closed transaction after databaseScope ends. */
export function afterCommitDatabase(fallback: DomainDb): DomainDb {
  return afterCommitScope.getStore()?.database ?? fallback;
}

/** Return true only when an outer owner will run this effect after its commit. */
export function deferUntilCommit(effect: () => Promise<void>): boolean {
  const queue = afterCommitScope.getStore();
  if (!queue || queue.committed) return false;
  queue.effects.push(effect);
  return true;
}

/** An owned transaction releases effects immediately at commit, so its resolver's
 * existing post-commit delivery code can still report actual transport outcomes. */
export async function flushCommittedEffects() {
  const queue = afterCommitScope.getStore();
  if (!queue || queue.committed) return;
  queue.committed = true;
  for (const effect of queue.effects) {
    try { await effect(); } catch {
      try { await queue.onFailure(); } catch {
        // The primary audit is already durable. Never invite resubmission of its
        // applied write by turning a delivery/diagnostic outage into a write failure.
        console.error("[audit] Could not record delivery failure after committed change.");
      }
    }
  }
  queue.effects.length = 0;
}

/** Ensure deferred post-commit effects flush strictly after a top-level transaction commits
 * when no outer afterCommitScope owns the commit lifecycle. Never flushes on rollback. */
export async function runWithAfterCommitScope<T>(
  db: DomainDb,
  work: () => Promise<T>,
): Promise<T> {
  const existing = afterCommitScope.getStore();
  if (
    (existing && !existing.committed) ||
    databaseScope.getStore() ||
    !("$transaction" in db)
  ) {
    return work();
  }
  const queue = {
    database: db,
    effects: [] as Array<() => Promise<void>>,
    committed: false,
    onFailure: async () => undefined,
  };
  const result = await afterCommitScope.run(queue, work);
  await afterCommitScope.run(queue, flushCommittedEffects);
  return result;
}

/** Internal publication authority is scoped to one already-reviewed immutable draft,
 * one reviewer and one operation. HTTP input cannot create this scope. */
export const translationPublicationScope = new AsyncLocalStorage<{ reviewerId: string; operation: string }>();
export function isTranslationPublication(userId: string, role: string, path: string) {
  const scope = translationPublicationScope.getStore();
  return !!scope && scope.reviewerId === userId && ["HEAD", "ADMIN"].includes(role) &&
    (scope.operation === path || scope.operation.split(".").at(-1) === path);
}

function recordNotifyEntries(
  collector: Map<string, NotifyEntry>,
  entries: readonly NotifyEntry[],
): void {
  for (const entry of entries) {
    collector.set(`${entry.channel}\0${entry.payload}`, entry);
  }
}

/**
 * Buffer PG NOTIFY entries into the active `scopedDatabase` transaction or
 * `afterCommitScope` so raw-SQL writes emit strictly after commit and never on
 * rollback. Returns `true` when buffered into a commit-owned scope.
 */
export function recordTxNotifications(
  entries: readonly NotifyEntry[],
  fallbackDatabase?: unknown,
): boolean {
  if (!entries.length || !shouldTrackNotify()) return true;
  const collector = txNotifyScope.getStore();
  if (collector) {
    recordNotifyEntries(collector, entries);
    return true;
  }
  const commitQueue = afterCommitScope.getStore();
  if (commitQueue && !commitQueue.committed) {
    const target = commitQueue.database ?? fallbackDatabase;
    deferUntilCommit(() => publishPgNotifications(target, entries));
    return true;
  }
  return false;
}

/**
 * Emit PG NOTIFY entries strictly after commit. Inside a `scopedDatabase`
 * transaction or `afterCommitScope`, buffers until commit; outside any active
 * transaction scope on a root client (never a caller-owned TransactionDb),
 * publishes immediately when notify tracking is active.
 */
export function notifyAfterCommit(
  database: unknown,
  entries: readonly NotifyEntry[],
): void {
  if (!entries.length || !shouldTrackNotify()) return;
  if (recordTxNotifications(entries, database)) return;
  if (databaseScope.getStore()) return;
  // Never publish immediately for a caller-owned transaction client that lacks
  // a root `$transaction` boundary (commit/rollback has not settled yet).
  if (
    !database ||
    typeof database !== "object" ||
    !("$transaction" in database)
  ) {
    return;
  }
  const base = databaseBases.get(database) ?? database;
  void publishPgNotifications(base, entries);
}

function wrapDelegateWithNotify(
  modelName: string,
  delegate: object,
  notifyBase: object,
): object {
  let byBase = notifyDelegateCache.get(notifyBase);
  const cached = byBase?.get(delegate);
  if (cached) return cached;
  const wrapped = new Proxy(delegate, {
    get(target, prop, receiver) {
      const value: unknown = Reflect.get(target, prop, receiver);
      if (
        typeof prop !== "string" ||
        typeof value !== "function" ||
        !WRITE_METHODS.has(prop)
      ) {
        return value;
      }
      const fn = value as (...args: unknown[]) => unknown;
      return (...args: unknown[]): unknown => {
        const entries = notificationsForModelMutation(modelName, prop, args);
        if (!entries.length) {
          return Reflect.apply(fn, target, args);
        }
        const collector = txNotifyScope.getStore();
        if (collector) {
          recordNotifyEntries(collector, entries);
          return Reflect.apply(fn, target, args);
        }
        const commitQueue = afterCommitScope.getStore();
        if (commitQueue && !commitQueue.committed) {
          const targetDb = commitQueue.database ?? notifyBase;
          deferUntilCommit(() => publishPgNotifications(targetDb, entries));
          return Reflect.apply(fn, target, args);
        }
        const result: unknown = Reflect.apply(fn, target, args);
        if (!result || typeof result !== "object") return result;
        pendingBatchNotifies.set(result, entries);
        let published = false;
        const proxy = new Proxy(result, {
          get(pTarget, pKey) {
            if (pKey === "then") {
              const origThen = Reflect.get(pTarget, "then") as
                | ((
                    onFulfilled?: ((v: unknown) => unknown) | null,
                    onRejected?: ((e: unknown) => unknown) | null,
                  ) => unknown)
                | undefined;
              if (typeof origThen !== "function") return origThen;
              return (
                onFulfilled?: ((v: unknown) => unknown) | null,
                onRejected?: ((e: unknown) => unknown) | null,
              ) =>
                origThen.call(
                  pTarget,
                  (resolved: unknown) => {
                    if (!published) {
                      published = true;
                      pendingBatchNotifies.delete(pTarget);
                      void publishPgNotifications(notifyBase, entries);
                    }
                    return onFulfilled ? onFulfilled(resolved) : resolved;
                  },
                  onRejected,
                );
            }
            const propVal: unknown = Reflect.get(pTarget, pKey);
            return typeof propVal === "function"
              ? (propVal as (...args: unknown[]) => unknown).bind(pTarget)
              : propVal;
          },
        });
        unwrappedPromises.set(proxy, result);
        pendingBatchNotifies.set(proxy, entries);
        return proxy;
      };
    },
  });
  if (!byBase) {
    byBase = new WeakMap();
    notifyDelegateCache.set(notifyBase, byBase);
  }
  byBase.set(delegate, wrapped);
  return wrapped;
}

const RAW_SQL_METHODS = new Set(["$queryRaw", "$executeRaw"]);

type SqlTagFn = (
  strings: TemplateStringsArray | readonly string[],
  ...values: unknown[]
) => unknown;

function isSqlFragment(
  value: unknown,
): value is { strings: readonly string[]; values: readonly unknown[] } {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  if (
    typeof proto !== "object" ||
    proto === null ||
    proto === Object.prototype
  ) {
    return false;
  }
  // Verify the `@prisma/client-runtime-utils` Sql class shape without relying
  // on constructor.name (which Turbopack may mangle) so plain JS/JSON objects
  // can never be promoted into raw SQL text.
  for (const getter of ["sql", "statement", "text"] as const) {
    if (typeof Object.getOwnPropertyDescriptor(proto, getter)?.get !== "function") {
      return false;
    }
  }
  if (typeof (proto as { inspect?: unknown }).inspect !== "function") {
    return false;
  }
  const strings = (value as { strings?: unknown }).strings;
  const values = (value as { values?: unknown }).values;
  if (!Array.isArray(strings) || !Array.isArray(values)) {
    return false;
  }
  if (strings.length < 1 || strings.length !== values.length + 1) {
    return false;
  }
  return strings.every((part) => typeof part === "string");
}

/**
 * Reconstruct `Prisma.sql` fragments using the primary global `PrismaClient`
 * bundle's `sql` tag. Next.js Turbopack compiles separate route bundles that
 * each embed their own `Sql` class; without re-tagging, `instanceof Sql`
 * fails inside `$queryRaw` and serializes fragments as JSON parameters.
 */
function normalizeRawSqlArg(
  value: unknown,
  sqlTag: SqlTagFn,
  seen = new WeakSet<object>(),
): unknown {
  if (!isSqlFragment(value)) return value;
  if (seen.has(value)) return value;
  seen.add(value);
  const normalizedValues = value.values.map((v) =>
    normalizeRawSqlArg(v, sqlTag, seen),
  );
  return sqlTag(value.strings, ...normalizedValues);
}

function getPrimarySqlTag(): SqlTagFn | undefined {
  return (globalThis as { prismaSql?: SqlTagFn }).prismaSql;
}

export function scopedDatabase<TClient extends DomainDb = AppPrismaClient>(
  base: TClient,
): TClient {
  base = (databaseBases.get(base) as TClient | undefined) ?? base;
  const proxy = new Proxy(base, {
    get(target, key) {
      const current = databaseScope.getStore();
      const tx = current
        ? ((databaseBases.get(current) as TransactionDb | undefined) ?? current)
        : undefined;
      if (tx && key === "$transaction") {
        // Existing handlers use both Prisma transaction forms. Compose, never nest.
        return (
          work:
            ((client: TransactionDb) => Promise<unknown>) | Promise<unknown>[],
        ) => {
          if (typeof work === "function") return work(scopedDatabase(tx));
          return (async () => {
            const results: unknown[] = [];
            for (const statement of work) results.push(await statement);
            return results;
          })();
        };
      }
      const client = tx ?? target;
      const value: unknown = Reflect.get(client, key);
      if (typeof key === "string" && !key.startsWith("$") && value && typeof value === "object") {
        const capture = auditCaptureScope.getStore();
        const delegate = capture ? capture.delegate(key, value) : value;
        if (shouldTrackNotify() && isNotifyTrackedModel(key)) {
          return wrapDelegateWithNotify(key, delegate, target);
        }
        return delegate;
      }
      if (!tx && key === "$transaction" && typeof value === "function") {
        const hasAuditCapture = Boolean(auditCaptureScope.getStore());
        const trackNotify = shouldTrackNotify();
        if (hasAuditCapture || trackNotify) {
          // Preserve the transaction owner's options/retry boundary while making its
          // explicitly passed client participate in evidence interception and post-commit
          // PG NOTIFY (without altering `databaseScope` unless `auditCaptureScope` is active).
          return async (
            work: ((client: TransactionDb) => Promise<unknown>) | Promise<unknown>[],
            options?: unknown,
          ) => {
            const queue = hasAuditCapture ? afterCommitScope.getStore() : undefined;
            const firstEffect = queue?.effects.length ?? 0;
            const parentCollector = trackNotify
              ? txNotifyScope.getStore()
              : undefined;
            const collector = trackNotify ? new Map<string, NotifyEntry>() : null;
            let result: unknown;
            try {
              if (typeof work === "function") {
                result = await Reflect.apply(
                  value as (...args: unknown[]) => unknown,
                  target,
                  [
                    (inner: TransactionDb) => {
                      const wrappedInner = scopedDatabase(inner);
                      const runWork = () =>
                        collector
                          ? txNotifyScope.run(collector, () => work(wrappedInner))
                          : work(wrappedInner);
                      return hasAuditCapture
                        ? databaseScope.run(inner, runWork)
                        : runWork();
                    },
                    options,
                  ],
                );
              } else {
                const rawWork = collector
                  ? work.map((item) => {
                      const candidate: unknown = item;
                      if (candidate && typeof candidate === "object") {
                        const entries = pendingBatchNotifies.get(candidate);
                        if (entries) {
                          recordNotifyEntries(collector, entries);
                          pendingBatchNotifies.delete(candidate);
                        }
                        const raw = unwrappedPromises.get(candidate);
                        if (raw && typeof raw === "object") {
                          pendingBatchNotifies.delete(raw);
                          return raw;
                        }
                      }
                      return candidate;
                    })
                  : work;
                result = await Reflect.apply(
                  value as (...args: unknown[]) => unknown,
                  target,
                  [rawWork, options],
                );
              }
            } catch (error) {
              queue?.effects.splice(firstEffect);
              throw error;
            }
            if (hasAuditCapture) {
              await flushCommittedEffects();
            }
            if (collector && collector.size > 0) {
              if (parentCollector) {
                // Nested savepoint: promote notifications into the enclosing
                // transaction collector so rollback discards them and only the
                // outermost commit broadcasts via the root non-tx client.
                recordNotifyEntries(parentCollector, [...collector.values()]);
              } else if (!isPrismaTransactionClient(target)) {
                void publishPgNotifications(target, [...collector.values()]);
              } else {
                const commitQueue = afterCommitScope.getStore();
                if (commitQueue && !commitQueue.committed && commitQueue.database) {
                  const entries = [...collector.values()];
                  const rootDb = commitQueue.database;
                  deferUntilCommit(() => publishPgNotifications(rootDb, entries));
                }
              }
            }
            return result;
          };
        }
      }
      if (
        typeof key === "string" &&
        RAW_SQL_METHODS.has(key) &&
        typeof value === "function"
      ) {
        const fn = value as (...args: unknown[]) => unknown;
        return (...args: unknown[]) => {
          const sqlTag = getPrimarySqlTag();
          if (sqlTag && args.length > 0) {
            if (
              Array.isArray(args[0]) &&
              Array.isArray((args[0] as { raw?: unknown }).raw)
            ) {
              const [strings, ...rest] = args;
              return Reflect.apply(fn, client, [
                strings,
                ...rest.map((item) => normalizeRawSqlArg(item, sqlTag)),
              ]);
            }
            if (isSqlFragment(args[0])) {
              return Reflect.apply(fn, client, [
                normalizeRawSqlArg(args[0], sqlTag),
                ...args.slice(1),
              ]);
            }
          }
          return Reflect.apply(fn, client, args);
        };
      }
      const bound: unknown =
        typeof value === "function" ? value.bind(client) : value;
      return bound;
    },
    has(target, key) {
      const current = databaseScope.getStore();
      if (current && key === "$transaction") return false;
      return Reflect.has(current ? (databaseBases.get(current) ?? current) : target, key);
    },
  });
  databaseBases.set(proxy, base);
  return proxy;
}

const databaseBases = new WeakMap<object, object>();

const PRISMA_TX_SCOPE_SYMBOL = Symbol.for(
  "prisma.client.transaction.scope_context",
);

export type ActiveTransactionBinding = {
  /** Fresh per-attempt token so reused mock clients never share a ledger across independent attempts. */
  token: object;
  /** Underlying non-Prisma mock transaction client(s) belonging to this transaction. */
  clients: ReadonlySet<object>;
};

export type PrismaSavepointContext = {
  txId: string;
  scopeId: string;
  scopeState: { stack: string[] };
  engine: {
    transaction: (
      action: string,
      headers: unknown,
      payload: unknown,
    ) => Promise<unknown>;
  } | null;
};

/** Unwrap any `scopedDatabase` proxy to its underlying Prisma client/tx object. */
export function unwrapDatabaseClient(client: unknown): object | null {
  if (!client || typeof client !== "object") return null;
  const unwrapped: unknown = databaseBases.get(client) ?? client;
  return unwrapped && typeof unwrapped === "object" ? unwrapped : null;
}

/**
 * Extract the stable per-transaction `scopeState` identity object from a real
 * Prisma 7 interactive transaction client (`tx[PRISMA_TX_SCOPE_SYMBOL].scopeState`).
 *
 * Prisma 7 allocates a brand-new `scopeState` object for every top-level
 * interactive transaction (including retries) and shares that exact object across
 * every direct or wrapped savepoint (`outer.$transaction(...)`). Using it directly
 * keeps a real Prisma transaction's ledger identity completely invariant even
 * when another independent transaction is active in `AsyncLocalStorage`.
 */
export function getPrismaScopeStateIdentity(client: unknown): object | null {
  const raw = unwrapDatabaseClient(client);
  if (!raw) return null;
  const scope = (raw as Record<symbol, unknown>)[PRISMA_TX_SCOPE_SYMBOL];
  if (!scope || typeof scope !== "object") return null;
  const rec = scope as { scopeState?: unknown };
  return rec.scopeState && typeof rec.scopeState === "object"
    ? rec.scopeState
    : null;
}

/**
 * Extract Prisma 7 savepoint tracking context (`txId`, `scopeId`, shared
 * `scopeState.stack`, and optional `_engine`) for an interactive transaction client.
 */
export function getPrismaSavepointContext(
  client: unknown,
): PrismaSavepointContext | null {
  const scoped = databaseScope.getStore();
  const unwrappedScoped = scoped ? unwrapDatabaseClient(scoped) : null;
  const isProxy =
    client && typeof client === "object" ? databaseBases.has(client) : false;
  const raw =
    isProxy && unwrappedScoped ? unwrappedScoped : unwrapDatabaseClient(client);
  if (!raw) return null;
  const scope = (raw as Record<symbol, unknown>)[PRISMA_TX_SCOPE_SYMBOL];
  if (!scope || typeof scope !== "object") return null;
  const rec = scope as {
    txId?: unknown;
    scopeId?: unknown;
    scopeState?: { stack?: unknown } | null;
  };
  if (
    typeof rec.txId !== "string" ||
    typeof rec.scopeId !== "string" ||
    !rec.scopeState ||
    typeof rec.scopeState !== "object" ||
    !Array.isArray(rec.scopeState.stack)
  ) {
    return null;
  }
  const maybeEngine = (raw as { _engine?: unknown })._engine;
  const engine =
    maybeEngine &&
    typeof maybeEngine === "object" &&
    typeof (maybeEngine as { transaction?: unknown }).transaction === "function"
      ? (maybeEngine as {
          transaction: (
            action: string,
            headers: unknown,
            payload: unknown,
          ) => Promise<unknown>;
        })
      : null;
  return {
    txId: rec.txId,
    scopeId: rec.scopeId,
    scopeState: rec.scopeState as { stack: string[] },
    engine,
  };
}

/** Return true when `client` carries Prisma 7's interactive-transaction symbol. */
export function isPrismaTransactionClient(client: unknown): boolean {
  const raw = unwrapDatabaseClient(client);
  return Boolean(
    raw && (raw as Record<symbol, unknown>)[PRISMA_TX_SCOPE_SYMBOL] !== undefined,
  );
}

/**
 * Return true when `client` is a real Prisma 7 `PrismaClient` or interactive
 * `TransactionClient` (including `scopedDatabase`-wrapped proxies), rather than
 * a bare unit-test mock double (or catch-all Proxy) that only stubs `$queryRaw`
 * for advisory locks.
 */
export function isLivePrismaClient(client: unknown): boolean {
  if (!client || typeof client !== "object") return false;
  if (typeof (client as { $queryRaw?: unknown }).$queryRaw !== "function") {
    return false;
  }
  const scoped = databaseScope.getStore();
  const unwrappedScoped = scoped ? unwrapDatabaseClient(scoped) : null;
  const raw =
    databaseBases.has(client) && unwrappedScoped
      ? unwrappedScoped
      : unwrapDatabaseClient(client);
  if (!raw) return false;
  if (typeof (raw as { _clientVersion?: unknown })._clientVersion === "string") {
    return true;
  }
  return getPrismaSavepointContext(raw) !== null;
}

/**
 * Resolve the lock-ledger identity for a possibly `scopedDatabase`-wrapped
 * or `databaseScope`-redirected Prisma transaction handle.
 *
 * - Real Prisma 7 interactive transactions (outer or direct/nested savepoint):
 *   ALWAYS resolve directly to `scopeState` — invariant across nested async
 *   contexts and independent overlapping transactions.
 * - Non-`scopeState` mock transactions: match `activeBinding.clients.has(raw)` ->
 *   `activeBinding.token` (isolating reused mocks per attempt), `databaseScope`
 *   unwrapped client -> `unwrappedScoped`, or synthetic symbol handle -> `raw`.
 * - Returns `null` for root clients or bare unit mocks outside any transaction.
 */
export function resolveTransactionClientIdentity(
  client: unknown,
  activeBinding?: ActiveTransactionBinding,
): object | null {
  if (!client || typeof client !== "object") return null;
  const scoped = databaseScope.getStore();
  const unwrappedScoped = scoped
    ? (databaseBases.get(scoped) ?? scoped)
    : undefined;
  const isProxy = databaseBases.has(client);
  const raw: unknown =
    isProxy && unwrappedScoped
      ? unwrappedScoped
      : (databaseBases.get(client) ?? client);
  if (!raw || typeof raw !== "object") return null;

  const prismaScopeState = getPrismaScopeStateIdentity(raw);
  if (prismaScopeState) {
    return prismaScopeState;
  }
  if (activeBinding?.clients.has(raw)) {
    return activeBinding.token;
  }
  if (unwrappedScoped && raw === unwrappedScoped) {
    const scopedToken = databaseScopeToken.getStore();
    return scopedToken?.client === unwrappedScoped
      ? scopedToken.token
      : unwrappedScoped;
  }
  if ((raw as Record<symbol, unknown>)[PRISMA_TX_SCOPE_SYMBOL] !== undefined) {
    return raw;
  }
  return null;
}
