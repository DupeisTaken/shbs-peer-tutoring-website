import Link from "next/link";
import { getTranslations } from "next-intl/server";

import { auth } from "~/server/auth";
import { db } from "~/server/db";
import { accountPortalAccess } from "~/server/portal-access";
import {
  getDashboardTriage,
  type DashboardTriageSummary,
  type DashboardTriageTone,
} from "~/server/admin/queue-counts";

const TONE_BADGE: Record<DashboardTriageTone, string> = {
  red: "shrink-0 rounded-full bg-red-100 px-2 py-0.5 text-xs font-semibold text-red-900 tabular-nums",
  amber:
    "shrink-0 rounded-full bg-amber-100 px-2 py-0.5 text-xs font-semibold text-amber-900 tabular-nums",
  teal: "shrink-0 rounded-full bg-teal-100 px-2 py-0.5 text-xs font-semibold text-teal-900 tabular-nums",
  accent:
    "shrink-0 rounded-full bg-accent-100 px-2 py-0.5 text-xs font-semibold text-accent-700 tabular-nums",
};

export function DashboardNeedsAttentionSection({
  summary,
  title,
  openItemsLabel,
  acrossLabel,
  allClearLabel,
  viewActivityLabel,
  itemLabels,
}: {
  summary: DashboardTriageSummary;
  title: string;
  openItemsLabel: string;
  acrossLabel: string;
  allClearLabel: string;
  viewActivityLabel: string;
  itemLabels: Record<string, string>;
}) {
  return (
    <section
      className="card p-4 sm:p-5"
      aria-labelledby="dashboard-needs-attention-title"
    >
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1">
        <div className="flex flex-wrap items-baseline gap-x-2.5 gap-y-0.5">
          <h2 id="dashboard-needs-attention-title" className="section-title">
            {title}
          </h2>
          {summary.totalOpen > 0 && (
            <p className="text-sm font-medium text-slate-600 tabular-nums">
              <span className="font-semibold text-slate-900">
                {summary.totalOpen}
              </span>{" "}
              {openItemsLabel} · {acrossLabel}
            </p>
          )}
        </div>
        <Link
          href="/admin/activity"
          className="link inline-flex min-h-11 items-center text-sm lg:min-h-8"
        >
          {viewActivityLabel}
        </Link>
      </div>

      {summary.items.length > 0 ? (
        <ul className="mt-3 grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
          {summary.items.map((item) => (
            <li key={item.key}>
              <Link
                href={item.href}
                className="flex min-h-11 items-center justify-between gap-3 rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm font-medium text-slate-800 transition hover:border-slate-300 hover:bg-slate-50 lg:min-h-9"
              >
                <span className="min-w-0 flex-1">
                  {itemLabels[item.key] ?? item.labelKey}
                </span>
                <span className={TONE_BADGE[item.tone]}>{item.count}</span>
              </Link>
            </li>
          ))}
        </ul>
      ) : (
        <p className="muted mt-2 text-sm">{allClearLabel}</p>
      )}
    </section>
  );
}

/**
 * Staff-only triage summary rendered at the top of the management Dashboard.
 * Read-only observers (Viewers and departure observers) never fetch staff triage counts
 * and keep the hours/KPI hero first.
 */
export async function renderDashboardNeedsAttention() {
  const session = await auth();
  if (!session?.user) return null;

  const access = await accountPortalAccess(session.user.id);
  if (!access.canReadManagement || access.managementReadOnly) return null;

  const actor = await db.user.findUnique({
    where: { id: session.user.id },
    select: { role: true },
  });
  if (!actor) return null;

  const [summary, t] = await Promise.all([
    getDashboardTriage(db, actor.role),
    getTranslations(),
  ]);

  const itemLabels = Object.fromEntries(
    summary.items.map((item) => [item.key, t(item.labelKey)]),
  );

  return (
    <DashboardNeedsAttentionSection
      summary={summary}
      title={t("admin.activity.hero.title")}
      openItemsLabel={t("admin.activity.hero.openItems")}
      acrossLabel={t("admin.activity.hero.across", {
        count: summary.activeQueues,
      })}
      allClearLabel={t("admin.activity.hero.allClear")}
      viewActivityLabel={t("admin.dashboard.needsAttention.viewActivity")}
      itemLabels={itemLabels}
    />
  );
}
