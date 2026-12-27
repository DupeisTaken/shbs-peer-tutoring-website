"use client";
import Link from "next/link";
import { useState } from "react";
import { useLocale, useTranslations } from "next-intl";
import { api } from "~/trpc/react";
import { trpcQueryKey } from "~/lib/trpc-query-key";
import { localizeAccountErrorOrFallback } from "~/lib/account-error-message";
import { Button } from "~/app/_components/ui/button";
import { StatePanel } from "~/app/_components/ui/patterns";
import { QueryFeedback } from "~/app/_components/ui/query-feedback";
import { pairingScheduleText } from "~/lib/pairing-schedule";
import {
  useSessionAccessDenied,
  useSessionPageScroll,
} from "~/app/_components/session-view-state";
import { ProgramCalendarNotice } from "~/app/_components/program-calendar";
import { SchoolCalendarNotice } from "~/app/_components/school-calendar-notice";
import { SessionAgenda } from "~/app/_components/session-agenda";

/** Overview reads the same owned records as the detailed panels; it never creates an enrollment. */
export function TuteeOverview({
  viewScope = "",
  departed = false,
}: {
  viewScope?: string;
  departed?: boolean;
}) {
  const t = useTranslations("tuteePortal");
  const locale = useLocale();
  const scheduling = useTranslations("scheduling");
  const recovery = useTranslations("participantRecovery");
  const [deniedState, setDeniedState] = useState(false);
  const personalInput = { page: 0 };
  const personal = api.student.me.useQuery(personalInput, {
    enabled: !deniedState,
  });
  const requests = api.studentWorkflow.mine.useQuery(undefined, {
    enabled: !deniedState,
  });
  const denied = useSessionAccessDenied(
    {
      ...personal,
      denialKey: "tutee-overview-personal",
      queryKey: trpcQueryKey(api.student.me, ["student", "me"], personalInput),
    },
    {
      ...requests,
      denialKey: "tutee-overview-requests",
      queryKey: trpcQueryKey(api.studentWorkflow.mine, [
        "studentWorkflow",
        "mine",
      ]),
    },
  );
  if (deniedState !== denied) setDeniedState(denied);
  useSessionPageScroll({
    id: "student-dashboard-v1",
    scope: viewScope,
    ready: !!personal.data && !!requests.data,
    enabled: !denied,
  });
  if (denied)
    return (
      <StatePanel
        kind="denied"
        title={recovery("accessDenied")}
        action={
          <Button
            size="compact"
            disabled={personal.isFetching || requests.isFetching}
            onClick={() => {
              void personal.refetch();
              void requests.refetch();
            }}
          >
            {recovery("retry")}
          </Button>
        }
      >
        {recovery("accessDeniedHelp")}
      </StatePanel>
    );
  const open = requests.data?.filter((row) => row.state === "OPEN");
  const openSummaries =
    !requests.error && open
      ? open.map((row) => {
          const droppedIds = new Set(
            (row.droppedSubjects ?? []).map((drop) => drop.subjectId),
          );
          const activeSubjects = row.subjects.filter(
            (subject) => !droppedIds.has(subject.id),
          );
          const subjectsToShow =
            activeSubjects.length > 0 ? activeSubjects : row.subjects;
          const assignedNames = new Set(
            (row.pairings ?? []).map((pairing) => pairing.subject),
          );
          const assignedCount = subjectsToShow.filter((subject) =>
            assignedNames.has(subject.name),
          ).length;
          const totalSubjects = subjectsToShow.length;
          const status = !row.confirmedAt
            ? ("pendingVerification" as const)
            : assignedCount > 0 && assignedCount < totalSubjects
              ? ("partialAssignment" as const)
              : assignedCount > 0 || (row.pairings?.length ?? 0) > 0
                ? ("assigned" as const)
                : ("awaitingAssignment" as const);
          return {
            id: row.id,
            subjectList: subjectsToShow.map((subject) => subject.name).join(" · "),
            assignedCount,
            totalSubjects,
            status,
          };
        })
      : [];
  // Conditional guidance reflects real loaded request state; hidden on unavailable/denied reads.
  const nextStepKey =
    !requests.error && !personal.error && requests.data && personal.data && openSummaries.length > 0
      ? openSummaries.some((item) => item.status === "pendingVerification")
        ? "pendingVerification"
        : openSummaries.some((item) => item.status === "partialAssignment")
          ? "partialAssignment"
          : openSummaries.every((item) => item.status === "awaitingAssignment")
            ? "awaitingAssignment"
            : "assigned"
      : null;
  return (
    <div className="space-y-6">
      {/* The route header owns intake; these summaries describe only known records. */}
      <QueryFeedback
        hasData={!!personal.data || !!requests.data}
        loading={!personal.data || !requests.data}
        error={!!personal.error || !!requests.error}
        retrying={personal.isFetching || requests.isFetching}
        loadingTitle={recovery("loading")}
        errorTitle={recovery(
          personal.data || requests.data ? "refreshFailed" : "loadFailed",
        )}
        errorDetail={
          <ul>
            {personal.error && (
              <li>
                {t("schedule")}:{" "}
                {localizeAccountErrorOrFallback(
                  personal.error.message,
                  locale,
                  recovery(personal.data ? "refreshFailed" : "loadFailed"),
                )}
              </li>
            )}
            {requests.error && (
              <li>
                {t("requests")}:{" "}
                {localizeAccountErrorOrFallback(
                  requests.error.message,
                  locale,
                  recovery(requests.data ? "refreshFailed" : "loadFailed"),
                )}
              </li>
            )}
          </ul>
        }
        retryLabel={recovery("retry")}
        onRetry={() => {
          // Retry only failed reads; successful sibling summaries remain independent.
          if (personal.error) void personal.refetch();
          if (requests.error) void requests.refetch();
        }}
      />
      {!departed && <SessionAgenda role="tutee" preview />}
      <div className="grid gap-4 sm:grid-cols-2">
        <Link
          href="/student?view=schedule"
          className="card group hover:border-accent-300 focus-visible:ring-accent-500 flex flex-col p-4 transition hover:shadow-xs focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:outline-hidden sm:p-5"
        >
          <div className="flex items-center justify-between gap-2">
            <h2 className="section-title">{t("schedule")}</h2>
            <span
              aria-hidden="true"
              className="group-hover:text-accent-600 text-slate-400 transition group-hover:translate-x-0.5"
            >
              →
            </span>
          </div>
          <p className="mt-3 text-3xl font-bold text-slate-900 tabular-nums">
            {!personal.data || personal.error
              ? "—"
              : personal.data.schedule.filter(
                  (pairing) => pairing.scheduleConfirmed,
                ).length}
          </p>
          <p className="muted mt-1 text-sm">{t("scheduledSubjects")}</p>
          {/* A short recurring preview uses agreed weekly times, never a next-session date. */}
          {!personal.error && personal.data && personal.data.schedule.length > 0 && (
            <ul className="mt-4 space-y-2 border-t border-slate-100 pt-3 text-sm">
              {personal.data.schedule.slice(0, 3).map((pairing) => (
                <li key={pairing.id} className="[overflow-wrap:anywhere]">
                  <span className="font-medium">{pairing.subject}</span>
                  <span className="muted block">
                    {pairingScheduleText(
                      pairing,
                      scheduling("awaiting"),
                      locale,
                    )}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </Link>
        <Link
          href="/student?view=requests"
          className="card group hover:border-accent-300 focus-visible:ring-accent-500 flex flex-col p-4 transition hover:shadow-xs focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:outline-hidden sm:p-5"
        >
          <div className="flex items-center justify-between gap-2">
            <h2 className="section-title">{t("requests")}</h2>
            <span
              aria-hidden="true"
              className="group-hover:text-accent-600 text-slate-400 transition group-hover:translate-x-0.5"
            >
              →
            </span>
          </div>
          <p className="mt-3 text-3xl font-bold text-slate-900 tabular-nums">
            {!requests.data || requests.error ? "—" : open?.length}
          </p>
          <p className="muted mt-1 text-sm">{t("openRequests")}</p>
          {openSummaries.length > 0 && (
            <ul className="mt-4 space-y-2 border-t border-slate-100 pt-3 text-sm">
              {openSummaries.slice(0, 3).map((summary) => (
                <li key={summary.id} className="[overflow-wrap:anywhere]">
                  <span className="font-medium">{summary.subjectList}</span>
                  <span className="muted block">
                    {summary.status === "partialAssignment"
                      ? t("requestStatus.partialAssignment", {
                          assigned: summary.assignedCount,
                          total: summary.totalSubjects,
                        })
                      : t(`requestStatus.${summary.status}`)}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </Link>
      </div>
      {nextStepKey && (
        <section
          aria-labelledby="tutee-what-happens-next"
          className="card space-y-1.5 p-4 sm:p-5"
        >
          <h2
            id="tutee-what-happens-next"
            className="text-base font-semibold text-slate-900"
          >
            {t("whatHappensNext.title")}
          </h2>
          <p className="muted text-sm">
            {t(`whatHappensNext.${nextStepKey}`)}
          </p>
        </section>
      )}
      <div className="grid gap-4 sm:grid-cols-3">
        {(["attendance", "support", "account"] as const).map((view) => (
          <Link
            key={view}
            href={
              view === "account"
                ? "/my-account"
                : `/student?view=${view}`
            }
            className="card group hover:border-accent-300 focus-visible:ring-accent-500 flex flex-col space-y-2 p-4 transition hover:shadow-xs focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:outline-hidden sm:p-5"
          >
            <div className="flex items-center justify-between gap-2">
              <h2 className="text-base font-semibold text-slate-900">
                {t(view)}
              </h2>
              <span
                aria-hidden="true"
                className="group-hover:text-accent-600 text-slate-400 transition group-hover:translate-x-0.5"
              >
                →
              </span>
            </div>
            <p className="muted text-sm">{t(`${view}Help`)}</p>
          </Link>
        ))}
      </div>
      <ProgramCalendarNotice />
      <SchoolCalendarNotice />
    </div>
  );
}
