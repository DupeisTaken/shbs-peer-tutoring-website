"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useRef, useState } from "react";

/** Destinations remain links: browser history, modifier-click and deep links
 * retain native behavior. Only local alternate panels use SectionTabs. */
export function SectionLinks({
  label,
  items,
  currentHref,
  flush = false,
}: {
  label: string;
  items: { href: string; label: string }[];
  currentHref?: string;
  /** Fuse onto a Tier-2 masthead bottom border as a single-row scrollable rail on narrow screens. */
  flush?: boolean;
}) {
  const pathname = usePathname();
  const activeHref = currentHref ?? pathname;
  const navRef = useRef<HTMLElement>(null);
  const activeRef = useRef<HTMLAnchorElement>(null);
  const [scrollCues, setScrollCues] = useState({ start: false, end: false });

  useEffect(() => {
    if (!flush) return;
    activeRef.current?.scrollIntoView?.({
      inline: "nearest",
      block: "nearest",
    });
  }, [flush, activeHref]);

  useEffect(() => {
    const el = navRef.current;
    if (!flush || !el) return;

    const syncCues = () => {
      const maxScroll = Math.max(0, el.scrollWidth - el.clientWidth);
      if (el.clientWidth <= 0 || maxScroll <= 2) {
        setScrollCues((prev) =>
          prev.start || prev.end ? { start: false, end: false } : prev,
        );
        return;
      }
      const offset = Math.abs(el.scrollLeft);
      const start = offset > 2;
      const end = offset < maxScroll - 2;
      setScrollCues((prev) =>
        prev.start === start && prev.end === end ? prev : { start, end },
      );
    };

    syncCues();
    el.addEventListener("scroll", syncCues, { passive: true });
    const observer =
      typeof ResizeObserver === "undefined"
        ? null
        : new ResizeObserver(syncCues);
    observer?.observe(el);
    window.addEventListener("resize", syncCues, { passive: true });
    return () => {
      el.removeEventListener("scroll", syncCues);
      observer?.disconnect();
      window.removeEventListener("resize", syncCues);
    };
  }, [flush, items.length]);

  const nav = (
    <nav
      ref={navRef}
      aria-label={label}
      className={
        flush
          ? "scrollbar-hidden -mx-1 -mb-px flex min-w-0 flex-nowrap gap-6 overflow-x-auto overscroll-x-contain scroll-px-2 px-1 pt-0.5 pe-6 lg:pe-1"
          : "flex min-w-0 flex-wrap gap-x-6 gap-y-1 border-b border-slate-200"
      }
    >
      {items.map((item) => {
        const active = activeHref === item.href;
        return (
          <Link
            key={item.href}
            ref={active ? activeRef : undefined}
            href={item.href}
            prefetch={false}
            aria-current={active ? "page" : undefined}
            className={
              flush
                ? "section-tab control-compact mb-0 shrink-0 whitespace-nowrap focus-visible:ring-inset forced-colors:focus-visible:-outline-offset-2"
                : "section-tab control-compact max-w-full whitespace-normal focus-visible:ring-offset-2"
            }
          >
            {item.label}
          </Link>
        );
      })}
    </nav>
  );

  if (!flush) return nav;

  return (
    <div className="relative min-w-0">
      <div
        aria-hidden="true"
        data-scroll-fade="start"
        className={`pointer-events-none absolute inset-y-0 start-0 z-10 w-6 bg-gradient-to-r from-slate-50 to-transparent transition-opacity duration-150 forced-colors:hidden rtl:bg-gradient-to-l ${
          scrollCues.start ? "opacity-100" : "opacity-0"
        }`}
      />
      {nav}
      <div
        aria-hidden="true"
        data-scroll-fade="end"
        className={`pointer-events-none absolute inset-y-0 end-0 z-10 w-8 bg-gradient-to-l from-slate-50 to-transparent transition-opacity duration-150 forced-colors:hidden rtl:bg-gradient-to-r ${
          scrollCues.end ? "opacity-100" : "opacity-0"
        }`}
      />
    </div>
  );
}
