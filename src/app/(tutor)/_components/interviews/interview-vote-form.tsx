"use client";

import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useTranslations } from "next-intl";

import { api } from "~/trpc/react";
import { useSafeLocale } from "~/app/_components/use-safe-locale";
import { Button } from "~/app/_components/ui/button";
import { InlineNotice } from "~/app/_components/ui/patterns";
import { StatusToast } from "~/app/_components/ui/top-toast";
import { invalidateAndReport } from "~/lib/invalidate-refresh";
import { settleRefreshes } from "~/lib/settle-refreshes";

import {
  localizeInterviewError,
  type InterviewStatus,
} from "./interview-shared";

export function VoteForm({
  applicationId,
  myVote,
  status,
  paused = false,
  renderContent,
  onPendingChange,
}: {
  applicationId: string;
  myVote: { accept: boolean; comment: string | null } | null;
  status: InterviewStatus;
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
          type="button"
          className={`btn-sm min-h-11 lg:min-h-8 ${myVote?.accept === true || pendingChoice === true ? "btn-primary" : "btn-secondary"}`}
          aria-pressed={myVote?.accept === true}
          aria-busy={pendingChoice === true || undefined}
          disabled={blocked}
          onClick={() => submitVote(true)}
        >
          <span aria-hidden="true">👍</span> {t("tutor.interviews.accept")}
        </button>
        <button
          type="button"
          className={`btn-sm min-h-11 lg:min-h-8 ${myVote?.accept === false || pendingChoice === false ? "btn-primary" : "btn-secondary"}`}
          aria-pressed={myVote?.accept === false}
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
