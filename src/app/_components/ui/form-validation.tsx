"use client";

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";

const FOCUSABLE_SELECTOR = [
  "input:not(:disabled):not([type='hidden'])",
  "select:not(:disabled)",
  "textarea:not(:disabled)",
  "button:not(:disabled)",
  "[tabindex]:not([tabindex='-1'])",
].join(", ");

/** Scroll to and focus the first invalid field or control group inside a form/dialog
 * so users land directly on what needs attention after an incomplete submit attempt. */
export function focusFirstInvalid(container: HTMLElement | null): boolean {
  if (!container) return false;
  const targets = container.querySelectorAll<HTMLElement>(
    '[aria-invalid="true"], [data-invalid="true"]',
  );
  if (!targets.length) return false;
  for (const target of targets) {
    if (target.matches(FOCUSABLE_SELECTOR)) {
      if (typeof target.scrollIntoView === "function") {
        target.scrollIntoView({ behavior: "smooth", block: "center" });
      }
      target.focus({ preventScroll: true });
      return true;
    }
    const nested = target.querySelector<HTMLElement>(FOCUSABLE_SELECTOR);
    if (nested) {
      if (typeof target.scrollIntoView === "function") {
        target.scrollIntoView({ behavior: "smooth", block: "center" });
      }
      nested.focus({ preventScroll: true });
      return true;
    }
  }
  const first = targets[0]!;
  if (typeof first.scrollIntoView === "function") {
    first.scrollIntoView({ behavior: "smooth", block: "center" });
  }
  return true;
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
