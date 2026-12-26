import { expect, it, vi } from "vitest";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { createTRPCClient } from "@trpc/client";
import { createTRPCQueryUtils } from "@trpc/react-query";
import { observable } from "@trpc/server/observable";
import type { AppRouter } from "~/server/api/root";
import { invalidateAssignmentMatchingContext } from "./invalidate-matching-context";
import type { InvalidationTarget } from "./invalidate-refresh";

type MatchingTarget = InvalidationTarget & {
  cancel: () => Promise<void>;
};

function matchingTarget(client: QueryClient): MatchingTarget {
  return {
    cancel: () =>
      client.cancelQueries({
        queryKey: [["admin", "assignmentMatchingContext"]],
      }),
    invalidate: (_input, filters, options) =>
      client.invalidateQueries(
        { queryKey: [["admin", "assignmentMatchingContext"]], ...filters },
        options,
      ),
  };
}

function createRealTrpcUtils(queryClient: QueryClient) {
  const client = createTRPCClient<AppRouter>({
    links: [
      () => () =>
        observable((observer) => {
          observer.error(new Error("Unexpected transport call") as never);
        }),
    ],
  });
  return createTRPCQueryUtils({ queryClient, client });
}

it("is a safe no-op when partial mocks omit admin or assignmentMatchingContext", async () => {
  await expect(invalidateAssignmentMatchingContext({})).resolves.toBeUndefined();
  await expect(
    invalidateAssignmentMatchingContext({ admin: {} }, true),
  ).resolves.toBeUndefined();
  await expect(
    invalidateAssignmentMatchingContext(
      { admin: { assignmentMatchingContext: {} } },
      true,
    ),
  ).resolves.toBeUndefined();
});

it("invalidates assignmentMatchingContext directly when reportErrors is false", async () => {
  const invalidate = vi.fn().mockResolvedValue(undefined);
  await invalidateAssignmentMatchingContext({
    admin: { assignmentMatchingContext: { invalidate } },
  });
  expect(invalidate).toHaveBeenCalledOnce();
  expect(invalidate).toHaveBeenCalledWith();
});

it("does not fail tutor or non-admin recovery when assignmentMatchingContext has no active observer", async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  try {
    await expect(
      invalidateAssignmentMatchingContext(
        { admin: { assignmentMatchingContext: matchingTarget(client) } },
        true,
      ),
    ).resolves.toBeUndefined();
  } finally {
    client.clear();
  }
});

it("propagates active observer refresh failures when reportErrors is true", async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const queryFn = vi.fn(async () => ({
    willingness: [],
    slotIdsByTutor: {},
  }));
  const observer = new QueryObserver(client, {
    queryKey: [["admin", "assignmentMatchingContext"], { type: "query" }],
    queryFn,
    initialData: { willingness: [], slotIdsByTutor: {} },
    staleTime: Infinity,
  });
  const stop = observer.subscribe(() => undefined);
  try {
    queryFn.mockRejectedValueOnce(new Error("Matching context refresh failed"));
    await expect(
      invalidateAssignmentMatchingContext(
        { admin: { assignmentMatchingContext: matchingTarget(client) } },
        true,
      ),
    ).rejects.toThrow("Matching context refresh failed");
    expect(queryFn).toHaveBeenCalledOnce();
  } finally {
    stop();
    client.clear();
  }
});

it("propagates active observer refresh failures through the real tRPC query utils proxy", async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const utils = createRealTrpcUtils(client);
  const queryFn = vi.fn(async () => ({
    willingness: [],
    slotIdsByTutor: {},
  }));
  const observer = new QueryObserver(client, {
    queryKey: [["admin", "assignmentMatchingContext"], { type: "query" }],
    queryFn,
    initialData: { willingness: [], slotIdsByTutor: {} },
    staleTime: 30_000,
  });
  const stop = observer.subscribe(() => undefined);
  try {
    queryFn.mockRejectedValueOnce(new Error("Proxy refresh failed"));
    await expect(
      invalidateAssignmentMatchingContext(utils, true),
    ).rejects.toThrow("Proxy refresh failed");
    expect(queryFn).toHaveBeenCalledOnce();
  } finally {
    stop();
    client.clear();
  }
});

it("cancels an inactive pre-write matching read before invalidation so late stale data cannot clear invalidation", async () => {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const utils = createRealTrpcUtils(client);
  let resolveStale!: (value: {
    willingness: Array<{ tutorId: string }>;
    slotIdsByTutor: Record<string, string[]>;
  }) => void;
  const stalePromise = new Promise<{
    willingness: Array<{ tutorId: string }>;
    slotIdsByTutor: Record<string, string[]>;
  }>((resolve) => {
    resolveStale = resolve;
  });
  const queryKey = [
    ["admin", "assignmentMatchingContext"],
    { type: "query" },
  ] as const;

  try {
    // Seed cached data, then start an inactive pre-write read that hangs.
    client.setQueryData(queryKey, {
      willingness: [{ tutorId: "old" }],
      slotIdsByTutor: {},
    });
    const preWriteFetch = client
      .fetchQuery({
        queryKey,
        queryFn: () => stalePromise,
        staleTime: 0,
      })
      .catch(() => undefined);

    // Write completes and invalidates matching context while pre-write read is still in flight.
    await invalidateAssignmentMatchingContext(utils, false);

    // Pre-write response resolves late — must NOT overwrite cache or clear isInvalidated.
    resolveStale({
      willingness: [{ tutorId: "stale-late-response" }],
      slotIdsByTutor: { t1: ["slot-old"] },
    });
    await preWriteFetch;

    const query = client.getQueryCache().find({ queryKey });
    expect(query?.state.isInvalidated).toBe(true);
    expect(query?.state.data).toEqual({
      willingness: [{ tutorId: "old" }],
      slotIdsByTutor: {},
    });

    // Remounting an observer within staleTime must still refetch fresh data.
    const freshFetch = vi.fn(async () => ({
      willingness: [{ tutorId: "fresh" }],
      slotIdsByTutor: { t1: ["slot-new"] },
    }));
    const observer = new QueryObserver(client, {
      queryKey,
      queryFn: freshFetch,
      staleTime: 30_000,
    });
    const stop = observer.subscribe(() => undefined);
    try {
      await vi.waitFor(() => {
        expect(freshFetch).toHaveBeenCalledOnce();
        expect(observer.getCurrentResult().data).toEqual({
          willingness: [{ tutorId: "fresh" }],
          slotIdsByTutor: { t1: ["slot-new"] },
        });
      });
    } finally {
      stop();
    }
  } finally {
    client.clear();
  }
});
