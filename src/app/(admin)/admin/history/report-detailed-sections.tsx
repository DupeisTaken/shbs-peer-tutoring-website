"use client";

import { DisciplineCardIndicator } from "~/app/_components/discipline-slots";
import { formatSchoolHours } from "~/lib/school-hours-format";
import {
  downloadCsv,
  ReportTable,
  useReportFormatters,
  type PeriodReport,
  type ProgramFeatures,
} from "./report-primitives";

export function ReportDetailedSections({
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
  const { t, d, calendarDate, enumLabel } = useReportFormatters();
  const cardColorLabel = (color: "YELLOW" | "RED") =>
    color === "RED"
      ? t("disciplineIndicators.redCard")
      : t("disciplineIndicators.yellowCard");
  const cardSourceLabel = (source: string) =>
    source === "AUTO" ? t("admin.cards.auto") : t("admin.cards.tutor");
  const cardStatusLabel = (status: string) =>
    enumLabel("admin.cards.reviewStatus", status);
  const adjustmentTypeLabel = (type: string) =>
    enumLabel("admin.adjustments.typeLabel", type);
  const flagStateLabel = (state: string) =>
    enumLabel("admin.sessionFlags.state", state);

  return (
    <>
      <ReportTable
        title={t("admin.reports.sections.sessions")}
        detailColumns={[5]}
        canExport={canExport}
        onCsv={() =>
          downloadCsv(`report_${slug}_sessions.csv`, [
            [
              "Date",
              "Tutor",
              "Subject",
              "Status",
              "Hours",
              "Tutees",
              "Comments",
            ],
            ...r.sessions.map((s) => [
              calendarDate(s.date),
              s.tutor,
              s.subject,
              t(`tutor.attendance.tutorStatusOpt.${s.tutorStatus}`),
              Number(s.shCount.toFixed(2)),
              s.tutees
                .map(
                  (tt) =>
                    `${tt.name} (${t(`tutor.attendance.tuteeStatusOpt.${tt.status}`)})`,
                )
                .join("; "),
              s.comments,
            ]),
          ])
        }
        csvLabel={t("admin.reports.csv")}
        empty={r.sessions.length === 0 ? t("admin.reports.noData") : null}
        head={[
          t("admin.reports.col.date"),
          t("admin.reports.col.tutor"),
          t("admin.reports.col.subject"),
          t("admin.reports.col.status"),
          t("admin.reports.col.hours"),
          t("admin.reports.col.tutees"),
        ]}
        numericFrom={4}
      >
        {r.sessions.map((s) => (
          <tr key={s.id}>
            <td className="whitespace-nowrap text-slate-500">
              {calendarDate(s.date)}
            </td>
            <td>{s.tutor}</td>
            <td>{s.subject}</td>
            <td className="text-slate-500">
              {t(`tutor.attendance.tutorStatusOpt.${s.tutorStatus}`)}
            </td>
            <td className="text-right">{formatSchoolHours(s.shCount)}</td>
            <td className="text-slate-600">
              {s.tutees
                .map(
                  (tt) =>
                    `${tt.name} (${t(`tutor.attendance.tuteeStatusOpt.${tt.status}`)})`,
                )
                .join(", ") || "—"}
            </td>
          </tr>
        ))}
      </ReportTable>

      {features?.DISCIPLINE !== false && (
        <ReportTable
          title={t("admin.reports.sections.cards")}
          detailColumns={[5]}
          canExport={canExport}
          onCsv={() =>
            downloadCsv(`report_${slug}_cards.csv`, [
              [
                "Date",
                "Tutee",
                "Card",
                "Source",
                "Status",
                "Issued by",
                "Reason",
              ],
              ...r.cards.map((c) => [
                d(c.date),
                c.tutee,
                cardColorLabel(c.color),
                cardSourceLabel(c.source),
                cardStatusLabel(c.reviewStatus),
                c.issuedBy,
                c.reason,
              ]),
            ])
          }
          csvLabel={t("admin.reports.csv")}
          empty={r.cards.length === 0 ? t("admin.reports.noData") : null}
          head={[
            t("admin.reports.col.date"),
            t("admin.reports.col.tutee"),
            t("admin.reports.col.card"),
            t("admin.reports.col.source"),
            t("admin.reports.col.status"),
            t("admin.reports.col.reason"),
          ]}
        >
          {r.cards.map((c) => (
            <tr key={c.id}>
              <td className="whitespace-nowrap text-slate-500">{d(c.date)}</td>
              <td>{c.tutee}</td>
              <td>
                <DisciplineCardIndicator color={c.color} />
              </td>
              <td className="text-slate-500">{cardSourceLabel(c.source)}</td>
              <td className="text-slate-500">
                {cardStatusLabel(c.reviewStatus)}
              </td>
              <td className="text-slate-600">{c.reason ?? "—"}</td>
            </tr>
          ))}
        </ReportTable>
      )}

      {features?.MEETINGS !== false && (
        <>
          <ReportTable
            title={t("admin.reports.sections.meetings")}
            canExport={canExport}
            onCsv={() =>
              downloadCsv(`report_${slug}_meetings.csv`, [
                ["Date", "Title", "Present", "Excused", "Unexcused"],
                ...r.meetings.map((m) => [
                  d(m.date),
                  m.title,
                  m.present,
                  m.excused,
                  m.unexcused,
                ]),
              ])
            }
            csvLabel={t("admin.reports.csv")}
            empty={r.meetings.length === 0 ? t("admin.reports.noData") : null}
            head={[
              t("admin.reports.col.date"),
              t("admin.reports.col.title"),
              t("admin.reports.col.present"),
              t("admin.reports.col.excused"),
              t("admin.reports.col.unexcused"),
            ]}
            numericFrom={2}
          >
            {r.meetings.map((m) => (
              <tr key={m.id}>
                <td className="whitespace-nowrap text-slate-500">
                  {d(m.date)}
                </td>
                <td>{m.title}</td>
                <td className="text-right text-green-700">{m.present}</td>
                <td className="text-right text-amber-700">{m.excused}</td>
                <td className="text-right text-red-600">{m.unexcused}</td>
              </tr>
            ))}
          </ReportTable>

          <ReportTable
            title={t("admin.reports.sections.meetingStats")}
            canExport={canExport}
            onCsv={() =>
              downloadCsv(`report_${slug}_meeting_attendance.csv`, [
                ["Tutor", "Present", "Excused absent", "Unexcused absent"],
                ...r.meetingStats.map((x) => [
                  x.tutor,
                  x.present,
                  x.excused,
                  x.unexcused,
                ]),
              ])
            }
            csvLabel={t("admin.reports.csv")}
            empty={
              r.meetingStats.length === 0 ? t("admin.reports.noData") : null
            }
            head={[
              t("admin.reports.col.tutor"),
              t("admin.meetings.status.present"),
              t("admin.meetings.status.excusedAbsent"),
              t("admin.meetings.status.unexcusedAbsent"),
            ]}
            numericFrom={1}
          >
            {r.meetingStats.map((x) => (
              <tr key={x.tutorId}>
                <td>{x.tutor}</td>
                <td className="text-right text-green-700">{x.present}</td>
                <td
                  className={`text-right ${x.excused > 0 ? "text-amber-700" : "text-slate-600"}`}
                >
                  {x.excused}
                </td>
                <td
                  className={`text-right font-semibold ${
                    x.unexcused > 0 ? "text-red-700" : "text-slate-600"
                  }`}
                >
                  {x.unexcused}
                </td>
              </tr>
            ))}
          </ReportTable>
        </>
      )}

      {features?.SERVICE_HOURS !== false && (
        <ReportTable
          title={t("admin.reports.sections.adjustments")}
          detailColumns={[4]}
          canExport={canExport}
          onCsv={() =>
            downloadCsv(`report_${slug}_adjustments.csv`, [
              ["Date", "Tutor", "Type", "Amount", "Reason"],
              ...r.adjustments.map((a) => [
                d(a.date),
                a.tutor,
                adjustmentTypeLabel(a.type),
                Number(a.amount.toFixed(2)),
                a.reason,
              ]),
            ])
          }
          csvLabel={t("admin.reports.csv")}
          empty={r.adjustments.length === 0 ? t("admin.reports.noData") : null}
          head={[
            t("admin.reports.col.date"),
            t("admin.reports.col.tutor"),
            t("admin.reports.col.type"),
            t("admin.reports.col.amount"),
            t("admin.reports.col.reason"),
          ]}
          numericFrom={3}
        >
          {r.adjustments.map((a) => (
            <tr key={a.id}>
              <td className="whitespace-nowrap text-slate-500">{d(a.date)}</td>
              <td>{a.tutor}</td>
              <td
                className={
                  a.type === "PUNISHMENT" ? "text-red-600" : "text-green-700"
                }
              >
                {adjustmentTypeLabel(a.type)}
              </td>
              <td className="text-right">{formatSchoolHours(a.amount)}</td>
              <td className="text-slate-600">{a.reason ?? "—"}</td>
            </tr>
          ))}
        </ReportTable>
      )}

      {features?.CREW !== false && (
        /* Crew patrols — service hours earned walking rooms (kept separate from tutoring). */
        <ReportTable
          title={t("admin.reports.sections.crewStats")}
          canExport={canExport}
          onCsv={() =>
            downloadCsv(`report_${slug}_crew.csv`, [
              ["Member", "Patrols", "Hours"],
              ...r.crewStats.map((x) => [
                x.member,
                x.patrols,
                Number(x.hours.toFixed(2)),
              ]),
            ])
          }
          csvLabel={t("admin.reports.csv")}
          empty={r.crewStats.length === 0 ? t("admin.reports.noData") : null}
          head={[
            t("admin.reports.col.member"),
            t("admin.reports.col.patrols"),
            t("admin.reports.col.hours"),
          ]}
          numericFrom={1}
        >
          {r.crewStats.map((x) => (
            <tr key={x.userId}>
              <td>{x.member}</td>
              <td className="text-right">{x.patrols}</td>
              <td className="text-right font-semibold">
                {formatSchoolHours(x.hours)}
              </td>
            </tr>
          ))}
        </ReportTable>
      )}

      {/* Attendance review flags (submission warnings and crew patrol discrepancies). */}
      <ReportTable
        title={t("admin.reports.sections.flags")}
        canExport={canExport}
        onCsv={() =>
          downloadCsv(`report_${slug}_flags.csv`, [
            ["Date", "Tutor", "Subject", "Expected", "Observed", "State"],
            ...r.flags.map((x) => {
              const isSubmissionWarning = x.expected < 0 || x.observed < 0;
              return [
                calendarDate(x.date),
                x.tutor,
                x.subject,
                isSubmissionWarning ? "—" : x.expected,
                isSubmissionWarning ? "—" : x.observed,
                flagStateLabel(x.state),
              ];
            }),
          ])
        }
        csvLabel={t("admin.reports.csv")}
        empty={r.flags.length === 0 ? t("admin.reports.noData") : null}
        head={[
          t("admin.reports.col.date"),
          t("admin.reports.col.tutor"),
          t("admin.reports.col.subject"),
          t("admin.reports.col.expected"),
          t("admin.reports.col.observed"),
          t("admin.reports.col.flagState"),
        ]}
        numericFrom={3}
      >
        {r.flags.map((x) => {
          const isSubmissionWarning = x.expected < 0 || x.observed < 0;
          return (
            <tr key={x.id}>
              <td className="whitespace-nowrap text-slate-500">
                {calendarDate(x.date)}
              </td>
              <td>{x.tutor}</td>
              <td>{x.subject}</td>
              <td className="text-right">
                {isSubmissionWarning ? "—" : x.expected}
              </td>
              <td className="text-right font-semibold text-red-600">
                {isSubmissionWarning ? "—" : x.observed}
              </td>
              <td className="text-slate-500">{flagStateLabel(x.state)}</td>
            </tr>
          );
        })}
      </ReportTable>
    </>
  );
}
