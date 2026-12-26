"use client";

import { useEffect, useLayoutEffect, useRef, type ReactNode } from "react";
import { usePathname } from "next/navigation";

const focusGap = 8;
const SCROLL_PROGRESS_MIN_OVERFLOW = 2;

function useOptionalPathname(): string | null {
  try {
    return usePathname();
  } catch {
    return null;
  }
}

function resolveActiveScrollOwner(): {
  scrollTop: number;
  maxScroll: number;
} {
  if (typeof document === "undefined" || typeof window === "undefined") {
    return { scrollTop: 0, maxScroll: 0 };
  }
  const desktop =
    typeof window.matchMedia === "function"
      ? window.matchMedia("(min-width: 64rem)").matches
      : window.innerWidth >= 1024;
  if (desktop) {
    const adminPane = document.getElementById("admin-content");
    if (adminPane) {
      const overflowY = getComputedStyle(adminPane).overflowY;
      // Treat `#admin-content` as the scroll owner whenever its pane scrolling is
      // active (or in jsdom unit tests where Tailwind classes aren't computed).
      if (
        overflowY === "" ||
        overflowY === "visible" ||
        /^(auto|scroll)$/.test(overflowY)
      ) {
        return {
          scrollTop: Math.max(0, adminPane.scrollTop),
          maxScroll: Math.max(
            0,
            adminPane.scrollHeight - adminPane.clientHeight,
          ),
        };
      }
    }
  }
  const docEl = document.scrollingElement ?? document.documentElement;
  return {
    scrollTop: Math.max(0, docEl.scrollTop || window.scrollY || 0),
    maxScroll: Math.max(0, docEl.scrollHeight - window.innerHeight),
  };
}
type DocumentInset = {
  value: string;
  priority: string;
  applied: string;
  headers: Map<HTMLElement, number>;
};
const documentInsets = new WeakMap<Document, DocumentInset>();

/** Layout replacements can briefly overlap. Keep one original root style until
 * the last workspace header leaves, rather than restoring another header's inset. */
function registerDocumentInset(header: HTMLElement) {
  const doc = header.ownerDocument;
  const root = doc.documentElement;
  let inset = documentInsets.get(doc);
  if (!inset) {
    inset = {
      value: root.style.getPropertyValue("scroll-padding-top"),
      priority: root.style.getPropertyPriority("scroll-padding-top"),
      applied: "",
      headers: new Map(),
    };
    documentInsets.set(doc, inset);
  }
  const registration = inset;
  const apply = () => {
    registration.applied = `${Math.max(...registration.headers.values()) + focusGap}px`;
    root.style.setProperty("scroll-padding-top", registration.applied);
  };
  return {
    measure() {
      const height = header.getBoundingClientRect().height;
      if (registration.headers.get(header) === height) return false;
      registration.headers.set(header, height);
      apply();
      return true;
    },
    release() {
      registration.headers.delete(header);
      if (registration.headers.size) apply();
      else {
        // A different owner may have deliberately changed the root style.
        if (
          root.style.getPropertyValue("scroll-padding-top") ===
            registration.applied &&
          !root.style.getPropertyPriority("scroll-padding-top")
        ) {
          if (registration.value)
            root.style.setProperty(
              "scroll-padding-top",
              registration.value,
              registration.priority,
            );
          else root.style.removeProperty("scroll-padding-top");
        }
        documentInsets.delete(doc);
      }
    },
  };
}

/** Reveal only; never focus again from focusin. Native date inputs have internal
 * keyboard stops, and dialogs retain their own scroll and exact focus ownership. */
function revealWorkspaceFocus(header: HTMLElement, target: HTMLElement) {
  if (
    target !== document.activeElement ||
    !target.isConnected ||
    !header.parentElement?.contains(target) ||
    header.contains(target) ||
    target.closest("dialog, [hidden], [inert]") ||
    !target.getClientRects().length ||
    getComputedStyle(target).visibility === "hidden"
  )
    return;

  const headerBottom = Math.max(0, header.getBoundingClientRect().bottom);
  const owners: Array<HTMLElement | Window> = [];
  for (
    let parent = target.parentElement;
    parent && parent !== document.body && parent !== document.documentElement;
    parent = parent.parentElement
  ) {
    if (
      /^(auto|scroll)$/.test(getComputedStyle(parent).overflowY) &&
      parent.scrollHeight > parent.clientHeight
    )
      owners.push(parent);
  }
  owners.push(window);
  for (const owner of owners) {
    const pane = owner instanceof HTMLElement ? owner : null;
    const paneBox = pane?.getBoundingClientRect();
    const paneStyle = pane ? getComputedStyle(pane) : null;
    const parseScrollPadding = (raw: string | undefined) => {
      if (!raw) return 0;
      const trimmed = raw.trim();
      const value = Number.parseFloat(trimmed);
      if (!Number.isFinite(value) || value <= 0) return 0;
      if (trimmed.endsWith("px")) return value;
      if (trimmed.endsWith("rem")) {
        const rootFontSize =
          Number.parseFloat(getComputedStyle(document.documentElement).fontSize) ||
          16;
        return value * rootFontSize;
      }
      return 0;
    };
    const topClearance = Math.max(
      focusGap,
      parseScrollPadding(paneStyle?.scrollPaddingTop),
    );
    const bottomClearance = Math.max(
      focusGap,
      parseScrollPadding(paneStyle?.scrollPaddingBottom),
    );
    const paneTop = paneBox ? paneBox.top + pane!.clientTop : 0;
    const visibleTop = Math.max(
      headerBottom + focusGap,
      paneBox ? paneTop + topClearance : 0,
    );
    const visibleBottom = Math.min(
      window.innerHeight - focusGap,
      paneBox ? paneTop + pane!.clientHeight - bottomClearance : Infinity,
    );
    // An inner pane entirely behind the header cannot reveal itself; its outer
    // owner must move the pane. Desktop management panes already begin below it.
    if (visibleBottom <= visibleTop) continue;
    const box = target.getBoundingClientRect();
    const available = visibleBottom - visibleTop;
    // Native Tab also visits large regions. Preserve their visible intersection
    // instead of pulling a retained tabpanel back to its beginning.
    if (
      box.height > available &&
      box.top < visibleBottom &&
      box.bottom > visibleTop
    )
      continue;
    const delta =
      box.top < visibleTop || box.height > available
        ? box.top - visibleTop
        : Math.max(0, box.bottom - visibleBottom);
    if (!delta) continue;
    const movement = pane
      ? Math.max(
          -pane.scrollTop,
          Math.min(
            delta,
            pane.scrollHeight - pane.clientHeight - pane.scrollTop,
          ),
        )
      : delta;
    if (movement) owner.scrollBy({ top: movement, behavior: "instant" });
    // A nested list can be visible in its own pane while still clipped by an
    // outer pane. Recheck each owner after the preceding movement has settled.
  }
}

/** Keep server-rendered header content and its sticky containing block intact. */
export function WorkspaceHeaderFrame({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLElement>(null);
  const progressTrackRef = useRef<HTMLDivElement>(null);
  const progressBarRef = useRef<HTMLDivElement>(null);
  const pathname = useOptionalPathname();

  const lastWrittenRef = useRef<{
    opacity: string | null;
    transform: string | null;
    progress: string | null;
    scrolled: boolean | null;
  }>({
    opacity: null,
    transform: null,
    progress: null,
    scrolled: null,
  });

  const syncScrollProgress = useRef(() => {
    const header = ref.current;
    const track = progressTrackRef.current;
    const bar = progressBarRef.current;
    if (!track || !bar) return;
    const { scrollTop, maxScroll } = resolveActiveScrollOwner();
    const last = lastWrittenRef.current;
    const active =
      maxScroll > SCROLL_PROGRESS_MIN_OVERFLOW &&
      scrollTop > SCROLL_PROGRESS_MIN_OVERFLOW;
    const ratio = active ? Math.min(1, Math.max(0, scrollTop / maxScroll)) : 0;
    const nextOpacity = active ? "1" : "0";
    const nextTransform = active ? `scaleX(${ratio.toFixed(4)})` : "scaleX(0)";
    const nextProgress = active ? String(Math.round(ratio * 100)) : "0";

    if (last.opacity !== nextOpacity) {
      track.style.opacity = nextOpacity;
      last.opacity = nextOpacity;
    }
    if (last.transform !== nextTransform) {
      bar.style.transform = nextTransform;
      last.transform = nextTransform;
    }
    if (last.progress !== nextProgress) {
      track.dataset.progress = nextProgress;
      last.progress = nextProgress;
    }
    if (header && last.scrolled !== active) {
      if (active) header.setAttribute("data-scrolled", "true");
      else header.removeAttribute("data-scrolled");
      last.scrolled = active;
    }
  });

  useLayoutEffect(() => {
    const header = ref.current;
    if (!header) return;
    const inset = registerDocumentInset(header);
    let frame: number | null = null;
    const cancelPending = () => {
      if (frame !== null) cancelAnimationFrame(frame);
      frame = null;
    };
    const schedule = (target: EventTarget | null) => {
      cancelPending();
      if (!(target instanceof HTMLElement) || target === document.body) return;
      // Native focus scrolling settles before this frame. CSS scroll padding
      // handles document navigation; this fallback corrects remaining occlusion.
      frame = requestAnimationFrame(() => {
        frame = null;
        revealWorkspaceFocus(header, target);
      });
    };
    const measure = () => {
      syncScrollProgress.current();
      // A changed header can cover an already-focused native date host without
      // another focusin from its internal stops. Equal measurements do no work.
      if (inset.measure()) schedule(document.activeElement);
    };
    measure();
    const observer =
      typeof ResizeObserver === "undefined"
        ? null
        : new ResizeObserver(measure);
    observer?.observe(header);
    window.addEventListener("resize", measure);
    // Cancel any focusin reveal queued by clicking an in-page anchor before the
    // browser's hash jump completes, so the viewport is not snapped back to it.
    window.addEventListener("hashchange", cancelPending);
    const focused = (event: FocusEvent) => schedule(event.target);
    document.addEventListener("focusin", focused);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", measure);
      window.removeEventListener("hashchange", cancelPending);
      document.removeEventListener("focusin", focused);
      cancelPending();
      inset.release();
    };
  }, []);

  useEffect(() => {
    let scrollFrame: number | null = null;
    const scheduleSync = () => {
      if (scrollFrame !== null) return;
      scrollFrame = requestAnimationFrame(() => {
        scrollFrame = null;
        syncScrollProgress.current();
      });
    };
    const onPaneScroll = (event: Event) => {
      const target = event.target;
      if (target instanceof HTMLElement && target.id === "admin-content") {
        scheduleSync();
      }
    };

    syncScrollProgress.current();
    // Window bubble listener handles document/window scroll; document capture
    // listener observes non-bubbling `#admin-content` pane scroll.
    window.addEventListener("scroll", scheduleSync, { passive: true });
    document.addEventListener("scroll", onPaneScroll, {
      passive: true,
      capture: true,
    });
    // Also re-sync when `#admin-content` children or document content changes height
    // (including VIEWER/COORDINATOR banners and post-Suspense route swaps).
    const observedChildren = new Set<Element>();
    const contentObserver =
      typeof ResizeObserver === "undefined"
        ? null
        : new ResizeObserver(scheduleSync);
    const syncObservedAdminChildren = (pane: HTMLElement) => {
      if (!contentObserver) return;
      const currentChildren = new Set(Array.from(pane.children));
      for (const child of Array.from(observedChildren)) {
        if (!currentChildren.has(child)) {
          contentObserver.unobserve(child);
          observedChildren.delete(child);
        }
      }
      for (const child of currentChildren) {
        if (!observedChildren.has(child)) {
          observedChildren.add(child);
          contentObserver.observe(child);
        }
      }
    };
    let childObserver: MutationObserver | null = null;
    const adminPane = document.getElementById("admin-content");
    if (adminPane) {
      contentObserver?.observe(adminPane);
      syncObservedAdminChildren(adminPane);
      if (typeof MutationObserver !== "undefined") {
        childObserver = new MutationObserver(() => {
          syncObservedAdminChildren(adminPane);
          scheduleSync();
        });
        childObserver.observe(adminPane, { childList: true });
      }
    } else if (document.body) {
      contentObserver?.observe(document.body);
    }

    return () => {
      window.removeEventListener("scroll", scheduleSync);
      document.removeEventListener("scroll", onPaneScroll, { capture: true });
      contentObserver?.disconnect();
      observedChildren.clear();
      childObserver?.disconnect();
      if (scrollFrame !== null) cancelAnimationFrame(scrollFrame);
    };
  }, [pathname]);

  return (
    <header
      ref={ref}
      data-sticky-header
      className="no-print sticky top-0 z-20 w-full shrink-0 border-t-[2.5px] border-t-[color:var(--action-background)] border-b border-slate-200 bg-white/95 shadow-[0_1px_3px_rgba(15,23,42,0.06)] backdrop-blur-xs transition-shadow duration-200 data-[scrolled=true]:shadow-[0_4px_14px_-4px_rgba(15,23,42,0.1)]"
    >
      {children}
      {/* Quiet 1.5px architectural slate scroll hairline integrated along the header's
          bottom border: GPU-composited scaleX, zero layout shift, avoids double-accent clash. */}
      <div
        ref={progressTrackRef}
        aria-hidden="true"
        data-scroll-progress-track=""
        data-progress="0"
        style={{ opacity: 0 }}
        className="pointer-events-none absolute inset-x-0 -bottom-px h-[1.5px] overflow-hidden transition-opacity duration-200 ease-out"
      >
        <div
          ref={progressBarRef}
          data-scroll-progress-bar=""
          className="h-full w-full origin-left bg-slate-400/75 will-change-transform forced-colors:bg-[Highlight] rtl:origin-right"
          style={{ transform: "scaleX(0)" }}
        />
      </div>
    </header>
  );
}
