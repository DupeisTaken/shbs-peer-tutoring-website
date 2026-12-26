"use client";

import { useEffect, useId, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import type { FieldState } from "~/lib/signup-fields";
import { QueuedApprovalNotice } from "./queued-approval-notice";
import { canReceiveReturnFocus, NativeDialog } from "./ui/modal";
import { ScrollCueContainer } from "./ui/scroll-cue-container";

function FieldDialogBody({
  titleId,
  helpId,
  label,
  initial,
  busy,
  error,
  approvalId,
  canApply,
  onClose,
  onSave,
  onReload,
}: {
  titleId: string;
  helpId: string;
  label: string;
  initial: FieldState;
  busy: boolean;
  error?: string;
  approvalId?: string;
  canApply: boolean;
  onClose: () => void;
  onSave: (state: FieldState) => void | Promise<unknown>;
  onReload: () => void | Promise<unknown>;
}) {
  const t = useTranslations("signupFields");
  const approvals = useTranslations("approvals");
  const fieldsetRef = useRef<HTMLFieldSetElement>(null);
  const actionRef = useRef(false);
  const [state, setState] = useState(initial);
  useEffect(() => {
    if (!busy) actionRef.current = false;
  }, [busy, error, approvalId]);
  useEffect(() => {
    // NativeDialog moves focus to the dialog container while busy; once idle,
    // return keyboard focus to the checked radio option.
    const dialog = fieldsetRef.current?.closest("dialog");
    if (!busy && dialog && document.activeElement === dialog) {
      fieldsetRef.current
        ?.querySelector<HTMLInputElement>("input:checked:not(:disabled)")
        ?.focus();
    }
  }, [busy]);
  const runAction = (fn: () => void | Promise<unknown>) => {
    if (busy || actionRef.current) return;
    actionRef.current = true;
    try {
      const result = fn();
      if (
        result &&
        typeof result === "object" &&
        "then" in result &&
        typeof result.then === "function"
      ) {
        void Promise.resolve(result).then(
          () => {
            actionRef.current = false;
          },
          () => {
            actionRef.current = false;
          },
        );
      }
      // For void-returning mutations (e.g. tRPC `mutate`), keep actionRef locked
      // until `busy` cycles back to false or `error`/`approvalId` updates.
    } catch (failure) {
      actionRef.current = false;
      throw failure;
    }
  };
  return (
    <>
      <h2 id={titleId} className="section-title">
        {label}
      </h2>
      <p id={helpId} className="muted mt-2 text-sm">
        {t("popupHelp")}
      </p>
      <div className="my-4 min-w-0 space-y-4">
        <fieldset ref={fieldsetRef} disabled={busy} className="space-y-2">
          <legend className="sr-only">{t("state")}</legend>
          {(["required", "optional", "hidden"] as const).map((value) => (
            <label
              key={value}
              className="flex min-h-11 cursor-pointer items-center gap-3 rounded-lg border border-slate-200 px-3 py-3"
            >
              <input
                type="radio"
                name="field-state"
                data-dialog-autofocus={state === value ? "" : undefined}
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
          <div className="space-y-2">
            <p role="alert" className="text-sm text-red-700">
              {error}
            </p>
            <button
              type="button"
              className="btn-secondary min-h-11 lg:min-h-10"
              onClick={() => runAction(onReload)}
              disabled={busy}
            >
              {t("reload")}
            </button>
          </div>
        )}
      </div>
      <div className="mt-5 flex flex-wrap justify-end gap-2 border-t border-slate-100 pt-4">
        <button
          type="button"
          disabled={busy}
          className="btn-secondary min-h-11 lg:min-h-10"
          onClick={onClose}
        >
          {t("cancel")}
        </button>
        <button
          type="button"
          disabled={busy}
          className="btn-primary min-h-11 lg:min-h-10"
          onClick={() => runAction(() => onSave(state))}
        >
          {busy ? t("saving") : canApply ? t("save") : approvals("requestAdmin")}
        </button>
      </div>
    </>
  );
}

/** Native modal dialog built on NativeDialog for top-layer toast promotion,
 * identity-check concealment, DialogWork pending-close protection, and focus return. */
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
  const titleId = useId();
  const helpId = useId();
  return (
    <NativeDialog
      labelledBy={titleId}
      describedBy={helpId}
      busy={pending}
      onClose={onClose}
      returnFocusFallback={() => {
        const custom = returnFocusFallback?.();
        if (canReceiveReturnFocus(custom)) return custom;
        const admin = document.getElementById("admin-content");
        if (canReceiveReturnFocus(admin)) return admin;
        return document.getElementById("main-content");
      }}
      className="card fixed inset-0 m-auto max-h-[85dvh] w-[calc(100%_-_2rem)] max-w-md overflow-hidden p-0 shadow-xl backdrop:bg-slate-900/50 open:flex open:flex-col"
    >
      {(effectiveBusy) => (
        <ScrollCueContainer
          fadeSize="md"
          railEndClassName="end-1"
          className="min-h-0 flex-1 max-h-[calc(85dvh-2px)]"
          scrollClassName="max-h-[calc(85dvh-2px)] scroll-pt-8 scroll-pb-9 p-5"
        >
          <FieldDialogBody
            titleId={titleId}
            helpId={helpId}
            label={label}
            initial={initial}
            busy={effectiveBusy}
            error={error}
            approvalId={approvalId}
            canApply={canApply}
            onClose={onClose}
            onSave={onSave}
            onReload={onReload}
          />
        </ScrollCueContainer>
      )}
    </NativeDialog>
  );
}
