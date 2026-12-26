"use client";

import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useRef,
  type HTMLAttributes,
  type ReactNode,
  type RefObject,
} from "react";
import {
  useCustomScrollThumb,
  type ScrollCueMetrics,
} from "./use-custom-scroll-thumb";

export type { ScrollCueMetrics };

type ScrollCueMetricsListener = (metrics: ScrollCueMetrics) => void;
type ScrollCueMetricsHub = {
  subscribe: (listener: ScrollCueMetricsListener) => () => void;
  getLatest: () => ScrollCueMetrics | null;
};

const ScrollCueMetricsContext = createContext<ScrollCueMetricsHub | null>(null);

export function useScrollCueMetricsHub(): ScrollCueMetricsHub | null {
  return useContext(ScrollCueMetricsContext);
}

const MIN_THUMB_PX = 24;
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
  const listenersRef = useRef<Set<ScrollCueMetricsListener>>(new Set());
  const latestMetricsRef = useRef<ScrollCueMetrics | null>(null);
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
  const handleMetrics = useCallback((metrics: ScrollCueMetrics) => {
    latestMetricsRef.current = metrics;
    for (const listener of listenersRef.current) {
      listener(metrics);
    }
  }, []);

  const {
    scrollRef,
    trackRef,
    thumbRef,
    edges,
    scrolling,
    dragging,
    trackHandlers,
  } = useCustomScrollThumb<HTMLElement>({
    minThumbPx: MIN_THUMB_PX,
    railInsetPx: RAIL_DEFAULT_INSET_PX,
    topInsetRef,
    observeEnclosingDialog: true,
    resyncDep: as,
    syncKey,
    onMetrics: handleMetrics,
  });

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
            className="ring-focus-ring pointer-events-none absolute inset-0 z-30 rounded-[inherit] opacity-0 ring-2 ring-inset transition-opacity duration-100 group-has-[>[data-scroll-viewport]:focus-visible]/scroll:opacity-100 forced-colors:hidden"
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
          {...trackHandlers}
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
                ? "bg-slate-900/65"
                : scrolling
                  ? "bg-slate-900/50 group-hover/rail:bg-slate-900/60!"
                  : "bg-slate-900/25 group-hover/scroll:bg-slate-900/50 group-hover/rail:bg-slate-900/60!"
            }`}
          />
        </div>
      </div>
    </ScrollCueMetricsContext.Provider>
  );
}
