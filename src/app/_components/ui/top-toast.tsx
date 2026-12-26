"use client";

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import * as nextIntl from "next-intl";
import { localizeAccountError } from "~/lib/account-error-message";
import { useIdentityChecking } from "../identity-curtain";

export type ToastTone = "success" | "error" | "warning" | "info" | "accent";

export const DEFAULT_AUTO_DISMISS_MS = 4000;
export const DEFAULT_ERROR_AUTO_DISMISS_MS = 6500;
const EXIT_ANIMATION_MS = 200;

const DISMISS_NOTIFICATION_LABELS: Record<string, string> = {
  en: "Dismiss notification",
  zh: "关闭通知",
  es: "Descartar notificación",
  fr: "Fermer la notification",
  de: "Benachrichtigung schließen",
  ja: "通知を閉じる",
  ko: "알림 닫기",
  el: "Απόρριψη ειδοποίησης",
};

const readToastLocale: () => string = (() => {
  try {
    return typeof nextIntl.useLocale === "function"
      ? nextIntl.useLocale
      : () => "en";
  } catch {
    return () => "en";
  }
})();

function useSafeToastLocale(): string {
  try {
    return readToastLocale();
  } catch {
    return "en";
  }
}

export function useToastDismissLabel(): string {
  const locale = useSafeToastLocale();
  const primary = locale.trim().toLowerCase().split(/[-_]/)[0] ?? "en";
  return DISMISS_NOTIFICATION_LABELS[primary] ?? DISMISS_NOTIFICATION_LABELS.en!;
}

/* ---------------------------------------------------------------------------
 * Shared top-layer viewport registry.
 * Allows declarative <StatusToast> instances anywhere in the React tree to
 * portal into the single top-center popover viewport while keeping isolated
 * unit tests (without <NotificationViewport>) rendering cleanly in-place.
 * ------------------------------------------------------------------------- */
type ViewportListener = () => void;

let activeStackElement: HTMLDivElement | null = null;
let promoteViewportCallback: (() => void) | null = null;
const mountedViewports: Array<{
  stack: HTMLDivElement;
  promote: () => void;
}> = [];
const viewportListeners = new Set<ViewportListener>();

// Track component-level <StatusToast> entries currently shown in the shared
// viewport so generic global "Changes saved" notices do not duplicate a
// specific component confirmation emitted for the same save.
const activeSpecificSuccessIds = new Set<symbol>();
let lastSpecificSuccessAt = 0;
const specificSuccessListeners = new Set<ViewportListener>();

function emitViewportChange() {
  for (const listener of viewportListeners) listener();
}

function emitSpecificSuccessChange() {
  for (const listener of specificSuccessListeners) listener();
}

function subscribeViewportStack(listener: ViewportListener) {
  viewportListeners.add(listener);
  return () => {
    viewportListeners.delete(listener);
  };
}

function getViewportStackSnapshot(): HTMLDivElement | null {
  return activeStackElement;
}

function getServerViewportStackSnapshot(): HTMLDivElement | null {
  return null;
}

/** Subscribe to the currently mounted `<NotificationViewport>` stack element. */
export function useNotificationViewportStack(): HTMLDivElement | null {
  return useSyncExternalStore(
    subscribeViewportStack,
    getViewportStackSnapshot,
    getServerViewportStackSnapshot,
  );
}

/** Subscribe to notifications when a specific component success toast mounts inside the shared viewport. */
export function subscribeSpecificSuccessMount(listener: ViewportListener) {
  specificSuccessListeners.add(listener);
  return () => {
    specificSuccessListeners.delete(listener);
  };
}

/** Returns true if a specific component success toast mounted very recently or is currently active. */
export function hasRecentSpecificSuccessToast(windowMs = 250): boolean {
  if (activeStackElement === null) return false;
  return (
    activeSpecificSuccessIds.size > 0 ||
    Date.now() - lastSpecificSuccessAt < windowMs
  );
}

/** Promote the shared top-layer notification viewport above open modal <dialog> elements. */
export function promoteTopNotifications() {
  promoteViewportCallback?.();
}

function supportsPopoverApi(
  element: HTMLElement | null,
): element is HTMLElement & {
  showPopover: () => void;
  hidePopover: () => void;
} {
  return (
    element !== null &&
    typeof (element as { showPopover?: unknown }).showPopover === "function" &&
    typeof (element as { hidePopover?: unknown }).hidePopover === "function"
  );
}

/** One bounded top-center top-layer viewport prevents saved, error, and approval
 * popups from overlapping each other or falling behind modal <dialog> backdrops. */
export function NotificationViewport({
  children,
}: {
  children?: ReactNode;
}) {
  const viewportRef = useRef<HTMLDivElement>(null);
  const stackRef = useRef<HTMLDivElement>(null);
  const checkingIdentity = useIdentityChecking();

  const syncTopLayer = useCallback((repromote = false) => {
    const viewport = viewportRef.current;
    const stack = stackRef.current;
    if (!viewport || !stack || !supportsPopoverApi(viewport)) return;
    if (!viewport.hasAttribute("popover")) {
      viewport.setAttribute("popover", "manual");
    }
    const hasContent = stack.childElementCount > 0;
    try {
      const isOpen = viewport.matches(":popover-open");
      if (hasContent) {
        if (repromote && isOpen) {
          viewport.hidePopover();
        }
        if (!viewport.matches(":popover-open")) {
          viewport.showPopover();
        }
      } else if (isOpen) {
        viewport.hidePopover();
      }
    } catch {
      // Ignore synthetic/detached DOM exceptions during teardown.
    }
  }, []);

  useLayoutEffect(() => {
    const stack = stackRef.current;
    const viewport = viewportRef.current;
    if (!stack || !viewport) return;
    if (supportsPopoverApi(viewport) && !viewport.hasAttribute("popover")) {
      viewport.setAttribute("popover", "manual");
    }
    const entry = { stack, promote: () => syncTopLayer(true) };
    mountedViewports.push(entry);
    activeStackElement = stack;
    promoteViewportCallback = entry.promote;
    emitViewportChange();
    syncTopLayer(true);

    const observer = new MutationObserver((mutations) => {
      const addedNodes = mutations.some((mutation) => mutation.addedNodes.length > 0);
      const hasOpenModal =
        addedNodes && document.querySelector("dialog[open]") !== null;
      syncTopLayer(hasOpenModal);
    });
    observer.observe(stack, { childList: true });

    return () => {
      observer.disconnect();
      const entryIndex = mountedViewports.lastIndexOf(entry);
      if (entryIndex >= 0) mountedViewports.splice(entryIndex, 1);
      const previous = mountedViewports[mountedViewports.length - 1] ?? null;
      if (activeStackElement === stack) {
        activeStackElement = previous?.stack ?? null;
        promoteViewportCallback = previous?.promote ?? null;
        emitViewportChange();
      }
      if (supportsPopoverApi(viewport)) {
        try {
          if (viewport.matches(":popover-open")) viewport.hidePopover();
        } catch {
          // Ignore teardown errors.
        }
      }
    };
  }, [syncTopLayer]);

  return (
    <div
      ref={viewportRef}
      data-toast-viewport=""
      data-identity-checking={checkingIdentity ? "" : undefined}
      aria-hidden={checkingIdentity || undefined}
      style={checkingIdentity ? { visibility: "hidden" } : undefined}
      className="toast-viewport no-print"
    >
      <div
        ref={stackRef}
        data-toast-stack=""
        className="scrollbar-hidden mx-auto flex max-h-[min(70dvh,32rem)] w-full max-w-lg flex-col items-center gap-2 overflow-y-auto px-3 pt-3 pb-4 sm:pt-4"
      >
        {children}
      </div>
    </div>
  );
}

function ToneIcon({ tone }: { tone: ToastTone }) {
  const badgeClasses: Record<ToastTone, string> = {
    success: "bg-green-700 text-white shadow-xs",
    error: "bg-red-600 text-white shadow-xs",
    warning: "bg-amber-700 text-white shadow-xs",
    info: "bg-slate-600 text-white shadow-xs",
    accent: "bg-[color:var(--action-background)] text-white shadow-xs",
  };
  return (
    <span
      aria-hidden="true"
      className={`grid h-[22px] w-[22px] shrink-0 place-items-center rounded-full ${badgeClasses[tone]}`}
    >
      {tone === "success" ? (
        <svg
          width="12"
          height="12"
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          strokeWidth="2.6"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="M3.25 8.5 6.5 11.75 12.75 4.5" />
        </svg>
      ) : tone === "error" ? (
        <svg
          width="12"
          height="12"
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          strokeWidth="2.4"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="M8 4.25v4.25M8 11.5h.01" />
        </svg>
      ) : tone === "warning" ? (
        <svg
          width="12"
          height="12"
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          strokeWidth="2.2"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <circle cx="8" cy="8" r="5.5" />
          <path d="M8 5v3l2 1.25" />
        </svg>
      ) : (
        <svg
          width="12"
          height="12"
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          strokeWidth="2.3"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="M8 7.25v4M8 4.75h.01" />
        </svg>
      )}
    </span>
  );
}

function DismissIcon() {
  return (
    <svg
      aria-hidden="true"
      width="13"
      height="13"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.9"
      strokeLinecap="round"
    >
      <path d="M4.5 4.5 11.5 11.5M11.5 4.5 4.5 11.5" />
    </svg>
  );
}

export type ToastCardProps = {
  id?: string;
  tone?: ToastTone;
  role?: "status" | "alert";
  title?: ReactNode;
  children?: ReactNode;
  action?: ReactNode;
  /** Compact pill-like width for concise single-line confirmations without body or actions. */
  compact?: boolean;
  /** Milliseconds before automatically fading out. Pass null/0 to keep visible until dismissed. */
  autoDismissMs?: number | null;
  dismissible?: boolean;
  dismissLabel?: string;
  onDismiss?: () => void;
};

/** Visual notification card shared by global save/approval popups and declarative <StatusToast>. */
export function ToastCard({
  id,
  tone = "info",
  role,
  title,
  children,
  action,
  compact = false,
  autoDismissMs = null,
  dismissible = true,
  dismissLabel,
  onDismiss,
}: ToastCardProps) {
  const defaultDismissLabel = useToastDismissLabel();
  const resolvedDismissLabel = dismissLabel ?? defaultDismissLabel;
  const [paused, setPaused] = useState(false);
  const [exitingForMs, setExitingForMs] = useState<number | null>(null);
  const onDismissRef = useRef(onDismiss);
  useLayoutEffect(() => {
    onDismissRef.current = onDismiss;
  }, [onDismiss]);

  const effectiveAutoDismissMs =
    typeof autoDismissMs === "number" && autoDismissMs > 0
      ? autoDismissMs
      : null;
  const exiting =
    effectiveAutoDismissMs !== null && exitingForMs === effectiveAutoDismissMs;
  const remainingRef = useRef<number>(effectiveAutoDismissMs ?? 0);
  const startedAtRef = useRef<number>(0);

  useEffect(() => {
    remainingRef.current = effectiveAutoDismissMs ?? 0;
  }, [effectiveAutoDismissMs]);

  useEffect(() => {
    if (effectiveAutoDismissMs === null || paused) return;
    const wait = Math.max(0, remainingRef.current);
    startedAtRef.current = Date.now();
    // Schedule exit fade and final removal together so both real browsers (which
    // re-render between 4000ms and 4200ms) and fake-timer tests settle cleanly.
    const fadeTimer = window.setTimeout(() => {
      remainingRef.current = 0;
      setExitingForMs(effectiveAutoDismissMs);
    }, wait);
    const removeTimer = window.setTimeout(() => {
      remainingRef.current = 0;
      onDismissRef.current?.();
    }, wait + EXIT_ANIMATION_MS);
    return () => {
      window.clearTimeout(fadeTimer);
      window.clearTimeout(removeTimer);
      const elapsed = Date.now() - startedAtRef.current;
      remainingRef.current = Math.max(0, remainingRef.current - elapsed);
    };
  }, [effectiveAutoDismissMs, paused]);

  const toneClass: Record<ToastTone, string> = {
    success: "toast-tone-success",
    error: "toast-tone-error",
    warning: "toast-tone-warning",
    info: "toast-tone-info",
    accent: "toast-tone-accent",
  };
  const titleColor: Record<ToastTone, string> = {
    success: "text-slate-900",
    error: "text-red-900",
    warning: "text-amber-900",
    info: "text-slate-900",
    accent: "text-accent-900",
  };
  const progressTrackColor: Record<ToastTone, string> = {
    success: "bg-green-600/12",
    error: "bg-red-600/12",
    warning: "bg-amber-600/12",
    info: "bg-slate-600/12",
    accent: "bg-accent-600/12",
  };
  const progressBarColor: Record<ToastTone, string> = {
    success: "bg-green-600",
    error: "bg-red-600",
    warning: "bg-amber-600",
    info: "bg-slate-600",
    accent: "bg-accent-600",
  };

  return (
    <aside
      id={id}
      role={role}
      data-toast-tone={tone}
      data-paused={paused ? "true" : undefined}
      data-exiting={exiting ? "true" : undefined}
      onMouseEnter={() => {
        if (effectiveAutoDismissMs !== null && !exiting) setPaused(true);
      }}
      onMouseLeave={() => {
        if (effectiveAutoDismissMs !== null && !exiting) setPaused(false);
      }}
      onFocus={() => {
        if (effectiveAutoDismissMs !== null && !exiting) setPaused(true);
      }}
      onBlur={(event) => {
        if (
          effectiveAutoDismissMs !== null &&
          !exiting &&
          !event.currentTarget.contains(event.relatedTarget)
        ) {
          setPaused(false);
        }
      }}
      className={`toast-card ${toneClass[tone]} ${
        compact
          ? "flex w-fit max-w-full items-center gap-2.5 py-1.5 ps-3 pe-1.5 lg:py-2 lg:pe-2"
          : "flex w-full max-w-md items-start gap-2.5 py-2.5 ps-3 pe-2"
      }`}
    >
      <div className={compact ? "" : "mt-0.5"}>
        <ToneIcon tone={tone} />
      </div>
      <div className="min-w-0 flex-1 wrap-anywhere">
        {title ? (
          <strong
            className={`block text-[13.5px] leading-snug font-semibold tracking-[-0.005em] ${titleColor[tone]}`}
          >
            {title}
          </strong>
        ) : null}
        {children !== undefined && children !== null && children !== false ? (
          <div
            className={
              title
                ? "mt-0.5 text-[13px] leading-relaxed text-slate-600"
                : `text-[13.5px] leading-snug font-medium ${titleColor[tone]}`
            }
          >
            {children}
          </div>
        ) : null}
        {action ? (
          <div className="mt-2 flex max-w-full min-w-0 flex-wrap items-center gap-2 [&_a]:max-w-full [&_a]:whitespace-normal [&_button]:max-w-full [&_button]:whitespace-normal">
            {action}
          </div>
        ) : null}
      </div>
      {dismissible && onDismiss ? (
        <button
          type="button"
          aria-label={resolvedDismissLabel}
          onClick={() => onDismissRef.current?.()}
          className={`focus-visible:ring-accent-500 inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center rounded-lg text-slate-500 transition-colors hover:bg-slate-900/5 hover:text-slate-900 focus-visible:ring-2 focus-visible:ring-offset-1 focus-visible:outline-hidden lg:min-h-7 lg:min-w-7 ${
            compact ? "" : "-mt-1"
          }`}
        >
          <DismissIcon />
        </button>
      ) : null}
      {effectiveAutoDismissMs !== null ? (
        <div
          aria-hidden="true"
          className={`toast-progress-track ${progressTrackColor[tone]}`}
        >
          <div
            className={`toast-progress-bar ${progressBarColor[tone]}`}
            style={
              {
                "--toast-duration": `${effectiveAutoDismissMs}ms`,
              } as CSSProperties
            }
          />
        </div>
      ) : null}
    </aside>
  );
}

/** Declarative top-floating status/error popup.
 * Portals into the global top-layer <NotificationViewport> when mounted (so it floats
 * smoothly from the top above headers and modal <dialog> elements without layout shift),
 * and renders cleanly in-place in isolated unit tests without a viewport. */
export function StatusToast({
  id,
  tone = "success",
  title,
  announcement,
  children,
  action,
  compact,
  autoDismiss,
  autoDismissMs,
  onDismiss,
}: {
  id?: string;
  tone?: ToastTone;
  title?: ReactNode;
  announcement?: "alert" | "status" | "none";
  children: ReactNode;
  action?: ReactNode;
  compact?: boolean;
  /** Defaults to true for transient success and error notices without recovery actions. */
  autoDismiss?: boolean;
  autoDismissMs?: number;
  onDismiss?: () => void;
}) {
  const stack = useNotificationViewportStack();
  const [dismissedSignature, setDismissedSignature] = useState<string | null>(
    null,
  );

  const locale = useSafeToastLocale();
  const resolvedChildren =
    tone === "error" && typeof children === "string"
      ? localizeAccountError(children, locale)
      : children;

  // Scope dismissal to the current message signature so a subsequent save or
  // new error message re-presents cleanly even if the caller reuses the slot.
  const messageSignature =
    typeof resolvedChildren === "string" || typeof resolvedChildren === "number"
      ? `${tone}:${typeof title === "string" || typeof title === "number" ? String(title) : ""}:${String(resolvedChildren)}`
      : `${tone}:${typeof title === "string" || typeof title === "number" ? String(title) : ""}`;
  const dismissed = dismissedSignature === messageSignature;

  const shouldAutoDismiss =
    autoDismiss ?? ((tone === "success" || tone === "error") && !action);
  const resolvedAutoDismissMs =
    autoDismissMs ??
    (tone === "error"
      ? DEFAULT_ERROR_AUTO_DISMISS_MS
      : DEFAULT_AUTO_DISMISS_MS);
  const resolvedRole =
    announcement === "none"
      ? undefined
      : (announcement ??
        (tone === "error"
          ? "alert"
          : tone === "success"
            ? "status"
            : undefined));
  const resolvedCompact =
    compact ?? (!title && !action && tone === "success");

  // Register active specific success popups inside the shared viewport so
  // global SaveNotifications does not show a duplicate generic "Changes saved".
  useLayoutEffect(() => {
    if (dismissed || !stack) return;
    promoteTopNotifications();
    if (tone !== "success") return;
    const token = Symbol("status-toast");
    activeSpecificSuccessIds.add(token);
    lastSpecificSuccessAt = Date.now();
    emitSpecificSuccessChange();
    return () => {
      activeSpecificSuccessIds.delete(token);
    };
  }, [dismissed, stack, tone, messageSignature]);

  const handleDismiss = useCallback(() => {
    setDismissedSignature(messageSignature);
    onDismiss?.();
  }, [messageSignature, onDismiss]);

  if (dismissed) return null;

  const showDismissButton = Boolean(stack ?? onDismiss);

  const card = (
    <ToastCard
      key={messageSignature}
      id={id}
      tone={tone}
      role={resolvedRole}
      title={title}
      action={action}
      compact={resolvedCompact}
      autoDismissMs={shouldAutoDismiss ? resolvedAutoDismissMs : null}
      dismissible={showDismissButton}
      onDismiss={handleDismiss}
    >
      {resolvedChildren}
    </ToastCard>
  );

  return stack ? createPortal(card, stack) : card;
}
