"use client";

import { useEffect, useId, useRef, useState, type ReactNode } from "react";

/** Manual activation lets keyboard users inspect tabs without discarding an editor's draft. */
export function SectionTabs<T extends string>({
  label,
  items,
  value,
  onChange,
  children,
  flush = false,
  renderLayout,
}: {
  label: string;
  items: { value: T; label: string }[];
  value: T;
  onChange: (value: T) => void;
  children: ReactNode;
  /** Fuse onto a Tier-2 masthead bottom border as a single-row scrollable rail on narrow screens. */
  flush?: boolean;
  /** Optional custom composition separating the masthead tablist from the Tier-3 tabpanel. */
  renderLayout?: (parts: {
    tablist: ReactNode;
    tabpanel: ReactNode;
  }) => ReactNode;
}) {
  const id = useId();
  const [focused, setFocused] = useState<T | null>(null);
  const [scrollCues, setScrollCues] = useState({ start: false, end: false });
  const listRef = useRef<HTMLDivElement>(null);
  const activeRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!flush) return;
    activeRef.current?.scrollIntoView?.({
      inline: "nearest",
      block: "nearest",
    });
  }, [flush, value]);

  useEffect(() => {
    const el = listRef.current;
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

  const validFocused =
    focused !== null && items.some((item) => item.value === focused)
      ? focused
      : null;
  const tabStop =
    validFocused ??
    (items.some((item) => item.value === value)
      ? value
      : (items[0]?.value ?? null));

  const tablistInner = (
    <div
      ref={listRef}
      role="tablist"
      aria-label={label}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget))
          setFocused(null);
      }}
      className={
        flush
          ? "scrollbar-hidden -mx-1 -mb-px flex min-w-0 flex-nowrap gap-6 overflow-x-auto overscroll-x-contain scroll-px-2 px-1 pt-0.5 pe-6 lg:pe-1"
          : "flex flex-wrap gap-x-6 gap-y-1 border-b border-slate-200"
      }
    >
      {items.map((item) => {
        const active = value === item.value;
        return (
          <button
            key={item.value}
            ref={active ? activeRef : undefined}
            type="button"
            role="tab"
            id={`${id}-${item.value}`}
            aria-controls={`${id}-panel`}
            aria-selected={active}
            tabIndex={tabStop === item.value ? 0 : -1}
            onFocus={() => setFocused(item.value)}
            className={
              flush
                ? "section-tab control-compact mb-0 shrink-0 whitespace-nowrap focus-visible:ring-inset forced-colors:focus-visible:-outline-offset-2"
                : "section-tab control-compact focus-visible:ring-offset-2"
            }
            onClick={() => onChange(item.value)}
            onKeyDown={(event) => {
              if (
                event.altKey ||
                event.ctrlKey ||
                event.metaKey ||
                event.nativeEvent.isComposing ||
                event.defaultPrevented ||
                items.length === 0 ||
                !["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)
              )
                return;
              event.preventDefault();
              const index = items.findIndex(
                (candidate) => candidate.value === item.value,
              );
              const isRtl =
                getComputedStyle(event.currentTarget).direction === "rtl";
              const delta =
                event.key === "ArrowRight"
                  ? isRtl
                    ? -1
                    : 1
                  : isRtl
                    ? 1
                    : -1;
              const next =
                event.key === "Home"
                  ? 0
                  : event.key === "End"
                    ? items.length - 1
                    : (index + delta + items.length) % items.length;
              document.getElementById(`${id}-${items[next]!.value}`)?.focus();
            }}
          >
            {item.label}
          </button>
        );
      })}
    </div>
  );

  const tablist = flush ? (
    <div className="relative min-w-0">
      <div
        aria-hidden="true"
        data-scroll-fade="start"
        className={`pointer-events-none absolute inset-y-0 start-0 z-10 w-6 bg-gradient-to-r from-slate-50 to-transparent transition-opacity duration-150 forced-colors:hidden rtl:bg-gradient-to-l ${
          scrollCues.start ? "opacity-100" : "opacity-0"
        }`}
      />
      {tablistInner}
      <div
        aria-hidden="true"
        data-scroll-fade="end"
        className={`pointer-events-none absolute inset-y-0 end-0 z-10 w-8 bg-gradient-to-l from-slate-50 to-transparent transition-opacity duration-150 forced-colors:hidden rtl:bg-gradient-to-r ${
          scrollCues.end ? "opacity-100" : "opacity-0"
        }`}
      />
    </div>
  ) : (
    tablistInner
  );

  const tabpanel = (
    <div
      role="tabpanel"
      id={`${id}-panel`}
      aria-labelledby={`${id}-${value}`}
      tabIndex={0}
      className="focus-visible:outline-focus-ring min-w-0 focus-visible:outline-2 focus-visible:outline-offset-2"
    >
      {children}
    </div>
  );

  if (renderLayout) return <>{renderLayout({ tablist, tabpanel })}</>;
  return (
    <div className="min-w-0 space-y-4">
      {tablist}
      {tabpanel}
    </div>
  );
}
