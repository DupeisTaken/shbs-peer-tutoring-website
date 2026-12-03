"use client";

import { useLayoutEffect, useRef } from "react";

const VIEWPORT_GUTTER = 16;

/** Keeps an absolutely positioned popover inside a one-rem viewport gutter. */
export function useClampedPopover<T extends HTMLElement>(open: boolean) {
  const ref = useRef<T>(null);

  useLayoutEffect(() => {
    const element = ref.current;
    if (!open || !element) return;

    const keepInViewport = () => {
      element.style.transform = "";
      const rect = element.getBoundingClientRect();
      const rightEdge = window.innerWidth - VIEWPORT_GUTTER;
      let shift = 0;

      if (rect.right > rightEdge) {
        shift = rightEdge - rect.right;
      }
      if (rect.left + shift < VIEWPORT_GUTTER) {
        shift = VIEWPORT_GUTTER - rect.left;
      }

      element.style.transform = shift ? `translateX(${shift}px)` : "";
    };

    keepInViewport();
    const observer =
      typeof ResizeObserver === "undefined"
        ? null
        : new ResizeObserver(keepInViewport);
    observer?.observe(element);
    window.addEventListener("resize", keepInViewport);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", keepInViewport);
      element.style.transform = "";
    };
  }, [open]);

  return ref;
}
