"use client";

import { useId, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { api } from "~/trpc/react";
import { localizeAccountErrorOrFallback } from "~/lib/account-error-message";
import {
  formatClientError,
  type ClientErrorLike,
} from "~/lib/client-error-message";
import { qualificationSnapshot } from "~/lib/qualification-applications";
import { invalidateAndReport } from "~/lib/invalidate-refresh";
import { settleRefreshes } from "~/lib/settle-refreshes";
import { FieldRequirement } from "./field-requirement";
import { useReadOnly } from "./read-only";
import { useSafeLocale } from "./use-safe-locale";
import { Button } from "./ui/button";
import { FieldError, useFormValidation } from "./ui/form-validation";
import { Modal } from "./ui/modal";
import { InlineNotice } from "./ui/patterns";
import { StatusToast } from "./ui/top-toast";
import { ParticipantName } from "./participant-name";
import {
  InterviewApprovalDialog,
  type InterviewApprovalDraft,
  type InterviewApprovalEvidence,
} from "./interview-approval-dialog";

/** The application card owns panel setup; this component owns additional-request decisions only. */
export function QualificationReview({
  app,
  onChanged,
  displayName,
  onInterviewApprovalActive,
}: {
  app: {
    id: string;
    name: string;
    type: "INITIAL" | "ADDITIONAL_SUBJECT" | "HIGHER_LEVEL";
    subjectIntents: { subject: { name: string } }[];
    status: string;
    updatedAt: Date;
    qualificationReason?: string | null;
    qualificationSnapshot?: unknown;
    decisionComment: string | null;
    requestedTutorId?: string | null;
    interviewers?: {
      isHead: boolean;
      attended?: boolean;
      tutor: { id: string; englishName?: string };
    }[];
    votes?: { accept: boolean }[];
    interviewCompletedAt?: Date | null;
    interviewDurationMin?: number | null;
  };
  onChanged: (reportErrors?: boolean) => Promise<unknown> | void;
  /** An authorized caller can supply its projected current handle without altering application evidence. */
  displayName?: string;
  /** The list retains this record while its dialog owns a write or read recovery. */
  onInterviewApprovalActive?: (active: boolean) => void;
}) {
  const t = useTranslations("qualificationRequests");
  const ui = useTranslations("uiPatterns");
  const validationText = useTranslations("formValidation");
  const all = useTranslations();
  const locale = useSafeLocale();
  const fieldId = useId();
  const readOnly = useReadOnly();
  const me = api.account.me.useQuery().data;
  const utils = api.useUtils();
  const [reviewOpen, setReviewOpen] = useState(false);
  const [interviewApproval, setInterviewApproval] =
    useState<InterviewApprovalEvidence | null>(null);
  const [interviewDraft, setInterviewDraft] =
    useState<InterviewApprovalDraft>();
  const interviewOpen = useRef(false);
  const {
    containerRef: noteContainerRef,
    attempted: validationAttempted,
    markAttempted: markValidationAttempted,
    resetValidation,
  } = useFormValidation<HTMLDivElement>();
  const localizeError = (error: unknown, fallback?: string) => {
    const clientError = error as ClientErrorLike;
    const rawMessage =
      error instanceof Error
        ? error.message
        : typeof clientError?.message === "string"
          ? clientError.message
          : undefined;
    const resolvedFallback =
      clientError?.data?.code ||
      (rawMessage &&
        /failed to fetch|networkerror|load failed|network request failed/i.test(
          rawMessage,
        ))
        ? formatClientError(clientError, all)
        : (fallback ?? formatClientError(clientError, all));
    return localizeAccountErrorOrFallback(
      rawMessage,
      locale,
      resolvedFallback,
    );
  };
  // The note and expected version belong to one review, including cancel/reopen
  // and failed writes. Background refetches must never rebase that draft.
  const [draft, setDraft] = useState<{
    comment: string;
    expectedUpdatedAt: Date;
  } | null>(null);
  const submitted = useRef(false);
  const [decided, setDecided] = useState(false);
  const [savedToast, setSavedToast] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [reloading, setReloading] = useState(false);
  const [recoveryError, setRecoveryError] = useState<string | null>(null);
  const refreshReads = async () => {
    // A committed decision cannot be submitted again when a subsequent read
    // fails. Retry only synchronization, including the independent detail cache.
    const requestedTutorId = app.requestedTutorId;
    await settleRefreshes([
      async () => {
        await onChanged(true);
      },
      () => invalidateAndReport(utils.qualificationApplication.mine),
      () => invalidateAndReport(utils.subjectAvailability.options),
      () => invalidateAndReport(utils.admin.tutors),
      () =>
        requestedTutorId
          ? invalidateAndReport({
              invalidate: (_input, filters, options) =>
                utils.tutorDetails.get.invalidate(
                  { tutorId: requestedTutorId },
                  filters,
                  options,
                ),
            })
          : Promise.resolve(),
    ]);
  };
  const refreshDecision = async () => {
    setRefreshing(true);
    setRecoveryError(null);
    try {
      await refreshReads();
      setReviewOpen(false);
      setDraft(null);
    } catch (error) {
      setRecoveryError(localizeError(error, ui("loadFailed")));
    } finally {
      setRefreshing(false);
    }
  };
  const mutation = api.qualificationApplication.decide.useMutation({
    onSuccess: async () => {
      setDecided(true);
      setSavedToast(true);
      await refreshDecision();
    },
    onError: () => {
      void Promise.resolve()
        .then(() => onChanged())
        .catch(() => undefined);
    },
    onSettled: () => {
      submitted.current = false;
    },
  });
  // Keep InterviewApprovalDialog's commit isolated so dialog failures never
  // leak mutation.error or the parent card's stale-review warning.
  const interviewMutation = api.qualificationApplication.decide.useMutation();
  const hasPanel = app.status === "INTERVIEW" || !!app.interviewers?.length;
  const canApproveInterview =
    app.status === "INTERVIEW" &&
    !!app.interviewers?.length &&
    app.votes?.length === app.interviewers.length &&
    app.votes.filter((vote) => vote.accept).length * 2 >=
      app.interviewers.length;
  const interviewEvidence = (
    record: typeof app,
  ): InterviewApprovalEvidence => ({
    id: record.id,
    name: displayName ?? record.name,
    type: record.type,
    updatedAt: record.updatedAt,
    panel: (record.interviewers ?? []).map((person) => ({
      tutorId: person.tutor.id,
      name: person.tutor.englishName ?? person.tutor.id,
      attended: !!person.attended,
    })),
    interviewCompletedAt: record.interviewCompletedAt ?? null,
    interviewDurationMin: record.interviewDurationMin ?? null,
  });
  const canReview =
    !readOnly &&
    app.type !== "INITIAL" &&
    !!me &&
    ["ADMIN", "HEAD"].includes(me.role) &&
    me.tutorId !== app.requestedTutorId &&
    (!hasPanel ||
      (!me.tutorAccessRevoked &&
        !!app.interviewers?.some(
          (person) => person.isHead && person.tutor.id === me.tutorId,
        )));
  const open = app.status === "PENDING" || app.status === "INTERVIEW";
  const busy =
    mutation.isPending ||
    interviewMutation.isPending ||
    refreshing ||
    reloading;
  const locked = busy || decided || !!interviewApproval;
  const closeReview = () => {
    if (!busy && !submitted.current) {
      resetValidation();
      setReviewOpen(false);
    }
  };
  const comment = draft?.comment ?? "";
  const noteInvalid = !comment.trim();
  const showNoteError = validationAttempted && noteInvalid;
  const noteErrorId = `${fieldId}-note-err`;
  const submit = (accept: boolean) => {
    // React's pending render is asynchronous; this guard also stops two clicks
    // in the same tick, including opposite decisions on the same request.
    if (
      !canReview ||
      !open ||
      (!accept && !hasPanel) ||
      locked ||
      interviewOpen.current ||
      submitted.current
    )
      return;
    if (accept && hasPanel && !canApproveInterview) return;
    if (noteInvalid) {
      markValidationAttempted();
      return;
    }
    resetValidation();
    const activeDraft = draft ?? {
      comment,
      expectedUpdatedAt: app.updatedAt,
    };
    if (accept && hasPanel) {
      interviewOpen.current = true;
      setInterviewApproval({
        ...interviewEvidence(app),
        updatedAt: activeDraft.expectedUpdatedAt,
      });
      onInterviewApprovalActive?.(true);
      return;
    }
    submitted.current = true;
    mutation.mutate({ id: app.id, accept, ...activeDraft });
  };
  const reloadDraft = async () => {
    setReloading(true);
    setRecoveryError(null);
    try {
      const rows = await utils.admin.tutorApplications.fetch(undefined, {
        staleTime: 0,
      });
      const fresh = rows.find((row) => row.id === app.id);
      if (!fresh) {
        setRecoveryError(ui("loadFailed"));
        return;
      }
      // Explicit Reload replaces the note/version only after a successful GET.
      setDraft({ comment: "", expectedUpdatedAt: fresh.updatedAt });
      mutation.reset();
      resetValidation();
    } catch (error) {
      setRecoveryError(localizeError(error, ui("loadFailed")));
    } finally {
      setReloading(false);
    }
  };
  const fields = (
    <div ref={noteContainerRef} className="space-y-3">
      <div>
        <label className="label" htmlFor={`qualification-decision-${app.id}`}>
          {t("decisionNote")}
          <FieldRequirement state="required" />
        </label>
        <textarea
          id={`qualification-decision-${app.id}`}
          className="textarea w-full"
          rows={3}
          required
          maxLength={500}
          disabled={locked}
          aria-invalid={showNoteError ? true : undefined}
          aria-describedby={showNoteError ? noteErrorId : undefined}
          value={comment}
          onChange={(event) =>
            setDraft({
              comment: event.target.value,
              expectedUpdatedAt: draft?.expectedUpdatedAt ?? app.updatedAt,
            })
          }
        />
        <FieldError id={noteErrorId}>
          {showNoteError ? validationText("enterReason") : null}
        </FieldError>
      </div>
      {mutation.error && (
        <InlineNotice tone="error" announcement="alert">
          {localizeError(mutation.error)}
        </InlineNotice>
      )}
      {recoveryError && (
        <InlineNotice tone="error" announcement="alert">
          {recoveryError}
        </InlineNotice>
      )}
      {!decided &&
        (!!mutation.error ||
          (draft &&
            draft.expectedUpdatedAt.getTime() !== app.updatedAt.getTime())) && (
          <InlineNotice
            tone="warning"
            action={
              <Button disabled={busy} onClick={() => void reloadDraft()}>
                {t("reloadReview")}
              </Button>
            }
          >
            {t("reloadHelp")}
          </InlineNotice>
        )}
    </div>
  );
  const actions = (
    <>
      {/* Rejection belongs to the assigned chair's interview workflow only. */}
      {(hasPanel ? [true, false] : [true]).map((accept) => (
        <Button
          key={String(accept)}
          variant={accept ? "primary" : "secondary"}
          disabled={locked || (accept && hasPanel && !canApproveInterview)}
          onClick={() => submit(accept)}
        >
          {t(accept ? "approve" : "reject")}
        </Button>
      ))}
    </>
  );
  const grants = qualificationSnapshot(app.qualificationSnapshot);
  return (
    <div className="mt-4 space-y-3 rounded-lg border border-slate-200 bg-slate-50 p-4">
      {interviewApproval && (
        <InterviewApprovalDialog
          evidence={interviewEvidence(app)}
          initialComment={comment}
          initialEvidence={interviewApproval}
          initialDraft={interviewDraft}
          authorized={canReview}
          canApprove={canApproveInterview}
          canRetrySubmitted={app.status === "ACCEPTED"}
          commit={async (input) => {
            if (submitted.current) throw new Error(t("reloadHelp"));
            submitted.current = true;
            try {
              const result = await interviewMutation.mutateAsync({
                id: app.id,
                accept: true,
                ...input,
              });
              setDecided(true);
              return result;
            } finally {
              submitted.current = false;
            }
          }}
          refresh={() =>
            settleRefreshes([
              refreshReads,
              () => invalidateAndReport(utils.notification.list),
              () => invalidateAndReport(utils.notification.unreadCount),
            ])
          }
          reload={async () => {
            const rows = await utils.admin.tutorApplications.fetch(undefined, {
              staleTime: 0,
            });
            const current = rows.find((row) => row.id === app.id);
            if (
              current?.status !== "INTERVIEW" ||
              !current.interviewers.some(
                (person) => person.isHead && person.tutor.id === me?.tutorId,
              )
            )
              throw new Error(ui("loadFailed"));
            return interviewEvidence(current);
          }}
          onClose={(next) => {
            interviewOpen.current = false;
            interviewMutation.reset?.();
            setInterviewDraft(next);
            setInterviewApproval(null);
            onInterviewApprovalActive?.(false);
          }}
        />
      )}
      <p className="text-sm break-words whitespace-pre-wrap">
        {app.qualificationReason}
      </p>
      {app.decisionComment && (
        <p className="text-sm">
          {t("result", { comment: app.decisionComment })}
        </p>
      )}
      {!!grants.length && (
        <p className="text-sm">
          {t("granted", {
            subjects: grants.map((subject) => subject.name).join(", "),
          })}
        </p>
      )}
      {open && (
        <p className="muted text-sm">
          {t(hasPanel ? "interviewReview" : "directHelp")}
        </p>
      )}
      {open && !canReview && (
        <p className="muted text-sm">{t("reviewerOnly")}</p>
      )}
      {savedToast && !recoveryError && !refreshing && (
        <StatusToast
          tone="success"
          announcement="status"
          onDismiss={() => setSavedToast(false)}
        >
          {t("decisionSaved")}
        </StatusToast>
      )}
      {decided && recoveryError && (
        <InlineNotice
          tone="warning"
          announcement="status"
          action={
            !reviewOpen ? (
              <Button disabled={busy} onClick={() => void refreshDecision()}>
                {ui("retry")}
              </Button>
            ) : undefined
          }
        >
          {t("decisionRefreshFailed")}
        </InlineNotice>
      )}
      {open && canReview && !hasPanel && !decided && (
        <Button
          aria-haspopup="dialog"
          disabled={busy}
          onClick={() => {
            setDraft(
              (current) =>
                current ?? { comment: "", expectedUpdatedAt: app.updatedAt },
            );
            setReviewOpen(true);
          }}
        >
          {t("approveWithoutInterview")}
        </Button>
      )}
      {reviewOpen && ((open && canReview && !hasPanel) || decided) && (
        <Modal
          title={t("reviewTitle")}
          description={t("reviewHelp")}
          busy={busy}
          tone="warning"
          onClose={closeReview}
          footer={
            <>
              <Button
                data-dialog-autofocus
                disabled={busy}
                onClick={closeReview}
              >
                {ui("cancel")}
              </Button>
              {decided ? (
                <Button
                  disabled={!recoveryError}
                  onClick={() => void refreshDecision()}
                >
                  {ui("retry")}
                </Button>
              ) : (
                actions
              )}
            </>
          }
        >
          <div className="mb-4 space-y-1 text-sm break-words">
            <p className="font-semibold">
              <ParticipantName name={displayName ?? app.name} />
            </p>
            <p>
              {t(app.type)} ·{" "}
              {app.subjectIntents
                .map((intent) => intent.subject.name)
                .join(", ")}
            </p>
            <p className="muted whitespace-pre-wrap">
              {app.qualificationReason}
            </p>
          </div>
          {decided && (
            <p role="status" className="mb-3 text-sm">
              {t(recoveryError ? "decisionRefreshFailed" : "decisionSaved")}
            </p>
          )}
          {fields}
        </Modal>
      )}
      {open && canReview && hasPanel && !decided && (
        <>
          {fields}
          <div className="flex flex-wrap gap-2">{actions}</div>
        </>
      )}
    </div>
  );
}
