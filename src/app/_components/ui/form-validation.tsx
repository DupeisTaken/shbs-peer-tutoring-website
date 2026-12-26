"use client";

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { getStickyHeaderHeight } from "../page-contents-nav";

export const INVALID_SELECTOR = '[aria-invalid="true"], [data-invalid="true"]';

export const FOCUSABLE_SELECTOR = [
  "input:not(:disabled):not([type='hidden'])",
  "select:not(:disabled)",
  "textarea:not(:disabled)",
  "button:not(:disabled)",
  "[tabindex]:not([tabindex='-1'])",
].join(", ");

const CONTROL_TOP_GAP = 24;
const CONTAINER_SCROLL_MARGIN = 16;
const MAX_ASSOCIATED_LABEL_DISTANCE_PX = 140;

/** Returns true only when an element is actually visible and interactive in the DOM:
 * skips `[hidden]`, `[inert]`, disabled fieldsets/controls, content inside closed
 * `<details>` (outside its direct `<summary>`), `display: none`, and `visibility: hidden`. */
export function isElementVisibleAndInteractive(el: HTMLElement): boolean {
  if (!el.isConnected) return false;
  if (
    el.closest("[hidden], [inert], fieldset:disabled") ||
    el.matches(":disabled")
  ) {
    return false;
  }

  let ancestor: HTMLElement | null = el.parentElement;
  while (ancestor) {
    if (ancestor.tagName === "DETAILS" && !ancestor.hasAttribute("open")) {
      const summary = el.closest("summary");
      if (summary?.parentElement !== ancestor) {
        return false;
      }
    }
    ancestor = ancestor.parentElement;
  }

  if (
    typeof window !== "undefined" &&
    typeof window.getComputedStyle === "function"
  ) {
    const ownStyle = window.getComputedStyle(el);
    if (
      ownStyle.display === "none" ||
      ownStyle.visibility === "hidden" ||
      ownStyle.visibility === "collapse"
    ) {
      return false;
    }
    let current: HTMLElement | null = el.parentElement;
    while (current && current !== document.documentElement) {
      const style = window.getComputedStyle(current);
      if (style.display === "none") {
        return false;
      }
      current = current.parentElement;
    }
  }

  return true;
}

/** Returns distinct top-level visible, interactive invalid elements within a root so
 * a group wrapper (`data-invalid="true"`) containing an invalid input counts once instead
 * of twice, and hidden/disabled/closed-details fields never inflate counts or hijack focus. */
export function getTopLevelInvalidTargets(root: HTMLElement): HTMLElement[] {
  const matched = Array.from(
    root.querySelectorAll<HTMLElement>(INVALID_SELECTOR),
  );
  const visible = matched.filter((el) => isElementVisibleAndInteractive(el));
  const visibleSet = new Set(visible);
  return visible.filter((el) => {
    let ancestor = el.parentElement?.closest<HTMLElement>(INVALID_SELECTOR);
    while (ancestor && root.contains(ancestor)) {
      if (visibleSet.has(ancestor)) return false;
      ancestor = ancestor.parentElement?.closest<HTMLElement>(INVALID_SELECTOR);
    }
    return true;
  });
}

/** Finds the best visible, interactive focusable element for an invalid target by
 * inspecting ALL nested focusable candidates rather than only the first DOM match. */
export function resolveFocusableInvalidTarget(
  target: HTMLElement,
): HTMLElement | null {
  if (!isElementVisibleAndInteractive(target)) return null;

  if (target.matches(FOCUSABLE_SELECTOR)) {
    return target;
  }

  // Prefer an explicitly invalid focusable descendant (e.g. checkboxes inside a
  // CheckboxListbox fieldset rather than its preceding filter toolbar buttons).
  const invalidNested = target.querySelectorAll<HTMLElement>(
    '[aria-invalid="true"]',
  );
  for (const candidate of invalidNested) {
    if (
      candidate.matches(FOCUSABLE_SELECTOR) &&
      isElementVisibleAndInteractive(candidate)
    ) {
      return candidate;
    }
  }

  // Next prefer an explicit fallback target (e.g. search input when a listbox is filtered empty).
  const fallbackTargets = target.querySelectorAll<HTMLElement>(
    "[data-invalid-focus-target]",
  );
  for (const candidate of fallbackTargets) {
    if (
      candidate.matches(FOCUSABLE_SELECTOR) &&
      isElementVisibleAndInteractive(candidate)
    ) {
      return candidate;
    }
  }

  // Inspect all nested focusable candidates in document order.
  const nestedCandidates =
    target.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR);
  for (const candidate of nestedCandidates) {
    if (isElementVisibleAndInteractive(candidate)) {
      return candidate;
    }
  }

  return null;
}

function findAssociatedLabelTop(
  el: HTMLElement,
  fallbackTop: number,
  scope?: HTMLElement,
): number {
  let top = fallbackTop;
  const consider = (candidate: HTMLElement | null | undefined) => {
    if (!candidate || !isElementVisibleAndInteractive(candidate)) return;
    if (scope && !scope.contains(candidate)) return;
    const rect = candidate.getBoundingClientRect();
    if (rect.height <= 0 && rect.width <= 0) return;
    if (
      rect.top < top &&
      fallbackTop - rect.top <= MAX_ASSOCIATED_LABEL_DISTANCE_PX
    ) {
      top = rect.top;
    }
  };

  if (el.id) {
    const escaped =
      typeof CSS !== "undefined" && typeof CSS.escape === "function"
        ? CSS.escape(el.id)
        : el.id.replace(/["\\]/g, "\\$&");
    consider(document.querySelector<HTMLElement>(`label[for="${escaped}"]`));
  }
  consider(el.closest("label"));
  const fieldset = el.closest("fieldset");
  if (fieldset) {
    consider(fieldset.querySelector<HTMLElement>(":scope > legend"));
  }
  return top;
}

function parsePositivePx(value: string | undefined): number {
  if (!value) return 0;
  const parsed = Number.parseFloat(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function isVerticallyScrollable(el: HTMLElement): boolean {
  if (el.scrollHeight <= el.clientHeight) return false;
  if (
    typeof window !== "undefined" &&
    typeof window.getComputedStyle === "function"
  ) {
    const overflowY = window.getComputedStyle(el).overflowY;
    return (
      overflowY === "auto" ||
      overflowY === "scroll" ||
      overflowY === "overlay"
    );
  }
  return false;
}

function scrollContainerToRevealTarget(
  container: HTMLElement,
  target: HTMLElement,
): void {
  const containerRect = container.getBoundingClientRect();
  if (containerRect.height <= 0) return;

  const targetRect = target.getBoundingClientRect();
  const style =
    typeof window !== "undefined" &&
    typeof window.getComputedStyle === "function"
      ? window.getComputedStyle(container)
      : null;

  let topMargin = Math.max(
    CONTAINER_SCROLL_MARGIN,
    parsePositivePx(style?.scrollPaddingTop),
  );
  let bottomMargin = Math.max(
    CONTAINER_SCROLL_MARGIN,
    parsePositivePx(style?.scrollPaddingBottom),
  );
  if (topMargin + bottomMargin >= containerRect.height) {
    const fallbackMargin = Math.floor(containerRect.height / 4);
    topMargin = Math.min(topMargin, fallbackMargin);
    bottomMargin = Math.min(bottomMargin, fallbackMargin);
  }

  const visibleTop = containerRect.top + topMargin;
  const visibleBottom = containerRect.bottom - bottomMargin;
  const labelTop = findAssociatedLabelTop(target, targetRect.top, container);
  const revealTop =
    targetRect.bottom - labelTop <= visibleBottom - visibleTop
      ? labelTop
      : targetRect.top;

  let delta = 0;
  if (revealTop < visibleTop) {
    delta = revealTop - visibleTop;
  } else if (targetRect.bottom > visibleBottom) {
    const maxDelta = Math.max(0, revealTop - visibleTop);
    delta = Math.min(targetRect.bottom - visibleBottom, maxDelta);
  }

  if (delta === 0) return;

  const maxScroll = Math.max(0, container.scrollHeight - container.clientHeight);
  const nextScrollTop = Math.min(
    maxScroll,
    Math.max(0, Math.round(container.scrollTop + delta)),
  );
  if (nextScrollTop === Math.round(container.scrollTop)) return;

  if (typeof container.scrollTo === "function") {
    container.scrollTo({ top: nextScrollTop, behavior: "instant" });
  } else {
    container.scrollTop = nextScrollTop;
  }
}

function getDesktopAdminScrollPane(anchor: HTMLElement | null): HTMLElement | null {
  if (!anchor || typeof window === "undefined") return null;
  const desktop =
    typeof window.matchMedia === "function"
      ? window.matchMedia("(min-width: 1024px)").matches
      : window.innerWidth >= 1024;
  if (!desktop) return null;
  return anchor.closest<HTMLElement>("#admin-content");
}

/** Instantly scrolls an invalid target into view across nested scrollable
 * containers (including modal viewports without scrolling the background page)
 * and below any document sticky header while preserving its associated
 * `<label>` or `<legend>` in view. */
export function scrollInvalidTargetIntoView(
  target: HTMLElement,
  anchor: HTMLElement | null = target,
) {
  if (typeof window === "undefined") return;
  const enclosingDialog = target.closest<HTMLDialogElement>("dialog");
  const targetRect = target.getBoundingClientRect();
  const hasLayoutBox =
    targetRect.top !== 0 ||
    targetRect.bottom !== 0 ||
    targetRect.height !== 0 ||
    targetRect.width !== 0;

  if (!hasLayoutBox) {
    if (!enclosingDialog && typeof target.scrollIntoView === "function") {
      target.scrollIntoView({ behavior: "instant", block: "center" });
    }
    return;
  }

  const pane = enclosingDialog
    ? null
    : getDesktopAdminScrollPane(anchor ?? target);

  // Walk scrollable ancestors from innermost outward, stopping at any enclosing
  // <dialog> so scrolling inside a modal never scrolls the document behind it.
  let current: HTMLElement | null = target.parentElement;
  while (
    current &&
    current !== document.body &&
    current !== document.documentElement
  ) {
    if (pane && current === pane) break;
    if (isVerticallyScrollable(current)) {
      scrollContainerToRevealTarget(current, target);
    }
    if (enclosingDialog && current === enclosingDialog) break;
    current = current.parentElement;
  }

  if (enclosingDialog) return;

  const updatedTargetRect = target.getBoundingClientRect();
  const anchorTop = findAssociatedLabelTop(target, updatedTargetRect.top);
  const headerHeight = pane ? 0 : getStickyHeaderHeight();
  const clearance = headerHeight + CONTROL_TOP_GAP;

  if (pane) {
    const paneRect = pane.getBoundingClientRect();
    const destination = Math.max(
      0,
      Math.round(anchorTop - paneRect.top + pane.scrollTop - clearance),
    );
    if (typeof pane.scrollTo === "function") {
      pane.scrollTo({ top: destination, behavior: "instant" });
    } else {
      pane.scrollTop = destination;
    }
    return;
  }

  if (typeof window.scrollTo === "function") {
    const destination = Math.max(
      0,
      Math.round(anchorTop + window.scrollY - clearance),
    );
    window.scrollTo({ top: destination, behavior: "instant" });
  } else if (typeof target.scrollIntoView === "function") {
    target.scrollIntoView({ behavior: "instant", block: "center" });
  }
}

/** Scroll to and focus the first visible, interactive invalid field or control group
 * inside a form/dialog so users land directly on what needs attention after an incomplete
 * submit attempt. Returns `true` ONLY when focus/reveal actually succeeded. */
export function focusFirstInvalid(container: HTMLElement | null): boolean {
  if (!container) return false;
  const targets = getTopLevelInvalidTargets(container);
  if (!targets.length) return false;

  for (const target of targets) {
    const focusable = resolveFocusableInvalidTarget(target);
    if (!focusable) continue;
    scrollInvalidTargetIntoView(focusable, container);
    focusable.focus({ preventScroll: true });
    if (document.activeElement === focusable) {
      return true;
    }
  }

  // Fallback for a visible invalid container without any focusable descendant:
  // reveal and programmatically focus the container itself only if it actually accepts focus.
  for (const target of targets) {
    if (!isElementVisibleAndInteractive(target)) continue;
    scrollInvalidTargetIntoView(target, container);
    if (!target.hasAttribute("tabindex")) {
      target.tabIndex = -1;
    }
    target.focus({ preventScroll: true });
    if (document.activeElement === target) {
      return true;
    }
  }

  return false;
}

/** Track submit attempts for a form or dialog container so required/invalid boxes
 * highlight only after the user tries to submit, and re-focus on repeated attempts. */
export function useFormValidation<T extends HTMLElement = HTMLFormElement>() {
  const containerRef = useRef<T>(null);
  const [attempted, setAttempted] = useState(false);
  const [attemptCount, setAttemptCount] = useState(0);

  useEffect(() => {
    if (attemptCount === 0) return;
    focusFirstInvalid(containerRef.current);
  }, [attemptCount]);

  const markAttempted = useCallback(() => {
    setAttempted(true);
    setAttemptCount((count) => count + 1);
  }, []);

  const resetValidation = useCallback(() => {
    setAttempted(false);
    setAttemptCount(0);
  }, []);

  return {
    containerRef,
    formRef: containerRef,
    attempted,
    markAttempted,
    resetValidation,
  };
}

/** Consistent inline field-level error message associated via aria-describedby.
 * Avoids `role="alert"` so multi-field submit attempts do not flood assistive
 * technology with simultaneous live-region announcements; focus moves to the
 * first invalid input, which announces its linked error via aria-describedby. */
export function FieldError({
  id,
  children,
  className = "",
}: {
  id?: string;
  children?: ReactNode;
  className?: string;
}) {
  if (!children) return null;
  return (
    <p
      id={id}
      className={`mt-1.5 flex items-start gap-1.5 text-xs leading-4.5 font-medium text-red-700 ${className}`.trim()}
    >
      <svg
        aria-hidden="true"
        viewBox="0 0 16 16"
        fill="none"
        className="mt-[1.5px] h-3.5 w-3.5 shrink-0 text-red-600"
      >
        <circle
          cx="8"
          cy="8"
          r="6.25"
          stroke="currentColor"
          strokeWidth="1.5"
        />
        <path
          d="M8 5.25v3.25"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinecap="round"
        />
        <circle cx="8" cy="11.25" r="0.8" fill="currentColor" />
      </svg>
      <span>{children}</span>
    </p>
  );
}
