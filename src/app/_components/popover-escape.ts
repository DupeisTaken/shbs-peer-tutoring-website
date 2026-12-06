/**
 * Shared top-layer Escape guard for floating popovers (`DetailsAutoClose`,
 * `HeaderMenu`, `ThemeSwitcher`). Prevents a background popover from intercepting
 * Escape when a modal `<dialog open>` sits above it, and yields whenever an
 * inner control or dialog already handled the key (`defaultPrevented`).
 */
export function shouldIgnorePopoverEscape(
  popoverRoot: Element | null,
  event: KeyboardEvent,
): boolean {
  if (event.key !== "Escape" || event.defaultPrevented || !popoverRoot) {
    return true;
  }

  const openDialogs = Array.from(
    popoverRoot.ownerDocument.querySelectorAll<HTMLDialogElement>(
      "dialog[open]",
    ),
  );
  if (openDialogs.length === 0) return false;

  const owningDialog = popoverRoot.closest<HTMLDialogElement>("dialog[open]");
  // An open top-layer dialog sits above a document-level popover.
  if (!owningDialog) return true;

  const targetDialog =
    event.target instanceof Element
      ? event.target.closest<HTMLDialogElement>("dialog[open]")
      : null;
  if (targetDialog && targetDialog !== owningDialog) return true;

  const active = popoverRoot.ownerDocument.activeElement;
  const activeDialog =
    active instanceof Element
      ? active.closest<HTMLDialogElement>("dialog[open]")
      : null;
  if (activeDialog && activeDialog !== owningDialog) return true;

  // Yield if another open dialog is stacked above the popover's owning dialog.
  return openDialogs[openDialogs.length - 1] !== owningDialog;
}
