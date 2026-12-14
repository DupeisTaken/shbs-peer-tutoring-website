import { AsyncLocalStorage } from "node:async_hooks";
import type { PrismaClient } from "../../generated/prisma";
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
export const databaseScope = new AsyncLocalStorage<TransactionDb>();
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
  const base = databaseBases.get(database as PrismaClient) ?? database;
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
          deferUntilCommit(() => publishPgNotifications(notifyBase, entries));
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

export function scopedDatabase(base: PrismaClient): PrismaClient {
  base = databaseBases.get(base) ?? base;
  const proxy = new Proxy(base, {
    get(target, key) {
      const current = databaseScope.getStore();
      const tx = current ? databaseBases.get(current as PrismaClient) ?? current : undefined;
      if (tx && key === "$transaction") {
        // Existing handlers use both Prisma transaction forms. Compose, never nest.
        return (
          work:
            ((client: TransactionDb) => Promise<unknown>) | Promise<unknown>[],
        ) => {
          if (typeof work === "function") return work(scopedDatabase(tx as PrismaClient));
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
            const collector = trackNotify ? new Map<string, NotifyEntry>() : null;
            let result: unknown;
            try {
              if (typeof work === "function") {
                result = await Reflect.apply(
                  value as (...args: unknown[]) => unknown,
                  target,
                  [
                    (inner: TransactionDb) => {
                      const wrappedInner = scopedDatabase(inner as PrismaClient);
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
              void publishPgNotifications(target, [...collector.values()]);
            }
            return result;
          };
        }
      }
      const bound: unknown =
        typeof value === "function" ? value.bind(client) : value;
      return bound;
    },
    has(target, key) {
      const current = databaseScope.getStore();
      if (current && key === "$transaction") return false;
      return Reflect.has(current ? databaseBases.get(current as PrismaClient) ?? current : target, key);
    },
  });
  databaseBases.set(proxy, base);
  return proxy;
}

const databaseBases = new WeakMap<PrismaClient, PrismaClient>();
