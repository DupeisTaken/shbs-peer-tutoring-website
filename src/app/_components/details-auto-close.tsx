"use client";

import { useEffect, useRef } from "react";
import {
  notifyPopoverOpened,
  onPopoverFocusExit,
  onSiblingPopoverOpen,
  shouldIgnorePopoverEscape,
} from "~/app/_components/popover-escape";

/**
 * Drop inside a native `<details>` dropdown to close it when the user clicks/taps outside it,
 * tabs out to another control in the same layer, opens a sibling popover, or presses Escape.
 * Native `<details>` only toggles on its own `<summary>`, so without this an open panel stays
 * open when you move elsewhere. Renders nothing visible.
 */
export function DetailsAutoClose() {
  const anchor = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    const details = anchor.current?.closest("details");
    if (!details) return;
    details.dataset.autoCloseDetails = "true";

    const closeIfOpen = () => {
      if (details.open) details.open = false;
    };

    const onPointerDown = (e: PointerEvent) => {
      if (details.open && !details.contains(e.target as Node))
        details.open = false;
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (!details.open || shouldIgnorePopoverEscape(details, e)) return;
      e.preventDefault();
      e.stopPropagation();
      details.open = false;
      details.querySelector<HTMLElement>("summary")?.focus();
    };
    const onClick = (e: MouseEvent) => {
      if ((e.target as Element).closest("a[href]")) details.open = false;
    };
    const onToggle = () => {
      if (!details.open) return;
      const ownLayer =
        details.closest<HTMLDialogElement>("dialog[open]") ?? null;
      document
        .querySelectorAll<HTMLDetailsElement>(
          'details[data-auto-close-details="true"][open]',
        )
        .forEach((other) => {
          if (other === details) return;
          if (details.contains(other) || other.contains(details)) return;
          const otherLayer =
            other.closest<HTMLDialogElement>("dialog[open]") ?? null;
          if (otherLayer === ownLayer) other.open = false;
        });
      notifyPopoverOpened(details);
    };

    const offSibling = onSiblingPopoverOpen(details, closeIfOpen);
    const offFocusExit = onPopoverFocusExit(details, closeIfOpen);

    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    details.addEventListener("click", onClick);
    details.addEventListener("toggle", onToggle);
    return () => {
      delete details.dataset.autoCloseDetails;
      offSibling();
      offFocusExit();
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
      details.removeEventListener("click", onClick);
      details.removeEventListener("toggle", onToggle);
    };
  }, []);

  return <span ref={anchor} hidden aria-hidden />;
}
