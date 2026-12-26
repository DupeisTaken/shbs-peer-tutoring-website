import {
  hashKey,
  type InvalidateOptions,
  type QueryClient,
  type QueryKey,
} from "@tanstack/react-query";
import { getQueryKey } from "@trpc/react-query";

// Only the error revision (and optional queryKey for exact-key exclusion) is needed;
// using this structural view also accepts tRPC queries with procedure-specific data
// and error types without casts.
type RefreshRead = {
  queryKey?: QueryKey;
  state: { errorUpdateCount: number; error: unknown };
};

export type InvalidationTarget = {
  invalidate: (
    input?: undefined,
    filters?: { predicate?: (query: RefreshRead) => boolean },
    options?: Pick<InvalidateOptions, "throwOnError">,
  ) => Promise<void>;
};

export type FetchRefreshTarget<TInput, TData> = {
  fetch: (
    input: TInput,
    options?: { staleTime?: number },
  ) => Promise<TData>;
};

export type RefreshReadOptions = {
  /** Live TanStack QueryClient used to serialize overlapping post-save refreshes
   * and cancel only exact pre-save non-refresh reads on `queryKey`. */
  queryClient?: QueryClient;
  /** Exact query key for `(procedure, input)`. */
  queryKey?: QueryKey;
};

/**
 * Resolve the exact tRPC query key when `procedure` is a real tRPC React proxy
 * (returns `undefined` gracefully for plain mock objects in unit tests).
 */
export function resolveTrpcQueryKey(
  procedure: unknown,
  input?: unknown,
): ReturnType<typeof getQueryKey> | undefined {
  if (
    procedure &&
    (typeof procedure === "object" || typeof procedure === "function") &&
    typeof (procedure as { _def?: unknown })._def === "function"
  ) {
    return getQueryKey(
      procedure as Parameters<typeof getQueryKey>[0],
      input,
      "query",
    );
  }
  return undefined;
}

const activeRefreshesByClient = new WeakMap<
  QueryClient,
  Map<string, Promise<unknown>>
>();

function isAccessDenialError(error: unknown): boolean {
  if (typeof error !== "object" || error === null || !("data" in error)) {
    return false;
  }
  const data = (error as { data?: { code?: unknown } }).data;
  return data?.code === "FORBIDDEN" || data?.code === "UNAUTHORIZED";
}

function settleCall<T>(fn: () => Promise<T> | T): Promise<T> {
  try {
    return Promise.resolve(fn());
  } catch (error) {
    return Promise.reject(
      error instanceof Error ? error : new Error(String(error)),
    );
  }
}

/** Throwing invalidation can reject before another matching read settles.
 * Keep React Query's all-read waiting, then report new errors from this scoped
 * refresh. Inactive cached errors must not be mistaken for new failures.
 *
 * Pass `excludeKey` when a companion `refreshAndRead` already fetched that exact
 * `(procedure, input)` key so other cached input variants are invalidated without
 * triggering a duplicate network fetch on the fetched key. */
export async function invalidateAndReport(
  target: InvalidationTarget,
  options?: { excludeKey?: QueryKey },
): Promise<void> {
  const excludedHash = options?.excludeKey
    ? hashKey(options.excludeKey)
    : null;
  const reads = new Map<RefreshRead, number>();
  await target.invalidate(
    undefined,
    {
      predicate(query) {
        if (
          excludedHash !== null &&
          query.queryKey !== undefined &&
          hashKey(query.queryKey) === excludedHash
        ) {
          return false;
        }
        if (!reads.has(query)) reads.set(query, query.state.errorUpdateCount);
        return true;
      },
    },
    { throwOnError: false },
  );
  for (const [query, previousErrors] of reads) {
    if (query.state.errorUpdateCount > previousErrors) {
      const error = query.state.error;
      throw error instanceof Error
        ? error
        : new Error("A requested refresh failed.");
    }
  }
}

/** Invalidate and report errors on a tRPC query target when present,
 * safely skipping optional or unmounted/unmocked branches. */
export async function invalidateIfPresent(
  target: Partial<InvalidationTarget> | null | undefined,
  options?: { excludeKey?: QueryKey },
): Promise<void> {
  if (!target || typeof target.invalidate !== "function") return;
  await invalidateAndReport(target as InvalidationTarget, options);
}

async function runFreshFetch<TData, TInput>(
  target: FetchRefreshTarget<TInput, TData>,
  input: TInput,
  options?: RefreshReadOptions,
): Promise<TData> {
  const queryClient = options?.queryClient;
  const queryKey = options?.queryKey;
  if (!queryClient || !queryKey) {
    return await target.fetch(input, { staleTime: 0 });
  }
  const keyHash = hashKey(queryKey);
  let activeMap = activeRefreshesByClient.get(queryClient);
  if (!activeMap) {
    activeMap = new Map();
    activeRefreshesByClient.set(queryClient, activeMap);
  }
  const previousRefresh = activeMap.get(keyHash);
  const runPromise: Promise<TData> = (async () => {
    // Serialize overlapping post-save refreshes on this exact key instead of
    // cancelling the earlier refresh: TanStack Query cancellation can revert a
    // cancelled fetchQuery back to the stale pre-save cached snapshot.
    if (previousRefresh) {
      await previousRefresh.catch(() => undefined);
    }
    // Detach only a non-refresh pre-save read on this EXACT query key (never
    // partial-matching sibling input variants like different `refLocales`).
    const existingQuery = queryClient
      .getQueryCache()
      .find({ queryKey, exact: true });
    if (existingQuery?.state.fetchStatus === "fetching") {
      await queryClient.cancelQueries(
        { queryKey, exact: true },
        { revert: false, silent: true },
      );
    }
    return await target.fetch(input, { staleTime: 0 });
  })();
  // Register synchronously before any await so concurrent callers chain behind us.
  activeMap.set(keyHash, runPromise);
  try {
    return await runPromise;
  } finally {
    if (activeMap.get(keyHash) === runPromise) {
      activeMap.delete(keyHash);
    }
  }
}

/**
 * Refresh and read a single `(procedure, input)` key in ONE post-commit network
 * request via `.fetch(input, { staleTime: 0 })`, while optionally invalidating
 * distinct sibling queries in parallel.
 *
 * - Always hits the network once even when the target query is inactive or disabled,
 *   updates the shared QueryClient cache for all active subscribers, and propagates
 *   errors (including `FORBIDDEN`/`UNAUTHORIZED`) into QueryCache for `useSessionAccessDenied`.
 * - When `options.queryClient` and `options.queryKey` are provided:
 *   - Serializes overlapping post-save `refreshAndRead` calls on that exact key so a
 *     later save never cancels an earlier refresh into adopting stale cached data.
 *   - Cancels only an exact pre-save non-refresh in-flight read (`exact: true`) so
 *     TanStack Query never joins a stale pre-commit promise or cancels sibling scopes.
 * - Isolates synchronous throws inside the primary fetch or any sibling callback so
 *   every sibling starts and settles before any error is rethrown (preferring
 *   access-denial errors when multiple failures occur).
 */
export async function refreshAndRead<TData, TInput = undefined>(
  target: FetchRefreshTarget<TInput, TData>,
  input: TInput,
  siblings: readonly (() => Promise<unknown>)[] = [],
  options?: RefreshReadOptions,
): Promise<TData> {
  if (siblings.length === 0) {
    return await runFreshFetch(target, input, options);
  }
  const [primaryResult, ...siblingResults] = await Promise.allSettled([
    settleCall(() => runFreshFetch(target, input, options)),
    ...siblings.map((run) => settleCall(run)),
  ]);
  const failures: unknown[] = [];
  if (primaryResult.status === "rejected") {
    failures.push(primaryResult.reason);
  }
  for (const result of siblingResults) {
    if (result.status === "rejected") {
      failures.push(result.reason);
    }
  }
  if (failures.length > 0) {
    const accessFailure = failures.find(isAccessDenialError);
    throw accessFailure ?? failures[0];
  }
  return (primaryResult as PromiseFulfilledResult<TData>).value;
}
