"use client";

import { useId, type ReactNode } from "react";
import { useTranslations } from "next-intl";
import { NativeDialog } from "./ui/modal";

/** Long profile surfaces share keyboard/pending behavior while keeping their wide
 * layout and visible Close header. Each independent child form owns its draft. */
export function ProfileDialog({
  title,
  onClose,
  children,
  size = "default",
  pending = false,
  tone = "default",
  returnFocusFallback,
}: {
  title: string;
  onClose: () => void;
  children: ReactNode;
  size?: "compact" | "default" | "wide";
  /** This owner's write; children register independent writes with useDialogPending. */
  pending?: boolean;
  /** Optional semantic amber warning wrap for destructive or high-consequence reviews. */
  tone?: "default" | "warning";
  /** Current logical destination when the opening row has disappeared. */
  returnFocusFallback?: () => HTMLElement | null;
}) {
  const t = useTranslations("accountProfile");
  const titleId = useId();
  const warning = tone === "warning";
  return (
    <NativeDialog
      labelledBy={titleId}
      busy={pending}
      tone={tone}
      onClose={onClose}
      returnFocusFallback={returnFocusFallback}
      className={`m-auto max-h-[min(88dvh,850px)] w-[calc(100%-2rem)] ${size === "wide" ? "max-w-4xl" : size === "compact" ? "max-w-lg" : "max-w-2xl"} overflow-y-auto rounded-2xl border bg-white p-0 text-slate-900 backdrop:bg-slate-950/40 ${warning ? "warning-surface" : "border-slate-200 shadow-2xl"}`}
    >
      {(busy) => (
        <>
          <div
            className={`sticky top-0 z-10 flex flex-wrap items-center justify-between gap-4 border-b border-slate-200 bg-white py-4 ${size === "wide" ? "px-4 sm:px-6" : size === "compact" ? "px-6" : "px-5"}`}
          >
            {/* Long names and enlarged text may wrap without pushing Close out of reach. */}
            <h2
              id={titleId}
              className="section-title min-w-0 flex-1 basis-48 [overflow-wrap:anywhere]"
            >
              {title}
            </h2>
            <button
              type="button"
              data-dialog-autofocus
              className="btn-secondary btn-sm ml-auto min-h-11 shrink-0 lg:min-h-8"
              onClick={onClose}
              disabled={busy}
            >
              {t("close")}
            </button>
          </div>
          {/* Contain sticky table/action layers below the header. Equal z-indices
              otherwise let later body descendants paint over Close at deep scroll. */}
          <div
            className={`relative z-0 space-y-4 ${size === "wide" ? "p-4 sm:p-6" : size === "compact" ? "px-6 py-5" : "p-5"}`}
          >
            {children}
          </div>
        </>
      )}
    </NativeDialog>
  );
}
