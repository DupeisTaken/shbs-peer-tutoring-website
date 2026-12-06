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
  useEffect(() => {
    cancel.current = onCancel;
  }, [onCancel]);
  useEffect(() => {
    if (!arrival || completed.current?.sequence === arrival.sequence) return;
    let stopped = false;
    let observer: MutationObserver | undefined;
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    const ownsLocation = () =>
      window.location.pathname === arrival.pathname &&
      window.location.hash === arrival.hash;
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
      completed.current = arrival;
      cancel.current(arrival);
    };
    const attempt = () => {
      if (stopped || !ready) return;
      if (!ownsLocation()) return abandon();
      const target = document.getElementById(arrival.hash.slice(1));
      // A hidden panel is not a committed destination. Its owning adapter must
      // select it first; MutationObserver covers a later mounted child as well.
      if (!target?.getClientRects().length) return;
      stop();
      completed.current = arrival;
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
  }, [arrival, ready]);
}
