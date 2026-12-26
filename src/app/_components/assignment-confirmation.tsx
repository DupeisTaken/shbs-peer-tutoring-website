"use client";
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useTranslations } from "next-intl";
import { api } from "~/trpc/react";
import { localizeAccountErrorOrFallback } from "~/lib/account-error-message";
import { formatClientError } from "~/lib/client-error-message";
import { useSafeLocale } from "./use-safe-locale";
import {
  assignmentIdentity,
  type AssignmentOperation,
} from "~/lib/assignment-qualification";
import { Button } from "./ui/button";
import { Modal } from "./ui/modal";
import {
  confirmationState,
  type AnchoredConfirmation,
} from "~/lib/confirmation-timing";
import { useConfirmationClock } from "./use-confirmation-clock";
import { useConfirmationSubmission } from "./use-confirmation-submission";

/** Remount on any selection change: late preparation responses cannot unlock a new selection. */
export function AssignmentConfirmation(props: {
  operation: AssignmentOperation;
  payload: unknown;
  busy?: boolean;
  /** True while a parent refresh or sibling write blocks admitting a new confirmation. */
  confirmBlocked?: boolean;
  error?: string;
  onConfirm: (overrideTicket?: string) => unknown;
  onCancel: () => void;
  advisory?: ReactNode;
  /** Optional workload review shares this dialog without changing qualification tickets. */
  workloadReview?: { pending: boolean; warning: string | null };
}) {
  return (
    <ConfirmationInstance
      key={`${props.operation}:${assignmentIdentity(props.payload)}`}
      {...props}
    />
  );
}

function ConfirmationInstance({
  operation,
  payload,
  busy = false,
  confirmBlocked = false,
  error,
  onConfirm,
  onCancel,
  advisory,
  workloadReview,
}: Parameters<typeof AssignmentConfirmation>[0]) {
  const t = useTranslations("assignmentQualification");
  const workloadText = useTranslations("tutorWorkload");
  const allText = useTranslations();
  const locale = useSafeLocale();
  const statusId = useId();
  // The keyed instance owns one selection, including an equivalent payload
  // recreated by the parent while a ticket or accepted write is still pending.
  const [selection] = useState(() => ({ operation, payload }));
  const prepare = api.assignment.prepare.useMutation();
  const cancel = api.assignment.cancel.useMutation();
  const [result, setResult] = useState<Awaited<
    ReturnType<typeof prepare.mutateAsync>
  > | null>(null);
  const [anchor, setAnchor] = useState<AnchoredConfirmation | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [manualConfirmRequired, setManualConfirmRequired] = useState(false);
  const clock = useConfirmationClock(anchor);
  const submission = useConfirmationSubmission(busy, error);
  const automaticAttempt = useRef(false);
  const { run } = submission;
  const runAttempt = useCallback(
    (callback: () => unknown) =>
      run(
        () => {
          // Manual and automatic admission consume the same prepared attempt. Only
          // explicit Review again/new preparation permits a later automatic write.
          automaticAttempt.current = true;
          return callback();
        },
        {
          onDeclined: () => {
            setManualConfirmRequired(true);
          },
        },
      ),
    [run],
  );
  const callbacks = useRef({ onConfirm, onCancel, run: runAttempt });
  useLayoutEffect(() => {
    callbacks.current = { onConfirm, onCancel, run: runAttempt };
  }, [onConfirm, onCancel, runAttempt]);
  const ticketRef = useRef<string | null>(null);
  const { submitted } = submission;
  const { mutateAsync } = prepare;
  const cancelTicket = cancel.mutate;
  useEffect(() => {
    let live = true;
    // Retain this instance's mutable admission handle, not its initial boolean:
    // cleanup must observe submissions made after preparation completed.
    const submissionStatus = submitted;
    // Defer one microtask so Strict Mode's throwaway effect cannot create a competing
    // server ticket that invalidates the visible dialog's acknowledgement.
    void Promise.resolve()
      .then(async () => {
        if (!live) return;
        const requestStartedAt = performance.now();
        const data = await mutateAsync(selection);
        if (!live) {
          if (data.ticket) cancelTicket({ ticket: data.ticket.id });
          return;
        }
        ticketRef.current = data.ticket?.id ?? null;
        automaticAttempt.current = false;
        setManualConfirmRequired(false);
        setAnchor(
          data.ticket
            ? {
                ticket: data.ticket,
                requestStartedAt,
                receivedAt: performance.now(),
              }
            : null,
        );
        setResult(data);
      })
      .catch(() => {
        /* The mutation error is displayed in the dialog. */
      });
    return () => {
      live = false;
      if (ticketRef.current && !submissionStatus.current)
        cancelTicket({ ticket: ticketRef.current });
    };
  }, [mutateAsync, cancelTicket, attempt, selection, submitted]);
  const qualifiedReady =
    Boolean(result) &&
    !result!.mismatches.length &&
    !workloadReview?.pending &&
    !workloadReview?.warning;
  if (qualifiedReady && confirmBlocked && !manualConfirmRequired) {
    // Preparation finished while a parent refresh or sibling write blocked
    // admission: keep the modal unlocked and require deliberate confirmation.
    setManualConfirmRequired(true);
  }
  useEffect(() => {
    // A fresh workload read must finish before the qualified fast path can submit.
    // A failed advisory read does not create a new permission or block assignment.
    if (
      qualifiedReady &&
      !confirmBlocked &&
      !manualConfirmRequired &&
      !automaticAttempt.current &&
      !submitted.current
    ) {
      // A failed write needs deliberate Retry; a later advisory refresh must
      // not silently repeat this qualified fast path with the same intent.
      callbacks.current.run(() => callbacks.current.onConfirm());
    }
  }, [qualifiedReady, confirmBlocked, manualConfirmRequired, submitted]);
  useEffect(() => {
    // A queued approval is an accepted handoff, not a user dismissal. Keep this
    // lifecycle separate from Modal's pending-write Escape/backdrop protection.
    const queued = () => callbacks.current.onCancel();
    window.addEventListener("approval-queued", queued);
    return () => {
      window.removeEventListener("approval-queued", queued);
    };
  }, []);
  const initialRemaining = anchor
    ? confirmationState(anchor, anchor.receivedAt).remaining
    : null;
  const { remaining, expired } = clock;
  const pending = busy || submission.admitted;
  const warning = !!result?.mismatches.length;
  const hasWarning = warning || Boolean(workloadReview?.warning);
  // Milestone-only status announcement: announce initial wait once and ready/expired/working once.
  const status = pending
    ? t("working")
    : expired
      ? t("confirmationExpired")
      : warning
        ? remaining === null
          ? t("checking")
          : remaining > 0
            ? t("wait", {
                seconds:
                  initialRemaining && initialRemaining > 0
                    ? initialRemaining
                    : remaining,
              })
            : t("confirm")
        : workloadReview?.warning
          ? workloadReview.pending
            ? t("checking")
            : workloadText("continue")
          : manualConfirmRequired
            ? confirmBlocked
              ? t("checking")
              : workloadText("continue")
            : t("checking");
  return (
    <Modal
      busy={pending}
      tone={hasWarning ? "warning" : "default"}
      onClose={onCancel}
      title={
        warning
          ? t("warningTitle")
          : workloadReview?.warning
            ? workloadText("confirmTitle")
            : t("checkingTitle")
      }
      description={
        warning
          ? t("warningHelp")
          : (workloadReview?.warning ?? t("checkingHelp"))
      }
      footer={
        <>
          <p
            id={statusId}
            role="status"
            aria-live="polite"
            aria-atomic="true"
            className="sr-only"
          >
            {status}
          </p>
          {(expired ||
            !!prepare.error ||
            (!warning && (!!error || manualConfirmRequired))) && (
            <Button
              disabled={pending || confirmBlocked}
              onClick={() => {
                prepare.reset();
                setResult(null);
                setAnchor(null);
                setManualConfirmRequired(false);
                setAttempt((value) => value + 1);
              }}
            >
              {t("retry")}
            </Button>
          )}
          <Button data-dialog-autofocus disabled={pending} onClick={onCancel}>
            {t("cancel")}
          </Button>
          {(warning ||
            Boolean(workloadReview?.warning) ||
            manualConfirmRequired) && (
            <Button
              variant="primary"
              className="whitespace-normal"
              aria-describedby={statusId}
              disabled={
                (warning && !clock.eligible) ||
                Boolean(workloadReview?.pending) ||
                pending ||
                confirmBlocked ||
                !result
              }
              onClick={() => {
                if (
                  (!warning || clock.read().eligible) &&
                  !workloadReview?.pending &&
                  !confirmBlocked &&
                  result &&
                  !pending
                ) {
                  runAttempt(() => onConfirm(result.ticket?.id));
                }
              }}
            >
              {pending ? (
                t("working")
              ) : warning && remaining !== null && remaining > 0 ? (
                <span role="timer" aria-live="off" className="tabular-nums">
                  {t("wait", { seconds: remaining })}
                </span>
              ) : warning ? (
                t("confirm")
              ) : (
                workloadText("continue")
              )}
            </Button>
          )}
        </>
      }
    >
      {warning && (
        <ul className="space-y-2 rounded-lg border border-amber-200 bg-amber-50 p-4 text-sm text-amber-950">
          {result?.mismatches.map((m) => (
            <li key={`${m.tutorId}:${m.subjectId}`}>
              {t("mismatch", { tutor: m.tutorName, subject: m.subjectName })}
            </li>
          ))}
        </ul>
      )}
      {advisory}
      {warning && workloadReview?.warning && (
        <p className="text-sm leading-relaxed">{workloadReview.warning}</p>
      )}
      {expired && (
        <p className="text-sm text-amber-800">{t("confirmationExpired")}</p>
      )}
      {(error ?? prepare.error?.message) && (
        <p role="alert" className="text-sm text-red-700">
          {localizeAccountErrorOrFallback(
            error ?? prepare.error?.message,
            locale,
            prepare.error
              ? formatClientError(prepare.error, allText)
              : allText("errorRecovery.generic"),
          )}
        </p>
      )}
    </Modal>
  );
}
