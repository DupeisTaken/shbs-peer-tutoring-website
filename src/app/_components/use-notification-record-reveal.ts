"use client";

import { useEffect, useRef } from "react";

export type NotificationRecordArrival = {
  hash: string;
  pathname: string;
  sequence: number;
};

const REVEAL_ATTRIBUTE_FILTER = [
  "id",
  "hidden",
  "class",
  "style",
  "aria-hidden",
  "open",
];
/** Bound DOM observation so missing/filtered targets never leave an observer attached indefinitely. */
export const NOTIFICATION_REVEAL_TIMEOUT_MS = 10_000;
const ARRIVAL_HIGHLIGHT_MS = 2_800;
const ARRIVAL_HIGHLIGHT_CLASSES = [
  "ring-2",
  "ring-accent-500",
  "ring-offset-2",
  "rounded-lg",
] as const;

function hasObstructingOpenModal(target: HTMLElement): boolean {
  const openDialogs = Array.from(
    document.querySelectorAll<HTMLDialogElement>("dialog[open]"),
  );
  if (!openDialogs.length) return false;
  return !openDialogs.some((dialog) => dialog.contains(target));
}

function isRevealTargetAccessible(target: HTMLElement): boolean {
  if (!target.isConnected) return false;
  if (!target.getClientRects().length) return false;
  if (target.closest("[hidden], [inert], [aria-hidden='true']")) return false;
  if (typeof window.getComputedStyle === "function") {
    const own = window.getComputedStyle(target);
    if (
      own.display === "none" ||
      own.visibility === "hidden" ||
      own.visibility === "collapse"
    ) {
      return false;
    }
    let current = target.parentElement;
    while (current && current !== document.documentElement) {
      if (window.getComputedStyle(current).display === "none") {
        return false;
      }
      current = current.parentElement;
    }
  }
  return true;
}

/** Feature adapters own authorization, lookup and committed filters. This waiter
 * owns only the incoming record's scroll/focus, never a remembered position or a
 * draft. DOM changes wake delayed mounts; no timer repeatedly pulls the viewport.
 * A gesture relinquishes an unfinished arrival even while its read is pending.
 * Cancellation identifies its own arrival: an old location listener must never
 * erase the replacement queued by a feature's listener for the same hash event. */
export function useNotificationRecordReveal(
  arrival: NotificationRecordArrival | null,
  ready: boolean,
  onCancel: (arrival: NotificationRecordArrival) => void,
) {
  const completed = useRef<NotificationRecordArrival | null>(null);
  const cancel = useRef(onCancel);
  const arrivalRef = useRef(arrival);
  const highlightCleanupRef = useRef<(() => void) | undefined>(undefined);
  const arrivalSequence = arrival?.sequence;
  const arrivalPathname = arrival?.pathname;
  const arrivalHash = arrival?.hash;

  useEffect(() => {
    cancel.current = onCancel;
  }, [onCancel]);

  useEffect(() => {
    arrivalRef.current = arrival;
  }, [arrival]);

  // Keep the 2.8s arrival highlight alive across transient `ready` flickers
  // (e.g. background refetches) after reveal succeeds; clear it only on unmount,
  // arrival dismissal (`null`), or when a new arrival sequence starts.
  useEffect(() => {
    return () => {
      highlightCleanupRef.current?.();
      highlightCleanupRef.current = undefined;
    };
  }, [arrivalSequence, arrivalPathname, arrivalHash]);

  useEffect(() => {
    if (
      arrivalSequence === undefined ||
      arrivalPathname === undefined ||
      arrivalHash === undefined ||
      completed.current?.sequence === arrivalSequence
    ) {
      return;
    }
    const currentArrival = arrivalRef.current ?? {
      sequence: arrivalSequence,
      pathname: arrivalPathname,
      hash: arrivalHash,
    };
    let stopped = false;
    let observer: MutationObserver | undefined;
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    const ownsLocation = () =>
      window.location.pathname === arrivalPathname &&
      window.location.hash === arrivalHash;
    const stop = () => {
      stopped = true;
      observer?.disconnect();
      if (timeoutId !== undefined) {
        clearTimeout(timeoutId);
        timeoutId = undefined;
      }
    };
    const abandon = () => {
      if (stopped) return;
      stop();
      completed.current = currentArrival;
      cancel.current(currentArrival);
    };
    const applyArrivalHighlight = (target: HTMLElement) => {
      highlightCleanupRef.current?.();
      const addedClasses = ARRIVAL_HIGHLIGHT_CLASSES.filter(
        (cls) => !target.classList.contains(cls),
      );
      target.setAttribute("data-notification-revealed", "true");
      if (addedClasses.length > 0) {
        target.classList.add(...addedClasses);
      }
      const clearHighlight = () => {
        target.removeAttribute("data-notification-revealed");
        if (addedClasses.length > 0) {
          target.classList.remove(...addedClasses);
        }
        target.removeEventListener("blur", clearHighlight);
        clearTimeout(highlightTimer);
        if (highlightCleanupRef.current === clearHighlight) {
          highlightCleanupRef.current = undefined;
        }
      };
      const highlightTimer = setTimeout(clearHighlight, ARRIVAL_HIGHLIGHT_MS);
      target.addEventListener("blur", clearHighlight, { once: true });
      highlightCleanupRef.current = clearHighlight;
    };
    const attempt = () => {
      if (stopped || !ready) return;
      if (!ownsLocation()) return abandon();
      const target = document.getElementById(arrivalHash.slice(1));
      // A hidden, inert, or modal-obstructed node is not a committed destination.
      // Its owning adapter must select/reveal it (and any blocking modal must close)
      // first; MutationObserver covers later mounts and attribute changes as well.
      if (
        !target ||
        !isRevealTargetAccessible(target) ||
        hasObstructingOpenModal(target)
      ) {
        return;
      }
      const pane =
        window.innerWidth >= 1024
          ? document.getElementById("admin-content")
          : null;
      if (
        pane?.contains(target) &&
        pane.clientHeight > 0 &&
        ["auto", "scroll"].includes(window.getComputedStyle(pane).overflowY)
      ) {
        // scrollIntoView traverses every ancestor. Position only the existing
        // desktop owner so incidental document overflow cannot move the shell.
        // Native scrollTop clamping handles records near the end of the queue;
        // oversized records start at their identity instead of their middle.
        const record = target.getBoundingClientRect();
        pane.scrollTop +=
          record.top -
          pane.getBoundingClientRect().top -
          pane.clientTop -
          Math.max(0, (pane.clientHeight - record.height) / 2);
      } else {
        const record = target.getBoundingClientRect();
        const headerBottom = Math.max(
          0,
          ...Array.from(
            document.querySelectorAll<HTMLElement>("[data-sticky-header]"),
            (header) => header.getBoundingClientRect().bottom,
          ),
        );
        // Centering a tall expanded record can put its identity behind a
        // wrapped mobile header (or above the viewport entirely). Reveal its
        // beginning instead, using the actual header rather than a fixed offset.
        // Keep native centering for shorter records that remain fully visible.
        if ((window.innerHeight - record.height) / 2 < headerBottom + 16) {
          window.scrollBy({
            top: record.top - headerBottom - 16,
            behavior: "instant",
          });
        } else target.scrollIntoView({ block: "center" });
      }
      // Programmatic record focus adds no sequential keyboard stop and does not
      // start a second scroll in either the document or desktop admin pane.
      if (!target.hasAttribute("tabindex")) target.tabIndex = -1;
      target.focus({ preventScroll: true });
      if (document.activeElement !== target) {
        return;
      }
      stop();
      completed.current = currentArrival;
      applyArrivalHighlight(target);
    };
    const location = () => {
      if (!ownsLocation()) abandon();
    };
    for (const name of ["wheel", "touchstart", "pointerdown", "keydown"])
      window.addEventListener(name, abandon, { capture: true, passive: true });
    window.addEventListener("hashchange", location);
    window.addEventListener("popstate", location);
    if (ready) {
      observer = new MutationObserver(attempt);
      observer.observe(document.body, {
        subtree: true,
        childList: true,
        attributes: true,
        attributeFilter: REVEAL_ATTRIBUTE_FILTER,
      });
      timeoutId = setTimeout(abandon, NOTIFICATION_REVEAL_TIMEOUT_MS);
      attempt();
    }
    return () => {
      stop();
      for (const name of ["wheel", "touchstart", "pointerdown", "keydown"])
        window.removeEventListener(name, abandon, true);
      window.removeEventListener("hashchange", location);
      window.removeEventListener("popstate", location);
    };
  }, [arrivalSequence, arrivalPathname, arrivalHash, ready]);
}
