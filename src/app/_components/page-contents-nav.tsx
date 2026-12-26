"use client";

import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type MouseEvent,
  type ReactNode,
} from "react";
import { flushSync } from "react-dom";
import { ChevronDownIcon } from "./icons";
import { shouldIgnorePopoverEscape } from "./popover-escape";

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
  const listId = useId();
  const [activeId, setActiveId] = useState<string | null>(
    () => items[0]?.id ?? null,
  );
  const [mobileOpen, setMobileOpen] = useState(false);
  const resolvedActiveId =
    activeId && items.some((item) => item.id === activeId)
      ? activeId
      : (items[0]?.id ?? null);
  const activeItem =
    items.find((item) => item.id === resolvedActiveId) ?? items[0] ?? null;
  const navRef = useRef<HTMLElement>(null);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const hairlineTrackRef = useRef<HTMLDivElement>(null);
  const hairlineBarRef = useRef<HTMLDivElement>(null);
  const manualLock = useRef(false);
  const lockedScrollY = useRef<number | null>(null);
  const showTopHairline = sticky && !hasStickyHeader;

  const syncHairline = useCallback(() => {
    const track = hairlineTrackRef.current;
    const bar = hairlineBarRef.current;
    if (!track || !bar) return;
    if (getStickyHeaderHeight() > 0) {
      track.style.opacity = "0";
      bar.style.transform = "scaleX(0)";
      return;
    }
    const docEl = document.scrollingElement ?? document.documentElement;
    const scrollTop = Math.max(0, docEl.scrollTop || window.scrollY || 0);
    const maxScroll = Math.max(0, docEl.scrollHeight - window.innerHeight);
    if (maxScroll <= 16 || scrollTop <= 4) {
      track.style.opacity = "0";
      bar.style.transform = "scaleX(0)";
    } else {
      const ratio = Math.min(1, Math.max(0, scrollTop / maxScroll));
      track.style.opacity = "1";
      bar.style.transform = `scaleX(${ratio.toFixed(4)})`;
    }
  }, []);

  useEffect(() => {
    if (!mobileOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      if (navRef.current && !navRef.current.contains(event.target as Node)) {
        setMobileOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (shouldIgnorePopoverEscape(navRef.current, event)) return;
      event.preventDefault();
      event.stopPropagation();
      const active = document.activeElement;
      const shouldRestoreFocus =
        !active ||
        active === document.body ||
        active === document.documentElement ||
        Boolean(navRef.current?.contains(active));
      setMobileOpen(false);
      if (shouldRestoreFocus) {
        toggleRef.current?.focus();
      }
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [mobileOpen]);

  useEffect(() => {
    if (!items.length) return;
    let frame: number | null = null;

    const syncActive = () => {
      frame = null;
      if (showTopHairline) syncHairline();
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

    if (showTopHairline) syncHairline();

    window.addEventListener("scroll", scheduleSync, { passive: true });
    window.addEventListener("resize", scheduleSync, { passive: true });
    window.addEventListener("wheel", releaseLock, { passive: true });
    window.addEventListener("touchmove", releaseLock, { passive: true });
    window.addEventListener("keydown", onKeyDown);

    const resizeObserver =
      showTopHairline && typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(scheduleSync)
        : null;
    if (resizeObserver && document.body) {
      resizeObserver.observe(document.body);
    }

    return () => {
      if (frame !== null) cancelAnimationFrame(frame);
      window.removeEventListener("scroll", scheduleSync);
      window.removeEventListener("resize", scheduleSync);
      window.removeEventListener("wheel", releaseLock);
      window.removeEventListener("touchmove", releaseLock);
      window.removeEventListener("keydown", onKeyDown);
      resizeObserver?.disconnect();
    };
  }, [items, showTopHairline, syncHairline]);

  const handleSelect = useCallback(
    (id: string) => {
      manualLock.current = true;
      // Collapse the mobile drawer before measuring the target section so the
      // collapsing bar never shifts the final scroll offset upward.
      flushSync(() => {
        setMobileOpen(false);
        setActiveId(id);
      });
      scrollToPageSection(id);
      lockedScrollY.current = typeof window === "undefined" ? 0 : window.scrollY;
      if (showTopHairline) syncHairline();
    },
    [showTopHairline, syncHairline],
  );

  const stickyClass = sticky
    ? `self-start lg:sticky ${hasStickyHeader ? "lg:top-20" : "lg:top-8"}`
    : "";
  const surfaceClass =
    variant === "card"
      ? "rounded-xl border border-slate-200 bg-white shadow-xs lg:p-4 lg:shadow-none"
      : "rounded-xl border border-slate-200/90 bg-white shadow-xs lg:rounded-none lg:border-0 lg:bg-transparent lg:shadow-none";
  const navClass = [stickyClass, surfaceClass, className]
    .filter(Boolean)
    .join(" ");

  const headingClass = "eyebrow hidden lg:mb-3 lg:block";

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
          className={`focus-visible:ring-focus-ring flex min-h-11 w-full cursor-pointer items-center rounded-lg px-3 py-2 text-start text-sm leading-snug transition-colors focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:outline-hidden lg:-ms-px lg:min-h-8 lg:rounded-none lg:border-s-2 lg:bg-transparent lg:py-1.5 lg:ps-3.5 lg:pe-2 lg:text-[13.5px] lg:leading-5 ${
            active
              ? "bg-accent-50/80 text-accent-800 font-semibold forced-colors:bg-[Highlight] forced-colors:text-[HighlightText] lg:border-[color:var(--action-background)] lg:bg-transparent lg:text-slate-900 lg:forced-colors:border-[Highlight] lg:forced-colors:bg-transparent lg:forced-colors:text-[CanvasText]"
              : "font-medium text-slate-600 hover:bg-slate-50 hover:text-slate-900 lg:border-transparent lg:font-normal lg:hover:border-slate-400 lg:hover:bg-transparent lg:hover:text-slate-900"
          }`}
        >
          {item.title}
        </button>
      </li>
    );
  });

  const listClass = `${
    mobileOpen ? "block" : "hidden"
  } space-y-0.5 border-t border-slate-100 p-1.5 lg:block lg:space-y-0 lg:border-t-0 lg:border-s lg:border-slate-200 lg:p-0`;

  const navElement = (
    <nav ref={navRef} aria-label={label} className={navClass}>
      <button
        ref={toggleRef}
        type="button"
        aria-expanded={mobileOpen}
        aria-controls={listId}
        onClick={() => setMobileOpen((open) => !open)}
        className="focus-visible:ring-focus-ring flex min-h-11 w-full cursor-pointer items-center justify-between gap-3 rounded-xl px-3.5 py-2 text-start transition-colors hover:bg-slate-50/80 focus-visible:ring-2 focus-visible:ring-inset focus-visible:outline-hidden lg:hidden"
      >
        <span className="flex min-w-0 items-center gap-2">
          <svg
            aria-hidden="true"
            viewBox="0 0 16 16"
            className="h-4 w-4 shrink-0 text-slate-400"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinecap="round"
          >
            <path d="M2.5 4h11M2.5 8h8M2.5 12h9.5" />
          </svg>
          <span className="shrink-0 text-xs font-semibold tracking-wider text-slate-600 uppercase">
            {label}
          </span>
          {activeItem ? (
            <>
              <span aria-hidden="true" className="text-slate-300">
                ·
              </span>
              <span className="min-w-0 truncate text-sm font-medium text-slate-900">
                {activeItem.title}
              </span>
            </>
          ) : null}
        </span>
        <ChevronDownIcon
          className={`h-4 w-4 shrink-0 text-slate-500 transition-transform duration-150 ${
            mobileOpen ? "rotate-180" : ""
          }`}
        />
      </button>
      {headingAs === "h2" ? (
        <h2 className={headingClass}>{label}</h2>
      ) : (
        <p className={headingClass}>{label}</p>
      )}
      {ordered ? (
        <ol id={listId} className={listClass}>
          {listItems}
        </ol>
      ) : (
        <ul id={listId} className={listClass}>
          {listItems}
        </ul>
      )}
    </nav>
  );

  if (!showTopHairline) {
    return navElement;
  }

  return (
    <>
      <div
        ref={hairlineTrackRef}
        aria-hidden="true"
        data-contents-progress-track=""
        style={{ opacity: 0 }}
        className="no-print pointer-events-none fixed inset-x-0 top-0 z-20 h-[2px] overflow-hidden transition-opacity duration-200 ease-out"
      >
        <div
          ref={hairlineBarRef}
          data-contents-progress-bar=""
          className="h-full w-full origin-left bg-[color:var(--action-background)] will-change-transform forced-colors:bg-[Highlight] rtl:origin-right"
          style={{ transform: "scaleX(0)" }}
        />
      </div>
      {navElement}
    </>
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
