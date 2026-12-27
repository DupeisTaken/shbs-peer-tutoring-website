"use client";

import { useEffect, useId, useRef, useState } from "react";
import { Button, ChoiceButton } from "~/app/_components/ui/button";
import {
  FilterToolbar,
  FormActions,
  StatePanel,
} from "~/app/_components/ui/patterns";
import {
  FieldError,
  useFormValidation,
} from "~/app/_components/ui/form-validation";
import { StatusToast } from "~/app/_components/ui/top-toast";
import { useFormatter, useTranslations } from "next-intl";
import { api } from "~/trpc/react";
import { localizeAccountErrorOrFallback } from "~/lib/account-error-message";
import {
  formatClientError,
  type ClientErrorLike,
} from "~/lib/client-error-message";
import { trpcQueryKey } from "~/lib/trpc-query-key";
import { useSafeLocale } from "~/app/_components/use-safe-locale";
import { useDialog } from "~/app/_components/confirm-dialog";
import { ProfileDialog } from "~/app/_components/profile-dialog";
import {
  useSessionAccessDenied,
  useSessionViewState,
} from "~/app/_components/session-view-state";
import { viewEnum } from "~/lib/session-view-state";

const HISTORY_FILTERS = [
  "PENDING",
  "ACCEPTED",
  "REJECTED",
  "RECALLED",
] as const;
type HistoryFilter = (typeof HISTORY_FILTERS)[number];

/** Self-only query supplies choices, actual grants and history; pending intents never appear approved. */
export function QualificationRequests({
  active,
  viewScope = "",
}: {
  active: boolean;
  viewScope?: string;
}) {
  const t = useTranslations("qualificationRequests");
  const recovery = useTranslations("participantRecovery");
  const validationText = useTranslations("formValidation");
  const errorRecovery = useTranslations("errorRecovery");
  const locale = useSafeLocale();
  const localizeError = (err: ClientErrorLike) =>
    localizeAccountErrorOrFallback(
      err?.message,
      locale,
      formatClientError(err, (key) =>
        errorRecovery(key.replace(/^errorRecovery\./, "")),
      ),
    );
  const { containerRef, attempted, markAttempted, resetValidation } =
    useFormValidation<HTMLFormElement>();
  const format = useFormatter();
  const utils = api.useUtils();
  const { confirm, dialog } = useDialog();
  const [deniedState, setDeniedState] = useState(false);
  const query = api.qualificationApplication.mine.useQuery(undefined, {
    enabled: !deniedState,
  });
  const denied = useSessionAccessDenied({
    ...query,
    denialKey: "qualification-requests-mine",
    queryKey: trpcQueryKey(api.qualificationApplication.mine, [
      "qualificationApplication",
      "mine",
    ]),
  });
  if (deniedState !== denied) setDeniedState(denied);
  const [requestOpen, setRequestOpen] = useState(false);
  const requestTrigger = useRef<HTMLButtonElement>(null);
  const restoreFocus = useRef(false);
  // Draft state stays above the dialog visibility toggle so closing and reopening preserves it.
  const [subjectId, setSubjectId] = useState("");
  const [reason, setReason] = useState("");
  useEffect(() => {
    // Run after the modal is unmounted and the page is no longer inert, even in background tabs.
    if (!requestOpen && restoreFocus.current) {
      requestTrigger.current?.focus();
      restoreFocus.current = false;
    }
  }, [requestOpen]);
  const closeRequest = () => {
    restoreFocus.current = true;
    setRequestOpen(false);
  };
  const [historyFilter, setHistoryFilter] = useSessionViewState<HistoryFilter>({
    id: "qualification-history-v1",
    scope: viewScope,
    initialState: "PENDING",
    parse: viewEnum(HISTORY_FILTERS),
    enabled: !denied,
  });
  const [historyExpanded, setHistoryExpanded] = useState(true);
  const historyId = useId();
  const formId = useId();
  // Interviews are still awaiting a decision. Derive groups from fresh query data
  // so recalls/decisions update counts without resetting the tutor's chosen filter.
  const historyGroups = HISTORY_FILTERS.map((status) => ({
    status,
    requests: (query.data?.requests ?? []).filter((request) =>
      status === "PENDING"
        ? request.status === "PENDING" || request.status === "INTERVIEW"
        : request.status === status,
    ),
  }));
  // Pending requests remain outside the history disclosure, including when the
  // user inspects a terminal filter. They are unresolved work, never history.
  const pendingRequests = historyGroups[0]?.requests ?? [];
  const visibleRequests = [
    ...pendingRequests,
    ...(historyExpanded && historyFilter !== "PENDING"
      ? (historyGroups.find((group) => group.status === historyFilter)
          ?.requests ?? [])
      : []),
  ];
  // Refresh both participant history and staff/panel caches after withdrawing a request.
  const refreshRecall = () =>
    Promise.all([
      utils.qualificationApplication.mine.invalidate(),
      utils.admin.tutorApplications.invalidate(),
      utils.interviewManagement.options.invalidate(),
      utils.tutor.myInterviews.invalidate(),
    ]);
  const [submitSeq, setSubmitSeq] = useState(0);
  const [recallSeq, setRecallSeq] = useState(0);
  const submitAdmitted = useRef(false);
  const recallAdmitted = useRef(false);
  const recall = api.qualificationApplication.recall.useMutation({
    onSuccess: async () => {
      submit.reset?.();
      setRecallSeq((value) => value + 1);
      await refreshRecall();
    },
    onError: refreshRecall,
    onSettled: () => {
      recallAdmitted.current = false;
    },
  });
  const submit = api.qualificationApplication.submit.useMutation({
    onSuccess: async () => {
      recall.reset?.();
      setSubjectId("");
      setReason("");
      resetValidation();
      setSubmitSeq((value) => value + 1);
      await utils.qualificationApplication.mine.invalidate();
    },
    onSettled: () => {
      submitAdmitted.current = false;
    },
  });
  return (
    <section
      id="qualification-requests"
      tabIndex={-1}
      className="card scroll-mt-6 p-4 sm:p-5"
    >
      <div className="flex flex-col items-start gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0 flex-1">
          <h2 className="section-title">{t("title")}</h2>
          <p className="muted mt-1 max-w-xl text-sm leading-relaxed">
            {t("help")}
          </p>
        </div>
        {active && !denied && query.data && (
          <button
            ref={requestTrigger}
            type="button"
            className="btn-secondary min-h-11 shrink-0 gap-3 whitespace-normal lg:min-h-10"
            onClick={() => setRequestOpen(true)}
          >
            {t("submit")}
            <span aria-hidden="true">↗</span>
          </button>
        )}
      </div>
      {dialog}
      {denied ? (
        <div className="mt-3">
          <StatePanel
            kind="denied"
            title={recovery("accessDenied")}
            action={
              <Button
                size="compact"
                disabled={query.isFetching}
                onClick={() => void query.refetch()}
              >
                {t("retry")}
              </Button>
            }
          >
            {recovery("accessDeniedHelp")}
          </StatePanel>
        </div>
      ) : (
        <>
      {query.isLoading && (
        <p role="status" className="mt-3">
          {t("loading")}
        </p>
      )}
      {query.error && (
        <div role="alert" className="mt-3">
          <p>{localizeError(query.error)}</p>
          <button
            type="button"
            className="btn-secondary mt-2 min-h-11 max-w-full whitespace-normal lg:min-h-9"
            onClick={() => void query.refetch()}
          >
            {t("retry")}
          </button>
        </div>
      )}
      {query.data && (
        <>
          <h3 className="mt-4 font-semibold">{t("approved")}</h3>
          <p className="mt-1 text-sm">
            {query.data.approved.map((subject) => subject.name).join(", ") ||
              t("noApproved")}
          </p>
          {active && requestOpen && (
            <ProfileDialog
              title={t("submit")}
              onClose={closeRequest}
              pending={submit.isPending}
            >
              <p className="muted mb-4 text-sm leading-relaxed">{t("help")}</p>
              <form
                ref={containerRef}
                noValidate
                className="space-y-4"
                onSubmit={(event) => {
                  event.preventDefault();
                  if (submitAdmitted.current || submit.isPending) return;
                  if (!subjectId || !reason.trim()) {
                    markAttempted();
                    return;
                  }
                  submitAdmitted.current = true;
                  submit.mutate({ subjectId, reason });
                }}
              >
                <div className="space-y-1.5">
                  <label
                    className="block text-sm font-medium"
                    htmlFor={`${formId}-subject`}
                  >
                    {t("subject")}
                  </label>
                  <select
                    id={`${formId}-subject`}
                    className="select min-h-11 w-full lg:min-h-10"
                    value={subjectId}
                    required
                    aria-invalid={attempted && !subjectId ? true : undefined}
                    aria-describedby={
                      attempted && !subjectId
                        ? `${formId}-subject-error`
                        : undefined
                    }
                    disabled={submit.isPending || !query.data.options.length}
                    onChange={(event) => setSubjectId(event.target.value)}
                  >
                    <option value="">{t("choose")}</option>
                    {query.data.options.map((subject) => (
                      <option key={subject.id} value={subject.id}>
                        {subject.name} · {t(subject.type)}
                      </option>
                    ))}
                  </select>
                  <FieldError id={`${formId}-subject-error`}>
                    {attempted && !subjectId
                      ? validationText("selectSubject")
                      : null}
                  </FieldError>
                  {!query.data.options.length && (
                    <p className="muted text-sm">{t("noOptions")}</p>
                  )}
                </div>
                <div className="space-y-1.5">
                  <label
                    className="block text-sm font-medium"
                    htmlFor={`${formId}-reason`}
                  >
                    {t("reason")}
                  </label>
                  <textarea
                    id={`${formId}-reason`}
                    className="textarea w-full"
                    rows={4}
                    required
                    maxLength={2000}
                    value={reason}
                    aria-invalid={
                      attempted && !reason.trim() ? true : undefined
                    }
                    aria-describedby={
                      attempted && !reason.trim()
                        ? `${formId}-reason-error`
                        : undefined
                    }
                    disabled={submit.isPending}
                    onChange={(event) => setReason(event.target.value)}
                  />
                  <FieldError id={`${formId}-reason-error`}>
                    {attempted && !reason.trim()
                      ? validationText("enterReason")
                      : null}
                  </FieldError>
                </div>
                <FormActions>
                  {/* Both actions use the same context size; color owns emphasis. */}
                  <Button
                    type="submit"
                    variant="primary"
                    className="max-w-full whitespace-normal"
                    disabled={submit.isPending || !query.data.options.length}
                  >
                    {submit.isPending ? t("saving") : t("submit")}
                  </Button>
                  <Button
                    type="button"
                    className="max-w-full whitespace-normal"
                    disabled={submit.isPending}
                    onClick={() => {
                      if (submit.isPending) return;
                      // Cancel draft discards unsaved input and closes the modal,
                      // whereas Close/Escape preserves the draft for reopen.
                      setSubjectId("");
                      setReason("");
                      resetValidation();
                      submit.reset();
                      closeRequest();
                    }}
                  >
                    {t("cancelDraft")}
                  </Button>
                </FormActions>
              </form>
            </ProfileDialog>
          )}
          {submit.error && (
            <StatusToast
              tone="error"
              announcement="alert"
              onDismiss={() => submit.reset?.()}
            >
              {localizeError(submit.error)}
            </StatusToast>
          )}
          {submit.isSuccess && (
            <StatusToast
              key={`qual-submit-${submitSeq}`}
              tone="success"
              announcement="status"
              onDismiss={() => submit.reset?.()}
            >
              {t("submitted")}
            </StatusToast>
          )}
          <div className="mt-6 flex flex-wrap items-center justify-between gap-2">
            <h3 className="font-semibold">
              {t("history")}{" "}
              <span className="muted text-sm">
                {t("completedCount", {
                  count: query.data.requests.length - pendingRequests.length,
                })}
              </span>
            </h3>
            <button
              type="button"
              className="btn-secondary min-h-11 max-w-full gap-2 whitespace-normal lg:min-h-8 lg:py-0"
              aria-expanded={historyExpanded}
              aria-controls={historyId}
              onClick={() => setHistoryExpanded((expanded) => !expanded)}
            >
              {t(historyExpanded ? "collapseHistory" : "expandHistory")}
              <svg
                aria-hidden="true"
                viewBox="0 0 20 20"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.5"
                className={`h-4 w-4 shrink-0 ${historyExpanded ? "rotate-180" : ""}`}
              >
                <path d="m5 7.5 5 5 5-5" />
              </svg>
            </button>
          </div>
          {pendingRequests.length > 0 && (
            <p className="mt-2 text-sm text-amber-800">
              {t("pendingAlwaysVisible", { count: pendingRequests.length })}
            </p>
          )}
          {recall.error && (
            <StatusToast
              tone="error"
              announcement="alert"
              onDismiss={() => recall.reset?.()}
            >
              {localizeError(recall.error)}
            </StatusToast>
          )}
          {recall.isSuccess && (
            <StatusToast
              key={`qual-recall-${recallSeq}`}
              tone="success"
              announcement="status"
              onDismiss={() => recall.reset?.()}
            >
              {t("recalled")}
            </StatusToast>
          )}
          <div id={historyId} hidden={!historyExpanded} className="pt-3">
            <FilterToolbar label={t("historyFilters")}>
              <div
                role="group"
                aria-label={t("historyFilters")}
                className="flex flex-wrap gap-2"
              >
                {historyGroups.map((group) => (
                  <ChoiceButton
                    key={group.status}
                    selected={historyFilter === group.status}
                    onClick={() => setHistoryFilter(group.status)}
                    className="max-w-full gap-2"
                  >
                    {t(
                      group.status === "PENDING"
                        ? "pendingFilter"
                        : group.status,
                    )}{" "}
                    <span className="rounded-full bg-current/10 px-1.5 text-xs tabular-nums">
                      {format.number(group.requests.length)}
                    </span>
                  </ChoiceButton>
                ))}
              </div>
            </FilterToolbar>
          </div>
          {!visibleRequests.length && historyExpanded && (
            <p role="status" className="muted mt-3">
              {t(query.data.requests.length ? "emptyFilter" : "empty")}
            </p>
          )}
          <ul className="mt-3 space-y-3">
            {visibleRequests.map((request) => (
              <li
                key={request.id}
                className="rounded-lg border border-slate-200 p-3"
              >
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-medium">
                    {request.requestedSubject?.name}
                  </span>
                  <span className="badge-slate">{t(request.type)}</span>
                  <span
                    className={
                      request.status === "ACCEPTED"
                        ? "badge-green"
                        : request.status === "REJECTED"
                          ? "badge-red"
                          : request.status === "RECALLED"
                            ? "badge-slate"
                            : "badge-amber"
                    }
                  >
                    {t(request.status)}
                  </span>
                </div>
                <p className="muted mt-1 text-xs">
                  {format.dateTime(request.createdAt, {
                    dateStyle: "medium",
                  })}
                </p>
                {request.recalledAt && (
                  <p className="muted mt-1 text-xs">
                    {t("recalledOn", {
                      date: format.dateTime(request.recalledAt, {
                        dateStyle: "medium",
                        timeStyle: "short",
                      }),
                    })}
                  </p>
                )}
                {request.interviewAt && request.status !== "RECALLED" && (
                  <p className="mt-2 text-sm">
                    {t("scheduled", {
                      date: format.dateTime(request.interviewAt, {
                        dateStyle: "medium",
                        timeStyle: "short",
                      }),
                    })}
                  </p>
                )}
                <p className="mt-2 text-sm break-words whitespace-pre-wrap">
                  {request.qualificationReason}
                </p>
                {request.decisionComment && (
                  <p className="mt-2 text-sm break-words whitespace-pre-wrap">
                    {t("result", { comment: request.decisionComment })}
                  </p>
                )}
                {!!request.qualificationSnapshot.length && (
                  <p className="mt-2 text-sm">
                    {t("granted", {
                      subjects: request.qualificationSnapshot
                        .map((subject) => subject.name)
                        .join(", "),
                    })}
                  </p>
                )}
                {active &&
                  (request.status === "PENDING" ||
                    request.status === "INTERVIEW") && (
                    <button
                      type="button"
                      className="btn-secondary mt-3 min-h-11 max-w-full whitespace-normal lg:min-h-8 lg:py-0"
                      disabled={recall.isPending}
                      onClick={async () => {
                        if (recallAdmitted.current || recall.isPending) return;
                        if (
                          await confirm({
                            title: t("recallTitle"),
                            message: t("recallHelp", {
                              subject: request.requestedSubject?.name ?? "",
                            }),
                            confirmLabel: t("recall"),
                            cancelLabel: t("keepRequest"),
                          })
                        ) {
                          if (recallAdmitted.current || recall.isPending) return;
                          recallAdmitted.current = true;
                          recall.mutate({
                            id: request.id,
                            expectedUpdatedAt: request.updatedAt,
                          });
                        }
                      }}
                    >
                      {recall.isPending && recall.variables?.id === request.id
                        ? t("recalling")
                        : t("recall")}
                    </button>
                  )}
              </li>
            ))}
          </ul>
        </>
      )}
        </>
      )}
    </section>
  );
}
