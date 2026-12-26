"use client";

import { useEffect, useId, useRef, useState } from "react";
import type { NavQueueCounts } from "~/lib/admin-nav-counts";
import { NavSidebarClient, type NavSection } from "./nav-sidebar-client";
import { NativeDialog } from "./ui/modal";

/** Native modal drawer built on NativeDialog: keeps focus contained, supports
 * Escape and backdrop click-to-close, promotes top-layer notifications, honors
 * the identity-check privacy curtain, and restores opener focus on close. */
export function AdminMobileNavigation({
  sections,
  labels,
  embedded = false,
  counts,
  formatPendingCount,
}: {
  embedded?: boolean;
  sections: NavSection[];
  labels: {
    title: string;
    open: string;
    close: string;
    collapse: string;
    expand: string;
  };
  counts?: NavQueueCounts;
  formatPendingCount?: (count: number) => string;
}) {
  const titleId = useId();
  const triggerRef = useRef<HTMLButtonElement>(null);
  const drawerBodyRef = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    if (!open) return;
    const body = drawerBodyRef.current;
    if (!body) return;
    const onLinkActivate = (event: MouseEvent) => {
      if (event.target instanceof Element && event.target.closest("a")) {
        setOpen(false);
      }
    };
    body.addEventListener("click", onLinkActivate);
    return () => body.removeEventListener("click", onLinkActivate);
  }, [open]);

  return (
    <div
      className={embedded ? "no-print lg:hidden" : "no-print px-4 pb-2 lg:hidden"}
    >
      <button
        ref={triggerRef}
        type="button"
        className="btn-secondary h-11 w-11 p-0"
        aria-label={labels.open}
        title={labels.open}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen(true)}
      >
        <svg
          aria-hidden="true"
          viewBox="0 0 24 24"
          className="h-5 w-5"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.8"
          strokeLinecap="round"
        >
          <path d="M4 6h16M4 12h16M4 18h16" />
        </svg>
      </button>
      {open ? (
        <NativeDialog
          labelledBy={titleId}
          closeOnBackdrop
          onClose={() => setOpen(false)}
          returnFocusFallback={() => triggerRef.current}
          className="fixed inset-y-0 start-0 m-0 h-dvh max-h-dvh w-80 max-w-[calc(100vw-2rem)] border-0 bg-white p-0 text-slate-900 shadow-xl backdrop:bg-slate-950/40"
        >
          <div className="flex h-full min-h-0 flex-col">
            <div className="flex shrink-0 items-center justify-between gap-3 border-b border-slate-200 p-4">
              <h2 id={titleId} className="font-semibold">
                {labels.title}
              </h2>
              <button
                type="button"
                data-dialog-autofocus
                className="btn-secondary btn-sm"
                onClick={() => setOpen(false)}
              >
                {labels.close}
              </button>
            </div>
            <div
              ref={drawerBodyRef}
              className="scrollbar-hidden min-h-0 flex-1 overflow-y-auto overscroll-contain p-4"
            >
              <NavSidebarClient
                sections={sections}
                navLabel={labels.title}
                collapseAllLabel={labels.collapse}
                expandAllLabel={labels.expand}
                sticky={false}
                counts={counts}
                formatPendingCount={formatPendingCount}
              />
            </div>
          </div>
        </NativeDialog>
      ) : null}
    </div>
  );
}
