"use client";

import { QueryClientProvider } from "@tanstack/react-query";
import { httpBatchStreamLink, httpLink, splitLink, TRPCClientError } from "@trpc/client";
import { createTRPCReact } from "@trpc/react-query";
import { type inferRouterInputs, type inferRouterOutputs } from "@trpc/server";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import * as nextNavigation from "next/navigation";
import * as nextIntl from "next-intl";
import SuperJSON from "superjson";
import { TRPC_BATCH_OPTIONS } from "~/lib/trpc-batch";
import { studentAbortReceiptPath } from "~/lib/student-abort-receipt-transport";

// Pure `import type` (not inline) so Turbopack never traces the server router graph (→ nodemailer)
// into the client bundle.
import type { AppRouter } from "~/server/api/root";
import dynamic from "next/dynamic";
import { createQueryClient } from "./query-client";
import { createClientLoggerLink } from "./client-logger";
import { IdentityCurtainContext } from "~/app/_components/identity-curtain";
import { SessionViewProvider } from "~/app/_components/session-view-state";
import { NotificationViewport } from "~/app/_components/ui/top-toast";
import { suppressUnsavedChangesPrompts } from "~/app/_components/use-unsaved-changes-guard";

const LazyApprovalNotice = dynamic(
  () =>
    import("~/app/_components/approval-notice").then((m) => m.ApprovalNotice),
  { ssr: false },
);

const TRPCProviderIdentityContext = createContext<string | null>(null);
export const useTRPCProviderIdentity = () =>
  useContext(TRPCProviderIdentityContext);

export const api = createTRPCReact<AppRouter>();

// Consumers may reset a dismissed notice after a verified return to the tab,
// without installing another focus listener or starting another request.
const IdentityFocusContext = createContext(0);
export const useIdentityFocus = () => useContext(IdentityFocusContext);

// Bound revocation discovery for an otherwise idle visible tab without making
// unchanged checks flash the privacy curtain or refetch every mounted query.
// Focus, visibility return, route navigation and 401 responses still verify immediately.
export const IDENTITY_CHECK_INTERVAL_MS = 120_000;
const IDENTITY_CHECK_MAX_DEFER_MS = 330_000;
const IDENTITY_CHECK_TIMEOUT_MS = 10_000;
const SESSION_IDENTITY_CHANNEL = "shbs-session-identity-v1";

type SessionIdentityBroadcast =
  | { type: "verified"; identity: string; deferMs: number; etag?: string | null }
  | { type: "invalidated"; identity: string };

type SavedFocusState = {
  element: HTMLElement;
  selectionStart: number | null;
  selectionEnd: number | null;
  selectionDirection: "forward" | "backward" | "none" | null;
};

const useIsomorphicLayoutEffect =
  typeof window !== "undefined" ? useLayoutEffect : useEffect;

function captureActiveFocus(): SavedFocusState | null {
  if (typeof document === "undefined") return null;
  const active = document.activeElement;
  if (
    !(active instanceof HTMLElement) ||
    active === document.body ||
    active === document.documentElement
  ) {
    return null;
  }
  let selectionStart: number | null = null;
  let selectionEnd: number | null = null;
  let selectionDirection: "forward" | "backward" | "none" | null = null;
  if (
    active instanceof HTMLInputElement ||
    active instanceof HTMLTextAreaElement
  ) {
    try {
      selectionStart = active.selectionStart;
      selectionEnd = active.selectionEnd;
      selectionDirection = active.selectionDirection;
    } catch {
      // Non-text input types (checkbox, radio, date, etc.) reject selection reads.
    }
  }
  return { element: active, selectionStart, selectionEnd, selectionDirection };
}

/**
 * Inference helper for inputs.
 *
 * @example type HelloInput = RouterInputs['example']['hello']
 */
export type RouterInputs = inferRouterInputs<AppRouter>;

/**
 * Inference helper for outputs.
 *
 * @example type HelloOutput = RouterOutputs['example']['hello']
 */
export type RouterOutputs = inferRouterOutputs<AppRouter>;

/** Cookie-changing server actions refresh this server-supplied identity. A keyed boundary
 * replaces queries, mutations and notices before another account/role can render them. */
export function TRPCReactProvider(props: {
  children: React.ReactNode;
  identity: string;
}) {
  const existingIdentity = useContext(TRPCProviderIdentityContext);
  if (existingIdentity === props.identity) {
    return <>{props.children}</>;
  }
  return (
    <TRPCProviderIdentityContext.Provider value={props.identity}>
      <IdentityQueryProvider key={props.identity} identity={props.identity}>
        {props.children}
      </IdentityQueryProvider>
    </TRPCProviderIdentityContext.Provider>
  );
}

function useSafeLoadingLabel(): string {
  try {
    if (typeof nextIntl.useTranslations === "function") {
      return nextIntl.useTranslations("common")("loading");
    }
  } catch {
    // Isolated layout tests without NextIntlClientProvider fall back cleanly.
  }
  return "Loading…";
}

function useSafePathname(): string {
  try {
    if (typeof nextNavigation.usePathname === "function") {
      return nextNavigation.usePathname() ?? "";
    }
  } catch {
    // Isolated layout tests without Next navigation context fall back cleanly.
  }
  return "";
}

function IdentityQueryProvider(props: {
  children: React.ReactNode;
  identity: string;
}) {
  const [queryClient] = useState(createQueryClient);
  useEffect(() => () => queryClient.clear(), [queryClient]);
  const [checkingIdentity, setCheckingIdentity] = useState(false);
  const loadingLabel = useSafeLoadingLabel();
  const pathname = useSafePathname();
  const previousPath = useRef(pathname);
  const [verifiedPath, setVerifiedPath] = useState<string | null>(pathname);
  if (verifiedPath !== null && verifiedPath !== pathname) {
    setVerifiedPath(null);
  }
  const inFlight = useRef<Promise<void> | null>(null);
  const controller = useRef<AbortController | null>(null);
  const focusRequested = useRef(false);
  const refreshRequested = useRef(false);
  const [focusVersion, setFocusVersion] = useState(0);
  const identityEtag = useRef<string | null>(null);
  const invalidated = useRef(false);
  const identityChannelRef = useRef<BroadcastChannel | null>(null);
  const checkingIdentityRef = useRef(false);
  const wasCheckingIdentityRef = useRef(false);
  const savedFocusRef = useRef<SavedFocusState | null>(null);
  const releaseUnsavedSuppressionRef = useRef<(() => void) | null>(null);

  useEffect(
    () => () => {
      releaseUnsavedSuppressionRef.current?.();
      releaseUnsavedSuppressionRef.current = null;
    },
    [],
  );

  const postIdentityBroadcast = useCallback((msg: SessionIdentityBroadcast) => {
    const ch = identityChannelRef.current;
    if (!ch) return;
    try {
      ch.postMessage(msg);
    } catch {
      // Ignore closed/unsupported BroadcastChannel errors.
    }
  }, []);

  const discardIdentity = useCallback(
    (broadcast = true) => {
      if (invalidated.current) return;
      invalidated.current = true;
      // Suppress beforeunload prompts synchronously before reload so an
      // authoritative identity discard is never blocked by a stale dirty guard.
      releaseUnsavedSuppressionRef.current ??= suppressUnsavedChangesPrompts();
      if (broadcast && props.identity !== "anonymous") {
        postIdentityBroadcast({ type: "invalidated", identity: props.identity });
      }
      savedFocusRef.current = null;
      checkingIdentityRef.current = true;
      setVerifiedPath(null);
      setCheckingIdentity(true);
      controller.current?.abort();
      void queryClient.cancelQueries();
      queryClient.clear();
      // Also discard cached server layouts after an access
      // generation changes. An old in-flight success must never lift this curtain.
      window.location.reload();
    },
    [queryClient, props.identity, postIdentityBroadcast],
  );

  useEffect(() => {
    identityEtag.current = null;
  }, [props.identity]);

  const verify = useCallback(
    (fromFocus = false, quiet = false, refresh = !quiet) => {
      if (document.visibilityState === "hidden" || invalidated.current) return;
      focusRequested.current ||= fromFocus;
      refreshRequested.current ||= refresh;
      if (!quiet) {
        if (!checkingIdentityRef.current) {
          savedFocusRef.current = captureActiveFocus();
        }
        checkingIdentityRef.current = true;
        setCheckingIdentity(true);
      }
      if (inFlight.current) return inFlight.current;
      const request = new AbortController();
      controller.current = request;
      // Layouts persist across navigation. Check the live session when returning to
      // a shared-device tab, and before reusing its cache on another route. Keep the
      // DOM mounted (forms retain edits), but hide it during the identity check.
      const pending = (async () => {
        const timeout = setTimeout(() => {
          if (!request.signal.aborted) discardIdentity();
        }, IDENTITY_CHECK_TIMEOUT_MS);
        try {
          const response = await fetch("/api/session-identity", {
            cache: "no-store",
            signal: request.signal,
            ...(identityEtag.current
              ? { headers: { "If-None-Match": identityEtag.current } }
              : {}),
          });
          if (response.status === 304) {
            if (request.signal.aborted || invalidated.current) return;
          } else {
            if (!response.ok) throw new Error("Session check failed");
            const session: unknown = await response.json();
            if (request.signal.aborted || invalidated.current) return;
            if (
              !session ||
              typeof session !== "object" ||
              !("identity" in session) ||
              typeof session.identity !== "string"
            )
              throw new Error("Invalid identity response");
            if (session.identity !== props.identity) {
              discardIdentity();
              return;
            }
            const etag = response.headers?.get?.("etag");
            if (etag) identityEtag.current = etag;
          }
          if (props.identity !== "anonymous") {
            postIdentityBroadcast({
              type: "verified",
              identity: props.identity,
              deferMs: IDENTITY_CHECK_INTERVAL_MS,
              etag: identityEtag.current,
            });
          }
          // Verification authorizes the existing mounted UI immediately. Background
          // data refreshes (and their retries) must never extend the privacy curtain.
          checkingIdentityRef.current = false;
          setCheckingIdentity(false);
          // The existing route effect tracks the latest path across shared requests.
          setVerifiedPath(previousPath.current);
          if (focusRequested.current) setFocusVersion((value) => value + 1);
          // Fresh data needs no repeat fetch. Reuse any request already in progress
          // instead of cancelling/restarting it on a rapid route or focus event.
          if (refreshRequested.current || focusRequested.current)
            void queryClient.invalidateQueries(
              { refetchType: "active", predicate: (query) => query.isStale() },
              { cancelRefetch: false },
            );
        } catch {
          if (!request.signal.aborted) {
            // A failed identity check cannot authorize displaying an old account's
            // cache. Reload so the normal server auth/error handling takes over.
            discardIdentity();
          }
        } finally {
          clearTimeout(timeout);
          if (controller.current === request) {
            inFlight.current = null;
            focusRequested.current = false;
            refreshRequested.current = false;
          }
        }
      })();
      inFlight.current = pending;
      return pending;
    },
    [props.identity, queryClient, discardIdentity, postIdentityBroadcast],
  );

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let disposed = false;
    let channel: BroadcastChannel | null = null;
    const clampDeferMs = (ms: number) =>
      Math.min(
        Math.max(ms, IDENTITY_CHECK_INTERVAL_MS),
        IDENTITY_CHECK_MAX_DEFER_MS,
      );
    const schedule = (delayMs = IDENTITY_CHECK_INTERVAL_MS) => {
      clearTimeout(timer);
      if (
        disposed ||
        document.visibilityState === "hidden" ||
        props.identity === "anonymous" ||
        invalidated.current
      )
        return;
      timer = setTimeout(() => {
        const pending = verify(false, true);
        if (pending) void pending.finally(() => schedule());
        else schedule();
      }, clampDeferMs(delayMs));
    };
    const onFocus = () => {
      clearTimeout(timer);
      if (document.visibilityState === "hidden") return;
      // Anonymous pages hold no private account cache, so focus checks run
      // quietly while still reloading if another tab signs in.
      const pending = verify(true, props.identity === "anonymous");
      if (pending) void pending.finally(() => schedule());
      else schedule();
    };
    const onLiveVerified = (event: Event) => {
      // A live server poll (e.g. /api/schedule-fingerprint or SSE heartbeat/verify)
      // just confirmed the caller's live session against Postgres; defer the next
      // redundant /api/session-identity timer across the active poll window.
      const detail =
        event instanceof CustomEvent
          ? (event.detail as { deferMs?: unknown } | null)
          : null;
      const deferMs =
        typeof detail?.deferMs === "number" && Number.isFinite(detail.deferMs)
          ? clampDeferMs(detail.deferMs)
          : IDENTITY_CHECK_INTERVAL_MS;
      schedule(deferMs);
      if (props.identity !== "anonymous") {
        postIdentityBroadcast({
          type: "verified",
          identity: props.identity,
          deferMs,
          etag: identityEtag.current,
        });
      }
    };
    const onLiveInvalidated = () => {
      if (props.identity === "anonymous" || invalidated.current) return;
      clearTimeout(timer);
      identityEtag.current = null;
      if (document.visibilityState === "hidden") return;
      // Re-verify live identity against the server before discarding active forms,
      // aborting any pre-revocation in-flight check so it cannot lift the curtain.
      controller.current?.abort();
      inFlight.current = null;
      const pending = verify(false, false, false);
      if (pending) void pending.finally(() => schedule());
      else schedule();
    };
    if (typeof BroadcastChannel === "function") {
      try {
        channel = new BroadcastChannel(SESSION_IDENTITY_CHANNEL);
        identityChannelRef.current = channel;
        channel.onmessage = (event: MessageEvent<unknown>) => {
          const msg = event.data as Partial<SessionIdentityBroadcast> | null;
          if (msg?.identity !== props.identity) return;
          if (msg.type === "invalidated") {
            if (props.identity !== "anonymous") discardIdentity(false);
            return;
          }
          if (msg.type === "verified") {
            if (typeof msg.etag === "string" && msg.etag.length > 0) {
              identityEtag.current = msg.etag;
            }
            const deferMs =
              typeof msg.deferMs === "number" && Number.isFinite(msg.deferMs)
                ? msg.deferMs
                : IDENTITY_CHECK_INTERVAL_MS;
            schedule(deferMs);
          }
        };
      } catch {
        channel = null;
        identityChannelRef.current = null;
      }
    }
    schedule();
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onFocus);
    window.addEventListener("session-identity-verified", onLiveVerified);
    window.addEventListener("session-identity-invalidated", onLiveInvalidated);
    return () => {
      disposed = true;
      clearTimeout(timer);
      controller.current?.abort();
      inFlight.current = null;
      if (channel) {
        if (identityChannelRef.current === channel) {
          identityChannelRef.current = null;
        }
        try {
          channel.close();
        } catch {
          // Ignore close errors.
        }
      }
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onFocus);
      window.removeEventListener("session-identity-verified", onLiveVerified);
      window.removeEventListener(
        "session-identity-invalidated",
        onLiveInvalidated,
      );
    };
  }, [verify, props.identity, discardIdentity, postIdentityBroadcast]);

  useEffect(() => {
    // Record-specific FORBIDDEN remains the owning feature's denial state.
    // UNAUTHORIZED from a signed-in surface invalidates every private cache,
    // including otherwise successful rows still mounted beside the failed call.
    const rejected = (error: unknown) => {
      if (props.identity !== "anonymous" && error instanceof TRPCClientError &&
          (error as TRPCClientError<AppRouter>).data?.code === "UNAUTHORIZED")
        discardIdentity();
    };
    const unsubscribeQueries = queryClient.getQueryCache().subscribe((event) => {
      if (event.type === "updated" && event.action.type === "error")
        rejected(event.query.state.error);
    });
    const unsubscribeMutations = queryClient.getMutationCache().subscribe((event) => {
      if (event.type === "updated" && event.action.type === "error")
        rejected(event.mutation.state.error);
    });
    return () => {
      unsubscribeQueries();
      unsubscribeMutations();
    };
  }, [queryClient, props.identity, discardIdentity]);

  // Restore focus and caret selection after a same-identity curtain check lifts
  // so window focus checks never kick users out of an active form field.
  useIsomorphicLayoutEffect(() => {
    const wasChecking = wasCheckingIdentityRef.current;
    wasCheckingIdentityRef.current = checkingIdentity;
    if (!wasChecking || checkingIdentity || invalidated.current) return;
    const saved = savedFocusRef.current;
    savedFocusRef.current = null;
    if (!saved) return;
    const { element, selectionStart, selectionEnd, selectionDirection } = saved;
    if (!element.isConnected) return;
    if (
      "disabled" in element &&
      Boolean((element as HTMLInputElement).disabled)
    ) {
      return;
    }
    const active = document.activeElement;
    if (
      active &&
      active !== document.body &&
      active !== document.documentElement &&
      active !== element
    ) {
      return;
    }
    element.focus({ preventScroll: true });
    if (
      (element instanceof HTMLInputElement ||
        element instanceof HTMLTextAreaElement) &&
      selectionStart !== null &&
      selectionEnd !== null
    ) {
      try {
        element.setSelectionRange(
          selectionStart,
          selectionEnd,
          selectionDirection ?? undefined,
        );
      } catch {
        // Ignore input types that reject setSelectionRange.
      }
    }
  }, [checkingIdentity]);

  // Route changes share an in-flight verification. They do not abort the request
  // responsible for restoring visibility, which could strand rapid navigation.
  useEffect(() => {
    if (previousPath.current !== pathname) {
      previousPath.current = pathname;
      void verify(false, props.identity === "anonymous", true);
    }
  }, [pathname, verify, props.identity]);

  const [trpcClient] = useState(() =>
    api.createClient({
      links: [
        createClientLoggerLink(),
        splitLink({
          condition: (operation) => operation.path === studentAbortReceiptPath,
          true: httpLink({
            transformer: SuperJSON,
            url: getBaseUrl() + "/api/trpc",
            methodOverride: "POST",
            headers: () => ({ "x-trpc-source": "nextjs-react" }),
          }),
          false: httpBatchStreamLink({
            ...TRPC_BATCH_OPTIONS,
            transformer: SuperJSON,
            url: getBaseUrl() + "/api/trpc",
            headers: () => {
              const headers = new Headers();
              headers.set("x-trpc-source", "nextjs-react");
              return headers;
            },
          }),
        }),
      ],
    }),
  );

  return (
    <QueryClientProvider client={queryClient}>
      <api.Provider client={trpcClient} queryClient={queryClient}>
        {checkingIdentity && (
          <div className="fixed inset-0 z-[60] bg-slate-50">
            <p role="status" className="p-6 text-center">
              {loadingLabel}
            </p>
          </div>
        )}
        {/* Keep display: contents during verification instead of display: none
            so document and inner pane scroll positions never collapse to zero.
            Same-route focus checks also keep SessionViewProvider verified while
            this subtree is inert, avoiding spurious scroll or hash resets. */}
        <div
          data-identity-checking={checkingIdentity ? "" : undefined}
          inert={checkingIdentity}
          aria-hidden={checkingIdentity || undefined}
          style={{
            display: "contents",
            visibility: checkingIdentity ? "hidden" : undefined,
          }}
        >
          <IdentityCurtainContext.Provider value={checkingIdentity}>
            <IdentityFocusContext.Provider value={focusVersion}>
              <SessionViewProvider
                identity={props.identity}
                pathname={pathname}
                verified={verifiedPath === pathname}
              >
                {props.children}
              </SessionViewProvider>
            </IdentityFocusContext.Provider>
            <NotificationViewport>
              {props.identity !== "anonymous" && <LazyApprovalNotice />}
            </NotificationViewport>
          </IdentityCurtainContext.Provider>
        </div>
      </api.Provider>
    </QueryClientProvider>
  );
}

function getBaseUrl() {
  if (typeof window !== "undefined") return window.location.origin;
  if (process.env.VERCEL_URL) return `https://${process.env.VERCEL_URL}`;
  return `http://localhost:${process.env.PORT ?? 3000}`;
}
