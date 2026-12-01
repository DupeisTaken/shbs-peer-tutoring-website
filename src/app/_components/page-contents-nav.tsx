"use client";

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type MouseEvent,
  type ReactNode,
} from "react";

export type PageContentsItem = {
  id: string;
  title: string;
};

const SECTION_TOP_GAP = 24;
const ACTIVE_THRESHOLD_GAP = 48;
const MANUAL_SCROLL_DRIFT_PX = 8;

/** Measures the live height of any sticky top header so in-page jumps clear it
 * across desktop, wrapped mobile headers, and enlarged text without guessing. */
export function getStickyHeaderHeight(): number {
  if (typeof document === "undefined") return 0;
  return Math.max(
    0,
    ...Array.from(
      document.querySelectorAll<HTMLElement>("[data-sticky-header]"),
      (header) => {
        const rect = header.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0 && rect.bottom > 0
          ? rect.height
          : 0;
      },
    ),
  );
}

/** Jumps directly to an in-page section below any sticky header and moves
 * programmatic focus to that section without altering the URL or pushing
 * browser history entries. */
export function scrollToPageSection(id: string): boolean {
  if (typeof document === "undefined" || typeof window === "undefined") {
    return false;
  }
  const target = document.getElementById(id);
  if (!target) return false;

  const headerHeight = getStickyHeaderHeight();
  const destination = Math.max(
    0,
    Math.round(
      target.getBoundingClientRect().top +
        window.scrollY -
        headerHeight -
        SECTION_TOP_GAP,
    ),
  );
  window.scrollTo({ top: destination, behavior: "instant" });

  // Programmatic focus lets keyboard/screen-reader users continue inside the
  // section and prevents WorkspaceHeaderFrame from scrolling back to the nav.
  if (!target.hasAttribute("tabindex")) target.tabIndex = -1;
  target.focus({ preventScroll: true });
  return true;
}

function resolveVisibleSection(items: readonly PageContentsItem[]): string | null {
  if (!items.length || typeof document === "undefined" || typeof window === "undefined") {
    return null;
  }

  const existing = items
    .map((item) => ({ item, element: document.getElementById(item.id) }))
    .filter(
      (entry): entry is { item: PageContentsItem; element: HTMLElement } =>
        entry.element !== null,
    );
  if (!existing.length) return items[0]?.id ?? null;

  const doc = document.documentElement;
  if (
    doc.scrollHeight > window.innerHeight &&
    window.scrollY + window.innerHeight >= doc.scrollHeight - 4
  ) {
    return existing[existing.length - 1]!.item.id;
  }

  const threshold = getStickyHeaderHeight() + ACTIVE_THRESHOLD_GAP;
  let current = existing[0]!.item.id;
  for (const { item, element } of existing) {
    if (element.getBoundingClientRect().top <= threshold) {
      current = item.id;
    } else {
      break;
    }
  }
  return current;
}

/**
 * In-page Contents navigation for long reading pages (Help guides, About,
 * Privacy). Uses buttons instead of hash anchors so jumping between sections
 * never mutates the URL or pollutes browser Back history, while keeping
 * section `id`s intact for external deep links.
 */
export function PageContentsNav({
  label,
  items,
  variant = "plain",
  headingAs = "h2",
  ordered = false,
  sticky = true,
  hasStickyHeader = true,
  className,
}: {
  label: string;
  items: readonly PageContentsItem[];
  variant?: "plain" | "card";
  headingAs?: "h2" | "p";
  ordered?: boolean;
  sticky?: boolean;
  hasStickyHeader?: boolean;
  className?: string;
}) {
  const [activeId, setActiveId] = useState<string | null>(
    () => items[0]?.id ?? null,
  );
  const resolvedActiveId =
    activeId && items.some((item) => item.id === activeId)
      ? activeId
      : (items[0]?.id ?? null);
  const manualLock = useRef(false);
  const lockedScrollY = useRef<number | null>(null);

  useEffect(() => {
    if (!items.length) return;
    let frame: number | null = null;

    const syncActive = () => {
      frame = null;
      if (manualLock.current) {
        if (
          lockedScrollY.current === null ||
          Math.abs(window.scrollY - lockedScrollY.current) <=
            MANUAL_SCROLL_DRIFT_PX
        ) {
          return;
        }
        manualLock.current = false;
        lockedScrollY.current = null;
      }
      const visible = resolveVisibleSection(items);
      if (visible) setActiveId(visible);
    };

    const scheduleSync = () => {
      if (frame !== null) return;
      frame = requestAnimationFrame(syncActive);
    };

    const releaseLock = () => {
      manualLock.current = false;
      lockedScrollY.current = null;
    };

    const onKeyDown = (event: KeyboardEvent) => {
      if (
        [
          "ArrowDown",
          "ArrowUp",
          "PageDown",
          "PageUp",
          "Home",
          "End",
          " ",
        ].includes(event.key)
      ) {
        releaseLock();
      }
    };

    window.addEventListener("scroll", scheduleSync, { passive: true });
    window.addEventListener("resize", scheduleSync, { passive: true });
    window.addEventListener("wheel", releaseLock, { passive: true });
    window.addEventListener("touchmove", releaseLock, { passive: true });
    window.addEventListener("keydown", onKeyDown);

    return () => {
      if (frame !== null) cancelAnimationFrame(frame);
      window.removeEventListener("scroll", scheduleSync);
      window.removeEventListener("resize", scheduleSync);
      window.removeEventListener("wheel", releaseLock);
      window.removeEventListener("touchmove", releaseLock);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [items]);

  const handleSelect = useCallback((id: string) => {
    manualLock.current = true;
    setActiveId(id);
    scrollToPageSection(id);
    lockedScrollY.current = typeof window === "undefined" ? 0 : window.scrollY;
  }, []);

  const stickyClass = sticky
    ? `self-start lg:sticky ${hasStickyHeader ? "lg:top-20" : "lg:top-8"}`
    : "";
  const surfaceClass =
    variant === "card"
      ? "rounded-lg border border-slate-200 bg-white p-4"
      : "";
  const navClass = [stickyClass, surfaceClass, className]
    .filter(Boolean)
    .join(" ");

  const headingClass =
    variant === "card"
      ? "text-sm font-semibold text-slate-900"
      : "mb-2 text-sm font-semibold text-slate-900";

  const listItems = items.map((item) => {
    const active = resolvedActiveId === item.id;
    return (
      <li key={item.id}>
        <button
          type="button"
          data-section-target={item.id}
          aria-controls={item.id}
          aria-current={active ? "location" : undefined}
          onClick={() => handleSelect(item.id)}
          className={`focus-visible:ring-accent-500 flex min-h-11 w-full cursor-pointer items-center border-l-2 py-2 pr-2 pl-3 text-left text-sm leading-snug transition-colors focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:outline-hidden lg:min-h-8 lg:py-1.5 ${
            active
              ? "border-accent-600 bg-accent-50/70 text-accent-800 rounded-r-md font-semibold"
              : "border-slate-200 font-medium text-slate-600 hover:border-slate-400 hover:text-slate-900"
          }`}
        >
          {item.title}
        </button>
      </li>
    );
  });

  const listClass = variant === "card" ? "mt-2 space-y-0.5" : "space-y-0.5";

  return (
    <nav aria-label={label} className={navClass}>
      {headingAs === "h2" ? (
        <h2 className={headingClass}>{label}</h2>
      ) : (
        <p className={headingClass}>{label}</p>
      )}
      {ordered ? (
        <ol className={listClass}>{listItems}</ol>
      ) : (
        <ul className={listClass}>{listItems}</ul>
      )}
    </nav>
  );
}

/**
 * In-page jump link that keeps its `#targetId` href for copy/open-in-new-tab
 * while intercepting plain clicks so jumping down the current page clears any
 * sticky header and does not push extra browser Back history entries.
 */
export function SectionJumpLink({
  targetId,
  className,
  children,
}: {
  targetId: string;
  className?: string;
  children: ReactNode;
}) {
  const handleClick = (event: MouseEvent<HTMLAnchorElement>) => {
    if (
      event.defaultPrevented ||
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey
    ) {
      return;
    }
    if (scrollToPageSection(targetId)) {
      event.preventDefault();
    }
  };

  return (
    <a href={`#${targetId}`} onClick={handleClick} className={className}>
      {children}
    </a>
  );
}
