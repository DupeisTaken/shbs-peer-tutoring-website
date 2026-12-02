"use client";
import { ParticipantName } from "~/app/_components/participant-name";

import { Children } from "react";
import Link from "next/link";
import { useFormatter, useTranslations } from "next-intl";

import { api } from "~/trpc/react";
import { useSessionAccessDenied, useSessionPageScroll } from "~/app/_components/session-view-state";
import { BarList, type BarItem } from "~/app/_components/charts";

/**
 * Single pane of glass for the queues the current role may inspect. A hero count and triage chart
 * show how much is waiting and link to the workflow that owns each decision. The panels below hold
 * operational detail and recent attendance history. See the current behavior reference in docs/reference/technical-report.md.
 */
export default function ActivityPage() {
  const programFormat = useFormatter();
  const t = useTranslations();
  const me = api.account.me.useQuery();
  const elevated =
    me.data != null && ["HEAD", "ADMIN", "COORDINATOR"].includes(me.data.role);
  const activitySummary = api.admin.activitySummary.useQuery(undefined, {
    enabled: elevated,
  });
  const pendingSignupCount = api.admin.pendingSignupCount.useQuery(undefined, {
    enabled: me.data != null && !elevated,
  });
  const tutees = api.admin.tutees.useQuery();
  const apps = api.admin.tutorApplications.useQuery();
  const cards = api.admin.disciplinaryCards.useQuery();
  const sessions = api.admin.sessions.useQuery();
  const tutorRequests = api.admin.tutorRequests.useQuery();
  const tuteeRequests = api.admin.tuteeRemovalRequests.useQuery();
  const sessionFlags = api.admin.sessionFlags.useQuery();
  const crewApplications = api.admin.crewApplications.useQuery();
  const crewRequests = api.admin.crewRequests.useQuery();
  const featuresQuery = api.program.features.useQuery();
  const features = featuresQuery.data;

  const linkedSurveyTutees = new Set(
    activitySummary.data?.linkedTuteeIds ?? [],
  );
  const pendingTutees = (tutees.data ?? [])
    .filter(
      (x) =>
        x.status === "PENDING" &&
        !x.isInvalid &&
        (!elevated ||
          (activitySummary.data != null && !linkedSurveyTutees.has(x.id))),
    )
    .sort((a, b) => +new Date(a.createdAt) - +new Date(b.createdAt));
  const intakeRows = activitySummary.data?.intakeRows ?? [];
  const openApps = (apps.data ?? []).filter(
    (a) => !a.isInvalid && (a.status === "PENDING" || a.status === "INTERVIEW"),
  );
  const pendingCards = (cards.data ?? []).filter(
    (c) => c.reviewStatus === "PENDING",
  );
  const recentSessions = (sessions.data ?? []).slice(0, 10);
  const openRequests = tutorRequests.data ?? [];
  const openTuteeRequests = tuteeRequests.data?.pendingOptOuts ?? [];
  const openFlags = sessionFlags.data ?? [];
  const openCrewApps = crewApplications.data ?? [];
  const openCrewReqs = crewRequests.data ?? [];

  // Triage: every actionable queue, sized by backlog and tinted by urgency (red = a problem to
  // resolve, amber = a member-initiated request on a clock, accent = an inbound waiting to process).
  const triage: BarItem[] = [
    ...(elevated && activitySummary.data
      ? [
          {
            key: "unverified",
            label: t("admin.activity.counters.unverifiedSignups"),
            value: activitySummary.data.unverified,
            tone: "amber" as const,
            href: "/admin/requests",
          },
          {
            key: "matching",
            label: t("admin.activity.counters.unmatchedSignups"),
            value: activitySummary.data.matching,
            tone: "teal" as const,
            href: "/admin/requests",
          },
          {
            key: "studentReviews",
            label: t("admin.activity.counters.signupReviews"),
            value: activitySummary.data.studentReviews,
            tone: "amber" as const,
            href: "/admin/requests",
          },
          ...(features?.DISCIPLINE
            ? [
                {
                  key: "studentAppeals",
                  label: t("admin.activity.counters.studentAppeals"),
                  value: activitySummary.data.studentAppeals,
                  tone: "red" as const,
                  href: "/admin/student-support",
                },
              ]
            : []),
          {
            key: "accountAppeals",
            label: t("admin.activity.counters.accountAppeals"),
            value: activitySummary.data.accountAppeals,
            tone: "red" as const,
            href: "/admin/users",
          },
          {
            key: "translationDrafts",
            label: t("admin.activity.counters.translationDrafts"),
            value: activitySummary.data.translationDrafts,
            tone: "amber" as const,
            href: "/localization?view=review",
          },
          ...(activitySummary.data.approvalRequests != null
            ? [
                {
                  key: "approvals",
                  label: t("admin.activity.counters.approvals"),
                  value: activitySummary.data.approvalRequests,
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
            value: pendingSignupCount.data?.count ?? pendingTutees.length,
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
    ...(features?.CREW
      ? [
          {
            key: "flags",
            label: t("admin.activity.counters.sessionFlags"),
            value: openFlags.length,
            tone: "red" as const,
            href: "/admin/session-flags",
          },
          {
            key: "crewApps",
            label: t("admin.activity.counters.crewApplications"),
            value: openCrewApps.length,
            tone: "accent" as const,
            href: "/admin/crew",
          },
          {
            key: "crewReq",
            label: t("admin.activity.counters.crewRequests"),
            value: openCrewReqs.length,
            tone: "amber" as const,
            href: "/admin/crew",
          },
        ]
      : []),
  ];
  const totalOpen = triage.reduce((n, x) => n + x.value, 0);
  const activeQueues = triage.filter((x) => x.value > 0).length;
  const backlog = triage
    .filter((x) => x.value > 0)
    .sort((a, b) => b.value - a.value);
  // Optional queues are relevant only when their feature is enabled. Their disabled queries may
  // legitimately be absent or forbidden, so they must not prevent a trustworthy all-clear state.
  const requiredQueries = [
    tutees,
    apps,
    sessions,
    tutorRequests,
    tuteeRequests,
    ...(features?.DISCIPLINE ? [cards] : []),
    ...(features?.CREW ? [sessionFlags, crewApplications, crewRequests] : []),
  ];
  const loading =
    me.isLoading ||
    featuresQuery.isLoading ||
    (elevated && activitySummary.isLoading) ||
    (me.data != null && !elevated && pendingSignupCount.isLoading) ||
    requiredQueries.some((q) => q.isLoading);
  const dataIncomplete =
    me.error != null ||
    featuresQuery.error != null ||
    (elevated && activitySummary.error != null) ||
    (me.data != null && !elevated && pendingSignupCount.error != null) ||
    requiredQueries.some((q) => q.error != null);
  const dataReady = !loading && !dataIncomplete;
  const ownedQueries = [
    me,
    featuresQuery,
    ...requiredQueries,
    ...(elevated ? [activitySummary] : []),
    ...(me.data != null && !elevated ? [pendingSignupCount] : []),
  ];
  const denied = useSessionAccessDenied(...ownedQueries);
  useSessionPageScroll({ id: "activity", scope: JSON.stringify([elevated, !!features?.DISCIPLINE, !!features?.CREW]),
    ready: ownedQueries.every((query) => query.data !== undefined), enabled: !denied });

  if (denied) return <p role="alert">{t("uiPatterns.loadFailed")}</p>;
  return (
    <div className="space-y-6">
      <div>
        <h1 className="page-title">{t("admin.activity.title")}</h1>
        <p className="muted mt-1">{t("admin.activity.subtitle")}</p>
        {dataIncomplete && (
          <p
            className="mt-3 rounded-md border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900"
            role="alert"
          >
            {t("admin.activity.hero.incompleteData")}
          </p>
        )}
      </div>

      {/* An explicit minmax(0, 1fr) mobile column keeps enlarged chart labels
          from sizing an implicit track wider than the padded card. */}
      <section className="card bg-accent-50/40 grid grid-cols-1 gap-6 p-6 lg:grid-cols-5 lg:p-7">
        <div className="lg:col-span-2">
          <p className="text-accent-700 text-[11px] font-semibold tracking-[0.14em] uppercase">
            {t("admin.activity.hero.title")}
          </p>
          <p className="mt-2 text-6xl font-bold tracking-tight text-slate-900 tabular-nums">
            {dataReady ? totalOpen : "—"}
          </p>
          <p className="mt-1 text-sm font-medium text-slate-500">
            {t("admin.activity.hero.openItems")}
          </p>
          {totalOpen > 0 && (
            <p className="muted mt-1 text-xs">
              {t("admin.activity.hero.across", { count: activeQueues })}
            </p>
          )}
        </div>
        <div className="lg:border-accent-100 lg:col-span-3 lg:border-l lg:pl-6">
          {totalOpen > 0 ? (
            <>
              <p className="section-title mb-3">
                {t("admin.activity.hero.triage")}
              </p>
              <BarList items={backlog} />
            </>
          ) : (
            <div className="flex h-full items-center">
              <p className="text-sm font-medium text-slate-500">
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
            : (pendingSignupCount.data?.count ?? pendingTutees.length)
        }
        href="/admin/requests"
        empty={t("admin.activity.panels.tuteeSignups.empty")}
        manageLabel={t("admin.activity.manage")}
      >
        {intakeRows.map((request) => (
          <Row key={request.id}>
            <span
              className={
                request.stage === "UNVERIFIED" ? "badge-amber" : "badge-slate"
              }
            >
              {t(
                request.stage === "UNVERIFIED"
                  ? "workflow.unverified"
                  : "workflow.matching",
              )}
            </span>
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
            <span className="muted ml-auto text-xs">
              {programFormat.dateTime(new Date(request.submittedAt), {
                dateStyle: "medium",
                timeStyle: "short",
              })}
            </span>
          </Row>
        ))}
        {pendingTutees.map((tutee, i) => (
          <Row key={tutee.id}>
            <span className="badge-slate">#{i + 1}</span>
            <span className="font-medium text-slate-800">
              <ParticipantName
                name={tutee.englishName}
                username={tutee.owner?.username ?? tutee.user?.username}
              />
            </span>
            <span className="muted text-xs">
              {tutee.firstChoice?.name ?? "—"}
            </span>
            <span className="muted ml-auto text-xs">
              {programFormat.dateTime(new Date(tutee.createdAt), {
                dateStyle: "medium",
                timeStyle: "short",
              })}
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
          <Row key={a.id}>
            <span className="font-medium text-slate-800">
              <ParticipantName name={a.name} />
            </span>
            <span className="badge-amber">
              {t(`admin.applications.status.${a.status}`)}
            </span>
            <span className="muted text-xs">
              {t("admin.activity.panels.tutorApplications.votes", {
                count: a.votes.length,
              })}
            </span>
            <span className="muted ml-auto text-xs">
              {t("admin.activity.panels.tutorApplications.panelists", {
                count: a.interviewers.length,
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
          <Row key={r.id}>
            <span className="font-medium text-slate-800">
              <ParticipantName name={r.tutor.englishName} />
            </span>
            <span
              className={r.kind === "OPT_OUT" ? "badge-amber" : "badge-green"}
            >
              {t(`admin.tutorRequests.kind.${r.kind}`)}
            </span>
            <span className="muted ml-auto text-xs">
              {r.approvable
                ? t("admin.tutorRequests.cooldownDone")
                : r.eligibleAt
                  ? t("admin.tutorRequests.cooldownUntil", {
                      date: programFormat.dateTime(new Date(r.eligibleAt), {
                        dateStyle: "medium",
                      }),
                    })
                  : ""}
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
          <Row key={r.id}>
            <span className="font-medium text-slate-800">
              <ParticipantName name={r.tutee.englishName} />
            </span>
            <span className="badge-amber">
              {t("admin.tuteeRequests.kind.VOLUNTARY")}
            </span>
            <span className="muted text-xs">{r.tutorName ?? "—"}</span>
            <span className="muted ml-auto text-xs">
              {r.eligibleAt
                ? t("admin.tuteeRequests.autoApprovesOn", {
                    date: programFormat.dateTime(new Date(r.eligibleAt), {
                      dateStyle: "medium",
                    }),
                  })
                : ""}
            </span>
          </Row>
        ))}
      </Panel>

      {/* Crew validation + lifecycle panels (hidden when the crew module is off) */}
      {features?.CREW && (
        <>
          {/* Attendance discrepancy flags (crew validation) */}
          <Panel
            title={t("admin.activity.panels.sessionFlags.title")}
            count={openFlags.length}
            href="/admin/session-flags"
            empty={t("admin.activity.panels.sessionFlags.empty")}
            manageLabel={t("admin.activity.manage")}
          >
            {openFlags.map((f) => (
              <Row key={f.id}>
                <span className="font-medium text-slate-800">{f.tutor}</span>
                <span className="badge-red">
                  {t("admin.sessionFlags.discrepancy", {
                    observed: f.observed,
                    expected: f.expected,
                  })}
                </span>
                <span className="muted text-xs">{f.subject}</span>
                <span className="muted ml-auto text-xs">
                  {programFormat.dateTime(new Date(f.date), {
                    dateStyle: "medium",
                    timeZone: "UTC",
                  })}
                </span>
              </Row>
            ))}
          </Panel>

          {/* Crew applications */}
          <Panel
            title={t("admin.activity.panels.crewApplications.title")}
            count={openCrewApps.length}
            href="/admin/crew"
            empty={t("admin.activity.panels.crewApplications.empty")}
            manageLabel={t("admin.activity.manage")}
          >
            {openCrewApps.map((a) => (
              <Row key={a.id}>
                <span className="font-medium text-slate-800">
                  <ParticipantName name={a.name} />
                </span>
                {a.gradeLevel != null && (
                  <span className="badge-slate">G{a.gradeLevel}</span>
                )}
                <span className="muted ml-auto text-xs">
                  {programFormat.dateTime(new Date(a.createdAt), {
                    dateStyle: "medium",
                  })}
                </span>
              </Row>
            ))}
          </Panel>

          {/* Crew opt-out / reentry requests */}
          <Panel
            title={t("admin.activity.panels.crewRequests.title")}
            count={openCrewReqs.length}
            href="/admin/crew"
            empty={t("admin.activity.panels.crewRequests.empty")}
            manageLabel={t("admin.activity.manage")}
          >
            {openCrewReqs.map((r) => (
              <Row key={r.id}>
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
                <span className="muted ml-auto text-xs">
                  {r.approvable
                    ? t("admin.crew.cooldownDone")
                    : r.eligibleAt
                      ? t("admin.crew.cooldownUntil", {
                          date: programFormat.dateTime(new Date(r.eligibleAt), {
                            dateStyle: "medium",
                          }),
                        })
                      : ""}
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
            <Row key={c.id}>
              <span>{c.color === "RED" ? "🟥" : "🟨"}</span>
              <span className="font-medium text-slate-800">
                <ParticipantName name={c.tutee.englishName} />
              </span>
              <span className="muted truncate text-xs">{c.reason ?? "—"}</span>
              <span className="muted ml-auto text-xs">
                {c.source === "AUTO"
                  ? t("admin.activity.panels.cards.auto")
                  : (c.issuedByTutor?.englishName ??
                    t("admin.activity.panels.cards.tutor"))}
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
          <Row key={s.id}>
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
            <span className="muted ml-auto text-xs">
              {t("admin.activity.panels.surveys.hours", {
                hours: s.shCount.toFixed(1),
              })}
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
    <section className="card overflow-hidden">
      <div className="flex items-center justify-between px-5 py-3.5">
        <div className="flex items-center gap-2.5">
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
      <div className="divide-y divide-slate-100 px-5 pb-3">
        {hasItems ? children : <p className="muted py-2">{empty}</p>}
      </div>
    </section>
  );
}

function Row({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex flex-wrap items-center gap-3 py-2 text-sm">
      {children}
    </div>
  );
}
