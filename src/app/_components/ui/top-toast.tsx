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
import { errorRecoveryKey } from "~/lib/client-error-message";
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

const NETWORK_ERROR_LABELS: Record<string, string> = {
  en: "Could not reach the server. Check your connection and try again.",
  zh: "无法连接到服务器，请检查网络连接后重试。",
  es: "No se pudo conectar con el servidor. Comprueba tu conexión e inténtalo de nuevo.",
  fr: "Impossible de joindre le serveur. Vérifiez votre connexion et réessayez.",
  de: "Der Server konnte nicht erreicht werden. Prüfen Sie Ihre Verbindung und versuchen Sie es erneut.",
  ja: "サーバーに接続できませんでした。接続を確認してからもう一度お試しください。",
  ko: "서버에 연결할 수 없습니다. 연결 상태를 확인한 후 다시 시도하세요.",
  el: "Δεν ήταν δυνατή η σύνδεση με τον διακομιστή. Ελέγξτε τη σύνδεσή σας και προσπαθήστε ξανά.",
};

type OptionalTranslator = {
  (key: string): string;
  has?: (key: string) => boolean;
};

const readErrorRecoveryTranslations: () => OptionalTranslator | null = (() => {
  try {
    return typeof nextIntl.useTranslations === "function"
      ? () => nextIntl.useTranslations("errorRecovery")
      : () => null;
  } catch {
    return () => null;
  }
})();

function isToastNetworkErrorMessage(message: string): boolean {
  const trimmed = message.trim();
  if (!trimmed) return false;
  if (/^offline$/i.test(trimmed)) return true;
  if (/\breload\s+failed\b/i.test(trimmed)) return false;
  return errorRecoveryKey({ message: trimmed }) === "errorRecovery.network";
}

function useSafeToastNetworkError(locale: string): string {
  try {
    const t = readErrorRecoveryTranslations();
    if (t && (typeof t.has !== "function" || t.has("network"))) {
      const value = t("network");
      if (value && value !== "network" && value !== "errorRecovery.network") {
        return value;
      }
    }
  } catch {
    // Provider-less tests fall back to NETWORK_ERROR_LABELS.
  }
  const primary = locale.trim().toLowerCase().split(/[-_]/)[0] ?? "en";
  return NETWORK_ERROR_LABELS[primary] ?? NETWORK_ERROR_LABELS.en!;
}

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
 * Shared top-layer viewport & modal toast host registry.
 *
 * Maintains ONE stable dedicated DOM toast host (`viewportEl` + `stackEl`)
 * moved imperatively between `document.body` and the topmost open modal
 * `<dialog>` (HTML §6.3.1). Because `stackEl` never changes identity across
 * reparenting, portaled `<StatusToast>`, `<SaveNotifications>`, and
 * `<ApprovalNotice>` cards stay interactive over `showModal()` dialogs and
 * NEVER remount or lose timers, dismissal signatures, or queue state.
 * ------------------------------------------------------------------------- */
type ViewportListener = () => void;
type ModalToastHostEntry = {
  dialog: HTMLDialogElement;
  dismissible: boolean;
};

let activeViewportElement: HTMLDivElement | null = null;
let activeStackElement: HTMLDivElement | null = null;
let syncViewportTopLayerCallback: ((repromote?: boolean) => void) | null = null;
let viewportIsTopMost = false;
let viewportTopMostForDialog: Element | null = null;
const mountedViewports: Array<{
  viewport: HTMLDivElement;
  stack: HTMLDivElement;
  syncTopLayer: (repromote?: boolean) => void;
}> = [];
const viewportListeners = new Set<ViewportListener>();

const modalDialogStack: ModalToastHostEntry[] = [];
let mandatoryGateActive = false;
const mandatoryGateListeners = new Set<ViewportListener>();

// Last focused control outside the toast viewport so keyboard Dismiss returns
// focus cleanly within the current layer when no remaining toast exists.
let lastFocusBeforeToast: HTMLElement | null = null;

// Track component-level <StatusToast> entries currently shown in the shared
// viewport so generic global "Changes saved" / "Could not save changes" notices
// do not duplicate a specific component confirmation or error for the same save.
const activeSpecificSuccessIds = new Set<symbol>();
let lastSpecificSuccessAt = 0;
const specificSuccessListeners = new Set<ViewportListener>();

export type SpecificErrorIdentity = {
  /** Explicit operation/submission or raw error code key when known. */
  key?: string | null;
  /** Optional single raw error message alias (merged with `messages`). */
  rawMessage?: string | null;
  /** Raw and/or localized error messages representing this toast. */
  messages?: readonly (string | null | undefined)[];
};

type NormalizedSpecificError = {
  key: string | null;
  messages: Set<string>;
};

type SpecificErrorListener = (identity: SpecificErrorIdentity) => void;

export function normalizeErrorToastIdentity(
  value: string | null | undefined,
): string | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim().replace(/\s+/g, " ").toLowerCase();
  return normalized.length > 0 ? normalized : null;
}

function normalizeSpecificErrorIdentity(
  identity: SpecificErrorIdentity,
): NormalizedSpecificError {
  const key = normalizeErrorToastIdentity(identity.key);
  const messages = new Set<string>();
  const raw = normalizeErrorToastIdentity(identity.rawMessage);
  if (raw) messages.add(raw);
  for (const message of identity.messages ?? []) {
    const normalized = normalizeErrorToastIdentity(message);
    if (normalized) messages.add(normalized);
  }
  return { key, messages };
}

function normalizedSpecificErrorIdentitiesMatch(
  normA: NormalizedSpecificError,
  normB: NormalizedSpecificError,
): boolean {
  if (normA.key && normB.key) {
    return normA.key === normB.key;
  }
  for (const message of normA.messages) {
    if (normB.messages.has(message)) return true;
  }
  return false;
}

export function specificErrorIdentitiesMatch(
  a: SpecificErrorIdentity,
  b: SpecificErrorIdentity,
): boolean {
  return normalizedSpecificErrorIdentitiesMatch(
    normalizeSpecificErrorIdentity(a),
    normalizeSpecificErrorIdentity(b),
  );
}

const activeSpecificErrors = new Map<symbol, NormalizedSpecificError>();
const specificErrorListeners = new Set<SpecificErrorListener>();

function emitViewportChange() {
  for (const listener of viewportListeners) listener();
}

function emitMandatoryGateChange() {
  for (const listener of mandatoryGateListeners) listener();
}

function emitSpecificSuccessChange() {
  for (const listener of specificSuccessListeners) listener();
}

function emitSpecificErrorChange(identity: SpecificErrorIdentity) {
  for (const listener of specificErrorListeners) listener(identity);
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

/** Subscribe to the single stable `[data-toast-stack]` DOM host element. */
export function useNotificationStack(): HTMLDivElement | null {
  return useSyncExternalStore(
    subscribeViewportStack,
    getViewportStackSnapshot,
    getServerViewportStackSnapshot,
  );
}

/** Backwards-compatible alias for subscribing to the mounted toast stack host. */
export const useNotificationViewportStack = useNotificationStack;

function subscribeMandatoryGate(listener: ViewportListener) {
  mandatoryGateListeners.add(listener);
  return () => {
    mandatoryGateListeners.delete(listener);
  };
}

function getMandatoryGateSnapshot(): boolean {
  return mandatoryGateActive;
}

function getServerMandatoryGateSnapshot(): boolean {
  return false;
}

/** Returns true while the topmost open modal dialog is a `dismissible={false}` mandatory gate. */
export function useMandatoryGateActive(): boolean {
  return useSyncExternalStore(
    subscribeMandatoryGate,
    getMandatoryGateSnapshot,
    getServerMandatoryGateSnapshot,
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

/** Subscribe to notifications when a specific component error toast mounts inside the shared viewport. */
export function subscribeSpecificErrorMount(listener: SpecificErrorListener) {
  specificErrorListeners.add(listener);
  return () => {
    specificErrorListeners.delete(listener);
  };
}

/** Returns true if an active specific component error toast matches the given error identity. */
export function hasMatchingSpecificErrorToast(
  candidate: SpecificErrorIdentity,
): boolean {
  if (activeStackElement === null) return false;
  const normCandidate = normalizeSpecificErrorIdentity(candidate);
  if (!normCandidate.key && normCandidate.messages.size === 0) return false;
  for (const entry of activeSpecificErrors.values()) {
    if (normalizedSpecificErrorIdentitiesMatch(normCandidate, entry)) {
      return true;
    }
  }
  return false;
}

function getTopmostOpenModalEntry(): ModalToastHostEntry | null {
  for (let i = modalDialogStack.length - 1; i >= 0; i--) {
    const entry = modalDialogStack[i]!;
    if (entry.dialog.isConnected && entry.dialog.open) {
      return entry;
    }
    modalDialogStack.splice(i, 1);
  }
  return null;
}

function syncMandatoryGateLinks(
  stack: HTMLDivElement | null,
  blocked: boolean,
) {
  if (!stack) return;
  const links = stack.querySelectorAll<HTMLAnchorElement>("a[href]");
  for (const link of links) {
    if (blocked) {
      if (!link.hasAttribute("data-mandatory-gate-blocked")) {
        const previousTabIndex = link.getAttribute("tabindex");
        if (previousTabIndex !== null) {
          link.setAttribute("data-prev-tabindex", previousTabIndex);
        }
        link.setAttribute("data-mandatory-gate-blocked", "");
        link.setAttribute("aria-disabled", "true");
        link.tabIndex = -1;
      }
    } else if (link.hasAttribute("data-mandatory-gate-blocked")) {
      link.removeAttribute("data-mandatory-gate-blocked");
      link.removeAttribute("aria-disabled");
      const previousTabIndex = link.getAttribute("data-prev-tabindex");
      if (previousTabIndex !== null) {
        link.setAttribute("tabindex", previousTabIndex);
        link.removeAttribute("data-prev-tabindex");
      } else {
        link.removeAttribute("tabindex");
      }
    }
  }
}

function syncToastHostParent(repromote = false) {
  const topEntry = getTopmostOpenModalEntry();
  const nextMandatory = Boolean(topEntry && !topEntry.dismissible);
  if (nextMandatory !== mandatoryGateActive) {
    mandatoryGateActive = nextMandatory;
    emitMandatoryGateChange();
  }

  const viewport = activeViewportElement;
  if (!viewport || typeof document === "undefined") return;

  viewport.toggleAttribute("data-mandatory-gate", nextMandatory);
  syncMandatoryGateLinks(activeStackElement, nextMandatory);

  const desiredParent: HTMLElement = topEntry?.dialog ?? document.body;
  let moved = false;
  if (viewport.parentElement !== desiredParent && desiredParent.isConnected) {
    desiredParent.appendChild(viewport);
    moved = true;
    viewportIsTopMost = false;
  }
  if (repromote || moved) {
    syncViewportTopLayerCallback?.(true);
  } else {
    syncViewportTopLayerCallback?.(false);
  }
}

/** Register an open modal `<dialog>` as the current toast host (moved cleanly back on close). */
export function registerModalToastHost(
  dialog: HTMLDialogElement,
  options?: { dismissible?: boolean; promote?: boolean },
): () => void {
  const dismissible = options?.dismissible ?? true;
  const existingIdx = modalDialogStack.findIndex(
    (entry) => entry.dialog === dialog,
  );
  if (existingIdx !== -1) {
    modalDialogStack.splice(existingIdx, 1);
  }
  modalDialogStack.push({ dialog, dismissible });
  viewportIsTopMost = false;
  if (options?.promote ?? true) {
    syncToastHostParent(true);
  }
  return () => unregisterModalToastHost(dialog);
}

/** Update whether an already-registered open modal `<dialog>` is a mandatory gate. */
export function updateModalToastHost(
  dialog: HTMLDialogElement,
  options: { dismissible: boolean },
) {
  const entry = modalDialogStack.find((item) => item.dialog === dialog);
  if (!entry || entry.dismissible === options.dismissible) return;
  entry.dismissible = options.dismissible;
  syncToastHostParent(false);
}

/** Unregister a closing/unmounting modal `<dialog>` and restore the toast host to the previous dialog or document viewport. */
export function unregisterModalToastHost(dialog: HTMLDialogElement) {
  const idx = modalDialogStack.findIndex((entry) => entry.dialog === dialog);
  if (idx === -1) return;
  modalDialogStack.splice(idx, 1);
  viewportIsTopMost = false;
  syncToastHostParent(true);
}

/** Promote the shared top-layer notification viewport above open modal <dialog> elements. */
export function promoteTopNotifications() {
  syncToastHostParent(true);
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

function isFocusTargetUsable(
  element: HTMLElement | null | undefined,
): element is HTMLElement {
  if (!element?.isConnected) return false;
  if (
    element.matches(':disabled, input[type="hidden"]') ||
    element.closest(
      '[hidden], [inert], [data-exiting="true"], [data-mandatory-gate-blocked], dialog:not([open])',
    )
  ) {
    return false;
  }
  if (
    element.tabIndex < 0 &&
    !element.hasAttribute("tabindex") &&
    !element.isContentEditable
  ) {
    return false;
  }
  for (
    let node: HTMLElement | null = element;
    node;
    node = node.parentElement
  ) {
    const style = getComputedStyle(node);
    if (style.display === "none" || style.visibility === "hidden") return false;
  }
  for (
    let closed = element.closest("details:not([open])");
    closed;
    closed = closed.parentElement?.closest("details:not([open])") ?? null
  ) {
    const directSummary = closed.querySelector(":scope > summary");
    if (!directSummary?.contains(element)) return false;
  }
  return true;
}

function findUsableControlInToast(
  card: HTMLElement,
  blockLinks: boolean,
): HTMLElement | null {
  const controls = Array.from(
    card.querySelectorAll<HTMLElement>(
      'button, a[href], input, select, textarea, [tabindex]:not([tabindex="-1"])',
    ),
  );
  for (const control of controls) {
    if (blockLinks && control.matches("a[href]")) continue;
    if (isFocusTargetUsable(control)) return control;
  }
  return null;
}

function resolveFocusAfterToastDismiss(
  dismissedCard: HTMLElement,
): HTMLElement | null {
  const activeDialog =
    dismissedCard.closest<HTMLDialogElement>("dialog[open]") ??
    getTopmostOpenModalEntry()?.dialog ??
    null;
  const blockLinks =
    (activeDialog?.hasAttribute("data-mandatory-gate") ?? false) ||
    mandatoryGateActive;

  // 1. Next remaining toast in stack (or previous remaining toast if dismissed was last).
  const container =
    dismissedCard.closest<HTMLElement>("[data-toast-stack]") ??
    dismissedCard.parentElement;
  if (container) {
    const cards = Array.from(
      container.querySelectorAll<HTMLElement>(".toast-card"),
    );
    const currentIndex = cards.indexOf(dismissedCard);
    const orderedSiblings =
      currentIndex >= 0
        ? [
            ...cards.slice(currentIndex + 1),
            ...cards.slice(0, currentIndex).reverse(),
          ]
        : cards.filter((card) => card !== dismissedCard);
    for (const sibling of orderedSiblings) {
      if (sibling.getAttribute("data-exiting") === "true") continue;
      const target = findUsableControlInToast(sibling, blockLinks);
      if (target) return target;
    }
  }

  // 2. Previous usable control in the current layer.
  const previous = lastFocusBeforeToast;
  if (previous && isFocusTargetUsable(previous)) {
    const sameLayer = activeDialog
      ? previous.closest("dialog") === activeDialog
      : !previous.closest("dialog");
    if (sameLayer && !previous.closest("[data-toast-viewport]")) {
      return previous;
    }
  }

  // 3. Active dialog safe destination.
  if (activeDialog?.isConnected && activeDialog.open) {
    const autofocusCandidates = Array.from(
      activeDialog.querySelectorAll<HTMLElement>(
        "[data-dialog-autofocus]:not(:disabled)",
      ),
    );
    for (const candidate of autofocusCandidates) {
      if (
        !candidate.closest("[data-toast-viewport]") &&
        candidate.closest("dialog") === activeDialog &&
        isFocusTargetUsable(candidate)
      ) {
        return candidate;
      }
    }
    if (isFocusTargetUsable(activeDialog)) {
      return activeDialog;
    }
  }

  return null;
}

function syncIdentityCurtainOnViewport(
  viewport: HTMLDivElement | null,
  checkingIdentity: boolean,
) {
  if (!viewport) return;
  viewport.toggleAttribute("data-identity-checking", checkingIdentity);
  viewport.inert = checkingIdentity;
  viewport.toggleAttribute("inert", checkingIdentity);
  if (checkingIdentity) {
    viewport.setAttribute("aria-hidden", "true");
    viewport.style.visibility = "hidden";
  } else {
    viewport.removeAttribute("aria-hidden");
    viewport.style.visibility = "";
  }
}

/** One bounded top-center top-layer viewport prevents saved, error, and approval
 * popups from overlapping each other or falling behind modal <dialog> backdrops. */
export function NotificationViewport({
  children,
}: {
  children?: ReactNode;
}) {
  const checkingIdentity = useIdentityChecking();
  const stack = useNotificationStack();
  const viewportRef = useRef<HTMLDivElement | null>(null);

  const syncTopLayer = useCallback(
    (
      viewport: HTMLDivElement | null,
      stack: HTMLDivElement | null,
      repromote = false,
    ) => {
      if (!viewport || !stack || !supportsPopoverApi(viewport)) return;
      if (!viewport.hasAttribute("popover")) {
        viewport.setAttribute("popover", "manual");
      }
      const hasContent = stack.childElementCount > 0;
      try {
        const isOpen = viewport.matches(":popover-open");
        if (hasContent) {
          const currentTopDialog =
            getTopmostOpenModalEntry()?.dialog ??
            Array.from(document.querySelectorAll("dialog[open]")).at(-1) ??
            null;
          const alreadyTopMost =
            viewportIsTopMost && currentTopDialog === viewportTopMostForDialog;
          const focusInsideViewport =
            typeof document !== "undefined" &&
            document.activeElement instanceof Node &&
            viewport.contains(document.activeElement);
          if (repromote && isOpen && !alreadyTopMost && !focusInsideViewport) {
            viewport.hidePopover();
            viewportIsTopMost = false;
          }
          if (!viewport.matches(":popover-open")) {
            viewport.showPopover();
            viewportIsTopMost = true;
            viewportTopMostForDialog = currentTopDialog;
          }
        } else if (isOpen) {
          viewport.hidePopover();
          viewportIsTopMost = false;
          viewportTopMostForDialog = null;
        }
      } catch {
        // Ignore synthetic/detached DOM exceptions during teardown.
      }
    },
    [],
  );

  useLayoutEffect(() => {
    if (typeof document === "undefined") return;
    const viewport = document.createElement("div");
    viewport.setAttribute("data-toast-viewport", "");
    viewport.className = "toast-viewport no-print";
    if (supportsPopoverApi(viewport)) {
      viewport.setAttribute("popover", "manual");
    }
    const stack = document.createElement("div");
    stack.setAttribute("data-toast-stack", "");
    stack.className =
      "scrollbar-hidden mx-auto flex max-h-[min(70dvh,32rem)] w-full max-w-lg flex-col items-center gap-2 overflow-y-auto px-3 pt-3 pb-4 sm:pt-4";
    viewport.appendChild(stack);

    const onClickCapture = (event: MouseEvent) => {
      if (!mandatoryGateActive) return;
      const target = event.target;
      if (target instanceof Element && target.closest("a[href]")) {
        event.preventDefault();
        event.stopPropagation();
      }
    };
    viewport.addEventListener("click", onClickCapture, true);

    const syncEntry = (repromote = false) =>
      syncTopLayer(viewport, stack, repromote);
    const entry = { viewport, stack, syncTopLayer: syncEntry };
    mountedViewports.push(entry);

    viewportRef.current = viewport;
    activeViewportElement = viewport;
    activeStackElement = stack;
    viewportIsTopMost = false;
    viewportTopMostForDialog = null;
    syncViewportTopLayerCallback = syncEntry;
    syncToastHostParent(true);
    emitViewportChange();

    const observer = new MutationObserver((mutations) => {
      syncMandatoryGateLinks(stack, mandatoryGateActive);
      const addedNodes = mutations.some(
        (mutation) => mutation.addedNodes.length > 0,
      );
      const hasOpenModal =
        addedNodes && document.querySelector("dialog[open]") !== null;
      syncTopLayer(viewport, stack, hasOpenModal);
    });
    observer.observe(stack, { childList: true, subtree: true });

    return () => {
      observer.disconnect();
      viewport.removeEventListener("click", onClickCapture, true);
      if (viewportRef.current === viewport) {
        viewportRef.current = null;
      }
      const entryIndex = mountedViewports.lastIndexOf(entry);
      if (entryIndex >= 0) mountedViewports.splice(entryIndex, 1);
      const previous = mountedViewports[mountedViewports.length - 1] ?? null;
      if (activeViewportElement === viewport) {
        activeViewportElement = previous?.viewport ?? null;
      }
      if (activeStackElement === stack) {
        activeStackElement = previous?.stack ?? null;
        syncViewportTopLayerCallback = previous?.syncTopLayer ?? null;
        viewportIsTopMost = false;
        viewportTopMostForDialog = null;
        emitViewportChange();
      }
      if (supportsPopoverApi(viewport)) {
        try {
          if (viewport.matches(":popover-open")) viewport.hidePopover();
        } catch {
          // Ignore teardown errors.
        }
      }
      viewport.remove();
    };
  }, [syncTopLayer]);

  // Synchronize identity-curtain concealment and inertness directly onto the
  // dedicated viewport host regardless of whether it currently lives in
  // document.body or an open modal <dialog>.
  useLayoutEffect(() => {
    syncIdentityCurtainOnViewport(viewportRef.current, checkingIdentity);
  }, [checkingIdentity]);

  if (!stack) return null;
  return createPortal(children, stack);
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
  contentRef?: React.Ref<HTMLDivElement>;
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
  contentRef,
}: ToastCardProps) {
  const defaultDismissLabel = useToastDismissLabel();
  const resolvedDismissLabel = dismissLabel ?? defaultDismissLabel;
  const cardRef = useRef<HTMLElement>(null);
  const [hovered, setHovered] = useState(false);
  const [focusedWithin, setFocusedWithin] = useState(false);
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
  const paused =
    effectiveAutoDismissMs !== null && !exiting && (hovered || focusedWithin);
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

  const handleExplicitDismiss = useCallback(() => {
    const card = cardRef.current;
    const active =
      typeof document !== "undefined" ? document.activeElement : null;
    const ownedFocus = Boolean(card && active && card.contains(active));
    const nextFocusTarget =
      ownedFocus && card ? resolveFocusAfterToastDismiss(card) : null;
    onDismissRef.current?.();
    if (nextFocusTarget && isFocusTargetUsable(nextFocusTarget)) {
      nextFocusTarget.focus();
    }
  }, []);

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
      ref={cardRef}
      id={id}
      role={role}
      data-toast-tone={tone}
      data-paused={paused ? "true" : undefined}
      data-exiting={exiting ? "true" : undefined}
      onMouseEnter={() => {
        if (effectiveAutoDismissMs !== null && !exiting) setHovered(true);
      }}
      onMouseLeave={() => {
        setHovered(false);
      }}
      onFocus={(event) => {
        const from = event.relatedTarget;
        if (
          from instanceof HTMLElement &&
          from !== document.body &&
          from !== document.documentElement &&
          !from.closest("[data-toast-viewport]") &&
          !from.closest(".toast-card")
        ) {
          lastFocusBeforeToast = from;
        }
        if (effectiveAutoDismissMs !== null && !exiting) setFocusedWithin(true);
      }}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) {
          setFocusedWithin(false);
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
            ref={contentRef}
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
          onClick={handleExplicitDismiss}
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
  errorKey,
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
  /** Optional explicit error/operation identity used to scope global error deduplication. */
  errorKey?: string;
  onDismiss?: () => void;
}) {
  const stack = useNotificationStack();
  const contentRef = useRef<HTMLDivElement | null>(null);
  const [dismissedSignature, setDismissedSignature] = useState<string | null>(
    null,
  );

  const locale = useSafeToastLocale();
  const networkCopy = useSafeToastNetworkError(locale);
  const resolvedChildren =
    tone === "error" && typeof children === "string"
      ? isToastNetworkErrorMessage(children)
        ? networkCopy
        : localizeAccountError(children, locale)
      : children;
  const rawStringMessage = typeof children === "string" ? children : null;
  const resolvedStringMessage =
    typeof resolvedChildren === "string" ? resolvedChildren : null;

  // Scope dismissal to the current message signature so a subsequent save or
  // new error message re-presents cleanly even if the caller reuses the slot.
  const messageSignature =
    typeof resolvedChildren === "string" || typeof resolvedChildren === "number"
      ? `${tone}:${errorKey ?? ""}:${typeof title === "string" || typeof title === "number" ? String(title) : ""}:${String(resolvedChildren)}`
      : `${tone}:${errorKey ?? ""}:${typeof title === "string" || typeof title === "number" ? String(title) : ""}`;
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

  // Register active specific success/error popups inside the shared viewport so
  // global SaveNotifications does not show a duplicate generic popup for the same failure.
  useLayoutEffect(() => {
    if (dismissed || !stack) return;
    syncToastHostParent(false);
    if (tone === "success") {
      const token = Symbol("status-toast-success");
      activeSpecificSuccessIds.add(token);
      lastSpecificSuccessAt = Date.now();
      emitSpecificSuccessChange();
      return () => {
        activeSpecificSuccessIds.delete(token);
      };
    }
    if (tone === "error") {
      const token = Symbol("status-toast-error");
      const messages: string[] = [];
      if (rawStringMessage) messages.push(rawStringMessage);
      if (resolvedStringMessage) messages.push(resolvedStringMessage);
      const renderedText = contentRef.current?.textContent;
      if (renderedText) messages.push(renderedText);
      const identity: SpecificErrorIdentity = {
        key: errorKey ?? null,
        messages,
      };
      activeSpecificErrors.set(token, normalizeSpecificErrorIdentity(identity));
      emitSpecificErrorChange(identity);
      return () => {
        activeSpecificErrors.delete(token);
      };
    }
  }, [
    dismissed,
    stack,
    tone,
    messageSignature,
    errorKey,
    rawStringMessage,
    resolvedStringMessage,
  ]);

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
      contentRef={contentRef}
    >
      {resolvedChildren}
    </ToastCard>
  );

  return stack ? createPortal(card, stack) : card;
}
