"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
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
  const { open: openActionReview, alertActive } = actionReview;
  const [suspendRefreshing, setSuspendRefreshing] = useState(false);
  const [suspendRefreshFailed, setSuspendRefreshFailed] = useState(false);
  const suspendRefreshFailedRef = useRef(false);
  const suspendRefreshInFlight = useRef(false);
  const suspendSubmitting = useRef(false);
  const suspendPromptInFlight = useRef(false);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const refreshUsers = useCallback(
    () =>
      settleRefreshes([
        () => invalidateAndReport(utils.admin.accounts),
        () => invalidateAndReport(utils.admin.appeals),
        ...(utils.admin.navQueueCounts
          ? [() => invalidateAndReport(utils.admin.navQueueCounts)]
          : []),
        ...(utils.admin.activitySummary
          ? [() => invalidateAndReport(utils.admin.activitySummary)]
          : []),
      ]),
    [utils],
  );

  const refreshSuspended = useCallback(async () => {
    if (suspendRefreshInFlight.current) return false;
    suspendRefreshInFlight.current = true;
    if (mounted.current) setSuspendRefreshing(true);
    try {
      await refreshUsers();
      suspendRefreshFailedRef.current = false;
      if (mounted.current) setSuspendRefreshFailed(false);
      return true;
    } catch {
      suspendRefreshFailedRef.current = true;
      if (mounted.current) setSuspendRefreshFailed(true);
      return false;
    } finally {
      suspendRefreshInFlight.current = false;
      if (mounted.current) setSuspendRefreshing(false);
    }
  }, [refreshUsers]);

  const suspendUser = api.admin.suspendUser.useMutation({
    onSuccess: refreshSuspended,
    onSettled: () => {
      suspendSubmitting.current = false;
    },
  });
  const reinstateUser = api.admin.reinstateUser.useMutation();
  const { mutate: suspendMutate, isPending: suspendIsPending } = suspendUser;
  const { mutateAsync: reinstateMutateAsync, reset: reinstateReset } =
    reinstateUser;

  const latestMutationsRef = useRef({
    suspendError: suspendUser.error,
    suspendReset: suspendUser.reset,
    reinstateError: reinstateUser.error,
    reinstateReset: reinstateUser.reset,
  });
  useLayoutEffect(() => {
    latestMutationsRef.current = {
      suspendError: suspendUser.error,
      suspendReset: suspendUser.reset,
      reinstateError: reinstateUser.error,
      reinstateReset: reinstateUser.reset,
    };
  });

  const recoverUsersRefresh = useCallback(async () => {
    const ok = await refreshSuspended();
    if (ok && mounted.current) {
      const latest = latestMutationsRef.current;
      if (latest.suspendError?.data?.code === "CONFLICT") {
        latest.suspendReset?.();
      }
      if (latest.reinstateError?.data?.code === "CONFLICT") {
        latest.reinstateReset?.();
      }
    }
  }, [refreshSuspended]);

  const suspensionApprovalId =
    queuedApprovalId(suspendUser.error) ??
    (!alertActive ? queuedApprovalId(reinstateUser.error) : undefined);

  const openReinstateReview = useCallback(
    (userId: string, expectedProfileVersion: number | null) => {
      if (suspendRefreshInFlight.current || suspendRefreshFailedRef.current)
        return;
      reinstateReset?.();
      openActionReview({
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
          reinstateMutateAsync({
            userId,
            reason,
            ...(typeof expectedProfileVersion === "number"
              ? { expectedProfileVersion }
              : {}),
          }),
        refresh: refreshUsers,
      });
    },
    [
      openActionReview,
      reinstateReset,
      reinstateMutateAsync,
      refreshUsers,
      isAdminTier,
      t,
    ],
  );

  const requestSuspend = useCallback(
    async (userId: string, expectedProfileVersion: number | null) => {
      if (
        suspendPromptInFlight.current ||
        suspendSubmitting.current ||
        suspendIsPending ||
        suspendRefreshInFlight.current ||
        suspendRefreshFailedRef.current
      )
        return;
      suspendPromptInFlight.current = true;
      let reason: string | null;
      try {
        // Capture target identity and version before opening the dialog so a
        // background refetch cannot silently bump expectedProfileVersion.
        reason = await promptText({
          title: t("admin.users.suspendTitle"),
          reasonLabel: t("admin.users.suspendPrompt"),
          confirmLabel: t("admin.users.suspend"),
          cancelLabel: t("common.cancel"),
          danger: true,
          required: true,
          confirmDelayMs: INTERVENTION_REVIEW_DELAY_MS,
        });
      } finally {
        suspendPromptInFlight.current = false;
      }
      if (
        !mounted.current ||
        reason === null ||
        suspendSubmitting.current ||
        suspendRefreshInFlight.current ||
        suspendRefreshFailedRef.current
      )
        return;
      const trimmed = reason.trim();
      if (!trimmed) return;
      suspendSubmitting.current = true;
      suspendMutate({
        userId,
        reason: trimmed,
        ...(typeof expectedProfileVersion === "number"
          ? { expectedProfileVersion }
          : {}),
      });
    },
    [promptText, suspendIsPending, suspendMutate, t],
  );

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
