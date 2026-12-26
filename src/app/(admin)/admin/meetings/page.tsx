"use client";

import { useTranslations } from "next-intl";
import { MeetingPeriodSections } from "~/app/_components/meeting-period-sections";
import { useReadOnly } from "~/app/_components/read-only";
import {
  useSessionAccessDenied,
  useSessionPageScroll,
} from "~/app/_components/session-view-state";
import { QueryFeedback } from "~/app/_components/ui/query-feedback";
import type { MeetingTermWindow } from "~/lib/meeting-quarter";
import { api } from "~/trpc/react";
import { CreateMeetingCard } from "./create-meeting-card";
import { MeetingPeriodPanel } from "./meeting-period-panel";

const ACCENT_BADGE =
  "badge bg-accent-50 text-accent-700 ring-1 ring-inset ring-accent-200/80";

export default function MeetingsPage() {
  const t = useTranslations();
  const readOnly = useReadOnly();
  const periods = api.admin.meetingPeriods.useQuery();
  const denied = useSessionAccessDenied(periods);
  useSessionPageScroll({
    id: "meetings-v2",
    ready: periods.data !== undefined && !denied,
    enabled: !denied,
  });

  const terms =
    (periods.data as { terms?: MeetingTermWindow[] } | undefined)?.terms ?? [];

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <h1 className="page-title">{t("admin.meetings.title")}</h1>
          <p className="muted text-sm">{t("admin.meetings.subtitle")}</p>
        </div>
        {!denied && periods.data?.current && (
          <span className={`${ACCENT_BADGE} self-center`}>
            {t("admin.meetings.periodCurrentBadge", {
              period: periods.data.current.label,
            })}
          </span>
        )}
      </div>

      <QueryFeedback
        hasData={periods.data !== undefined && !denied}
        loading={periods.isLoading}
        error={!!periods.error}
        retrying={periods.isFetching}
        loadingTitle={t("tutor.tasks.loading")}
        errorTitle={t(
          denied ? "meetingPeriods.denied" : "uiPatterns.loadFailed",
        )}
        retryLabel={t("uiPatterns.retry")}
        onRetry={() => void periods.refetch()}
      />

      {!denied && periods.data && (
        <MeetingPeriodSections
          catalog={periods.data}
          beforeSections={({ previousGrouping }) =>
            !readOnly && !previousGrouping ? (
              <CreateMeetingCard
                terms={terms}
                quarters={periods.data.quarters}
                currentPeriodLabel={periods.data.current?.label ?? null}
              />
            ) : null
          }
          renderPeriod={(period, history, outsideCurrent) => (
            <MeetingPeriodPanel
              period={period}
              history={history}
              outsideCurrent={outsideCurrent}
            />
          )}
        />
      )}
    </div>
  );
}
