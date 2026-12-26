"use client";

import { useTranslations } from "next-intl";
import { Button } from "~/app/_components/ui/button";
import { InlineNotice } from "~/app/_components/ui/patterns";
import { QueuedApprovalNotice } from "~/app/_components/queued-approval-notice";
import { queuedApprovalId } from "~/lib/approval-outcome";
import type { ClientErrorLike } from "~/lib/client-error-message";
import type { useUserSuspension } from "./use-user-suspension";

export function SuspensionNotices({
  suspension,
  actionReviewAlertActive,
  accountsFetching,
  localizeError,
}: {
  suspension: ReturnType<typeof useUserSuspension>;
  actionReviewAlertActive: boolean;
  accountsFetching: boolean;
  localizeError: (err: ClientErrorLike) => string;
}) {
  const t = useTranslations();
  const {
    suspendUser,
    reinstateUser,
    suspendRefreshing,
    suspendRefreshFailed,
    suspensionApprovalId,
    recoverUsersRefresh,
  } = suspension;

  return (
    <>
      {suspensionApprovalId && (
        <QueuedApprovalNotice approvalId={suspensionApprovalId} />
      )}
      {!suspendRefreshFailed &&
        suspendUser.error &&
        !queuedApprovalId(suspendUser.error) && (
          <InlineNotice
            tone="error"
            announcement="alert"
            action={
              suspendUser.error.data?.code === "CONFLICT" ? (
                <Button
                  size="compact"
                  disabled={suspendRefreshing || accountsFetching}
                  onClick={() => void recoverUsersRefresh()}
                >
                  {t("actionReview.retry")}
                </Button>
              ) : undefined
            }
          >
            {localizeError(suspendUser.error)}
          </InlineNotice>
        )}
      {!suspendRefreshFailed &&
        !actionReviewAlertActive &&
        reinstateUser.error &&
        !queuedApprovalId(reinstateUser.error) &&
        reinstateUser.error.data?.code === "CONFLICT" && (
          <InlineNotice
            tone="error"
            announcement="alert"
            action={
              <Button
                size="compact"
                disabled={suspendRefreshing || accountsFetching}
                onClick={() => void recoverUsersRefresh()}
              >
                {t("actionReview.retry")}
              </Button>
            }
          >
            {localizeError(reinstateUser.error)}
          </InlineNotice>
        )}
      {suspendRefreshFailed && (
        <InlineNotice
          tone="warning"
          announcement="alert"
          action={
            <Button
              size="compact"
              disabled={suspendRefreshing}
              onClick={() => void recoverUsersRefresh()}
            >
              {t("managementRecovery.retry", {
                section: t("admin.users.title"),
              })}
            </Button>
          }
        >
          {t("managementRecovery.refreshFailed", {
            section: t("admin.users.title"),
          })}
        </InlineNotice>
      )}
    </>
  );
}
