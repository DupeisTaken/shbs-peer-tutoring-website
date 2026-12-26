type DialogOrderTracker = {
  seq: number;
  order: WeakMap<HTMLDialogElement, number>;
};

const trackers = new WeakMap<Document, DialogOrderTracker>();

const POPOVER_OPEN_EVENT = "shbs:popover-open";

function getDialogTracker(doc: Document): DialogOrderTracker {
  const existing = trackers.get(doc);
  if (existing) return existing;

  const tracker: DialogOrderTracker = {
    seq: 0,
    order: new WeakMap<HTMLDialogElement, number>(),
  };
  trackers.set(doc, tracker);

  const recordOpen = (dialog: HTMLDialogElement) => {
    if (dialog.hasAttribute("open") && !tracker.order.has(dialog)) {
      tracker.order.set(dialog, ++tracker.seq);
    }
  };

  for (const dialog of doc.querySelectorAll<HTMLDialogElement>(
    "dialog[open]",
  )) {
    recordOpen(dialog);
  }

  if (typeof MutationObserver !== "undefined" && doc.documentElement) {
    const observer = new MutationObserver((mutations) => {
      for (const mutation of mutations) {
        if (
          mutation.type === "attributes" &&
          mutation.target instanceof HTMLDialogElement
        ) {
          if (mutation.target.hasAttribute("open")) {
            tracker.order.set(mutation.target, ++tracker.seq);
          } else {
            tracker.order.delete(mutation.target);
          }
        } else if (mutation.type === "childList") {
          for (const node of mutation.addedNodes) {
            if (!(node instanceof Element)) continue;
            if (node instanceof HTMLDialogElement) {
              recordOpen(node);
            }
            for (const nested of node.querySelectorAll<HTMLDialogElement>(
              "dialog[open]",
            )) {
              recordOpen(nested);
            }
          }
        }
      }
    });
    observer.observe(doc.documentElement, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ["open"],
    });
  }

  return tracker;
}

function getActiveTopLayerDialogs(doc: Document): HTMLDialogElement[] {
  try {
    const modals = Array.from(
      doc.querySelectorAll<HTMLDialogElement>("dialog[open]:modal"),
    );
    if (modals.length > 0) return modals;
  } catch {
    // Environments without :modal selector support fall back to dialog[open].
  }
  return Array.from(doc.querySelectorAll<HTMLDialogElement>("dialog[open]"));
}

function getTopmostDialog(
  doc: Document,
  dialogs: readonly HTMLDialogElement[],
): HTMLDialogElement | undefined {
  if (dialogs.length <= 1) return dialogs[0];
  const tracker = getDialogTracker(doc);
  let top = dialogs[0]!;
  let topOrder = tracker.order.get(top) ?? -1;
  for (let i = 1; i < dialogs.length; i++) {
    const candidate = dialogs[i]!;
    const candidateOrder = tracker.order.get(candidate) ?? -1;
    // Prefer a strictly newer tracked open order; ties preserve DOM order.
    if (candidateOrder >= topOrder) {
      top = candidate;
      topOrder = candidateOrder;
    }
  }
  return top;
}

/**
 * Shared top-layer Escape guard for floating popovers (`DetailsAutoClose`,
 * `HeaderMenu`, `ThemeSwitcher`, `PageContentsNav`). Prevents a background
 * popover from intercepting Escape when a modal `<dialog open>` sits above it,
 * tracks modal open order (`:modal` where supported), and yields whenever an
 * inner control or dialog already handled the key (`defaultPrevented`).
 */
export function shouldIgnorePopoverEscape(
  popoverRoot: Element | null,
  event: KeyboardEvent,
): boolean {
  if (event.key !== "Escape" || event.defaultPrevented || !popoverRoot) {
    return true;
  }

  const doc = popoverRoot.ownerDocument;
  getDialogTracker(doc);
  const openDialogs = getActiveTopLayerDialogs(doc);
  if (openDialogs.length === 0) return false;

  const owningDialog = popoverRoot.closest<HTMLDialogElement>("dialog[open]");
  // An open top-layer dialog sits above a document-level popover.
  if (!owningDialog) return true;

  const targetDialog =
    event.target instanceof Element
      ? event.target.closest<HTMLDialogElement>("dialog[open]")
      : null;
  if (targetDialog && targetDialog !== owningDialog) return true;

  const active = doc.activeElement;
  const activeDialog =
    active instanceof Element
      ? active.closest<HTMLDialogElement>("dialog[open]")
      : null;
  if (activeDialog && activeDialog !== owningDialog) return true;

  // Yield if another open dialog is stacked above the popover's owning dialog.
  return getTopmostDialog(doc, openDialogs) !== owningDialog;
}

/**
 * Announces that a floating popover opened so sibling popovers in the same
 * layer (`DetailsAutoClose`, `HeaderMenu`, `ThemeSwitcher`) can dismiss
 * cleanly without affecting nested parents or popovers in other dialog layers.
 */
export function notifyPopoverOpened(source: Element | null): void {
  if (!source) return;
  const layer = source.closest<HTMLDialogElement>("dialog[open]") ?? null;
  source.ownerDocument.dispatchEvent(
    new CustomEvent(POPOVER_OPEN_EVENT, {
      detail: { source, layer },
    }),
  );
}

/** Subscribes a popover root to close when a same-layer sibling opens. */
export function onSiblingPopoverOpen(
  popoverRoot: Element,
  onClose: () => void,
): () => void {
  const doc = popoverRoot.ownerDocument;
  const handler = (event: Event) => {
    const detail = (
      event as CustomEvent<{
        source?: Element;
        layer?: HTMLDialogElement | null;
      }>
    ).detail;
    const source = detail?.source;
    if (!source || source === popoverRoot) return;
    if (popoverRoot.contains(source) || source.contains(popoverRoot)) return;
    const ownLayer =
      popoverRoot.closest<HTMLDialogElement>("dialog[open]") ?? null;
    if ((detail.layer ?? null) !== ownLayer) return;
    onClose();
  };
  doc.addEventListener(POPOVER_OPEN_EVENT, handler);
  return () => doc.removeEventListener(POPOVER_OPEN_EVENT, handler);
}

/**
 * Confirmed focus-exit (Tab-out) auto-close for floating popovers.
 * Explicitly ignores `focusout` with `relatedTarget === null` (e.g. clicking
 * non-focusable interior text, dragging a scrollbar, or an active child
 * unmounting) and confirms dismissal only when focus lands on an outside
 * element within the same top-layer — never pulling focus back to the trigger.
 */
export function onPopoverFocusExit(
  popoverRoot: Element,
  onClose: () => void,
): () => void {
  const doc = popoverRoot.ownerDocument;
  let pendingOutside: Element | null = null;

  const isSameLayer = (target: Element): boolean => {
    const ownLayer =
      popoverRoot.closest<HTMLDialogElement>("dialog[open]") ?? null;
    const targetLayer =
      target.closest<HTMLDialogElement>("dialog[open]") ?? null;
    return ownLayer === targetLayer;
  };

  const onFocusOut = (event: FocusEvent) => {
    const next = event.relatedTarget;
    if (!(next instanceof Element)) {
      pendingOutside = null;
      return;
    }
    if (popoverRoot.contains(next) || !isSameLayer(next)) {
      pendingOutside = null;
      return;
    }
    pendingOutside = next;
  };

  const onFocusIn = (event: FocusEvent) => {
    const target = event.target;
    if (!(target instanceof Element)) return;
    if (popoverRoot.contains(target)) {
      pendingOutside = null;
      return;
    }
    if (!isSameLayer(target)) {
      pendingOutside = null;
      return;
    }
    if (pendingOutside === target || pendingOutside !== null) {
      pendingOutside = null;
      onClose();
      return;
    }
    onClose();
  };

  popoverRoot.addEventListener("focusout", onFocusOut as EventListener);
  doc.addEventListener("focusin", onFocusIn as EventListener);
  return () => {
    popoverRoot.removeEventListener("focusout", onFocusOut as EventListener);
    doc.removeEventListener("focusin", onFocusIn as EventListener);
  };
}
