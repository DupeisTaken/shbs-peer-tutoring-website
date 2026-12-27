"use client";
import {
  HEAD_APPROVAL_OPERATIONS,
  APPROVAL_OPERATIONS,
} from "~/lib/approval-policy";

import Link from "next/link";
import { QueryClientContext } from "@tanstack/react-query";
import { trpcProcedureKey, trpcQueryKey } from "~/lib/trpc-query-key";
import { useWorkspaceRealtime } from "./use-workspace-realtime";
import { isAssignmentOperation } from "~/lib/assignment-qualification";
import { AssignmentConfirmation } from "./assignment-confirmation";
import { FieldRequirement } from "./field-requirement";
import { FieldError, useFormValidation } from "./ui/form-validation";
import { StatusToast } from "./ui/top-toast";
import {
  Suspense,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import {
  useSessionAccessDenied,
  useSessionPageScroll,
  useSessionViewState,
  useSessionViewVerified,
} from "./session-view-state";
import {
  viewEnum,
  viewFields,
  viewPage,
  viewIdentifier,
} from "~/lib/session-view-state";
import { useRouter, useSearchParams } from "next/navigation";
import { useFormatter, useTranslations } from "next-intl";
import SuperJSON from "superjson";
import {
  invalidateAndReport,
  type InvalidationTarget,
} from "~/lib/invalidate-refresh";
import { settleRefreshes } from "~/lib/settle-refreshes";
import { api, type RouterOutputs } from "~/trpc/react";
import { COMPONENT_OWNED_ERROR_META } from "~/trpc/query-client";
import { proposalConfirmation } from "~/lib/approval-policy";
import { eventTitle } from "~/lib/event-title";
import { TimedActionDialog } from "~/app/_components/timed-action-dialog";
import { ApprovalReviewDetails } from "./approval-review-details";
import { ReviewDisclosure } from "./review-disclosure";
import { Button, ChoiceButton } from "./ui/button";
import { FilterToolbar, InlineNotice, StatePanel } from "./ui/patterns";
import { QueryFeedback } from "./ui/query-feedback";
import { TranslationReviewError } from "./translation-review-error";
import { useSafeLocale } from "./use-safe-locale";
import { localizeClientError } from "~/lib/account-error-message";

type Request = RouterOutputs["approval"]["list"]["rows"][number];
type State = "PENDING" | "APPROVED" | "REJECTED" | "CANCELLED";
type ApprovalActionFailure = {
  id: number;
  requestId: string;
  action: "decide" | "cancel";
  errorKey: string;
  message: string;
};

/** Show immutable proposed values alongside the target evidence; reviewer notes explain
 * the decision to the trainee and remain available after the request leaves the queue. */
function RequestCard({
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
  request: Request;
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
  onActionFailure: (
    requestId: string,
    action: "decide" | "cancel",
    message: string,
  ) => void;
  onClearActionFailure: (requestId: string) => void;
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
  const [attemptedAction, setAttemptedAction] = useState<"approve" | "reject" | null>(null);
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
                      if (result && typeof result === "object" && "catch" in result) {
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
                    if (result && typeof result === "object" && "catch" in result) {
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

function ApprovalQueue({
  reviewer,
  requestId,
  allStatuses,
  embedded = false,
  searchParams,
  onReplaceUrl,
  onActionFailure,
  onClearActionFailure,
}: {
  reviewer: boolean;
  requestId?: string;
  allStatuses: boolean;
  embedded?: boolean;
  searchParams?: URLSearchParams;
  onReplaceUrl?: (url: string) => void;
  onActionFailure: (
    requestId: string,
    action: "decide" | "cancel",
    message: string,
  ) => void;
  onClearActionFailure: (requestId: string) => void;
}) {
  const t = useTranslations("approvals");
  const recovery = useTranslations("managementRecovery");
  const common = useTranslations("common");
  const workflows = useTranslations("workflows");
  const locale = useSafeLocale();
  const [emailRetryNotice, setEmailRetryNotice] = useState(false);
  const [savedSeq, setSavedSeq] = useState(0);
  const paramsString = embedded ? "" : (searchParams?.toString() ?? "");
  const selectedStatus = embedded ? null : (searchParams?.get("status") ?? null);
  const selectedPage = embedded ? 0 : Number(searchParams?.get("page") ?? 0);
  const urlState: State | "" =
    selectedStatus &&
    ["PENDING", "APPROVED", "REJECTED", "CANCELLED"].includes(selectedStatus)
      ? (selectedStatus as State)
      : allStatuses || !reviewer
        ? ""
        : "PENDING";
  const explicit =
    !embedded &&
    (Boolean(
      (searchParams?.has("status") ?? false) ||
        (searchParams?.has("page") ?? false) ||
        (searchParams?.has("requester") ?? false),
    ) ||
      !!requestId);
  const urlPage = viewPage(selectedPage) ?? 0;
  const [knownRequesterKey, setKnownRequesterKey] = useState<string | null>(
    null,
  );
  const requesters =
    knownRequesterKey === null
      ? null
      : (JSON.parse(knownRequesterKey) as string[]);
  const [accessDenied, setAccessDenied] = useState(false);
  const verified = useSessionViewVerified();
  const [embeddedView, setEmbeddedView] = useState<{
    state: State | "";
    page: number;
    requesterId: string;
  }>({
    state: reviewer ? "PENDING" : "",
    page: 0,
    requesterId: "",
  });
  const [remembered, setRemembered] = useSessionViewState<{
    state: State | "";
    page: number;
    requesterId: string;
  }>({
    id: "approvals.list.v1",
    initialState: {
      state: reviewer ? "PENDING" : "",
      page: 0,
      requesterId: "",
    },
    scope: reviewer ? "reviewer" : "own",
    enabled: !embedded && !accessDenied,
    parse: viewFields({
      state: viewEnum(["", "PENDING", "APPROVED", "REJECTED", "CANCELLED"]),
      page: viewPage,
      // Shape-check while loading; validate against the full current requester catalogue after success.
      requesterId: (value) =>
        !reviewer
          ? value === ""
            ? ""
            : undefined
          : requesters === null
            ? viewIdentifier(value)
            : viewEnum(["", ...requesters])(value),
    }),
  });
  const rawRequester =
    !embedded && reviewer ? (searchParams?.get("requester") ?? "") : "";
  const urlRequester =
    requesters !== null && !requesters.includes(rawRequester)
      ? ""
      : (viewIdentifier(rawRequester) ?? "");
  const [pendingUrlView, setPendingUrlView] = useState<{
    query: string;
    value: typeof remembered;
  } | null>(null);
  // Keep a control's immediate response while Next commits router.replace. A
  // different URL (including a banner link) always starts with its explicit values.
  const current = embedded
    ? embeddedView
    : pendingUrlView?.query === paramsString
      ? pendingUrlView.value
      : explicit
        ? { state: urlState, page: urlPage, requesterId: urlRequester }
        : remembered;
  const { state, page, requesterId } = current;
  useEffect(() => {
    if (!embedded && explicit && verified && !requestId)
      setRemembered({
        state: urlState,
        page: urlPage,
        requesterId: urlRequester,
      });
  }, [
    embedded,
    explicit,
    verified,
    requestId,
    urlState,
    urlPage,
    urlRequester,
    setRemembered,
  ]);
  // Persist list state in the URL on the standalone route; embedded mode stays strictly local.
  const navigateList = (
    change: Partial<{ state: State | ""; page: number; requesterId: string }>,
  ) => {
    if (embedded) {
      setEmbeddedView((old) => ({ ...old, ...change }));
      return;
    }
    const next = { state, page, requesterId, ...change };
    setPendingUrlView({ query: paramsString, value: next });
    setRemembered(next);
    const search = new URLSearchParams({ status: next.state || "all" });
    if (next.page) search.set("page", String(next.page));
    if (next.requesterId) search.set("requester", next.requesterId);
    onReplaceUrl?.(`/admin/approvals?${search.toString()}`);
  };
  const utils = api.useUtils();
  const queryClient = useContext(QueryClientContext);
  const queueInput = {
    state: requestId ? undefined : state || undefined,
    page: requestId ? 0 : page,
    requesterId: requestId ? undefined : requesterId || undefined,
    requestId,
  };
  const queue = api.approval.list.useQuery(queueInput, {
    enabled: !accessDenied,
  });
  useWorkspaceRealtime({
    enabled: !accessDenied,
    topics: ["staff", "resync"],
    onEvent: () => {
      void utils.approval.list.invalidate(undefined, undefined, {
        cancelRefetch: false,
      });
    },
  });
  const denied = useSessionAccessDenied({
    ...queue,
    denialKey: "approval-queue",
    queryKey: trpcQueryKey(api.approval.list, ["approval", "list"], queueInput),
  });
  if (accessDenied !== denied) setAccessDenied(denied);
  useEffect(() => {
    if (!denied || !queryClient) return;
    queryClient.removeQueries({
      queryKey: trpcProcedureKey(api.approval.list, ["approval", "list"]),
      exact: false,
    });
  }, [denied, queryClient]);
  const requesterKey = queue.data
    ? JSON.stringify(queue.data.requesters.map((user) => user.id))
    : null;
  // Catalogue changes validate recalled filters in the same render cycle;
  // temporary read failures retain the last authorized catalogue.
  if (requesterKey !== null && !denied && requesterKey !== knownRequesterKey)
    setKnownRequesterKey(requesterKey);
  useSessionPageScroll({
    id: "approvals",
    scope: JSON.stringify([requestId ?? "all", state, page, requesterId]),
    ready: !!queue.data,
    enabled: !embedded && !denied,
  });
  const [refreshing, setRefreshing] = useState(false);
  const [refreshFailed, setRefreshFailed] = useState(false);
  const [activeWriteIds, setActiveWriteIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const activeWriteIdsRef = useRef<Set<string>>(new Set());
  const refreshInFlight = useRef(false);
  const refreshPromiseRef = useRef<Promise<void> | null>(null);
  const dirtyOperationsRef = useRef<Set<string>>(new Set());
  const dirtyNeedsPassRef = useRef(false);
  const failedOperationsRef = useRef<Set<string>>(new Set());

  const tryBeginWrite = (id: string) => {
    if (
      activeWriteIdsRef.current.has(id) ||
      refreshInFlight.current ||
      refreshFailed
    ) {
      return false;
    }
    activeWriteIdsRef.current.add(id);
    setActiveWriteIds(new Set(activeWriteIdsRef.current));
    return true;
  };

  const endWrite = (id: string) => {
    if (!activeWriteIdsRef.current.delete(id)) return;
    setActiveWriteIds(new Set(activeWriteIdsRef.current));
  };

  const collectRefreshReads = (operations: Iterable<string>) => {
    const reads: (() => Promise<unknown>)[] = [
      async () => {
        const result = await queue.refetch({ throwOnError: true });
        if (result?.error) {
          throw result.error instanceof Error
            ? result.error
            : new Error(result.error.message);
        }
      },
    ];
    const seen = new Set<InvalidationTarget>();
    const add = (target?: InvalidationTarget) => {
      if (!target?.invalidate || seen.has(target)) return;
      seen.add(target);
      reads.push(() => invalidateAndReport(target));
    };
    add(utils.admin?.navQueueCounts);
    add(utils.admin?.activitySummary);
    add(utils.admin?.auditLog);
    add(utils.admin?.auditLogPage);
    add(utils.notification);
    // An applied/rejected/cancelled proposal changes domain caches and task counts
    // across inactive tabs as well as the current approval queue.
    for (const operation of operations) {
      const entity = APPROVAL_OPERATIONS[operation];
      if (entity === "TutorApplication") {
        add(utils.tutor?.myInterviews);
        add(utils.interviewManagement?.options);
        add(utils.personalSchedule?.interviews);
        add(utils.admin?.tutorApplications);
        add(utils.admin?.tutors);
        add(utils.admin?.assignmentMatchingContext);
        add(utils.admin?.registrationCodes);
        add(utils.admin?.adjustments);
        add(utils.admin?.periodSummary);
      } else if (entity === "Room" || entity === "RoomUnavailability") {
        add(utils.admin?.rooms);
        add(utils.admin?.patrolOrder);
        add(utils.admin?.pairings);
        add(utils.tutor?.rooms);
        add(utils.tutor?.schedule);
        add(utils.sessionPlanning?.agenda);
      } else if (entity === "Tutor" || entity === "TutorStatusRequest") {
        add(utils.admin?.tutors);
        add(utils.admin?.tutorRequests);
        add(utils.admin?.tutees);
        add(utils.admin?.pairings);
        add(utils.admin?.accounts);
        add(utils.admin?.assignmentWorkloads);
        add(utils.admin?.assignmentMatchingContext);
        add(utils.admin?.pendingSignupCount);
        add(utils.admin?.subjectEligibility);
        add(utils.subjectAvailability);
        add(utils.qualificationApplication?.mine);
        add(utils.interviewManagement?.options);
        add(utils.tutorDetails);
        add(utils.studentWorkflow);
        add(utils.student?.me);
        add(utils.tutor?.me);
        add(utils.tutor?.myStatusRequest);
        add(utils.tutor?.myPairings);
        add(utils.tutor?.workloadPreference);
      } else if (
        entity === "Tutee" ||
        entity === "StudentSurvey" ||
        entity === "TuteeRemovalRequest" ||
        entity === "StudentRequestReview" ||
        entity === "StudentSignupAppeal"
      ) {
        add(utils.admin?.tutees);
        add(utils.admin?.tuteeStats);
        add(utils.admin?.tuteeRemovalRequests);
        add(utils.admin?.pendingSignupCount);
        add(utils.admin?.pairings);
        add(utils.admin?.accounts);
        add(utils.admin?.assignmentWorkloads);
        add(utils.admin?.assignmentMatchingContext);
        add(utils.tuteeHistory);
        add(utils.studentWorkflow);
        add(utils.student?.me);
        add(utils.tutor?.myPairings);
        add(utils.tutor?.workloadPreference);
      } else if (entity === "Pairing" || entity === "PairingGroup") {
        add(utils.admin?.pairings);
        add(utils.admin?.assignmentWorkloads);
        add(utils.admin?.assignmentMatchingContext);
        add(utils.tutor?.myPairings);
        add(utils.tutor?.schedule);
        add(utils.tutor?.workloadPreference);
        add(utils.student?.me);
        add(utils.studentWorkflow);
        add(utils.pairingGroups);
        add(utils.sessionPlanning?.agenda);
      } else if (entity === "TutorMeeting" || entity === "MeetingAttendance") {
        add(utils.admin?.meetings);
        add(utils.admin?.meetingPeriods);
        add(utils.admin?.periodSummary);
        add(utils.tutor?.myMeetings);
        add(utils.tutor?.meetingRecords);
        add(utils.tutor?.meetingPeriods);
        add(utils.personalSchedule?.meetings);
        add(utils.personalSchedule?.meetingDetail);
      } else if (entity === "ServiceHourAdjustment") {
        add(utils.admin?.adjustments);
        add(utils.admin?.periodSummary);
        add(utils.tutor?.myMonthlyTotal);
        add(utils.schoolHours);
        add(utils.monthlyHours);
      } else if (entity === "Announcement") {
        add(utils.admin?.announcements);
        add(utils.tutor?.myAnnouncements);
      } else if (entity === "TimeSlot") {
        add(utils.admin?.timeSlots);
        add(utils.admin?.rooms);
        add(utils.admin?.pairings);
        add(utils.admin?.assignmentWorkloads);
        add(utils.admin?.assignmentMatchingContext);
        add(utils.tutor?.myPairings);
        add(utils.tutor?.schedule);
        add(utils.tutor?.workloadPreference);
        add(utils.student?.me);
        add(utils.studentWorkflow?.mine);
        add(utils.pairingGroups?.mine);
        add(utils.sessionPlanning?.agenda);
      } else if (
        entity === "Subject" ||
        entity === "SubjectLevel" ||
        entity === "CourseGroup"
      ) {
        add(utils.admin?.subjects);
        add(utils.admin?.courseGroups);
        add(utils.admin?.subjectLevels);
        add(utils.admin?.subjectEligibility);
        add(utils.admin?.assignmentMatchingContext);
        add(utils.subjectAvailability);
      } else if (entity === "PolicyDocument") {
        add(utils.admin?.policies);
        add(utils.admin?.policyArchives);
        add(utils.student?.policy);
        add(utils.studentWorkflow?.policyStatus);
      } else if (entity === "DisciplinaryCard" || entity === "StudentAppeal") {
        add(utils.admin?.disciplinaryCards);
        add(utils.admin?.tutees);
        add(utils.admin?.tuteeStats);
        add(utils.admin?.tuteeRemovalRequests);
        add(utils.student?.appeals);
        add(utils.student?.me);
        add(utils.tutor?.myTuteeDiscipline);
      } else if (
        entity === "User" ||
        entity === "CrewStatusRequest" ||
        entity === "CrewApplication"
      ) {
        add(utils.admin?.accounts);
        add(utils.admin?.tutors);
        add(utils.admin?.assignmentMatchingContext);
        add(utils.admin?.tutees);
        add(utils.admin?.appeals);
        add(utils.admin?.crewRoster);
        add(utils.admin?.crewRequests);
        add(utils.admin?.crewApplications);
        add(utils.admin?.crewSummary);
        add(utils.admin?.crewIssuedCodes);
        add(utils.admin?.registrationCodes);
        add(utils.account?.me);
        add(utils.messaging?.permission);
        add(utils.messaging?.userPermission);
      } else if (
        entity === "ProgramSettings" ||
        entity === "Term" ||
        entity === "ProgramFeature" ||
        entity === "NextRecruitmentPreparation"
      ) {
        add(utils.program);
        add(utils.admin?.terms);
        add(utils.admin?.currentPeriod);
        add(utils.admin?.refreshSchedule);
      } else if (entity === "ScheduledProgramRefresh") {
        add(utils.admin?.refreshSchedule);
        add(utils.admin?.currentPeriod);
        add(utils.program?.nextRecruitment);
      } else if (entity === "ProgramCalendarDay") {
        add(utils.program);
        add(utils.sessionPlanning);
        add(utils.tutor?.schedule);
      } else if (entity === "SchoolCalendarDay") {
        add(utils.student?.calendar);
        add(utils.program?.schoolCalendar);
        add(utils.sessionPlanning);
        add(utils.student?.me);
      } else if (entity === "SchoolHoursSchedule") {
        add(utils.schoolHours);
        add(utils.monthlyHours);
        add(utils.admin?.periodSummary);
      } else if (entity === "Session") {
        add(utils.admin?.sessions);
        add(utils.admin?.sessionFlags);
        add(utils.admin?.periodSummary);
        add(utils.admin?.disciplinaryCards);
        add(utils.corrections);
        add(utils.tutor?.mySessions);
        add(utils.tutor?.myMonthlyTotal);
        add(utils.student?.me);
        add(utils.schoolHours);
        add(utils.monthlyHours);
      } else if (entity === "Patrol") {
        add(utils.corrections);
        add(utils.admin?.sessionFlags);
        add(utils.admin?.crewRoster);
        add(utils.admin?.crewSummary);
        add(utils.tutor?.myCrew);
      } else if (entity === "SessionFlag") {
        add(utils.admin?.sessionFlags);
        add(utils.admin?.sessions);
        add(utils.admin?.adjustments);
        add(utils.admin?.periodSummary);
        add(utils.tutor?.myMonthlyTotal);
        add(utils.schoolHours);
        add(utils.monthlyHours);
      } else if (entity === "RegistrationCode") {
        add(utils.admin?.registrationCodes);
        add(utils.admin?.tutorApplications);
        add(utils.admin?.crewApplications);
        add(utils.admin?.crewIssuedCodes);
      } else if (entity === "Language") {
        add(utils.i18n);
        add(utils.localization);
      } else if (entity === "MessagePermission" || entity === "DirectMessage") {
        add(utils.messaging);
      } else if (entity === "HistoricalAcademicRecord") {
        add(utils.historicalAcademics);
        add(utils.admin?.accounts);
        add(utils.admin?.tutees);
        add(utils.admin?.tutors);
        add(utils.tuteeHistory);
      } else if (entity === "AccountAppeal") {
        add(utils.admin?.appeals);
        add(utils.admin?.accounts);
      } else if (
        entity === "HomeContent" ||
        entity === "NewsPost" ||
        entity === "LandingSection" ||
        entity === "CustomPage" ||
        entity === "HomeImage" ||
        entity === "PageLayout"
      ) {
        add(utils.home);
      } else if (entity === "MessageOverride") {
        add(utils.localization);
        add(utils.translationReview);
      } else if (entity === "TranslationDraft") {
        add(utils.translationReview);
        add(utils.localization);
        add(utils.home);
      } else if (entity === "StudentSettings") {
        add(utils.student?.feedbackSettings);
        add(utils.student?.feedbackList);
        add(utils.student?.feedbackListPage);
      } else if (
        entity === "RecoveryAction" ||
        entity === "RecoveryCheckpoint"
      ) {
        add(utils.recovery);
        add(utils.admin?.tutorApplications);
        add(utils.admin?.tutors);
        add(utils.admin?.assignmentMatchingContext);
        add(utils.admin?.tutees);
        add(utils.admin?.pairings);
        add(utils.admin?.accounts);
        add(utils.admin?.registrationCodes);
      } else if (entity === "AuditLog") {
        add(utils.admin?.auditFilterOptions);
      }
    }
    return reads;
  };

  const refresh = (operation?: string): Promise<void> => {
    if (operation) {
      dirtyOperationsRef.current.add(operation);
    }
    dirtyNeedsPassRef.current = true;
    if (refreshInFlight.current) {
      return refreshPromiseRef.current ?? Promise.resolve();
    }
    refreshInFlight.current = true;
    setRefreshing(true);
    const run = (async () => {
      try {
        while (dirtyNeedsPassRef.current) {
          dirtyNeedsPassRef.current = false;
          const batchOperations = new Set<string>([
            ...failedOperationsRef.current,
            ...dirtyOperationsRef.current,
          ]);
          dirtyOperationsRef.current.clear();
          const reads = collectRefreshReads(batchOperations);
          try {
            await settleRefreshes(reads);
            failedOperationsRef.current.clear();
            setRefreshFailed(false);
          } catch {
            for (const op of batchOperations) {
              failedOperationsRef.current.add(op);
            }
            for (const op of dirtyOperationsRef.current) {
              failedOperationsRef.current.add(op);
            }
            dirtyOperationsRef.current.clear();
            dirtyNeedsPassRef.current = false;
            setRefreshFailed(true);
            break;
          }
        }
      } finally {
        refreshInFlight.current = false;
        refreshPromiseRef.current = null;
        setRefreshing(false);
      }
    })();
    refreshPromiseRef.current = run;
    return run;
  };
  if (denied)
    return (
      <StatePanel
        kind="denied"
        as={embedded ? "h4" : "h1"}
        title={recovery("denied", { section: t("title") })}
      >
        {localizeClientError(
          queue.error,
          locale,
          recovery("denied", { section: t("title") }),
        )}
      </StatePanel>
    );
  return (
    <div className="space-y-6">
      {embedded ? (
        <div>
          <h4 className="text-base font-semibold text-slate-900">
            {t(reviewer ? "reviewQueue" : "myRequests")}
          </h4>
          <p className="muted mt-1 text-sm">
            {t(reviewer ? "subtitle" : "ownSubtitle")}
          </p>
        </div>
      ) : (
        <header>
          <h1 className="page-title">{t("title")}</h1>
          <p className="mt-2 text-sm font-semibold text-slate-800">
            {t(reviewer ? "reviewQueue" : "myRequests")}
          </p>
          <p className="muted mt-2 max-w-2xl">
            {t(reviewer ? "subtitle" : "ownSubtitle")}
          </p>
          <p className="muted mt-2 max-w-2xl text-sm">{t("reviewPermissions")}</p>
        </header>
      )}
      {refreshFailed && (
        <InlineNotice
          tone="warning"
          announcement="alert"
          action={
            <Button
              size="compact"
              disabled={refreshing}
              onClick={() => void refresh()}
            >
              {recovery("retry", { section: t("title") })}
            </Button>
          }
        >
          {recovery("refreshFailed", { section: t("title") })}
        </InlineNotice>
      )}
      <div className="card p-4">
        <FilterToolbar
          label={t("status")}
          summary={
            queue.data ? (
              <p role="status" className="muted text-sm">
                {t("count", { count: queue.data.total })}
              </p>
            ) : undefined
          }
        >
          {!requestId && (
            <div
              role="group"
              aria-label={t("status")}
              className="flex flex-wrap gap-2"
            >
              {(
                ["PENDING", "APPROVED", "REJECTED", "CANCELLED", ""] as const
              ).map((value) => (
                <ChoiceButton
                  key={value}
                  selected={state === value}
                  onClick={() => navigateList({ state: value, page: 0 })}
                >
                  {value ? t(`states.${value}`) : t("allStates")}
                </ChoiceButton>
              ))}
            </div>
          )}
          {queue.data?.canReview && !requestId && (!embedded || reviewer) && (
            <label className="min-w-48">
              <span className="label">{t("requester")}</span>
              {/* Native inputs declare their own padding/min-height after shared
                  controls; keep this toolbar's desktop baseline explicit. */}
              <select
                className="select control-compact mt-1 block w-full lg:min-h-8 lg:py-1"
                value={requesterId}
                onChange={(e) =>
                  navigateList({ requesterId: e.target.value, page: 0 })
                }
              >
                <option value="">{t("allUsers")}</option>
                {queue.data.requesters.map((u) => (
                  <option key={u.id} value={u.id}>
                    {u.label}
                  </option>
                ))}
              </select>
            </label>
          )}
          <Button
            size="compact"
            onClick={() => void refresh()}
            disabled={queue.isFetching}
          >
            {t("refresh")}
          </Button>
          {queue.data?.canReview && !queue.error && (!embedded || reviewer) && (
            <ReviewerNotificationRefresh />
          )}
          {requestId && !embedded && (
            <Link className="link" href="/admin/approvals?status=all">
              {t("allRequests")}
            </Link>
          )}
        </FilterToolbar>
      </div>
      {savedSeq > 0 && (
        <StatusToast
          key={`approval-saved-${savedSeq}`}
          tone="success"
          announcement="status"
          onDismiss={() => setSavedSeq(0)}
        >
          {workflows("saved")}
        </StatusToast>
      )}
      {emailRetryNotice && (
        <InlineNotice
          tone="warning"
          announcement="status"
          action={
            <Button
              size="compact"
              onClick={() => setEmailRetryNotice(false)}
            >
              {common("dismiss")}
            </Button>
          }
        >
          <p>{t("emailRetry")}</p>
        </InlineNotice>
      )}
      <QueryFeedback
        hasData={queue.data !== undefined}
        loading={queue.isLoading}
        error={!!queue.error}
        retrying={queue.isFetching}
        headingAs={embedded ? "p" : "h2"}
        loadingTitle={t("loading")}
        errorTitle={recovery("loadFailed", { section: t("title") })}
        errorDetail={queue.error?.message}
        retryLabel={recovery("retry", { section: t("title") })}
        onRetry={() => void queue.refetch()}
      />
      {queue.data?.rows.map((request) => (
        <RequestCard
          key={request.id}
          request={request}
          embedded={embedded}
          explicitRequest={Boolean(requestId)}
          canReview={
            (!embedded || reviewer) &&
            // The server evaluates payload-dependent reversals and live reviewer authority.
            (request.canDecide ??
              (queue.data.canReview &&
                (request.requesterId !== queue.data.viewerId ||
                  queue.data.headReviewer) &&
                (!HEAD_APPROVAL_OPERATIONS.has(request.operation) ||
                  queue.data.headReviewer)))
          }
          canCancel={request.requesterId === queue.data.viewerId}
          refreshBlocked={refreshing || refreshFailed}
          writeInFlight={activeWriteIds.has(request.id)}
          tryBeginWrite={tryBeginWrite}
          endWrite={endWrite}
          onChanged={async (operation) => {
            if (embedded) setSavedSeq((value) => value + 1);
            await refresh(operation);
          }}
          onEmailRetryNeeded={() => setEmailRetryNotice(true)}
          onActionFailure={onActionFailure}
          onClearActionFailure={onClearActionFailure}
        />
      ))}
      {queue.data?.total === 0 && (
        <div className="card p-10 text-center">
          <p className="font-medium text-slate-800">{t("empty")}</p>
          <p className="muted mt-2 text-sm">
            {t(
              requestId
                ? "missingHint"
                : reviewer
                  ? "emptyHint"
                  : "ownEmptyHint",
            )}
          </p>
          {requestId && !embedded && (
            <Link
              className="link mt-3 inline-block"
              href="/admin/approvals?status=all"
            >
              {t("allRequests")}
            </Link>
          )}
        </div>
      )}
      {/* A resolved final row can leave a stale nonzero page. Keep its way back
          even when the refreshed total fits on one page (or is now empty). */}
      {!requestId && queue.data && (queue.data.total > 25 || page > 0) && (
        <div className="flex gap-2">
          <button
            type="button"
            className="btn-secondary"
            disabled={page === 0 || queue.isFetching}
            onClick={() => navigateList({ page: page - 1 })}
          >
            {t("previous")}
          </button>
          <button
            type="button"
            className="btn-secondary"
            disabled={(page + 1) * 25 >= queue.data.total || queue.isFetching}
            onClick={() => navigateList({ page: page + 1 })}
          >
            {t("next")}
          </button>
        </div>
      )}
    </div>
  );
}

/** This deliberate staff write fills missing reviewer notices without replaying
 * decisions. Its lifetime and same-turn guard are independent of list refresh. */
function ReviewerNotificationRefresh() {
  const t = useTranslations("approvals");
  const locale = useSafeLocale();
  const reconcile = api.notification.reconcileManagementReviews.useMutation();
  const inFlight = useRef(false);
  const [pending, setPending] = useState(false);
  const [result, setResult] = useState<{
    pending: number;
    created: number;
  } | null>(null);
  const [error, setError] = useState<string | null>(null);
  return (
    <div className="space-y-2">
      <Button
        size="compact"
        disabled={pending}
        onClick={async () => {
          if (inFlight.current) return;
          inFlight.current = true;
          setPending(true);
          setResult(null);
          setError(null);
          try {
            setResult(await reconcile.mutateAsync());
          } catch (failure) {
            setError(
              localizeClientError(
                failure instanceof Error ? failure : undefined,
                locale,
                t("reviewerNoticesFailed"),
              ),
            );
          } finally {
            inFlight.current = false;
            setPending(false);
          }
        }}
      >
        {t(pending ? "reviewerNoticesPending" : "reviewerNoticesRefresh")}
      </Button>
      {result && (
        <p role="status" className="max-w-xl text-sm text-slate-700">
          {t("reviewerNoticesResult", result)}
        </p>
      )}
      {error && (
        <p role="alert" className="max-w-xl text-sm text-red-700">
          {error}
        </p>
      )}
    </div>
  );
}

function LinkedQueue({
  reviewer,
  onActionFailure,
  onClearActionFailure,
}: {
  reviewer: boolean;
  onActionFailure: (
    requestId: string,
    action: "decide" | "cancel",
    message: string,
  ) => void;
  onClearActionFailure: (requestId: string) => void;
}) {
  const router = useRouter();
  const params = useSearchParams();
  // A banner or detail link starts a fresh list view rather than retaining hidden filters.
  return (
    <ApprovalQueue
      key={params.toString()}
      reviewer={reviewer}
      requestId={params.get("request") ?? undefined}
      allStatuses={params.get("status") === "all"}
      searchParams={params}
      onReplaceUrl={(url) => router.replace(url, { scroll: false })}
      onActionFailure={onActionFailure}
      onClearActionFailure={onClearActionFailure}
    />
  );
}

export function ManagementActions({
  reviewer,
  embedded = false,
}: {
  reviewer: boolean;
  embedded?: boolean;
}) {
  const t = useTranslations("approvals");
  const failureSeqRef = useRef(0);
  const mountedRef = useRef(false);
  const [actionFailures, setActionFailures] = useState<
    ApprovalActionFailure[]
  >([]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const reportActionFailure = useCallback(
    (requestId: string, action: "decide" | "cancel", message: string) => {
      const seq = ++failureSeqRef.current;
      const errorKey = `approval-${action}:${requestId}:${seq}`;
      if (!mountedRef.current) {
        if (typeof window !== "undefined") {
          window.dispatchEvent(
            new CustomEvent("admin-save-result", {
              detail: { kind: "error", message, errorKey },
            }),
          );
        }
        return;
      }
      setActionFailures((current) => [
        ...current.filter((item) => item.requestId !== requestId),
        { id: seq, requestId, action, errorKey, message },
      ]);
    },
    [],
  );

  const clearActionFailure = useCallback((requestId: string) => {
    setActionFailures((current) => {
      const next = current.filter((item) => item.requestId !== requestId);
      return next.length === current.length ? current : next;
    });
  }, []);

  const dismissActionFailure = useCallback((id: number) => {
    setActionFailures((current) => current.filter((item) => item.id !== id));
  }, []);

  const failureToasts = actionFailures.map((failure) => (
    <StatusToast
      key={failure.errorKey}
      tone="error"
      announcement="alert"
      errorKey={failure.errorKey}
      onDismiss={() => dismissActionFailure(failure.id)}
    >
      <TranslationReviewError message={failure.message} />
    </StatusToast>
  ));

  if (embedded) {
    return (
      <>
        {failureToasts}
        <ApprovalQueue
          reviewer={reviewer}
          allStatuses={!reviewer}
          embedded
          onActionFailure={reportActionFailure}
          onClearActionFailure={clearActionFailure}
        />
      </>
    );
  }
  return (
    <>
      {failureToasts}
      <Suspense
        fallback={
          <p role="status" className="muted">
            {t("loading")}
          </p>
        }
      >
        <LinkedQueue
          reviewer={reviewer}
          onActionFailure={reportActionFailure}
          onClearActionFailure={clearActionFailure}
        />
      </Suspense>
    </>
  );
}
