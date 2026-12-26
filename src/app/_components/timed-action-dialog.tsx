"use client";
import { useEffect, useEffectEvent, useId, useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { api } from "~/trpc/react";
import { localizeAccountErrorOrFallback } from "~/lib/account-error-message";
import type { StudentAction } from "~/server/student-workflow";
import {
  confirmationState,
  type AnchoredConfirmation,
} from "~/lib/confirmation-timing";
import { NativeDialog } from "./ui/modal";
import { ScrollCueContainer } from "./ui/scroll-cue-container";
import { useConfirmationClock } from "./use-confirmation-clock";
import { useConfirmationSubmission } from "./use-confirmation-submission";

/** Composes NativeDialog for modality, focus trapping and return-focus recovery; the one-use server ticket enforces delay. */
function TimedActionInstance({
  action,
  target,
  title,
  message,
  children,
  footerActions,
  onConfirm,
  onCancel,
  busy = false,
  error,
  errorLocalized = false,
  errorId,
  canConfirm = true,
  mandatory = false,
  tone,
  returnFocusFallback,
  suppressErrorAlert = false,
  hideInlineError = false,
  onPrepareErrorChange,
  onAlertStateChange,
}: {
  action: StudentAction;
  target: string;
  title: string;
  message: string;
  children?: React.ReactNode;
  /** Feature-owned read/recovery actions beside the unchanged timed confirmation. */
  footerActions?: React.ReactNode;
  /** Return the feature mutation promise for retry admission; void supports review handoff. */
  onConfirm: (ticket: string) => unknown;
  onCancel: () => void;
  busy?: boolean;
  error?: string;
  /** Set when `error` is already localized by the caller (still localizes `prepare.error`). */
  errorLocalized?: boolean;
  errorId?: string;
  canConfirm?: boolean;
  mandatory?: boolean;
  /** Semantic warning surface override; destructive, assignment and review actions default to warning. */
  tone?: "default" | "warning";
  /** Optional owner fallback when the opener and parent dialog are unavailable on close. */
  returnFocusFallback?: () => HTMLElement | null;
  /** Downgrade error alert announcement when another coordinated alert owns role="alert". */
  suppressErrorAlert?: boolean;
  /** Hide the caller's inline `error` paragraph when the caller displays it in a top-layer `StatusToast` while retaining `error` for admission release. */
  hideInlineError?: boolean;
  /** Report whether ticket preparation currently holds an error so callers can downgrade overlapping read alerts. */
  onPrepareErrorChange?: (hasError: boolean) => void;
  /** Report whether the dialog currently displays an error alert (action error or preparation error). */
  onAlertStateChange?: (active: boolean) => void;
}) {
  const locale = useLocale();
  const t = useTranslations("workflow");
  const titleId = useId();
  const descriptionId = useId();
  const statusId = useId();
  const prepare = api.studentWorkflow.prepareAction.useMutation();
  const cancel = api.studentWorkflow.cancelAction.useMutation();
  const { mutateAsync } = prepare;
  const cancelTicket = cancel.mutate;
  const [anchor, setAnchor] = useState<AnchoredConfirmation | null>(null);
  const [attempt, setAttempt] = useState(0);
  const clock = useConfirmationClock(anchor);
  const submission = useConfirmationSubmission(busy, error);
  const { submitted } = submission;
  const prepareTicket = useEffectEvent(() => mutateAsync({ action, target }));
  const cancelPreparedTicket = useEffectEvent((ticket: string) =>
    cancelTicket({ ticket }),
  );
  const releaseUnusedTicket = useEffectEvent((ticket: string) => {
    if (!submitted.current) cancelTicket({ ticket });
  });
  const hasPrepareError = Boolean(prepare.error);
  const reportPrepareError = useEffectEvent((hasError: boolean) => {
    onPrepareErrorChange?.(hasError);
  });
  useEffect(() => {
    reportPrepareError(hasPrepareError);
  }, [hasPrepareError]);
  useEffect(() => () => reportPrepareError(false), []);
  const hasAlert =
    (!hideInlineError && Boolean(error)) || Boolean(prepare.error);
  const reportAlertState = useEffectEvent((active: boolean) => {
    onAlertStateChange?.(active);
  });
  useEffect(() => {
    reportAlertState(hasAlert);
  }, [hasAlert]);
  useEffect(() => () => reportAlertState(false), []);
  useEffect(() => {
    let live = true;
    let ownedTicket: string | null = null;
    // Strict Mode's throwaway effect creates no competing proof. Each mounted
    // action/target owns its response, including any late response after cancellation.
    void Promise.resolve()
      .then(async () => {
        if (!live) return;
        const requestStartedAt = performance.now();
        const ticket = await prepareTicket();
        if (!live) {
          cancelPreparedTicket(ticket.id);
          return;
        }
        ownedTicket = ticket.id;
        setAnchor({ ticket, requestStartedAt, receivedAt: performance.now() });
      })
      .catch(() => {
        /* The preparation error remains visible for recovery. */
      });
    return () => {
      live = false;
      // Submitted proof may be handed to a qualification warning before the write.
      if (ownedTicket) releaseUnusedTicket(ownedTicket);
    };
  }, [action, target, attempt]);
  useEffect(() => {
    // The proposal consumed this ticket. Close its modal so the queued-review notice is reachable.
    const queued = () => {
      if (!mandatory) onCancel();
    };
    window.addEventListener("approval-queued", queued);
    return () => window.removeEventListener("approval-queued", queued);
  }, [mandatory, onCancel]);
  const { remaining, expired } = clock;
  const initialRemaining = anchor
    ? confirmationState(anchor, anchor.receivedAt).remaining
    : null;
  const warning =
    (tone ?? (action === "POLICY" ? "default" : "warning")) === "warning";
  return (
    <NativeDialog
      labelledBy={titleId}
      describedBy={descriptionId}
      busy={busy}
      localBusy={submission.admitted}
      preventClose={mandatory}
      tone={warning ? "warning" : "default"}
      onClose={onCancel}
      returnFocusFallback={returnFocusFallback}
      className={`m-auto max-h-[90dvh] w-[calc(100%-2rem)] max-w-xl overflow-hidden rounded-2xl border bg-white p-0 text-slate-900 backdrop:bg-slate-950/60 open:flex open:flex-col ${warning ? "warning-surface" : "border-slate-200 shadow-2xl"}`}
    >
      {(effectiveBusy) => {
        const pending = effectiveBusy || submission.admitted;
        const blocked = !clock.eligible || pending || !canConfirm;
        // Milestone-only status announcement: announce initial wait once and ready/expired/working once.
        const status = pending
          ? t("working")
          : expired
            ? t("confirmationExpired")
            : remaining === null
              ? t("preparing")
              : remaining > 0
                ? t("wait", {
                    seconds:
                      initialRemaining && initialRemaining > 0
                        ? initialRemaining
                        : remaining,
                  })
                : t("confirm");
        return (
          <ScrollCueContainer
            fadeSize="md"
            railEndClassName="end-1"
            className="min-h-0 flex-1 max-h-[calc(90dvh-2px)]"
            scrollClassName="max-h-[calc(90dvh-2px)] scroll-pt-8 scroll-pb-9 p-6"
          >
            <p className="mb-2 text-xs font-semibold tracking-widest text-slate-600 uppercase">
              {t("pleaseReview")}
            </p>
            <h2 id={titleId} className="text-xl font-bold">
              {title}
            </h2>
            <p
              id={descriptionId}
              className="mt-3 text-sm leading-relaxed whitespace-pre-line text-slate-600"
            >
              {message}
            </p>
            {children && <div className="my-5 space-y-4">{children}</div>}
            <p
              id={statusId}
              role="status"
              aria-live="polite"
              aria-atomic="true"
              className="sr-only"
            >
              {status}
            </p>
            {expired && (
              <p className="my-3 text-sm text-amber-800">
                {t("confirmationExpired")}
              </p>
            )}
            {(() => {
              const alertMessage =
                (hideInlineError ? undefined : error) ?? prepare.error?.message;
              if (!alertMessage) return null;
              return (
                <p
                  id={errorId}
                  role={suppressErrorAlert ? undefined : "alert"}
                  className="my-3 text-sm text-red-700"
                >
                  {!hideInlineError && error && errorLocalized
                    ? error
                    : localizeAccountErrorOrFallback(
                        alertMessage,
                        locale,
                        t("actionFailed"),
                      )}
                </p>
              );
            })()}
            <div className="mt-5 flex flex-wrap justify-end gap-3 border-t border-slate-100 pt-4">
              {footerActions}
              {(expired || prepare.error) && !footerActions && (
                <button
                  type="button"
                  className="btn-secondary"
                  disabled={pending}
                  onClick={() => {
                    prepare.reset();
                    setAnchor(null);
                    setAttempt((value) => value + 1);
                  }}
                >
                  {t("retry")}
                </button>
              )}
              <button
                type="button"
                data-dialog-autofocus
                className="btn-secondary"
                disabled={pending}
                onClick={onCancel}
              >
                {t(mandatory ? "signOut" : "cancel")}
              </button>
              <button
                type="button"
                className={
                  [
                    "RECALL",
                    "ABORT",
                    "SURVEY_ABORT",
                    "APPROVE",
                    "SIGNUP_UNASSIGN",
                  ].includes(action)
                    ? "btn-danger"
                    : "btn-primary"
                }
                disabled={blocked}
                aria-describedby={statusId}
                onClick={() => {
                  // Recheck elapsed time/expiry at admission, even after suspended timers.
                  if (
                    pending ||
                    !canConfirm ||
                    !anchor ||
                    !clock.read().eligible
                  )
                    return;
                  submission.run(() => onConfirm(anchor.ticket.id));
                }}
              >
                {pending ? (
                  t("working")
                ) : expired ? (
                  t("confirm")
                ) : remaining === null ? (
                  t("preparing")
                ) : remaining > 0 ? (
                  <span role="timer" aria-live="off" className="tabular-nums">
                    {t("wait", { seconds: remaining })}
                  </span>
                ) : (
                  t("confirm")
                )}
              </button>
            </div>
          </ScrollCueContainer>
        );
      }}
    </NativeDialog>
  );
}

/** A changed action/target cannot inherit a prepared ticket or a duplicate-write lock. */
export function TimedActionDialog(
  props: Parameters<typeof TimedActionInstance>[0],
) {
  return (
    <TimedActionInstance key={`${props.action}:${props.target}`} {...props} />
  );
}
