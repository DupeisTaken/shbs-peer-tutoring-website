"use client";

import { useEffect, useRef } from "react";
import { usePathname } from "next/navigation";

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

  useEffect(() => {
    let disposed = false;
    const verify = () => {
      if (
        disposed ||
        document.visibilityState === "hidden" ||
        inFlightRef.current
      )
        return;
      const controller = new AbortController();
      controllerRef.current = controller;
      const timeout = setTimeout(() => {
        controller.abort();
      }, IDENTITY_CHECK_TIMEOUT_MS);
      const pending = (async () => {
        try {
          const response = await fetch("/api/session-identity", {
            cache: "no-store",
            signal: controller.signal,
            ...(etagRef.current
              ? { headers: { "If-None-Match": etagRef.current } }
              : {}),
          });
          if (response.status === 304) return;
          if (!response.ok) return;
          const body: unknown = await response.json();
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
          if (controllerRef.current === controller) {
            inFlightRef.current = null;
          }
        }
      })();
      inFlightRef.current = pending;
    };

    const onWake = () => {
      if (document.visibilityState !== "hidden") verify();
    };
    window.addEventListener("focus", onWake);
    document.addEventListener("visibilitychange", onWake);
    return () => {
      disposed = true;
      controllerRef.current?.abort();
      inFlightRef.current = null;
      window.removeEventListener("focus", onWake);
      document.removeEventListener("visibilitychange", onWake);
    };
  }, []);

  useEffect(() => {
    if (previousPath.current === pathname) return;
    previousPath.current = pathname;
    if (document.visibilityState === "hidden" || inFlightRef.current) return;
    void fetch("/api/session-identity", {
      cache: "no-store",
      ...(etagRef.current
        ? { headers: { "If-None-Match": etagRef.current } }
        : {}),
    })
      .then(async (response) => {
        if (response.status === 304 || !response.ok) return;
        const body: unknown = await response.json();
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
      })
      .catch(() => undefined);
  }, [pathname]);

  return null;
}
