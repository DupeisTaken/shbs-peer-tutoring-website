"use client";

import { type ReactNode } from "react";
import { useFormatter, useTranslations } from "next-intl";

import { isOpenInterview } from "~/lib/interview-order";
import {
  InvalidityBadge,
  InvalidityNotice,
} from "~/app/_components/request-invalidity";

import { type TutorInterview } from "./interview-shared";
import { HeadScheduler } from "./interview-head-scheduler";
import { VoteForm } from "./interview-vote-form";
import { HeadDecision } from "./interview-head-decision";

/** Share evidence presentation while keeping chair actions and member voting separate. */
export function InterviewRow({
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
