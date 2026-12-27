"use client";

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type PointerEvent,
  type RefObject,
} from "react";

export type ScrollCueMetrics = {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
};

export type ScrollEdgeState = {
  hasOverflow: boolean;
  canScrollUp: boolean;
  canScrollDown: boolean;
};

const EMPTY_EDGES: ScrollEdgeState = {
  hasOverflow: false,
  canScrollUp: false,
  canScrollDown: false,
};

const OVERFLOW_THRESHOLD_PX = 2;
const ACTIVE_SETTLE_MS = 650;

export type UseCustomScrollThumbOptions = {
  /** Minimum thumb height in pixels (default 24). */
  minThumbPx?: number;
  /** Default vertical rail inset in pixels used when falling back to clientHeight (default 0). */
  railInsetPx?: number;
  /** Optional sticky header element whose height offsets the top of the overlay scrollbar rail. */
  topInsetRef?: RefObject<HTMLElement | null>;
  /** Observe subtree childList and `hidden` attribute changes inside the scroll viewport. */
  observeSubtreeHidden?: boolean;
  /** Re-sync immediately when an enclosing `<dialog>` toggles its `open` attribute. */
  observeEnclosingDialog?: boolean;
  /** Dependency that re-attaches DOM listeners/observers when the scroll host element changes (e.g. tag swap). */
  resyncDep?: unknown;
  /** External signal that triggers an immediate re-measurement without tearing down observers. */
  syncKey?: unknown;
  /** Optional stable callback notified with batched viewport metrics after each sync pass. */
  onMetrics?: (metrics: ScrollCueMetrics) => void;
};

/**
 * Tracks scroll overflow edges, updates a custom GPU-composited overlay thumb
 * without per-frame React re-renders, and handles direct click-to-jump and
 * pointer-drag scrubbing on the scrollbar track.
 */
export function useCustomScrollThumb<T extends HTMLElement = HTMLDivElement>({
  minThumbPx = 24,
  railInsetPx = 0,
  topInsetRef,
  observeSubtreeHidden = false,
  observeEnclosingDialog = false,
  resyncDep,
  syncKey,
  onMetrics,
}: UseCustomScrollThumbOptions = {}) {
  const scrollRef = useRef<T | null>(null);
  const trackRef = useRef<HTMLDivElement>(null);
  const thumbRef = useRef<HTMLDivElement>(null);
  const dragStateRef = useRef<{
    pointerId: number;
    startY: number;
    startScrollTop: number;
    maxScroll: number;
    travel: number;
  } | null>(null);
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

  const onMetricsRef = useRef(onMetrics);
  useLayoutEffect(() => {
    onMetricsRef.current = onMetrics;
  }, [onMetrics]);

  const [edges, setEdges] = useState<ScrollEdgeState>(EMPTY_EDGES);
  const [scrolling, setScrolling] = useState(false);
  const [dragging, setDragging] = useState(false);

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
      insetHeight > 0 ? insetHeight + railInsetPx : railInsetPx;

    const manageTopInset = topInsetRef !== undefined;
    const nextScrollPaddingTop =
      manageTopInset && insetEl && insetHeight > 0 ? `${insetHeight + 8}px` : "";
    const nextTrackTop = manageTopInset && insetEl ? `${topInset}px` : "";
    const applied = appliedStylesRef.current;
    const trackTopChanged = manageTopInset && applied.trackTop !== nextTrackTop;

    const fallbackTrackHeight = Math.max(
      0,
      clientHeight - topInset - railInsetPx,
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
        Math.max(minThumbPx, (clientHeight / scrollHeight) * trackHeight),
      );
      const travel = Math.max(0, trackHeight - thumbHeight);
      const ratio =
        maxScroll > 0 ? Math.min(1, Math.max(0, scrollTop / maxScroll)) : 0;
      nextThumbHeight = `${thumbHeight.toFixed(1)}px`;
      nextThumbTransform = `translateY(${(ratio * travel).toFixed(1)}px)`;
    }

    // Apply all DOM style writes together after reads are complete.
    if (
      manageTopInset &&
      applied.scrollPaddingTop !== nextScrollPaddingTop
    ) {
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

    onMetricsRef.current?.({ scrollTop, scrollHeight, clientHeight });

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
  }, [minThumbPx, railInsetPx, topInsetRef]);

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
    mutationObserver?.observe(
      el,
      observeSubtreeHidden
        ? {
            childList: true,
            subtree: true,
            attributes: true,
            attributeFilter: ["hidden"],
          }
        : { childList: true },
    );

    // Child effects run before parent NativeDialog calls dialog.showModal().
    // Observing the enclosing <dialog>'s `open` attribute syncs measurements
    // immediately on open (before first paint and without relying on ResizeObserver).
    const enclosingDialog = observeEnclosingDialog
      ? el.closest("dialog")
      : null;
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
      if (topInsetRef !== undefined) {
        el.style.removeProperty("scroll-padding-top");
        track?.style.removeProperty("top");
      }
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
  }, [
    observeEnclosingDialog,
    observeSubtreeHidden,
    resyncDep,
    syncMetrics,
    topInsetRef,
  ]);

  useEffect(() => {
    syncMetrics();
  }, [syncKey, syncMetrics]);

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
        minThumbPx,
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

  const trackHandlers = {
    onPointerDown: handleTrackPointerDown,
    onPointerMove: handleTrackPointerMove,
    onPointerUp: endDrag,
    onPointerCancel: endDrag,
    onLostPointerCapture: endDrag,
  };

  return {
    scrollRef,
    trackRef,
    thumbRef,
    edges,
    scrolling,
    dragging,
    trackHandlers,
  };
}
