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
import { useRouter } from "next/navigation";

import { useFormatter, useTranslations, useTimeZone } from "next-intl";

import { api, type RouterOutputs } from "~/trpc/react";
import { localizeAccountErrorOrFallback } from "~/lib/account-error-message";
import { formatClientError, type ClientErrorLike } from "~/lib/client-error-message";
import { useSafeLocale } from "~/app/_components/use-safe-locale";
import { useDialog } from "~/app/_components/confirm-dialog";
import { useSessionAccessDenied } from "~/app/_components/session-view-state";
import { DisclosureIcon } from "~/app/_components/icons";
import { FieldRequirement } from "~/app/_components/field-requirement";
import { Button } from "~/app/_components/ui/button";
import {
  FieldError,
  useFormValidation,
} from "~/app/_components/ui/form-validation";
import { InlineNotice } from "~/app/_components/ui/patterns";
import { StatusToast } from "~/app/_components/ui/top-toast";
import { ProfileDialog } from "~/app/_components/profile-dialog";
import {
  InterviewApprovalDialog,
  type InterviewApprovalDraft,
  type InterviewApprovalEvidence,
} from "~/app/_components/interview-approval-dialog";
import { invalidateAndReport } from "~/lib/invalidate-refresh";
import { settleRefreshes } from "~/lib/settle-refreshes";
import { isOpenInterview, orderInterviews } from "~/lib/interview-order";
import {
  InvalidityBadge,
  InvalidityNotice,
} from "~/app/_components/request-invalidity";

import { programDateTimeInput, parseProgramDateTime } from "~/lib/program-time";

type Status = "PENDING" | "INTERVIEW" | "ACCEPTED" | "REJECTED" | "RECALLED";
type TutorInterview = RouterOutputs["tutor"]["myInterviews"][number];

function localizeInterviewError(
  error: ClientErrorLike,
  locale: string,
  t: (key: string) => string,
  preservedMessages?: readonly string[],
): string {
  const message = error?.message;
  if (message && preservedMessages?.includes(message)) return message;
  return localizeAccountErrorOrFallback(
    message,
    locale,
    formatClientError(error, t),
  );
}

/** This mutation observer mounts only after an authorized chair opens approval. */
function TutorInterviewApproval({
  approval,
  current,
  initialDraft,
  onClose,
  onSaved,
}: {
  approval: { evidence: InterviewApprovalEvidence; comment: string };
  current: TutorInterview | undefined;
  initialDraft?: InterviewApprovalDraft;
  onClose: (draft?: InterviewApprovalDraft) => void;
  onSaved: () => void;
}) {
  const t = useTranslations();
  const utils = api.useUtils();
  const router = useRouter();
  const approve = api.tutor.decideInterview.useMutation();
  return (
    <InterviewApprovalDialog
      evidence={current ?? approval.evidence}
      initialComment={approval.comment}
      initialEvidence={approval.evidence}
      initialDraft={initialDraft}
      authorized={!!current?.canChair && !current.isInvalid}
      canApprove={
        !!current &&
        current.status === "INTERVIEW" &&
        current.tally.accepts + current.tally.rejects ===
          current.panel.length &&
        current.tally.accepts >= current.tally.rejects
      }
      canRetrySubmitted={current?.status === "ACCEPTED"}
      commit={async (input) => {
        const result = await approve.mutateAsync({
          applicationId: approval.evidence.id,
          accept: true,
          ...input,
        });
        onSaved();
        return result;
      }}
      refresh={() =>
        settleRefreshes([
          () => invalidateAndReport(utils.tutor.myInterviews),
          ...(utils.personalSchedule?.interviews
            ? [() => invalidateAndReport(utils.personalSchedule.interviews)]
            : []),
          () => invalidateAndReport(utils.notification.list),
          () => invalidateAndReport(utils.notification.unreadCount),
          () => utils.admin.registrationCodes.invalidate(),
          () => utils.admin.tutorApplications.invalidate(),
          ...(utils.admin?.navQueueCounts
            ? [() => invalidateAndReport(utils.admin.navQueueCounts)]
            : []),
          ...(utils.admin?.activitySummary
            ? [() => invalidateAndReport(utils.admin.activitySummary)]
            : []),
          () => utils.interviewManagement.options.invalidate(),
          ...(utils.subjectAvailability?.options
            ? [() => utils.subjectAvailability.options.invalidate()]
            : []),
          async () => {
            // The dashboard total is server-rendered. Verify a fresh read, then
            // replace that payload while preserving independent client drafts.
            await utils.tutor.myMonthlyTotal.fetch(undefined, { staleTime: 0 });
            router.refresh();
          },
        ])
      }
      reload={async () => {
        const rows = await utils.tutor.myInterviews.fetch(undefined, {
          staleTime: 0,
        });
        const row = rows.find((item) => item.id === approval.evidence.id);
        if (!row?.canChair || row.isInvalid || row.status !== "INTERVIEW")
          throw new Error(t("interviewApproval.unavailable"));
        return row;
      }}
      onClose={onClose}
    />
  );
}

function HeadScheduler({
  applicationId,
  current,
  updatedAt,
}: {
  applicationId: string;
  current: Date | null;
  updatedAt: Date | string;
}) {
  const t = useTranslations();
  const locale = useSafeLocale();
  const utils = api.useUtils();
  const timeZone = useTimeZone();
  const serverValue = current ? programDateTimeInput(current, timeZone) : "";
  const [inputError, setInputError] = useState("");
  const [reloading, setReloading] = useState(false);
  const [version, setVersion] = useState<Date>(() => new Date(updatedAt));
  const [savedValue, setSavedValue] = useState(serverValue);
  const [value, setValue] = useState(serverValue);
  const save = api.tutor.setInterviewTime.useMutation({
    onSuccess: (updated, variables) => {
      if (updated?.updatedAt) setVersion(new Date(updated.updatedAt));
      if (variables !== undefined) {
        const interviewAt = variables.interviewAt;
        setSavedValue(
          interviewAt instanceof Date ||
            typeof interviewAt === "string" ||
            typeof interviewAt === "number"
            ? programDateTimeInput(new Date(interviewAt), timeZone)
            : "",
        );
      }
      void settleRefreshes([
        () => invalidateAndReport(utils.tutor.myInterviews),
        ...(utils.personalSchedule?.interviews
          ? [() => invalidateAndReport(utils.personalSchedule.interviews)]
          : []),
        ...(utils.admin?.tutorApplications
          ? [() => invalidateAndReport(utils.admin.tutorApplications)]
          : []),
        ...(utils.interviewManagement?.options
          ? [() => invalidateAndReport(utils.interviewManagement.options)]
          : []),
      ]).catch(() => undefined);
    },
  });
  const propUpdatedAt = new Date(updatedAt);
  if (
    propUpdatedAt.getTime() > version.getTime() &&
    value === savedValue &&
    !save.error &&
    !inputError &&
    !save.isPending &&
    !reloading
  ) {
    setVersion(propUpdatedAt);
    setValue(serverValue);
    setSavedValue(serverValue);
  }

  const reloadCurrent = async () => {
    setReloading(true);
    setInputError("");
    try {
      const rows = await utils.tutor.myInterviews.fetch(undefined, {
        staleTime: 0,
      });
      const latest = rows.find((row) => row.id === applicationId);
      if (!latest) throw new Error(t("tutor.tasks.loadError"));
      const latestValue = latest.interviewAt
        ? programDateTimeInput(latest.interviewAt, timeZone)
        : "";
      setVersion(new Date(latest.updatedAt));
      setValue(latestValue);
      setSavedValue(latestValue);
      save.reset();
    } catch (error) {
      setInputError(
        error instanceof Error
          ? localizeInterviewError(error, locale, t, [
              t("tutor.tasks.loadError"),
            ])
          : t("tutor.tasks.loadError"),
      );
    } finally {
      setReloading(false);
    }
  };

  return (
    <div className="mt-2 flex flex-wrap items-center gap-2">
      <input
        type="datetime-local"
        className="input min-h-11 w-auto max-w-full lg:min-h-10"
        aria-label={t("tutor.interviews.setTime")}
        value={value}
        disabled={save.isPending || reloading}
        onChange={(e) => {
          setValue(e.target.value);
          setInputError("");
          // A new draft clears feedback from the previous submission.
          if (!save.isPending && (save.isSuccess || save.error)) save.reset();
        }}
      />
      <button
        className="btn-primary btn-sm min-h-11 lg:min-h-10"
        disabled={save.isPending || reloading}
        onClick={() => {
          let interviewAt: Date | null;
          try {
            interviewAt = value ? parseProgramDateTime(value, timeZone) : null;
          } catch (error) {
            setInputError(
              error instanceof Error
                ? localizeAccountErrorOrFallback(
                    error.message,
                    locale,
                    t("workflows.invalidDate"),
                  )
                : t("workflows.invalidDate"),
            );
            return;
          }
          setInputError("");
          save.mutate({
            applicationId,
            interviewAt,
            expectedUpdatedAt: version,
          });
        }}
      >
        {save.isPending
          ? t("tutor.interviews.saving")
          : t("tutor.interviews.setTime")}
      </button>
      <button
        className="btn-secondary btn-sm min-h-11 lg:min-h-10"
        disabled={save.isPending || reloading}
        onClick={() => {
          setValue(serverValue);
          setSavedValue(serverValue);
          setVersion(new Date(updatedAt));
          setInputError("");
          save.reset();
        }}
      >
        {t("common.cancel")}
      </button>
      {save.error && (
        <button
          type="button"
          className="btn-secondary btn-sm min-h-11 lg:min-h-10"
          disabled={save.isPending || reloading}
          onClick={() => void reloadCurrent()}
        >
          {t("tutor.tasks.retry")}
        </button>
      )}
      {inputError && (
        <StatusToast
          tone="error"
          announcement="alert"
          onDismiss={() => setInputError("")}
        >
          {inputError}
        </StatusToast>
      )}
      {save.error && (
        <StatusToast
          tone="error"
          announcement="alert"
          autoDismiss={false}
        >
          {localizeInterviewError(save.error, locale, t)}
        </StatusToast>
      )}
      {save.isSuccess && (
        <StatusToast
          tone="success"
          announcement="status"
          onDismiss={() => save.reset?.()}
        >
          {t("tutor.interviews.saved")}
        </StatusToast>
      )}
    </div>
  );
}

function VoteForm({
  applicationId,
  myVote,
  status,
  paused = false,
  renderContent,
  onPendingChange,
}: {
  applicationId: string;
  myVote: { accept: boolean; comment: string | null } | null;
  status: Status;
  paused?: boolean;
  /** Retained Schedule owners keep this draft and mutation alive when closed. */
  renderContent?: (content: ReactNode, pending: boolean) => ReactNode;
  onPendingChange?: (pending: boolean) => void;
}) {
  const t = useTranslations();
  const locale = useSafeLocale();
  const utils = api.useUtils();
  const serverComment = myVote?.comment ?? "";
  const [savedComment, setSavedComment] = useState(serverComment);
  const [comment, setComment] = useState(serverComment);
  const [accepted, setAccepted] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [syncFailed, setSyncFailed] = useState(false);
  const [pendingChoice, setPendingChoice] = useState<boolean | null>(null);
  const voteAdmitted = useRef(false);
  const votingClosed = paused || status !== "INTERVIEW";
  const synchronize = async () => {
    setSyncing(true);
    try {
      // One Schedule procedure owns both normal summaries and infinite agenda
      // pages. Wait for every active variant before releasing this vote owner.
      await settleRefreshes([
        () => invalidateAndReport(utils.tutor.myInterviews),
        ...(utils.personalSchedule?.interviews
          ? [() => invalidateAndReport(utils.personalSchedule.interviews)]
          : []),
      ]);
      setSyncFailed(false);
    } catch {
      // The vote was accepted. A read failure must never reject its mutation or
      // invite another vote as recovery; retry only the affected readers.
      setSyncFailed(true);
    } finally {
      setSyncing(false);
    }
  };
  const cast = api.tutor.castInterviewVote.useMutation({
    onMutate: () => setAccepted(false),
    onSuccess: async (_data, variables) => {
      if (variables !== undefined) {
        setSavedComment(variables.comment ?? "");
      }
      setAccepted(true);
      await synchronize();
    },
    onSettled: () => {
      voteAdmitted.current = false;
      setPendingChoice(null);
    },
  });
  const pending = !!cast.isPending || syncing;
  // Sync clean (unedited) vote comments when another surface updates the saved vote,
  // while preserving dirty local drafts across background refreshes.
  if (
    serverComment !== savedComment &&
    comment === savedComment &&
    !pending &&
    !cast.error &&
    !syncFailed
  ) {
    setComment(serverComment);
    setSavedComment(serverComment);
  }
  const blocked = votingClosed || pending || syncFailed;
  const submitVote = (accept: boolean) => {
    if (blocked || voteAdmitted.current) return;
    voteAdmitted.current = true;
    setPendingChoice(accept);
    cast.mutate({
      applicationId,
      accept,
      comment: comment.trim() || undefined,
    });
  };
  useLayoutEffect(() => {
    onPendingChange?.(pending);
    return () => onPendingChange?.(false);
  }, [pending, onPendingChange]);

  const content = (
    <div className="mt-2 space-y-2">
      <input
        className="input min-h-11 w-full lg:min-h-10"
        aria-label={t("tutor.interviews.voteCommentPlaceholder")}
        placeholder={t("tutor.interviews.voteCommentPlaceholder")}
        value={comment}
        disabled={blocked}
        onChange={(e) => setComment(e.target.value)}
      />
      {votingClosed && !paused && (
        <p className="muted text-xs" role="status">
          {t("tutor.interviews.votingClosed")}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <button
          className={`btn-sm min-h-11 lg:min-h-8 ${myVote?.accept === true || pendingChoice === true ? "btn-primary" : "btn-secondary"}`}
          aria-busy={pendingChoice === true || undefined}
          disabled={blocked}
          onClick={() => submitVote(true)}
        >
          <span aria-hidden="true">👍</span> {t("tutor.interviews.accept")}
        </button>
        <button
          className={`btn-sm min-h-11 lg:min-h-8 ${myVote?.accept === false || pendingChoice === false ? "btn-primary" : "btn-secondary"}`}
          aria-busy={pendingChoice === false || undefined}
          disabled={blocked}
          onClick={() => submitVote(false)}
        >
          <span aria-hidden="true">👎</span> {t("tutor.interviews.reject")}
        </button>
        {myVote && (
          <span className="muted text-xs">
            {t("tutor.interviews.yourVote", {
              vote: myVote.accept
                ? t("tutor.interviews.voteAccept")
                : t("tutor.interviews.voteReject"),
            })}
          </span>
        )}
        {!votingClosed && (
          <button
            type="button"
            className="btn-secondary btn-sm min-h-11 lg:min-h-8"
            disabled={pending || syncFailed}
            onClick={() => {
              setComment(myVote?.comment ?? "");
              setAccepted(false);
              cast.reset();
            }}
          >
            {t("common.cancel")}
          </button>
        )}
      </div>
      {cast.error && (
        <StatusToast
          tone="error"
          announcement="alert"
          onDismiss={() => cast.reset?.()}
        >
          {localizeInterviewError(cast.error, locale, t)}
        </StatusToast>
      )}
      {accepted && (
        <StatusToast
          tone="success"
          announcement="status"
          autoDismiss={!syncing}
          onDismiss={() => setAccepted(false)}
        >
          {t(
            syncing ? "tutor.interviews.voteSyncing" : "tutor.interviews.saved",
          )}
        </StatusToast>
      )}
      {syncFailed && (
        <InlineNotice
          tone="warning"
          announcement="alert"
          action={
            <Button
              size="compact"
              disabled={pending}
              onClick={() => void synchronize()}
            >
              {t("tutor.interviews.voteRefresh")}
            </Button>
          }
        >
          {t("tutor.interviews.voteRefreshFailed")}
        </InlineNotice>
      )}
    </div>
  );
  return renderContent ? renderContent(content, pending) : content;
}

function HeadDecision({
  applicationId,
  name,
  status,
  tally,
  panelSize,
  decisionComment,
  decidedBy,
  expectedUpdatedAt,
  onApprove,
  approvalBlocked,
}: {
  applicationId: string;
  name: string;
  status: Status;
  tally: { accepts: number; rejects: number };
  panelSize: number;
  decisionComment: string | null;
  decidedBy: string | null;
  expectedUpdatedAt: Date;
  onApprove: (comment: string, version: Date) => void;
  approvalBlocked: boolean;
}) {
  const t = useTranslations();
  const locale = useSafeLocale();
  const utils = api.useUtils();
  const [comment, setComment] = useState("");
  const commentId = useId();
  const commentErrorId = `${commentId}-error`;
  const { containerRef, attempted, markAttempted, resetValidation } =
    useFormValidation<HTMLDivElement>();
  const { confirm, dialog } = useDialog();
  const [version, setVersion] = useState(expectedUpdatedAt);
  const [reloading, setReloading] = useState(false);
  const [reloadError, setReloadError] = useState("");
  const decide = api.tutor.decideInterview.useMutation({
    onSuccess: () =>
      settleRefreshes([
        () => invalidateAndReport(utils.tutor.myInterviews),
        ...(utils.personalSchedule?.interviews
          ? [() => invalidateAndReport(utils.personalSchedule.interviews)]
          : []),
        ...(utils.notification?.list
          ? [() => invalidateAndReport(utils.notification.list)]
          : []),
        ...(utils.notification?.unreadCount
          ? [() => invalidateAndReport(utils.notification.unreadCount)]
          : []),
        ...(utils.admin?.tutorApplications
          ? [() => invalidateAndReport(utils.admin.tutorApplications)]
          : []),
        ...(utils.admin?.navQueueCounts
          ? [() => invalidateAndReport(utils.admin.navQueueCounts)]
          : []),
        ...(utils.admin?.activitySummary
          ? [() => invalidateAndReport(utils.admin.activitySummary)]
          : []),
        ...(utils.interviewManagement?.options
          ? [() => invalidateAndReport(utils.interviewManagement.options)]
          : []),
      ]).catch(() => undefined),
    onError: () => utils.tutor.myInterviews.invalidate(),
  });
  const expectedTime = new Date(expectedUpdatedAt).getTime();
  const versionTime = new Date(version).getTime();
  if (
    expectedTime > versionTime &&
    !comment.trim() &&
    !decide.error &&
    !decide.isPending &&
    !reloading &&
    !approvalBlocked
  ) {
    setVersion(expectedUpdatedAt);
  }

  const decided = status === "ACCEPTED" || status === "REJECTED";
  const queued = !!decide.error?.data?.approvalId;
  const recordDecision = async (accept: boolean) => {
    if (
      await confirm({
        title: t(
          accept ? "tutor.interviews.approve" : "tutor.interviews.reject",
        ),
        message: t("tutor.tasks.confirmDecision", {
          name,
          outcome: t(
            accept
              ? "tutor.interviews.voteAccept"
              : "tutor.interviews.voteReject",
          ),
        }),
        confirmLabel: t(
          accept ? "tutor.interviews.approve" : "tutor.interviews.reject",
        ),
        cancelLabel: t("common.cancel"),
        danger: !accept,
      })
    )
      decide.mutate({
        applicationId,
        accept,
        comment: comment.trim(),
        expectedUpdatedAt: version,
      });
  };
  // Simple majority decides; the selected eligible chair resolves a tied panel.
  const majority =
    tally.accepts > tally.rejects
      ? t("tutor.interviews.majorityAccept")
      : tally.rejects > tally.accepts
        ? t("tutor.interviews.majorityReject")
        : t("tutor.interviews.majorityTie");

  const decisionToasts = (
    <>
      {decide.error && !queued && (
        <StatusToast tone="error" announcement="alert" autoDismiss={false}>
          {localizeInterviewError(decide.error, locale, t)}
        </StatusToast>
      )}
      {reloadError && (
        <StatusToast
          tone="error"
          announcement="alert"
          onDismiss={() => setReloadError("")}
        >
          {reloadError}
        </StatusToast>
      )}
      {queued && (
        <StatusToast tone="warning" announcement="status">
          {t("approvals.queuedBody")}
        </StatusToast>
      )}
      {decide.isSuccess && (
        <StatusToast
          tone="success"
          announcement="status"
          onDismiss={() => decide.reset?.()}
        >
          {t("tutor.interviews.saved")}
        </StatusToast>
      )}
    </>
  );

  const commentInvalid = attempted && !comment.trim();

  return (
    <>
      {decisionToasts}
      {decided ? (
        <div className="mt-2 rounded-md bg-slate-50 p-2 text-sm">
          <span className={status === "ACCEPTED" ? "badge-green" : "badge-red"}>
            {status === "ACCEPTED"
              ? t("tutor.interviews.statusAccepted")
              : t("tutor.interviews.statusRejected")}
          </span>
          {decisionComment && (
            <span className="ml-2 text-slate-700">“{decisionComment}”</span>
          )}
          {decidedBy && (
            <span className="muted ml-1 text-xs">— {decidedBy}</span>
          )}
        </div>
      ) : (
        <div
          ref={containerRef}
          className="mt-2 space-y-2 border-t border-slate-100 pt-2"
        >
      {dialog}
      <p className="text-xs font-semibold tracking-wide text-slate-600 uppercase">
        {t("tutor.interviews.headDecision")}
      </p>
      <p className="muted text-xs">
        {t("tutor.interviews.tally", {
          accepts: tally.accepts,
          rejects: tally.rejects,
          majority,
        })}
      </p>
      <div>
        <label className="label" htmlFor={commentId}>
          {t("tutor.interviews.decisionCommentLabel")}
          <FieldRequirement state="required" />
        </label>
        <input
          id={commentId}
          className="input w-full"
          placeholder={t("tutor.interviews.decisionCommentPlaceholder")}
          value={comment}
          aria-invalid={commentInvalid || undefined}
          aria-describedby={commentInvalid ? commentErrorId : undefined}
          disabled={decide.isPending || queued || reloading || approvalBlocked}
          onChange={(e) => setComment(e.target.value)}
        />
        <FieldError id={commentErrorId}>
          {commentInvalid ? t("formValidation.enterComment") : null}
        </FieldError>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          className="btn-primary btn-sm"
          disabled={
            approvalBlocked ||
            decide.isPending ||
            queued ||
            reloading ||
            status !== "INTERVIEW" ||
            tally.accepts + tally.rejects < panelSize ||
            tally.accepts < tally.rejects
          }
          onClick={() => {
            if (!comment.trim()) {
              markAttempted();
              return;
            }
            resetValidation();
            onApprove(comment.trim(), version);
          }}
        >
          {t("tutor.interviews.approve")}
        </button>
        <button
          type="button"
          className="btn-danger btn-sm"
          disabled={
            decide.isPending ||
            approvalBlocked ||
            queued ||
            reloading ||
            status !== "INTERVIEW" ||
            tally.accepts + tally.rejects < panelSize ||
            tally.rejects < tally.accepts
          }
          onClick={() => {
            if (!comment.trim()) {
              markAttempted();
              return;
            }
            resetValidation();
            void recordDecision(false);
          }}
        >
          {t("tutor.interviews.reject")}
        </button>
        <button
          type="button"
          className="btn-secondary btn-sm"
          disabled={decide.isPending || queued || reloading || approvalBlocked}
          onClick={() => {
            setComment("");
            setVersion(expectedUpdatedAt);
            setReloadError("");
            resetValidation();
            decide.reset();
          }}
        >
          {t("common.cancel")}
        </button>
        {decide.error && !queued && (
          <button
            type="button"
            className="btn-secondary btn-sm"
            disabled={reloading || decide.isPending}
            onClick={async () => {
              setReloading(true);
              setReloadError("");
              try {
                // Only an explicit successful reload replaces this draft's version.
                // Background invalidation must never silently rebase a failed decision.
                const rows = await utils.tutor.myInterviews.fetch(undefined, {
                  staleTime: 0,
                });
                const current = rows.find((row) => row.id === applicationId);
                if (!current) throw new Error(t("tutor.tasks.loadError"));
                setVersion(current.updatedAt);
                setComment("");
                resetValidation();
                decide.reset();
              } catch (error) {
                setReloadError(
                  error instanceof Error
                    ? localizeInterviewError(error, locale, t, [
                        t("tutor.tasks.loadError"),
                      ])
                    : t("tutor.tasks.loadError"),
                );
              } finally {
                setReloading(false);
              }
            }}
          >
            {t("tutor.tasks.reloadDecision")}
          </button>
        )}
      </div>
    </div>
      )}
    </>
  );
}

/** Share evidence presentation while keeping chair actions and member voting separate. */
function InterviewRow({
  interview: a,
  rowId,
  hidden = false,
  chairActions = true,
  showVote = true,
  approvalBlocked = false,
  onApprove,
  voteForm,
}: {
  interview: TutorInterview;
  rowId?: string;
  hidden?: boolean;
  chairActions?: boolean;
  showVote?: boolean;
  approvalBlocked?: boolean;
  onApprove?: (comment: string, version: Date) => void;
  voteForm?: ReactNode;
}) {
  const t = useTranslations();
  const programFormat = useFormatter();
  const votes = a.votes;
  // Historical assignment is evidence; current server authority controls actions.
  const canChair = chairActions && a.isHead && a.canChair;
  return (
    <div
      key={a.id}
      id={rowId}
      hidden={hidden}
      data-interview-id={a.id}
      className="rounded-lg border border-slate-200 p-3"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="font-medium text-slate-900">
          {a.name}
          {a.isInvalid && (
            <span className="ml-2">
              <InvalidityBadge />
            </span>
          )}
          {a.isHead && (
            <span className="badge bg-accent-100 text-accent-700 ml-2">
              {t("tutor.interviews.youAreHead")}
            </span>
          )}
        </p>
        <p className="muted">{a.email}</p>
      </div>
      {a.isInvalid && (
        <div className="mt-2">
          <InvalidityNotice />
        </div>
      )}

      <ul className="mt-2 flex flex-wrap gap-2">
        {a.subjectIntents.map((ci, i) => (
          <li
            key={i}
            className="rounded bg-slate-100 px-2 py-0.5 text-xs text-slate-700"
          >
            {ci.subject.name}
            {/* Course-taking evidence belongs only to the initial intake. */}
            {a.type === "INITIAL" &&
              (ci.taken
                ? ` · ${ci.grade ?? t("tutor.interviews.taken")}`
                : ` · ${t("tutor.interviews.notTaken")}`)}
          </li>
        ))}
      </ul>

      {a.type !== "INITIAL" && a.qualificationReason && (
        <p className="mt-2 text-sm break-words whitespace-pre-wrap">
          {a.qualificationReason}
        </p>
      )}

      <p className="muted mt-2">
        {t("tutor.interviews.panel", {
          members: a.interviewers
            .map(
              (x) =>
                `${x.tutor.englishName}${x.isHead ? ` ${t("tutor.interviews.headSuffix")}` : ""}`,
            )
            .join(", "),
        })}
      </p>

      {a.status === "RECALLED" ? (
        <p className="badge-slate mt-2">
          {t("qualificationRequests.RECALLED")}
        </p>
      ) : canChair &&
        !a.isInvalid &&
        (a.status === "PENDING" || a.status === "INTERVIEW") ? (
        <HeadScheduler
          applicationId={a.id}
          current={a.interviewAt}
          updatedAt={a.updatedAt}
        />
      ) : (
        <p className="muted mt-2">
          {a.interviewAt
            ? t("tutor.interviews.scheduled", {
                time: programFormat.dateTime(new Date(a.interviewAt), {
                  dateStyle: "medium",
                  timeStyle: "short",
                }),
              })
            : t("tutor.interviews.awaitingSchedule")}
        </p>
      )}
      {a.isHead && !a.canChair && !a.isInvalid && isOpenInterview(a) && (
        <p className="mt-2 text-sm text-amber-800">
          {t("interviewReview.chairNeedsUpdate")}
        </p>
      )}

      <p className="mt-2 text-sm">
        {a.interviewCompletedAt
          ? t("interviewReview.recorded", {
              minutes: a.interviewDurationMin ?? 0,
              date: programFormat.dateTime(a.interviewCompletedAt, {
                dateStyle: "medium",
                timeStyle: "short",
              }),
            })
          : t("interviewReview.completionPending")}
      </p>
      {a.interviewCompletedAt && (
        <p className="muted text-sm">
          {t("interviewReview.myCredit", {
            // Match completion review's locale-aware display; retain exact stored credit.
            hours: programFormat.number(a.myAwardedHours, {
              maximumFractionDigits: 4,
            }),
          })}
        </p>
      )}
      {a.pendingDecision && (
        <p className="mt-2 text-sm text-amber-800">
          {t("interviewReview.decisionPending")}
        </p>
      )}
      {/* Panelists and chairs can vote directly here; Schedule links remain when showVote is false. */}
      {showVote ? (
        voteForm ?? (
          <VoteForm
            applicationId={a.id}
            myVote={a.myVote}
            status={a.status}
            paused={a.isInvalid}
          />
        )
      ) : (
        (!!a.myVote || (!a.isInvalid && a.status === "INTERVIEW")) && (
          <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1">
            {a.myVote && (
              <span className="muted text-xs">
                {t("tutor.interviews.yourVote", {
                  vote: a.myVote.accept
                    ? t("tutor.interviews.voteAccept")
                    : t("tutor.interviews.voteReject"),
                })}
              </span>
            )}
            {!a.isInvalid && a.status === "INTERVIEW" && (
              <a
                className="link inline-flex min-h-11 items-center text-sm lg:min-h-8"
                href={
                  a.interviewAt ? `#interview-${a.id}` : "#tutor-appointments"
                }
              >
                {t(
                  a.myVote
                    ? "tutor.interviews.updateVoteInSchedule"
                    : "tutor.interviews.voteInSchedule",
                )}
              </a>
            )}
          </div>
        )
      )}

      {/* Panel votes (visible to all panelists) */}
      {votes.length > 0 && (
        <ul className="mt-2 space-y-0.5">
          {votes.map((v) => (
            <li key={v.tutorId} className="text-xs text-slate-600">
              <span aria-hidden="true">{v.accept ? "👍" : "👎"}</span>
              <span className="sr-only">
                {t(
                  v.accept
                    ? "tutor.interviews.accept"
                    : "tutor.interviews.reject",
                )}
                {": "}
              </span>{" "}
              {v.tutor.englishName}
              {v.comment ? ` — ${v.comment}` : ""}
            </li>
          ))}
        </ul>
      )}

      {/* Head's final decision */}
      {canChair &&
        !a.isInvalid &&
        a.type !== "ADDITIONAL_SUBJECT" &&
        a.type !== "HIGHER_LEVEL" && (
          <HeadDecision
            applicationId={a.id}
            name={a.name}
            status={a.status}
            tally={a.tally}
            panelSize={a.interviewers.length}
            decisionComment={a.decisionComment}
            decidedBy={a.decidedByTutor?.englishName ?? null}
            expectedUpdatedAt={a.updatedAt}
            approvalBlocked={approvalBlocked}
            onApprove={(comment, version) => onApprove?.(comment, version)}
          />
        )}
      {canChair &&
        a.status !== "RECALLED" &&
        (a.type === "ADDITIONAL_SUBJECT" || a.type === "HIGHER_LEVEL") && (
          <a
            className="link mt-3 inline-flex min-h-11 items-center lg:min-h-8"
            href={`/admin/applications#application-${a.id}`}
          >
            {t("qualificationRequests.reviewLink")}
          </a>
        )}
      {(a.isInvalid ||
        !canChair ||
        a.type === "ADDITIONAL_SUBJECT" ||
        a.type === "HIGHER_LEVEL") &&
        (a.status === "ACCEPTED" || a.status === "REJECTED") && (
          <div className="mt-2 rounded-md bg-slate-50 p-2 text-sm">
            <span
              className={a.status === "ACCEPTED" ? "badge-green" : "badge-red"}
            >
              {a.status === "ACCEPTED"
                ? t("tutor.interviews.statusAccepted")
                : t("tutor.interviews.statusRejected")}
            </span>
            {a.decisionComment && (
              <span className="ml-2 text-slate-700">“{a.decisionComment}”</span>
            )}
          </div>
        )}
    </div>
  );
}

export function MyInterviews({
  audience = "all",
  showEmpty = false,
}: {
  audience?: "all" | "chair" | "panelist";
  /** Render the workspace card (empty state + manual refresh) even when no interviews exist yet. */
  showEmpty?: boolean;
}) {
  const t = useTranslations();
  const locale = useSafeLocale();
  const headingId = useId();
  const utils = api.useUtils();
  const interviews = api.tutor.myInterviews.useQuery();
  const [approvalSaved, setApprovalSaved] = useState(false);
  const [approval, setApproval] = useState<{
    evidence: InterviewApprovalEvidence;
    comment: string;
  } | null>(null);
  const [approvalDrafts, setApprovalDrafts] = useState<
    ReadonlyMap<string, InterviewApprovalDraft>
  >(() => new Map());
  const accessDenied = useSessionAccessDenied(interviews);
  const [expanded, setExpanded] = useState(true);
  const [historyOpen, setHistoryOpen] = useState(false);
  // Destination focus is explicit navigation (including same-hash task links).
  // Internal field focus never expands a manually collapsed section.
  useEffect(() => {
    const arrive = () => {
      if (
        ["#tutor-interviews", "#chair-interviews"].includes(
          window.location.hash,
        )
      )
        setExpanded(true);
    };
    arrive();
    window.addEventListener("hashchange", arrive);
    return () => window.removeEventListener("hashchange", arrive);
  }, []);
  const list = orderInterviews(interviews.data ?? []).filter((row) =>
    audience === "chair"
      ? row.isHead
      : audience === "panelist"
        ? !row.isHead
        : true,
  );
  const active = list.filter(isOpenInterview);
  const history = list.filter((row) => !isOpenInterview(row));
  const currentApproval = approval
    ? list.find((row) => row.id === approval.evidence.id)
    : undefined;
  const chairOnly = audience === "chair";
  const workspace = chairOnly || showEmpty;
  const refreshing = !!interviews.isFetching;
  const refreshChairWorkspace = () => {
    void interviews.refetch?.();
    void utils.personalSchedule?.interviews?.invalidate();
  };
  const refreshButton = workspace ? (
    <Button
      size="compact"
      className="gap-1.5"
      disabled={refreshing}
      onClick={refreshChairWorkspace}
    >
      <svg
        aria-hidden="true"
        viewBox="0 0 16 16"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.75"
        strokeLinecap="round"
        strokeLinejoin="round"
        className={`h-3.5 w-3.5 shrink-0 ${refreshing ? "animate-spin" : ""}`}
      >
        <path d="M13.5 8a5.5 5.5 0 1 1-1.35-3.6" />
        <path d="M13.5 2.75v2.75h-2.75" />
      </svg>
      <span>
        {t(refreshing ? "interviewReview.refreshing" : "interviewReview.refresh")}
      </span>
    </Button>
  ) : null;
  const followups = history.filter(
    (row) =>
      !row.isInvalid && row.status !== "RECALLED" && !row.interviewCompletedAt,
  ).length;

  if (accessDenied)
    return (
      <section
        id="tutor-interviews"
        tabIndex={-1}
        className="card space-y-3 p-5"
      >
        <h2 className="section-title">{t("dashboard.interviews.title")}</h2>
        <p role="alert">{t("interviewReview.accessDenied")}</p>
        <Button
          disabled={interviews.isFetching}
          onClick={() => void interviews.refetch()}
        >
          {t("tutor.tasks.retry")}
        </Button>
      </section>
    );

  if (list.length === 0 && !interviews.error && !interviews.isLoading) {
    if (!workspace) return null;
    return (
      <section
        id="tutor-interviews"
        tabIndex={-1}
        className="card scroll-mt-6 space-y-2 p-5"
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="section-title">{t("dashboard.interviews.title")}</h2>
          {refreshButton}
        </div>
        <p className="muted">
          {t(
            chairOnly
              ? "tutor.interviews.chairHelp"
              : "tutor.interviews.workspaceHelp",
          )}
        </p>
        <p className="muted text-sm">
          {t(
            chairOnly
              ? "interviewReview.noChairInterviews"
              : "interviewReview.noAssignedInterviews",
          )}
        </p>
      </section>
    );
  }

  return (
    <section
      id="tutor-interviews"
      aria-labelledby={headingId}
      onFocus={(event) => {
        if (event.target === event.currentTarget) setExpanded(true);
      }}
      tabIndex={-1}
      className="card scroll-mt-6 p-5"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 id={headingId} className="section-title">
          {t("dashboard.interviews.title")} ({list.length})
        </h2>
        <div className="flex flex-wrap items-center gap-2">
          {refreshButton}
          <Button
            size="compact"
            aria-expanded={expanded}
            aria-controls="interview-section-content"
            onClick={() => setExpanded(!expanded)}
          >
            {t(expanded ? "interviewReview.collapse" : "interviewReview.expand")}
          </Button>
        </div>
      </div>
      <p className="muted mt-1 mb-3">
        {t(
          chairOnly
            ? "tutor.interviews.chairHelp"
            : showEmpty
              ? "tutor.interviews.workspaceHelp"
              : "tutor.interviews.help",
        )}
      </p>
      {approvalSaved && (
        <StatusToast
          tone="success"
          announcement="status"
          onDismiss={() => setApprovalSaved(false)}
        >
          {t("interviewApproval.saved")}
        </StatusToast>
      )}
      {approval && (
        <TutorInterviewApproval
          key={approval.evidence.id}
          approval={approval}
          current={currentApproval}
          initialDraft={approvalDrafts.get(approval.evidence.id)}
          onSaved={() => setApprovalSaved(true)}
          onClose={(draft) => {
            setApprovalDrafts((current) => {
              const next = new Map(current);
              if (draft) next.set(approval.evidence.id, draft);
              else next.delete(approval.evidence.id);
              return next;
            });
            setApproval(null);
          }}
        />
      )}
      {interviews.isLoading && <p role="status">{t("tutor.tasks.loading")}</p>}
      {interviews.error && (
        <p role="alert">
          {localizeInterviewError(interviews.error, locale, t)}{" "}
          <button
            className="btn-secondary btn-sm"
            onClick={() => void interviews.refetch()}
          >
            {t("tutor.tasks.retry")}
          </button>
        </p>
      )}
      <div
        id="interview-section-content"
        hidden={!expanded}
        className="space-y-3 max-lg:[&_button]:min-h-11"
      >
        <h3 className="font-semibold">
          {t("interviewReview.active", { count: active.length })}
        </h3>
        {active.length === 0 && (
          <p className="muted">{t("interviewReview.noActive")}</p>
        )}
        {/* One flat keyed sibling list retains drafts when current server state moves a row. */}
        {[...active, null, ...history].map((a) => {
          if (!a)
            return (
              <div key="completed-menu">
                <Button
                  aria-expanded={historyOpen}
                  aria-describedby={
                    followups ? "interview-completion-followups" : undefined
                  }
                  aria-controls={
                    history
                      .map((row) => `completed-interview-${row.id}`)
                      .join(" ") || undefined
                  }
                  className="w-full justify-between"
                  onClick={() => setHistoryOpen(!historyOpen)}
                >
                  <span>
                    {t("interviewReview.completed", { count: history.length })}
                  </span>
                  <DisclosureIcon open={historyOpen} />
                </Button>
                {followups > 0 && (
                  <p
                    id="interview-completion-followups"
                    className="muted mt-2 text-sm"
                  >
                    {t("interviewReview.historyFollowups", {
                      count: followups,
                    })}
                  </p>
                )}
              </div>
            );
          return (
            <InterviewRow
              key={a.id}
              interview={a}
              rowId={
                !isOpenInterview(a) ? `completed-interview-${a.id}` : undefined
              }
              showVote
              hidden={!isOpenInterview(a) && !historyOpen}
              approvalBlocked={!!approval}
              onApprove={(comment, version) =>
                setApproval({ evidence: { ...a, updatedAt: version }, comment })
              }
            />
          );
        })}
      </div>
    </section>
  );
}

function ChairWorkspaceAction({
  href,
  label,
  pending = false,
  onClick,
}: {
  href: string;
  label: string;
  pending?: boolean;
  onClick: (event: React.MouseEvent<HTMLAnchorElement>) => void;
}) {
  return (
    <div className="mt-4 flex flex-wrap items-center justify-end border-t border-slate-100 pt-3">
      <a
        className={`btn control-compact border-accent-200 bg-accent-50 text-accent-800 hover:border-accent-300 hover:bg-accent-100 active:bg-accent-200/70 gap-1.5 border ${pending ? "pointer-events-none opacity-50" : ""}`}
        href={href}
        aria-disabled={pending || undefined}
        onClick={onClick}
      >
        <span>{label}</span>
        <svg
          aria-hidden="true"
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.75"
          strokeLinecap="round"
          strokeLinejoin="round"
          className="h-3.5 w-3.5 shrink-0"
        >
          <path d="M3.5 8h9" />
          <path d="M8.75 4.25 12.5 8l-3.75 3.75" />
        </svg>
      </a>
    </div>
  );
}

/** Keep each deliberately opened vote owner alive even after its reader closes.
 * Cached evidence is never rendered after denial or removal from the live panel. */
function RetainedScheduleInterview({
  interview,
  authorized,
  open,
  onClose,
  onPendingChange,
  feedback,
  readable,
  chairHref,
  onOpenChair,
}: {
  interview: TutorInterview;
  authorized: boolean;
  open: boolean;
  onClose: () => void;
  onPendingChange: (id: string, pending: boolean) => void;
  feedback: ReactNode;
  readable: boolean;
  chairHref: string;
  onOpenChair: (
    event: React.MouseEvent<HTMLAnchorElement>,
    pending: boolean,
  ) => void;
}) {
  const t = useTranslations();
  const reportPending = useCallback(
    (pending: boolean) => onPendingChange(interview.id, pending),
    [interview.id, onPendingChange],
  );
  return (
    <VoteForm
      applicationId={interview.id}
      myVote={interview.myVote}
      status={interview.status}
      paused={!authorized || !readable || interview.isInvalid}
      onPendingChange={reportPending}
      renderContent={(vote, pending) =>
        authorized && open ? (
          <ProfileDialog
            title={interview.name}
            onClose={onClose}
            pending={pending}
          >
            {feedback}
            <InterviewRow
              interview={interview}
              chairActions={false}
              voteForm={vote}
            />
            {interview.isHead && (
              <ChairWorkspaceAction
                href={chairHref}
                label={t("unifiedScheduleInterview.chairWorkspace")}
                pending={pending}
                onClick={(event) => onOpenChair(event, pending)}
              />
            )}
          </ProfileDialog>
        ) : null
      }
    />
  );
}

/** Schedule owns one always-mounted controller. Its first deliberate open starts
 * private reads; later closes retain independent drafts and in-flight vote observers.
 * Every assigned panelist (including the chair) casts their member vote here. */
export function ScheduleInterviewDetails({
  applicationId,
  onClose,
  showAll = false,
  enabled = true,
  compact = false,
}: {
  applicationId: string | null;
  onClose: () => void;
  showAll?: boolean;
  /** The summary owner conceals this retained controller when live access changes. */
  enabled?: boolean;
  compact?: boolean;
}) {
  const t = useTranslations();
  const locale = useSafeLocale();
  const format = useFormatter();
  const requested = applicationId !== null || showAll;
  const [activated, setActivated] = useState(requested);
  const interviews = api.tutor.myInterviews.useQuery(undefined, {
    enabled: enabled && (requested || activated),
  });
  const accessDenied = useSessionAccessDenied(interviews);
  const [selection, setSelection] = useState({
    request: applicationId,
    id: applicationId,
  });
  const [retained, setRetained] = useState<ReadonlyMap<string, TutorInterview>>(
    () => new Map(),
  );
  const [pendingIds, setPendingIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const pending = pendingIds.size > 0;
  const reportPending = useCallback((id: string, busy: boolean) => {
    setPendingIds((current) => {
      if (current.has(id) === busy) return current;
      const next = new Set(current);
      if (busy) next.add(id);
      else next.delete(id);
      return next;
    });
  }, []);
  if (requested && !activated) setActivated(true);
  // A changed route/list selection waits for the existing write to settle.
  // Reconcile before committing children so old evidence cannot flash under a
  // new selection; retained vote owners still survive an external Close.
  if (!pending && selection.request !== applicationId)
    setSelection({ request: applicationId, id: applicationId });
  const rows = orderInterviews(interviews.data ?? []);
  const current = rows.find((row) => row.id === selection.id);
  if (enabled && current && !accessDenied && !retained.has(current.id))
    setRetained(new Map(retained).set(current.id, current));
  const close = () => {
    if (pending) return;
    setSelection({ request: applicationId, id: null });
    onClose();
  };
  const chairHref = compact
    ? "#chair-interviews"
    : "/dashboard#chair-interviews";
  // Close the modal before switching to the Chair tab so TutorWorkspace sees no open dialog.
  const openChairWorkspace = (
    event: React.MouseEvent<HTMLAnchorElement>,
    busy: boolean,
  ) => {
    if (
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey
    )
      return;
    if (busy || pending) {
      event.preventDefault();
      return;
    }
    const url = new URL(
      event.currentTarget.getAttribute("href") ?? chairHref,
      window.location.href,
    );
    if (
      url.origin === window.location.origin &&
      ["/dashboard", "/schedule"].includes(url.pathname) &&
      url.hash &&
      !url.search
    ) {
      event.preventDefault();
      close();
      window.history.pushState(null, "", url.hash);
      window.requestAnimationFrame(() => {
        window.dispatchEvent(new HashChangeEvent("hashchange"));
      });
    }
  };
  // Include the first selected record immediately, then retain it by stable ID.
  const owners = new Map(retained);
  if (enabled && current && !accessDenied) owners.set(current.id, current);
  const visible = enabled && (requested || pending);
  const authorizedCurrent = !accessDenied && !!current;
  const showFallback = visible && (!selection.id || !authorizedCurrent);
  const hasChairRows = rows.some((row) => row.isHead);
  const feedback = interviews.error ? (
    <div className="mb-3 space-y-2">
      <p role="alert">{localizeInterviewError(interviews.error, locale, t)}</p>
      <Button
        disabled={interviews.isFetching}
        onClick={() => void interviews.refetch()}
      >
        {t("tutor.tasks.retry")}
      </Button>
    </div>
  ) : null;
  return (
    <>
      {[...owners.values()].map((snapshot) => {
        const live = rows.find((row) => row.id === snapshot.id);
        return (
          <RetainedScheduleInterview
            key={snapshot.id}
            interview={live ?? snapshot}
            authorized={enabled && !accessDenied && !!live}
            open={visible && selection.id === snapshot.id}
            onClose={close}
            onPendingChange={reportPending}
            feedback={feedback}
            readable={!interviews.error}
            chairHref={chairHref}
            onOpenChair={openChairWorkspace}
          />
        );
      })}
      {showFallback && (
        <ProfileDialog
          title={t("unifiedScheduleInterview.title")}
          onClose={close}
          pending={pending}
        >
          {accessDenied ? (
            <p role="alert">{t("interviewReview.accessDenied")}</p>
          ) : interviews.isLoading ? (
            <p role="status">{t("tutor.tasks.loading")}</p>
          ) : selection.id ? (
            <p role="alert">{t("unifiedScheduleInterview.unavailable")}</p>
          ) : (
            <div className="space-y-4">
              {[true, false].map((active) => {
                const group = rows.filter(
                  (row) => isOpenInterview(row) === active,
                );
                return (
                  <section key={String(active)} className="space-y-2">
                    <h3 className="font-semibold">
                      {t(
                        active
                          ? "interviewReview.active"
                          : "interviewReview.completed",
                        { count: group.length },
                      )}
                    </h3>
                    {group.length === 0 ? (
                      <p className="muted">
                        {t("unifiedScheduleInterview.emptyGroup")}
                      </p>
                    ) : (
                      <ul className="divide-y divide-slate-200">
                        {group.map((row) => (
                          <li
                            key={row.id}
                            className="flex flex-wrap items-center justify-between gap-2 py-2"
                          >
                            <div>
                              <p className="font-medium">
                                {row.name}
                                {row.isHead && (
                                  <span className="badge-slate ml-2">
                                    {t("unifiedSchedule.chair")}
                                  </span>
                                )}
                              </p>
                              <p className="muted text-sm">
                                {row.interviewAt
                                  ? format.dateTime(row.interviewAt, {
                                      dateStyle: "medium",
                                      timeStyle: "short",
                                    })
                                  : t("tutor.interviews.awaitingSchedule")}
                              </p>
                            </div>
                            <button
                              type="button"
                              className="link inline-flex min-h-11 items-center"
                              disabled={pending}
                              aria-label={`${t("tablePatterns.details")}: ${row.name}`}
                              onClick={() =>
                                setSelection({
                                  request: applicationId,
                                  id: row.id,
                                })
                              }
                            >
                              {t("tablePatterns.details")}
                            </button>
                          </li>
                        ))}
                      </ul>
                    )}
                  </section>
                );
              })}
              {hasChairRows && (
                <ChairWorkspaceAction
                  href={chairHref}
                  label={t("unifiedScheduleInterview.chairWorkspace")}
                  pending={pending}
                  onClick={(event) => openChairWorkspace(event, pending)}
                />
              )}
            </div>
          )}
          {(!!interviews.error || accessDenied) && (
            <div className="mt-3 space-y-2">
              {!accessDenied && (
                <p role="alert">
                  {localizeInterviewError(interviews.error, locale, t)}
                </p>
              )}
              <Button
                disabled={interviews.isFetching}
                onClick={() => void interviews.refetch()}
              >
                {t("tutor.tasks.retry")}
              </Button>
            </div>
          )}
        </ProfileDialog>
      )}
    </>
  );
}
