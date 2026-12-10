"use client";

import { QueuedApprovalNotice } from "./queued-approval-notice";
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";
import { useTranslations } from "next-intl";
import type { FieldState } from "~/lib/signup-fields";

/** Contain Tab explicitly: native modal inertness alone can let focus reach browser chrome.
 * Only the checked radio is a tab stop; arrow keys keep their native group semantics. */
function containTab(event: KeyboardEvent<HTMLDialogElement>) {
  if (event.key !== "Tab") return;
  const dialog = event.currentTarget;
  const controls = [
    ...dialog.querySelectorAll<HTMLElement>(
      "button, input, select, textarea, a[href], [tabindex]",
    ),
  ].filter(
    (control) =>
      !control.matches(":disabled") &&
      control.tabIndex >= 0 &&
      !control.closest("[hidden]"),
  );
  const stops = controls.filter((control) => {
    if (!(control instanceof HTMLInputElement) || control.type !== "radio")
      return true;
    const group = controls.filter(
      (candidate): candidate is HTMLInputElement =>
        candidate instanceof HTMLInputElement &&
        candidate.type === "radio" &&
        candidate.name === control.name,
    );
    return control === (group.find((radio) => radio.checked) ?? group[0]);
  });
  if (!stops.length) {
    event.preventDefault();
    dialog.focus();
    return;
  }
  const first = stops[0]!;
  const last = stops.at(-1)!;
  if (
    stops.length === 1 ||
    (event.shiftKey &&
      (document.activeElement === first ||
        document.activeElement === dialog)) ||
    (!event.shiftKey && document.activeElement === last)
  ) {
    event.preventDefault();
    (event.shiftKey ? last : first).focus();
  }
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

function canReceiveReturnFocus(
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

/** Native modal dialog makes the background inert and supports Escape.

 * Explicit focus restoration also covers React unmounting the dialog after a successful save. */
export function FieldDialog({
  label,
  initial,
  pending,
  error,
  approvalId,
  canApply = true,
  onClose,
  onSave,
  onReload,
  returnFocusFallback,
}: {
  label: string;
  initial: FieldState;
  pending: boolean;
  error?: string;
  approvalId?: string;
  canApply?: boolean;
  onClose: () => void;
  onSave: (state: FieldState) => void | Promise<unknown>;
  onReload: () => void | Promise<unknown>;
  returnFocusFallback?: () => HTMLElement | null;
}) {
  const t = useTranslations("signupFields");
  const approvals = useTranslations("approvals");
  const ref = useRef<HTMLDialogElement>(null);
  const actionRef = useRef(false);
  const pendingRef = useRef(pending);
  const returnFocusFallbackNow = useRef(returnFocusFallback);
  useLayoutEffect(() => {
    pendingRef.current = pending;
    returnFocusFallbackNow.current = returnFocusFallback;
  }, [pending, returnFocusFallback]);
  const [state, setState] = useState(initial);
  useEffect(() => {
    if (!pending) actionRef.current = false;
  }, [pending, error, approvalId]);
  const runAction = (fn: () => void | Promise<unknown>) => {
    if (pending || actionRef.current) return;
    actionRef.current = true;
    try {
      const result = fn();
      if (
        result &&
        typeof result === "object" &&
        "then" in result &&
        typeof result.then === "function"
      ) {
        void Promise.resolve(result).finally(() => {
          actionRef.current = false;
        });
      } else {
        queueMicrotask(() => {
          if (!pendingRef.current) actionRef.current = false;
        });
      }
    } catch (failure) {
      actionRef.current = false;
      throw failure;
    }
  };
  useEffect(() => {
    const trigger = document.activeElement as HTMLElement | null;
    const parentDialog = trigger?.closest<HTMLDialogElement>("dialog");
    const dialog = ref.current;
    dialog?.showModal();
    dialog?.querySelector<HTMLInputElement>("input:checked")?.focus();
    return () => {
      const active = document.activeElement;
      const ownsFocus =
        active === document.body ||
        !active?.isConnected ||
        active === dialog ||
        (active instanceof Element && active.closest("dialog") === dialog);
      dialog?.close();
      if (!ownsFocus) return;
      if (canReceiveReturnFocus(trigger)) {
        trigger.focus();
      } else if (parentDialog?.isConnected && parentDialog.open) {
        parentDialog.focus();
      } else {
        const fallback = returnFocusFallbackNow.current?.();
        if (canReceiveReturnFocus(fallback)) {
          fallback.focus();
        } else {
          const main =
            document.getElementById("admin-content") ??
            document.getElementById("main-content");
          if (canReceiveReturnFocus(main)) main.focus();
        }
      }
    };
  }, []);
  useEffect(() => {
    // A disabled save control cannot retain focus while the request is pending.
    const dialog = ref.current;
    if (pending) dialog?.focus();
    else if (document.activeElement === dialog)
      dialog?.querySelector<HTMLInputElement>("input:checked")?.focus();
  }, [pending]);
  return (
    <dialog
      ref={ref}
      tabIndex={-1}
      aria-busy={pending}
      onKeyDown={containTab}
      aria-labelledby="signup-field-title"
      aria-describedby="signup-field-help"
      onCancel={(event) => {
        event.preventDefault();
        if (!pending) onClose();
      }}
      className="card fixed inset-0 m-auto max-h-[85dvh] w-[calc(100%_-_2rem)] max-w-md overflow-y-auto p-5 shadow-xl backdrop:bg-slate-900/50"
    >
      <h2 id="signup-field-title" className="section-title">
        {label}
      </h2>
      <p id="signup-field-help" className="muted mt-2 text-sm">
        {t("popupHelp")}
      </p>
      <fieldset disabled={pending} className="my-5 space-y-2">
        <legend className="sr-only">{t("state")}</legend>
        {(["required", "optional", "hidden"] as const).map((value) => (
          <label
            key={value}
            className="flex min-h-11 cursor-pointer items-center gap-3 rounded-lg border border-slate-200 px-3 py-3"
          >
            <input
              type="radio"
              name="field-state"
              checked={state === value}
              value={value}
              onChange={() => setState(value)}
            />
            {t(value)}
          </label>
        ))}
      </fieldset>
      {approvalId && <QueuedApprovalNotice approvalId={approvalId} />}
      {error && (
        <div className="mb-4 space-y-2">
          <p role="alert" className="text-sm text-red-700">
            {error}
          </p>
          <button
            type="button"
            className="btn-secondary min-h-11 lg:min-h-10"
            onClick={() => runAction(onReload)}
            disabled={pending}
          >
            {t("reload")}
          </button>
        </div>
      )}
      <div className="flex flex-wrap justify-end gap-2">
        <button
          type="button"
          disabled={pending}
          className="btn-secondary min-h-11 lg:min-h-10"
          onClick={onClose}
        >
          {t("cancel")}
        </button>
        <button
          type="button"
          disabled={pending}
          className="btn-primary min-h-11 lg:min-h-10"
          onClick={() => runAction(() => onSave(state))}
        >
          {pending ? t("saving") : canApply ? t("save") : approvals("requestAdmin")}
        </button>
      </div>
    </dialog>
  );
}
