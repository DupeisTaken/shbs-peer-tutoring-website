"use client";

import { useEffect, useId, useRef, useState } from "react";
import { useFormatter, useTranslations } from "next-intl";
import { isNotificationCategory } from "~/lib/notification-categories";
import { api } from "~/trpc/react";
import { Button } from "./ui/button";
import { Modal } from "./ui/modal";
import { InlineNotice, StatePanel } from "./ui/patterns";
import { StatusToast } from "./ui/top-toast";
import { useProgramWriteAdmission } from "./program-write-admission";

type DeliveryRow = {
  id: string;
  category: string;
  preferenceTopic: string | null;
  event: string;
  recipient: string;
  status: string;
  createdAt: Date;
  attemptStartedAt: Date | null;
};

function isAccessDeniedError(error: unknown): boolean {
  const code = (error as { data?: { code?: string } } | null | undefined)?.data
    ?.code;
  return code === "FORBIDDEN" || code === "UNAUTHORIZED";
}

/** Admin/Head review dialog for uncertain email delivery outcomes.
 * Reads stay lazy while closed; acknowledgement passes explicit row IDs so
 * newly arrived failures are never silently dismissed, and never replays SMTP. */
export function UncertainEmailReviewModal({
  canReview,
  onClose,
  onStatusRefresh,
  onReviewedNotice,
  onAccessDenied,
  returnFocusFallback,
}: {
  canReview: boolean;
  onClose: () => void;
  onStatusRefresh: () => Promise<boolean>;
  onReviewedNotice: (reviewed: number) => void;
  onAccessDenied?: () => void;
  returnFocusFallback?: () => HTMLElement | null;
}) {
  const listIdPrefix = useId();
  const t = useTranslations("programEmail");
  const common = useTranslations("common");
  const recovery = useTranslations("managementRecovery");
  const events = useTranslations("notificationEvents");
  const prefs = useTranslations("notificationPreferences");
  const auditDetails = useTranslations("auditEventDetails");
  const unsubscribe = useTranslations("unsubscribe");
  const format = useFormatter();

  const ackInFlight = useRef(false);
  const refreshInFlight = useRef(false);
  const needsRefreshRef = useRef(false);
  const deniedNotifiedRef = useRef(false);

  const [ackTarget, setAckTarget] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [needsRefresh, setNeedsRefresh] = useState(false);
  const [refreshFailed, setRefreshFailed] = useState(false);
  const [ackErrorId, setAckErrorId] = useState<number | null>(null);
  const [deniedLatched, setDeniedLatched] = useState(false);

  const list = api.program.uncertainEmailDeliveries.useQuery(undefined, {
    enabled: canReview && !deniedLatched,
    retry: false,
  });
  const ackMutation = api.program.acknowledgeUncertainEmails.useMutation();

  const queryDenied = isAccessDeniedError(list.error);
  const accessDenied = deniedLatched || queryDenied;
  if (queryDenied && !deniedLatched) {
    setDeniedLatched(true);
  }
  useEffect(() => {
    if (!accessDenied || deniedNotifiedRef.current) return;
    deniedNotifiedRef.current = true;
    onAccessDenied?.();
  }, [accessDenied, onAccessDenied]);

  const admission = useProgramWriteAdmission(
    canReview && !accessDenied && !!list.data && !list.error && !refreshFailed,
  );

  const busy = ackTarget !== null || ackMutation.isPending;
  const listFailed = !accessDenied && (!!list.error || refreshFailed);
  const items = accessDenied ? [] : (list.data?.items ?? []);
  const total = accessDenied ? 0 : (list.data?.total ?? 0);
  const canAct =
    canReview &&
    !accessDenied &&
    admission.allowed &&
    !listFailed &&
    !list.isFetching &&
    !refreshing &&
    !busy &&
    !needsRefresh &&
    items.length > 0;

  const formatEventTitle = (event: string) => {
    const key = `${event}.title`;
    if (typeof events.has === "function" && events.has(key)) {
      return events(key as never);
    }
    return unsubscribe("info");
  };

  const formatCategoryLabel = (row: DeliveryRow) => {
    if (isNotificationCategory(row.preferenceTopic)) {
      return prefs(`categories.${row.preferenceTopic}` as never);
    }
    if (row.category === "messages") return prefs("categories.messages");
    if (row.category === "review") return prefs("categories.reviews");
    if (row.category === "reminder" || row.category === "weekly_schedule") {
      return prefs("categories.reminders");
    }
    if (row.category === "account_requirements") {
      return prefs("categories.account");
    }
    if (row.category === "school_hours" || row.category === "monthly_hours") {
      return prefs("categories.program");
    }
    if (row.category === "security") {
      return auditDetails("presentation.deliveryCategories.security");
    }
    if (row.category === "request_service") {
      return auditDetails("presentation.deliveryCategories.request_service");
    }
    return unsubscribe("info");
  };

  const formatOutcomeStatus = (status: string) => {
    if (status === "UNCERTAIN") return t("uncertainReviewStatus.UNCERTAIN");
    if (status === "UNCERTAIN_RECOVERY") {
      return t("uncertainReviewStatus.UNCERTAIN_RECOVERY");
    }
    return t("uncertainReviewStatus.ATTEMPTED");
  };

  const syncAfterAck = async (): Promise<{
    ok: boolean;
    remainingTotal?: number;
  }> => {
    try {
      const [listResult, statusOk] = await Promise.all([
        list.refetch(),
        onStatusRefresh(),
      ]);
      if (isAccessDeniedError(listResult.error)) {
        setDeniedLatched(true);
        setRefreshFailed(false);
        return { ok: false };
      }
      if (!listResult.isSuccess || !listResult.data || !statusOk) {
        setRefreshFailed(true);
        return { ok: false };
      }
      setRefreshFailed(false);
      needsRefreshRef.current = false;
      setNeedsRefresh(false);
      return { ok: true, remainingTotal: listResult.data.total };
    } catch (error) {
      if (isAccessDeniedError(error)) {
        setDeniedLatched(true);
        setRefreshFailed(false);
        return { ok: false };
      }
      setRefreshFailed(true);
      return { ok: false };
    }
  };

  const handleManualRefresh = async () => {
    if (
      accessDenied ||
      refreshInFlight.current ||
      ackInFlight.current ||
      list.isFetching
    ) {
      return;
    }
    refreshInFlight.current = true;
    setRefreshing(true);
    try {
      const synced = await syncAfterAck();
      if (synced.ok && synced.remainingTotal === 0) {
        onClose();
      }
    } finally {
      refreshInFlight.current = false;
      setRefreshing(false);
    }
  };

  const acknowledge = async (ids: string[], targetKey: string) => {
    if (
      !canReview ||
      accessDenied ||
      !admission.isAllowed() ||
      ids.length === 0 ||
      listFailed ||
      list.isFetching ||
      refreshing ||
      ackInFlight.current ||
      refreshInFlight.current ||
      needsRefreshRef.current
    ) {
      return;
    }
    ackInFlight.current = true;
    setAckTarget(targetKey);
    setAckErrorId(null);
    try {
      const result = await ackMutation.mutateAsync({ ids });
      onReviewedNotice(result.reviewed);
      needsRefreshRef.current = true;
      setNeedsRefresh(true);
      const synced = await syncAfterAck();
      if (synced.ok && synced.remainingTotal === 0) {
        onClose();
      }
    } catch (error) {
      if (isAccessDeniedError(error)) {
        setDeniedLatched(true);
      } else {
        setAckErrorId((prev) => (prev ?? 0) + 1);
      }
    } finally {
      ackInFlight.current = false;
      setAckTarget(null);
    }
  };

  return (
    <Modal
      wide
      title={t("uncertainReviewTitle")}
      description={t("uncertainReviewHelp")}
      busy={busy}
      onClose={onClose}
      returnFocusFallback={returnFocusFallback}
      footer={
        <>
          <Button variant="secondary" disabled={busy} onClick={onClose}>
            {common("close")}
          </Button>
          {!accessDenied && items.length > 0 && (
            <Button
              variant="primary"
              disabled={!canAct}
              onClick={() =>
                void acknowledge(
                  items.map((item) => item.id),
                  "all",
                )
              }
            >
              {ackTarget === "all"
                ? t("markingReviewed")
                : t("markAllReviewed")}
            </Button>
          )}
        </>
      }
    >
      {accessDenied && (
        <StatePanel
          kind="denied"
          as="h3"
          title={recovery("denied", { section: t("uncertainReviewTitle") })}
        />
      )}

      {!accessDenied && !list.data && !listFailed && (
        <StatePanel kind="loading" title={t("uncertainReviewLoading")} />
      )}

      {listFailed && (
        <InlineNotice
          tone="error"
          announcement="alert"
          action={
            <Button
              size="compact"
              disabled={list.isFetching || refreshing || busy}
              onClick={() => void handleManualRefresh()}
            >
              {needsRefresh
                ? t("uncertainReviewRefresh")
                : t("uncertainReviewRetry")}
            </Button>
          }
        >
          {needsRefresh
            ? t("uncertainReviewRefreshFailed")
            : t("uncertainReviewFailed")}
        </InlineNotice>
      )}

      {!accessDenied && list.data && total > items.length && (
        <InlineNotice tone="info">
          {t("uncertainReviewShowingLatest", {
            shown: items.length,
            total,
          })}
        </InlineNotice>
      )}

      {!accessDenied && list.data && items.length === 0 && !listFailed && (
        <StatePanel kind="empty" title={t("uncertainReviewEmpty")} />
      )}

      {!accessDenied && list.data && items.length > 0 && (
        <ul className="divide-y divide-slate-200 rounded-lg border border-slate-200 bg-white">
          {items.map((row) => {
            const rowLabelId = `${listIdPrefix}-${row.id}`;
            const eventTitle = formatEventTitle(row.event);
            const categoryLabel = formatCategoryLabel(row);
            const attemptTime = row.attemptStartedAt ?? row.createdAt;
            const rowMarking = ackTarget === row.id;
            return (
              <li
                key={row.id}
                className="flex flex-wrap items-center justify-between gap-3 px-4 py-3"
              >
                <div
                  id={rowLabelId}
                  className="min-w-0 flex-[1_1_16rem] space-y-1"
                >
                  <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
                    <p className="text-sm font-semibold text-slate-900">
                      {eventTitle}
                    </p>
                    <span className="text-xs text-slate-600">
                      {categoryLabel}
                    </span>
                  </div>
                  <p className="text-sm text-slate-800 break-all">
                    {t("uncertainReviewRecipient", {
                      recipient: row.recipient,
                    })}
                  </p>
                  <p className="text-xs text-slate-600 tabular-nums">
                    {t("uncertainReviewAttemptedAt", {
                      time: format.dateTime(attemptTime, {
                        dateStyle: "short",
                        timeStyle: "medium",
                      }),
                    })}{" "}
                    · {formatOutcomeStatus(row.status)}
                  </p>
                </div>
                <Button
                  size="compact"
                  variant="secondary"
                  aria-describedby={rowLabelId}
                  disabled={!canAct}
                  onClick={() => void acknowledge([row.id], row.id)}
                >
                  {rowMarking ? t("markingReviewed") : t("markReviewed")}
                </Button>
              </li>
            );
          })}
        </ul>
      )}

      {ackErrorId !== null && (
        <StatusToast key={ackErrorId} tone="error" announcement="alert">
          {t("uncertainReviewAckFailed")}
        </StatusToast>
      )}
    </Modal>
  );
}
