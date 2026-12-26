import type { HTMLAttributes } from "react";

/**
 * Base accessible skeleton shape. Always decorative (`aria-hidden="true"`),
 * respecting `prefers-reduced-motion` via `motion-safe:animate-pulse`.
 * Pair with an enclosing `aria-busy="true"` container and `<span role="status" className="sr-only">`.
 */
export function Skeleton({
  className = "",
  tone = "default",
  ...rest
}: HTMLAttributes<HTMLDivElement> & {
  tone?: "default" | "subtle";
}) {
  const fill = tone === "subtle" ? "bg-slate-100" : "bg-slate-200";
  return (
    <div
      aria-hidden="true"
      className={`rounded ${fill} motion-safe:animate-pulse ${className}`.trim()}
      {...rest}
    />
  );
}

const COLUMN_WIDTHS = ["w-2/3", "w-1/2", "w-3/5", "w-2/5", "w-1/3", "w-3/4"];

/**
 * Shape-matched skeleton for data tables. Set `card={false}` when embedding inside an
 * existing `.card` container (e.g. frame-preserving reloads that keep toolbars mounted).
 */
export function TableSkeleton({
  label,
  rows = 5,
  columns = 4,
  showHeader = false,
  showToolbar = false,
  card = true,
  className = "",
}: {
  label: string;
  rows?: number;
  columns?: number;
  showHeader?: boolean;
  showToolbar?: boolean;
  card?: boolean;
  className?: string;
}) {
  const safeRows = Math.max(1, rows);
  const safeCols = Math.max(2, columns);

  return (
    <div
      aria-busy="true"
      className={`min-w-0 space-y-4 ${className}`.trim()}
    >
      <span role="status" className="sr-only">
        {label}
      </span>

      {showHeader && (
        <div aria-hidden="true" className="space-y-2">
          <Skeleton className="h-7 w-52 max-w-full" />
          <Skeleton tone="subtle" className="h-4 w-80 max-w-full" />
        </div>
      )}

      {showToolbar && (
        <div
          aria-hidden="true"
          className="card flex flex-wrap items-center gap-3 p-4"
        >
          <Skeleton className="h-9 w-56 max-w-full rounded-md" />
          <Skeleton tone="subtle" className="h-9 w-36 max-w-full rounded-md" />
          <Skeleton tone="subtle" className="h-9 w-28 max-w-full rounded-md" />
        </div>
      )}

      <div
        aria-hidden="true"
        className={card ? "card overflow-hidden" : "overflow-hidden"}
      >
        <div className="border-b border-slate-200 bg-slate-50 px-4 py-3">
          <div
            className="grid gap-4"
            style={{
              gridTemplateColumns: `repeat(${safeCols}, minmax(0, 1fr))`,
            }}
          >
            {Array.from({ length: safeCols }).map((_, colIndex) => (
              <Skeleton
                key={colIndex}
                className={`h-3.5 ${colIndex === safeCols - 1 ? "ms-auto w-16" : "w-24"} max-w-full`}
              />
            ))}
          </div>
        </div>
        <div className="divide-y divide-slate-100">
          {Array.from({ length: safeRows }).map((_, rowIndex) => (
            <div key={rowIndex} className="px-4 py-3.5">
              <div
                className="grid items-center gap-4"
                style={{
                  gridTemplateColumns: `repeat(${safeCols}, minmax(0, 1fr))`,
                }}
              >
                {Array.from({ length: safeCols }).map((__, colIndex) => {
                  const width =
                    colIndex === safeCols - 1
                      ? "ms-auto w-20"
                      : COLUMN_WIDTHS[(rowIndex + colIndex) % COLUMN_WIDTHS.length];
                  return (
                    <Skeleton
                      key={colIndex}
                      tone={colIndex === 0 ? "default" : "subtle"}
                      className={`h-4 ${width} max-w-full`}
                    />
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

/**
 * Shape-matched skeleton for stacked or multi-column card lists
 * (inbox, support threads, patrol sweeps, history, settings).
 */
export function CardListSkeleton({
  label,
  count = 3,
  showHeader = false,
  showToolbar = false,
  columns = 1,
  className = "",
}: {
  label: string;
  count?: number;
  showHeader?: boolean;
  showToolbar?: boolean;
  columns?: 1 | 2;
  className?: string;
}) {
  const safeCount = Math.max(1, count);

  return (
    <div
      aria-busy="true"
      className={`min-w-0 space-y-4 ${className}`.trim()}
    >
      <span role="status" className="sr-only">
        {label}
      </span>

      {showHeader && (
        <div aria-hidden="true" className="space-y-2">
          <Skeleton className="h-7 w-56 max-w-full" />
          <Skeleton tone="subtle" className="h-4 w-80 max-w-full" />
        </div>
      )}

      {showToolbar && (
        <div
          aria-hidden="true"
          className="card flex flex-wrap items-center gap-3 p-4"
        >
          <Skeleton className="h-9 w-52 max-w-full rounded-md" />
          <Skeleton tone="subtle" className="h-9 w-28 max-w-full rounded-md" />
          <Skeleton tone="subtle" className="h-9 w-24 max-w-full rounded-md" />
        </div>
      )}

      <div
        aria-hidden="true"
        className={
          columns === 2
            ? "grid gap-4 md:grid-cols-2"
            : "space-y-4"
        }
      >
        {Array.from({ length: safeCount }).map((_, index) => (
          <div key={index} className="card space-y-3 p-4 sm:p-5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <Skeleton className="h-5 w-48 max-w-full" />
              <Skeleton tone="subtle" className="h-5 w-20 rounded-full" />
            </div>
            <Skeleton tone="subtle" className="h-4 w-full" />
            <Skeleton tone="subtle" className="h-4 w-3/4 max-w-full" />
            <div className="flex flex-wrap items-center gap-2 pt-1">
              <Skeleton className="h-8 w-24 rounded-md" />
              <Skeleton tone="subtle" className="h-8 w-20 rounded-md" />
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

/**
 * Shape-matched skeleton for dashboard workspaces (Admin, Tutor, Student)
 * with optional Tier-2 masthead tabs, KPI stat row, and content panels.
 */
export function DashboardSkeleton({
  label,
  kpiCount = 3,
  sectionCount = 2,
  showMasthead = false,
  className = "",
}: {
  label: string;
  kpiCount?: number;
  sectionCount?: number;
  showMasthead?: boolean;
  className?: string;
}) {
  const safeKpis = Math.max(0, kpiCount);
  const safeSections = Math.max(1, sectionCount);

  return (
    <div
      aria-busy="true"
      className={`min-w-0 ${showMasthead ? "" : "space-y-6"} ${className}`.trim()}
    >
      <span role="status" className="sr-only">
        {label}
      </span>

      {showMasthead ? (
        <div
          aria-hidden="true"
          className="border-b border-slate-200 bg-slate-50"
        >
          <div className="mx-auto max-w-6xl space-y-4 px-4 pt-5 pb-0 lg:px-6">
            <div className="flex flex-col gap-4 pb-3 sm:flex-row sm:items-end sm:justify-between">
              <div className="space-y-2">
                <Skeleton className="h-7 w-56 max-w-full" />
                <Skeleton tone="subtle" className="h-4 w-72 max-w-full" />
              </div>
              <div className="card p-3 sm:w-56">
                <Skeleton tone="subtle" className="ms-auto h-3 w-24" />
                <Skeleton className="ms-auto mt-2 h-8 w-28" />
              </div>
            </div>
            <div className="flex gap-4 border-t border-slate-200/70 pt-3 pb-3">
              <Skeleton className="h-4 w-20" />
              <Skeleton tone="subtle" className="h-4 w-24" />
              <Skeleton tone="subtle" className="h-4 w-20" />
            </div>
          </div>
        </div>
      ) : (
        <div aria-hidden="true" className="space-y-2">
          <Skeleton className="h-7 w-52 max-w-full" />
          <Skeleton tone="subtle" className="h-4 w-80 max-w-full" />
        </div>
      )}

      <div
        aria-hidden="true"
        className={
          showMasthead
            ? "mx-auto max-w-6xl space-y-6 px-4 py-5 sm:py-6 lg:px-6"
            : "space-y-6"
        }
      >
        {safeKpis > 0 && (
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {Array.from({ length: safeKpis }).map((_, index) => (
              <div key={index} className="card space-y-2.5 p-4 sm:p-5">
                <Skeleton tone="subtle" className="h-3.5 w-28 max-w-full" />
                <Skeleton className="h-8 w-24 max-w-full" />
                <Skeleton tone="subtle" className="h-3.5 w-40 max-w-full" />
              </div>
            ))}
          </div>
        )}

        <div className="grid gap-4 lg:grid-cols-2">
          {Array.from({ length: safeSections }).map((_, index) => (
            <div key={index} className="card space-y-3 p-4 sm:p-5">
              <Skeleton className="h-5 w-44 max-w-full" />
              <Skeleton tone="subtle" className="h-4 w-full" />
              <Skeleton tone="subtle" className="h-4 w-5/6 max-w-full" />
              <Skeleton tone="subtle" className="h-4 w-2/3 max-w-full" />
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
