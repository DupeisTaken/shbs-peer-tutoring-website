"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type { Dispatch, ReactNode, SetStateAction } from "react";
import { hashKey, QueryClientContext } from "@tanstack/react-query";
import type { QueryClient, QueryKey } from "@tanstack/react-query";
import { getSessionReadReceipts } from "~/lib/session-read-receipts";
import type { SessionReadQuery } from "~/lib/session-read-receipts";
import {
  clearOtherViewIdentities,
  readViewState,
  readViewStateSnapshot,
  removeViewState,
  viewStateKey,
  writeViewState,
} from "~/lib/session-view-state";
import type { ViewState } from "~/lib/session-view-state";

type ViewContext = { identity: string; pathname: string; verified: boolean };
const Context = createContext<ViewContext | null>(null);
/** Useful for URL adapters: defer restoring a remembered view until identity is verified. */
export const useSessionViewVerified = () => !!useContext(Context)?.verified;

type AccessQueryResult = {
  error?: unknown;
  data?: unknown;
  status?: string;
  isSuccess?: boolean;
  isFetching?: boolean;
  // Accepted for ordinary result compatibility; never used as authority clocks.
  dataUpdatedAt?: number;
  errorUpdatedAt?: number;
};

export type SessionAccessQuery = AccessQueryResult &
  (
    | { denialKey: string; queryKey: QueryKey }
    | { denialKey?: undefined; queryKey?: QueryKey }
  );
type AccessFailure = {
  readonly order: number;
  readonly blocked?: WeakSet<Promise<unknown>>;
};
type AccessSlot = {
  readonly binding?: SessionReadQuery;
  readonly seenDenials: ReadonlySet<number>;
  readonly failure?: AccessFailure;
  readonly fallbackSeen: boolean;
  readonly fallbackQuery?: SessionReadQuery;
  readonly fallbackError?: WeakRef<object>;
};
export type SessionAccessAuthority = {
  readonly denied: boolean;
  readonly slots: ReadonlyMap<string, AccessSlot>;
  readonly client?: QueryClient;
};

/** Feature owners may retain this metadata above disposable row/read lifetimes. */
export const createSessionAccessAuthority = (): SessionAccessAuthority => ({
  denied: false,
  slots: new Map(),
});

const sameAccessSlot = (left: AccessSlot | undefined, right: AccessSlot) =>
  !!left &&
  left.binding === right.binding &&
  left.seenDenials === right.seenDenials &&
  left.failure === right.failure &&
  left.fallbackSeen === right.fallbackSeen &&
  left.fallbackQuery === right.fallbackQuery &&
  left.fallbackError === right.fallbackError;

function accessError(error: unknown): error is {
  data: { code: "FORBIDDEN" | "UNAUTHORIZED" };
} {
  if (typeof error !== "object" || error === null || !("data" in error))
    return false;
  const data = error.data;
  return (
    typeof data === "object" &&
    data !== null &&
    "code" in data &&
    (data.code === "FORBIDDEN" || data.code === "UNAUTHORIZED")
  );
}

/** Pure reconciliation shared by the hook and already-owned imperative episodes.
 * The returned metadata contains no response/error copies or persisted input. */
export function reconcileSessionAccessDenied(
  authority: SessionAccessAuthority,
  queries: readonly SessionAccessQuery[],
  client?: QueryClient,
): SessionAccessAuthority {
  // A verified identity replaces its client. No previous client's receipt can
  // authorize this one; a missing provider never releases an existing episode.
  const previous =
    authority.client && client && authority.client !== client
      ? createSessionAccessAuthority()
      : authority;
  const receipts = client ? getSessionReadReceipts(client) : undefined;
  const slots = new Map(previous.slots);
  let changed =
    previous !== authority || (!!client && previous.client !== client);
  const put = (id: string, slot: AccessSlot) => {
    if (!sameAccessSlot(slots.get(id), slot)) {
      slots.set(id, slot);
      changed = true;
    }
  };
  const observe = (slot: AccessSlot, query: SessionReadQuery | undefined) => {
    const order = query && receipts ? receipts.read(query).denialOrder : 0;
    if (!order || slot.seenDenials.has(order)) return slot;
    return {
      ...slot,
      // Orders are client-local unique event IDs. A maximum would skip an
      // unseen older denial when the slot later visits another cached scope.
      seenDenials: new Set([...slot.seenDenials, order]),
      failure:
        !slot.failure || order > slot.failure.order ? { order } : slot.failure,
    };
  };
  // Reduce the previous exact Query before accepting a changed/default binding:
  // React can batch its denial and the input reset into a single publication.
  for (const [id, slot] of previous.slots) put(id, observe(slot, slot.binding));

  const current = new Map<
    string,
    {
      query: SessionReadQuery | undefined;
      ready: boolean;
    }
  >();
  let liveDenied = queries.some((query) => accessError(query.error));
  let allReady = true;
  for (const result of queries) {
    if (result.queryKey === undefined && result.denialKey === undefined) {
      allReady &&= !!result.isSuccess && !result.isFetching;
      continue;
    }
    const query =
      result.queryKey && client
        ? client
            .getQueryCache()
            .find({ queryKey: result.queryKey, exact: true })
        : undefined;
    const id =
      result.denialKey !== undefined
        ? "named:" + result.denialKey
        : "fixed:" +
          (query?.queryHash ??
            (client
              ? client.defaultQueryOptions({ queryKey: result.queryKey! })
                  .queryHash
              : hashKey(result.queryKey!)));
    let slot = slots.get(id) ?? {
      seenDenials: new Set<number>(),
      fallbackSeen: false,
    };
    slot = observe(slot, query);
    const history = query && receipts ? receipts.read(query) : undefined;
    const cacheError = query?.state.error;
    const cacheDenied = accessError(cacheError);
    const denied = accessError(result.error) || cacheDenied;
    liveDenied ||= denied;
    // A captured observer may lag a real successful cache read. Conceal for
    // that inconsistent descriptor, but do not fence the successful promise
    // again merely because its current data generation has changed.
    const fallbackError = cacheDenied
      ? cacheError
      : !query && accessError(result.error)
        ? result.error
        : undefined;
    if (
      fallbackError &&
      (!slot.failure ||
        !slot.fallbackSeen ||
        slot.fallbackQuery !== query ||
        slot.fallbackError?.deref() !== fallbackError)
    ) {
      const newlyRecorded =
        !!history?.denialOrder &&
        !previous.slots.get(id)?.seenDenials.has(history.denialOrder);
      if (!newlyRecorded) {
        // An initial/late-installed live error has no replayable cache event.
        // Capture once for this failure identity; data/status-only replacement
        // must not keep moving the fence over newly admitted recovery work.
        const blocked = new WeakSet<Promise<unknown>>();
        for (const cached of client?.getQueryCache().getAll() ?? []) {
          if (cached.promise) blocked.add(cached.promise);
        }
        slot = {
          ...slot,
          failure: { order: receipts?.getOrder() ?? 0, blocked },
        };
      }
      slot = {
        ...slot,
        fallbackSeen: true,
        fallbackQuery: query,
        fallbackError: new WeakRef(fallbackError),
      };
    }
    slot = { ...slot, binding: query ?? slot.binding };
    put(id, slot);
    // These bound tRPC callers use raw data, without select/placeholderData.
    // A receipt must not combine current cache data with an older observer's
    // successful domain projection. This comparison retains no payload copies.
    const ready =
      !!query &&
      !!result.isSuccess &&
      !result.isFetching &&
      result.status === query.state.status &&
      result.data === query.state.data &&
      result.error === query.state.error &&
      query.state.status === "success" &&
      query.state.fetchStatus === "idle";
    current.set(id, { query, ready });
    allReady &&= ready;
  }
  let failuresReady = true;
  let hasFailure = false;
  for (const [id, slot] of slots) {
    if (!slot.failure) continue;
    hasFailure = true;
    const binding = current.get(id);
    const proof =
      binding?.query && receipts
        ? receipts.read(binding.query).proof
        : undefined;
    failuresReady &&=
      !!binding?.ready &&
      !!proof &&
      proof.order > slot.failure.order &&
      (proof.firstDenialFence === undefined ||
        proof.firstDenialFence > slot.failure.order) &&
      !slot.failure.blocked?.has(proof.promise);
  }
  const recovered = allReady && failuresReady;
  const denied = liveDenied || ((previous.denied || hasFailure) && !recovered);
  if (!denied && recovered) {
    for (const [id, slot] of slots) {
      if (slot.failure) put(id, { ...slot, failure: undefined });
    }
  }
  if (!changed && denied === previous.denied) return previous;
  return { denied, slots, client: client ?? previous.client };
}

const emptyAccessSnapshot = () => 0;

/** Conceal before commit; only proof for the exact newly admitted read releases
 * bound episodes. Ordinary unbound/dynamic readers keep their existing contract. */
export function useSessionAccessDenied(...queries: SessionAccessQuery[]) {
  const contextClient = useContext(QueryClientContext);
  const bound = queries.some(
    (query) => query.queryKey !== undefined || query.denialKey !== undefined,
  );
  const contextReceipts = contextClient
    ? getSessionReadReceipts(contextClient)
    : undefined;
  const client = bound && contextReceipts ? contextClient : undefined;
  const receipts = client ? contextReceipts : undefined;
  const effectiveQueries =
    bound && !contextReceipts
      ? queries.map((query) => ({
          ...query,
          queryKey: undefined,
          denialKey: undefined,
        }))
      : queries;
  const [authority, setAuthority] = useState(createSessionAccessAuthority);
  let watchedHashKey = "";
  if (receipts && client) {
    const hashes = new Set<string>();
    for (const query of effectiveQueries) {
      if (query.queryKey !== undefined) {
        const queryHash =
          client.defaultQueryOptions({ queryKey: query.queryKey }).queryHash ??
          hashKey(query.queryKey);
        hashes.add(queryHash);
      }
    }
    for (const slot of authority.slots.values()) {
      if (slot.binding?.queryHash) hashes.add(slot.binding.queryHash);
    }
    if (hashes.size > 0) watchedHashKey = JSON.stringify([...hashes].sort());
  }
  const watchedHashes = useMemo(
    () => (watchedHashKey ? (JSON.parse(watchedHashKey) as string[]) : []),
    [watchedHashKey],
  );
  const subscribe = useCallback(
    (listener: () => void) => {
      if (!receipts || watchedHashes.length === 0) return () => undefined;
      const unsubscribes = watchedHashes.map((queryHash) =>
        receipts.subscribeKey(queryHash, listener),
      );
      return () => {
        for (const unsubscribe of unsubscribes) unsubscribe();
      };
    },
    [receipts, watchedHashes],
  );
  const getSnapshot = useCallback(() => {
    if (!receipts || watchedHashes.length === 0) return 0;
    let total = 0;
    for (const queryHash of watchedHashes) {
      total += receipts.getKeyRevision(queryHash);
    }
    return total;
  }, [receipts, watchedHashes]);
  useSyncExternalStore(subscribe, getSnapshot, emptyAccessSnapshot);
  const next = reconcileSessionAccessDenied(
    authority,
    effectiveQueries,
    client,
  );
  if (next !== authority) setAuthority(next);
  return next.denied;
}

/** Reuses the existing live-session check. It performs no requests and stores no private DOM. */
export function SessionViewProvider({
  identity,
  pathname,
  verified,
  children,
}: ViewContext & { children: ReactNode }) {
  useEffect(() => {
    try {
      clearOtherViewIdentities(window.sessionStorage, identity);
    } catch {
      /* Optional storage. */
    }
  }, [identity]);
  const value = useMemo(
    () => ({ identity, pathname, verified }),
    [identity, pathname, verified],
  );
  return <Context.Provider value={value}>{children}</Context.Provider>;
}

export type SessionViewOptions<T extends ViewState> = {
  /** Stable feature ID; increment it when the stored schema changes. */
  id: string;
  initialState: T;
  /** Explicit allowlist/parser. Return undefined for unknown, removed or unauthorized choices. */
  parse: (value: unknown) => T | undefined;
  /** Current period and validated query context; never raw URL tokens or private search bodies. */
  scope?: string;
  /** False on authoritative denial/module removal. Loading is not denial. */
  enabled?: boolean;
  /** Dynamic catalogs: wait for options before validating/restoring IDs. Unlike
   * denial, false leaves the saved choice intact and exposes only initialState. */
  restoreReady?: boolean;
};

const VIEW_STORAGE_EVENT = "shbs:view-state-change";
const emptyStorageSnapshot = () => null;
const EMPTY_VIEW_EXTERNAL_SNAPSHOT: {
  snapshot: string | null | undefined;
  revision: number;
} = {
  snapshot: null,
  revision: 0,
};
const emptyViewExternalSnapshot = () => EMPTY_VIEW_EXTERNAL_SNAPSHOT;
function createViewExternalStore() {
  let revision = 0;
  let cache = EMPTY_VIEW_EXTERNAL_SNAPSHOT;
  return {
    bumpRevision() {
      revision += 1;
    },
    read(canRestore: boolean, key: string) {
      let nextSnapshot: string | null | undefined = null;
      if (canRestore) {
        try {
          nextSnapshot = readViewStateSnapshot(window.sessionStorage, key);
        } catch {
          nextSnapshot = null;
        }
      }
      const nextRevision = canRestore ? revision : 0;
      if (cache.snapshot !== nextSnapshot || cache.revision !== nextRevision) {
        cache = { snapshot: nextSnapshot, revision: nextRevision };
      }
      return cache;
    },
  };
}
function subscribeViewport(notify: () => void) {
  window.addEventListener("resize", notify);
  window.addEventListener("popstate", notify);
  return () => {
    window.removeEventListener("resize", notify);
    window.removeEventListener("popstate", notify);
  };
}
const readViewport = () =>
  JSON.stringify([window.location.pathname, window.innerWidth >= 1024]);

/** Drop-in state for tabs/filters/sort/page only. URL choices belong in initialState + scope,
 * or should override the returned value in the owning feature. Never use for form drafts. */
export function useSessionViewState<T extends ViewState>(
  options: SessionViewOptions<T>,
): [T, Dispatch<SetStateAction<T>>, (next: T) => void] {
  const context = useContext(Context);
  const key = context
    ? viewStateKey(
        context.identity,
        context.pathname,
        options.id,
        options.scope ?? "",
      )
    : "";
  const enabled = options.enabled !== false;
  const restoreReady = options.restoreReady !== false;
  const active = !!context?.verified && context.identity !== "anonymous";
  const latest = useRef(options);
  // Events/effects use the latest committed parser; rendering uses options directly.
  useLayoutEffect(() => {
    latest.current = options;
  });
  const [writer] = useState(() => Symbol("view-state-writer"));
  const [externalStore] = useState(createViewExternalStore);
  const canRestore = !!key && active && enabled && restoreReady;
  const subscribe = useCallback(
    (notify: () => void) => {
      const onStorage = (event: StorageEvent) => {
        if (event.key === null || event.key === key) notify();
      };
      const onViewStorage = (event: Event) => {
        const detail = (
          event as CustomEvent<{ key?: string; writer?: symbol }>
        ).detail;
        if (detail?.writer === writer) return;
        if (detail?.key && detail.key !== key) return;
        externalStore.bumpRevision();
        notify();
      };
      window.addEventListener("storage", onStorage);
      window.addEventListener(VIEW_STORAGE_EVENT, onViewStorage);
      return () => {
        window.removeEventListener("storage", onStorage);
        window.removeEventListener(VIEW_STORAGE_EVENT, onViewStorage);
      };
    },
    [key, writer, externalStore],
  );
  const readExternal = useCallback(
    () => externalStore.read(canRestore, key),
    [key, canRestore, externalStore],
  );
  // Browser storage is an external source. The server snapshot stays empty so
  // hydration never renders another identity's remembered choice prematurely.
  const { snapshot, revision: siblingRevision } = useSyncExternalStore(
    subscribe,
    readExternal,
    emptyViewExternalSnapshot,
  );
  type Selection = {
    key: string;
    value: T;
    explicit: boolean;
    enabled: boolean;
    restored: boolean;
    snapshot: string | null | undefined;
    siblingRevision: number;
    persistence: "none" | "write" | "remove";
  };
  const initial: Selection = {
    key,
    value: options.initialState,
    explicit: false,
    enabled,
    restored: false,
    snapshot: null,
    siblingRevision: 0,
    persistence: enabled ? "none" : "remove",
  };
  const [stored, setStored] = useState(initial);
  let selection = stored.key === key ? stored : initial;
  const hasSiblingUpdate =
    canRestore &&
    selection.restored &&
    siblingRevision !== selection.siblingRevision &&
    snapshot !== null;
  if (!enabled) {
    selection = { ...initial, persistence: "remove" };
  } else if (
    canRestore &&
    (!selection.restored ||
      hasSiblingUpdate ||
      (!selection.explicit &&
        snapshot !== null &&
        selection.snapshot !== snapshot))
  ) {
    // An early explicit choice wins over older storage on first restore, and
    // deliberate local choices ignore cross-tab StorageEvent overwrites; same-tab
    // sibling writes (VIEW_STORAGE_EVENT from another writer) always propagate.
    const deliberate =
      !hasSiblingUpdate && selection.explicit
        ? options.parse(selection.value)
        : undefined;
    let restored = options.parse(
      typeof snapshot === "string" ? JSON.parse(snapshot) : undefined,
    );
    if (deliberate !== undefined) restored = deliberate;
    let restoredValue = options.initialState;
    if (restored !== undefined) restoredValue = restored;
    selection = {
      ...selection,
      value: restoredValue,
      explicit: hasSiblingUpdate ? selection.explicit : deliberate !== undefined,
      persistence:
        hasSiblingUpdate &&
        restored !== undefined &&
        JSON.stringify(restored) === snapshot
          ? "none"
          : restored !== undefined
            ? "write"
            : snapshot === null
              ? "none"
              : "remove",
    };
  }
  const nextSnapshot =
    canRestore && selection.restored && selection.explicit && !hasSiblingUpdate
      ? selection.snapshot
      : snapshot;
  selection = {
    ...selection,
    enabled,
    restored: canRestore,
    snapshot: nextSnapshot,
    siblingRevision: canRestore ? siblingRevision : 0,
  };
  if (enabled && restoreReady) {
    const parsed = options.parse(selection.value);
    if (parsed === undefined) {
      selection = {
        ...selection,
        value: options.initialState,
        explicit: false,
        snapshot,
        persistence: "remove",
      };
    } else if (JSON.stringify(parsed) !== JSON.stringify(selection.value)) {
      // Drop removed catalogue IDs in memory too, so they cannot revive while
      // storage is unavailable or a long live search exceeds its size budget.
      selection = { ...selection, value: parsed, persistence: "write" };
    }
  }
  const selectionChanged =
    selection.key !== stored.key ||
    selection.explicit !== stored.explicit ||
    selection.enabled !== stored.enabled ||
    selection.restored !== stored.restored ||
    selection.snapshot !== stored.snapshot ||
    selection.siblingRevision !== stored.siblingRevision ||
    selection.persistence !== stored.persistence ||
    (selection.value !== stored.value &&
      JSON.stringify(selection.value) !== JSON.stringify(stored.value));
  if (selectionChanged) setStored(selection);
  const value =
    enabled && restoreReady ? selection.value : options.initialState;
  const serialized = JSON.stringify(selection.value);
  const persistence = selection.persistence;
  useEffect(() => {
    if (!key) return;
    try {
      const before = readViewStateSnapshot(window.sessionStorage, key);
      if (persistence === "remove") removeViewState(window.sessionStorage, key);
      else if (persistence === "write" && active && enabled && restoreReady)
        writeViewState(window.sessionStorage, key, JSON.parse(serialized) as T);
      else return;
      if (readViewStateSnapshot(window.sessionStorage, key) !== before) {
        window.dispatchEvent(
          new CustomEvent(VIEW_STORAGE_EVENT, { detail: { key, writer } }),
        );
      }
    } catch {
      /* Optional storage never takes ownership of the live selection. */
    }
  }, [key, active, enabled, restoreReady, persistence, serialized, writer]);
  const setValue = useCallback<Dispatch<SetStateAction<T>>>(
    (next) => {
      if (!enabled || !restoreReady) return;
      // Event/effect callers use committed options, captured before React queues
      // or replays the pure updater. Render callers use reconcileValue below.
      const { initialState, parse } = latest.current;
      setStored((previous) => {
        const current = previous.key === key ? previous.value : initialState;
        const proposed = typeof next === "function" ? next(current) : next;
        const parsed = parse(proposed);
        if (parsed === undefined) return previous;
        return {
          ...previous,
          key,
          value: parsed,
          explicit: true,
          persistence: "write",
        };
      });
    },
    [key, enabled, restoreReady],
  );
  // Only for guarded reconciliation in the component that owns this hook.
  // Capture this render's allowlist before queuing a pure state update; no refs
  // or storage access may escape an abandoned render. Persistence stays above.
  const reconcileValue = (next: T) => {
    if (!enabled || !restoreReady) return;
    const parsed = options.parse(next);
    if (parsed === undefined) return;
    setStored((previous) => ({
      ...previous,
      key,
      value: parsed,
      explicit: true,
      persistence: "write",
    }));
  };
  return [value, setValue, reconcileValue];
}

export type SessionScrollOptions = {
  id: string;
  /** Include selected panel/filter/validated URL context and period where applicable. */
  scope?: string;
  ready: boolean;
  enabled?: boolean;
};

/** Server pages can register their already-authorized, fully loaded shell. */
export function SessionPagePosition(props: SessionScrollOptions) {
  useSessionPageScroll(props);
  return null;
}

/** Register once in the authorized page. Desktop management owns #admin-content;
 * other layouts own document scroll. Dialogs, tables and sidebar scroll are excluded. */
export function useSessionPageScroll({
  id,
  scope = "",
  ready,
  enabled = true,
}: SessionScrollOptions) {
  const context = useContext(Context);
  const identity = context?.identity ?? "anonymous";
  const pathname = context?.pathname ?? "";
  const active = !!context?.verified && identity !== "anonymous";
  // A retained outgoing feature must not adopt a newly verified destination
  // pathname. A new mount or explicit feature ID establishes the next owner.
  const viewport = useSyncExternalStore(
    subscribeViewport,
    readViewport,
    emptyStorageSnapshot,
  );
  const [browserPath, desktop] =
    viewport === null
      ? ["", null]
      : (JSON.parse(viewport) as [string, boolean]);
  const [routeOwner, setRouteOwner] = useState(() => ({ id, pathname: "" }));
  const matchingPath = pathname && browserPath === pathname ? pathname : "";
  if (routeOwner.id !== id || (!routeOwner.pathname && matchingPath)) {
    setRouteOwner({ id, pathname: matchingPath });
  }
  const ownsRoute = routeOwner.id === id && routeOwner.pathname === pathname;
  useEffect(() => {
    if (
      !active ||
      !ready ||
      !enabled ||
      !ownsRoute ||
      desktop === null ||
      window.location.pathname !== pathname
    )
      return;
    const pane = desktop ? document.getElementById("admin-content") : null;
    const owner = pane ?? document.scrollingElement ?? document.documentElement;
    const key = viewStateKey(
      identity,
      pathname,
      "scroll:" + id,
      scope + (desktop ? ":desktop" : ":mobile"),
    );
    let saved: unknown;
    try {
      saved = readViewState(window.sessionStorage, key);
    } catch {
      /* Optional storage. */
    }
    const target =
      typeof saved === "number" && saved >= 0
        ? Math.min(saved, 1_000_000)
        : null;
    const SCROLL_PERSIST_COOLDOWN_MS = 180;
    const nowMs = () =>
      typeof performance !== "undefined" &&
      typeof performance.now === "function"
        ? performance.now()
        : Date.now();
    let restoring = target !== null && !window.location.hash;
    let restoreFrame = 0;
    let persistFrame = 0;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let trailingPersistTimer: ReturnType<typeof setTimeout> | undefined;
    let lastPersistedAt = Number.NEGATIVE_INFINITY;
    let observer: ResizeObserver | undefined;
    let mutations: MutationObserver | undefined;
    let lastPosition: number | null = null;
    const ownsLocation = () => window.location.pathname === pathname;
    const cancelPendingPersist = () => {
      cancelAnimationFrame(persistFrame);
      persistFrame = 0;
      if (trailingPersistTimer !== undefined) {
        clearTimeout(trailingPersistTimer);
        trailingPersistTimer = undefined;
      }
    };
    const persist = () => {
      cancelPendingPersist();
      // Next can reset the destination viewport before passive effect teardown,
      // including before an already queued source-page persistence frame runs.
      if (!ownsLocation() || restoring) return;
      const position = Math.max(0, owner.scrollTop);
      lastPosition = position;
      lastPersistedAt = nowMs();
      try {
        writeViewState(window.sessionStorage, key, position);
      } catch {
        /* Optional storage. */
      }
    };
    const stopRestoration = () => {
      restoring = false;
      cancelAnimationFrame(restoreFrame);
      restoreFrame = 0;
      observer?.disconnect();
      mutations?.disconnect();
      if (timeout !== undefined) {
        clearTimeout(timeout);
        timeout = undefined;
      }
    };
    const stopAll = () => {
      stopRestoration();
      cancelPendingPersist();
    };
    const attempt = () => {
      restoreFrame = 0;
      if (!ownsLocation()) {
        stopAll();
        return;
      }
      if (!restoring || target === null) return;
      const height = pane ? pane.clientHeight : window.innerHeight;
      const maximum = Math.max(0, owner.scrollHeight - height);
      const desired = Math.min(target, maximum);
      // Browser rounding and our own scroll events must not form a feedback loop.
      if (Math.abs(owner.scrollTop - desired) > 1) owner.scrollTop = desired;
      if (maximum >= target) lastPosition = Math.max(0, owner.scrollTop);
    };
    // A user gesture always wins over recovery without cancelling pending scroll persistence.
    const gesture = () => {
      if (restoring) stopRestoration();
    };
    const onScroll = () => {
      if (!ownsLocation()) {
        stopAll();
        return;
      }
      if (restoring && target !== null) {
        const height = pane ? pane.clientHeight : window.innerHeight;
        const desired = Math.min(
          target,
          Math.max(0, owner.scrollHeight - height),
        );
        // Next may scroll after the target first fits. Keep the same bounded
        // recovery window and never persist that framework reset over the target.
        if (Math.abs(owner.scrollTop - desired) > 1) {
          cancelAnimationFrame(restoreFrame);
          restoreFrame = requestAnimationFrame(attempt);
        }
        return;
      }
      // Keep the final measurement even if route teardown precedes the next frame.
      lastPosition = Math.max(0, owner.scrollTop);
      const elapsed = nowMs() - lastPersistedAt;
      if (elapsed >= SCROLL_PERSIST_COOLDOWN_MS) {
        // Leading write on the next frame keeps short scroll bursts immediate.
        cancelPendingPersist();
        persistFrame = requestAnimationFrame(persist);
      } else {
        // Coalesce sustained high-frequency scroll writes to one bounded trailing persist.
        trailingPersistTimer ??= setTimeout(() => {
          trailingPersistTimer = undefined;
          cancelAnimationFrame(persistFrame);
          persistFrame = requestAnimationFrame(persist);
        }, SCROLL_PERSIST_COOLDOWN_MS - elapsed);
      }
    };
    const eventOwner = pane ?? window;
    eventOwner.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("pagehide", persist);
    window.addEventListener("hashchange", gesture);
    for (const name of [
      "wheel",
      "touchstart",
      "pointerdown",
      "keydown",
    ] as const)
      window.addEventListener(name, gesture, { passive: true });
    if (restoring) {
      // Next performs its own scroll handling after commit. Retry late resets/content changes,
      // bounded to five seconds; no history.state or global scrollRestoration overrides.
      restoreFrame = requestAnimationFrame(() => {
        restoreFrame = requestAnimationFrame(attempt);
      });
      if (typeof ResizeObserver !== "undefined") {
        observer = new ResizeObserver(attempt);
        observer.observe(owner);
        for (const child of Array.from(owner.children)) observer.observe(child);
      }
      // Fixed-height admin panes do not resize when rows arrive. Observe content
      // growth and new children only while the bounded recovery is running.
      mutations = new MutationObserver(() => {
        for (const child of Array.from(owner.children))
          observer?.observe(child);
        attempt();
      });
      mutations.observe(owner, { childList: true, subtree: true });
      timeout = setTimeout(() => {
        attempt();
        stopRestoration();
      }, 5000);
    }
    return () => {
      stopAll();
      if (lastPosition !== null) {
        try {
          writeViewState(window.sessionStorage, key, lastPosition);
        } catch {
          /* Optional storage. */
        }
      }
      eventOwner.removeEventListener("scroll", onScroll);
      window.removeEventListener("pagehide", persist);
      window.removeEventListener("hashchange", gesture);
      for (const name of [
        "wheel",
        "touchstart",
        "pointerdown",
        "keydown",
      ] as const)
        window.removeEventListener(name, gesture);
    };
  }, [
    identity,
    pathname,
    active,
    id,
    scope,
    ready,
    enabled,
    desktop,
    ownsRoute,
  ]);
  useEffect(() => {
    if (enabled || !context || !ownsRoute) return;
    for (const size of [":desktop", ":mobile"]) {
      try {
        removeViewState(
          window.sessionStorage,
          viewStateKey(identity, pathname, "scroll:" + id, scope + size),
        );
      } catch {
        /* Optional storage. */
      }
    }
  }, [enabled, identity, pathname, id, scope, context, ownsRoute]);
}
