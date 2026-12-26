"use client";

import type { ReactNode } from "react";
import { useCustomScrollThumb } from "./ui/use-custom-scroll-thumb";

const MIN_THUMB_PX = 28;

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
  const {
    scrollRef,
    trackRef,
    thumbRef,
    edges,
    scrolling,
    dragging,
    trackHandlers,
  } = useCustomScrollThumb<HTMLDivElement>({
    minThumbPx: MIN_THUMB_PX,
    observeSubtreeHidden: true,
  });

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
        {...trackHandlers}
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
              ? "bg-slate-900/35"
              : "bg-slate-900/18 group-hover/rail:bg-slate-900/32"
          }`}
        />
      </div>
    </aside>
  );
}
