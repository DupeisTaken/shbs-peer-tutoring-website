"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { useFormatter, useTranslations } from "next-intl";
import { useQueryClient } from "@tanstack/react-query";
import { getQueryKey } from "@trpc/react-query";

import {
  useSessionAccessDenied,
  useSessionViewState,
  useSessionPageScroll,
} from "~/app/_components/session-view-state";
import { reportViewParser, type ReportView } from "~/lib/management-view-state";
import { viewAccessDenied } from "~/lib/session-view-state";
import { api } from "~/trpc/react";
import { useBranding } from "~/app/_components/branding-provider";
import { useReadOnly } from "~/app/_components/read-only";
import { Button } from "~/app/_components/ui/button";
import { StatePanel } from "~/app/_components/ui/patterns";
import { QueryFeedback } from "~/app/_components/ui/query-feedback";
import { ReportSummarySection } from "./report-summary-section";
import { ReportDetailedSections } from "./report-detailed-sections";
import { ReportFullSections } from "./report-full-sections";

type Scope = "year" | "S1" | "S2" | "Q1" | "Q2" | "Q3" | "Q4";
type Depth = "summary" | "detailed" | "full";

export default function ReportsPage() {
  const { TEAM_TITLE } = useBranding();
  const programFormat = useFormatter();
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
  const me = api.account.me.useQuery(undefined, { enabled: !denied });
  const canExport = ["ADMIN", "HEAD"].includes(me.data?.role ?? "");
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
      )
        return;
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
                retryingAccess ||
                periods.isFetching ||
                featureQuery.isFetching ||
                report.isFetching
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
                  <option value="Q1">{t("admin.reports.q1")}</option>
                  <option value="Q2">{t("admin.reports.q2")}</option>
                  <option value="Q3">{t("admin.reports.q3")}</option>
                  <option value="Q4">{t("admin.reports.q4")}</option>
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
            type="button"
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

          <ReportSummarySection
            report={r}
            features={features}
            slug={slug}
            canExport={canExport}
          />

          {depth !== "summary" && (
            <ReportDetailedSections
              report={r}
              features={features}
              slug={slug}
              canExport={canExport}
            />
          )}

          {depth === "full" && (
            <ReportFullSections
              report={r}
              slug={slug}
              canExport={canExport}
            />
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
