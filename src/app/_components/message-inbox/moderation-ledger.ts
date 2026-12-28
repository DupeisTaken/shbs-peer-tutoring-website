import { useCallback, useSyncExternalStore } from "react";
import type { QueryCacheNotifyEvent, QueryClient } from "@tanstack/react-query";
import { api } from "~/trpc/react";
import { trpcProcedureKey } from "~/lib/trpc-query-key";
import {
  extractInboxRows,
  inboxDataHasHiddenId,
  isInboxQueryKey,
  redactHiddenMessagesInCache,
  sameHiddenAt,
  type ObservedHiddenValue,
} from "./cache-helpers";

type ModerationEntry =
  | {
      hidden: true;
      hiddenAt: ObservedHiddenValue;
      order: number;
      stalePromises: WeakSet<Promise<unknown>>;
    }
  | {
      hidden: false;
      order: number;
      stalePromises: WeakSet<Promise<unknown>>;
    };

type InboxCacheQuery = {
  readonly queryKey: readonly unknown[];
  readonly queryHash: string;
  readonly promise?: Promise<unknown>;
  readonly state: {
    readonly status: string;
    readonly fetchStatus: string;
    readonly data?: unknown;
    readonly dataUpdatedAt: number;
    readonly isInvalidated: boolean;
  };
};

interface InboxModerationLedger {
  connect(listener: () => void): () => void;
  getRevision(): number;
  isHidden(messageId: string): boolean;
}

// Session-scoped (QueryClient-keyed) ledger of moderated and restored messages.
// Replaced automatically whenever an identity/account change replaces the QueryClient.
const sessionModerationLedgers = new WeakMap<
  QueryClient,
  InboxModerationLedger
>();

function getActiveHiddenMap(
  entries: ReadonlyMap<string, ModerationEntry>,
): Map<string, ObservedHiddenValue> {
  const active = new Map<string, ObservedHiddenValue>();
  for (const [id, entry] of entries) {
    if (entry.hidden) active.set(id, entry.hiddenAt);
  }
  return active;
}

function getInboxModerationLedger(
  queryClient: QueryClient,
): InboxModerationLedger {
  const existing = sessionModerationLedgers.get(queryClient);
  if (existing) return existing;

  let seq = 0;
  let revision = 0;
  let isRedacting = false;
  let unsubscribeCache: (() => void) | null = null;
  const entries = new Map<string, ModerationEntry>();
  const fetchStartOrder = new WeakMap<object, number>();
  const processedStates = new WeakSet<object>();
  const listeners = new Set<() => void>();

  const notifyListeners = () => {
    revision += 1;
    listeners.forEach((listener) => listener());
  };

  const snapshotInboxPromises = (): WeakSet<Promise<unknown>> => {
    const set = new WeakSet<Promise<unknown>>();
    for (const q of queryClient.getQueryCache().getAll()) {
      if (isInboxQueryKey(q.queryKey) && q.promise) {
        set.add(q.promise);
      }
    }
    return set;
  };

  const isFreshAfter = (
    entry: ModerationEntry,
    query: InboxCacheQuery,
    isManual: boolean,
  ): boolean => {
    if (isManual) return false;
    const promise = query.promise;
    if (promise) {
      return !entry.stalePromises.has(promise);
    }
    const startedAt = fetchStartOrder.get(query) ?? 0;
    return startedAt > entry.order;
  };

  const cancelStaleInFlightInboxQueries = (sourceQueryHash: string) => {
    const inboxPageKey = trpcProcedureKey(api.messaging.inboxPage, [
      "messaging",
      "inboxPage",
    ]);
    const inboxKey = trpcProcedureKey(api.messaging.inbox, [
      "messaging",
      "inbox",
    ]);
    // Cancel older in-flight inactive inbox reads BEFORE redacting cached
    // pages so cancel revert cannot restore pre-moderation snapshots.
    void queryClient.cancelQueries({
      queryKey: inboxPageKey,
      type: "inactive",
      predicate: (query) =>
        query.queryHash !== sourceQueryHash &&
        query.state.fetchStatus === "fetching",
    });
    void queryClient.cancelQueries({
      queryKey: inboxKey,
      type: "inactive",
      predicate: (query) =>
        query.queryHash !== sourceQueryHash &&
        query.state.fetchStatus === "fetching",
    });
    void queryClient.refetchQueries(
      {
        queryKey: inboxPageKey,
        type: "active",
        predicate: (query) =>
          query.queryHash !== sourceQueryHash &&
          query.state.fetchStatus === "fetching",
      },
      { cancelRefetch: true },
    );
    void queryClient.refetchQueries(
      {
        queryKey: inboxKey,
        type: "active",
        predicate: (query) =>
          query.queryHash !== sourceQueryHash &&
          query.state.fetchStatus === "fetching",
      },
      { cancelRefetch: true },
    );
  };

  const invalidateStaleHiddenSiblings = (
    sourceQueryHash: string,
    restoredIds: ReadonlySet<string>,
  ) => {
    const procedureKeys = [
      trpcProcedureKey(api.messaging.inboxPage, ["messaging", "inboxPage"]),
      trpcProcedureKey(api.messaging.inbox, ["messaging", "inbox"]),
    ];
    for (const queryKey of procedureKeys) {
      void queryClient.invalidateQueries({
        queryKey,
        refetchType: "active",
        predicate: (query) =>
          query.queryHash !== sourceQueryHash &&
          inboxDataHasHiddenId(query.state.data, restoredIds),
      });
    }
  };

  const redactCache = () => {
    const activeHiddenMap = getActiveHiddenMap(entries);
    if (activeHiddenMap.size === 0) return;
    isRedacting = true;
    try {
      redactHiddenMessagesInCache(queryClient, activeHiddenMap);
    } finally {
      isRedacting = false;
    }
  };

  const processInboxQueryData = (
    query: InboxCacheQuery,
    data: unknown,
    isManual: boolean,
  ) => {
    const rows = extractInboxRows(data);
    if (!rows) return;

    let sawNewHiddenId = false;
    let sawHiddenUpdate = false;
    let needsRedaction = false;
    let sawStalePreRestorationHidden = false;
    const restoredIds = new Set<string>();

    for (const row of rows) {
      const rowHidden = row.hiddenAt != null || row.body === null;
      const existingEntry = entries.get(row.id);

      if (rowHidden) {
        if (
          existingEntry &&
          !existingEntry.hidden &&
          !isFreshAfter(existingEntry, query, isManual)
        ) {
          sawStalePreRestorationHidden = true;
          continue;
        }
        const nextHiddenAt =
          row.hiddenAt ??
          (existingEntry?.hidden ? existingEntry.hiddenAt : new Date());
        if (!existingEntry?.hidden) {
          sawNewHiddenId = true;
          sawHiddenUpdate = true;
          entries.set(row.id, {
            hidden: true,
            hiddenAt: nextHiddenAt,
            order: ++seq,
            stalePromises: snapshotInboxPromises(),
          });
        } else if (
          row.hiddenAt != null &&
          !sameHiddenAt(existingEntry.hiddenAt, row.hiddenAt)
        ) {
          sawHiddenUpdate = true;
          entries.set(row.id, {
            ...existingEntry,
            hiddenAt: row.hiddenAt,
          });
        }
        needsRedaction = true;
      } else if (existingEntry?.hidden) {
        if (isFreshAfter(existingEntry, query, isManual)) {
          entries.set(row.id, {
            hidden: false,
            order: ++seq,
            stalePromises: snapshotInboxPromises(),
          });
          restoredIds.add(row.id);
        } else {
          needsRedaction = true;
        }
      }
    }

    if (sawNewHiddenId) {
      cancelStaleInFlightInboxQueries(query.queryHash);
    }
    if (sawNewHiddenId || needsRedaction) {
      redactCache();
    }
    if (restoredIds.size > 0) {
      invalidateStaleHiddenSiblings(query.queryHash, restoredIds);
    }
    if (sawStalePreRestorationHidden) {
      void queryClient.invalidateQueries({
        queryKey: query.queryKey,
        exact: true,
        refetchType: "active",
      });
    }
    if (sawNewHiddenId || sawHiddenUpdate || restoredIds.size > 0) {
      notifyListeners();
    }
  };

  const handleCacheEvent = (event: QueryCacheNotifyEvent) => {
    if (isRedacting || event.type !== "updated") return;
    const query = event.query as InboxCacheQuery;
    if (!isInboxQueryKey(query.queryKey)) return;

    const action = event.action;
    if (action.type === "fetch") {
      fetchStartOrder.set(query, ++seq);
      return;
    }
    if (action.type !== "success") return;
    if (processedStates.has(query.state)) return;
    processedStates.add(query.state);
    processInboxQueryData(query, query.state.data, Boolean(action.manual));
  };

  const reconcileExistingQueries = () => {
    for (const rawQuery of queryClient.getQueryCache().getAll()) {
      const query = rawQuery as InboxCacheQuery;
      if (!isInboxQueryKey(query.queryKey)) continue;
      if (query.state.fetchStatus === "fetching" && !fetchStartOrder.has(query)) {
        fetchStartOrder.set(query, ++seq);
      }
      if (
        query.state.status === "success" &&
        query.state.data != null &&
        !processedStates.has(query.state)
      ) {
        processedStates.add(query.state);
        processInboxQueryData(query, query.state.data, !query.promise);
      }
    }
    redactCache();
  };

  const ledger: InboxModerationLedger = {
    connect(listener: () => void) {
      listeners.add(listener);
      if (listeners.size === 1) {
        unsubscribeCache = queryClient
          .getQueryCache()
          .subscribe(handleCacheEvent);
        reconcileExistingQueries();
      }
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0 && unsubscribeCache) {
          unsubscribeCache();
          unsubscribeCache = null;
        }
      };
    },
    getRevision() {
      return revision;
    },
    isHidden(messageId: string) {
      return entries.get(messageId)?.hidden === true;
    },
  };

  sessionModerationLedgers.set(queryClient, ledger);
  return ledger;
}

export function useInboxModeration(
  queryClient: QueryClient | undefined,
  concealScope: boolean,
) {
  const subscribeModeration = useCallback(
    (onStoreChange: () => void) => {
      if (!queryClient || concealScope) return () => undefined;
      return getInboxModerationLedger(queryClient).connect(onStoreChange);
    },
    [queryClient, concealScope],
  );
  const getModerationSnapshot = useCallback(
    () =>
      queryClient && !concealScope
        ? (sessionModerationLedgers.get(queryClient)?.getRevision() ?? 0)
        : 0,
    [queryClient, concealScope],
  );
  useSyncExternalStore(subscribeModeration, getModerationSnapshot, () => 0);

  const activeLedger =
    queryClient && !concealScope
      ? sessionModerationLedgers.get(queryClient)
      : undefined;

  return (msg: {
    id: string;
    hiddenAt?: Date | string | null;
    body?: string | null;
  }) =>
    msg.hiddenAt != null ||
    msg.body === null ||
    (activeLedger?.isHidden(msg.id) ?? false);
}
