"use client";

import { useEffect, useRef } from "react";
import { usePathname } from "next/navigation";
import { clearLocalSignOutInProgress } from "~/lib/client-server-action";

const IDENTITY_CHECK_TIMEOUT_MS = 10_000;

/**
 * Ultra-lightweight session-identity watcher for anonymous public routes that do not
 * mount `TRPCReactProvider` (`/`, `/about`, `/privacy`, `/p/[slug]`, `/help`, `/signin`).
 *
 * Keeps the exact same security guarantee as `TRPCReactProvider` for anonymous pages:
 * checks `/api/session-identity` quietly on focus, visibility return, or client route
 * transition and reloads if another tab signs into an account — without shipping
 * `@trpc`, `@tanstack/react-query`, `superjson`, or `SessionViewProvider` to public visitors.
 */
export function AnonymousIdentityGuard() {
  const pathname = usePathname();
  const previousPath = useRef(pathname);
  const etagRef = useRef<string | null>(null);
  const inFlightRef = useRef<Promise<void> | null>(null);
  const controllerRef = useRef<AbortController | null>(null);
  const timeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const disposedRef = useRef(false);
  const verifyRef = useRef<(abortPrevious?: boolean) => void>(() => undefined);

  useEffect(() => {
    disposedRef.current = false;
    clearLocalSignOutInProgress("settled");

    const verify = (abortPrevious = false) => {
      if (disposedRef.current || document.visibilityState === "hidden") {
        return;
      }
      if (inFlightRef.current) {
        if (!abortPrevious) return;
        if (timeoutRef.current !== null) {
          clearTimeout(timeoutRef.current);
          timeoutRef.current = null;
        }
        controllerRef.current?.abort();
        controllerRef.current = null;
        inFlightRef.current = null;
      }
      const controller = new AbortController();
      controllerRef.current = controller;
      const timeout = setTimeout(() => {
        controller.abort();
      }, IDENTITY_CHECK_TIMEOUT_MS);
      timeoutRef.current = timeout;
      const pending = (async () => {
        try {
          const response = await fetch("/api/session-identity", {
            cache: "no-store",
            signal: controller.signal,
            ...(etagRef.current
              ? { headers: { "If-None-Match": etagRef.current } }
              : {}),
          });
          if (disposedRef.current || controller.signal.aborted) return;
          if (response.status === 304) return;
          if (!response.ok) return;
          const body: unknown = await response.json();
          if (disposedRef.current || controller.signal.aborted) return;
          if (
            body &&
            typeof body === "object" &&
            "identity" in body &&
            typeof body.identity === "string" &&
            body.identity !== "anonymous"
          ) {
            window.location.reload();
            return;
          }
          const etag = response.headers?.get?.("etag");
          if (etag) etagRef.current = etag;
        } catch {
          // Anonymous public pages hold no private cache; ignore transient errors.
        } finally {
          clearTimeout(timeout);
          if (timeoutRef.current === timeout) {
            timeoutRef.current = null;
          }
          if (controllerRef.current === controller) {
            controllerRef.current = null;
            inFlightRef.current = null;
          }
        }
      })();
      if (controllerRef.current === controller) {
        inFlightRef.current = pending;
      }
    };

    verifyRef.current = verify;

    const onWake = () => {
      if (document.visibilityState !== "hidden") verify();
    };
    window.addEventListener("focus", onWake);
    document.addEventListener("visibilitychange", onWake);
    return () => {
      disposedRef.current = true;
      if (timeoutRef.current !== null) {
        clearTimeout(timeoutRef.current);
        timeoutRef.current = null;
      }
      controllerRef.current?.abort();
      controllerRef.current = null;
      inFlightRef.current = null;
      verifyRef.current = () => undefined;
      window.removeEventListener("focus", onWake);
      document.removeEventListener("visibilitychange", onWake);
    };
  }, []);

  useEffect(() => {
    if (previousPath.current === pathname) return;
    previousPath.current = pathname;
    verifyRef.current(true);
  }, [pathname]);

  return null;
}
