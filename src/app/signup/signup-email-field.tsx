"use client";

import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type Ref,
} from "react";
import { useTranslations } from "next-intl";
import { FieldRequirement } from "~/app/_components/field-requirement";
import { FieldError } from "~/app/_components/ui/form-validation";
import { shouldIgnorePopoverEscape } from "~/app/_components/popover-escape";
import { useClampedPopover } from "~/app/_components/use-clamped-popover";

/** A focusable field label exposes guidance without making the resting form taller. */
export function SignupEmailField({
  value,
  onChange,
  disabled = false,
  readOnly = false,
  invalid = false,
  errorMessage,
  inputRef,
}: {
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
  readOnly?: boolean;
  invalid?: boolean;
  errorMessage?: string;
  inputRef?: Ref<HTMLInputElement>;
}) {
  const t = useTranslations();
  const id = useId();
  const labelId = `${id}-label`;
  const helpId = `${id}-help`;
  const errorId = `${id}-error`;
  const rootRef = useRef<HTMLDivElement>(null);
  const [mode, setMode] = useState<"closed" | "transient" | "pinned">("closed");
  const open = mode !== "closed" && !disabled && !readOnly;
  const panelRef = useClampedPopover<HTMLDivElement>(open);

  // Prefer the space above the label so the email input stays available. Flip
  // below when scrolling or resizing would otherwise clip the explanation.
  useLayoutEffect(() => {
    if (!open) return;
    const placeHelp = () => {
      const panel = panelRef.current;
      if (!panel) return;
      panel.dataset.placement = "above";
      if (panel.getBoundingClientRect().top < 16)
        panel.dataset.placement = "below";
    };
    placeHelp();
    window.addEventListener("resize", placeHelp);
    window.addEventListener("scroll", placeHelp, true);
    return () => {
      window.removeEventListener("resize", placeHelp);
      window.removeEventListener("scroll", placeHelp, true);
    };
  }, [open, panelRef]);

  // A click pins hover/focus help open; dismissal does not immediately reopen it
  // just because the pointer or keyboard focus is still on the trigger.
  useEffect(() => {
    if (!open) return;
    const root = rootRef.current;
    const outside = (event: PointerEvent) => {
      if (!root?.contains(event.target as Node)) setMode("closed");
    };
    const escape = (event: KeyboardEvent) => {
      if (shouldIgnorePopoverEscape(root, event)) return;
      setMode("closed");
    };
    const leave = () => {
      if (!root?.contains(document.activeElement))
        setMode((current) => (current === "transient" ? "closed" : current));
    };
    const focusOut = (event: FocusEvent) => {
      const nextTarget = event.relatedTarget;
      if (!(nextTarget instanceof Node) || !root?.contains(nextTarget)) {
        setMode("closed");
      }
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", escape);
    root?.addEventListener("mouseleave", leave);
    root?.addEventListener("focusout", focusOut);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("keydown", escape);
      root?.removeEventListener("mouseleave", leave);
      root?.removeEventListener("focusout", focusOut);
    };
  }, [open]);

  const reveal = () => {
    if (!disabled && !readOnly)
      setMode((current) => (current === "closed" ? "transient" : current));
  };

  const describedBy = readOnly
    ? invalid && errorMessage
      ? errorId
      : undefined
    : invalid && errorMessage
      ? `${helpId} ${errorId}`
      : helpId;

  return (
    <div className="min-w-0 space-y-1">
      {readOnly ? (
        <span id={labelId} className="label block">
          {t("survey.emailLabel")}
          <FieldRequirement state="required" />
        </span>
      ) : (
        <div ref={rootRef} className="relative">
          <button
            type="button"
            disabled={disabled}
            aria-controls={helpId}
            aria-expanded={open}
            aria-describedby={helpId}
            onMouseEnter={reveal}
            onFocus={reveal}
            onClick={() =>
              setMode((current) => (current === "pinned" ? "closed" : "pinned"))
            }
            className="label focus-visible:outline-accent-500 flex min-h-11 max-w-full cursor-help items-center gap-1.5 rounded-sm text-left focus-visible:outline-2 focus-visible:outline-offset-2 lg:min-h-0"
          >
            <span id={labelId}>
              {t("survey.emailLabel")}
              <FieldRequirement state="required" />
            </span>
            <svg
              aria-hidden="true"
              viewBox="0 0 20 20"
              fill="none"
              className="h-4 w-4 shrink-0 text-slate-500"
            >
              <circle
                cx="10"
                cy="10"
                r="7.25"
                stroke="currentColor"
                strokeWidth="1.5"
              />
              <path d="M10 9v5" stroke="currentColor" strokeWidth="1.5" />
              <circle cx="10" cy="6" r="1" fill="currentColor" />
            </svg>
          </button>
          {/* The padded wrapper bridges the trigger-to-panel gap for pointer users.
              Keep the description in the DOM for screen readers even while hidden. */}
          <div
            ref={panelRef}
            id={helpId}
            role="tooltip"
            hidden={!open}
            className="absolute bottom-full start-0 z-30 w-72 max-w-[calc(100vw-2rem)] pb-2 data-[placement=below]:top-full data-[placement=below]:bottom-auto data-[placement=below]:pt-2 data-[placement=below]:pb-0"
          >
            <div className="rounded-lg border border-slate-200 bg-white p-3 text-sm leading-relaxed text-slate-600 shadow-lg">
              {t("survey.emailHelp")}
            </div>
          </div>
        </div>
      )}
      <input
        ref={inputRef}
        type="email"
        autoComplete="email"
        spellCheck={false}
        aria-labelledby={labelId}
        aria-invalid={invalid || undefined}
        aria-describedby={describedBy}
        className="input min-h-11 lg:min-h-10"
        value={value}
        onChange={(event) => onChange(event.target.value)}
        required
        disabled={disabled}
        readOnly={readOnly}
        maxLength={254}
      />
      <FieldError id={errorId}>
        {invalid && errorMessage ? errorMessage : null}
      </FieldError>
    </div>
  );
}
