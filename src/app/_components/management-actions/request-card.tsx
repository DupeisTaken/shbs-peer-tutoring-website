import Link from "next/link";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useFormatter, useTranslations } from "next-intl";
import SuperJSON from "superjson";
import {
  HEAD_APPROVAL_OPERATIONS,
  proposalConfirmation,
} from "~/lib/approval-policy";
import { isAssignmentOperation } from "~/lib/assignment-qualification";
import { eventTitle } from "~/lib/event-title";
import { api } from "~/trpc/react";
import { COMPONENT_OWNED_ERROR_META } from "~/trpc/query-client";
import { TimedActionDialog } from "~/app/_components/timed-action-dialog";
import { ApprovalReviewDetails } from "../approval-review-details";
import { AssignmentConfirmation } from "../assignment-confirmation";
import { FieldRequirement } from "../field-requirement";
import { ReviewDisclosure } from "../review-disclosure";
import { TranslationReviewError } from "../translation-review-error";
import { Button } from "../ui/button";
import { FieldError, useFormValidation } from "../ui/form-validation";
import { StatusToast } from "../ui/top-toast";
import type {
  ActionFailureHandler,
  ApprovalRequest,
  ClearActionFailureHandler,
} from "./types";

/** Show immutable proposed values alongside the target evidence; reviewer notes explain
 * the decision to the trainee and remain available after the request leaves the queue. */
export function RequestCard({
  request,
  canReview,
  canCancel,
  embedded = false,
  explicitRequest = false,
  refreshBlocked,
  writeInFlight = false,
  tryBeginWrite,
  endWrite,
  onChanged,
  onEmailRetryNeeded,
  onActionFailure,
  onClearActionFailure,
}: {
  request: ApprovalRequest;
  canReview: boolean;
  canCancel: boolean;
  embedded?: boolean;
  explicitRequest?: boolean;
  refreshBlocked: boolean;
  writeInFlight?: boolean;
  tryBeginWrite: (requestId: string) => boolean;
  endWrite: (requestId: string) => void;
  onChanged: (operation?: string) => Promise<void>;
  onEmailRetryNeeded: () => void;
  onActionFailure: ActionFailureHandler;
  onClearActionFailure: ClearActionFailureHandler;
}) {
  const t = useTranslations("approvals");
  const validationText = useTranslations("formValidation");
  const titles = useTranslations();
  const editing = useTranslations("signupEditing");
  const appeals = useTranslations("signupAppeal");
  const format = useFormatter();
  const [note, setNote] = useState("");
  const [password, setPassword] = useState("");
  const submittingRef = useRef(false);
  const [submitting, setSubmitting] = useState(false);
  const releaseSubmission = () => {
    submittingRef.current = false;
    setSubmitting(false);
    endWrite(request.id);
  };
  const {
    formRef: reviewContainerRef,
    attempted: reviewAttempted,
    markAttempted: markReviewAttempted,
    resetValidation: resetReviewValidation,
  } = useFormValidation<HTMLDivElement>();
  const [attemptedAction, setAttemptedAction] = useState<
    "approve" | "reject" | null
  >(null);
  const needsPassword =
    request.operation === "admin.setUserRole" ||
    request.operation === "admin.setMemberships";
  const headOnly =
    request.reviewerRoles?.every((role) => role === "HEAD") ??
    HEAD_APPROVAL_OPERATIONS.has(request.operation);
  const [confirming, setConfirming] = useState(false);
  const [overrideReview, setOverrideReview] = useState<{
    ticket?: string;
  } | null>(null);
  const [decisionErrorReported, setDecisionErrorReported] = useState(false);
  const [cancelErrorReported, setCancelErrorReported] = useState(false);
  const mountedRef = useRef(false);
  const dialogOpenRef = useRef(false);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  useLayoutEffect(() => {
    dialogOpenRef.current = Boolean(confirming || overrideReview);
  }, [confirming, overrideReview]);
  const decision = api.approval.decide.useMutation({
    meta: COMPONENT_OWNED_ERROR_META,
    onSuccess: async (result) => {
      try {
        onClearActionFailure(request.id);
        if (result?.emailSent === false) onEmailRetryNeeded();
        setConfirming(false);
        setPassword("");
        setOverrideReview(null);
        await onChanged(request.operation);
      } finally {
        releaseSubmission();
      }
    },
    onError: (error) => {
      releaseSubmission();
      if (!(mountedRef.current && dialogOpenRef.current)) {
        if (mountedRef.current) setDecisionErrorReported(true);
        onActionFailure(request.id, "decide", error.message);
      }
    },
    onSettled: () => {
      releaseSubmission();
    },
  });
  const cancel = api.approval.cancel.useMutation({
    meta: COMPONENT_OWNED_ERROR_META,
    onSuccess: async () => {
      try {
        onClearActionFailure(request.id);
        await onChanged(request.operation);
      } finally {
        releaseSubmission();
      }
    },
    onError: (error) => {
      releaseSubmission();
      if (mountedRef.current) setCancelErrorReported(true);
      onActionFailure(request.id, "cancel", error.message);
    },
    onSettled: () => {
      releaseSubmission();
    },
  });
  const pending = request.state === "PENDING";
  const busy =
    decision.isPending ||
    cancel.isPending ||
    submitting ||
    writeInFlight ||
    refreshBlocked;
  const payload: unknown = SuperJSON.deserialize(
    request.payload as unknown as Parameters<typeof SuperJSON.deserialize>[0],
  );
  const confirmation = proposalConfirmation(request.operation, payload);
  // Every reviewer sees the consequence of the immutable proposed action and
  // obtains their own ticket; the original proposer's ticket is never reused.
  const consequence =
    confirmation?.action === "SIGNUP_EDIT"
      ? editing("headConsequences")
      : confirmation?.action === "SIGNUP_UNASSIGN"
        ? appeals("unassignConsequences")
        : confirmation?.action === "SIGNUP_APPEAL"
          ? appeals(
              payload &&
                typeof payload === "object" &&
                "approve" in payload &&
                payload.approve === true
                ? "approveConsequences"
                : "rejectConsequences",
            )
          : t("confirmConsequences");
  const submitDecision = (
    input: Parameters<typeof decision.mutateAsync>[0],
  ): Promise<unknown> | false | undefined => {
    if (busy || submittingRef.current || !tryBeginWrite(request.id)) {
      return false;
    }
    submittingRef.current = true;
    setSubmitting(true);
    setDecisionErrorReported(false);
    onClearActionFailure(request.id);
    if (typeof decision.mutateAsync === "function") {
      return decision.mutateAsync(input).finally(() => {
        releaseSubmission();
      });
    }
    decision.mutate(input);
    return undefined;
  };
  const submitCancel = () => {
    if (busy || submittingRef.current || !tryBeginWrite(request.id)) return;
    submittingRef.current = true;
    setSubmitting(true);
    setCancelErrorReported(false);
    onClearActionFailure(request.id);
    if (typeof cancel.mutateAsync === "function") {
      void cancel
        .mutateAsync({ id: request.id })
        .catch(() => {
          /* The feature displays the cancellation error. */
        })
        .finally(() => {
          releaseSubmission();
        });
      return;
    }
    cancel.mutate({ id: request.id });
  };
  const approve = (ticket?: string) => {
    if (isAssignmentOperation(request.operation)) {
      setConfirming(false);
      setOverrideReview({ ticket });
      dialogOpenRef.current = true;
      return undefined;
    }
    const previousDialogOpen = dialogOpenRef.current;
    dialogOpenRef.current = false;
    const submission = submitDecision({
      id: request.id,
      approve: true,
      note,
      ticket,
      ...(needsPassword ? { confirmPassword: password } : {}),
    });
    if (submission !== false) setConfirming(false);
    else dialogOpenRef.current = previousDialogOpen;
    return submission;
  };
  const fallbackLocalError =
    (!confirming && !overrideReview && !decisionErrorReported
      ? decision.error
      : null) ?? (!cancelErrorReported ? cancel.error : null);
  return (
    <article className="card overflow-hidden">
      {overrideReview && isAssignmentOperation(request.operation) && (
        <AssignmentConfirmation
          operation={request.operation}
          payload={{
            ...(payload as object),
            ...(overrideReview.ticket ? { ticket: overrideReview.ticket } : {}),
          }}
          busy={decision.isPending || submitting}
          confirmBlocked={refreshBlocked || writeInFlight}
          error={decision.error?.message}
          onCancel={() => {
            decision.reset?.();
            setDecisionErrorReported(false);
            onClearActionFailure(request.id);
            setOverrideReview(null);
          }}
          onConfirm={(overrideTicket) =>
            submitDecision({
              id: request.id,
              approve: true,
              note,
              ticket: overrideReview.ticket,
              overrideTicket,
            })
          }
        />
      )}
      {confirming && confirmation && (
        <TimedActionDialog
          action={confirmation.action}
          target={confirmation.target}
          title={t("approve")}
          message={consequence}
          busy={decision.isPending || submitting}
          canConfirm={!refreshBlocked && !writeInFlight}
          error={decision.error?.message}
          onCancel={() => {
            decision.reset?.();
            setDecisionErrorReported(false);
            onClearActionFailure(request.id);
            setConfirming(false);
          }}
          onConfirm={approve}
        >
          <ApprovalReviewDetails
            operation={request.operation}
            payload={payload}
            targets={request.targets}
            compact
            busy={decision.isPending || submitting}
          />
          <p className="text-sm whitespace-pre-wrap">{note}</p>
        </TimedActionDialog>
      )}
      <div className="space-y-4 p-4 sm:p-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            {embedded ? (
              <h5 className="text-base font-semibold text-slate-900">
                {eventTitle(titles, {
                  operation: request.operation,
                  kind: "SUBMISSION",
                })}
              </h5>
            ) : (
              <h2 className="text-lg font-semibold text-slate-900">
                <Link
                  className="inline-flex min-h-11 items-center hover:underline lg:min-h-0"
                  href={`/admin/approvals?request=${encodeURIComponent(request.id)}`}
                >
                  {eventTitle(titles, {
                    operation: request.operation,
                    kind: "SUBMISSION",
                  })}
                </Link>
              </h2>
            )}
            <p className="mt-1 text-sm [overflow-wrap:anywhere] text-slate-500">
              {t("review.requestedBy", { name: request.requesterName })} ·{" "}
              {format.dateTime(new Date(request.createdAt), {
                dateStyle: "medium",
                timeStyle: "short",
              })}
            </p>
          </div>
          <span
            className={
              pending
                ? "badge-amber"
                : request.state === "APPROVED"
                  ? "badge-green"
                  : "badge-slate"
            }
          >
            {t(`states.${request.state}`)}
          </span>
        </div>
        <p
          className={
            pending
              ? "rounded-lg bg-amber-50 p-3 text-sm text-amber-950"
              : "text-sm text-slate-600"
          }
        >
          {t(
            request.operation === "program.setFeaturePending" &&
              request.state === "APPROVED"
              ? "review.featureApplied"
              : `effects.${request.state}`,
          )}
        </p>
        <ApprovalReviewDetails
          operation={request.operation}
          payload={payload}
          targets={request.targets}
          summaryOnly
        />
        <ReviewDisclosure
          title={t("review.reviewDetails")}
          defaultOpen={pending || explicitRequest}
          busy={busy || confirming || !!overrideReview}
          headingAs={embedded ? "h6" : "h3"}
        >
          <ApprovalReviewDetails
            operation={request.operation}
            payload={payload}
            targets={request.targets}
            hideSummary
            busy={busy || confirming || !!overrideReview}
          />
          {request.reviewedAt && (
            <div className="rounded-lg border-l-4 border-slate-300 bg-slate-50 p-4">
              <p className="text-xs font-medium [overflow-wrap:anywhere] text-slate-500">
                {request.state === "CANCELLED"
                  ? t("withdrawnBy", { name: request.requesterName })
                  : request.reviewerName}{" "}
                ·{" "}
                {request.reviewedAt &&
                  format.dateTime(new Date(request.reviewedAt), {
                    dateStyle: "medium",
                    timeStyle: "short",
                  })}
              </p>
              <p className="mt-2 text-sm whitespace-pre-wrap [overflow-wrap:anywhere]">
                {request.reviewNote}
              </p>
            </div>
          )}
          {pending && canReview && (
            <div
              ref={reviewContainerRef}
              className="space-y-3 border-t border-slate-100 pt-4"
            >
              {embedded ? (
                <p className="text-sm font-semibold text-slate-800">
                  {t("review.yourDecision")}
                </p>
              ) : (
                <h3 className="text-sm font-semibold text-slate-800">
                  {t("review.yourDecision")}
                </h3>
              )}
              <p className="text-sm text-slate-600">
                {t(
                  payload &&
                    typeof payload === "object" &&
                    ["approve", "accept", "overturn", "action"].some(
                      (key) => key in payload,
                    )
                    ? "review.decisionRequestHelp"
                    : "review.decisionHelp",
                )}
              </p>
              <div>
                <label className="block">
                  <span className="label">
                    {t("review.noteRequired")}
                    <FieldRequirement state="required" />
                  </span>
                  <textarea
                    className="input w-full"
                    rows={2}
                    maxLength={2000}
                    aria-invalid={
                      reviewAttempted && !note.trim() ? true : undefined
                    }
                    aria-describedby={
                      reviewAttempted && !note.trim()
                        ? `approval-note-err-${request.id}`
                        : undefined
                    }
                    value={note}
                    onChange={(e) => setNote(e.target.value)}
                    placeholder={t("noteHint")}
                  />
                </label>
                <FieldError id={`approval-note-err-${request.id}`}>
                  {reviewAttempted && !note.trim()
                    ? validationText("enterReason")
                    : null}
                </FieldError>
              </div>
              {needsPassword && (
                <div>
                  <label className="block">
                    <span className="label">{t("review.confirmPassword")}</span>
                    <input
                      type="password"
                      autoComplete="current-password"
                      className="input min-h-11 w-full lg:min-h-10"
                      aria-invalid={
                        reviewAttempted &&
                        attemptedAction === "approve" &&
                        !password
                          ? true
                          : undefined
                      }
                      aria-describedby={
                        reviewAttempted &&
                        attemptedAction === "approve" &&
                        !password
                          ? `approval-pw-err-${request.id}`
                          : undefined
                      }
                      value={password}
                      disabled={busy}
                      onChange={(event) => setPassword(event.target.value)}
                    />
                  </label>
                  <FieldError id={`approval-pw-err-${request.id}`}>
                    {reviewAttempted &&
                    attemptedAction === "approve" &&
                    !password
                      ? validationText("enterPassword")
                      : null}
                  </FieldError>
                </div>
              )}
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  className="btn-primary min-h-11 lg:min-h-10"
                  disabled={busy}
                  onClick={() => {
                    if (busy || submittingRef.current) return;
                    if (!note.trim() || (needsPassword && !password)) {
                      setAttemptedAction("approve");
                      markReviewAttempted();
                      return;
                    }
                    setAttemptedAction(null);
                    resetReviewValidation();
                    if (confirmation) setConfirming(true);
                    else {
                      const result = approve();
                      if (
                        result &&
                        typeof result === "object" &&
                        "catch" in result
                      ) {
                        void result.catch(() => {
                          /* The feature displays the decision error. */
                        });
                      }
                    }
                  }}
                >
                  {t("approve")}
                </button>
                <Button
                  variant="danger"
                  disabled={busy}
                  onClick={() => {
                    if (busy || submittingRef.current) return;
                    if (!note.trim()) {
                      setAttemptedAction("reject");
                      markReviewAttempted();
                      return;
                    }
                    setAttemptedAction(null);
                    resetReviewValidation();
                    const result = submitDecision({
                      id: request.id,
                      approve: false,
                      note,
                    });
                    if (
                      result &&
                      typeof result === "object" &&
                      "catch" in result
                    ) {
                      void result.catch(() => {
                        /* The feature displays the decision error. */
                      });
                    }
                  }}
                >
                  {t("reject")}
                </Button>
              </div>
            </div>
          )}
          {pending && !canReview && (
            <p className="rounded-lg bg-slate-50 p-3 text-sm text-slate-600">
              {t(
                headOnly
                  ? "review.headRequired"
                  : canCancel
                    ? "review.otherReviewer"
                    : "review.waitingReviewer",
              )}
            </p>
          )}
          {pending && canCancel && (
            <button
              type="button"
              className="btn-secondary min-h-11 lg:min-h-10"
              disabled={busy}
              onClick={submitCancel}
            >
              {t("cancel")}
            </button>
          )}
          {fallbackLocalError && (
            <StatusToast
              tone="error"
              announcement="alert"
              errorKey={`approval-local:${request.id}:${fallbackLocalError.message}`}
              onDismiss={() => {
                decision.reset?.();
                cancel.reset?.();
              }}
            >
              <TranslationReviewError message={fallbackLocalError.message} />
            </StatusToast>
          )}
          {canReview && !embedded && (
            <Link
              href={`/admin/audit?approval=${request.id}`}
              className="link text-xs"
            >
              {t("audit")}
            </Link>
          )}
        </ReviewDisclosure>
      </div>
    </article>
  );
}
