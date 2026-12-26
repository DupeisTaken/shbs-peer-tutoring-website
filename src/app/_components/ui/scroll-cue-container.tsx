"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type HTMLAttributes,
  type PointerEvent,
  type ReactNode,
  type RefObject,
} from "react";

export type ScrollCueMetrics = {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
};

type ScrollCueMetricsListener = (metrics: ScrollCueMetrics) => void;
type ScrollCueMetricsHub = {
  subscribe: (listener: ScrollCueMetricsListener) => () => void;
  getLatest: () => ScrollCueMetrics | null;
};

const ScrollCueMetricsContext = createContext<ScrollCueMetricsHub | null>(null);

export function useScrollCueMetricsHub(): ScrollCueMetricsHub | null {
  return useContext(ScrollCueMetricsContext);
}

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

const OVERFLOW_THRESHOLD_PX = 2;
const MIN_THUMB_PX = 24;
const ACTIVE_SETTLE_MS = 650;
const RAIL_DEFAULT_INSET_PX = 6;

export type ScrollCueContainerProps = {
  children: ReactNode;
  /** Render the scrolling viewport as a `div` (default) or `ul` (semantic lists). */
  as?: "div" | "ul";
  /** Outer positioned wrapper classes (non-scrolling). */
  className?: string;
  /** Scroll viewport classes (`scrollbar-hidden` and `overflow-y-auto` are applied automatically). */
  scrollClassName?: string;
  /** Optional attributes forwarded onto the scroll viewport (role, aria-label, tabIndex, etc.). */
  viewportProps?: Omit<
    HTMLAttributes<HTMLElement>,
    "className" | "children"
  >;
  /** Fade height scale: compact (`sm`) for bounded pickers/lists, roomier (`md`) for long dialogs. */
  fadeSize?: "sm" | "md";
  /** Show top edge fade when scrolled down (disable when a sticky header owns the top edge). */
  showTopFade?: boolean;
  /** Show bottom edge fade when additional content sits below the fold. */
  showBottomFade?: boolean;
  /** Trailing-edge offset class for the overlay scrollbar rail (e.g. `end-0.5` or `end-1`). */
  railEndClassName?: string;
  /** Optional sticky header element whose height offsets the top of the overlay scrollbar rail. */
  topInsetRef?: RefObject<HTMLElement | null>;
  /** Optional external signal (e.g. disclosure open state or item count) that triggers re-measurement. */
  syncKey?: unknown;
};

/**
 * Shared zero-gutter scroll container for bounded option/notification lists and long dialogs.
 *
 * Preserves flush edge alignment (`.scrollbar-hidden`, with `@media (forced-colors: active)`
 * restoring native OS scrollbars) while solving two overflow usability gaps:
 *   1. Soft white top/bottom edge fades make below-the-fold content unmistakable at rest.
 *   2. A quiet 4px neutral-slate overlay pill sits along the trailing edge when overflowing
 *      (invisible when content fits) and supports direct pointer click-to-jump and drag scrubbing.
 */
export function ScrollCueContainer({
  children,
  as = "div",
  className = "",
  scrollClassName = "",
  viewportProps,
  fadeSize = "sm",
  showTopFade = true,
  showBottomFade = true,
  railEndClassName = "end-0.5",
  topInsetRef,
  syncKey,
}: ScrollCueContainerProps) {
  const scrollRef = useRef<HTMLElement | null>(null);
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

  const listenersRef = useRef<Set<ScrollCueMetricsListener>>(new Set());
  const latestMetricsRef = useRef<ScrollCueMetrics | null>(null);
  const appliedStylesRef = useRef<{
    scrollPaddingTop: string | null;
    trackTop: string | null;
    thumbHeight: string | null;
    thumbTransform: string | null;
  }>({
    scrollPaddingTop: null,
    trackTop: null,
    thumbHeight: null,
    thumbTransform: null,
  });
  const metricsHub = useMemo<ScrollCueMetricsHub>(
    () => ({
      subscribe: (listener) => {
        listenersRef.current.add(listener);
        if (latestMetricsRef.current) {
          listener(latestMetricsRef.current);
        }
        return () => {
          listenersRef.current.delete(listener);
        };
      },
      getLatest: () => latestMetricsRef.current,
    }),
    [],
  );

  const syncMetrics = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;

    // Batch all DOM layout reads before issuing any style writes.
    const { scrollTop, scrollHeight, clientHeight } = el;
    const track = trackRef.current;
    const thumb = thumbRef.current;
    const insetEl = topInsetRef?.current ?? null;
    const insetHeight = insetEl ? insetEl.offsetHeight : 0;
    const measuredTrackHeight = track ? track.clientHeight : 0;

    const maxScroll = Math.max(0, scrollHeight - clientHeight);
    const hasOverflow = clientHeight > 0 && maxScroll > OVERFLOW_THRESHOLD_PX;
    const canScrollUp = hasOverflow && scrollTop > OVERFLOW_THRESHOLD_PX;
    const canScrollDown =
      hasOverflow && scrollTop < maxScroll - OVERFLOW_THRESHOLD_PX;
    const topInset =
      insetHeight > 0
        ? insetHeight + RAIL_DEFAULT_INSET_PX
        : RAIL_DEFAULT_INSET_PX;

    const nextScrollPaddingTop =
      insetEl && insetHeight > 0 ? `${insetHeight + 8}px` : "";
    const nextTrackTop = insetEl ? `${topInset}px` : "";
    const applied = appliedStylesRef.current;
    const trackTopChanged = applied.trackTop !== nextTrackTop;

    const fallbackTrackHeight = Math.max(
      0,
      clientHeight - topInset - RAIL_DEFAULT_INSET_PX,
    );
    const trackHeight =
      !trackTopChanged && measuredTrackHeight > 0
        ? measuredTrackHeight
        : fallbackTrackHeight;

    let nextThumbHeight = "0px";
    let nextThumbTransform = "translateY(0px)";
    if (hasOverflow && trackHeight > 0) {
      const thumbHeight = Math.min(
        trackHeight,
        Math.max(MIN_THUMB_PX, (clientHeight / scrollHeight) * trackHeight),
      );
      const travel = Math.max(0, trackHeight - thumbHeight);
      const ratio =
        maxScroll > 0 ? Math.min(1, Math.max(0, scrollTop / maxScroll)) : 0;
      nextThumbHeight = `${thumbHeight.toFixed(1)}px`;
      nextThumbTransform = `translateY(${(ratio * travel).toFixed(1)}px)`;
    }

    // Apply all DOM style writes together after reads are complete.
    if (applied.scrollPaddingTop !== nextScrollPaddingTop) {
      if (nextScrollPaddingTop) {
        el.style.scrollPaddingTop = nextScrollPaddingTop;
      } else {
        el.style.removeProperty("scroll-padding-top");
      }
      applied.scrollPaddingTop = nextScrollPaddingTop;
    }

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
      if (trackTopChanged) {
        if (nextTrackTop) {
          track.style.top = nextTrackTop;
        } else {
          track.style.removeProperty("top");
        }
        applied.trackTop = nextTrackTop;
      }
      if (applied.thumbHeight !== nextThumbHeight) {
        thumb.style.height = nextThumbHeight;
        applied.thumbHeight = nextThumbHeight;
      }
      if (applied.thumbTransform !== nextThumbTransform) {
        thumb.style.transform = nextThumbTransform;
        applied.thumbTransform = nextThumbTransform;
      }
    }

    const metrics: ScrollCueMetrics = { scrollTop, scrollHeight, clientHeight };
    latestMetricsRef.current = metrics;
    for (const listener of listenersRef.current) {
      listener(metrics);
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
  }, [topInsetRef]);

  useEffect(() => {
    const el = scrollRef.current;
    const track = trackRef.current;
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
    const insetEl = topInsetRef?.current;
    if (insetEl && insetEl.parentElement !== el) {
      resizeObserver?.observe(insetEl);
    }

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
    mutationObserver?.observe(el, { childList: true });

    // Child effects run before parent NativeDialog calls dialog.showModal().
    // Observing the enclosing <dialog>'s `open` attribute syncs measurements
    // immediately on open (before first paint and without relying on ResizeObserver).
    const enclosingDialog = el.closest("dialog");
    const dialogOpenObserver =
      enclosingDialog && typeof MutationObserver !== "undefined"
        ? new MutationObserver(() => {
            if (enclosingDialog.hasAttribute("open")) {
              syncMetrics();
            }
          })
        : null;
    if (enclosingDialog) {
      dialogOpenObserver?.observe(enclosingDialog, {
        attributes: true,
        attributeFilter: ["open"],
      });
    }

    return () => {
      el.removeEventListener("scroll", onScroll);
      window.removeEventListener("resize", scheduleSync);
      resizeObserver?.disconnect();
      observedChildren.clear();
      mutationObserver?.disconnect();
      dialogOpenObserver?.disconnect();
      el.style.removeProperty("scroll-padding-top");
      track?.style.removeProperty("top");
      appliedStylesRef.current = {
        scrollPaddingTop: null,
        trackTop: null,
        thumbHeight: null,
        thumbTransform: null,
      };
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
  }, [as, syncMetrics, topInsetRef]);

  useEffect(() => {
    syncMetrics();
  }, [syncKey, syncMetrics]);

  const handleTrackPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (dragStateRef.current) return;
    if (event.pointerType === "mouse" && event.button !== 0) return;
    const el = scrollRef.current;
    const track = trackRef.current;
    const thumb = thumbRef.current;
    if (!el || !track || !thumb) return;
    const maxScroll = Math.max(0, el.scrollHeight - el.clientHeight);
    if (maxScroll <= OVERFLOW_THRESHOLD_PX) return;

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
    if (el.clientHeight <= 0 || currentMaxScroll <= OVERFLOW_THRESHOLD_PX) {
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

  const topFadeHeight = fadeSize === "md" ? "h-8" : "h-6";
  const bottomFadeHeight = fadeSize === "md" ? "h-9" : "h-7";
  const sharedViewportClassName =
    `scrollbar-hidden min-h-0 flex-1 overflow-y-auto overscroll-contain ${scrollClassName}`.trim();

  const viewportElement =
    as === "ul" ? (
      <ul
        {...(viewportProps as HTMLAttributes<HTMLUListElement>)}
        ref={(node) => {
          scrollRef.current = node;
        }}
        data-scroll-viewport=""
        className={sharedViewportClassName}
      >
        {children}
      </ul>
    ) : (
      <div
        {...(viewportProps as HTMLAttributes<HTMLDivElement>)}
        ref={(node) => {
          scrollRef.current = node;
        }}
        data-scroll-viewport=""
        className={sharedViewportClassName}
      >
        {children}
      </div>
    );

  return (
    <ScrollCueMetricsContext.Provider value={metricsHub}>
      <div
        className={`group/scroll relative flex min-h-0 flex-col ${className}`.trim()}
      >
      {showTopFade && (
        <div
          aria-hidden="true"
          data-scroll-fade="top"
          className={`pointer-events-none absolute inset-x-0 top-0 z-10 ${topFadeHeight} bg-gradient-to-b from-white via-white/90 to-transparent transition-opacity duration-200 ease-out group-has-[>[data-scroll-viewport]:focus-visible]/scroll:inset-x-0.5 group-has-[>[data-scroll-viewport]:focus-visible]/scroll:top-0.5 forced-colors:hidden ${
            edges.canScrollUp ? "opacity-100" : "opacity-0"
          }`}
        />
      )}

      {viewportElement}

      {/* Paint an unoccluded inset keyboard focus ring above opaque child rows,
          sticky group headers, and edge fades when the scroll viewport itself is
          keyboard-focusable (forced-colors uses the viewport's native outline). */}
      {viewportProps?.tabIndex !== undefined && (
        <div
          aria-hidden="true"
          data-scroll-focus-ring=""
          className="ring-accent-500 pointer-events-none absolute inset-0 z-30 rounded-[inherit] opacity-0 ring-2 ring-inset transition-opacity duration-100 group-has-[>[data-scroll-viewport]:focus-visible]/scroll:opacity-100 forced-colors:hidden"
        />
      )}

      {showBottomFade && (
        <div
          aria-hidden="true"
          data-scroll-fade="bottom"
          className={`pointer-events-none absolute inset-x-0 bottom-0 z-10 ${bottomFadeHeight} bg-gradient-to-t from-white via-white/90 to-transparent transition-opacity duration-200 ease-out group-has-[>[data-scroll-viewport]:focus-visible]/scroll:inset-x-0.5 group-has-[>[data-scroll-viewport]:focus-visible]/scroll:bottom-0.5 forced-colors:hidden ${
            edges.canScrollDown ? "opacity-100" : "opacity-0"
          }`}
        />
      )}

      {/* Quiet overlay scrollbar pill: completely absent when content fits; rests quietly
          along the trailing edge when overflowing so pointer users can both see remaining
          depth and grab/scrub without introducing a permanent OS scrollbar gutter. */}
      <div
        ref={trackRef}
        aria-hidden="true"
        data-scroll-rail=""
        data-overflow={edges.hasOverflow ? "true" : "false"}
        onPointerDown={handleTrackPointerDown}
        onPointerMove={handleTrackPointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onLostPointerCapture={endDrag}
        className={`group/rail absolute inset-y-1.5 ${railEndClassName} z-20 flex w-3 touch-none justify-center transition-opacity duration-200 ease-out select-none forced-colors:hidden ${
          edges.hasOverflow
            ? "cursor-pointer opacity-100"
            : "pointer-events-none opacity-0"
        }`}
      >
        <div
          ref={thumbRef}
          data-scroll-thumb=""
          className={`absolute top-0 left-1/2 w-1 -translate-x-1/2 rounded-full transition-colors duration-150 ease-out will-change-transform ${
            dragging
              ? "bg-slate-900/55"
              : scrolling
                ? "bg-slate-900/35 group-hover/rail:bg-slate-900/45!"
                : "bg-slate-900/18 group-hover/scroll:bg-slate-900/30 group-hover/rail:bg-slate-900/45!"
          }`}
        />
      </div>
    </div>
    </ScrollCueMetricsContext.Provider>
  );
}
