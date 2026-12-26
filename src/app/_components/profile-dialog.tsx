"use client";

import { useEffect, useId, useRef, type ReactNode } from "react";
import { useTranslations } from "next-intl";
import { NativeDialog, type DirtyCloseConfirmConfig } from "./ui/modal";
import {
  ScrollCueContainer,
  useScrollCueMetricsHub,
  type ScrollCueMetrics,
} from "./ui/scroll-cue-container";

const OVERFLOW_THRESHOLD_PX = 2;
const MIN_RESTING_RATIO = 0.08;
const MAX_UNFINISHED_RATIO = 0.96;

/**
 * Quiet reading-depth hairline along the bottom edge of a sticky dialog header.
 *
 * Hidden when the dialog fits without scrolling (`maxScroll <= 2`), immediately
 * visible at rest when overflowing (showing the visible viewport fraction so
 * below-the-fold content is unmistakable before the first scroll), and smoothly
 * fills to 100% as the user reaches the end.
 */
export function DialogHeaderProgress() {
  const trackRef = useRef<HTMLDivElement>(null);
  const barRef = useRef<HTMLDivElement>(null);
  const metricsHub = useScrollCueMetricsHub();

  useEffect(() => {
    const track = trackRef.current;
    const bar = barRef.current;
    if (!track || !bar) return;

    let lastOpacity: string | null = null;
    let lastTransform: string | null = null;
    let lastOverflow: string | null = null;
    let lastProgress: string | null = null;

    const applyMetrics = ({
      scrollTop: rawScrollTop,
      scrollHeight,
      clientHeight,
    }: ScrollCueMetrics) => {
      const maxScroll = Math.max(0, scrollHeight - clientHeight);
      const overflowing = clientHeight > 0 && maxScroll > OVERFLOW_THRESHOLD_PX;
      let nextOpacity = "0";
      let nextTransform = "scaleX(0)";
      let nextOverflow = "false";
      let nextProgress = "0";
      if (overflowing) {
        const scrollTop = Math.max(0, rawScrollTop);
        const atBottom = scrollTop >= maxScroll - OVERFLOW_THRESHOLD_PX;
        const visibleRatio =
          scrollHeight > 0 ? (scrollTop + clientHeight) / scrollHeight : 0;
        const ratio = atBottom
          ? 1
          : Math.min(
              MAX_UNFINISHED_RATIO,
              Math.max(MIN_RESTING_RATIO, visibleRatio),
            );
        nextOpacity = "1";
        nextTransform = `scaleX(${ratio.toFixed(4)})`;
        nextOverflow = "true";
        nextProgress = String(Math.round(ratio * 100));
      }
      if (lastOpacity !== nextOpacity) {
        track.style.opacity = nextOpacity;
        lastOpacity = nextOpacity;
      }
      if (lastTransform !== nextTransform) {
        bar.style.transform = nextTransform;
        lastTransform = nextTransform;
      }
      if (lastOverflow !== nextOverflow) {
        track.dataset.overflow = nextOverflow;
        lastOverflow = nextOverflow;
      }
      if (lastProgress !== nextProgress) {
        track.dataset.progress = nextProgress;
        lastProgress = nextProgress;
      }
    };

    // Inside ScrollCueContainer, reuse its single observer + rAF measurement loop.
    if (metricsHub) {
      return metricsHub.subscribe(applyMetrics);
    }

    // Standalone fallback when rendered directly inside a <dialog> without ScrollCueContainer.
    const scroller = track.closest<HTMLElement>(
      "[data-scroll-viewport], dialog",
    );
    if (!scroller) return;

    let frame: number | null = null;
    const sync = () => {
      applyMetrics({
        scrollTop: scroller.scrollTop,
        scrollHeight: scroller.scrollHeight,
        clientHeight: scroller.clientHeight,
      });
    };
    const schedule = () => {
      if (frame !== null) return;
      frame = requestAnimationFrame(() => {
        frame = null;
        sync();
      });
    };

    sync();
    scroller.addEventListener("scroll", schedule, { passive: true });
    window.addEventListener("resize", schedule, { passive: true });
    const observedChildren = new Set<Element>();
    const resizeObserver =
      typeof ResizeObserver === "undefined"
        ? null
        : new ResizeObserver(schedule);
    resizeObserver?.observe(scroller);
    const reconcileChildren = () => {
      if (!resizeObserver) return;
      const current = new Set(Array.from(scroller.children));
      for (const child of Array.from(observedChildren)) {
        if (!current.has(child)) {
          resizeObserver.unobserve(child);
          observedChildren.delete(child);
        }
      }
      for (const child of current) {
        if (!observedChildren.has(child)) {
          observedChildren.add(child);
          resizeObserver.observe(child);
        }
      }
    };
    reconcileChildren();
    const mutationObserver =
      typeof MutationObserver === "undefined"
        ? null
        : new MutationObserver(() => {
            reconcileChildren();
            schedule();
          });
    mutationObserver?.observe(scroller, { childList: true });
    const enclosingDialog = scroller.closest("dialog");
    const dialogOpenObserver =
      enclosingDialog && typeof MutationObserver !== "undefined"
        ? new MutationObserver(() => {
            if (enclosingDialog.hasAttribute("open")) {
              if (frame !== null) {
                cancelAnimationFrame(frame);
                frame = null;
              }
              sync();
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
      scroller.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
      resizeObserver?.disconnect();
      observedChildren.clear();
      mutationObserver?.disconnect();
      dialogOpenObserver?.disconnect();
      if (frame !== null) cancelAnimationFrame(frame);
    };
  }, [metricsHub]);

  return (
    <div
      ref={trackRef}
      aria-hidden="true"
      data-dialog-scroll-progress=""
      data-overflow="false"
      data-progress="0"
      className="pointer-events-none absolute inset-x-0 -bottom-px h-[1.5px] overflow-hidden opacity-0 transition-opacity duration-150 ease-out"
    >
      <div
        ref={barRef}
        data-dialog-scroll-bar=""
        className="h-full w-full origin-left [transform:scaleX(0)] bg-slate-500/80 will-change-transform forced-colors:bg-[Highlight] rtl:origin-right"
      />
    </div>
  );
}

/** Long profile surfaces share keyboard/pending behavior while keeping their wide
 * layout and visible Close header. Each independent child form owns its draft. */
export function ProfileDialog({
  title,
  onClose,
  onRequestClose,
  confirmDirtyClose,
  children,
  size = "default",
  pending = false,
  tone = "default",
  returnFocusFallback,
}: {
  title: string;
  onClose: () => void;
  /** Optional single close-request path shared by Escape, backdrop, and the visible Close button. */
  onRequestClose?: () => void;
  /** Optional destructive-exit dirty confirmation; omit when closing retains drafts. */
  confirmDirtyClose?: DirtyCloseConfirmConfig;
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
  const headerRef = useRef<HTMLDivElement>(null);
  const warning = tone === "warning";
  return (
    <NativeDialog
      labelledBy={titleId}
      busy={pending}
      tone={tone}
      onClose={onClose}
      onRequestClose={onRequestClose}
      confirmDirtyClose={confirmDirtyClose}
      returnFocusFallback={returnFocusFallback}
      className={`m-auto max-h-[min(88dvh,850px)] w-[calc(100%-2rem)] ${size === "wide" ? "max-w-4xl" : size === "compact" ? "max-w-lg" : "max-w-2xl"} overflow-hidden rounded-2xl border bg-white p-0 text-slate-900 backdrop:bg-slate-950/40 open:flex open:flex-col ${warning ? "warning-surface" : "border-slate-200 shadow-2xl"}`}
    >
      {(busy, requestClose) => (
        <ScrollCueContainer
          showTopFade={false}
          fadeSize="md"
          railEndClassName="end-1"
          topInsetRef={headerRef}
          className="min-h-0 flex-1 max-h-[calc(min(88dvh,850px)-2px)]"
          scrollClassName="max-h-[calc(min(88dvh,850px)-2px)] scroll-pt-20 scroll-pb-9"
        >
          <div
            ref={headerRef}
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
              onClick={requestClose}
              disabled={busy}
            >
              {t("close")}
            </button>
            <DialogHeaderProgress />
          </div>
          {/* Contain sticky table/action layers below the header. Equal z-indices
              otherwise let later body descendants paint over Close at deep scroll. */}
          <div
            className={`relative z-0 space-y-4 ${size === "wide" ? "p-4 sm:p-6" : size === "compact" ? "px-6 py-5" : "p-5"}`}
          >
            {children}
          </div>
        </ScrollCueContainer>
      )}
    </NativeDialog>
  );
}
