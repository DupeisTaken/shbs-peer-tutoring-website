"use client";

import { useLayoutEffect, useRef, useState, type ReactNode } from "react";

/** Native keyboard behavior with an explicit child lifetime. Use retained for
 * drafts, lazy for query-only details, and mounted for existing creation forms. */
export function DisclosureSection({
  title,
  lifetime,
  children,
  defaultOpen = false,
  open: controlledOpen,
  onOpenChange,
}: {
  title: string;
  lifetime: "lazy" | "retained" | "mounted";
  children: ReactNode;
  defaultOpen?: boolean;
  /** Optional feature-owned state, e.g. opening the newly active program period. */
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}) {
  const detailsRef = useRef<HTMLDetailsElement>(null);
  const [localOpen, setOpen] = useState(defaultOpen);
  const [, bumpSync] = useState(0);
  const open = controlledOpen ?? localOpen;
  const [opened, setOpened] = useState(open);
  // Retention also applies to programmatic opening, before a native toggle fires.
  if (open && !opened) setOpened(true);

  useLayoutEffect(() => {
    if (detailsRef.current && detailsRef.current.open !== open) {
      detailsRef.current.open = open;
    }
  });

  const mounted =
    lifetime === "mounted" || open || (lifetime === "retained" && opened);
  return (
    <details
      ref={detailsRef}
      open={open}
      className="min-w-0 rounded-lg border border-slate-200"
      onToggle={(event) => {
        const next = event.currentTarget.open;
        if (controlledOpen !== undefined) {
          if (next === controlledOpen) return;
          onOpenChange?.(next);
          // Re-render so useLayoutEffect reconciles the native attribute after
          // React commit if a controlled owner rejects the toggle.
          bumpSync((n) => n + 1);
          return;
        }
        setOpen(next);
        onOpenChange?.(next);
        if (next) setOpened(true);
      }}
    >
      <summary className="focus-visible:ring-accent-500 min-h-11 cursor-pointer rounded-lg px-4 py-3 text-sm font-semibold focus-visible:ring-2 focus-visible:outline-hidden lg:min-h-8 lg:py-2">
        {title}
      </summary>
      {mounted && (
        <div className="min-w-0 space-y-4 border-t border-slate-100 p-4">
          {children}
        </div>
      )}
    </details>
  );
}
