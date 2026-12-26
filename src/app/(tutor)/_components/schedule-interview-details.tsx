"use client";

import { useCallback, useState, type ReactNode } from "react";
import { useFormatter, useTranslations } from "next-intl";

import { api } from "~/trpc/react";
import { useSafeLocale } from "~/app/_components/use-safe-locale";
import { useSessionAccessDenied } from "~/app/_components/session-view-state";
import { Button } from "~/app/_components/ui/button";
import { ProfileDialog } from "~/app/_components/profile-dialog";
import { isOpenInterview, orderInterviews } from "~/lib/interview-order";

import {
  localizeInterviewError,
  type TutorInterview,
} from "./interviews/interview-shared";
import { VoteForm } from "./interviews/interview-vote-form";
import { InterviewRow } from "./interviews/interview-row";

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
