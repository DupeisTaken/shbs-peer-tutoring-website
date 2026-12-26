"use client";
import {
  useSessionAccessDenied,
  useSessionViewState,
  useSessionPageScroll,
} from "~/app/_components/session-view-state";
import { reportViewParser, type ReportView } from "~/lib/management-view-state";
import { viewAccessDenied } from "~/lib/session-view-state";

import {
  Children,
  cloneElement,
  isValidElement,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
  type ReactNode,
} from "react";
import { useFormatter, useTranslations } from "next-intl";
import { useQueryClient } from "@tanstack/react-query";
import { getQueryKey } from "@trpc/react-query";

import { api } from "~/trpc/react";
import { useBranding } from "~/app/_components/branding-provider";
import { useReadOnly } from "~/app/_components/read-only";
import { Button } from "~/app/_components/ui/button";
import { StatePanel } from "~/app/_components/ui/patterns";
import { QueryFeedback } from "~/app/_components/ui/query-feedback";
import { DisciplineCardIndicator } from "~/app/_components/discipline-slots";
import { toCsv, type CsvCell as Cell } from "~/lib/csv";
import { formatSchoolHours } from "~/lib/school-hours-format";
import {
  SummaryTable,
  TableActions,
  TableDetails,
} from "~/app/_components/ui/summary-table";

type Scope = "year" | "S1" | "S2" | "Q1" | "Q2" | "Q3" | "Q4";
type Depth = "summary" | "detailed" | "full";
/** Trigger a client-side CSV download (UTF-8 BOM so Excel reads accents correctly). */
function downloadCsv(filename: string, rows: Cell[][]) {
  const urlApi = URL;
  const blob = new Blob(["\uFEFF" + toCsv(rows)], {
    type: "text/csv;charset=utf-8",
  });
  const url = urlApi.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.style.display = "none";
  document.body.append(a);
  try {
    a.click();
  } finally {
    a.remove();
    // Defer revocation so Safari/WebKit and Firefox can start reading the Blob URL.
    setTimeout(() => urlApi.revokeObjectURL(url), 1000);
  }
}

export default function ReportsPage() {
  const { TEAM_TITLE } = useBranding();
  const programFormat = useFormatter();
  const d = (v: string | Date) =>
    programFormat.dateTime(new Date(v), { dateStyle: "medium" });
  const calendarDate = (v: string | Date) =>
    programFormat.dateTime(new Date(v), {
      dateStyle: "medium",
      timeZone: "UTC",
    });
  const t = useTranslations();
  const readOnly = useReadOnly(); // VIEWER — PII is always masked server-side
  const queryClient = useQueryClient();
  const utils = api.useUtils();
  const [denial, setDenial] = useState<{ periods: boolean } | null>(null);
  const denied = denial !== null;
  const [retryingAccess, setRetryingAccess] = useState(false);
  const retryAdmission = useRef(false);
  const periods = api.admin.periods.useQuery(undefined, { enabled: !denied });
  const featureQuery = api.program.features.useQuery();
  const features = featureQuery.data;

  const years = useMemo(() => {
    const set = new Set((periods.data ?? []).map((p) => p.schoolYear));
    return [...set].sort((a, b) => b.localeCompare(a));
  }, [periods.data]);

  const [view, setView] = useSessionViewState<ReportView>({
    id: "report-controls-v1",
    scope: readOnly ? "observer" : "manager",
    initialState: {
      schoolYear: "",
      scope: "year",
      depth: "summary",
      maskPii: readOnly,
    },
    parse: reportViewParser(
      years,
      features?.QUARTER_SYSTEM !== false,
      readOnly,
    ),
    restoreReady: periods.data !== undefined && features !== undefined,
    enabled:
      !denied &&
      !viewAccessDenied(periods.error) &&
      !viewAccessDenied(featureQuery.error),
  });
  const { schoolYear, scope, depth, maskPii } = view;
  const setSchoolYear = (schoolYear: string) =>
    setView((previous) => ({ ...previous, schoolYear }));
  const setScope = (scope: Scope) =>
    setView((previous) => ({ ...previous, scope }));
  const setDepth = (depth: Depth) =>
    setView((previous) => ({ ...previous, depth }));
  const setMaskPii = (maskPii: boolean) =>
    setView((previous) => ({ ...previous, maskPii }));
  const activeYear = schoolYear !== "" ? schoolYear : (years[0] ?? "");

  const reportInput = {
    schoolYear: activeYear,
    ...(scope === "year"
      ? {}
      : scope === "S1" || scope === "S2"
        ? { semester: scope }
        : { quarter: scope }),
    depth,
    maskPii,
  };
  const report = api.admin.periodReport.useQuery(reportInput, {
    enabled: !!activeYear && features !== undefined && !denied,
  });

  // Query keys still own scope/depth/masking. A transient read retains that
  // exact report; an authoritative denial conceals and evicts private reports.
  const sessionDenied = useSessionAccessDenied(periods, featureQuery, report);
  const accessDenied =
    sessionDenied ||
    [periods.error, report.error, featureQuery.error].some(
      (error) =>
        error?.data?.code === "FORBIDDEN" ||
        error?.data?.code === "UNAUTHORIZED",
    );
  // Resetting remembered controls changes the report key. A successful cache
  // entry at that new key is not fresh authority for the denied report family.
  // Only the explicit recovery below may release this episode.
  const periodsDenied = viewAccessDenied(periods.error);
  if (accessDenied && !denial) {
    setDenial({ periods: periodsDenied });
  } else if (denial && periodsDenied && !denial.periods) {
    // A recovery attempt can revoke a prerequisite after the report started
    // this episode. Evict that newly denied family without releasing the latch.
    setDenial({ periods: true });
  }
  useEffect(() => {
    if (!denial) return;
    // Evict from the durable episode, not the transient error at a changing key.
    queryClient.removeQueries({
      queryKey: getQueryKey(api.admin.periodReport, undefined, "query"),
    });
    if (denial.periods)
      queryClient.removeQueries({
        queryKey: getQueryKey(api.admin.periods, undefined, "query"),
      });
  }, [denial, queryClient]);
  const section = t("admin.reports.title");
  const retryAccess = async () => {
    if (retryAdmission.current) return;
    retryAdmission.current = true;
    setRetryingAccess(true);
    try {
      // Both prerequisite reads must settle successfully in this retry. Cached
      // success or a later transport failure cannot clear an earlier denial.
      const [freshPeriods, freshFeatures] = await Promise.all([
        periods.refetch(),
        featureQuery.refetch(),
      ]);
      if (
        !freshPeriods.isSuccess ||
        !freshFeatures.isSuccess ||
        freshPeriods.error ||
        freshFeatures.error ||
        !freshPeriods.data ||
        !freshFeatures.data
      ) return;
      const freshYear = [
        ...new Set(freshPeriods.data.map((period) => period.schoolYear)),
      ].sort((a, b) => b.localeCompare(a))[0];
      if (freshYear) {
        // Denial clears remembered controls. Authorize their default report with
        // a forced network read, including when period eviction removed its year.
        await utils.admin.periodReport.fetch(
          { schoolYear: freshYear, depth: "summary", maskPii: readOnly },
          { staleTime: 0 },
        );
      }
      setDenial(null);
    } catch {
      // Recovery is read-only. Failed reads leave the private family concealed.
    } finally {
      retryAdmission.current = false;
      setRetryingAccess(false);
    }
  };
  useSessionPageScroll({
    id: "reports-v1",
    scope: JSON.stringify({ ...view, schoolYear: activeYear }),
    ready:
      report.data !== undefined &&
      features !== undefined &&
      !denied &&
      !accessDenied,
    enabled: !denied && !accessDenied && !viewAccessDenied(featureQuery.error),
  });
  const r = features !== undefined ? report.data : undefined;
  const slug = (r?.scope.label ?? activeYear).replace(/[^\w-]+/g, "_");
  const enumLabel = (prefix: string, value: string) => {
    const key = `${prefix}.${value}`;
    return t.has(key) ? t(key) : value;
  };
  const cardSourceLabel = (source: string) =>
    source === "AUTO" ? t("admin.cards.auto") : t("admin.cards.tutor");
  const cardStatusLabel = (status: string) =>
    enumLabel("admin.cards.reviewStatus", status);
  const adjustmentTypeLabel = (type: string) =>
    enumLabel("admin.adjustments.typeLabel", type);
  const flagStateLabel = (state: string) =>
    enumLabel("admin.sessionFlags.state", state);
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

  if (denied || accessDenied)
    return (
      <div className="space-y-6">
        <h1 className="page-title">{section}</h1>
        <StatePanel
          kind="denied"
          title={t("managementRecovery.denied", { section })}
          action={
            <Button
              size="compact"
              disabled={
                retryingAccess || periods.isFetching ||
                featureQuery.isFetching || report.isFetching
              }
              onClick={retryAccess}
            >
              {t("managementRecovery.retry", { section })}
            </Button>
          }
        />
      </div>
    );

  return (
    <div className="space-y-6">
      {/* Controls — hidden from the printed/PDF output. */}
      <div className="no-print space-y-4">
        <div>
          <h1 className="page-title">{t("admin.reports.title")}</h1>
          <p className="muted mt-1">{t("admin.reports.subtitle")}</p>
        </div>

        <div className="flex flex-wrap items-end gap-3">
          <label className="space-y-1 text-sm">
            <span className="label">{t("admin.reports.schoolYear")}</span>
            <select
              value={activeYear}
              onChange={(e) => setSchoolYear(e.target.value)}
              className="select field-auto min-w-32"
            >
              {years.length === 0 && <option value="">—</option>}
              {years.map((y) => (
                <option key={y} value={y}>
                  {y}
                </option>
              ))}
            </select>
          </label>
          <label className="space-y-1 text-sm">
            <span className="label">{t("admin.reports.scope")}</span>
            <select
              value={scope}
              onChange={(e) => setScope(e.target.value as Scope)}
              className="select field-auto min-w-40"
            >
              <option value="year">{t("admin.reports.wholeYear")}</option>
              <option value="S1">{t("admin.reports.s1")}</option>
              <option value="S2">{t("admin.reports.s2")}</option>
              {/* Quarter scopes hidden when the program runs on semesters. */}
              {features !== undefined && features.QUARTER_SYSTEM !== false && (
                <>
                  <option value="Q1">Q1</option>
                  <option value="Q2">Q2</option>
                  <option value="Q3">Q3</option>
                  <option value="Q4">Q4</option>
                </>
              )}
            </select>
          </label>
          <label className="space-y-1 text-sm">
            <span className="label">{t("admin.reports.depth")}</span>
            <select
              value={depth}
              onChange={(e) => setDepth(e.target.value as Depth)}
              className="select field-auto min-w-40"
            >
              <option value="summary">{t("admin.reports.depthSummary")}</option>
              <option value="detailed">
                {t("admin.reports.depthDetailed")}
              </option>
              <option value="full">{t("admin.reports.depthFull")}</option>
            </select>
          </label>
          <label className="flex min-h-11 items-center gap-2 text-sm lg:min-h-10">
            <input
              type="checkbox"
              checked={readOnly || maskPii}
              disabled={readOnly}
              onChange={(e) => setMaskPii(e.target.checked)}
              className="accent-accent-600"
            />
            <span>{t("admin.reports.maskPii")}</span>
          </label>
        </div>

        <div className="flex flex-wrap gap-2">
          <button
            className="btn-primary btn-sm"
            onClick={() => window.print()}
            disabled={!r}
          >
            {t("admin.reports.print")}
          </button>
        </div>
      </div>

      <div className="no-print space-y-3">
        <QueryFeedback
          hasData={periods.data !== undefined}
          loading={periods.data === undefined && !periods.error}
          error={!!periods.error}
          retrying={periods.isFetching}
          loadingTitle={t("managementRecovery.loading", {
            section: t("admin.reports.schoolYear"),
          })}
          errorTitle={t(
            periods.data === undefined
              ? "managementRecovery.loadFailed"
              : "managementRecovery.refreshFailed",
            { section: t("admin.reports.schoolYear") },
          )}
          retryLabel={t("managementRecovery.retry", {
            section: t("admin.reports.schoolYear"),
          })}
          onRetry={() => {
            void periods.refetch();
          }}
        />
        <QueryFeedback
          hasData={features !== undefined}
          loading={features === undefined && !featureQuery.error}
          error={!!featureQuery.error}
          retrying={featureQuery.isFetching}
          loadingTitle={t("managementRecovery.loading", {
            section: t("admin.program.features.heading"),
          })}
          errorTitle={t(
            features === undefined
              ? "managementRecovery.loadFailed"
              : "managementRecovery.refreshFailed",
            { section: t("admin.program.features.heading") },
          )}
          retryLabel={t("managementRecovery.retry", {
            section: t("admin.program.features.heading"),
          })}
          onRetry={() => {
            void featureQuery.refetch();
          }}
        />
        {!!activeYear && features !== undefined && (
          <QueryFeedback
            hasData={report.data !== undefined}
            loading={report.data === undefined && !report.error}
            error={!!report.error}
            retrying={report.isFetching}
            loadingTitle={t("managementRecovery.loading", { section })}
            errorTitle={t(
              report.data === undefined
                ? "managementRecovery.loadFailed"
                : "managementRecovery.refreshFailed",
              { section },
            )}
            retryLabel={t("managementRecovery.retry", { section })}
            onRetry={() => {
              void report.refetch();
            }}
          />
        )}
        {periods.data?.length === 0 && !periods.error && (
          <p className="muted">{t("admin.reports.noData")}</p>
        )}
      </div>

      {r && (
        <div className="print-area space-y-6">
          {/* Report header / print masthead */}
          <div className="report-keep print-masthead border-b border-slate-200 pb-3">
            <p className="print-only print-kicker">
              {t("admin.reports.title")}
            </p>
            <h2 className="text-xl font-bold tracking-tight text-slate-900">
              {t("admin.reports.reportHeading", {
                team: TEAM_TITLE,
                period: r.scope.label,
              })}
            </h2>
            <p className="muted text-xs">
              {t("admin.reports.generatedAt", {
                when: programFormat.dateTime(new Date(), {
                  dateStyle: "medium",
                  timeStyle: "short",
                }),
              })}
              {r.scope.masked ? ` · ${t("admin.reports.maskedNote")}` : ""}
            </p>
          </div>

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
                  value={`${formatSchoolHours(r.summary.hours.total)} h`}
                  primary
                />
                <Stat
                  label={t("admin.reports.stat.earned")}
                  value={`${formatSchoolHours(r.summary.hours.earned)} h`}
                />
                <Stat
                  label={t("admin.reports.stat.extras")}
                  value={`+${formatSchoolHours(r.summary.hours.extras)} h`}
                />
                <Stat
                  label={t("admin.reports.stat.penalties")}
                  value={`−${formatSchoolHours(r.summary.hours.punishments)} h`}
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
                <tr
                  key={x.tutorId}
                  className="text-slate-700"
                >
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

          {/* Detailed sections */}
          {depth !== "summary" && (
            <>
              <ReportTable
                title={t("admin.reports.sections.sessions")}
                detailColumns={[5]}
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
                empty={
                  r.sessions.length === 0 ? t("admin.reports.noData") : null
                }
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
                    <td className="text-right">
                      {formatSchoolHours(s.shCount)}
                    </td>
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
                        c.color,
                        cardSourceLabel(c.source),
                        cardStatusLabel(c.reviewStatus),
                        c.issuedBy,
                        c.reason,
                      ]),
                    ])
                  }
                  csvLabel={t("admin.reports.csv")}
                  empty={
                    r.cards.length === 0 ? t("admin.reports.noData") : null
                  }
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
                      <td className="whitespace-nowrap text-slate-500">
                        {d(c.date)}
                      </td>
                      <td>{c.tutee}</td>
                      <td>
                        <DisciplineCardIndicator color={c.color} />
                      </td>
                      <td className="text-slate-500">
                        {cardSourceLabel(c.source)}
                      </td>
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
                    empty={
                      r.meetings.length === 0 ? t("admin.reports.noData") : null
                    }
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
                        <td className="text-right text-green-700">
                          {m.present}
                        </td>
                        <td className="text-right text-amber-700">
                          {m.excused}
                        </td>
                        <td className="text-right text-red-600">
                          {m.unexcused}
                        </td>
                      </tr>
                    ))}
                  </ReportTable>

                  <ReportTable
                    title={t("admin.reports.sections.meetingStats")}
                    onCsv={() =>
                      downloadCsv(`report_${slug}_meeting_attendance.csv`, [
                        [
                          "Tutor",
                          "Present",
                          "Excused absent",
                          "Unexcused absent",
                        ],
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
                      r.meetingStats.length === 0
                        ? t("admin.reports.noData")
                        : null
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
                        <td className="whitespace-nowrap">{x.tutor}</td>
                        <td className="text-right text-green-700">
                          {x.present}
                        </td>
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
                  empty={
                    r.adjustments.length === 0
                      ? t("admin.reports.noData")
                      : null
                  }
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
                      <td className="whitespace-nowrap text-slate-500">
                        {d(a.date)}
                      </td>
                      <td>{a.tutor}</td>
                      <td
                        className={
                          a.type === "PUNISHMENT"
                            ? "text-red-600"
                            : "text-green-700"
                        }
                      >
                        {adjustmentTypeLabel(a.type)}
                      </td>
                      <td className="text-right">
                        {formatSchoolHours(a.amount)}
                      </td>
                      <td className="text-slate-600">{a.reason ?? "—"}</td>
                    </tr>
                  ))}
                </ReportTable>
              )}

              {features?.CREW !== false && (
                /* Crew patrols — service hours earned walking rooms (kept separate from tutoring). */
                <ReportTable
                  title={t("admin.reports.sections.crewStats")}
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
                  empty={
                    r.crewStats.length === 0 ? t("admin.reports.noData") : null
                  }
                  head={[
                    t("admin.reports.col.member"),
                    t("admin.reports.col.patrols"),
                    t("admin.reports.col.hours"),
                  ]}
                  numericFrom={1}
                >
                  {r.crewStats.map((x) => (
                    <tr key={x.userId}>
                      <td className="whitespace-nowrap">{x.member}</td>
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
                onCsv={() =>
                  downloadCsv(`report_${slug}_flags.csv`, [
                    [
                      "Date",
                      "Tutor",
                      "Subject",
                      "Expected",
                      "Observed",
                      "State",
                    ],
                    ...r.flags.map((x) => {
                      const isSubmissionWarning =
                        x.expected < 0 || x.observed < 0;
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
                      <td className="text-slate-500">
                        {flagStateLabel(x.state)}
                      </td>
                    </tr>
                  );
                })}
              </ReportTable>
            </>
          )}

          {/* Full sections */}
          {depth === "full" && (
            <>
              <ReportTable
                title={t("admin.reports.sections.applications")}
                detailColumns={[3]}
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
                empty={
                  r.applications.length === 0 ? t("admin.reports.noData") : null
                }
                head={[
                  t("admin.reports.col.date"),
                  t("admin.reports.col.name"),
                  t("admin.reports.col.status"),
                  t("admin.reports.col.contact"),
                ]}
              >
                {r.applications.map((a) => (
                  <tr key={a.id}>
                    <td className="whitespace-nowrap text-slate-500">
                      {d(a.date)}
                    </td>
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
                empty={
                  r.signups.length === 0 ? t("admin.reports.noData") : null
                }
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
                    <td className="whitespace-nowrap text-slate-500">
                      {d(s.date)}
                    </td>
                    <td>{s.name}</td>
                    <td className="text-slate-500">{s.grade ?? "—"}</td>
                    <td className="text-slate-500">
                      {signupStatusLabel(s.status)}
                    </td>
                    <td className="text-slate-600">
                      {[s.firstChoice, s.secondChoice]
                        .filter(Boolean)
                        .join(", ") || "—"}
                    </td>
                    <td className="text-slate-600">{s.contact ?? "—"}</td>
                  </tr>
                ))}
              </ReportTable>

              <ReportTable
                title={t("admin.reports.sections.removals")}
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
                empty={
                  r.removals.length === 0 ? t("admin.reports.noData") : null
                }
                head={[
                  t("admin.reports.col.date"),
                  t("admin.reports.col.tutee"),
                  t("admin.reports.col.kind"),
                  t("admin.reports.col.state"),
                ]}
              >
                {r.removals.map((x) => (
                  <tr key={x.id}>
                    <td className="whitespace-nowrap text-slate-500">
                      {d(x.date)}
                    </td>
                    <td>{x.tutee}</td>
                    <td className="text-slate-500">
                      {removalKindLabel(x.kind)}
                    </td>
                    <td className="text-slate-500">
                      {removalStateLabel(x.state)}
                    </td>
                  </tr>
                ))}
              </ReportTable>

              <ReportTable
                title={t("admin.reports.sections.statusRequests")}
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
                  r.statusRequests.length === 0
                    ? t("admin.reports.noData")
                    : null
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
                    <td className="whitespace-nowrap text-slate-500">
                      {d(x.date)}
                    </td>
                    <td>{x.tutor}</td>
                    <td className="text-slate-500">
                      {tutorRequestKindLabel(x.kind)}
                    </td>
                    <td className="text-slate-500">
                      {tutorRequestStateLabel(x.state)}
                    </td>
                  </tr>
                ))}
              </ReportTable>
            </>
          )}

          {/* Running footer — repeats on every printed page (program · period). */}
          <div className="print-running-foot">
            <span>{TEAM_TITLE}</span>
            <span>{r.scope.label}</span>
          </div>
        </div>
      )}
    </div>
  );
}

function Stat({
  label,
  value,
  primary,
}: {
  label: string;
  value: string;
  primary?: boolean;
}) {
  return (
    <div className="card min-w-0 p-3">
      <p className="muted text-xs">{label}</p>
      <p
        className={`mt-1 font-semibold [overflow-wrap:anywhere] tabular-nums ${
          primary ? "text-accent-700 text-2xl" : "text-xl text-slate-900"
        }`}
      >
        {value}
      </p>
    </div>
  );
}

/** A labelled cluster of summary stats with an optional caption, kept together when printed. */
function StatGroup({
  label,
  caption,
  children,
  wideValues = false,
}: {
  label: string;
  caption?: string;
  children: React.ReactNode;
  wideValues?: boolean;
}) {
  return (
    <div className="report-keep space-y-1.5">
      <div className="report-section-head flex flex-wrap items-baseline gap-x-2">
        <h4 className="text-xs font-semibold tracking-wide text-slate-500 uppercase">
          {label}
        </h4>
        {caption && (
          <span className="report-caption text-xs font-normal text-slate-600 italic">
            {caption}
          </span>
        )}
      </div>
      {/* Exact hours need wider tracks than short counts. Cap the minimum at the
          container width, with value wrapping as the final narrow-screen guard. */}
      <div
        className="grid gap-x-5 gap-y-3"
        style={{
          gridTemplateColumns: wideValues
            ? "repeat(auto-fit, minmax(min(100%, 18rem), 1fr))"
            : "repeat(auto-fit, minmax(8rem, 1fr))",
        }}
      >
        {children}
      </div>
    </div>
  );
}

/** A titled report section: a heading + a CSV button (screen only) over a data table. */
function ReportTable({
  title,
  head,
  children,
  onCsv,
  csvLabel,
  empty,
  numericFrom,
  detailColumns = [],
}: {
  title: string;
  head: string[];
  children: React.ReactNode;
  onCsv: () => void;
  csvLabel: string;
  empty: string | null;
  numericFrom?: number;
  detailColumns?: number[];
}) {
  const t = useTranslations("tablePatterns");
  // Keep the full report/CSV contract: detailed cells remain available for print,
  // while every screen row opens the same labeled record in its final column.
  const rows = Children.map(children, (row) => {
    if (!isValidElement<{ children: ReactNode }>(row)) return row;
    const cells = Children.toArray(row.props.children).filter(
      (
        cell,
      ): cell is ReactElement<{ children: ReactNode; className?: string }> =>
        isValidElement(cell),
    );
    return cloneElement(
      row,
      {},
      ...cells.map((cell, index) =>
        detailColumns.includes(index)
          ? cloneElement(cell, {
              className: `${cell.props.className ?? ""} print-only`,
            })
          : cell,
      ),
      <TableActions key="actions">
        <TableDetails
          longReader
          title={`${title} · ${cells
            .slice(0, 2)
            .map((cell) => reportCellText(cell.props.children))
            .join(" · ")}`}
        >
          <dl className="grid gap-3 sm:grid-cols-2">
            {cells.map((cell, index) => (
              <div key={head[index]}>
                <dt className="font-semibold text-slate-700">{head[index]}</dt>
                <dd className="mt-1 whitespace-pre-wrap text-slate-600">
                  {cell.props.children}
                </dd>
              </div>
            ))}
          </dl>
        </TableDetails>
      </TableActions>,
    );
  });
  const canExport = ["ADMIN", "HEAD"].includes(api.account.me.useQuery().data?.role ?? "");
  return (
    <section className="space-y-2">
      <div className="report-section-head flex flex-wrap items-center justify-between gap-2">
        <h3 className="section-title">{title}</h3>
        {canExport && (
          <button className="no-print link text-sm" onClick={onCsv}>
            {csvLabel}
          </button>
        )}
      </div>
      <div className="card">
        <SummaryTable label={title}>
          <thead>
            <tr>
              {head.map((h, i) => (
                <th
                  key={h}
                  className={`${numericFrom != null && i >= numericFrom ? "text-right" : ""} ${detailColumns.includes(i) ? "print-only" : ""}`}
                >
                  {h}
                </th>
              ))}
              <th className="table-actions-heading">{t("actions")}</th>
            </tr>
          </thead>
          <tbody>
            {empty ? (
              <tr>
                <td colSpan={head.length + 1} className="text-slate-500">
                  {empty}
                </td>
              </tr>
            ) : (
              rows
            )}
          </tbody>
        </SummaryTable>
      </div>
    </section>
  );
}

/** Extract the brief identity from an existing report cell for its dialog name. */
function reportCellText(value: ReactNode): string {
  if (typeof value === "string" || typeof value === "number")
    return String(value);
  if (isValidElement<{ children?: ReactNode }>(value))
    return reportCellText(value.props.children);
  return Children.toArray(value)
    .map((child) =>
      typeof child === "string" || typeof child === "number"
        ? String(child)
        : isValidElement<{ children?: ReactNode }>(child)
          ? reportCellText(child.props.children)
          : "",
    )
    .join("");
}
