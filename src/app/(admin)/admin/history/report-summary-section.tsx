"use client";

import { useTranslations } from "next-intl";

import { formatSchoolHours } from "~/lib/school-hours-format";
import {
  downloadCsv,
  ReportTable,
  Stat,
  StatGroup,
  type PeriodReport,
  type ProgramFeatures,
} from "./report-primitives";

export function ReportSummarySection({
  report: r,
  features,
  slug,
  canExport,
}: {
  report: PeriodReport;
  features: ProgramFeatures | undefined;
  slug: string;
  canExport: boolean;
}) {
  const t = useTranslations();

  return (
    <>
      {/* Display stored service-hour precision throughout the report; CSV
          retains its existing independent export-format contract. */}
      {/* Summary — grouped (hours · attendance · activity) for clarity */}
      <section className="space-y-4">
        <div className="report-section-head">
          <h3 className="section-title">
            {t("admin.reports.sections.summary")}
          </h3>
        </div>

        {features?.SERVICE_HOURS !== false && (
          <StatGroup
            label={t("admin.reports.group.hours")}
            caption={t("admin.reports.hoursCaption")}
            wideValues
          >
            <Stat
              label={t("admin.reports.stat.total")}
              value={t("common.hoursCompact", {
                hours: formatSchoolHours(r.summary.hours.total),
              })}
              primary
            />
            <Stat
              label={t("admin.reports.stat.earned")}
              value={t("common.hoursCompact", {
                hours: formatSchoolHours(r.summary.hours.earned),
              })}
            />
            <Stat
              label={t("admin.reports.stat.extras")}
              value={t("common.hoursCompact", {
                hours: `+${formatSchoolHours(r.summary.hours.extras)}`,
              })}
            />
            <Stat
              label={t("admin.reports.stat.penalties")}
              value={t("common.hoursCompact", {
                hours: `−${formatSchoolHours(r.summary.hours.punishments)}`,
              })}
            />
          </StatGroup>
        )}

        <StatGroup
          label={t("admin.reports.group.attendance")}
          caption={t("admin.reports.attendanceCaption")}
        >
          <Stat
            label={t("admin.reports.stat.sessions")}
            value={String(r.summary.sessions)}
          />
          <Stat
            label={t("admin.reports.stat.tuteesServed")}
            value={String(r.summary.counts.tuteesServed)}
          />
          <Stat
            label={t("admin.reports.stat.present")}
            value={String(r.summary.attendance.present)}
          />
          <Stat
            label={t("admin.reports.stat.excused")}
            value={String(r.summary.attendance.excused)}
          />
          <Stat
            label={t("admin.reports.stat.unexcused")}
            value={String(r.summary.attendance.unexcused)}
          />
        </StatGroup>

        <StatGroup label={t("admin.reports.group.activity")}>
          <Stat
            label={t("admin.reports.stat.cards")}
            value={String(r.summary.counts.cards)}
          />
          <Stat
            label={t("admin.reports.stat.meetings")}
            value={String(r.summary.counts.meetings)}
          />
          <Stat
            label={t("admin.reports.stat.signups")}
            value={String(r.summary.counts.signups)}
          />
          <Stat
            label={t("admin.reports.stat.applications")}
            value={String(r.summary.counts.applications)}
          />
          <Stat
            label={t("admin.reports.stat.removals")}
            value={String(r.summary.counts.removals)}
          />
          <Stat
            label={t("admin.reports.stat.statusRequests")}
            value={String(r.summary.counts.statusRequests)}
          />
          {features?.CREW === false && (
            <Stat
              label={t("admin.reports.stat.flags")}
              value={String(r.summary.counts.flags)}
            />
          )}
        </StatGroup>

        {features?.CREW !== false && (
          <StatGroup
            label={t("admin.reports.group.crew")}
            caption={t("admin.reports.crewCaption")}
          >
            <Stat
              label={t("admin.reports.stat.patrols")}
              value={String(r.summary.counts.patrols)}
            />
            <Stat
              label={t("admin.reports.stat.flags")}
              value={String(r.summary.counts.flags)}
            />
          </StatGroup>
        )}
      </section>

      {/* Per-tutor service hours */}
      {features?.SERVICE_HOURS !== false && (
        <ReportTable
          title={t("admin.reports.sections.perTutor")}
          detailColumns={[2, 3, 4]}
          canExport={canExport}
          onCsv={() =>
            downloadCsv(`report_${slug}_tutors.csv`, [
              [
                "Tutor",
                "Active",
                "Sessions",
                "Earned",
                "Extras",
                "Penalties",
                "Total",
              ],
              ...r.tutors.map((x) => [
                x.englishName,
                x.active ? "yes" : "no",
                x.sessions,
                Number(x.earned.toFixed(2)),
                Number(x.extras.toFixed(2)),
                Number(x.punishments.toFixed(2)),
                Number(x.total.toFixed(2)),
              ]),
            ])
          }
          csvLabel={t("admin.reports.csv")}
          empty={r.tutors.length === 0 ? t("admin.reports.noData") : null}
          head={[
            t("admin.reports.col.tutor"),
            t("admin.reports.col.sessions"),
            t("admin.reports.col.earned"),
            t("admin.reports.col.extras"),
            t("admin.reports.col.penalties"),
            t("admin.reports.col.total"),
          ]}
          numericFrom={1}
        >
          {r.tutors.map((x) => (
            <tr key={x.tutorId} className="text-slate-700">
              <td>
                {x.englishName}
                {!x.active && ` ${t("admin.reports.inactive")}`}
              </td>
              <td className="text-right">{x.sessions}</td>
              <td className="text-right">{formatSchoolHours(x.earned)}</td>
              <td className="text-right">{formatSchoolHours(x.extras)}</td>
              <td className="text-right">
                {formatSchoolHours(x.punishments)}
              </td>
              <td className="text-right font-semibold">
                {formatSchoolHours(x.total)}
              </td>
            </tr>
          ))}
        </ReportTable>
      )}
    </>
  );
}
