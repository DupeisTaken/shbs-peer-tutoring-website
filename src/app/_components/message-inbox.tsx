"use client";
import {
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type SetStateAction,
} from "react";
import {
  QueryClientContext,
  type QueryCacheNotifyEvent,
  type QueryClient,
} from "@tanstack/react-query";
import { useFormatter, useTranslations } from "next-intl";
import { api } from "~/trpc/react";
import { MAX_MESSAGE_RECIPIENTS, type MessageGroup } from "~/lib/messaging";
import { localizeClientError } from "~/lib/account-error-message";
import {
  formatClientError,
  type ClientErrorLike,
} from "~/lib/client-error-message";
import { trpcProcedureKey, trpcQueryKey } from "~/lib/trpc-query-key";
import { useSafeLocale } from "./use-safe-locale";
import { Pager } from "./ui/pager";
import { Button, ChoiceButton } from "./ui/button";
import {
  FieldError,
  useFormValidation,
} from "./ui/form-validation";
import { FormActions, InlineNotice, StatePanel } from "./ui/patterns";
import { StatusToast } from "./ui/top-toast";
import { focusVisibleContext } from "./focus-visible-context";
import { ProfileDialog } from "./profile-dialog";
import {
  useSessionAccessDenied,
  useSessionPageScroll,
  useSessionViewState,
} from "./session-view-state";
import { viewPage, viewSearch } from "~/lib/session-view-state";
import { settleRefreshes } from "~/lib/settle-refreshes";
import { useIdlePollInterval } from "./use-idle-poll";
import { useWorkspaceRealtime } from "./use-workspace-realtime";

type Contact = {
  id: string;
  name: string | null;
  username: string | null;
  role: string;
};
type MessageDraft = { selected: Contact[]; body: string; clientKey: string };
type ReplyTarget = { contact: Contact; messageId: string };
type InboxView = {
  page: number;
  contactPage: number;
  search: string;
  unreadOnly: boolean;
};
const INITIAL_INBOX_VIEW: InboxView = {
  page: 0,
  contactPage: 0,
  search: "",
  unreadOnly: false,
};

type ObservedHiddenValue = Date | string;
type CachedInboxRow = {
  id: string;
  body?: string | null;
  hiddenAt?: Date | string | null;
  readAt?: Date | string | null;
};
type CachedInboxPage = {
  rows: CachedInboxRow[];
  more?: boolean;
};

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

function isInboxQueryKey(queryKey: readonly unknown[]): boolean {
  const first = queryKey[0];
  if (!Array.isArray(first) || first.length < 2) return false;
  return (
    first[0] === "messaging" &&
    (first[1] === "inboxPage" || first[1] === "inbox")
  );
}

function sameHiddenAt(
  left: ObservedHiddenValue | undefined,
  right: ObservedHiddenValue,
): boolean {
  if (left === right) return true;
  if (left instanceof Date && right instanceof Date) {
    return left.getTime() === right.getTime();
  }
  return false;
}

function isCachedInboxRow(value: unknown): value is CachedInboxRow {
  return (
    typeof value === "object" &&
    value !== null &&
    "id" in value &&
    typeof value.id === "string"
  );
}

function isCachedInboxPage(value: unknown): value is CachedInboxPage {
  return (
    typeof value === "object" &&
    value !== null &&
    "rows" in value &&
    Array.isArray(value.rows)
  );
}

function extractInboxRows(data: unknown): readonly CachedInboxRow[] | null {
  if (Array.isArray(data)) {
    const rows: CachedInboxRow[] = [];
    for (const item of data) {
      if (isCachedInboxRow(item)) rows.push(item);
    }
    return rows;
  }
  if (isCachedInboxPage(data)) {
    const rows: CachedInboxRow[] = [];
    for (const item of data.rows) {
      if (isCachedInboxRow(item)) rows.push(item);
    }
    return rows;
  }
  return null;
}

function rowsHaveHiddenId(
  rows: unknown[],
  ids: ReadonlySet<string>,
): boolean {
  for (const row of rows) {
    if (!isCachedInboxRow(row)) continue;
    if (ids.has(row.id) && (row.hiddenAt != null || row.body === null)) {
      return true;
    }
  }
  return false;
}

function inboxDataHasHiddenId(
  data: unknown,
  ids: ReadonlySet<string>,
): boolean {
  if (ids.size === 0 || data == null) return false;
  if (Array.isArray(data)) return rowsHaveHiddenId(data, ids);
  if (isCachedInboxPage(data)) return rowsHaveHiddenId(data.rows, ids);
  return false;
}

function getActiveHiddenMap(
  entries: ReadonlyMap<string, ModerationEntry>,
): Map<string, ObservedHiddenValue> {
  const active = new Map<string, ObservedHiddenValue>();
  for (const [id, entry] of entries) {
    if (entry.hidden) active.set(id, entry.hiddenAt);
  }
  return active;
}

function rowsNeedRedaction(
  rows: unknown[],
  hiddenMap: ReadonlyMap<string, ObservedHiddenValue>,
): boolean {
  for (const row of rows) {
    if (!isCachedInboxRow(row)) continue;
    if (
      hiddenMap.has(row.id) &&
      (row.body !== null || row.hiddenAt == null)
    ) {
      return true;
    }
  }
  return false;
}

function inboxDataNeedsRedaction(
  data: unknown,
  hiddenMap: ReadonlyMap<string, ObservedHiddenValue>,
): boolean {
  if (hiddenMap.size === 0 || data == null) return false;
  if (Array.isArray(data)) return rowsNeedRedaction(data, hiddenMap);
  if (isCachedInboxPage(data)) return rowsNeedRedaction(data.rows, hiddenMap);
  return false;
}

function redactInboxRows<T>(
  rows: readonly T[],
  hiddenMap: ReadonlyMap<string, ObservedHiddenValue>,
): readonly T[] {
  let changed = false;
  const next = rows.map((row) => {
    if (!isCachedInboxRow(row)) return row;
    const observedHiddenAt = hiddenMap.get(row.id);
    if (observedHiddenAt === undefined) return row;
    if (row.body === null && row.hiddenAt != null) return row;
    changed = true;
    return {
      ...row,
      body: null,
      hiddenAt: row.hiddenAt ?? observedHiddenAt,
    };
  });
  return changed ? next : rows;
}

function redactHiddenMessagesInCache(
  queryClient: QueryClient,
  hiddenMap: ReadonlyMap<string, ObservedHiddenValue>,
) {
  if (hiddenMap.size === 0) return;
  const procedureKeys = [
    trpcProcedureKey(api.messaging.inboxPage, ["messaging", "inboxPage"]),
    trpcProcedureKey(api.messaging.inbox, ["messaging", "inbox"]),
  ];
  for (const queryKey of procedureKeys) {
    const matchingQueries = queryClient.getQueryCache().findAll({
      queryKey,
      predicate: (query) => inboxDataNeedsRedaction(query.state.data, hiddenMap),
    });
    if (matchingQueries.length === 0) continue;
    const preserved = matchingQueries.map((query) => ({
      queryKey: query.queryKey,
      updatedAt: query.state.dataUpdatedAt,
      wasInvalidated: query.state.isInvalidated,
    }));
    for (const entry of preserved) {
      queryClient.setQueriesData(
        { queryKey: entry.queryKey, exact: true },
        (current: unknown) => {
          if (Array.isArray(current)) {
            return redactInboxRows(current as readonly unknown[], hiddenMap);
          }
          if (isCachedInboxPage(current)) {
            const nextRows = redactInboxRows(current.rows, hiddenMap);
            return nextRows === current.rows
              ? current
              : { ...current, rows: nextRows };
          }
          return current;
        },
        entry.updatedAt > 0 ? { updatedAt: entry.updatedAt } : undefined,
      );
      if (entry.wasInvalidated) {
        void queryClient.invalidateQueries({
          queryKey: entry.queryKey,
          exact: true,
          refetchType: "none",
        });
      }
    }
  }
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

function rowsNeedReadReconcile(rows: unknown[], messageId: string): boolean {
  for (const row of rows) {
    if (!isCachedInboxRow(row)) continue;
    if (row.id === messageId && row.readAt == null) return true;
  }
  return false;
}

function inboxDataNeedsReadReconcile(
  data: unknown,
  messageId: string,
): boolean {
  if (data == null) return false;
  if (Array.isArray(data)) return rowsNeedReadReconcile(data, messageId);
  if (isCachedInboxPage(data))
    return rowsNeedReadReconcile(data.rows, messageId);
  return false;
}

function reconcileReadRows<T>(
  rows: readonly T[],
  messageId: string,
  readAt: Date,
): readonly T[] {
  let changed = false;
  const next = rows.map((row) => {
    if (!isCachedInboxRow(row)) return row;
    if (row.id !== messageId || row.readAt != null) return row;
    changed = true;
    return { ...row, readAt };
  });
  return changed ? next : rows;
}

function reconcileReadInInboxCache(
  queryClient: QueryClient,
  messageId: string,
  readAt: Date,
) {
  const procedureKeys = [
    trpcProcedureKey(api.messaging.inboxPage, ["messaging", "inboxPage"]),
    trpcProcedureKey(api.messaging.inbox, ["messaging", "inbox"]),
  ];
  for (const queryKey of procedureKeys) {
    queryClient.setQueriesData(
      {
        queryKey,
        predicate: (query) =>
          inboxDataNeedsReadReconcile(query.state.data, messageId),
      },
      (current: unknown) => {
        if (Array.isArray(current)) {
          return reconcileReadRows(
            current as readonly unknown[],
            messageId,
            readAt,
          );
        }
        if (isCachedInboxPage(current)) {
          const nextRows = reconcileReadRows(current.rows, messageId, readAt);
          return nextRows === current.rows
            ? current
            : { ...current, rows: nextRows };
        }
        return current;
      },
    );
  }
}
function parseInboxView(value: unknown): InboxView | undefined {
  if (
    !value ||
    typeof value !== "object" ||
    !("page" in value) ||
    !("contactPage" in value) ||
    !("search" in value)
  )
    return;
  const page = viewPage(value.page),
    contactPage = viewPage(value.contactPage),
    search = viewSearch(value.search);
  const unreadOnly =
    "unreadOnly" in value
      ? typeof value.unreadOnly === "boolean"
        ? value.unreadOnly
        : undefined
      : false;
  return page === undefined ||
    contactPage === undefined ||
    search === undefined ||
    unreadOnly === undefined
    ? undefined
    : { page, contactPage, search, unreadOnly };
}
export function MessageInbox({
  viewScope = "",
  sessionCohortId,
  initialRecipients = [],
  dialog,
}: {
  viewScope?: string;
  sessionCohortId?: string;
  initialRecipients?: Contact[];
  dialog?: { open: boolean; title: string; onClose: () => void };
}) {
  const format = useFormatter();
  const t = useTranslations("workflows");
  const m = useTranslations("messaging");
  const locale = useSafeLocale();
  const planning = useTranslations("sessionPlanning");
  const recovery = useTranslations("participantRecovery");
  const roleLabel = useTranslations("admin.users.roles");
  const validationText = useTranslations("formValidation");
  const errorRecovery = useTranslations("errorRecovery");
  const formatError = (err: ClientErrorLike) =>
    localizeClientError(
      err,
      locale,
      formatClientError(err, (key) =>
        errorRecovery(key.replace(/^errorRecovery\./, "")),
      ),
    );
  const { containerRef, attempted, markAttempted, resetValidation } =
    useFormValidation<HTMLFormElement>();
  const queryClient = useContext(QueryClientContext);
  const [accessLost, setAccessLost] = useState(false);
  const [recoveringScope, setRecoveringScope] = useState(false);
  const [sendRefreshFailed, setSendRefreshFailed] = useState(false);
  const [refreshingSent, setRefreshingSent] = useState(false);
  const scopeRecoveryAdmission = useRef(false);
  // Only standalone views persist list/search choices in sessionStorage; dialog
  // composers keep transient local list/search state without writing private
  // search terms to storage. Recipients, body, reply drafts and send keys keep
  // their private mounted lifetime.
  const [persistedView, setPersistedView, reconcilePersistedView] =
    useSessionViewState<InboxView>({
      id: "message-lists-v1",
      scope: viewScope,
      initialState: INITIAL_INBOX_VIEW,
      parse: parseInboxView,
      enabled: !accessLost && !dialog,
    });
  const [dialogView, setDialogView] = useState<InboxView>(INITIAL_INBOX_VIEW);
  const view = dialog
    ? accessLost
      ? INITIAL_INBOX_VIEW
      : dialogView
    : persistedView;
  const setView = (next: SetStateAction<InboxView>) => {
    if (dialog) {
      if (accessLost) return;
      setDialogView((current) => {
        const proposed = typeof next === "function" ? next(current) : next;
        return parseInboxView(proposed) ?? current;
      });
      return;
    }
    setPersistedView(next);
  };
  const { page, contactPage, search, unreadOnly } = view;
  const [debouncedSearch, setDebouncedSearch] = useState(search);
  useEffect(() => {
    const timer = setTimeout(() => setDebouncedSearch(search), 150);
    return () => clearTimeout(timer);
  }, [search]);
  const effectiveSearch = search === "" ? "" : debouncedSearch;
  const setPage = (page: number) => {
    pendingReadFocus.current = null;
    appliedReadFocusTarget.current = null;
    setView((current) => ({ ...current, page }));
  };
  const setContactPage = (contactPage: number) =>
    setView((current) => ({ ...current, contactPage }));
  const setUnreadOnly = (nextUnreadOnly: boolean) => {
    pendingReadFocus.current = null;
    appliedReadFocusTarget.current = null;
    setView((current) =>
      current.unreadOnly === nextUnreadOnly
        ? current
        : { ...current, unreadOnly: nextUnreadOnly, page: 0 },
    );
  };
  // Store selected identities independently of the current search/page result.
  const [selected, setSelected] = useState<Contact[]>(initialRecipients);
  const [body, setBody] = useState("");
  const [clientKey, setClientKey] = useState(() => crypto.randomUUID());
  const [replyTarget, setReplyTarget] = useState<ReplyTarget | null>(null);
  const replyTo = replyTarget?.contact ?? null;
  const [pendingReadKeys, setPendingReadKeys] = useState<Set<string>>(
    () => new Set(),
  );
  const readAdmitted = useRef(new Set<string>());
  const previousDraft = useRef<MessageDraft | null>(null);
  const sendAdmission = useRef(false);
  const replyDrafts = useRef(new Map<string, MessageDraft>());
  const replyOpener = useRef<HTMLButtonElement | null>(null);
  const bodyField = useRef<HTMLTextAreaElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const chipRefs = useRef(new Map<string, HTMLButtonElement>());
  const composerContext = useRef<HTMLDivElement>(null);
  const inboxHeadingRef = useRef<HTMLHeadingElement>(null);
  const messageHeadingRefs = useRef(new Map<string, HTMLHeadingElement>());
  const pendingReadFocus = useRef<{
    markedId: string;
    nextId: string | null;
    prevId: string | null;
  } | null>(null);
  const appliedReadFocusTarget = useRef<HTMLElement | null>(null);
  const lastHandledReadFocusRequest = useRef(0);
  const requestedFocus = useRef<HTMLElement | null>(null);
  const [focusRequest, setFocusRequest] = useState(0);
  const [readFocusRequest, setReadFocusRequest] = useState(0);
  const cohortScopeKey = sessionCohortId ?? "global";
  useEffect(() => {
    // Wait for the composer to expand/collapse before measuring the target.
    const opener = requestedFocus.current;
    const usable =
      opener?.isConnected &&
      !opener.matches(':disabled, [aria-disabled="true"]') &&
      !opener.closest("[hidden], [inert]");
    if (focusRequest)
      focusVisibleContext(
        usable ? opener : bodyField.current,
        usable ? null : composerContext.current,
      );
  }, [focusRequest]);
  // Keep the private draft owner mounted while its optional dialog is closed,
  // but suspend polling, resume callbacks and unnecessary reads until reopened.
  const showBody = !dialog || dialog.open;
  const queriesEnabled = showBody && !accessLost;
  const contactsInput = {
    search: effectiveSearch,
    page: contactPage,
    sessionCohortId,
  };
  const inboxInput = {
    page,
    sessionCohortId,
    ...(unreadOnly ? { unreadOnly: true } : {}),
  };
  const contacts = api.messaging.recipients.useQuery(contactsInput, {
    enabled: queriesEnabled,
  });
  const permission = api.messaging.permission.useQuery(undefined, {
    enabled: queriesEnabled,
  });
  const contactsRefetchRef = useRef<
    ((options?: { cancelRefetch?: boolean }) => Promise<unknown>) | null
  >(null);
  const permissionRefetchRef = useRef<
    ((options?: { cancelRefetch?: boolean }) => Promise<unknown>) | null
  >(null);
  const inboxRefetchRef = useRef<
    ((options?: { cancelRefetch?: boolean }) => Promise<unknown>) | null
  >(null);
  const queriesEnabledRef = useRef(queriesEnabled);
  const inboxPollInterval = useIdlePollInterval({
    enabled: queriesEnabled,
    activeIntervalMs: 60_000,
    onResume: () => {
      if (!queriesEnabledRef.current) return;
      void inboxRefetchRef.current?.({ cancelRefetch: false });
    },
  });
  const inbox = api.messaging.inboxPage.useQuery(inboxInput, {
    enabled: queriesEnabled,
    refetchInterval: inboxPollInterval,
    refetchIntervalInBackground: false,
  });
  useWorkspaceRealtime({
    enabled: queriesEnabled,
    topics: ["messages", "resync"],
    onEvent: () => {
      if (!queriesEnabledRef.current) return;
      void inboxRefetchRef.current?.({ cancelRefetch: false });
    },
  });
  useEffect(() => {
    queriesEnabledRef.current = queriesEnabled;
    contactsRefetchRef.current = contacts.refetch;
    permissionRefetchRef.current = permission.refetch;
    inboxRefetchRef.current = inbox.refetch;
  }, [queriesEnabled, contacts.refetch, permission.refetch, inbox.refetch]);
  const accessDenied = useSessionAccessDenied(
    {
      ...contacts,
      denialKey: "messaging-recipients",
      queryKey: trpcQueryKey(
        api.messaging.recipients,
        ["messaging", "recipients"],
        contactsInput,
      ),
    },
    {
      ...inbox,
      denialKey: "messaging-inbox",
      queryKey: trpcQueryKey(
        api.messaging.inboxPage,
        ["messaging", "inboxPage"],
        inboxInput,
      ),
    },
    {
      ...permission,
      denialKey: "messaging-permission",
      queryKey: trpcQueryKey(api.messaging.permission, [
        "messaging",
        "permission",
      ]),
    },
  );
  // Cached private content is concealed before commit. Only the explicit complete
  // read recovery below releases this latch; cached sibling success cannot do so.
  if (accessDenied && !accessLost) {
    setAccessLost(true);
    setSendRefreshFailed(false);
    if (dialog) setDialogView(INITIAL_INBOX_VIEW);
  }
  const concealScope = accessDenied || accessLost;
  const wasVisibleRef = useRef(showBody);
  useEffect(() => {
    const wasVisible = wasVisibleRef.current;
    wasVisibleRef.current = showBody;
    // Revalidate suspended dialog reads on reopen without cancelling an already
    // admitted stale refetch or bypassing an active access-denial latch.
    if (!wasVisible && showBody && !concealScope) {
      void contactsRefetchRef.current?.({ cancelRefetch: false });
      void permissionRefetchRef.current?.({ cancelRefetch: false });
      void inboxRefetchRef.current?.({ cancelRefetch: false });
    }
  }, [showBody, concealScope]);
  useEffect(() => {
    if (!concealScope) return;
    queryClient?.removeQueries({
      queryKey: trpcProcedureKey(api.messaging.recipients, [
        "messaging",
        "recipients",
      ]),
    });
    queryClient?.removeQueries({
      queryKey: trpcProcedureKey(api.messaging.inboxPage, [
        "messaging",
        "inboxPage",
      ]),
    });
    queryClient?.removeQueries({
      queryKey: trpcProcedureKey(api.messaging.inbox, [
        "messaging",
        "inbox",
      ]),
    });
    queryClient?.removeQueries({
      queryKey: trpcProcedureKey(api.messaging.permission, [
        "messaging",
        "permission",
      ]),
    });
  }, [concealScope, queryClient]);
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
  useSyncExternalStore(
    subscribeModeration,
    getModerationSnapshot,
    () => 0,
  );
  const activeLedger =
    queryClient && !concealScope
      ? sessionModerationLedgers.get(queryClient)
      : undefined;
  const isMessageHidden = (msg: {
    id: string;
    hiddenAt?: Date | string | null;
    body?: string | null;
  }) =>
    msg.hiddenAt != null ||
    msg.body === null ||
    (activeLedger?.isHidden(msg.id) ?? false);
  async function recoverScope() {
    if (scopeRecoveryAdmission.current) return;
    scopeRecoveryAdmission.current = true;
    setRecoveringScope(true);
    try {
      // Cached sibling success is not fresh authority. Refetch every owned private
      // read; restricted cohort participants still recover out of accessDenied so
      // they see the explicit restricted notice instead of looping in denial.
      await settleRefreshes([
        async () => {
          const result = await contacts.refetch({ throwOnError: true });
          if (!result.data) throw new Error("Missing scoped contacts");
        },
        async () => {
          const result = await inbox.refetch({ throwOnError: true });
          if (!result.data) throw new Error("Missing scoped messages");
        },
        async () => {
          const result = await permission.refetch({ throwOnError: true });
          if (!result.data) throw new Error("Messaging unavailable");
        },
      ]);
      setAccessLost(false);
    } catch {
      setAccessLost(true);
    } finally {
      scopeRecoveryAdmission.current = false;
      setRecoveringScope(false);
    }
  }
  useSessionPageScroll({
    id: "message-inbox-v1",
    scope: `${viewScope}:${page}:${contactPage}:${effectiveSearch}:${unreadOnly ? "unread" : "all"}`,
    ready: !!contacts.data && !!inbox.data,
    enabled: !dialog && !concealScope,
  });
  // Empty-after-mark-read pagination reconciliation: if marking the last unread
  // message on a later page empties that page, step back automatically.
  if (
    unreadOnly &&
    page > 0 &&
    inbox.data?.rows.length === 0 &&
    !inbox.isFetching &&
    !inbox.error
  ) {
    const nextView = { ...view, page: page - 1 };
    if (dialog) {
      if (!accessLost) setDialogView(nextView);
    } else {
      reconcilePersistedView(nextView);
    }
  }
  const refreshAfterSend = async () => {
    setRefreshingSent(true);
    try {
      const inboxPageKey = trpcProcedureKey(api.messaging.inboxPage, [
        "messaging",
        "inboxPage",
      ]);
      const inboxKey = trpcProcedureKey(api.messaging.inbox, [
        "messaging",
        "inbox",
      ]);
      await queryClient?.cancelQueries({ queryKey: inboxPageKey });
      await queryClient?.cancelQueries({ queryKey: inboxKey });
      await queryClient?.invalidateQueries({
        queryKey: inboxPageKey,
        refetchType: "none",
      });
      await queryClient?.invalidateQueries({
        queryKey: inboxKey,
        refetchType: "none",
      });
      const result = await inbox.refetch({ throwOnError: true });
      if (result.error || !result.data) throw new Error("Inbox refresh failed");
      setSendRefreshFailed(false);
    } catch {
      setSendRefreshFailed(true);
    } finally {
      setRefreshingSent(false);
    }
  };
  const send = api.messaging.send.useMutation({
    onSuccess: async () => {
      if (replyTo) replyDrafts.current.delete(replyTo.id);
      // A reply is a separate payload. Sending it must not erase a general draft.
      restoreDraft(replyTo ? previousDraft.current : null);
      setReplyTarget(null);
      previousDraft.current = null;
      try {
        await refreshAfterSend();
      } finally {
        sendAdmission.current = false;
      }
    },
    onError: () => {
      sendAdmission.current = false;
    },
    onSettled: () => {
      sendAdmission.current = false;
    },
  });
  const read = api.messaging.markRead.useMutation({
    onSuccess: async (_data, variables) => {
      try {
        const inboxPageKey = trpcProcedureKey(api.messaging.inboxPage, [
          "messaging",
          "inboxPage",
        ]);
        const inboxKey = trpcProcedureKey(api.messaging.inbox, [
          "messaging",
          "inbox",
        ]);
        await queryClient?.cancelQueries({ queryKey: inboxPageKey });
        await queryClient?.cancelQueries({ queryKey: inboxKey });
        if (queryClient && variables?.id) {
          reconcileReadInInboxCache(queryClient, variables.id, new Date());
        }
        await queryClient?.invalidateQueries({
          queryKey: inboxPageKey,
          refetchType: "none",
        });
        await queryClient?.invalidateQueries({
          queryKey: inboxKey,
          refetchType: "none",
        });
        await inbox.refetch();
      } finally {
        if (variables?.id) {
          const readKey = `${cohortScopeKey}:${variables.id}`;
          readAdmitted.current.delete(readKey);
          setPendingReadKeys((current) => {
            if (!current.has(readKey)) return current;
            const next = new Set(current);
            next.delete(readKey);
            return next;
          });
        }
      }
    },
    onError: (_err, variables) => {
      if (variables?.id) {
        const readKey = `${cohortScopeKey}:${variables.id}`;
        readAdmitted.current.delete(readKey);
        setPendingReadKeys((current) => {
          if (!current.has(readKey)) return current;
          const next = new Set(current);
          next.delete(readKey);
          return next;
        });
      }
    },
  });
  function changeSelection(next: Contact[]) {
    setSelected(next);
    setClientKey(crypto.randomUUID());
    send.reset();
  }
  function removeSelectedChip(contactId: string) {
    const idx = selected.findIndex((s) => s.id === contactId);
    const next = selected.filter((s) => s.id !== contactId);
    changeSelection(next);
    requestAnimationFrame(() => {
      const nextTarget = next[idx] ?? next[idx - 1];
      if (nextTarget) {
        chipRefs.current.get(nextTarget.id)?.focus();
      } else {
        searchInputRef.current?.focus();
      }
    });
  }
  const permissionReady =
    !!permission.data &&
    !permission.error &&
    !permission.data.restricted &&
    !concealScope &&
    !recoveringScope;
  function restoreDraft(draft: MessageDraft | null) {
    setBody(draft?.body ?? "");
    setSelected(draft?.selected ?? []);
    setClientKey(draft?.clientKey ?? crypto.randomUUID());
  }
  const inboxRows = inbox.data?.rows;
  const replySourceMessage =
    !accessDenied && !concealScope && !inbox.error && replyTarget
      ? inboxRows?.find((msg) => msg.id === replyTarget.messageId)
      : undefined;
  const replyExcerpt =
    replySourceMessage &&
    !isMessageHidden(replySourceMessage) &&
    typeof replySourceMessage.body === "string"
      ? replySourceMessage.body.trim()
      : "";
  function beginReply(
    contact: Contact,
    messageId: string,
    opener: HTMLButtonElement,
  ) {
    if (send.isPending || !permissionReady) return;
    const current = { selected, body, clientKey };
    // Preserve payload and retry key independently for every recipient. Never
    // silently redirect an existing general message to the clicked sender.
    if (replyTo) replyDrafts.current.set(replyTo.id, current);
    else previousDraft.current = current;
    restoreDraft(
      replyDrafts.current.get(contact.id) ?? {
        selected: [contact],
        body: "",
        clientKey: crypto.randomUUID(),
      },
    );
    pendingReadFocus.current = null;
    appliedReadFocusTarget.current = null;
    setReplyTarget({ contact, messageId });
    replyOpener.current = opener;
    requestedFocus.current = null;
    send.reset();
    setFocusRequest((request) => request + 1);
  }
  function cancelReply() {
    if (send.isPending || !replyTo) return;
    pendingReadFocus.current = null;
    appliedReadFocusTarget.current = null;
    replyDrafts.current.set(replyTo.id, { selected, body, clientKey });
    restoreDraft(previousDraft.current);
    previousDraft.current = null;
    setReplyTarget(null);
    send.reset();
    requestedFocus.current = replyOpener.current;
    setFocusRequest((request) => request + 1);
  }
  useEffect(() => {
    if (concealScope || !pendingReadFocus.current) return;
    const isNewRequest =
      readFocusRequest !== lastHandledReadFocusRequest.current;
    const applied = appliedReadFocusTarget.current;
    const appliedDetached =
      !!applied &&
      !applied.isConnected &&
      (document.activeElement === null ||
        document.activeElement === document.body);
    if (isNewRequest || appliedDetached) {
      lastHandledReadFocusRequest.current = readFocusRequest;
      const { markedId, nextId, prevId } = pendingReadFocus.current;
      const usableHeading = (id: string | null) => {
        if (!id) return null;
        const heading = messageHeadingRefs.current.get(id);
        return heading?.isConnected ? heading : null;
      };
      const firstRemainingId =
        inboxRows?.find((row) => !unreadOnly || row.id !== markedId)?.id ??
        null;
      const target =
        usableHeading(nextId) ??
        usableHeading(prevId) ??
        (!unreadOnly ? usableHeading(markedId) : null) ??
        usableHeading(firstRemainingId) ??
        (inboxHeadingRef.current?.isConnected
          ? inboxHeadingRef.current
          : null);
      if (target) {
        appliedReadFocusTarget.current = target;
        focusVisibleContext(target);
      }
    }
    if (pendingReadKeys.size === 0 && !read.isPending && !inbox.isFetching) {
      pendingReadFocus.current = null;
      appliedReadFocusTarget.current = null;
    }
  }, [
    concealScope,
    inbox.isFetching,
    inboxRows,
    pendingReadKeys.size,
    read.isPending,
    readFocusRequest,
    unreadOnly,
  ]);
  const statusToasts = (
    <>
      {send.isSuccess && (
        <StatusToast
          tone="success"
          announcement="status"
          onDismiss={() => send.reset?.()}
        >
          {m("sentCount", { count: send.data.count })}
        </StatusToast>
      )}
      {send.error && (
        <StatusToast
          tone="error"
          announcement="alert"
          onDismiss={() => send.reset?.()}
        >
          {formatError(send.error)}
        </StatusToast>
      )}
      {read.error && (
        <StatusToast
          tone="error"
          announcement="alert"
          onDismiss={() => read.reset?.()}
        >
          {formatError(read.error)}
        </StatusToast>
      )}
    </>
  );
  // The dialog receives only this owner's write, so pending sends block dismissal.
  const content = !showBody ? null : concealScope ? (
    <StatePanel
      kind="denied"
      title={recovery("accessDenied")}
      action={
        <Button disabled={recoveringScope} onClick={() => void recoverScope()}>
          {recovery("retry")}
        </Button>
      }
    >
      <p>{recovery("accessDeniedHelp")}</p>
    </StatePanel>
  ) : (
    <div className="space-y-5">
      <InlineNotice>
        <p className="font-semibold">{m("privacyTitle")}</p>
        <p className="mt-1">{m("disclosure")}</p>
        <details className="mt-2 text-xs">
          <summary className="min-h-11 cursor-pointer py-3.5 font-medium hover:underline lg:min-h-0 lg:py-0">
            {m("privacyDetails")}
          </summary>
          <p className="mt-1">{m("legacyHelp")}</p>
        </details>
      </InlineNotice>
      {/* Real inbox-first DOM order aligns keyboard traversal with mobile reading order without CSS order-2. */}
      <div className="grid items-start gap-6 xl:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
        <section className="min-w-0 space-y-4" aria-label={m("inbox")}>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2
              ref={inboxHeadingRef}
              tabIndex={-1}
              className="section-title focus-visible:ring-accent-500 rounded-sm focus:outline-none focus-visible:ring-2"
            >
              {m("inbox")}
            </h2>
            <div className="flex flex-wrap items-center gap-2">
              <div
                role="group"
                aria-label={m("filterLabel")}
                className="flex items-center gap-1.5"
              >
                <ChoiceButton
                  size="compact"
                  selected={!unreadOnly}
                  onClick={() => setUnreadOnly(false)}
                >
                  {m("filterAll")}
                </ChoiceButton>
                <ChoiceButton
                  size="compact"
                  selected={unreadOnly}
                  onClick={() => setUnreadOnly(true)}
                >
                  {m("filterUnread")}
                </ChoiceButton>
              </div>
              <Button
                size="compact"
                className="xl:hidden"
                onClick={() => {
                  const target =
                    replyTo || searchInputRef.current?.disabled
                      ? bodyField.current
                      : searchInputRef.current;
                  focusVisibleContext(target, containerRef.current);
                }}
              >
                {m("newMessageJump")}
              </Button>
            </div>
          </div>
          {inbox.isLoading && (
            <div className="space-y-3">
              <p role="status" className="muted text-sm">
                {m("loading")}
              </p>
              <div className="space-y-2" aria-hidden="true">
                <div className="h-24 animate-pulse rounded-xl bg-slate-100 motion-reduce:animate-none" />
                <div className="h-24 animate-pulse rounded-xl bg-slate-100 motion-reduce:animate-none" />
              </div>
            </div>
          )}
          {inbox.error && (
            <StatePanel
              kind="error"
              title={formatError(inbox.error)}
              action={
                <Button size="compact" onClick={() => void inbox.refetch()}>
                  {m("retry")}
                </Button>
              }
            />
          )}
          {!inbox.isLoading && inbox.data?.rows.length === 0 && (
            <p className="card muted p-6">
              {unreadOnly ? m("emptyUnread") : t("empty")}
            </p>
          )}
          {inbox.data?.rows.map((msg, index) => {
            const readKey = `${cohortScopeKey}:${msg.id}`;
            const isUnread =
              msg.incoming && !msg.readAt && !pendingReadKeys.has(readKey);
            return (
              <article
                className={`card min-w-0 p-5 ${isUnread ? "border-l-accent-500 border-l-4" : ""}`}
                key={msg.id}
              >
                <div className="flex flex-wrap justify-between gap-2">
                  <h3
                    ref={(node) => {
                      if (node) messageHeadingRefs.current.set(msg.id, node);
                      else messageHeadingRefs.current.delete(msg.id);
                    }}
                    tabIndex={-1}
                    className="focus-visible:ring-accent-500 rounded-sm font-semibold break-words focus:outline-none focus-visible:ring-2"
                  >
                    {msg.sender} → {msg.recipient}
                  </h3>
                  <time className="muted text-xs">
                    {format.dateTime(msg.createdAt, {
                      dateStyle: "medium",
                      timeStyle: "short",
                    })}
                  </time>
                </div>
                {!msg.supervisable && (
                  <p className="muted mt-2 text-xs">{m("legacy")}</p>
                )}
                <p className="my-4 break-words whitespace-pre-wrap">
                  {isMessageHidden(msg) ? m("hiddenMessage") : msg.body}
                </p>
                <div className="flex flex-wrap gap-3">
                  {msg.incoming && (
                    <Button
                      size="compact"
                      disabled={
                        !msg.canReply ||
                        !msg.replyRecipient ||
                        send.isPending ||
                        !permissionReady
                      }
                      onClick={(event) => {
                        if (!msg.replyRecipient) return;
                        beginReply(
                          msg.replyRecipient,
                          msg.id,
                          event.currentTarget,
                        );
                      }}
                    >
                      {t("reply")}
                    </Button>
                  )}
                  {isUnread && (
                    <Button
                      size="compact"
                      disabled={read.isPending}
                      onClick={() => {
                        if (readAdmitted.current.has(readKey)) return;
                        const rows = inbox.data?.rows ?? [];
                        pendingReadFocus.current = {
                          markedId: msg.id,
                          nextId: rows[index + 1]?.id ?? null,
                          prevId: rows[index - 1]?.id ?? null,
                        };
                        appliedReadFocusTarget.current = null;
                        readAdmitted.current.add(readKey);
                        setPendingReadKeys((current) =>
                          new Set(current).add(readKey),
                        );
                        setReadFocusRequest((request) => request + 1);
                        read.mutate({ id: msg.id });
                      }}
                    >
                      {t("read")}
                    </Button>
                  )}
                </div>
                {msg.incoming && !msg.canReply && (
                  <p className="muted mt-2 text-xs">{m("replyUnavailable")}</p>
                )}
              </article>
            );
          })}
          <Pager
            label={m("inbox")}
            page={page}
            setPage={setPage}
            more={!!inbox.data?.more}
            disabled={inbox.isLoading}
          />
        </section>
        <form
          ref={containerRef}
          noValidate
          aria-label={t("send")}
          aria-busy={send.isPending}
          className="card min-w-0 space-y-4 p-5"
          onSubmit={(e) => {
            e.preventDefault();
            if (
              send.isPending ||
              sendAdmission.current ||
              !permissionReady ||
              permission.data?.restricted
            )
              return;
            if (!selected.length || !body.trim()) {
              markAttempted();
              return;
            }
            sendAdmission.current = true;
            resetValidation();
            send.mutate({
              recipientIds: selected.map((c) => c.id),
              body,
              clientKey,
              disclosureVersion: 1,
              sessionCohortId,
            });
          }}
        >
          <h2 className="section-title">{t("send")}</h2>
          <p id="allowed-contacts" className="muted text-sm">
            {sessionCohortId ? planning("messageHelp") : m("allowedHelp")}
          </p>
          {!sessionCohortId && permission.data && (
            <p className="text-sm">
              {m("allowed", {
                groups:
                  permission.data.groups
                    .map((g) => m(`groups.${g}`))
                    .join(" · ") || m("none"),
              })}
            </p>
          )}
          {!permission.data && !permission.error && (
            <StatePanel kind="loading" title={m("loading")} />
          )}
          {permission.error && (
            <StatePanel
              kind={
                permission.error.data?.code === "FORBIDDEN" ? "denied" : "error"
              }
              title={formatError(permission.error)}
              action={
                <Button onClick={() => void permission.refetch()}>
                  {m("retry")}
                </Button>
              }
            />
          )}
          {permission.data?.restricted && (
            <StatePanel kind="denied" title={m("restricted")} />
          )}
          <fieldset
            hidden={!!replyTo}
            disabled={send.isPending || !permissionReady || !!replyTo}
            className="min-w-0 space-y-3"
            onKeyDown={(e) => {
              // Enter while exploring recipients must not implicitly send a drafted batch.
              if (e.key === "Enter" && e.target instanceof HTMLInputElement)
                e.preventDefault();
            }}
          >
            <legend className="label">{m("recipients")}</legend>
            <label className="block">
              <span className="label">{t("search")}</span>
              <input
                ref={searchInputRef}
                className="input w-full"
                value={search}
                maxLength={100}
                aria-invalid={attempted && !selected.length ? true : undefined}
                aria-describedby={
                  attempted && !selected.length
                    ? "allowed-contacts message-recipients-error"
                    : "allowed-contacts"
                }
                onChange={(e) => {
                  const search = e.target.value;
                  setView((current) => ({
                    ...current,
                    search,
                    contactPage: 0,
                  }));
                }}
              />
            </label>
            <p className="text-sm font-medium" role="status">
              {m("selectedCount", {
                count: selected.length,
                max: MAX_MESSAGE_RECIPIENTS,
              })}
            </p>
            {selected.length > 0 && (
              <ul
                aria-label={m("selectedRecipients")}
                className="flex flex-wrap gap-2"
              >
                {selected.map((c) => (
                  <li key={c.id}>
                    <button
                      ref={(node) => {
                        if (node) chipRefs.current.set(c.id, node);
                        else chipRefs.current.delete(c.id);
                      }}
                      type="button"
                      className="control-compact border-accent-200 bg-accent-50 focus-visible:ring-accent-500 rounded-full border text-sm text-slate-900 focus-visible:ring-2 focus-visible:ring-offset-1 focus-visible:outline-hidden"
                      aria-label={m("remove", {
                        name: `${c.name ?? c.username ?? c.id} (@${c.username ?? c.id})`,
                      })}
                      onClick={() => removeSelectedChip(c.id)}
                    >
                      {c.name ?? c.username}{" "}
                      <span translate="no" className="text-xs">
                        @{c.username ?? c.id}
                      </span>{" "}
                      ×
                    </button>
                  </li>
                ))}
              </ul>
            )}
            <div
              data-invalid={
                attempted && !selected.length ? "true" : undefined
              }
              aria-invalid={attempted && !selected.length ? true : undefined}
              aria-describedby={
                attempted && !selected.length
                  ? "message-recipients-error"
                  : undefined
              }
              className={`max-h-64 space-y-1 overflow-y-auto rounded-lg border p-2 transition-colors ${
                attempted && !selected.length
                  ? "border-red-300 bg-red-50/25"
                  : "border-slate-200"
              }`}
              role="group"
              aria-label={m("results")}
            >
              {contacts.isFetching && (
                <p role="status" className="muted p-2 text-sm">
                  {m("loading")}
                </p>
              )}
              {!contacts.isFetching && contacts.data?.people.length === 0 && (
                <p role="status" className="muted p-2 text-sm">
                  {m("noMatches")}
                </p>
              )}
              {contacts.data?.people.map((c) => {
                const checked = selected.some((s) => s.id === c.id);
                return (
                  <label
                    key={c.id}
                    className="flex min-h-11 cursor-pointer items-start gap-3 rounded-md p-2 hover:bg-slate-50"
                  >
                    <input
                      type="checkbox"
                      className="mt-1 size-4"
                      checked={checked}
                      disabled={
                        !checked && selected.length >= MAX_MESSAGE_RECIPIENTS
                      }
                      onChange={() =>
                        changeSelection(
                          checked
                            ? selected.filter((s) => s.id !== c.id)
                            : [...selected, c],
                        )
                      }
                    />
                    <span className="min-w-0 text-sm break-words">
                      <span className="font-medium">
                        {c.name ?? c.username}
                      </span>{" "}
                      <span className="muted block">
                        <span translate="no">
                          {c.username ? `@${c.username}` : c.id}
                        </span>{" "}
                        · {roleLabel(c.role)}
                      </span>
                    </span>
                  </label>
                );
              })}
            </div>
            <FieldError id="message-recipients-error">
              {attempted && !selected.length
                ? validationText("selectRecipient")
                : null}
            </FieldError>
            {contacts.error && (
              <div role="alert" className="space-y-2">
                <p>{formatError(contacts.error)}</p>
                <Button size="compact" onClick={() => void contacts.refetch()}>
                  {m("retry")}
                </Button>
              </div>
            )}
            <Pager
              label={m("recipients")}
              page={contactPage}
              setPage={setContactPage}
              more={!!contacts.data?.more}
            />
          </fieldset>
          <div ref={composerContext} className="space-y-3">
            {replyTarget && replyTo && (
              <InlineNotice>
                <p id="reply-context" className="font-semibold break-words">
                  {m("replyContext", {
                    name: `${replyTo.name ?? replyTo.username ?? replyTo.id}${replyTo.username ? ` (@${replyTo.username})` : ""}`,
                  })}
                </p>
                {replyExcerpt && (
                  <p
                    data-reply-message-id={replyTarget.messageId}
                    className="mt-1 line-clamp-2 text-xs text-slate-600"
                  >
                    <span className="sr-only">{m("replyExcerptLabel")} </span>
                    {replyExcerpt}
                  </p>
                )}
                <p className="mt-1">{m("replyDraftHelp")}</p>
              </InlineNotice>
            )}
            <div>
              <label className="block">
                <span className="label">{t("body")}</span>
                <textarea
                  ref={bodyField}
                  aria-invalid={attempted && !body.trim() ? true : undefined}
                  aria-describedby={
                    [
                      replyTo ? "reply-context" : null,
                      attempted && !body.trim() ? "message-body-error" : null,
                    ]
                      .filter(Boolean)
                      .join(" ") || undefined
                  }
                  className="input min-h-36 w-full"
                  required
                  maxLength={4000}
                  disabled={send.isPending}
                  value={body}
                  onChange={(e) => {
                    setBody(e.target.value);
                    setClientKey(crypto.randomUUID());
                    send.reset();
                  }}
                />
              </label>
              <FieldError id="message-body-error">
                {attempted && !body.trim()
                  ? validationText("enterMessage")
                  : null}
              </FieldError>
            </div>
          </div>
          <FormActions>
            <Button
              type="submit"
              variant="primary"
              disabled={
                send.isPending ||
                !permissionReady ||
                permission.data?.restricted
              }
            >
              {send.isPending ? m("sending") : t("send")}
            </Button>
            {replyTo && (
              <Button disabled={send.isPending} onClick={cancelReply}>
                {m("cancelReply")}
              </Button>
            )}
          </FormActions>
          {sendRefreshFailed && (
            <InlineNotice
              tone="warning"
              announcement="alert"
              action={
                <Button
                  size="compact"
                  disabled={refreshingSent}
                  onClick={() => void refreshAfterSend()}
                >
                  {m("retry")}
                </Button>
              }
            >
              {planning("savedRefreshFailed")}
            </InlineNotice>
          )}
        </form>
      </div>
    </div>
  );
  return (
    <>
      {statusToasts}
      {dialog ? (
        dialog.open ? (
          <ProfileDialog
            size="wide"
            title={dialog.title}
            pending={send.isPending}
            onClose={() => {
              if (!sendAdmission.current && !send.isPending) dialog.onClose();
            }}
          >
            {content}
          </ProfileDialog>
        ) : null
      ) : (
        content
      )}
    </>
  );
}

export function MessageGroupChoices({
  value,
  onChange,
  disabled,
}: {
  value: string[];
  onChange: (groups: MessageGroup[]) => void;
  disabled?: boolean;
}) {
  const t = useTranslations("messaging");
  const groups: MessageGroup[] = [
    "MANAGEMENT",
    "CURRENT_TUTORS",
    "PAST_TUTORS",
    "SAME_GROUP",
    "ALL_USERS",
  ];
  return (
    <fieldset className="space-y-2" disabled={disabled}>
      <legend className="label">{t("allowedGroups")}</legend>
      {groups.map((g) => (
        <label
          key={g}
          className="flex min-h-11 items-start gap-2 text-sm lg:min-h-10"
        >
          <input
            type="checkbox"
            className="mt-1"
            checked={value.includes(g)}
            onChange={() =>
              onChange(
                (value.includes(g)
                  ? value.filter((v) => v !== g)
                  : [...value, g]) as MessageGroup[],
              )
            }
          />
          <span>{t(`groups.${g}`)}</span>
        </label>
      ))}
    </fieldset>
  );
}
