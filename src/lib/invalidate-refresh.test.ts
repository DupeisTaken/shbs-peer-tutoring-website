import { expect, it, vi } from "vitest";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { createTRPCReact } from "@trpc/react-query";
import type { AppRouter } from "~/server/api/root";
import {
  invalidateAndReport,
  refreshAndRead,
  resolveTrpcQueryKey,
  type FetchRefreshTarget,
  type InvalidationTarget,
} from "./invalidate-refresh";
import { invalidateTuteeViews } from "./tutee-cache";

function target(client: QueryClient): InvalidationTarget {
  return {
    invalidate: (_input, filters, options) =>
      client.invalidateQueries({ queryKey: ["roster"], ...filters }, options),
  };
}

function fetchTarget<TData, TInput = undefined>(
  client: QueryClient,
  keyFor: (input: TInput) => readonly unknown[],
  queryFn: (input: TInput, signal?: AbortSignal) => Promise<TData>,
): FetchRefreshTarget<TInput, TData> {
  return {
    fetch: (input, options) =>
      client.fetchQuery({
        queryKey: keyFor(input),
        queryFn: ({ signal }) => queryFn(input, signal),
        staleTime: options?.staleTime,
      }),
  };
}

it("does not turn an inactive cached error into a new refresh failure", async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const queryFn = vi.fn(async () => {
    throw new Error("Earlier failure");
  });
  try {
    await expect(
      client.fetchQuery({ queryKey: ["roster", "inactive"], queryFn }),
    ).rejects.toThrow("Earlier failure");
    await expect(invalidateAndReport(target(client))).resolves.toBeUndefined();
    expect(queryFn).toHaveBeenCalledOnce();
  } finally {
    client.clear();
  }
});

it("allows a later successful refresh after reporting a real cached-data failure", async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const queryFn = vi.fn(async () => ["fresh"]);
  const observer = new QueryObserver(client, {
    queryKey: ["roster", "active"],
    queryFn,
    initialData: ["cached"],
    staleTime: Infinity,
  });
  const stop = observer.subscribe(() => undefined);
  try {
    queryFn.mockRejectedValueOnce(new Error("New refresh failure"));
    await expect(invalidateAndReport(target(client))).rejects.toThrow(
      "New refresh failure",
    );
    expect(observer.getCurrentResult().data).toEqual(["cached"]);
    await expect(invalidateAndReport(target(client))).resolves.toBeUndefined();
    expect(observer.getCurrentResult().data).toEqual(["fresh"]);
    expect(observer.getCurrentResult().isError).toBe(false);
  } finally {
    stop();
    client.clear();
  }
});

it("refreshAndRead executes exactly ONE network fetch in active, inactive, and disabled states and updates subscribers", async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const activeFn = vi.fn(async () => ["active-fresh"]);
  const inactiveFn = vi.fn(async () => ["inactive-fresh"]);
  const disabledFn = vi.fn(async () => ["disabled-fresh"]);
  const siblingFn = vi.fn(async () => ["sibling-fresh"]);

  const activeObserver = new QueryObserver(client, {
    queryKey: ["items", "active"],
    queryFn: activeFn,
    initialData: ["active-stale"],
    staleTime: Infinity,
  });
  const disabledObserver = new QueryObserver(client, {
    queryKey: ["items", "disabled"],
    queryFn: disabledFn,
    initialData: ["disabled-stale"],
    staleTime: Infinity,
    enabled: false,
  });
  const siblingObserver = new QueryObserver(client, {
    queryKey: ["sibling"],
    queryFn: siblingFn,
    initialData: ["sibling-stale"],
    staleTime: Infinity,
  });
  const stops = [
    activeObserver.subscribe(() => undefined),
    disabledObserver.subscribe(() => undefined),
    siblingObserver.subscribe(() => undefined),
  ];

  try {
    // 1. Active subscriber: single network fetch + sibling invalidation updates both.
    const activeData = await refreshAndRead(
      fetchTarget(client, () => ["items", "active"], activeFn),
      undefined,
      [
        () =>
          invalidateAndReport({
            invalidate: (_input, filters, options) =>
              client.invalidateQueries(
                { queryKey: ["sibling"], ...filters },
                options,
              ),
          }),
      ],
    );
    expect(activeData).toEqual(["active-fresh"]);
    expect(activeFn).toHaveBeenCalledTimes(1);
    expect(activeObserver.getCurrentResult().data).toEqual(["active-fresh"]);
    expect(siblingFn).toHaveBeenCalledTimes(1);
    expect(siblingObserver.getCurrentResult().data).toEqual(["sibling-fresh"]);

    // 2. Inactive query (no active observer): still hits network once and populates cache.
    client.setQueryData(["items", "inactive"], ["inactive-stale"]);
    const inactiveData = await refreshAndRead(
      fetchTarget(client, () => ["items", "inactive"], inactiveFn),
      undefined,
    );
    expect(inactiveData).toEqual(["inactive-fresh"]);
    expect(inactiveFn).toHaveBeenCalledTimes(1);
    expect(client.getQueryData(["items", "inactive"])).toEqual([
      "inactive-fresh",
    ]);

    // 3. Disabled observer (enabled: false): still hits network once and updates observer.
    const disabledData = await refreshAndRead(
      fetchTarget(client, () => ["items", "disabled"], disabledFn),
      undefined,
    );
    expect(disabledData).toEqual(["disabled-fresh"]);
    expect(disabledFn).toHaveBeenCalledTimes(1);
    expect(disabledObserver.getCurrentResult().data).toEqual([
      "disabled-fresh",
    ]);
  } finally {
    for (const stop of stops) stop();
    client.clear();
  }
});

it("refreshAndRead propagates FORBIDDEN errors into QueryCache and skips duplicate invalidation on excludeKey", async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const enFn = vi.fn(async () => ["en-fresh"]);
  const zhFn = vi.fn(async () => ["zh-fresh"]);
  const enObserver = new QueryObserver(client, {
    queryKey: ["overrides", "en"],
    queryFn: enFn,
    initialData: ["en-stale"],
    staleTime: Infinity,
  });
  const zhObserver = new QueryObserver(client, {
    queryKey: ["overrides", "zh"],
    queryFn: zhFn,
    initialData: ["zh-stale"],
    staleTime: Infinity,
  });
  const stops = [
    enObserver.subscribe(() => undefined),
    zhObserver.subscribe(() => undefined),
  ];

  try {
    const overridesTarget: InvalidationTarget = {
      invalidate: (_input, filters, options) =>
        client.invalidateQueries(
          { queryKey: ["overrides"], ...filters },
          options,
        ),
    };
    const data = await refreshAndRead(
      fetchTarget(client, (loc: string) => ["overrides", loc], (loc) =>
        loc === "en" ? enFn() : zhFn(),
      ),
      "en",
      [
        () =>
          invalidateAndReport(overridesTarget, {
            excludeKey: ["overrides", "en"],
          }),
      ],
    );
    expect(data).toEqual(["en-fresh"]);
    // Exact fetched key ("en") is fetched ONCE; other cached input ("zh") is invalidated once.
    expect(enFn).toHaveBeenCalledTimes(1);
    expect(zhFn).toHaveBeenCalledTimes(1);

    // FORBIDDEN error propagates to caller AND updates QueryCache for useSessionAccessDenied.
    const deniedError = Object.assign(new Error("Forbidden"), {
      data: { code: "FORBIDDEN" },
    });
    enFn.mockRejectedValueOnce(deniedError);
    await expect(
      refreshAndRead(
        fetchTarget(client, () => ["overrides", "en"], enFn),
        undefined,
      ),
    ).rejects.toThrow("Forbidden");
    expect(enObserver.getCurrentResult().error).toBe(deniedError);
  } finally {
    for (const stop of stops) stop();
    client.clear();
  }
});

it("refreshAndRead cancels an in-flight pre-save read so it never adopts a stale pre-commit snapshot", async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  let resolvePreSave!: (value: string[]) => void;
  let callCount = 0;
  const queryFn = vi.fn(async () => {
    callCount += 1;
    if (callCount === 1) {
      return await new Promise<string[]>((resolve) => {
        resolvePreSave = resolve;
      });
    }
    return ["fresh-post-commit"];
  });
  const observer = new QueryObserver(client, {
    queryKey: ["profile", "row-1"],
    queryFn,
    staleTime: Infinity,
  });
  const stop = observer.subscribe(() => undefined);

  try {
    // 1. Pre-save fetch is already in flight.
    expect(queryFn).toHaveBeenCalledTimes(1);

    // 2. Post-commit refreshAndRead must detach the pre-save promise and run a new fetch.
    const freshPromise = refreshAndRead(
      fetchTarget(client, () => ["profile", "row-1"], queryFn),
      undefined,
      [],
      { queryClient: client, queryKey: ["profile", "row-1"] },
    );
    const fresh = await freshPromise;
    expect(fresh).toEqual(["fresh-post-commit"]);
    expect(queryFn).toHaveBeenCalledTimes(2);
    expect(observer.getCurrentResult().data).toEqual(["fresh-post-commit"]);

    // 3. Even if the old pre-save promise resolves later, it must NOT overwrite the post-commit data.
    resolvePreSave(["stale-pre-save"]);
    await Promise.resolve();
    expect(observer.getCurrentResult().data).toEqual(["fresh-post-commit"]);
    expect(client.getQueryData(["profile", "row-1"])).toEqual([
      "fresh-post-commit",
    ]);
  } finally {
    stop();
    client.clear();
  }
});

it("refreshAndRead serializes overlapping post-save refreshes so neither adopts stale cached data", async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const key = ["profile", "overlap"] as const;
  client.setQueryData(key, ["v0-pre-save"]);

  let resolveFirst!: (value: string[]) => void;
  let resolveSecond!: (value: string[]) => void;
  let callCount = 0;
  const queryFn = vi.fn(async () => {
    callCount += 1;
    if (callCount === 1) {
      return await new Promise<string[]>((resolve) => {
        resolveFirst = resolve;
      });
    }
    return await new Promise<string[]>((resolve) => {
      resolveSecond = resolve;
    });
  });
  const observer = new QueryObserver(client, {
    queryKey: key,
    queryFn,
    initialData: ["v0-pre-save"],
    staleTime: Infinity,
  });
  const stop = observer.subscribe(() => undefined);

  try {
    const refreshTarget = fetchTarget(client, () => key, queryFn);
    const first = refreshAndRead(refreshTarget, undefined, [], {
      queryClient: client,
      queryKey: key,
    });
    const second = refreshAndRead(refreshTarget, undefined, [], {
      queryClient: client,
      queryKey: key,
    });
    await Promise.resolve();
    // Second save must wait for first post-save refresh instead of cancelling it into "v0-pre-save".
    expect(queryFn).toHaveBeenCalledTimes(1);

    resolveFirst(["v1-after-save-1"]);
    await expect(first).resolves.toEqual(["v1-after-save-1"]);
    await vi.waitFor(() => expect(queryFn).toHaveBeenCalledTimes(2));

    resolveSecond(["v2-after-save-2"]);
    await expect(second).resolves.toEqual(["v2-after-save-2"]);
    expect(client.getQueryData(key)).toEqual(["v2-after-save-2"]);
    expect(observer.getCurrentResult().data).toEqual(["v2-after-save-2"]);
  } finally {
    stop();
    client.clear();
  }
});

it("refreshAndRead cancels only the exact tRPC query key without cancelling overlapping reference-language scopes", async () => {
  const trpcApi = createTRPCReact<AppRouter>();
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const emptyRefInput = { locale: "en", refLocales: [] as string[] };
  const zhRefInput = { locale: "en", refLocales: ["zh"] };
  const emptyRefKey = resolveTrpcQueryKey(
    trpcApi.localization.overrides,
    emptyRefInput,
  );
  const zhRefKey = resolveTrpcQueryKey(
    trpcApi.localization.overrides,
    zhRefInput,
  );
  expect(emptyRefKey).toBeDefined();
  expect(zhRefKey).toBeDefined();

  let emptyPreSaveAborted = false;
  let zhRefAborted = false;
  let resolveZhRef!: (value: string) => void;
  let emptyCalls = 0;

  const emptyFn = vi.fn(
    async (_input: typeof emptyRefInput, signal?: AbortSignal) => {
      emptyCalls += 1;
      if (emptyCalls === 1) {
        signal?.addEventListener("abort", () => {
          emptyPreSaveAborted = true;
        });
        return await new Promise<string>(() => undefined);
      }
      return "en-empty-fresh";
    },
  );
  const zhFn = vi.fn(
    async (_input: typeof zhRefInput, signal?: AbortSignal) => {
      signal?.addEventListener("abort", () => {
        zhRefAborted = true;
      });
      return await new Promise<string>((resolve) => {
        resolveZhRef = resolve;
      });
    },
  );

  try {
    // Start a pre-save read on refLocales: [] and a concurrent active read on refLocales: ["zh"].
    const preEmpty = client
      .fetchQuery({
        queryKey: emptyRefKey!,
        queryFn: ({ signal }) => emptyFn(emptyRefInput, signal),
        staleTime: 0,
      })
      .catch(() => "cancelled");
    const activeZh = client.fetchQuery({
      queryKey: zhRefKey!,
      queryFn: ({ signal }) => zhFn(zhRefInput, signal),
      staleTime: 0,
    });
    await Promise.resolve();

    const fresh = await refreshAndRead(
      fetchTarget(
        client,
        (input: typeof emptyRefInput) =>
          resolveTrpcQueryKey(trpcApi.localization.overrides, input)!,
        emptyFn,
      ),
      emptyRefInput,
      [],
      { queryClient: client, queryKey: emptyRefKey },
    );
    expect(fresh).toBe("en-empty-fresh");
    expect(emptyPreSaveAborted).toBe(true);
    expect(zhRefAborted).toBe(false);

    resolveZhRef("en-zh-untouched");
    await expect(activeZh).resolves.toBe("en-zh-untouched");
    await preEmpty;
  } finally {
    client.clear();
  }
});

it("refreshAndRead isolates synchronous exceptions so held siblings still start and settle before rejecting", async () => {
  let resolveSibling!: () => void;
  let settled = false;
  const heldSibling = vi.fn(
    () =>
      new Promise<void>((resolve) => {
        resolveSibling = () => {
          settled = true;
          resolve();
        };
      }),
  );
  const throwingSibling = vi.fn(() => {
    throw new Error("Sync sibling boom");
  });
  const primaryFetch = vi.fn(async () => ["ok"]);

  const pending = refreshAndRead(
    { fetch: primaryFetch },
    undefined,
    [throwingSibling, heldSibling],
  );
  // Both primary and held sibling started despite throwingSibling throwing synchronously.
  expect(primaryFetch).toHaveBeenCalledTimes(1);
  expect(heldSibling).toHaveBeenCalledTimes(1);

  let rejected = false;
  const observed = pending.catch((error: unknown) => {
    rejected = true;
    return error;
  });
  await Promise.resolve();
  expect(settled).toBe(false);
  expect(rejected).toBe(false);

  resolveSibling();
  const error = await observed;
  expect(settled).toBe(true);
  expect(error).toBeInstanceOf(Error);
  expect((error as Error).message).toBe("Sync sibling boom");
});

it("invalidateTuteeViews supports skipTutees with Proxy-backed tRPC utilities (whose ownKeys are empty)", async () => {
  const calls: string[] = [];
  const makeProxy = (prefix: string[]): unknown =>
    new Proxy(() => undefined, {
      get(_target, prop) {
        if (typeof prop !== "string") return undefined;
        if (prop === "invalidate") {
          return async () => {
            calls.push(prefix.join("."));
          };
        }
        return makeProxy([...prefix, prop]);
      },
      // Emulate tRPC's recursive proxy whose ownKeys are empty (spreading produces `{}`).
      ownKeys() {
        return [];
      },
      getOwnPropertyDescriptor() {
        return undefined;
      },
    });
  const proxyUtils = makeProxy([]) as Parameters<typeof invalidateTuteeViews>[0];
  expect(Object.keys(proxyUtils)).toEqual([]);

  await invalidateTuteeViews(proxyUtils, {
    reportErrors: true,
    skipTutees: true,
  });
  expect(calls).not.toContain("admin.tutees");
  expect(calls).toContain("admin.tuteeStats");
  expect(calls).toContain("admin.pairings");
  expect(calls).toContain("admin.accounts");
  expect(calls).toContain("tuteeHistory");
});

it("invalidateTuteeViews with excludeTuteesKey skips the exact fetched key while invalidating distinct tutees variants", async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const exactKey = [["admin", "tutees"], { type: "query" }] as const;
  const pageKey = [["admin", "tutees"], { input: { page: 2 }, type: "query" }] as const;
  const exactFn = vi.fn(async () => ["exact-fresh"]);
  const pageFn = vi.fn(async () => ["page-fresh"]);
  const exactObserver = new QueryObserver(client, {
    queryKey: exactKey,
    queryFn: exactFn,
    initialData: ["exact-cached"],
    staleTime: Infinity,
  });
  const pageObserver = new QueryObserver(client, {
    queryKey: pageKey,
    queryFn: pageFn,
    initialData: ["page-cached"],
    staleTime: Infinity,
  });
  const stops = [
    exactObserver.subscribe(() => undefined),
    pageObserver.subscribe(() => undefined),
  ];
  const noopTarget: InvalidationTarget = {
    invalidate: async () => undefined,
  };
  try {
    await invalidateTuteeViews(
      {
        admin: {
          tutees: {
            invalidate: (_input, filters, options) =>
              client.invalidateQueries(
                { queryKey: [["admin", "tutees"]], ...filters },
                options,
              ),
          },
          tuteeStats: noopTarget,
          pairings: noopTarget,
          accounts: noopTarget,
        },
        tuteeHistory: noopTarget,
      },
      { reportErrors: true, excludeTuteesKey: exactKey },
    );
    expect(exactFn).not.toHaveBeenCalled();
    expect(pageFn).toHaveBeenCalledTimes(1);
    expect(pageObserver.getCurrentResult().data).toEqual(["page-fresh"]);
  } finally {
    for (const stop of stops) stop();
    client.clear();
  }
});
