"use client";

import Link from "next/link";
import dynamic from "next/dynamic";
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { api } from "~/trpc/react";
import { localizeAccountErrorOrFallback } from "~/lib/account-error-message";
import { formatClientError } from "~/lib/client-error-message";
import { invalidateAndReport } from "~/lib/invalidate-refresh";
import { settleRefreshes } from "~/lib/settle-refreshes";
import { trpcQueryKey } from "~/lib/trpc-query-key";
import { ProfileDialog } from "./profile-dialog";
import { useSessionAccessDenied } from "./session-view-state";
import { useSafeLocale } from "./use-safe-locale";
import { useDialogPending } from "./ui/modal";
import { Button } from "./ui/button";
import { FieldError, useFormValidation } from "./ui/form-validation";
import { ChangeReview, InlineNotice, StatePanel } from "./ui/patterns";
import { DisclosureSection } from "./ui/disclosure-section";
import { QueryFeedback } from "./ui/query-feedback";
import { StatusToast } from "./ui/top-toast";
import {
  ReviewCountdown,
  ReviewDelayLabel,
  useReviewDelay,
} from "./use-review-delay";
import { INTERVENTION_REVIEW_DELAY_MS } from "~/lib/confirmation-timing";
const ManagementActions = dynamic(() =>
  import("./management-actions").then((module) => module.ManagementActions),
);

/** The personal dashboard remains the home for history; observation is a separate workspace. */
export function DepartureBanner() {
  const t = useTranslations("schoolDeparture");
  const state = api.departure.state.useQuery({});
  if (!state.data?.departure?.reason) return null;
  return (
    <section className="rounded-xl border border-teal-200 bg-teal-50 p-5 sm:p-6">
      <p className="text-xs font-semibold tracking-wider text-teal-700 uppercase">
        {t("eyebrow")}
      </p>
      <h2 className="mt-2 text-xl font-semibold text-slate-900">
        {t(
          state.data.departure.reason === "TRANSFERRED"
            ? "transferred"
            : "graduated",
        )}
      </h2>
      <p className="mt-2 max-w-2xl text-sm text-slate-700">
        {t("historyHelp")}
      </p>
      {state.data.access.canReadManagement && (
        <Link href="/admin" className="btn-primary mt-4 min-h-11 lg:min-h-10">
          {t("enter")}
        </Link>
      )}
    </section>
  );
}

/** Self-service entry belongs to the academic card; the existing domain editor still
 * owns departure requests, their separate revision, review and history. */
export function SchoolDepartureAction() {
  const t = useTranslations("schoolDeparture");
  const recovery = useTranslations("participantRecovery");
  const [deniedState, setDeniedState] = useState(false);
  const stateInput = {};
  const state = api.departure.state.useQuery(stateInput, {
    enabled: !deniedState,
  });
  const [open, setOpen] = useState(false);
  const denied = useSessionAccessDenied({
    ...state,
    denialKey: "school-departure-action",
    queryKey: trpcQueryKey(
      api.departure.state,
      ["departure", "state"],
      stateInput,
    ),
  });
  if (deniedState !== denied) setDeniedState(denied);
  if (!denied && state.data?.role === "VIEWER") return null;
  if (denied)
    return (
      <StatePanel
        kind="denied"
        title={recovery("accessDenied")}
        action={
          <Button
            size="compact"
            disabled={state.isFetching}
            onClick={() => void state.refetch()}
          >
            {recovery("retry")}
          </Button>
        }
      />
    );
  const feedback = (
    <QueryFeedback
      hasData={!!state.data}
      loading={!state.data && !state.error}
      error={!!state.error}
      retrying={state.isFetching}
      loadingTitle={recovery("loading")}
      errorTitle={recovery("loadFailed")}
      retryLabel={recovery("retry")}
      onRetry={() => void state.refetch()}
    />
  );
  if (!state.data) return feedback;
  const departed = !!state.data.departure?.reason;
  return (
    <>
      {!open && feedback}
      <Button
        variant={departed ? "secondary" : "danger"}
        disabled={!!state.error}
        onClick={() => setOpen(true)}
      >
        {t(departed ? "title" : "reportTransfer")}
      </Button>
      {open && (
        <ProfileDialog title={t("title")} onClose={() => setOpen(false)}>
          <SchoolDeparturePanel
            initialAction={departed ? "RETURN" : "TRANSFERRED"}
          />
        </ProfileDialog>
      )}
    </>
  );
}

/** One editor serves self-service proposals and management decisions. A confirmation shows
 * assignment consequences; the API rechecks the revision rather than trusting this preview. */
export function SchoolDeparturePanel({
  userId,
  initialAction = "TRANSFERRED",
}: {
  userId?: string;
  initialAction?: "TRANSFERRED" | "RETURN";
}) {
  return (
    <SchoolDepartureEditor
      key={userId ?? "self"}
      userId={userId}
      initialAction={initialAction}
    />
  );
}

function SchoolDepartureEditor({
  userId,
  initialAction,
}: {
  userId?: string;
  initialAction: "TRANSFERRED" | "RETURN";
}) {
  const t = useTranslations("schoolDeparture");
  const recovery = useTranslations("participantRecovery");
  const errorRecovery = useTranslations("errorRecovery");
  const locale = useSafeLocale();
  const stateInput = { userId };
  const state = api.departure.state.useQuery(stateInput);
  const [selectedAction, setAction] = useState<
    "GRADUATED" | "TRANSFERRED" | "RETURN" | "REVOKE" | "RESTORE"
  >(initialAction);
  const [actionEdited, setActionEdited] = useState(false);
  const [explanation, setExplanation] = useState("");
  const [confirming, setConfirming] = useState(false);
  const [outcome, setOutcome] = useState<string | null>(null);
  const [expectedRevision, setExpectedRevision] = useState<number | null>(null);
  const validationText = useTranslations("formValidation");
  const {
    formRef: departureFormRef,
    attempted: departureAttempted,
    markAttempted: markDepartureAttempted,
    resetValidation: resetDepartureValidation,
  } = useFormValidation<HTMLDivElement>();
  const submitting = useRef(false);
  const reading = useRef(false);
  const acceptedWrite = useRef(false);
  const acceptedRequested = useRef(false);
  const acceptedClearDraft = useRef(true);
  const [writePending, setWritePending] = useState(false);
  const [accepted, setAccepted] = useState(false);
  const [requestedOutcome, setRequestedOutcome] = useState(false);
  const [readPending, setReadPending] = useState(false);
  const [readFailure, setReadFailure] = useState(false);
  const [refreshFailed, setRefreshFailed] = useState(false);
  const [errorSeq, setErrorSeq] = useState(0);
  const [releasedCompletions, setReleasedCompletions] = useState(0);
  const [completion, setCompletion] = useState<{
    clearDraft: boolean;
    revision: number;
    requested: boolean;
  } | null>(null);
  useLayoutEffect(() => {
    // Completion may be consumed before its intermediate state ever commits.
    // Release the event guard only after that consumption commits, before input.
    if (releasedCompletions > 0 && !accepted && !completion)
      acceptedWrite.current = false;
  }, [releasedCompletions, accepted, completion]);
  const router = useRouter();
  const utils = api.useUtils();
  const readCurrent = async () => {
    const result = await state.refetch({
      throwOnError: true,
      cancelRefetch: true,
    });
    if (!result.isSuccess || !result.data)
      throw new Error("Departure refresh failed");
    return result.data;
  };
  const refreshAccepted = async () => {
    if (reading.current) return;
    reading.current = true;
    setReadPending(true);
    try {
      // Invalidation can resolve with failed queries. Read this exact target too,
      // and wait for every related read before releasing the accepted-write lock.
      const invalidationTargets = [
        utils.departure,
        utils.account?.me,
        utils.admin?.accounts,
        utils.admin?.tutors,
        utils.admin?.tutees,
        utils.admin?.accountDetails,
      ].filter((target): target is NonNullable<typeof target> =>
        Boolean(target),
      );
      const [fresh] = await settleRefreshes<Awaited<
        ReturnType<typeof readCurrent>
      > | null>([
        readCurrent,
        ...invalidationTargets.map((target) => async () => {
          await invalidateAndReport(target);
          return null;
        }),
      ]);
      if (!fresh) throw new Error("Departure refresh failed");
      setReadFailure(false);
      setRefreshFailed(false);
      setCompletion({
        clearDraft: acceptedClearDraft.current,
        revision: fresh.departure?.revision ?? 0,
        requested: acceptedRequested.current,
      });
      router.refresh();
    } catch {
      // The write/proposal already exists. Retry performs reads only.
      setRefreshFailed(true);
    } finally {
      reading.current = false;
      setReadPending(false);
    }
  };
  const beginAcceptedRefresh = async (requested: boolean, clearDraft: boolean) => {
    acceptedWrite.current = true;
    acceptedRequested.current = requested;
    acceptedClearDraft.current = clearDraft;
    setRequestedOutcome(requested);
    setAccepted(true);
    setRefreshFailed(false);
    await refreshAccepted();
  };
  const success = async () => {
    const requested = !(
      userId && ["HEAD", "ADMIN"].includes(state.data?.role ?? "")
    );
    await beginAcceptedRefresh(requested, true);
  };
  const settled = () => {
    submitting.current = false;
    setWritePending(false);
  };
  const save = api.departure.setState.useMutation({
    onSettled: settled,
    onSuccess: success,
    onError: (err) => {
      if (err.data?.approvalId) {
        return beginAcceptedRefresh(true, false);
      }
      setErrorSeq((seq) => seq + 1);
    },
  });
  const request = api.departure.request.useMutation({
    onSuccess: success,
    onError: () => {
      setErrorSeq((seq) => seq + 1);
    },
    onSettled: settled,
  });
  const clearMutationError = () => {
    save.reset?.();
    request.reset?.();
  };
  const error =
    (save.error?.data?.approvalId ? null : save.error) ?? request.error;
  const denied = useSessionAccessDenied(
    {
      ...state,
      denialKey: "school-departure",
      queryKey: trpcQueryKey(
        api.departure.state,
        ["departure", "state"],
        stateInput,
      ),
    },
    { error, isSuccess: !error, isFetching: readPending },
  );
  const conflict = error?.data?.code === "CONFLICT";
  const serverRevision = state.data?.departure?.revision ?? 0;
  const departed = !!state.data?.departure?.reason;
  const retired = !!state.data?.retired;
  const isDepartedOnlyAction = (value: typeof selectedAction) =>
    value === "RETURN" || value === "REVOKE" || value === "RESTORE";
  const dirty = actionEdited || explanation.length > 0 || confirming;
  // A background read never lends a new version to an edited reason/action or
  // conflict state. Wait for fresh data on mount, and auto-adopt only while clean.
  if (
    state.data &&
    !state.error &&
    !state.isFetching &&
    !denied &&
    !accepted &&
    !conflict &&
    (expectedRevision === null ||
      (!dirty && expectedRevision !== serverRevision))
  ) {
    setExpectedRevision(serverRevision);
    if (!departed && !retired && isDepartedOnlyAction(selectedAction)) {
      setAction("TRANSFERRED");
    }
  }
  const ownPending =
    save.isPending || request.isPending || writePending || readPending;
  const busy = useDialogPending(ownPending);
  // Keep the nested review mounted through callbacks/refresh and any registered sibling write.
  // Never register the inherited aggregate back into the parent context.
  // Consume the settled completion before rendering the next editor state. Its
  // review remains mounted while any registered sibling write is still pending.
  if (completion && !busy) {
    setConfirming(false);
    if (completion.clearDraft) {
      setExplanation("");
      setActionEdited(false);
      if (!departed && !retired && isDepartedOnlyAction(selectedAction)) {
        setAction("TRANSFERRED");
      }
    }
    setExpectedRevision(completion.revision);
    setOutcome(t(completion.requested ? "requested" : "saved"));
    setReleasedCompletions((previous) => previous + 1);
    setAccepted(false);
    setCompletion(null);
  }
  const retryRead = async (reloadDraft = false) => {
    if (busy || reading.current || submitting.current || completion) return;
    if (acceptedWrite.current) {
      await refreshAccepted();
      return;
    }
    reading.current = true;
    setReadPending(true);
    try {
      const fresh = await readCurrent();
      if (reloadDraft) {
        setExpectedRevision(fresh.departure?.revision ?? 0);
        setConfirming(false);
        if (
          !fresh.departure?.reason &&
          !fresh.retired &&
          isDepartedOnlyAction(selectedAction)
        ) {
          setAction("TRANSFERRED");
          setActionEdited(false);
        }
      }
      setReadFailure(false);
      clearMutationError();
    } catch {
      setReadFailure(true);
    } finally {
      reading.current = false;
      setReadPending(false);
    }
  };
  const errorMessage =
    error && !accepted && !conflict && error.message
      ? localizeAccountErrorOrFallback(
          error.message,
          locale,
          formatClientError(error, (key) =>
            errorRecovery(key.replace(/^errorRecovery\./, "")),
          ),
        )
      : undefined;
  const action = retired ? "RETURN" : selectedAction;
  const canReview = retired
    ? !!userId && departed && ["HEAD", "ADMIN"].includes(state.data?.role ?? "")
    : !["RETURN", "REVOKE", "RESTORE"].includes(action) || departed;
  const reloadNeeded =
    conflict ||
    (expectedRevision !== null &&
      !!state.data &&
      !state.isFetching &&
      expectedRevision !== serverRevision);
  const blocked =
    busy ||
    accepted ||
    !!completion ||
    denied ||
    !!state.error ||
    readFailure ||
    conflict ||
    !state.data;
  const submit = () => {
    if (
      !canReview ||
      blocked ||
      submitting.current ||
      reading.current ||
      acceptedWrite.current ||
      completion ||
      !confirming ||
      expectedRevision === null ||
      !explanation.trim()
    )
      return;
    submitting.current = true;
    setWritePending(true);
    setOutcome(null);
    const input = {
      action,
      explanation,
      expectedRevision,
    };
    if (userId) save.mutate({ ...input, userId });
    else request.mutate(input);
  };
  const recoveryNotice = accepted ? (
    <InlineNotice
      tone={refreshFailed ? "error" : "info"}
      announcement={refreshFailed ? "alert" : "status"}
      action={
        refreshFailed && (
          <Button
            disabled={busy}
            onClick={() => {
              void retryRead();
            }}
          >
            {t("retryRefresh")}
          </Button>
        )
      }
    >
      <p className="font-medium">
        {t(requestedOutcome ? "requested" : "saved")}
      </p>
      <p className="mt-1">
        {t(refreshFailed ? "refreshFailed" : "refreshing")}
      </p>
    </InlineNotice>
  ) : reloadNeeded ? (
    <InlineNotice
      tone="warning"
      announcement="status"
      action={
        <Button
          disabled={busy}
          onClick={() => {
            void retryRead(true);
          }}
        >
          {t("reload")}
        </Button>
      }
    >
      <p>{t("reloadHelp")}</p>
      {(conflict || readFailure) && (
        <p className="mt-1">
          {readFailure
            ? t("readFailed")
            : error?.message
              ? localizeAccountErrorOrFallback(
                  error.message,
                  locale,
                  formatClientError(error, (key) =>
                    errorRecovery(key.replace(/^errorRecovery\./, "")),
                  ),
                )
              : null}
        </p>
      )}
    </InlineNotice>
  ) : state.error || readFailure ? (
    <InlineNotice
      tone="error"
      announcement="alert"
      action={
        <Button
          disabled={busy}
          onClick={() => {
            void retryRead();
          }}
        >
          {recovery("retry")}
        </Button>
      }
    >
      {t("readFailed")}
    </InlineNotice>
  ) : null;
  if (denied)
    return (
      <StatePanel
        kind="denied"
        title={t("accessDenied")}
        action={
          <Button
            disabled={busy}
            onClick={() => {
              void retryRead();
            }}
          >
            {recovery("retry")}
          </Button>
        }
      />
    );
  if (!userId && state.data?.role === "VIEWER") return null;
  if (!state.data)
    return (
      <StatePanel
        kind={(state.error ?? readFailure) ? "error" : "loading"}
        title={recovery((state.error ?? readFailure) ? "loadFailed" : "loading")}
        action={
          (state.error ?? readFailure) && (
            <Button
              disabled={busy}
              onClick={() => {
                void retryRead();
              }}
            >
              {recovery("retry")}
            </Button>
          )
        }
      />
    );
  return (
    <section
      className="mt-5 space-y-4 border-t border-slate-200 pt-5"
      aria-busy={ownPending}
    >
      <h3 className="section-title">{t("title")}</h3>
      {userId && (
        <InlineNotice tone="warning">
          {t("staffOverrideNotice")}
        </InlineNotice>
      )}
      <p className="muted text-sm">{t("help")}</p>
      {state.data && (
        <p className="text-sm font-medium">
          {t("current")}:{" "}
          {departed
            ? t(
                state.data.departure?.reason === "TRANSFERRED"
                  ? "transferred"
                  : "graduated",
              )
            : t("enrolled")}
          {state.data.departure?.observerRevoked ? " · " + t("revoked") : ""}
        </p>
      )}
      {/* Keep the reason on its own full-width row at every viewport. */}
      <div ref={departureFormRef} className="grid gap-3">
        <label className="block">
          <span className="label">{t("change")}</span>
          <select
            className="select min-h-11 w-full lg:min-h-10"
            value={action}
            disabled={blocked || (retired && !canReview)}
            onChange={(e) => {
              if (!blocked) {
                setAction(e.target.value as typeof selectedAction);
                setActionEdited(true);
              }
            }}
          >
            {!retired && (
              <option value="TRANSFERRED">{t("transferred")}</option>
            )}
            {!retired && <option value="GRADUATED">{t("graduated")}</option>}
            {(departed || retired || selectedAction === "RETURN") && (
              <option value="RETURN" disabled={!departed}>
                {t("return")}
              </option>
            )}
            {userId &&
              !retired &&
              (departed || ["REVOKE", "RESTORE"].includes(selectedAction)) && (
                <>
                  <option value="REVOKE" disabled={!departed}>
                    {t("revoke")}
                  </option>
                  <option value="RESTORE" disabled={!departed}>
                    {t("restore")}
                  </option>
                </>
              )}
          </select>
        </label>
        <div>
          <label className="block">
            <span className="label">{t("reason")}</span>
            <textarea
              className="textarea w-full"
              rows={2}
              maxLength={1000}
              aria-invalid={
                departureAttempted && !explanation.trim() ? true : undefined
              }
              aria-describedby={
                departureAttempted && !explanation.trim()
                  ? "departure-reason-error"
                  : undefined
              }
              value={explanation}
              disabled={blocked || !canReview}
              onChange={(e) => {
                if (!blocked && canReview) setExplanation(e.target.value);
              }}
            />
          </label>
          <FieldError id="departure-reason-error">
            {departureAttempted && !explanation.trim()
              ? validationText("enterReason")
              : null}
          </FieldError>
        </div>
      </div>
      <Button
        disabled={blocked || !canReview || expectedRevision === null}
        onClick={() => {
          if (
            blocked ||
            !canReview ||
            expectedRevision === null ||
            submitting.current ||
            reading.current ||
            acceptedWrite.current ||
            completion ||
            !state.data
          )
            return;
          if (!explanation.trim()) {
            markDepartureAttempted();
            return;
          }
          resetDepartureValidation();
          setConfirming(true);
        }}
      >
        {t(
          userId && ["HEAD", "ADMIN"].includes(state.data?.role ?? "")
            ? "review"
            : "request",
        )}
      </Button>
      {!confirming && recoveryNotice}
      {outcome && (
        <StatusToast
          tone={outcome === t("requested") ? "warning" : "success"}
          announcement="status"
          onDismiss={() => setOutcome(null)}
        >
          {outcome}
        </StatusToast>
      )}
      {errorMessage && !confirming && (
        <StatusToast
          key={errorSeq}
          tone="error"
          announcement="alert"
          onDismiss={clearMutationError}
        >
          {errorMessage}
        </StatusToast>
      )}
      {confirming && (
        <DepartureReviewDialog
          action={action}
          retired={retired}
          explanation={explanation}
          ownPending={ownPending}
          blocked={blocked || expectedRevision === null}
          canReview={canReview}
          onClose={() => {
            if (!conflict && !accepted) clearMutationError();
            setConfirming(false);
          }}
          onSubmit={submit}
          recoveryNotice={recoveryNotice}
          errorMessage={errorMessage}
          errorKey={errorSeq}
          onDismissError={clearMutationError}
        />
      )}
      {!userId && (
        <DisclosureSection title={t("requests")} lifetime="lazy">
          <ManagementActions reviewer={false} embedded />
        </DisclosureSection>
      )}
      {!!state.data?.events.length && (
        <DisclosureSection title={t("history")} lifetime="mounted">
          <ol className="space-y-2 text-sm">
            {state.data.events.map((event) => (
              <li key={event.id} className="rounded-lg bg-slate-50 p-3">
                <span className="font-medium">
                  {t(
                    event.action === "TRANSFERRED"
                      ? "transferred"
                      : event.action === "GRADUATED"
                        ? "graduated"
                        : event.action === "RETURN"
                          ? "return"
                          : event.action === "REVOKE"
                            ? "revoke"
                            : "restore",
                  )}
                </span>
                <p className="muted mt-1">{event.explanation}</p>
              </li>
            ))}
          </ol>
        </DisclosureSection>
      )}
    </section>
  );
}

function DepartureReviewDialog({
  action,
  retired,
  explanation,
  ownPending,
  blocked,
  canReview,
  onClose,
  onSubmit,
  recoveryNotice,
  errorMessage,
  errorKey,
  onDismissError,
}: {
  action: "GRADUATED" | "TRANSFERRED" | "RETURN" | "REVOKE" | "RESTORE";
  retired: boolean;
  explanation: string;
  ownPending: boolean;
  blocked: boolean;
  canReview: boolean;
  onClose: () => void;
  onSubmit: () => void;
  recoveryNotice: ReactNode;
  errorMessage?: string;
  errorKey?: number;
  onDismissError?: () => void;
}) {
  const t = useTranslations("schoolDeparture");
  const destructive =
    action === "TRANSFERRED" || action === "GRADUATED" || action === "REVOKE";
  const delay = useReviewDelay(destructive ? INTERVENTION_REVIEW_DELAY_MS : 0);
  return (
    <ProfileDialog
      title={t("review")}
      tone={destructive ? "warning" : "default"}
      pending={ownPending}
      onClose={onClose}
    >
      <ChangeReview
        title={t(
          action === "TRANSFERRED"
            ? "transferred"
            : action === "GRADUATED"
              ? "graduated"
              : action === "RETURN"
                ? "return"
                : action === "REVOKE"
                  ? "revoke"
                  : "restore",
        )}
        evidence={<p className="text-sm">{explanation}</p>}
        consequences={
          <>
            <p className="text-sm">
              {t(
                action === "RETURN"
                  ? retired
                    ? "retiredReturnHelp"
                    : "returnHelp"
                  : action === "REVOKE" || action === "RESTORE"
                    ? "accessHelp"
                    : "consequences",
              )}
            </p>
            <p className="rounded-lg bg-slate-50 p-3 text-sm">
              {t("retained")}
            </p>
          </>
        }
        actions={
          <>
            {destructive && (
              <ReviewCountdown
                id={delay.descriptionId}
                remaining={delay.remaining}
              />
            )}
            <Button
              variant={destructive ? "danger" : "primary"}
              disabled={blocked || !canReview || delay.remaining > 0}
              aria-describedby={
                delay.remaining > 0 ? delay.descriptionId : undefined
              }
              onClick={() => {
                if (delay.ready()) onSubmit();
              }}
            >
              <ReviewDelayLabel remaining={delay.remaining}>
                {t("confirm")}
              </ReviewDelayLabel>
            </Button>
          </>
        }
      />
      {recoveryNotice}
      {errorMessage && (
        <StatusToast
          key={errorKey}
          tone="error"
          announcement="alert"
          onDismiss={onDismissError}
        >
          {errorMessage}
        </StatusToast>
      )}
    </ProfileDialog>
  );
}
