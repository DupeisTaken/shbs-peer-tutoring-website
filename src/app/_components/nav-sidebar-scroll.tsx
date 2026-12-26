"use client";

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type PointerEvent,
  type ReactNode,
} from "react";

type EdgeState = {
  hasOverflow: boolean;
  canScrollUp: boolean;
  canScrollDown: boolean;
};

const EMPTY_EDGES: EdgeState = {
  hasOverflow: false,
  canScrollUp: false,
  canScrollDown: false,
};

const MIN_THUMB_PX = 28;
const ACTIVE_SETTLE_MS = 650;

/**
 * Quiet, zero-gutter scroll shell for the desktop Management sidebar.
 *
 * Suppresses classic OS scrollbars (which steal ~17px from the 224px nav column
 * and clip labels like "Attendance Submissions") without introducing permanent
 * custom scrollbar chrome:
 *   1. Soft slate-50 edge fades at top/bottom dissolve overflowing groups naturally
 *      flush against the sticky header and viewport floor.
 *   2. A whisper-quiet 3px neutral-slate overlay pill (`opacity-0` at rest) fades in
 *      only while actively scrolling or hovering the sidebar seam, then fades away.
 */
export function NavSidebarScrollShell({
  label,
  children,
  padded = true,
}: {
  label: string;
  children: ReactNode;
  /** Apply standard `lg:py-6` vertical breathing room inside the scroll viewport
   *  so scrolled nav items tuck cleanly under the sticky header (disable in compact previews). */
  padded?: boolean;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const trackRef = useRef<HTMLDivElement>(null);
  const thumbRef = useRef<HTMLDivElement>(null);
  const dragStateRef = useRef<{
    pointerId: number;
    startY: number;
    startScrollTop: number;
    maxScroll: number;
    travel: number;
  } | null>(null);

  const [edges, setEdges] = useState<EdgeState>(EMPTY_EDGES);
  const [scrolling, setScrolling] = useState(false);
  const [dragging, setDragging] = useState(false);

  const syncMetrics = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;

    const { scrollTop, scrollHeight, clientHeight } = el;
    const maxScroll = Math.max(0, scrollHeight - clientHeight);
    const hasOverflow = clientHeight > 0 && maxScroll > 2;
    const canScrollUp = hasOverflow && scrollTop > 2;
    const canScrollDown = hasOverflow && scrollTop < maxScroll - 2;

    // Update thumb geometry directly on the DOM node (GPU-composited translateY,
    // zero React re-renders per scroll frame).
    const track = trackRef.current;
    const thumb = thumbRef.current;
    if (!hasOverflow && dragStateRef.current) {
      const activePointerId = dragStateRef.current.pointerId;
      dragStateRef.current = null;
      setDragging(false);
      try {
        track?.releasePointerCapture(activePointerId);
      } catch {
        // Ignore if pointer capture already ended.
      }
    }

    if (track && thumb) {
      const trackHeight = track.clientHeight || clientHeight;
      if (!hasOverflow || trackHeight <= 0) {
        thumb.style.height = "0px";
        thumb.style.transform = "translateY(0px)";
      } else {
        const thumbHeight = Math.min(
          trackHeight,
          Math.max(MIN_THUMB_PX, (clientHeight / scrollHeight) * trackHeight),
        );
        const travel = Math.max(0, trackHeight - thumbHeight);
        const ratio =
          maxScroll > 0 ? Math.min(1, Math.max(0, scrollTop / maxScroll)) : 0;
        thumb.style.height = `${thumbHeight.toFixed(1)}px`;
        thumb.style.transform = `translateY(${(ratio * travel).toFixed(1)}px)`;
      }
    }

    setEdges((prev) => {
      if (
        prev.hasOverflow === hasOverflow &&
        prev.canScrollUp === canScrollUp &&
        prev.canScrollDown === canScrollDown
      ) {
        return prev;
      }
      return { hasOverflow, canScrollUp, canScrollDown };
    });
  }, []);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    let frame: number | null = null;
    let settleTimer: number | null = null;
    syncMetrics();

    const scheduleSync = () => {
      if (frame !== null) return;
      frame = requestAnimationFrame(() => {
        frame = null;
        syncMetrics();
      });
    };

    const onScroll = () => {
      setScrolling(true);
      if (settleTimer !== null) {
        window.clearTimeout(settleTimer);
      }
      settleTimer = window.setTimeout(() => {
        settleTimer = null;
        setScrolling(false);
      }, ACTIVE_SETTLE_MS);
      scheduleSync();
    };

    el.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("resize", scheduleSync, { passive: true });

    const observedChildren = new Set<Element>();
    const resizeObserver =
      typeof ResizeObserver === "undefined"
        ? null
        : new ResizeObserver(scheduleSync);
    resizeObserver?.observe(el);
    const reconcileObservedChildren = () => {
      if (!resizeObserver) return;
      const currentChildren = new Set(Array.from(el.children));
      for (const child of Array.from(observedChildren)) {
        if (!currentChildren.has(child)) {
          resizeObserver.unobserve(child);
          observedChildren.delete(child);
        }
      }
      for (const child of currentChildren) {
        if (!observedChildren.has(child)) {
          observedChildren.add(child);
          resizeObserver.observe(child);
        }
      }
    };
    reconcileObservedChildren();

    const mutationObserver =
      typeof MutationObserver === "undefined"
        ? null
        : new MutationObserver(() => {
            reconcileObservedChildren();
            scheduleSync();
          });
    mutationObserver?.observe(el, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["hidden"],
    });

    return () => {
      el.removeEventListener("scroll", onScroll);
      window.removeEventListener("resize", scheduleSync);
      resizeObserver?.disconnect();
      observedChildren.clear();
      mutationObserver?.disconnect();
      dragStateRef.current = null;
      setDragging(false);
      if (frame !== null) {
        cancelAnimationFrame(frame);
        frame = null;
      }
      if (settleTimer !== null) {
        window.clearTimeout(settleTimer);
        settleTimer = null;
      }
      setScrolling(false);
    };
  }, [syncMetrics]);

  const handleTrackPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (dragStateRef.current) return;
    if (event.pointerType === "mouse" && event.button !== 0) return;
    const el = scrollRef.current;
    const track = trackRef.current;
    const thumb = thumbRef.current;
    if (!el || !track || !thumb) return;
    const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight);
    if (maxScroll <= 2) return;

    const trackRect = track.getBoundingClientRect();
    const thumbHeight = Math.min(
      trackRect.height,
      Math.max(
        MIN_THUMB_PX,
        (el.clientHeight / el.scrollHeight) * trackRect.height,
      ),
    );
    const travel = trackRect.height - thumbHeight;
    if (travel <= 0) return;

    event.preventDefault();

    const thumbRect = thumb.getBoundingClientRect();
    const hitThumb =
      event.clientY >= thumbRect.top - 4 &&
      event.clientY <= thumbRect.bottom + 4;

    if (!hitThumb) {
      const clickOffset = event.clientY - trackRect.top - thumbHeight / 2;
      const ratio = Math.min(1, Math.max(0, clickOffset / travel));
      el.scrollTop = ratio * maxScroll;
      syncMetrics();
    }

    dragStateRef.current = {
      pointerId: event.pointerId,
      startY: event.clientY,
      startScrollTop: el.scrollTop,
      maxScroll,
      travel,
    };
    setDragging(true);
    try {
      track.setPointerCapture(event.pointerId);
    } catch {
      // Ignore synthetic events without active pointer capture.
    }
  };

  const handleTrackPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const drag = dragStateRef.current;
    const el = scrollRef.current;
    if (!drag || !el || drag.pointerId !== event.pointerId) return;
    const currentMaxScroll = Math.max(0, el.scrollHeight - el.clientHeight);
    if (el.clientHeight <= 0 || currentMaxScroll <= 2) {
      endDrag(event);
      syncMetrics();
      return;
    }
    const deltaY = event.clientY - drag.startY;
    const nextScrollTop =
      drag.startScrollTop + (deltaY / drag.travel) * currentMaxScroll;
    el.scrollTop = Math.min(currentMaxScroll, Math.max(0, nextScrollTop));
    syncMetrics();
  };

  const endDrag = (event: PointerEvent<HTMLDivElement>) => {
    const drag = dragStateRef.current;
    if (drag?.pointerId !== event.pointerId) return;
    dragStateRef.current = null;
    setDragging(false);
    try {
      trackRef.current?.releasePointerCapture(event.pointerId);
    } catch {
      // Ignore if pointer capture already ended.
    }
  };

  const railVisible = edges.hasOverflow && (scrolling || dragging);

  return (
    <aside
      className="group/sidebar relative hidden min-h-0 w-56 shrink-0 lg:flex lg:flex-col"
      aria-label={label}
    >
      {/* Top edge fade — dissolves scrolled-past groups smoothly beneath the header. */}
      <div
        aria-hidden="true"
        data-sidebar-fade="top"
        className={`pointer-events-none absolute -inset-x-1.5 top-0 z-10 h-8 bg-gradient-to-b from-slate-50 via-slate-50/90 to-transparent transition-opacity duration-200 ease-out forced-colors:hidden ${
          edges.canScrollUp ? "opacity-100" : "opacity-0"
        }`}
      />

      {/* Compensating -mx-1.5 px-1.5 buffer keeps outward focus-visible:ring-2 /
          ring-offset-2 indicators on full-width disclosure buttons and links
          unclipped by overflow-y-auto without shifting the flush 224px column.
          scroll-pt-8 / scroll-pb-10 match the h-8 / h-10 edge fades so focused
          links are never obscured beneath them. */}
      <div
        ref={scrollRef}
        data-sidebar-scroll=""
        className={`scrollbar-hidden -mx-1.5 min-h-0 flex-1 overflow-y-auto overscroll-contain scroll-pt-8 scroll-pb-10 px-1.5 ${
          padded ? "lg:py-6" : "py-1"
        }`.trim()}
      >
        {children}
      </div>

      {/* Bottom edge fade — signals additional nav groups below the fold without blocking links. */}
      <div
        aria-hidden="true"
        data-sidebar-fade="bottom"
        className={`pointer-events-none absolute -inset-x-1.5 bottom-0 z-10 h-10 bg-gradient-to-t from-slate-50 via-slate-50/90 to-transparent transition-opacity duration-200 ease-out forced-colors:hidden ${
          edges.canScrollDown ? "opacity-100" : "opacity-0"
        }`}
      />

      {/* Whisper-quiet overlay pill centered in the 24px `gap-6` gutter (-end-4.5,
          spanning +6px..+18px beside the -mx-1.5 focus buffer): invisible at rest,
          fades in gently on scroll or sidebar hover, and stays scrubbable on drag. */}
      <div
        ref={trackRef}
        aria-hidden="true"
        data-sidebar-rail=""
        data-overflow={edges.hasOverflow ? "true" : "false"}
        onPointerDown={handleTrackPointerDown}
        onPointerMove={handleTrackPointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onLostPointerCapture={endDrag}
        className={`group/rail absolute inset-y-3 -end-4.5 z-20 flex w-3 touch-none justify-center transition-opacity duration-300 ease-out select-none forced-colors:hidden ${
          !edges.hasOverflow
            ? "pointer-events-none opacity-0"
            : railVisible
              ? "cursor-pointer opacity-100"
              : "cursor-pointer opacity-0 group-hover/sidebar:opacity-100"
        }`}
      >
        <div
          ref={thumbRef}
          data-sidebar-thumb=""
          className={`absolute top-0 left-1/2 w-[3px] -translate-x-1/2 rounded-full transition-colors duration-150 ease-out will-change-transform ${
            dragging
              ? "bg-slate-900/65"
              : "bg-slate-900/50 group-hover/rail:bg-slate-900/60"
          }`}
        />
      </div>
    </aside>
  );
}
