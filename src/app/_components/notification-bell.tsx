"use client";

import Link from "next/link";
import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { QueryClientContext } from "@tanstack/react-query";

import { useFormatter, useLocale, useTranslations } from "next-intl";
import { formatNotificationInApp } from "~/lib/notification-details";
import {
  isNotificationRecordDestination,
  navigateNotificationFragment,
} from "~/lib/notification-navigation";
import { trpcProcedureKey, trpcQueryKey } from "~/lib/trpc-query-key";

import { api } from "~/trpc/react";
import { DetailsAutoClose } from "~/app/_components/details-auto-close";
import { BellIcon } from "~/app/_components/icons";
import { useClampedPopover } from "~/app/_components/use-clamped-popover";
import { QueryFeedback } from "./ui/query-feedback";
import { InlineNotice, StatePanel } from "./ui/patterns";
import { StatusToast } from "./ui/top-toast";
import { Button } from "./ui/button";
import { ScrollCueContainer } from "./ui/scroll-cue-container";
import { useSessionAccessDenied } from "./session-view-state";
import { formatClientError } from "~/lib/client-error-message";
import { useWorkspaceRealtime } from "./use-workspace-realtime";

/**
 * Bell + dropdown of the signed-in user's in-app notifications, with an unread badge.
 * Available to all roles; a native <details> with DetailsAutoClose for outside-click close.
 */
export function NotificationBell({
  settingsHref,
}: {
  settingsHref?: string;
} = {}) {
  const programFormat = useFormatter();
  const t = useTranslations();
  const eventText = useTranslations("notificationEvents");
  const locale = useLocale();
  const [open, setOpen] = useState(false);
  const panelRef = useClampedPopover<HTMLDivElement>(open);
  const markAllRef = useRef<HTMLButtonElement>(null);
  const readItemRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const pendingFocusTargetRef = useRef<
    { kind: "item"; id: string } | { kind: "list" } | null
  >(null);
  const writeInFlightRef = useRef(false);
  const [pendingReadIds, setPendingReadIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const [pendingMarkAll, setPendingMarkAll] = useState(false);
  const resolvedSettingsHref =
    settingsHref ?? "/my-account#notification-preferences";
  const utils = api.useUtils();
  const queryClient = useContext(QueryClientContext);
  const [accessDenied, setAccessDenied] = useState(false);
  const list = api.notification.list.useQuery(undefined, {
    enabled: !accessDenied && open,
  });
  const unread = api.notification.unreadCount.useQuery(undefined, {
    enabled: !accessDenied,
  });
  const totalUnreadInput = { includeMuted: true };
  const totalUnread = api.notification.unreadCount.useQuery(totalUnreadInput, {
    enabled: !accessDenied && open,
  });
  const denied = useSessionAccessDenied(
    {
      ...unread,
      queryKey: trpcQueryKey(api.notification.unreadCount, [
        "notification",
        "unreadCount",
      ]),
      denialKey: "notification-bell-unread",
    },
    ...(open
      ? [
          {
            ...list,
            queryKey: trpcQueryKey(api.notification.list, [
              "notification",
              "list",
            ]),
            denialKey: "notification-bell-list",
          },
          {
            ...totalUnread,
            queryKey: trpcQueryKey(
              api.notification.unreadCount,
              ["notification", "unreadCount"],
              totalUnreadInput,
            ),
            denialKey: "notification-bell-total-unread",
          },
        ]
      : []),
  );
  // Reconcile authority before committing children so cache eviction does not
  // trigger immediate auto-refetching and denial stays latched until explicit Retry.
  if (accessDenied !== denied) {
    setAccessDenied(denied);
    if (denied) {
      setPendingMarkAll(false);
      setPendingReadIds(new Set());
    }
  }
  const evictNotificationCaches = useCallback(() => {
    if (!queryClient) return;
    queryClient.removeQueries({
      queryKey: trpcProcedureKey(api.notification.list, [
        "notification",
        "list",
      ]),
      exact: false,
    });
    queryClient.removeQueries({
      queryKey: trpcProcedureKey(api.notification.unreadCount, [
        "notification",
        "unreadCount",
      ]),
      exact: false,
    });
  }, [queryClient]);
  useEffect(() => {
    if (!denied) return;
    evictNotificationCaches();
    writeInFlightRef.current = false;
    pendingFocusTargetRef.current = null;
  }, [denied, evictNotificationCaches]);

  // Keep badge and dropdown counts synchronized whenever a stale bell opens.
  const wasOpenRef = useRef(false);
  const { isStale: unreadIsStale, refetch: refetchUnread } = unread;
  useEffect(() => {
    const wasOpen = wasOpenRef.current;
    wasOpenRef.current = open;
    if (!wasOpen && open && !accessDenied && unreadIsStale) {
      void refetchUnread();
    }
  }, [open, accessDenied, unreadIsStale, refetchUnread]);

  useWorkspaceRealtime({
    enabled: !accessDenied,
    topics: ["notifications", "resync"],
    onEvent: () => {
      void utils.notification.unreadCount.invalidate(undefined, undefined, {
        cancelRefetch: false,
      });
      void utils.notification.list.invalidate(undefined, undefined, {
        cancelRefetch: false,
      });
    },
  });
  const readFailed = !!list.error || !!unread.error || !!totalUnread.error;
  const retryRef = useRef(false);
  const [retrying, setRetrying] = useState(false);
  const retry = () => {
    if (retryRef.current) return;
    retryRef.current = true;
    setRetrying(true);
    const settleRefetch = <T,>(
      fn: (() => T) | undefined,
    ): Promise<Awaited<T> | undefined> => {
      try {
        return Promise.resolve(fn?.());
      } catch (error) {
        return Promise.reject(
          error instanceof Error ? error : new Error(String(error)),
        );
      }
    };
    // Retry reads only: marking a notice is never replayed to recover its display.
    void Promise.allSettled([
      settleRefetch(list.refetch),
      settleRefetch(unread.refetch),
      settleRefetch(totalUnread.refetch),
    ])
      .then((results) => {
        const isAccessDenialCode = (error: unknown) => {
          const code = (error as { data?: { code?: string } } | undefined)?.data
            ?.code;
          return code === "FORBIDDEN" || code === "UNAUTHORIZED";
        };
        const hasAccessDenial = results.some((settled) =>
          settled.status === "rejected"
            ? isAccessDenialCode(settled.reason)
            : isAccessDenialCode(settled.value?.error),
        );
        if (
          hasAccessDenial ||
          (denied &&
            results.some(
              (settled) =>
                settled.status === "rejected" ||
                settled.value?.data === undefined ||
                Boolean(settled.value?.error),
            ))
        ) {
          evictNotificationCaches();
        }
      })
      .finally(() => {
        retryRef.current = false;
        setRetrying(false);
      });
  };
  const invalidate = async () => {
    await Promise.all([
      utils.notification.list.invalidate(),
      // No input filter: refresh both badge-only and include-muted counts.
      utils.notification.unreadCount.invalidate(),
    ]);
  };
  const markAll = api.notification.markAllRead.useMutation({
    onSuccess: invalidate,
    onSettled: () => {
      writeInFlightRef.current = false;
      setPendingMarkAll(false);
    },
  });
  const markOne = api.notification.markRead.useMutation({
    onSuccess: invalidate,
    onSettled: (_data, _error, variables) => {
      writeInFlightRef.current = false;
      const targetId = variables?.id;
      if (targetId) {
        setPendingReadIds((previous) => {
          if (!previous.has(targetId)) return previous;
          const next = new Set(previous);
          next.delete(targetId);
          return next;
        });
      } else {
        setPendingReadIds(new Set());
      }
    },
  });
  const mutationError = markOne.error ?? markAll.error;
  const readErrorTitle = t(
    list.data
      ? "participantRecovery.refreshFailed"
      : "participantRecovery.loadFailed",
  );
  const deferReadAlertToMutationError = readFailed && Boolean(mutationError);

  const items = useMemo(
    () => (denied ? [] : (list.data ?? [])),
    [denied, list.data],
  );
  const count = denied || unread.error ? 0 : (unread.data ?? 0);
  const writeBlocked = denied || readFailed || !list.data;
  const showMarkAll =
    !denied &&
    !pendingMarkAll &&
    ((totalUnread.data ?? 0) > 0 ||
      count > 0 ||
      items.some((item) => !item.readAt && !pendingReadIds.has(item.id)));

  const triggerMarkAll = () => {
    if (
      writeBlocked ||
      writeInFlightRef.current ||
      markAll.isPending ||
      markOne.isPending
    ) {
      return;
    }
    writeInFlightRef.current = true;
    if (document.activeElement === markAllRef.current) {
      pendingFocusTargetRef.current = { kind: "list" };
    }
    setPendingMarkAll(true);
    markOne.reset?.();
    markAll.mutate();
  };
  const triggerMarkOne = (
    id: string,
    linklessButton?: HTMLButtonElement | null,
  ) => {
    if (
      writeBlocked ||
      writeInFlightRef.current ||
      markAll.isPending ||
      markOne.isPending
    ) {
      return;
    }
    writeInFlightRef.current = true;
    if (linklessButton && document.activeElement === linklessButton) {
      pendingFocusTargetRef.current = { kind: "item", id };
    }
    setPendingReadIds((previous) => {
      if (previous.has(id)) return previous;
      const next = new Set(previous);
      next.add(id);
      return next;
    });
    markAll.reset?.();
    markOne.mutate({ id });
  };

  useLayoutEffect(() => {
    const target = pendingFocusTargetRef.current;
    if (!target) return;
    if (target.kind === "list") {
      if (!showMarkAll) {
        pendingFocusTargetRef.current = null;
        panelRef.current
          ?.querySelector<HTMLElement>("[data-scroll-viewport]")
          ?.focus();
      }
      return;
    }
    const readNode = readItemRefs.current.get(target.id);
    if (readNode) {
      pendingFocusTargetRef.current = null;
      readNode.focus();
    }
  }, [items, panelRef, pendingMarkAll, pendingReadIds, showMarkAll]);
  const bellLabel =
    count > 0
      ? t("components.notifications.unreadLabel", {
          title: t("components.notifications.title"),
          count,
        })
      : t("components.notifications.title");

  return (
    <div className="relative inline-flex">
      <details
        className="group relative"
        onToggle={(event) => setOpen(event.currentTarget.open)}
      >
        <DetailsAutoClose />
        <summary
          aria-label={bellLabel}
          title={bellLabel}
          className="group/bell relative flex min-h-11 min-w-11 cursor-pointer list-none items-center justify-center rounded-full focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:ring-offset-2 focus-visible:outline-hidden lg:min-h-8 lg:min-w-8 [&::-webkit-details-marker]:hidden"
        >
          <span className="flex h-9 w-9 items-center justify-center rounded-full border border-slate-200/90 bg-slate-100/80 text-slate-700 transition group-hover/bell:border-slate-300 group-hover/bell:bg-slate-200/70 group-hover/bell:text-slate-950 lg:h-8 lg:w-8">
            <BellIcon className="h-4 w-4" />
          </span>
        </summary>

        <div
          ref={panelRef}
          className="popover-surface absolute end-0 z-30 mt-3 hidden w-[min(24rem,calc(100vw-2rem))] flex-col overflow-hidden group-open:flex lg:mt-5"
        >
          <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-slate-100 px-3 py-2">
            <span className="text-sm font-semibold text-slate-900">
              {t("components.notifications.title")}
            </span>
            {showMarkAll && (
              <button
                ref={markAllRef}
                type="button"
                className="link min-h-11 text-xs lg:min-h-8"
                disabled={
                  markAll.isPending || markOne.isPending || writeBlocked
                }
                onClick={triggerMarkAll}
              >
                {t("components.notifications.markAllRead")}
              </button>
            )}
          </div>
          <div className="shrink-0 border-b border-slate-100 px-3">
            <Link
              href={resolvedSettingsHref}
              prefetch={false}
              className="link inline-flex min-h-11 items-center text-xs lg:min-h-8"
            >
              {t("notificationPreferences.manage")}
            </Link>
          </div>
          <div className="shrink-0 space-y-2 px-3 py-2 empty:hidden">
            {denied ? (
              <StatePanel
                kind="denied"
                as="p"
                title={t("participantRecovery.accessDenied")}
                action={
                  <Button
                    onClick={retry}
                    disabled={
                      retrying ||
                      list.isFetching ||
                      unread.isFetching ||
                      totalUnread.isFetching
                    }
                  >
                    {t("uiPatterns.retry")}
                  </Button>
                }
              />
            ) : deferReadAlertToMutationError ? (
              <InlineNotice
                tone="warning"
                action={
                  <Button
                    size="compact"
                    disabled={
                      retrying ||
                      list.isFetching ||
                      unread.isFetching ||
                      totalUnread.isFetching
                    }
                    onClick={retry}
                  >
                    {t("uiPatterns.retry")}
                  </Button>
                }
              >
                <p className="font-medium">{readErrorTitle}</p>
              </InlineNotice>
            ) : (
              <QueryFeedback
                hasData={!!list.data}
                loading={open && !list.data && !list.error}
                error={readFailed}
                retrying={
                  retrying ||
                  list.isFetching ||
                  unread.isFetching ||
                  totalUnread.isFetching
                }
                loadingTitle={t("participantRecovery.loading")}
                errorTitle={readErrorTitle}
                retryLabel={t("uiPatterns.retry")}
                headingAs="p"
                onRetry={retry}
              />
            )}
            {!denied && mutationError && (
              <StatusToast
                tone="error"
                announcement="alert"
                onDismiss={() => {
                  markOne.reset?.();
                  markAll.reset?.();
                }}
              >
                {formatClientError(mutationError, t)}
              </StatusToast>
            )}
          </div>
          <ScrollCueContainer
            as="ul"
            fadeSize="sm"
            railEndClassName="end-0.5"
            className="min-h-0 flex-1"
            syncKey={`${open}:${items.length}`}
            viewportProps={{
              tabIndex: 0,
              "aria-label": t("components.notifications.title"),
            }}
            scrollClassName="focus-visible:ring-focus-ring max-h-[min(24rem,calc(100dvh-16rem))] scroll-pt-6 scroll-pb-7 focus-visible:ring-2 focus-visible:ring-inset focus-visible:outline-hidden forced-colors:focus-visible:-outline-offset-2"
          >
            {!denied && !readFailed && !!list.data && items.length === 0 && (
              <li className="px-3 py-4 text-center text-sm text-slate-600">
                {t("components.notifications.empty")}
              </li>
            )}
            {items.map((n) => {
              const isRead =
                Boolean(n.readAt) || pendingMarkAll || pendingReadIds.has(n.id);
              // Preserve recorded change details while localizing the event heading.
              const copy = formatNotificationInApp(
                n.event,
                n.context,
                locale,
                eventText,
                n,
              );
              const { title, body } = copy;
              const inner = (
                <>
                  <span
                    className={`flex items-center gap-2 text-sm text-slate-800 ${isRead ? "font-medium" : "font-semibold"}`}
                  >
                    {!isRead && (
                      <>
                        <span
                          aria-hidden="true"
                          className="h-2 w-2 shrink-0 rounded-full bg-accent-600 forced-colors:bg-[Highlight]"
                        />
                        <span className="sr-only">
                          {t("components.notifications.unread")}:{" "}
                        </span>
                      </>
                    )}
                    <span className="min-w-0 break-words">{title}</span>
                  </span>
                  {body && (
                    <span className="mt-1 block text-xs leading-relaxed break-words text-slate-600">
                      {body}
                    </span>
                  )}
                  {copy?.time && (
                    <span className="mt-1 block text-xs break-words text-slate-600">
                      {copy.time}
                    </span>
                  )}
                  <span className="mt-1 block text-xs text-slate-600">
                    {programFormat.dateTime(new Date(n.createdAt), {
                      dateStyle: "medium",
                      timeStyle: "short",
                    })}
                  </span>
                </>
              );
              const cls = `block min-h-11 px-3 py-3 text-start focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-focus-ring ${
                isRead ? "bg-white" : "bg-accent-50/40"
              }`;
              return (
                <li
                  key={n.id}
                  className="border-b border-slate-50 last:border-0"
                >
                  {n.link ? (
                    <Link
                      href={n.link}
                      prefetch={false}
                      scroll={
                        isNotificationRecordDestination(n.link)
                          ? false
                          : undefined
                      }
                      onNavigate={(event) =>
                        navigateNotificationFragment(n.link!, event)
                      }
                      className={`${cls} hover:bg-slate-50`}
                      onClick={() => {
                        if (!writeBlocked && !isRead) triggerMarkOne(n.id);
                      }}
                    >
                      {inner}
                    </Link>
                  ) : !isRead ? (
                    <button
                      type="button"
                      className={`w-full ${cls} hover:bg-slate-50`}
                      disabled={
                        writeBlocked || markOne.isPending || markAll.isPending
                      }
                      onClick={(event) =>
                        triggerMarkOne(n.id, event.currentTarget)
                      }
                    >
                      {inner}
                    </button>
                  ) : (
                    <div
                      ref={(node) => {
                        if (node) readItemRefs.current.set(n.id, node);
                        else readItemRefs.current.delete(n.id);
                      }}
                      tabIndex={-1}
                      className={`${cls} focus:outline-hidden`}
                    >
                      {inner}
                    </div>
                  )}
                </li>
              );
            })}
          </ScrollCueContainer>
        </div>
      </details>
      {count > 0 && (
        <span
          aria-hidden="true"
          className="pointer-events-none absolute end-0 top-0 flex h-4 min-w-4 items-center justify-center rounded-full border border-transparent bg-red-700 px-1 text-[10px] font-semibold text-white ring-2 ring-white lg:-end-1 lg:-top-1 forced-colors:border-[CanvasText] forced-colors:bg-[Highlight] forced-colors:text-[HighlightText]"
        >
          {count > 9 ? "9+" : count}
        </span>
      )}
    </div>
  );
}
