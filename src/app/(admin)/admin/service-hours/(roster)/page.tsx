"use client";
import {
  useSessionViewState,
  useSessionPageScroll,
  useSessionAccessDenied,
} from "~/app/_components/session-view-state";
import { viewMonth } from "~/lib/management-view-state";
import {
  HOURS_SORT_KEYS,
  hasServiceHoursRecords,
  initialServiceHoursView,
  selectServiceHoursRows,
  serviceHoursSubtotal,
  serviceHoursViewParser,
  type HoursSortKey,
  type ServiceHoursView,
} from "~/lib/service-hours-view";

import Link from "next/link";
import { memo, useCallback, useDeferredValue, useEffect, useMemo, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { trpcProcedureKey, trpcQueryKey } from "~/lib/trpc-query-key";
import { useLocale, useTranslations } from "next-intl";

import { api } from "~/trpc/react";
import { Button } from "~/app/_components/ui/button";
import { FilterToolbar, StatePanel } from "~/app/_components/ui/patterns";
import { QueryFeedback } from "~/app/_components/ui/query-feedback";
import { SectionTabs } from "~/app/_components/ui/section-tabs";
import { nextSort, type Sort } from "~/app/_components/sortable";
import { ServiceHoursComparison } from "~/app/_components/service-hours-comparison";
import { SchoolHoursPanel } from "~/app/_components/school-hours-panel";
import { formatSchoolHours } from "~/lib/school-hours-format";

export default function SummaryPage() {
  const t = useTranslations();
  const locale = useLocale();
  // Empty selects the active period's semester; a month ("YYYY-MM") narrows it.
  const queryClient = useQueryClient();
  const [denied, setDenied] = useState(false);
  const [month, setMonth] = useSessionViewState({
    id: "service-hours-month-v1",
    initialState: "",
    parse: viewMonth,
    enabled: !denied,
  });
  const summaryInput = month ? { month } : undefined;
  const summary = api.admin.periodSummary.useQuery(summaryInput, {
    enabled: !denied,
  });
  const hidden = useSessionAccessDenied({
    ...summary,
    queryKey: trpcQueryKey(
      api.admin.periodSummary,
      ["admin", "periodSummary"],
      summaryInput,
    ),
    denialKey: "service-hours-summary",
  });
  // The helper owns read recovery; bridge denial into the earlier month/query
  // hooks before committing content. Effects retain their eviction ownership.
  if (denied !== hidden) setDenied(hidden);
  useEffect(() => {
    if (denied) {
      // Period totals are private in every cached month, not just the selected filter.
      queryClient.removeQueries({
        queryKey: trpcProcedureKey(api.admin.periodSummary, [
          "admin",
          "periodSummary",
        ]),
        exact: false,
      });
    }
  }, [denied, queryClient]);
  const [view, setView] = useSessionViewState({
    id: "service-hours-roster-v1",
    initialState: initialServiceHoursView,
    parse: serviceHoursViewParser,
    enabled: !hidden,
  });
  const deferredSearch = useDeferredValue(view.search);
  // Build selection criteria strictly from deferredSearch and non-search/non-panel
  // primitives so urgent search keystrokes and panel switches skip duplicate roster work.
  const selectionView = useMemo<ServiceHoursView>(
    () => ({
      status: view.status,
      activity: view.activity,
      search: deferredSearch,
      panel: "summary",
      sortKey: view.sortKey,
      sortDir: view.sortDir,
    }),
    [view.status, view.activity, deferredSearch, view.sortKey, view.sortDir],
  );
  const rows = useMemo(
    () => (hidden ? [] : (summary.data?.rows ?? [])),
    [hidden, summary.data?.rows],
  );
  const selected = useMemo(
    () => selectServiceHoursRows(rows, selectionView, locale),
    [rows, selectionView, locale],
  );
  const subtotal = useMemo(() => serviceHoursSubtotal(selected), [selected]);
  const hiddenInactive = useMemo(
    () =>
      view.status === "active"
        ? rows.filter((row) => !row.active && hasServiceHoursRecords(row))
            .length
        : 0,
    [rows, view.status],
  );
  const toggleSort = useCallback(
    (key: string) => {
      if (!HOURS_SORT_KEYS.includes(key as HoursSortKey)) return;
      setView((before) => {
        const next = nextSort(
          { key: before.sortKey, dir: before.sortDir },
          key,
        );
        return {
          ...before,
          sortKey: next.key as HoursSortKey,
          sortDir: next.dir,
        };
      });
    },
    [setView],
  );
  const sort: Sort = useMemo(
    () => ({
      key: view.sortKey,
      dir: view.sortDir,
      toggle: toggleSort,
    }),
    [view.sortKey, view.sortDir, toggleSort],
  );
  const updateView = useCallback(
    (patch: Partial<ServiceHoursView>) =>
      setView((before) => ({ ...before, ...patch })),
    [setView],
  );
  const handlePanelChange = useCallback(
    (panel: ServiceHoursView["panel"]) => updateView({ panel }),
    [updateView],
  );
  const handleEmptyRosterAction = useCallback(() => {
    setView((before) =>
      before.status === "active" &&
      before.activity === "all" &&
      !before.search
        ? { ...before, status: "all", activity: "all", search: "" }
        : { ...before, status: "active", activity: "all", search: "" },
    );
  }, [setView]);
  const emptyRosterActionKind =
    rows.length === 0
      ? "none"
      : view.status === "active" &&
          view.activity === "all" &&
          !deferredSearch
        ? "statusAll"
        : "resetFilters";
  const section = t("admin.summary.title");
  const scope = hidden ? undefined : summary.data?.scope.label;
  useSessionPageScroll({
    id: "service-hours-v1",
    scope: JSON.stringify([
      month || (scope ?? ""),
      view.status,
      view.activity,
      view.panel,
      view.sortKey,
      view.sortDir,
    ]),
    ready: summary.data !== undefined && !hidden,
    enabled: !hidden,
  });

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="page-title">{t("admin.summary.title")}</h1>
          <p className="muted mt-1 text-sm">
            {scope
              ? t("admin.summary.selectedPeriod", { label: scope })
              : t("admin.summary.subtitleMonthly")}
          </p>
        </div>
        <FilterToolbar label={t("admin.summary.monthLabel")}>
          <label className="muted self-center text-sm" htmlFor="summary-month">
            {t("admin.summary.monthLabel")}
          </label>
          <input
            id="summary-month"
            type="month"
            value={month}
            onChange={(e) => setMonth(e.target.value)}
            // Native input padding otherwise overrides the compact toolbar size.
            className="input control-compact w-[10rem] max-w-full lg:min-h-8 lg:py-1"
          />
          {month && (
            <Button variant="ghost" size="compact" onClick={() => setMonth("")}>
              {t("admin.summary.clearMonth")}
            </Button>
          )}
          <Link href="/admin/history" className="btn-secondary control-compact">
            {t("admin.summary.viewHistory")}
          </Link>
        </FilterToolbar>
      </div>
      {!hidden && <SchoolHoursPanel />}
      {hidden ? (
        <StatePanel
          kind="denied"
          title={t("managementRecovery.denied", { section })}
          action={
            <Button
              size="compact"
              disabled={summary.isFetching}
              onClick={() => void summary.refetch()}
            >
              {t("managementRecovery.retry", { section })}
            </Button>
          }
        />
      ) : (
        <QueryFeedback
          hasData={summary.data !== undefined}
          loading={summary.data === undefined && !summary.error}
          error={!!summary.error}
          retrying={summary.isFetching}
          loadingTitle={t("managementRecovery.loading", { section })}
          errorTitle={t(
            summary.data === undefined
              ? "managementRecovery.loadFailed"
              : "managementRecovery.refreshFailed",
            { section },
          )}
          retryLabel={t("managementRecovery.retry", { section })}
          onRetry={() => void summary.refetch()}
        />
      )}
      {!hidden && summary.data && (
        <>
          <section
            className="card space-y-3 p-4 sm:p-5"
            aria-label={t("admin.summary.programTotals")}
          >
            <h2 className="section-title">
              {t("admin.summary.programTotals")}
            </h2>
            <p className="muted text-sm">
              {t("admin.summary.programTotalsHelp")}
            </p>
            <HoursTotals totals={summary.data.totals} />
          </section>
          <div className="card space-y-4 p-4 sm:p-5">
            <FilterToolbar
              label={t("admin.summary.filtersLabel")}
              summary={
                <span role="status">
                  {t("admin.summary.resultCount", {
                    count: selected.length,
                    total: rows.length,
                  })}
                </span>
              }
              actions={
                <Button
                  size="compact"
                  variant="ghost"
                  disabled={
                    view.status === "active" &&
                    view.activity === "all" &&
                    !view.search
                  }
                  onClick={() =>
                    updateView({
                      status: "active",
                      activity: "all",
                      search: "",
                    })
                  }
                >
                  {t("admin.summary.resetFilters")}
                </Button>
              }
            >
              <label className="min-w-0 space-y-1 text-sm">
                <span className="block">{t("admin.summary.statusLabel")}</span>
                <select
                  className="select control-compact w-full lg:min-h-8 lg:py-1"
                  value={view.status}
                  onChange={(event) =>
                    updateView({
                      status: event.target.value as ServiceHoursView["status"],
                    })
                  }
                >
                  <option value="active">
                    {t("admin.summary.statusActive")}
                  </option>
                  <option value="inactive">
                    {t("admin.summary.statusInactive")}
                  </option>
                  <option value="all">{t("admin.summary.statusAll")}</option>
                </select>
              </label>
              <label className="min-w-0 space-y-1 text-sm">
                <span className="block">
                  {t("admin.summary.activityLabel")}
                </span>
                <select
                  className="select control-compact w-full lg:min-h-8 lg:py-1"
                  aria-describedby="hours-activity-help"
                  value={view.activity}
                  onChange={(event) =>
                    updateView({
                      activity: event.target
                        .value as ServiceHoursView["activity"],
                    })
                  }
                >
                  <option value="records">
                    {t("admin.summary.activityRecords")}
                  </option>
                  <option value="none">
                    {t("admin.summary.activityNone")}
                  </option>
                  <option value="all">{t("admin.summary.activityAll")}</option>
                </select>
              </label>
              <label className="min-w-0 flex-1 basis-48 space-y-1 text-sm">
                <span className="block">{t("admin.summary.searchLabel")}</span>
                <input
                  type="search"
                  className="input control-compact w-full lg:min-h-8 lg:py-1"
                  value={view.search}
                  onChange={(event) =>
                    updateView({ search: event.target.value })
                  }
                />
              </label>
            </FilterToolbar>
            <p id="hours-activity-help" className="muted text-sm">
              {t("admin.summary.activityHelp")}
            </p>
            {hiddenInactive > 0 && (
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-slate-700">
                <p>
                  {t("admin.summary.hiddenInactive", { count: hiddenInactive })}
                </p>
                <Button
                  size="compact"
                  variant="ghost"
                  onClick={() =>
                    updateView({
                      status: "inactive",
                      activity: "records",
                      search: "",
                    })
                  }
                >
                  {t("admin.summary.viewInactive")}
                </Button>
              </div>
            )}
            <ServiceHoursRosterSection
              rowsLength={rows.length}
              selected={selected}
              subtotal={subtotal}
              panel={view.panel}
              sort={sort}
              emptyActionKind={emptyRosterActionKind}
              onEmptyAction={handleEmptyRosterAction}
              onPanelChange={handlePanelChange}
            />
          </div>
        </>
      )}
    </div>
  );
}

const ServiceHoursRosterSection = memo(function ServiceHoursRosterSection({
  rowsLength,
  selected,
  subtotal,
  panel,
  sort,
  emptyActionKind,
  onEmptyAction,
  onPanelChange,
}: {
  rowsLength: number;
  selected: ReturnType<typeof selectServiceHoursRows>;
  subtotal: ReturnType<typeof serviceHoursSubtotal>;
  panel: ServiceHoursView["panel"];
  sort: Sort;
  emptyActionKind: "none" | "statusAll" | "resetFilters";
  onEmptyAction: () => void;
  onPanelChange: (panel: ServiceHoursView["panel"]) => void;
}) {
  const t = useTranslations();
  return (
    <>
      <section
        className="space-y-2 border-t border-slate-200 pt-4"
        aria-label={t("admin.summary.filteredSubtotal", {
          count: selected.length,
        })}
      >
        <h2 className="text-sm font-semibold">
          {t("admin.summary.filteredSubtotal", {
            count: selected.length,
          })}
        </h2>
        <HoursTotals totals={subtotal} compact />
      </section>
      <SectionTabs
        label={t("admin.summary.viewLabel")}
        items={[
          { value: "summary", label: t("admin.summary.viewSummary") },
          { value: "breakdown", label: t("admin.summary.viewBreakdown") },
        ]}
        value={panel}
        onChange={onPanelChange}
      >
        {selected.length > 0 ? (
          <ServiceHoursComparison rows={selected} panel={panel} sort={sort} />
        ) : (
          <StatePanel
            kind="empty"
            title={t(
              rowsLength === 0
                ? "admin.summary.emptyRoster"
                : "admin.summary.noMatches",
            )}
            action={
              emptyActionKind !== "none" ? (
                <Button size="compact" onClick={onEmptyAction}>
                  {emptyActionKind === "statusAll"
                    ? t("admin.summary.statusAll")
                    : t("admin.summary.resetFilters")}
                </Button>
              ) : undefined
            }
          />
        )}
      </SectionTabs>
    </>
  );
});

function HoursTotals({
  totals,
  compact = false,
}: {
  totals: {
    earned: number;
    extras: number;
    punishments: number;
    total: number;
  };
  compact?: boolean;
}) {
  const t = useTranslations("admin.summary");
  return (
    <dl
      className={
        compact
          ? "flex flex-wrap items-baseline gap-x-4 gap-y-1 text-sm"
          : "grid gap-3"
      }
      // Exact minute-derived totals can be longer than a fixed quarter-width
      // column. Fit fewer columns, capped to the actual narrow-screen width.
      style={
        compact
          ? undefined
          : {
              gridTemplateColumns:
                "repeat(auto-fit, minmax(min(100%, 18rem), 1fr))",
            }
      }
    >
      {(
        [
          ["netHours", totals.total],
          ["columns.earned", totals.earned],
          ["columns.extras", totals.extras],
          ["columns.penalties", totals.punishments],
        ] as const
      ).map(([label, value]) => (
        <div
          key={label}
          className={
            compact
              ? "inline-flex max-w-full min-w-0 flex-wrap items-baseline gap-1"
              : "min-w-0"
          }
        >
          <dt className="text-sm text-slate-600">{t(label)}</dt>
          <dd
            className={`max-w-full min-w-0 [overflow-wrap:anywhere] ${
              !compact
                ? "text-2xl font-semibold text-slate-900 tabular-nums"
                : label === "netHours"
                  ? "text-base font-semibold text-slate-900 tabular-nums"
                  : "font-medium text-slate-700 tabular-nums"
            }`}
          >
            {formatSchoolHours(value)}
          </dd>
        </div>
      ))}
    </dl>
  );
}
