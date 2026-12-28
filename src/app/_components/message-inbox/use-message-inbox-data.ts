import { useEffect, useRef, useState, type SetStateAction } from "react";
import type { QueryClient } from "@tanstack/react-query";
import { api } from "~/trpc/react";
import { trpcProcedureKey, trpcQueryKey } from "~/lib/trpc-query-key";
import { settleRefreshes } from "~/lib/settle-refreshes";
import {
  useSessionAccessDenied,
  useSessionPageScroll,
  useSessionViewState,
} from "../session-view-state";
import { useIdlePollInterval } from "../use-idle-poll";
import { useWorkspaceRealtime } from "../use-workspace-realtime";
import { removeMessagingQueries } from "./cache-helpers";
import { useInboxModeration } from "./moderation-ledger";
import {
  INITIAL_INBOX_VIEW,
  parseInboxView,
  type InboxView,
  type MessageInboxDialogProps,
} from "./types";

export function useMessageInboxData({
  queryClient,
  viewScope,
  sessionCohortId,
  dialog,
}: {
  queryClient: QueryClient | undefined;
  viewScope: string;
  sessionCohortId?: string;
  dialog?: MessageInboxDialogProps;
}) {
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
    if (!concealScope || !queryClient) return;
    removeMessagingQueries(queryClient);
  }, [concealScope, queryClient]);

  const isMessageHidden = useInboxModeration(queryClient, concealScope);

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

  return {
    view,
    setView,
    page,
    contactPage,
    search,
    unreadOnly,
    showBody,
    accessDenied,
    concealScope,
    recoveringScope,
    recoverScope,
    contacts,
    permission,
    inbox,
    isMessageHidden,
    sendRefreshFailed,
    refreshingSent,
    refreshAfterSend,
  };
}
