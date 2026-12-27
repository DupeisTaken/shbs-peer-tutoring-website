import { pageMetadata } from "~/server/branding-metadata";
import Link from "next/link";
import { SessionPagePosition } from "~/app/_components/session-view-state";
import { getFormatter, getTranslations } from "next-intl/server";

import { db } from "~/server/db";
import { requirePageActor } from "~/server/auth/page-guards";
import { formatMonthlyHours } from "~/lib/monthly-hours-format";
import { getFeatures } from "~/server/program/features";
import { api } from "~/trpc/server";
import { BarList, SegmentBar, type BarItem } from "~/app/_components/charts";
import {
  SummaryTable,
  TableActions,
  TableDetails,
} from "~/app/_components/ui/summary-table";
import { renderDashboardNeedsAttention } from "./dashboard-triage";
import { renderEmailQuotaCard } from "./email-quota-card";

const STATUS_TONE: Record<string, string> = {
  PRESENT: "badge-green",
  EXTRA: "badge-slate",
  RESCHEDULED: "badge-amber",
  TUTOR_ABSENT: "badge-red",
};

export async function generateMetadata() {
  return pageMetadata("admin.nav.links.dashboard");
}

export default async function AdminHome() {
  await requirePageActor({ requireManagementRead: true });
  // Launch all independent SSR reads in one parallel wave (preserving tRPC
  // viewer/management projection and eligibility guards) and chain `crewSummary`
  // directly off `getFeatures(db)` so it does not wait for i18n formatting.
  const featuresPromise = getFeatures(db);
  const [
    programFormat,
    t,
    features,
    dashboard,
    summary,
    crew,
    needsAttention,
    emailQuota,
  ] = await Promise.all([
    getFormatter(),
    getTranslations(),
    featuresPromise,
    api.admin.dashboardSummary(),
    api.admin.periodSummary(),
    featuresPromise.then((f) => (f.CREW ? api.admin.crewSummary() : null)),
    renderDashboardNeedsAttention(),
    renderEmailQuotaCard("h2", { hideWhenBalanceExhausted: true }),
  ]);

  const sh = features.SERVICE_HOURS;
  const activeTutors = summary.rows.filter((r) => r.active).length;
  const pendingTutees = dashboard.pendingTutees;
  const activeTutees = dashboard.activeTutees;
  const inactiveTutees = dashboard.inactiveTutees;
  const recent = dashboard.recentSessions;

  // Hero adapts to whether service hours are tracked: hours (the program's headline output) when
  // on, else active pairings (the core unit). The bar list shows who contributed, accordingly.
  const heroFigure = sh
    ? formatMonthlyHours(summary.totals.total)
    : String(dashboard.pairingsCount);
  const heroUnit = sh
    ? t("admin.dashboard.hours.unit")
    : t("admin.dashboard.stats.pairings");
  const bars: BarItem[] = [...summary.rows]
    .filter((r) => (sh ? r.total !== 0 : r.sessions > 0))
    .sort((a, b) => (sh ? b.total - a.total : b.sessions - a.sessions))
    .slice(0, 7)
    .map((r) => ({
      key: r.tutorId,
      label: r.englishName,
      value: sh ? Math.max(r.total, 0) : r.sessions,
      display: sh
        ? t("common.hoursCompact", { hours: formatMonthlyHours(r.total) })
        : String(r.sessions),
    }));

  const { present, excused, unexcused } = summary.totals;
  const attTotal = present + excused + unexcused;
  const presentRate = attTotal > 0 ? Math.round((present / attTotal) * 100) : 0;

  return (
    <div className="space-y-5 sm:space-y-6">
      {/* All authorized server reads above have completed before this owner mounts. */}
      <SessionPagePosition id="admin-home" ready scope={JSON.stringify([summary.scope.schoolYear, summary.scope.quarters])} />
      <h1 className="page-title text-center sm:text-left">
        {t("admin.dashboard.title")}
      </h1>

      {/* Staff triage summary (omitted for read-only observers, who keep the hero first). */}
      {needsAttention}

      {/* Hero — the program's headline output, alongside who logged it. */}
      <section className="border-accent-100 bg-accent-50/45 grid gap-6 rounded-xl border p-4 shadow-sm sm:p-6 lg:grid-cols-5 lg:p-7">
        <div className="min-w-0 text-center lg:col-span-2 lg:text-left">
          <p className="eyebrow text-accent-700">
            {summary.scope.label}
          </p>
          <p className="mt-2 text-5xl font-bold tracking-tight [overflow-wrap:anywhere] text-slate-900 tabular-nums sm:text-6xl">
            {heroFigure}
          </p>
          <p className="mt-1 text-sm font-medium text-slate-600">{heroUnit}</p>
          {sh && (
            <dl className="mt-5 flex flex-wrap justify-center gap-x-6 gap-y-2 lg:justify-start">
              <Metric
                label={t("admin.dashboard.hours.earned")}
                value={formatMonthlyHours(summary.totals.earned)}
              />
              {summary.totals.extras > 0 && (
                <Metric
                  label={t("admin.dashboard.hours.extras")}
                  value={`+${formatMonthlyHours(summary.totals.extras)}`}
                  tone="emerald"
                />
              )}
              {summary.totals.punishments > 0 && (
                <Metric
                  label={t("admin.dashboard.hours.penalties")}
                  value={`−${formatMonthlyHours(summary.totals.punishments)}`}
                  tone="red"
                />
              )}
            </dl>
          )}
        </div>
        <div className="lg:border-accent-100 min-w-0 rounded-lg border border-slate-200 bg-white p-4 shadow-sm lg:col-span-3 lg:p-5">
          <h2 className="section-title mb-3 text-center sm:text-left">
            {sh
              ? t("admin.dashboard.hours.byTutor")
              : t("admin.dashboard.sessionsByTutor")}
          </h2>
          <BarList
            items={bars}
            emptyLabel={t("admin.dashboard.hours.noData")}
          />
        </div>
      </section>

      {!needsAttention && pendingTutees > 0 && (
        <Link
          href="/admin/requests"
          className="flex flex-wrap items-center justify-center gap-2 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-center text-sm text-amber-800 transition hover:bg-amber-100 sm:justify-start sm:text-left"
        >
          <span className="font-semibold">
            {t("admin.dashboard.pendingBanner", { count: pendingTutees })}
          </span>
          <span className="w-full font-semibold sm:ms-auto sm:w-auto">
            {t("admin.dashboard.reviewNow")}
          </span>
        </Link>
      )}

      {/* KPI tiles + the two proportion visualizations. */}
      <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
        <div className="grid min-w-0 grid-cols-2 gap-3 sm:grid-cols-4 sm:gap-4 md:col-span-2 xl:col-span-1 xl:grid-cols-2">
          <Kpi
            label={t("admin.dashboard.stats.pairings")}
            value={dashboard.pairingsCount}
            href="/admin/pairings"
          />
          <Kpi
            label={t("admin.dashboard.stats.activeTutors")}
            value={activeTutors}
            href="/admin/tutors"
          />
          <Kpi
            label={t("admin.dashboard.stats.sessions")}
            value={summary.totals.sessions}
            href="/admin/attendance"
          />
          <Kpi
            label={t("admin.dashboard.stats.pendingSignups")}
            value={pendingTutees}
            href="/admin/requests"
            highlight={pendingTutees > 0}
          />
        </div>

        <section className="card min-w-0 p-4 text-center sm:p-5 sm:text-start">
          <h2 className="section-title">
            {t("admin.dashboard.attendance.title")}
          </h2>
          <p className="mt-1 mb-4 text-3xl font-bold text-slate-900 tabular-nums">
            {presentRate}%{" "}
            <span className="text-sm font-medium text-slate-600">
              {t("admin.dashboard.attendance.present")}
            </span>
          </p>
          <SegmentBar
            segments={[
              {
                key: "p",
                value: present,
                tone: "emerald",
                label: t("admin.dashboard.attendance.present"),
              },
              {
                key: "e",
                value: excused,
                tone: "amber",
                label: t("admin.dashboard.attendance.excused"),
              },
              {
                key: "u",
                value: unexcused,
                tone: "red",
                label: t("admin.dashboard.attendance.unexcused"),
              },
            ]}
          />
        </section>

        <section className="card min-w-0 p-4 text-center sm:p-5 sm:text-start">
          <h2 className="section-title">{t("admin.dashboard.pipeline.title")}</h2>
          <p className="mt-1 mb-4 text-3xl font-bold text-slate-900 tabular-nums">
            {activeTutees}{" "}
            <span className="text-sm font-medium text-slate-600">
              {t("admin.dashboard.pipeline.active")}
            </span>
          </p>
          <SegmentBar
            segments={[
              {
                key: "a",
                value: activeTutees,
                tone: "accent",
                label: t("admin.dashboard.pipeline.active"),
              },
              {
                key: "p",
                value: pendingTutees,
                tone: "amber",
                label: t("admin.dashboard.pipeline.pending"),
              },
              {
                key: "i",
                value: inactiveTutees,
                tone: "slate",
                label: t("admin.dashboard.pipeline.inactive"),
              },
            ]}
          />
        </section>
      </div>

      {features.CREW && crew && (
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-4 sm:gap-4">
          <Kpi
            label={t("admin.dashboard.stats.crewPatrols")}
            value={crew.patrols}
            href="/admin/crew"
          />
          <Kpi
            label={t("admin.dashboard.stats.crewMembers")}
            value={crew.members}
            href="/admin/crew"
          />
          <Kpi
            label={t("admin.activity.counters.sessionFlags")}
            value={crew.openFlags}
            href="/admin/session-flags"
            highlight={crew.openFlags > 0}
          />
          <Kpi
            label={t("admin.dashboard.stats.crewHours")}
            value={formatMonthlyHours(crew.hours)}
            href="/admin/crew"
          />
        </div>
      )}

      {emailQuota}

      {/* Recent submissions. */}
      <section className="card overflow-hidden">
        <div className="flex flex-wrap items-center justify-center gap-2 border-b border-slate-100 px-4 py-4 text-center sm:justify-between sm:px-5 sm:text-left">
          <h2 className="section-title">
            {t("admin.dashboard.recentSubmissions.title")}
          </h2>
          <Link
            href="/admin/attendance"
            className="link inline-flex min-h-11 items-center text-sm lg:min-h-8"
          >
            {t("admin.dashboard.recentSubmissions.viewAll")}
          </Link>
        </div>
        <SummaryTable label={t("admin.dashboard.recentSubmissions.title")}>
          <thead>
            <tr>
              <th scope="col">
                {t("admin.dashboard.recentSubmissions.columns.date")}
              </th>
              <th scope="col">
                {t("admin.dashboard.recentSubmissions.columns.tutor")}
              </th>
              <th scope="col">
                {t("admin.dashboard.recentSubmissions.columns.subject")}
              </th>
              <th scope="col">
                {t("admin.dashboard.recentSubmissions.columns.status")}
              </th>
              <th scope="col" className="text-right">
                {t("admin.dashboard.recentSubmissions.columns.sh")}
              </th>
              <th scope="col" className="table-actions-heading">
                {t("tablePatterns.actions")}
              </th>
            </tr>
          </thead>
          <tbody>
            {recent.map((s) => (
              <tr key={s.id}>
                <td className="whitespace-nowrap text-slate-500 tabular-nums">
                  {programFormat.dateTime(new Date(s.date), {
                    dateStyle: "medium",
                    timeZone: "UTC",
                  })}
                </td>
                <td className="font-medium text-slate-800">
                  {s.tutor.englishName}
                </td>
                <td>{s.pairing.subject}</td>
                <td>
                  <span className={STATUS_TONE[s.tutorStatus] ?? "badge-slate"}>
                    {t(`tutor.attendance.tutorStatusOpt.${s.tutorStatus}`)}
                  </span>
                </td>
                <td className="text-right font-semibold text-slate-900 tabular-nums">
                  {formatMonthlyHours(s.shCount)}
                </td>
                <TableActions>
                  <TableDetails
                    title={`${s.tutor.englishName} · ${s.pairing.subject}`}
                  >
                    <p>
                      {programFormat.dateTime(new Date(s.date), {
                        dateStyle: "full",
                        timeZone: "UTC",
                      })}{" "}
                      · {t(`tutor.attendance.tutorStatusOpt.${s.tutorStatus}`)}
                    </p>
                    <h3 className="font-semibold">
                      {t("admin.submissions.colTutees")}
                    </h3>
                    <ul className="list-inside list-disc">
                      {s.tutees.map((entry) => (
                        <li key={entry.tuteeId}>{entry.tutee.englishName}</li>
                      ))}
                    </ul>
                    <p>
                      {t("admin.dashboard.recentSubmissions.shDetail", {
                        hours: formatMonthlyHours(s.shCount),
                      })}
                    </p>
                    <Link
                      href="/admin/attendance"
                      className="table-action-link"
                    >
                      {t("admin.dashboard.recentSubmissions.viewAll")}
                    </Link>
                  </TableDetails>
                </TableActions>
              </tr>
            ))}
            {recent.length === 0 && (
              <tr>
                <td colSpan={6} className="text-slate-500">
                  {t("admin.dashboard.recentSubmissions.empty")}
                </td>
              </tr>
            )}
          </tbody>
        </SummaryTable>
      </section>
    </div>
  );
}

function Kpi({
  label,
  value,
  href,
  highlight = false,
}: {
  label: string;
  value: string | number;
  href: string;
  highlight?: boolean;
}) {
  return (
    <Link
      href={href}
      className={`card focus-visible:ring-focus-ring flex min-h-28 min-w-0 flex-col justify-between p-3 text-center [overflow-wrap:anywhere] transition hover:shadow-md focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:outline-hidden sm:p-4 sm:text-start ${
        highlight ? "ring-2 ring-amber-300" : ""
      }`}
    >
      <p className="eyebrow min-w-0 [overflow-wrap:anywhere]">{label}</p>
      <p className="mt-2 text-3xl font-bold [overflow-wrap:anywhere] text-slate-900 tabular-nums">
        {value}
      </p>
    </Link>
  );
}

function Metric({
  label,
  value,
  tone,
}: {
  label: string;
  value: string;
  tone?: "emerald" | "red";
}) {
  const color =
    tone === "emerald"
      ? "text-green-700"
      : tone === "red"
        ? "text-red-700"
        : "text-slate-900";
  return (
    <div className="min-w-0">
      <dt className="text-xs font-semibold tracking-[0.08em] text-slate-600 uppercase">
        {label}
      </dt>
      <dd className={`text-lg font-semibold [overflow-wrap:anywhere] tabular-nums ${color}`}>{value}</dd>
    </div>
  );
}
