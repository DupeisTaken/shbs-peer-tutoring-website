"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import * as nextIntl from "next-intl";
import { useIdentityChecking } from "../identity-curtain";
import { ScrollCueContainer } from "./scroll-cue-container";
import { promoteTopNotifications } from "./top-toast";

const FOOTER_ACTIONS_LABELS: Record<string, string> = {
  en: "Dialog actions",
  zh: "对话框操作",
  es: "Acciones del diálogo",
  fr: "Actions de la boîte de dialogue",
  de: "Dialogaktionen",
  ja: "ダイアログの操作",
  ko: "대화상자 작업",
  el: "Ενέργειες διαλόγου",
};

const readModalLocale: () => string = (() => {
  try {
    return typeof nextIntl.useLocale === "function"
      ? nextIntl.useLocale
      : () => "en";
  } catch {
    return () => "en";
  }
})();

type ModalFooterTranslator = {
  (key: "uiPatterns.dialogActions"): string;
  has?: (key: "uiPatterns.dialogActions") => boolean;
};

const readModalTranslations: () => ModalFooterTranslator | null = (() => {
  try {
    return typeof nextIntl.useTranslations === "function"
      ? () => nextIntl.useTranslations()
      : () => null;
  } catch {
    return () => null;
  }
})();

function useModalFooterLabel(): string {
  let locale = "en";
  try {
    locale = readModalLocale();
  } catch {
    locale = "en";
  }
  try {
    const t = readModalTranslations();
    if (
      t &&
      (typeof t.has !== "function" || t.has("uiPatterns.dialogActions"))
    ) {
      const label = t("uiPatterns.dialogActions");
      if (label && label !== "uiPatterns.dialogActions") {
        return label;
      }
    }
  } catch {
    // Provider-less tests or providers without messages fall back to FOOTER_ACTIONS_LABELS.
  }
  const primary = locale.trim().toLowerCase().split(/[-_]/)[0] ?? "en";
  return FOOTER_ACTIONS_LABELS[primary] ?? FOOTER_ACTIONS_LABELS.en!;
}

const DialogWork = createContext<{
  busy: boolean;
  register: (id: string) => () => void;
} | null>(null);

/** Register only this form's write. Returned busy also includes sibling/ancestor writes.
 * Keep independent forms mounted; their shared dialog cannot dismiss any active write. */
export function useDialogPending(pending: boolean): boolean {
  const context = useContext(DialogWork);
  const register = context?.register;
  const id = useId();
  useLayoutEffect(() => {
    if (pending) return register?.(id);
  }, [id, pending, register]);
  return pending || (context?.busy ?? false);
}

export function useDialogBusy(): boolean {
  return useContext(DialogWork)?.busy ?? false;
}

/** A return target may be offscreen: normal focus scrolling reveals it. */
function isVisibleAndEnabled(element: HTMLElement): boolean {
  if (
    element.matches(':disabled, input[type="hidden"]') ||
    element.closest("[hidden], [inert], dialog:not([open])")
  )
    return false;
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

export function canReceiveReturnFocus(
  element: HTMLElement | null | undefined,
): element is HTMLElement {
  return (
    !!element?.isConnected &&
    (element.tabIndex >= 0 ||
      element.hasAttribute("tabindex") ||
      element.isContentEditable) &&
    isVisibleAndEnabled(element)
  );
}

/** Wrap Tab within visible enabled controls, respecting native radio-group tab stops. */
function containFocus(event: KeyboardEvent<HTMLDialogElement>) {
  if (event.key !== "Tab") return;
  const dialog = event.currentTarget;
  // React portals retain their component ancestry. A nested dialog owns its
  // keyboard events even though they bubble through this parent's React handler.
  if (
    event.target instanceof Element &&
    event.target.closest("dialog") !== dialog
  )
    return;
  const candidates = [
    ...dialog.querySelectorAll<HTMLElement>(
      'button, input, select, textarea, a[href], summary, [tabindex], [contenteditable]:not([contenteditable="false"]), iframe, audio[controls], video[controls]',
    ),
  ].filter(
    (el) =>
      (el.tabIndex >= 0 ||
        (el.isContentEditable && el.getAttribute("tabindex") !== "-1")) &&
      el.closest("dialog") === dialog &&
      isVisibleAndEnabled(el),
  );
  const stops = candidates.filter((el) => {
    if (!(el instanceof HTMLInputElement) || el.type !== "radio" || !el.name)
      return true;
    const group = candidates.filter(
      (other): other is HTMLInputElement =>
        other instanceof HTMLInputElement &&
        other.type === "radio" &&
        other.name === el.name &&
        other.form === el.form,
    );
    return el === (group.find((radio) => radio.checked) ?? group[0]);
  });
  const first = stops[0];
  const last = stops.at(-1);
  if (!first || !last) {
    event.preventDefault();
    dialog.focus();
    return;
  }
  if (
    document.activeElement === dialog ||
    !dialog.contains(document.activeElement) ||
    (event.shiftKey && document.activeElement === first) ||
    (!event.shiftKey && document.activeElement === last)
  ) {
    event.preventDefault();
    (event.shiftKey ? last : first).focus();
  }
}

/** Shared native behavior, separate from layout: profile headers stay sticky and
 * readers keep their own scroll regions. Portals preserve React ownership. */
export function NativeDialog({
  children,
  onClose,
  busy = false,
  localBusy = false,
  preventClose = false,
  dismissible = true,
  labelledBy,
  describedBy,
  className,
  tone = "default",
  closeOnBackdrop = false,
  returnFocusFallback,
}: {
  children: ReactNode | ((busy: boolean) => ReactNode);
  onClose: () => void;
  busy?: boolean;
  /** Locks this dialog's own aria-busy, close guard, focus recovery, and render prop without propagating to ancestor DialogWork. */
  localBusy?: boolean;
  preventClose?: boolean;
  /** Mandatory gates disable Escape/backdrop close while keeping controls interactive. */
  dismissible?: boolean;
  labelledBy: string;
  describedBy?: string;
  className: string;
  tone?: "default" | "warning";
  closeOnBackdrop?: boolean;
  /** The owner supplies a current logical target after opener/parent recovery. */
  returnFocusFallback?: () => HTMLElement | null;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const returnFocusFallbackNow = useRef(returnFocusFallback);
  // Commit the latest target getter without restarting the native dialog lifetime.
  useLayoutEffect(() => {
    returnFocusFallbackNow.current = returnFocusFallback;
  }, [returnFocusFallback]);
  const [writes, setWrites] = useState<ReadonlySet<string>>(() => new Set());
  const register = useCallback((id: string) => {
    setWrites((current) => new Set(current).add(id));
    return () =>
      setWrites((current) => {
        const next = new Set(current);
        next.delete(id);
        return next;
      });
  }, []);
  // Propagate owned writes upward, never the inherited busy state (which would latch).
  const effectiveBusy = useDialogPending(busy || writes.size > 0);
  const dialogBusy = effectiveBusy || localBusy;
  const checkingIdentity = useIdentityChecking();
  const blockClose =
    !dismissible || dialogBusy || preventClose || checkingIdentity;
  const context = useMemo(
    () => ({ busy: effectiveBusy, register }),
    [effectiveBusy, register],
  );
  useEffect(() => {
    const trigger = document.activeElement as HTMLElement | null;
    // Keep the parent before a child write can remove its opener from the DOM.
    const parentDialog = trigger?.closest<HTMLDialogElement>("dialog");
    const dialog = ref.current;
    dialog?.showModal();
    // Keep top-layer notifications stacked above the newly opened modal dialog.
    promoteTopNotifications();
    const autofocus = dialog?.querySelector<HTMLElement>(
      "[data-dialog-autofocus]:not(:disabled)",
    );
    (autofocus ?? dialog)?.focus();
    return () => {
      const active = document.activeElement;
      // A replacement surface may already own focus. The last resort below
      // must not take it back from another connected control or dialog.
      const ownsFocus =
        active === document.body ||
        !active?.isConnected ||
        active === dialog ||
        (active instanceof Element && active.closest("dialog") === dialog);
      dialog?.close();
      // A replacement surface may already own focus; never steal it back to
      // the previous trigger, parent dialog, or fallback.
      if (!ownsFocus) return;
      // A successful child write can disable or remove its opener while the
      // parent remains open. Return focus there instead of leaving it on body.
      if (canReceiveReturnFocus(trigger)) trigger.focus();
      else if (parentDialog?.isConnected && parentDialog.open)
        parentDialog.focus();
      else {
        const fallback = returnFocusFallbackNow.current?.();
        if (canReceiveReturnFocus(fallback)) fallback.focus();
      }
    };
  }, []);
  useEffect(() => {
    const active = document.activeElement;
    if (
      dialogBusy &&
      // Browsers can blur a newly disabled fieldset control straight to body.
      // Recover focus there too, without taking it from a nested child dialog.
      (active === document.body ||
        (active instanceof HTMLElement &&
          active.closest("dialog") === ref.current &&
          active.matches(":disabled")))
    )
      ref.current?.focus();
  }, [dialogBusy]);
  if (typeof document === "undefined") return null;
  return createPortal(
    <DialogWork.Provider value={context}>
      <dialog
        ref={ref}
        tabIndex={-1}
        data-tone={tone === "warning" ? "warning" : undefined}
        data-identity-checking={checkingIdentity ? "" : undefined}
        inert={checkingIdentity}
        aria-hidden={checkingIdentity || undefined}
        style={checkingIdentity ? { visibility: "hidden" } : undefined}
        aria-labelledby={labelledBy}
        aria-describedby={describedBy}
        aria-busy={dialogBusy}
        // Disable the native close watcher as well: its later cancel events can
        // be non-cancellable. The key/cancel handlers cover older browsers.
        closedby={blockClose ? "none" : "closerequest"}
        onKeyDown={(event) => {
          // Repeated Escape requests can produce a non-cancellable native close.
          // Suppress the key's default action while this dialog owns pending work
          // or is concealed behind the privacy curtain.
          if (
            blockClose &&
            event.key === "Escape" &&
            event.target instanceof Element &&
            event.target.closest("dialog") === event.currentTarget
          ) {
            event.preventDefault();
            return;
          }
          // When the <dialog> itself holds focus (e.g. a long Modal without
          // [data-dialog-autofocus] or during busy focus recovery), forward
          // vertical scroll keys to the inner ScrollCueContainer viewport.
          if (
            event.target === event.currentTarget &&
            !event.ctrlKey &&
            !event.metaKey &&
            !event.altKey
          ) {
            const viewport = event.currentTarget.querySelector<HTMLElement>(
              "[data-scroll-viewport]",
            );
            if (viewport && viewport.scrollHeight > viewport.clientHeight + 2) {
              const pageStep = Math.max(
                48,
                Math.round(viewport.clientHeight * 0.85),
              );
              const scrollViewportBy = (delta: number) => {
                if (typeof viewport.scrollBy === "function") {
                  viewport.scrollBy({ top: delta });
                } else {
                  const maxScroll = Math.max(
                    0,
                    viewport.scrollHeight - viewport.clientHeight,
                  );
                  viewport.scrollTop = Math.min(
                    maxScroll,
                    Math.max(0, viewport.scrollTop + delta),
                  );
                }
              };
              if (event.key === "ArrowDown") {
                event.preventDefault();
                scrollViewportBy(48);
                return;
              }
              if (event.key === "ArrowUp") {
                event.preventDefault();
                scrollViewportBy(-48);
                return;
              }
              if (
                event.key === "PageDown" ||
                (event.key === " " && !event.shiftKey)
              ) {
                event.preventDefault();
                scrollViewportBy(pageStep);
                return;
              }
              if (
                event.key === "PageUp" ||
                (event.key === " " && event.shiftKey)
              ) {
                event.preventDefault();
                scrollViewportBy(-pageStep);
                return;
              }
              if (event.key === "Home") {
                event.preventDefault();
                viewport.scrollTop = 0;
                return;
              }
              if (event.key === "End") {
                event.preventDefault();
                viewport.scrollTop = Math.max(
                  0,
                  viewport.scrollHeight - viewport.clientHeight,
                );
                return;
              }
            }
          }
          containFocus(event);
        }}
        onCancel={(event) => {
          if (event.target !== event.currentTarget) return;
          event.preventDefault();
          if (!blockClose) onClose();
        }}
        onClick={(event) => {
          if (
            closeOnBackdrop &&
            !blockClose &&
            event.target === event.currentTarget
          )
            onClose();
        }}
        className={className}
      >
        {typeof children === "function" ? children(dialogBusy) : children}
      </dialog>
    </DialogWork.Provider>,
    document.body,
  );
}

/** Native modality supplies an inert background. Callers own confirmation rules and mutations. */
export function Modal({
  title,
  titleLang,
  titleDir,
  description,
  children,
  footer,
  onClose,
  busy = false,
  preventClose = false,
  dismissible = true,
  wide = false,
  tone = "default",
  returnFocusFallback,
}: {
  title: string;
  titleLang?: string;
  titleDir?: "ltr" | "rtl";
  description?: string;
  children?: ReactNode;
  footer: ReactNode;
  onClose: () => void;
  busy?: boolean;
  preventClose?: boolean;
  dismissible?: boolean;
  wide?: boolean;
  tone?: "default" | "warning";
  returnFocusFallback?: () => HTMLElement | null;
}) {
  const titleId = useId();
  const descriptionId = useId();
  const footerActionsLabel = useModalFooterLabel();
  const warning = tone === "warning";
  return (
    <NativeDialog
      labelledBy={titleId}
      describedBy={description ? descriptionId : undefined}
      busy={busy}
      preventClose={preventClose}
      dismissible={dismissible}
      tone={tone}
      onClose={onClose}
      returnFocusFallback={returnFocusFallback}
      className={`card fixed inset-0 m-auto max-h-[90dvh] w-[calc(100%_-_2rem)] overflow-hidden p-0 backdrop:bg-slate-900/50 open:flex open:flex-col ${warning ? "warning-surface" : "shadow-xl"} ${wide ? "max-w-2xl" : "max-w-md"}`}
    >
      {(effectiveBusy) => (
        <ScrollCueContainer
          fadeSize="md"
          railEndClassName="end-1"
          className="min-h-0 flex-1 max-h-[calc(90dvh-2px)]"
          scrollClassName="max-h-[calc(90dvh-2px)] scroll-pt-8 scroll-pb-9 p-5"
        >
          <h2
            id={titleId}
            lang={titleLang}
            dir={titleDir}
            className="section-title"
          >
            {title}
          </h2>
          {description && (
            <p id={descriptionId} className="muted mt-2">
              {description}
            </p>
          )}
          {children && (
            <div className="my-4 min-w-0 space-y-4">{children}</div>
          )}
          <fieldset
            disabled={effectiveBusy}
            className="mt-5 flex min-w-0 flex-wrap items-center justify-end gap-2 border-t border-slate-100 pt-4"
          >
            <legend className="sr-only">{footerActionsLabel}</legend>
            {footer}
          </fieldset>
        </ScrollCueContainer>
      )}
    </NativeDialog>
  );
}
