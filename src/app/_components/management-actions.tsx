"use client";
import {
  HEAD_APPROVAL_OPERATIONS,
  APPROVAL_OPERATIONS,
} from "~/lib/approval-policy";

import Link from "next/link";
import { QueryClientContext } from "@tanstack/react-query";
import { trpcProcedureKey, trpcQueryKey } from "~/lib/trpc-query-key";
import { isAssignmentOperation } from "~/lib/assignment-qualification";
import { AssignmentConfirmation } from "./assignment-confirmation";
import { FieldRequirement } from "./field-requirement";
import { FieldError, useFormValidation } from "./ui/form-validation";
import { Suspense, useContext, useEffect, useRef, useState } from "react";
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
import { settleRefreshes } from "~/lib/settle-refreshes";
import { api, type RouterOutputs } from "~/trpc/react";
import { proposalConfirmation } from "~/lib/approval-policy";
import { eventTitle } from "~/lib/event-title";
import { TimedActionDialog } from "~/app/_components/timed-action-dialog";
import { ApprovalReviewDetails } from "./approval-review-details";
import { ReviewDisclosure } from "./review-disclosure";
import { Button, ChoiceButton } from "./ui/button";
import { FilterToolbar, InlineNotice, StatePanel } from "./ui/patterns";
import { QueryFeedback } from "./ui/query-feedback";
import { TranslationReviewError } from "./translation-review-error";

type Request = RouterOutputs["approval"]["list"]["rows"][number];
type State = "PENDING" | "APPROVED" | "REJECTED" | "CANCELLED";

/** Show immutable proposed values alongside the target evidence; reviewer notes explain
 * the decision to the trainee and remain available after the request leaves the queue. */
function RequestCard({
  request,
  canReview,
  canCancel,
  embedded = false,
  onChanged,
  onEmailRetryNeeded,
}: {
  request: Request;
  canReview: boolean;
  canCancel: boolean;
  embedded?: boolean;
  onChanged: (operation?: string) => Promise<void>;
  onEmailRetryNeeded: () => void;
}) {
  const t = useTranslations("approvals");
  const validationText = useTranslations("formValidation");
  const titles = useTranslations();
  const editing = useTranslations("signupEditing");
  const appeals = useTranslations("signupAppeal");
  const format = useFormatter();
  const [note, setNote] = useState("");
  const [password, setPassword] = useState("");
  const {
    formRef: reviewContainerRef,
    attempted: reviewAttempted,
    markAttempted: markReviewAttempted,
    resetValidation: resetReviewValidation,
  } = useFormValidation<HTMLDivElement>();
  const [attemptedAction, setAttemptedAction] = useState<"approve" | "reject" | null>(null);
  const needsPassword = request.operation === "admin.setUserRole";
  const headOnly =
    request.reviewerRoles?.every((role) => role === "HEAD") ??
    HEAD_APPROVAL_OPERATIONS.has(request.operation);
  const [confirming, setConfirming] = useState(false);
  const [overrideReview, setOverrideReview] = useState<{
    ticket?: string;
  } | null>(null);
  const decision = api.approval.decide.useMutation({
    onSuccess: async (result) => {
      if (result?.emailSent === false) onEmailRetryNeeded();
      setConfirming(false);
      setPassword("");
      setOverrideReview(null);
      await onChanged(request.operation);
    },
  });
  const cancel = api.approval.cancel.useMutation({
    onSuccess: () => onChanged(request.operation),
  });
  const pending = request.state === "PENDING";
  const busy = decision.isPending || cancel.isPending;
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
  const approve = (ticket?: string) => {
    setConfirming(false);
    if (isAssignmentOperation(request.operation)) setOverrideReview({ ticket });
    else
      return decision.mutateAsync({
        id: request.id,
        approve: true,
        note,
        ticket,
        ...(needsPassword ? { confirmPassword: password } : {}),
      });
  };
  return (
    <article className="card overflow-hidden">
      {overrideReview && isAssignmentOperation(request.operation) && (
        <AssignmentConfirmation
          operation={request.operation}
          payload={{
            ...(payload as object),
            ...(overrideReview.ticket ? { ticket: overrideReview.ticket } : {}),
          }}
          busy={decision.isPending}
          error={decision.error?.message}
          onCancel={() => setOverrideReview(null)}
          onConfirm={(overrideTicket) =>
            decision.mutateAsync({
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
          busy={decision.isPending}
          error={decision.error?.message}
          onCancel={() => setConfirming(false)}
          onConfirm={approve}
        >
          <ApprovalReviewDetails
            operation={request.operation}
            payload={payload}
            targets={request.targets}
            compact
            busy={decision.isPending}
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
                  className="hover:underline"
                  href={`/admin/approvals?request=${encodeURIComponent(request.id)}`}
                >
                  {eventTitle(titles, {
                    operation: request.operation,
                    kind: "SUBMISSION",
                  })}
                </Link>
              </h2>
            )}
            <p className="mt-1 text-sm text-slate-500">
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
          busy={busy || confirming || !!overrideReview}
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
              <p className="text-xs font-medium text-slate-500">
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
              <p className="mt-2 text-sm whitespace-pre-wrap">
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
                <h6 className="text-sm font-semibold text-slate-800">
                  {t("review.yourDecision")}
                </h6>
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
                    className="input mt-1 w-full"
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
                  className="btn-primary min-h-11 lg:min-h-10"
                  disabled={busy}
                  onClick={() => {
                    if (!note.trim() || (needsPassword && !password)) {
                      setAttemptedAction("approve");
                      markReviewAttempted();
                      return;
                    }
                    setAttemptedAction(null);
                    resetReviewValidation();
                    if (confirmation) setConfirming(true);
                    else
                      void approve()?.catch(() => {
                        /* The feature displays the decision error. */
                      });
                  }}
                >
                  {t("approve")}
                </button>
                <Button
                  variant="danger"
                  disabled={busy}
                  onClick={() => {
                    if (!note.trim()) {
                      setAttemptedAction("reject");
                      markReviewAttempted();
                      return;
                    }
                    setAttemptedAction(null);
                    resetReviewValidation();
                    decision.mutate({ id: request.id, approve: false, note });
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
              className="btn-secondary min-h-11 lg:min-h-10"
              disabled={busy}
              onClick={() => cancel.mutate({ id: request.id })}
            >
              {t("cancel")}
            </button>
          )}
          {(decision.error ?? cancel.error) && (
            <p role="alert" className="text-sm text-red-700">
              <TranslationReviewError
                message={(decision.error ?? cancel.error)!.message}
              />
            </p>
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
}: {
  reviewer: boolean;
  requestId?: string;
  allStatuses: boolean;
  embedded?: boolean;
  searchParams?: URLSearchParams;
  onReplaceUrl?: (url: string) => void;
}) {
  const t = useTranslations("approvals");
  const recovery = useTranslations("managementRecovery");
  const common = useTranslations("common");
  const [emailRetryNotice, setEmailRetryNotice] = useState(false);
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
  const refresh = async (operation?: string) => {
    const reads: (() => Promise<unknown>)[] = [
      async () => {
        await queue.refetch();
      },
    ];
    const add = (target?: { invalidate?: () => Promise<unknown> }) => {
      if (target?.invalidate) reads.push(() => target.invalidate!());
    };
    add(utils.admin?.navQueueCounts);
    add(utils.admin?.activitySummary);
    add(utils.admin?.auditLog);
    add(utils.notification);
    // An applied/rejected/cancelled proposal changes domain caches and task counts
    // across inactive tabs as well as the current approval queue.
    const entity = operation ? APPROVAL_OPERATIONS[operation] : undefined;
    if (entity === "TutorApplication") {
      add(utils.tutor?.myInterviews);
      add(utils.interviewManagement?.options);
      add(utils.admin?.tutorApplications);
      add(utils.admin?.registrationCodes);
    } else if (entity === "Room" || entity === "RoomUnavailability") {
      add(utils.admin?.rooms);
      add(utils.admin?.patrolOrder);
    } else if (entity === "Tutor" || entity === "TutorStatusRequest") {
      add(utils.admin?.tutors);
      add(utils.admin?.tutorRequests);
    } else if (
      entity === "Tutee" ||
      entity === "StudentSurvey" ||
      entity === "TuteeRemovalRequest" ||
      entity === "StudentRequestReview"
    ) {
      add(utils.admin?.tutees);
      add(utils.admin?.tuteeRemovalRequests);
      add(utils.admin?.pendingSignupCount);
      add(utils.studentWorkflow);
    } else if (entity === "Pairing" || entity === "PairingGroup") {
      add(utils.admin?.pairings);
    } else if (entity === "TutorMeeting" || entity === "MeetingAttendance") {
      add(utils.admin?.meetings);
      add(utils.admin?.meetingPeriods);
    } else if (entity === "ServiceHourAdjustment") {
      add(utils.admin?.adjustments);
      add(utils.admin?.periodSummary);
    } else if (entity === "Announcement") {
      add(utils.admin?.announcements);
    } else if (entity === "TimeSlot") {
      add(utils.admin?.timeSlots);
    } else if (
      entity === "Subject" ||
      entity === "SubjectLevel" ||
      entity === "CourseGroup"
    ) {
      add(utils.admin?.subjects);
      add(utils.admin?.courseGroups);
      add(utils.admin?.subjectLevels);
    } else if (entity === "PolicyDocument") {
      add(utils.admin?.policies);
      add(utils.admin?.policyArchives);
    } else if (entity === "DisciplinaryCard" || entity === "StudentAppeal") {
      add(utils.admin?.disciplinaryCards);
    } else if (
      entity === "User" ||
      entity === "CrewStatusRequest" ||
      entity === "CrewApplication"
    ) {
      add(utils.admin?.accounts);
      add(utils.admin?.crewRoster);
      add(utils.admin?.crewRequests);
      add(utils.admin?.crewApplications);
      add(utils.admin?.crewSummary);
    } else if (entity === "ProgramSettings" || entity === "Term") {
      add(utils.program);
      add(utils.admin?.terms);
      add(utils.admin?.currentPeriod);
    }
    await settleRefreshes(reads);
  };
  if (denied)
    return (
      <StatePanel
        kind="denied"
        as={embedded ? "h4" : "h1"}
        title={recovery("denied", { section: t("title") })}
      >
        {queue.error?.message}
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
      <div className="card p-4">
        <FilterToolbar
          label={t("status")}
          summary={
            queue.data ? (
              <p className="muted text-sm">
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
        onRetry={() => void refresh()}
      />
      {queue.data?.rows.map((request) => (
        <RequestCard
          key={request.id}
          request={request}
          embedded={embedded}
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
          onChanged={refresh}
          onEmailRetryNeeded={() => setEmailRetryNotice(true)}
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
            className="btn-secondary"
            disabled={page === 0 || queue.isFetching}
            onClick={() => navigateList({ page: page - 1 })}
          >
            {t("previous")}
          </button>
          <button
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
              failure instanceof Error
                ? failure.message
                : t("reviewerNoticesFailed"),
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

function LinkedQueue({ reviewer }: { reviewer: boolean }) {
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
  if (embedded) {
    return (
      <ApprovalQueue reviewer={reviewer} allStatuses={!reviewer} embedded />
    );
  }
  return (
    <Suspense
      fallback={
        <p role="status" className="muted">
          {t("loading")}
        </p>
      }
    >
      <LinkedQueue reviewer={reviewer} />
    </Suspense>
  );
}
