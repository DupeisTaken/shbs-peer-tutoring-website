"use client";

import { useLayoutEffect, useRef } from "react";

const VIEWPORT_GUTTER = 16;
const MIN_POPOVER_HEIGHT = 120;

/** Keeps an absolutely positioned popover inside viewport horizontal gutters and
 * bounds its vertical max-height against the live visual viewport height. */
export function useClampedPopover<T extends HTMLElement>(open: boolean) {
  const ref = useRef<T>(null);

  useLayoutEffect(() => {
    const element = ref.current;
    if (!open || !element) return;

    const keepInViewport = () => {
      element.style.transform = "";
      const rect = element.getBoundingClientRect();
      const visualViewport = window.visualViewport;
      const viewportWidth = visualViewport?.width ?? window.innerWidth;
      const viewportHeight = visualViewport?.height ?? window.innerHeight;
      const rightEdge = viewportWidth - VIEWPORT_GUTTER;
      let shift = 0;

      if (rect.right > rightEdge) {
        shift = rightEdge - rect.right;
      }
      if (rect.left + shift < VIEWPORT_GUTTER) {
        shift = VIEWPORT_GUTTER - rect.left;
      }

      element.style.transform = shift ? `translateX(${shift}px)` : "";

      if (viewportHeight > 0 && rect.height > 0) {
        const availableHeight = Math.max(
          MIN_POPOVER_HEIGHT,
          Math.floor(
            viewportHeight -
              Math.max(VIEWPORT_GUTTER, rect.top) -
              VIEWPORT_GUTTER,
          ),
        );
        element.style.maxHeight = `${availableHeight}px`;
      } else {
        element.style.maxHeight = "";
      }
    };

    const onScroll = (event: Event) => {
      if (event.target instanceof Node && element.contains(event.target)) {
        return;
      }
      keepInViewport();
    };

    keepInViewport();
    const observer =
      typeof ResizeObserver === "undefined"
        ? null
        : new ResizeObserver(keepInViewport);
    observer?.observe(element);
    window.addEventListener("resize", keepInViewport);
    window.addEventListener("scroll", onScroll, true);
    window.visualViewport?.addEventListener("resize", keepInViewport);
    window.visualViewport?.addEventListener("scroll", keepInViewport);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", keepInViewport);
      window.removeEventListener("scroll", onScroll, true);
      window.visualViewport?.removeEventListener("resize", keepInViewport);
      window.visualViewport?.removeEventListener("scroll", keepInViewport);
      element.style.transform = "";
      element.style.maxHeight = "";
    };
  }, [open]);

  return ref;
}
