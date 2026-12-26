"use client";

import {
  downloadCsv,
  ReportTable,
  useReportFormatters,
  type PeriodReport,
} from "./report-primitives";

export function ReportFullSections({
  report: r,
  slug,
  canExport,
}: {
  report: PeriodReport;
  slug: string;
  canExport: boolean;
}) {
  const { t, d, enumLabel } = useReportFormatters();
  const applicationStatusLabel = (status: string) =>
    enumLabel("admin.applications.status", status);
  const signupStatusLabel = (status: string) =>
    enumLabel("admin.tutees.status", status);
  const removalKindLabel = (kind: string) =>
    enumLabel("admin.tuteeRequests.kind", kind);
  const removalStateLabel = (state: string) =>
    enumLabel("auditEventDetails.presentation.enums.TuteeRequestState", state);
  const tutorRequestKindLabel = (kind: string) =>
    enumLabel("admin.tutorRequests.kind", kind);
  const tutorRequestStateLabel = (state: string) =>
    enumLabel("auditEventDetails.presentation.enums.TutorRequestState", state);

  return (
    <>
      <ReportTable
        title={t("admin.reports.sections.applications")}
        detailColumns={[3]}
        canExport={canExport}
        onCsv={() =>
          downloadCsv(`report_${slug}_applications.csv`, [
            ["Date", "Name", "Status", "Contact"],
            ...r.applications.map((a) => [
              d(a.date),
              a.name,
              applicationStatusLabel(a.status),
              a.contact,
            ]),
          ])
        }
        csvLabel={t("admin.reports.csv")}
        empty={r.applications.length === 0 ? t("admin.reports.noData") : null}
        head={[
          t("admin.reports.col.date"),
          t("admin.reports.col.name"),
          t("admin.reports.col.status"),
          t("admin.reports.col.contact"),
        ]}
      >
        {r.applications.map((a) => (
          <tr key={a.id}>
            <td className="whitespace-nowrap text-slate-500">{d(a.date)}</td>
            <td>{a.name}</td>
            <td className="text-slate-500">
              {applicationStatusLabel(a.status)}
            </td>
            <td className="text-slate-600">{a.contact ?? "—"}</td>
          </tr>
        ))}
      </ReportTable>

      <ReportTable
        title={t("admin.reports.sections.signups")}
        detailColumns={[4, 5]}
        canExport={canExport}
        onCsv={() =>
          downloadCsv(`report_${slug}_signups.csv`, [
            [
              "Date",
              "Name",
              "Grade",
              "Status",
              "First choice",
              "Second choice",
              "Contact",
            ],
            ...r.signups.map((s) => [
              d(s.date),
              s.name,
              s.grade,
              signupStatusLabel(s.status),
              s.firstChoice,
              s.secondChoice,
              s.contact,
            ]),
          ])
        }
        csvLabel={t("admin.reports.csv")}
        empty={r.signups.length === 0 ? t("admin.reports.noData") : null}
        head={[
          t("admin.reports.col.date"),
          t("admin.reports.col.name"),
          t("admin.reports.col.grade"),
          t("admin.reports.col.status"),
          t("admin.reports.col.subjects"),
          t("admin.reports.col.contact"),
        ]}
      >
        {r.signups.map((s) => (
          <tr key={s.id}>
            <td className="whitespace-nowrap text-slate-500">{d(s.date)}</td>
            <td>{s.name}</td>
            <td className="text-slate-500">{s.grade ?? "—"}</td>
            <td className="text-slate-500">{signupStatusLabel(s.status)}</td>
            <td className="text-slate-600">
              {[s.firstChoice, s.secondChoice].filter(Boolean).join(", ") ||
                "—"}
            </td>
            <td className="text-slate-600">{s.contact ?? "—"}</td>
          </tr>
        ))}
      </ReportTable>

      <ReportTable
        title={t("admin.reports.sections.removals")}
        canExport={canExport}
        onCsv={() =>
          downloadCsv(`report_${slug}_removals.csv`, [
            ["Date", "Tutee", "Kind", "State"],
            ...r.removals.map((x) => [
              d(x.date),
              x.tutee,
              removalKindLabel(x.kind),
              removalStateLabel(x.state),
            ]),
          ])
        }
        csvLabel={t("admin.reports.csv")}
        empty={r.removals.length === 0 ? t("admin.reports.noData") : null}
        head={[
          t("admin.reports.col.date"),
          t("admin.reports.col.tutee"),
          t("admin.reports.col.kind"),
          t("admin.reports.col.state"),
        ]}
      >
        {r.removals.map((x) => (
          <tr key={x.id}>
            <td className="whitespace-nowrap text-slate-500">{d(x.date)}</td>
            <td>{x.tutee}</td>
            <td className="text-slate-500">{removalKindLabel(x.kind)}</td>
            <td className="text-slate-500">{removalStateLabel(x.state)}</td>
          </tr>
        ))}
      </ReportTable>

      <ReportTable
        title={t("admin.reports.sections.statusRequests")}
        canExport={canExport}
        onCsv={() =>
          downloadCsv(`report_${slug}_tutor_requests.csv`, [
            ["Date", "Tutor", "Kind", "State"],
            ...r.statusRequests.map((x) => [
              d(x.date),
              x.tutor,
              tutorRequestKindLabel(x.kind),
              tutorRequestStateLabel(x.state),
            ]),
          ])
        }
        csvLabel={t("admin.reports.csv")}
        empty={
          r.statusRequests.length === 0 ? t("admin.reports.noData") : null
        }
        head={[
          t("admin.reports.col.date"),
          t("admin.reports.col.tutor"),
          t("admin.reports.col.kind"),
          t("admin.reports.col.state"),
        ]}
      >
        {r.statusRequests.map((x) => (
          <tr key={x.id}>
            <td className="whitespace-nowrap text-slate-500">{d(x.date)}</td>
            <td>{x.tutor}</td>
            <td className="text-slate-500">{tutorRequestKindLabel(x.kind)}</td>
            <td className="text-slate-500">
              {tutorRequestStateLabel(x.state)}
            </td>
          </tr>
        ))}
      </ReportTable>
    </>
  );
}
