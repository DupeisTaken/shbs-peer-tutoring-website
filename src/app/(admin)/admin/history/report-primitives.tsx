"use client";

import {
  Children,
  cloneElement,
  isValidElement,
  type ReactElement,
  type ReactNode,
} from "react";
import { useFormatter, useTranslations } from "next-intl";

import type { RouterOutputs } from "~/trpc/react";
import { toCsv, type CsvCell as Cell } from "~/lib/csv";
import {
  SummaryTable,
  TableActions,
  TableDetails,
} from "~/app/_components/ui/summary-table";

export type PeriodReport = RouterOutputs["admin"]["periodReport"];
export type ProgramFeatures = RouterOutputs["program"]["features"];

/** Trigger a client-side CSV download (UTF-8 BOM so Excel reads accents correctly). */
export function downloadCsv(filename: string, rows: Cell[][]) {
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

export function useReportFormatters() {
  const programFormat = useFormatter();
  const t = useTranslations();
  const d = (v: string | Date) =>
    programFormat.dateTime(new Date(v), { dateStyle: "medium" });
  const calendarDate = (v: string | Date) =>
    programFormat.dateTime(new Date(v), {
      dateStyle: "medium",
      timeZone: "UTC",
    });
  const enumLabel = (prefix: string, value: string) => {
    const key = `${prefix}.${value}`;
    return t.has(key) ? t(key) : value;
  };
  return { t, d, calendarDate, enumLabel };
}

export function Stat({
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
export function StatGroup({
  label,
  caption,
  children,
  wideValues = false,
}: {
  label: string;
  caption?: string;
  children: ReactNode;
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
export function ReportTable({
  title,
  head,
  children,
  onCsv,
  csvLabel,
  empty,
  numericFrom,
  detailColumns = [],
  canExport,
}: {
  title: string;
  head: string[];
  children: ReactNode;
  onCsv: () => void;
  csvLabel: string;
  empty: string | null;
  numericFrom?: number;
  detailColumns?: number[];
  canExport: boolean;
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
  return (
    <section className="space-y-2">
      <div className="report-section-head flex flex-wrap items-center justify-between gap-2">
        <h3 className="section-title">{title}</h3>
        {canExport && (
          <button type="button" className="no-print link text-sm" onClick={onCsv}>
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
                  scope="col"
                  className={`${numericFrom != null && i >= numericFrom ? "text-right" : ""} ${detailColumns.includes(i) ? "print-only" : ""}`}
                >
                  {h}
                </th>
              ))}
              <th scope="col" className="table-actions-heading">
                {t("actions")}
              </th>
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
