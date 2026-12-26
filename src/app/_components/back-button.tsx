"use client";

import { useEffect } from "react";
import { usePathname, useRouter } from "next/navigation";
import { useTranslations } from "next-intl";

import { ChevronLeftIcon } from "./icons";

type NavigationTrailState = {
  initialized: boolean;
  entries: string[];
  index: number;
  hadSafeReferrer: boolean;
  pendingPop: boolean;
};

const trailState: NavigationTrailState = {
  initialized: false,
  entries: [],
  index: 0,
  hadSafeReferrer: false,
  pendingPop: false,
};

function currentLocationKey(pathname: string): string {
  if (typeof window === "undefined") return pathname;
  return `${pathname}${window.location.search}`;
}

/**
 * Returns true when `document.referrer` points to a different URL on the same origin
 * and browser history contains a prior entry, so a hard navigation inside the site
 * can safely step back without exiting to an external domain or looping on itself.
 */
function hasSameOriginReferrer(): boolean {
  if (typeof document === "undefined" || typeof window === "undefined") {
    return false;
  }
  if (window.history.length <= 1 || !document.referrer) return false;
  try {
    const referrer = new URL(document.referrer);
    if (referrer.origin !== window.location.origin) return false;
    return (
      `${referrer.pathname}${referrer.search}` !==
      `${window.location.pathname}${window.location.search}`
    );
  } catch {
    return false;
  }
}

/**
 * Reports whether clicking a header back control can safely call `router.back()`
 * to return to a prior page within this site rather than leaving the site or stalling.
 */
export function hasInAppBackHistory(): boolean {
  if (typeof window === "undefined") return false;
  if (window.history.length <= 1) return false;
  if (trailState.initialized) {
    return (
      trailState.index > 0 ||
      (trailState.index === 0 && trailState.hadSafeReferrer)
    );
  }
  return hasSameOriginReferrer();
}

/** Test-only reset for isolated jsdom suites. */
export function __resetNavigationHistoryForTests() {
  trailState.initialized = false;
  trailState.entries = [];
  trailState.index = 0;
  trailState.hadSafeReferrer = false;
  trailState.pendingPop = false;
}

function useOptionalPathname(): string | null {
  try {
    return usePathname();
  } catch {
    return null;
  }
}

function useOptionalRouter(): ReturnType<typeof useRouter> | null {
  try {
    return useRouter();
  } catch {
    return null;
  }
}

function useOptionalBackLabel(override?: string): string {
  let translated: string | undefined;
  try {
    // Runs unconditionally; isolated unit tests without NextIntlClientProvider fall back cleanly.
    const t = useTranslations("common");
    translated = t("goBack");
  } catch {
    translated = undefined;
  }
  return override ?? translated ?? "Go back";
}

/**
 * Lightweight, zero-DOM session trail tracker mounted once in the root layout so
 * public subpage `<` buttons know when soft in-app navigation can safely use
 * `router.back()` vs. falling back to the page's parent/home route.
 */
export function NavigationHistoryTracker() {
  const pathname = useOptionalPathname();

  useEffect(() => {
    const onPopState = () => {
      trailState.pendingPop = true;
    };
    window.addEventListener("popstate", onPopState);
    return () => window.removeEventListener("popstate", onPopState);
  }, []);

  useEffect(() => {
    if (!pathname) return;
    const key = currentLocationKey(pathname);

    if (!trailState.initialized) {
      trailState.initialized = true;
      trailState.entries = [key];
      trailState.index = 0;
      trailState.hadSafeReferrer = hasSameOriginReferrer();
      trailState.pendingPop = false;
      return;
    }

    const current = trailState.entries[trailState.index];
    if (key === current) {
      trailState.pendingPop = false;
      return;
    }

    if (trailState.pendingPop) {
      trailState.pendingPop = false;
      if (
        trailState.index > 0 &&
        trailState.entries[trailState.index - 1] === key
      ) {
        trailState.index -= 1;
        return;
      }
      if (
        trailState.index + 1 < trailState.entries.length &&
        trailState.entries[trailState.index + 1] === key
      ) {
        trailState.index += 1;
        return;
      }
      const existingIndex = trailState.entries.lastIndexOf(key);
      if (existingIndex !== -1) {
        trailState.index = existingIndex;
        return;
      }
      trailState.entries = [key];
      trailState.index = 0;
      return;
    }

    trailState.entries = [...trailState.entries.slice(0, trailState.index + 1), key];
    trailState.index = trailState.entries.length - 1;
  }, [pathname]);

  return null;
}

/**
 * Navigates back to the previous in-app page when safe same-origin history exists,
 * otherwise routes to `fallbackHref`. Shared by the mobile circular `<` control and
 * the desktop unified `< [Logo] Title` header button.
 */
export function useBackNavigation(fallbackHref = "/") {
  const router = useOptionalRouter();
  return () => {
    if (hasInAppBackHistory()) {
      if (router) {
        router.back();
      } else if (typeof window !== "undefined") {
        window.history.back();
      }
      return;
    }
    if (router) {
      router.push(fallbackHref);
    } else if (typeof window !== "undefined") {
      window.location.assign(fallbackHref);
    }
  };
}

/**
 * Soft circular `<` back button matching the 36px-in-44px mobile utility geometry
 * of `HelpLink` and `ThemeSwitcher`. Returns to the previous in-app page when safe
 * history exists, otherwise navigates to `fallbackHref` (default `/`).
 */
export function BackButton({
  fallbackHref = "/",
  label,
  onClick,
}: {
  fallbackHref?: string;
  label?: string;
  /** Optional local override (used by `/ui-gallery` previews to avoid leaving the gallery). */
  onClick?: () => void;
}) {
  const navigateBack = useBackNavigation(fallbackHref);
  const accessibleLabel = useOptionalBackLabel(label);

  const handleClick = () => {
    if (onClick) {
      onClick();
      return;
    }
    navigateBack();
  };

  return (
    <button
      type="button"
      onClick={handleClick}
      aria-label={accessibleLabel}
      title={accessibleLabel}
      className="group/back focus-visible:ring-focus-ring inline-flex h-11 w-11 shrink-0 cursor-pointer items-center justify-center rounded-full focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:outline-hidden lg:h-8 lg:w-8"
    >
      <span className="flex h-9 w-9 items-center justify-center rounded-full border border-slate-200/90 bg-slate-100/80 text-slate-700 transition group-hover/back:border-slate-300 group-hover/back:bg-slate-200/70 group-hover/back:text-slate-950 motion-safe:group-active/back:scale-95 lg:h-8 lg:w-8">
        <span className="inline-flex transition-transform duration-150 motion-safe:group-hover/back:-translate-x-0.5 motion-reduce:transform-none motion-reduce:transition-none rtl:rotate-180 motion-safe:rtl:group-hover/back:translate-x-0.5">
          <ChevronLeftIcon className="h-4 w-4 shrink-0" />
        </span>
      </span>
    </button>
  );
}
