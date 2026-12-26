"use client";

import { useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { api } from "~/trpc/react";
import type { useActionReview } from "~/app/_components/ui/action-review";
import type { useDialog } from "~/app/_components/confirm-dialog";
import { INTERVENTION_REVIEW_DELAY_MS } from "~/lib/confirmation-timing";
import { queuedApprovalId } from "~/lib/approval-outcome";
import { invalidateAndReport } from "~/lib/invalidate-refresh";
import { settleRefreshes } from "~/lib/settle-refreshes";

/** Owns suspension/reinstatement mutation admission and refresh recovery,
 * kept strictly independent from appeal admission state. */
export function useUserSuspension({
  actionReview,
  promptText,
  isAdminTier,
}: {
  actionReview: ReturnType<typeof useActionReview>;
  promptText: ReturnType<typeof useDialog>["promptText"];
  isAdminTier: boolean;
}) {
  const t = useTranslations();
  const utils = api.useUtils();
  const [suspendRefreshing, setSuspendRefreshing] = useState(false);
  const [suspendRefreshFailed, setSuspendRefreshFailed] = useState(false);
  const suspendRefreshFailedRef = useRef(false);
  const suspendRefreshInFlight = useRef(false);
  const suspendSubmitting = useRef(false);

  const refreshUsers = () =>
    settleRefreshes([
      () => invalidateAndReport(utils.admin.accounts),
      () => invalidateAndReport(utils.admin.appeals),
      ...(utils.admin.navQueueCounts
        ? [() => invalidateAndReport(utils.admin.navQueueCounts)]
        : []),
      ...(utils.admin.activitySummary
        ? [() => invalidateAndReport(utils.admin.activitySummary)]
        : []),
    ]);

  const refreshSuspended = async () => {
    if (suspendRefreshInFlight.current) return false;
    suspendRefreshInFlight.current = true;
    setSuspendRefreshing(true);
    try {
      await refreshUsers();
      suspendRefreshFailedRef.current = false;
      setSuspendRefreshFailed(false);
      return true;
    } catch {
      suspendRefreshFailedRef.current = true;
      setSuspendRefreshFailed(true);
      return false;
    } finally {
      suspendRefreshInFlight.current = false;
      setSuspendRefreshing(false);
    }
  };

  const suspendUser = api.admin.suspendUser.useMutation({
    onSuccess: refreshSuspended,
    onSettled: () => {
      suspendSubmitting.current = false;
    },
  });
  const reinstateUser = api.admin.reinstateUser.useMutation();

  const recoverUsersRefresh = async () => {
    const ok = await refreshSuspended();
    if (ok) {
      if (suspendUser.error?.data?.code === "CONFLICT") {
        suspendUser.reset?.();
      }
      if (reinstateUser.error?.data?.code === "CONFLICT") {
        reinstateUser.reset?.();
      }
    }
  };

  const suspensionApprovalId =
    queuedApprovalId(suspendUser.error) ??
    (!actionReview.alertActive
      ? queuedApprovalId(reinstateUser.error)
      : undefined);

  const openReinstateReview = (
    userId: string,
    expectedProfileVersion: number | null,
  ) => {
    if (suspendRefreshInFlight.current || suspendRefreshFailedRef.current)
      return;
    reinstateUser.reset?.();
    actionReview.open({
      key: `reinstate:${userId}`,
      title: t("admin.interventions.confirmReinstateUserTitle"),
      description: t("admin.interventions.confirmReinstateUser"),
      confirmLabel: isAdminTier
        ? t("admin.users.reinstate")
        : t("approvals.requestAdmin"),
      confirmVariant: "primary",
      tone: "warning",
      confirmDelayMs: INTERVENTION_REVIEW_DELAY_MS,
      reason: {
        label: t("actionReview.reasonLabel"),
        placeholder: t("actionReview.reasonPlaceholder"),
        required: true,
      },
      approvalId: queuedApprovalId,
      repeatAfterRefresh: true,
      commit: (reason) =>
        reinstateUser.mutateAsync({
          userId,
          reason,
          ...(typeof expectedProfileVersion === "number"
            ? { expectedProfileVersion }
            : {}),
        }),
      refresh: refreshUsers,
    });
  };

  const requestSuspend = async (
    userId: string,
    expectedProfileVersion: number | null,
  ) => {
    if (
      suspendSubmitting.current ||
      suspendUser.isPending ||
      suspendRefreshInFlight.current ||
      suspendRefreshFailedRef.current
    )
      return;
    // Capture target identity and version before opening the dialog so a
    // background refetch cannot silently bump expectedProfileVersion.
    const reason = await promptText({
      title: t("admin.users.suspendTitle"),
      reasonLabel: t("admin.users.suspendPrompt"),
      confirmLabel: t("admin.users.suspend"),
      cancelLabel: t("common.cancel"),
      danger: true,
      required: true,
      confirmDelayMs: INTERVENTION_REVIEW_DELAY_MS,
    });
    if (
      reason === null ||
      suspendSubmitting.current ||
      suspendRefreshInFlight.current ||
      suspendRefreshFailedRef.current
    )
      return;
    const trimmed = reason.trim();
    if (!trimmed) return;
    suspendSubmitting.current = true;
    suspendUser.mutate({
      userId,
      reason: trimmed,
      ...(typeof expectedProfileVersion === "number"
        ? { expectedProfileVersion }
        : {}),
    });
  };

  return {
    suspendUser,
    reinstateUser,
    suspendRefreshing,
    suspendRefreshFailed,
    suspensionApprovalId,
    recoverUsersRefresh,
    openReinstateReview,
    requestSuspend,
  };
}
