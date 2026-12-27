"use client";

import { useEffect, useId, useState } from "react";
import { useTranslations } from "next-intl";

import { api } from "~/trpc/react";
import { useSafeLocale } from "~/app/_components/use-safe-locale";
import { useSessionAccessDenied } from "~/app/_components/session-view-state";
import { DisclosureIcon } from "~/app/_components/icons";
import { Button } from "~/app/_components/ui/button";
import { StatusToast } from "~/app/_components/ui/top-toast";
import {
  type InterviewApprovalDraft,
  type InterviewApprovalEvidence,
} from "~/app/_components/interview-approval-dialog";
import { isOpenInterview, orderInterviews } from "~/lib/interview-order";

import { localizeInterviewError } from "./interviews/interview-shared";
import { InterviewRow } from "./interviews/interview-row";
import { TutorInterviewApproval } from "./interviews/tutor-interview-approval";

export { ScheduleInterviewDetails } from "./schedule-interview-details";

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
  const contentId = `${headingId}-content`;
  const followupsId = `${headingId}-followups`;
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
  const [sectionNode, setSectionNode] = useState<HTMLElement | null>(null);
  // Destination focus is explicit navigation (including same-hash task links).
  // Internal field focus never expands a manually collapsed section.
  useEffect(() => {
    if (!sectionNode) return;
    const onFocus = (event: FocusEvent) => {
      if (event.target === sectionNode) setExpanded(true);
    };
    sectionNode.addEventListener("focus", onFocus);
    return () => sectionNode.removeEventListener("focus", onFocus);
  }, [sectionNode]);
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
      ref={setSectionNode}
      id="tutor-interviews"
      aria-labelledby={headingId}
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
            aria-controls={contentId}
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
            type="button"
            className="btn-secondary btn-sm"
            onClick={() => void interviews.refetch()}
          >
            {t("tutor.tasks.retry")}
          </button>
        </p>
      )}
      <div
        id={contentId}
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
                  aria-describedby={followups ? followupsId : undefined}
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
                  <p id={followupsId} className="muted mt-2 text-sm">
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
