"use client";
import { ParticipantName } from "~/app/_components/participant-name";
import { DisciplineCardIndicator } from "~/app/_components/discipline-slots";

import { Children } from "react";
import Link from "next/link";
import { useFormatter, useTranslations } from "next-intl";

import { api } from "~/trpc/react";
import { requestStaffDestination } from "~/lib/request-notification-destination";
import { trpcQueryKey } from "~/lib/trpc-query-key";
import { formatSchoolHours } from "~/lib/school-hours-format";
import { useSessionAccessDenied, useSessionPageScroll } from "~/app/_components/session-view-state";
import { Button } from "~/app/_components/ui/button";
import { StatePanel } from "~/app/_components/ui/patterns";
import { QueryFeedback } from "~/app/_components/ui/query-feedback";
import {
  BarList,
  type BarItem,
  type BarTone,
} from "~/app/_components/charts";

/**
 * Single pane of glass for the queues the current role may inspect. A hero count and triage chart
 * show how much is waiting and link to the workflow that owns each decision. The panels below hold
 * operational detail and recent attendance history. See the current behavior reference in docs/reference/technical-report.md.
 */
export default function ActivityPage() {
  const programFormat = useFormatter();
  const t = useTranslations();
  const feed = api.admin.activityFeed.useQuery(undefined, {
    // Always refresh when navigating back to Activity after decisions on sibling
    // management pages without requiring cross-page cache invalidations.
    refetchOnMount: "always",
  });
  const data = feed.data;
  const elevated = Boolean(data?.elevated && data.summary != null);
  const features = data?.features;

  const pendingTutees = data?.pendingTutees ?? [];
  const intakeRows = data?.summary?.intakeRows ?? [];
  const openApps = data?.openApps ?? [];
  const pendingCards = data?.pendingCards ?? [];
  const recentSessions = data?.recentSessions ?? [];
  const openRequests = data?.openRequests ?? [];
  const openTuteeRequests = data?.openTuteeRequests ?? [];
  const openFlags = data?.openFlags ?? [];
  const openCrewApps = data?.openCrewApps ?? [];
  const openCrewReqs = data?.openCrewReqs ?? [];

  // Triage: every actionable queue, sized by backlog and tinted by urgency (red = a problem to
  // resolve, amber = a member-initiated request on a clock, accent = an inbound waiting to process).
  // Unverified signups are excluded so Activity matches nav badges and /admin/requests' Open view.
  const triage: BarItem[] = [
    ...(elevated && data?.summary
      ? [
          {
            key: "matching",
            label: t("admin.activity.counters.unmatchedSignups"),
            value: data.summary.matching,
            tone: "teal" as const,
            href: "/admin/requests",
          },
          {
            key: "studentReviews",
            label: t("admin.activity.counters.signupReviews"),
            value: data.summary.studentReviews,
            tone: "amber" as const,
            href: "/admin/requests?view=reviews",
          },
          ...(features?.DISCIPLINE
            ? [
                {
                  key: "studentAppeals",
                  label: t("admin.activity.counters.studentAppeals"),
                  value: data.summary.studentAppeals,
                  tone: "red" as const,
                  href: "/admin/student-support",
                },
              ]
            : []),
          {
            key: "accountAppeals",
            label: t("admin.activity.counters.accountAppeals"),
            value: data.summary.accountAppeals,
            tone: "red" as const,
            href: "/admin/users",
          },
          {
            key: "translationDrafts",
            label: t("admin.activity.counters.translationDrafts"),
            value: data.summary.translationDrafts,
            tone: "amber" as const,
            href: "/localization?view=review",
          },
          ...(data.summary.approvalRequests != null
            ? [
                {
                  key: "approvals",
                  label: t("admin.activity.counters.approvals"),
                  value: data.summary.approvalRequests,
                  tone: "amber" as const,
                  href: "/admin/approvals",
                },
              ]
            : []),
        ]
      : [
          {
            key: "signups",
            label: t("admin.activity.counters.pendingSignups"),
            value: data?.pendingSignupCount ?? pendingTutees.length,
            tone: "teal" as const,
            href: "/admin/requests",
          },
        ]),
    {
      key: "apps",
      label: t("admin.activity.counters.openApplications"),
      value: openApps.length,
      tone: "teal",
      href: "/admin/applications",
    },
    ...(features?.DISCIPLINE
      ? [
          {
            key: "cards",
            label: t("admin.activity.counters.cardsToReview"),
            value: pendingCards.length,
            tone: "red" as const,
            href: "/admin/discipline",
          },
        ]
      : []),
    {
      key: "tutorReq",
      label: t("admin.activity.counters.tutorRequests"),
      value: openRequests.length,
      tone: "amber",
      href: "/admin/tutor-requests",
    },
    {
      key: "tuteeReq",
      label: t("admin.activity.counters.tuteeRequests"),
      value: openTuteeRequests.length,
      tone: "amber",
      href: "/admin/tutee-requests",
    },
    {
      key: "flags",
      label: t("admin.activity.counters.sessionFlags"),
      value: openFlags.length,
      tone: "red" as const,
      href: "/admin/session-flags",
    },
    ...(features?.CREW
      ? [
          {
            key: "crewApps",
            label: t("admin.activity.counters.crewApplications"),
            value: openCrewApps.length,
            tone: "teal" as const,
            href: "/admin/crew-review",
          },
          {
            key: "crewReq",
            label: t("admin.activity.counters.crewRequests"),
            value: openCrewReqs.length,
            tone: "amber" as const,
            href: "/admin/crew-review",
          },
        ]
      : []),
  ];
  const totalOpen = triage.reduce((n, x) => n + x.value, 0);
  const activeQueues = triage.filter((x) => x.value > 0).length;
  const backlog = triage
    .filter((x) => x.value > 0)
    .sort((a, b) => b.value - a.value);
  const urgencySegments: {
    key: string;
    tone: BarTone;
    fill: string;
    label: string;
    value: number;
  }[] = [
    {
      key: "issues",
      tone: "red" as const,
      fill: "bg-red-500",
      label: t("admin.activity.hero.urgency.issues"),
      value: backlog
        .filter((x) => x.tone === "red")
        .reduce((n, x) => n + x.value, 0),
    },
    {
      key: "requests",
      tone: "amber" as const,
      fill: "bg-amber-400",
      label: t("admin.activity.hero.urgency.requests"),
      value: backlog
        .filter((x) => x.tone === "amber")
        .reduce((n, x) => n + x.value, 0),
    },
    {
      key: "inbound",
      tone: "teal" as const,
      fill: "bg-teal-600",
      label: t("admin.activity.hero.urgency.inbound"),
      value: backlog
        .filter((x) => x.tone === "teal" || x.tone === "accent")
        .reduce((n, x) => n + x.value, 0),
    },
  ].filter((segment) => segment.value > 0);
  const loading = feed.isLoading;
  const dataIncomplete = feed.error != null;
  const dataReady = !loading && !dataIncomplete && data !== undefined;
  const denied = useSessionAccessDenied({
    ...feed,
    denialKey: "activity-feed",
    queryKey: trpcQueryKey(api.admin.activityFeed, ["admin", "activityFeed"]),
  });
  useSessionPageScroll({
    id: "activity",
    scope: JSON.stringify([elevated, !!features?.DISCIPLINE, !!features?.CREW]),
    ready: data !== undefined,
    enabled: !denied,
  });

  const section = t("admin.activity.title");
  const retryFailedQueries = () => {
    void feed.refetch();
  };
  if (denied)
    return (
      <StatePanel
        kind="denied"
        as="h1"
        title={t("managementRecovery.denied", { section })}
        action={
          <Button
            size="compact"
            disabled={feed.isFetching}
            onClick={retryFailedQueries}
          >
            {t("managementRecovery.retry", { section })}
          </Button>
        }
      />
    );
  const hasAnyData = data !== undefined;
  return (
    <div className="space-y-6">
      <div>
        <h1 className="page-title">{section}</h1>
        <p className="muted mt-1">{t("admin.activity.subtitle")}</p>
      </div>

      <QueryFeedback
        hasData={hasAnyData}
        loading={loading}
        error={dataIncomplete}
        retrying={feed.isFetching}
        loadingTitle={t("managementRecovery.loading", { section })}
        errorTitle={
          hasAnyData
            ? t("admin.activity.hero.incompleteData")
            : t("managementRecovery.loadFailed", { section })
        }
        errorDetail={
          !hasAnyData ? (
            <p>{t("admin.activity.hero.incompleteData")}</p>
          ) : undefined
        }
        retryLabel={t("managementRecovery.retry", { section })}
        onRetry={retryFailedQueries}
      />

      {/* An explicit minmax(0, 1fr) mobile column keeps enlarged chart labels
          from sizing an implicit track wider than the padded card. */}
      <section className="border-accent-100 bg-accent-50/45 grid grid-cols-1 gap-5 rounded-xl border p-4 shadow-sm sm:p-6 lg:grid-cols-5 lg:items-stretch lg:gap-6">
        <div className="flex min-w-0 flex-col justify-center gap-5 lg:col-span-2 lg:py-1">
          <div className="min-w-0">
            <p className="eyebrow text-accent-700">
              {t("admin.activity.hero.title")}
            </p>
            <div className="mt-2 flex flex-wrap items-baseline gap-x-2.5 gap-y-0.5">
              <p className="text-5xl font-bold tracking-tight text-slate-900 tabular-nums sm:text-6xl">
                {dataReady ? totalOpen : "—"}
              </p>
              <span className="text-sm font-medium text-slate-700">
                {t("admin.activity.hero.openItems")}
              </span>
            </div>
            {totalOpen > 0 && (
              <p className="mt-1 text-xs font-medium text-slate-600">
                {t("admin.activity.hero.across", { count: activeQueues })}
              </p>
            )}
          </div>
          {dataReady && urgencySegments.length > 0 && (
            <div className="space-y-3">
              <div
                className="flex h-2.5 overflow-hidden rounded-full bg-slate-200/80"
                aria-hidden
              >
                {urgencySegments.map((segment) => (
                  <div
                    key={segment.key}
                    className={`${segment.fill} motion-safe:transition-[width] motion-safe:duration-700`}
                    style={{ width: `${(segment.value / totalOpen) * 100}%` }}
                  />
                ))}
              </div>
              <dl className="divide-accent-200/60 divide-y text-sm">
                {urgencySegments.map((segment) => (
                  <div
                    key={segment.key}
                    className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 py-2 first:pt-0.5 last:pb-0"
                  >
                    <dt className="flex min-w-0 items-center gap-2 text-slate-700">
                      <span
                        className={`inline-block h-2.5 w-2.5 shrink-0 rounded-full ${segment.fill}`}
                        aria-hidden
                      />
                      <span className="min-w-0 break-words">{segment.label}</span>
                    </dt>
                    <dd className="font-semibold text-slate-900 tabular-nums">
                      {segment.value}
                    </dd>
                  </div>
                ))}
              </dl>
            </div>
          )}
        </div>
        <div className="min-w-0 rounded-lg border border-slate-200 bg-white p-4 shadow-sm sm:p-5 lg:col-span-3">
          {totalOpen > 0 ? (
            <>
              <h2 className="section-title mb-3">
                {t("admin.activity.hero.triage")}
              </h2>
              <BarList items={backlog} columns={backlog.length > 5 ? 2 : 1} />
            </>
          ) : (
            <div className="flex h-full min-h-20 items-center">
              <p className="text-sm font-medium text-slate-600">
                {loading
                  ? "…"
                  : dataIncomplete
                    ? t("admin.activity.hero.incompleteData")
                    : t("admin.activity.hero.allClear")}
              </p>
            </div>
          )}
        </div>
      </section>

      {/* Tutee signups */}
      <Panel
        title={t("admin.activity.panels.tuteeSignups.title")}
        count={
          elevated
            ? pendingTutees.length + intakeRows.length
            : (data?.pendingSignupCount ?? pendingTutees.length)
        }
        href="/admin/requests"
        empty={t("admin.activity.panels.tuteeSignups.empty")}
        manageLabel={t("admin.activity.manage")}
      >
        {intakeRows.map((request) => (
          <Row
            key={request.id}
            href={requestStaffDestination({ kind: "survey", id: request.id })}
            trailing={programFormat.dateTime(new Date(request.submittedAt), {
              dateStyle: "medium",
              timeStyle: "short",
            })}
          >
            <span className="badge-slate">{t("workflow.matching")}</span>
            <span className="font-medium text-slate-800">
              <ParticipantName
                name={request.name}
                username={
                  "username" in request && typeof request.username === "string"
                    ? request.username
                    : undefined
                }
              />
            </span>
            <span className="muted text-xs">
              {request.subjects.join(", ") || "—"}
            </span>
          </Row>
        ))}
        {pendingTutees.map((tutee, i) => (
          <Row
            key={tutee.id}
            href={requestStaffDestination({ kind: "signup", id: tutee.id })}
            trailing={programFormat.dateTime(new Date(tutee.createdAt), {
              dateStyle: "medium",
              timeStyle: "short",
            })}
          >
            <span className="badge-slate">#{i + 1}</span>
            <span className="font-medium text-slate-800">
              <ParticipantName
                name={tutee.englishName}
                username={tutee.ownerUsername}
              />
            </span>
            <span className="muted text-xs">
              {tutee.firstChoice?.name ?? "—"}
            </span>
          </Row>
        ))}
      </Panel>

      {/* Tutor applications */}
      <Panel
        title={t("admin.activity.panels.tutorApplications.title")}
        count={openApps.length}
        href="/admin/applications"
        empty={t("admin.activity.panels.tutorApplications.empty")}
        manageLabel={t("admin.activity.manage")}
      >
        {openApps.map((a) => (
          <Row
            key={a.id}
            href={requestStaffDestination({ kind: "application", id: a.id })}
            trailing={t("admin.activity.panels.tutorApplications.panelists", {
              count: a.interviewerCount,
            })}
          >
            <span className="font-medium text-slate-800">
              <ParticipantName name={a.name} />
            </span>
            <span className="badge-amber">
              {t(`admin.applications.status.${a.status}`)}
            </span>
            <span className="muted text-xs">
              {t("admin.activity.panels.tutorApplications.votes", {
                count: a.voteCount,
              })}
            </span>
          </Row>
        ))}
      </Panel>

      {/* Tutor lifecycle requests (opt-out / reentry) */}
      <Panel
        title={t("admin.activity.panels.tutorRequests.title")}
        count={openRequests.length}
        href="/admin/tutor-requests"
        empty={t("admin.activity.panels.tutorRequests.empty")}
        manageLabel={t("admin.activity.manage")}
      >
        {openRequests.map((r) => (
          <Row
            key={r.id}
            href={`/admin/tutor-requests#request-${encodeURIComponent(r.id)}`}
            trailing={
              r.approvable
                ? t("admin.tutorRequests.cooldownDone")
                : r.eligibleAt
                  ? t("admin.tutorRequests.cooldownUntil", {
                      date: programFormat.dateTime(new Date(r.eligibleAt), {
                        dateStyle: "medium",
                      }),
                    })
                  : ""
            }
          >
            <span className="font-medium text-slate-800">
              <ParticipantName name={r.tutor.englishName} />
            </span>
            <span
              className={r.kind === "OPT_OUT" ? "badge-amber" : "badge-green"}
            >
              {t(`admin.tutorRequests.kind.${r.kind}`)}
            </span>
          </Row>
        ))}
      </Panel>

      {/* Tutee removal requests (tutor-raised) */}
      <Panel
        title={t("admin.activity.panels.tuteeRequests.title")}
        count={openTuteeRequests.length}
        href="/admin/tutee-requests"
        empty={t("admin.activity.panels.tuteeRequests.empty")}
        manageLabel={t("admin.activity.manage")}
      >
        {openTuteeRequests.map((r) => (
          <Row
            key={r.id}
            href="/admin/tutee-requests"
            trailing={
              r.eligibleAt
                ? t("admin.tuteeRequests.autoApprovesOn", {
                    date: programFormat.dateTime(new Date(r.eligibleAt), {
                      dateStyle: "medium",
                    }),
                  })
                : ""
            }
          >
            <span className="font-medium text-slate-800">
              <ParticipantName name={r.tutee.englishName} />
            </span>
            <span className="badge-amber">
              {t("admin.tuteeRequests.kind.VOLUNTARY")}
            </span>
            <span className="muted text-xs">{r.tutorName ?? "—"}</span>
          </Row>
        ))}
      </Panel>

      {/* Attendance review flags (submission warnings and crew patrol discrepancies) */}
      <Panel
        title={t("admin.activity.panels.sessionFlags.title")}
        count={openFlags.length}
        href="/admin/session-flags"
        empty={t("admin.activity.panels.sessionFlags.empty")}
        manageLabel={t("admin.activity.manage")}
      >
        {openFlags.map((f) => (
          <Row
            key={f.id}
            href="/admin/session-flags"
            trailing={programFormat.dateTime(new Date(f.date), {
              dateStyle: "medium",
              timeZone: "UTC",
            })}
          >
            <span className="font-medium text-slate-800">{f.tutor}</span>
            <span className="badge-red">
              {f.expected < 0 || f.observed < 0
                ? f.decisionNote?.trim()
                  ? f.decisionNote.trim()
                  : t("admin.sessionFlags.submissionWarningFallback")
                : t("admin.sessionFlags.discrepancy", {
                    observed: f.observed,
                    expected: f.expected,
                  })}
            </span>
            <span className="muted text-xs">{f.subject}</span>
          </Row>
        ))}
      </Panel>

      {/* Crew lifecycle panels (hidden when the crew module is off) */}
      {features?.CREW && (
        <>

          {/* Crew applications */}
          <Panel
            title={t("admin.activity.panels.crewApplications.title")}
            count={openCrewApps.length}
            href="/admin/crew-review"
            empty={t("admin.activity.panels.crewApplications.empty")}
            manageLabel={t("admin.activity.manage")}
          >
            {openCrewApps.map((a) => (
              <Row
                key={a.id}
                href={`/admin/crew-review#application-${encodeURIComponent(a.id)}`}
                trailing={programFormat.dateTime(new Date(a.createdAt), {
                  dateStyle: "medium",
                })}
              >
                <span className="font-medium text-slate-800">
                  <ParticipantName name={a.name} />
                </span>
                {a.gradeLevel != null && (
                  <span className="badge-slate">
                    {t("admin.requests.grade", { grade: a.gradeLevel })}
                  </span>
                )}
              </Row>
            ))}
          </Panel>

          {/* Crew opt-out / reentry requests */}
          <Panel
            title={t("admin.activity.panels.crewRequests.title")}
            count={openCrewReqs.length}
            href="/admin/crew-review"
            empty={t("admin.activity.panels.crewRequests.empty")}
            manageLabel={t("admin.activity.manage")}
          >
            {openCrewReqs.map((r) => (
              <Row
                key={r.id}
                href={`/admin/crew-review#request-${encodeURIComponent(r.id)}`}
                trailing={
                  r.approvable
                    ? t("admin.crew.cooldownDone")
                    : r.eligibleAt
                      ? t("admin.crew.cooldownUntil", {
                          date: programFormat.dateTime(new Date(r.eligibleAt), {
                            dateStyle: "medium",
                          }),
                        })
                      : ""
                }
              >
                <span className="font-medium text-slate-800">
                  <ParticipantName
                    name={
                      r.canonicalName === undefined ? r.member : r.canonicalName
                    }
                    username={r.username}
                  />
                </span>
                <span
                  className={
                    r.kind === "OPT_OUT" ? "badge-amber" : "badge-green"
                  }
                >
                  {t(`admin.crew.reqKind.${r.kind}`)}
                </span>
              </Row>
            ))}
          </Panel>
        </>
      )}

      {/* Card issues (hidden when the discipline module is off) */}
      {features?.DISCIPLINE && (
        <Panel
          title={t("admin.activity.panels.cards.title")}
          count={pendingCards.length}
          href="/admin/discipline"
          empty={t("admin.activity.panels.cards.empty")}
          manageLabel={t("admin.activity.manage")}
        >
          {pendingCards.map((c) => (
            <Row
              key={c.id}
              href="/admin/discipline"
              trailing={
                c.source === "AUTO"
                  ? t("admin.activity.panels.cards.auto")
                  : (c.issuedByTutor?.englishName ??
                    t("admin.activity.panels.cards.tutor"))
              }
            >
              <DisciplineCardIndicator color={c.color} />
              <span className="font-medium text-slate-800">
                <ParticipantName name={c.tutee.englishName} />
              </span>
              <span className="muted text-xs [overflow-wrap:anywhere]">
                {c.reason ?? "—"}
              </span>
            </Row>
          ))}
        </Panel>
      )}

      {/* Attendance surveys (informational — not part of the open-items count) */}
      <Panel
        title={t("admin.activity.panels.surveys.title")}
        count={recentSessions.length}
        href="/admin/attendance"
        empty={t("admin.activity.panels.surveys.empty")}
        manageLabel={t("admin.activity.manage")}
      >
        {recentSessions.map((s) => (
          <Row
            key={s.id}
            trailing={t("admin.activity.panels.surveys.hours", {
              hours: formatSchoolHours(s.shCount),
            })}
          >
            <span className="muted text-xs">
              {programFormat.dateTime(new Date(s.date), {
                dateStyle: "medium",
                timeZone: "UTC",
              })}
            </span>
            <span className="font-medium text-slate-800">
              {s.tutor.englishName}
            </span>
            <span className="muted text-xs">{s.pairing.subject}</span>
            <span className="text-xs text-slate-500">
              {t(`tutor.attendance.tutorStatusOpt.${s.tutorStatus}`)}
            </span>
          </Row>
        ))}
      </Panel>
    </div>
  );
}

function Panel({
  title,
  count,
  href,
  empty,
  manageLabel,
  children,
}: {
  title: string;
  count?: number;
  href: string;
  empty: string;
  manageLabel: string;
  children: React.ReactNode;
}) {
  const hasItems = Children.toArray(children).length > 0;
  return (
    <section className="card p-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2.5">
          <h2 className="section-title">{title}</h2>
          {count != null && (
            <span className="rounded-full bg-slate-100 px-2 py-0.5 text-xs font-semibold text-slate-600 tabular-nums">
              {count}
            </span>
          )}
        </div>
        <Link
          href={href}
          className="link inline-flex min-h-11 items-center text-sm lg:min-h-8"
        >
          {manageLabel}
        </Link>
      </div>
      {hasItems ? (
        <div className="mt-4 divide-y divide-slate-100 border-t border-slate-100">
          {children}
        </div>
      ) : (
        <p className="muted mt-2">{empty}</p>
      )}
    </section>
  );
}

function Row({
  children,
  trailing,
  href,
}: {
  children: React.ReactNode;
  trailing?: React.ReactNode;
  href?: string;
}) {
  const content = (
    <>
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1.5 [overflow-wrap:anywhere] [&>*]:min-w-0">
        {children}
      </div>
      {trailing != null && trailing !== "" && (
        <span className="muted min-w-0 text-xs [overflow-wrap:anywhere] sm:ms-auto sm:shrink-0">
          {trailing}
        </span>
      )}
    </>
  );
  if (href) {
    return (
      <Link
        href={href}
        className="focus-visible:ring-accent-500 -mx-2 flex min-h-11 flex-col gap-1.5 rounded-lg px-2 py-3 text-sm transition-colors last:pb-3 hover:bg-slate-50 focus-visible:ring-2 focus-visible:ring-inset focus-visible:outline-hidden sm:flex-row sm:flex-wrap sm:items-center sm:justify-between sm:gap-3 lg:min-h-0"
      >
        {content}
      </Link>
    );
  }
  return (
    <div className="flex flex-col gap-1.5 py-3 text-sm last:pb-0 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between sm:gap-3">
      {content}
    </div>
  );
}
