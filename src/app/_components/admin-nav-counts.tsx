"use client";

import { useCallback } from "react";
import { useTranslations } from "next-intl";

import { AdminMobileNavigation } from "~/app/_components/admin-mobile-navigation";
import {
  NavSidebarClient,
  type NavSection,
} from "~/app/_components/nav-sidebar-client";
import type { NavQueueCounts } from "~/lib/admin-nav-counts";
import { api } from "~/trpc/react";
import { useWorkspaceRealtime } from "./use-workspace-realtime";

/**
 * Fetches role- and feature-scoped pending queue counts for staff management navigation.
 * Disabled completely for read-only observers (`showCounts = false`) so no badge query runs
 * and no counts render. Returns `undefined` while loading or on error so a misleading 0
 * is never shown.
 */
function useAdminNavCounts(showCounts: boolean): {
  counts: NavQueueCounts | undefined;
  formatPendingCount: (count: number) => string;
} {
  const t = useTranslations("adminNavigation");
  const utils = typeof api.useUtils === "function" ? api.useUtils() : undefined;
  const query = api.admin.navQueueCounts.useQuery(undefined, {
    enabled: showCounts,
    staleTime: 30_000,
  });
  useWorkspaceRealtime({
    enabled: showCounts,
    topics: ["staff", "resync"],
    onEvent: () => {
      void utils?.admin?.navQueueCounts?.invalidate?.(undefined, undefined, {
        cancelRefetch: false,
      });
    },
  });
  const formatPendingCount = useCallback(
    (count: number) => t("pendingCount", { count }),
    [t],
  );
  const counts =
    showCounts && !query.isLoading && !query.isError ? query.data : undefined;
  return { counts, formatPendingCount };
}

export function AdminNavSidebarWithCounts({
  sections,
  navLabel,
  collapseAllLabel,
  expandAllLabel,
  showCounts,
}: {
  sections: NavSection[];
  navLabel: string;
  collapseAllLabel: string;
  expandAllLabel: string;
  showCounts: boolean;
}) {
  const { counts, formatPendingCount } = useAdminNavCounts(showCounts);
  return (
    <NavSidebarClient
      sticky={false}
      sections={sections}
      navLabel={navLabel}
      collapseAllLabel={collapseAllLabel}
      expandAllLabel={expandAllLabel}
      counts={counts}
      formatPendingCount={formatPendingCount}
    />
  );
}

export function AdminMobileNavWithCounts({
  embedded = false,
  sections,
  labels,
  showCounts,
}: {
  embedded?: boolean;
  sections: NavSection[];
  labels: {
    title: string;
    open: string;
    close: string;
    collapse: string;
    expand: string;
  };
  showCounts: boolean;
}) {
  const { counts, formatPendingCount } = useAdminNavCounts(showCounts);
  return (
    <AdminMobileNavigation
      embedded={embedded}
      sections={sections}
      labels={labels}
      counts={counts}
      formatPendingCount={formatPendingCount}
    />
  );
}
