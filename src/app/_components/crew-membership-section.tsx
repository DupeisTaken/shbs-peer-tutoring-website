"use client";

import {
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { QueryClientContext } from "@tanstack/react-query";
import { useFormatter, useTranslations } from "next-intl";

import { api, type RouterOutputs } from "~/trpc/react";
import { invalidateAndReport } from "~/lib/invalidate-refresh";
import { trpcProcedureKey, trpcQueryKey } from "~/lib/trpc-query-key";
import { useActionReview } from "~/app/_components/ui/action-review";
import { Button } from "~/app/_components/ui/button";
import { StatePanel } from "~/app/_components/ui/patterns";
import { QueryFeedback } from "~/app/_components/ui/query-feedback";
import { StatusToast } from "~/app/_components/ui/top-toast";
import { AcademicError } from "~/app/_components/academic-error";
import { useSafeLocale } from "~/app/_components/use-safe-locale";
import { useSessionAccessDenied } from "~/app/_components/session-view-state";
import { localizeClientError } from "~/lib/account-error-message";
import { formatClientError } from "~/lib/client-error-message";

/**
 * Self-service Crew membership controls (opt-out with 3-second named review,
 * pending-request recall, and reentry). Mounted inside unified AccountSettings
 * Access tab alongside TutorMembershipSection when the signed-in account has
 * Crew membership and the CREW feature is enabled.
 */
export function CrewMembershipSection({
  hidden = false,
}: {
  hidden?: boolean;
}) {
  const programFormat = useFormatter();
  const locale = useSafeLocale();
  const t = useTranslations();
  const recovery = useTranslations("participantRecovery");
  const fieldId = useId();
  const utils = api.useUtils();
  const queryClient = useContext(QueryClientContext);

  const [accessDenied, setAccessDenied] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const retryRef = useRef(false);
  const membershipAdmission = useRef(false);
  const [optOutReason, setOptOutReason] = useState("");
  const [recallSaved, setRecallSaved] = useState(false);
  const [reentrySaved, setReentrySaved] = useState(false);
  const optOutReview = useActionReview();
  const optOutKey = "crew-membership:opt-out";

  const myStatus = api.crew.myStatus.useQuery(undefined, {
    enabled: !accessDenied,
  });

  const denied = useSessionAccessDenied({
    ...myStatus,
    queryKey: trpcQueryKey(api.crew.myStatus, ["crew", "myStatus"]),
    denialKey: "crew-membership-status",
  });
  if (accessDenied !== denied) setAccessDenied(denied);

  const evictMembershipCaches = useCallback(() => {
    if (!queryClient) return;
    queryClient.removeQueries({
      queryKey: trpcProcedureKey(api.crew.myStatus, ["crew", "myStatus"]),
      exact: false,
    });
  }, [queryClient]);

  const { revoke: revokeOptOutReview } = optOutReview;
  const denialEvicted = useRef(false);
  useEffect(() => {
    if (!denied) {
      denialEvicted.current = false;
      return;
    }
    if (!denialEvicted.current) {
      denialEvicted.current = true;
      evictMembershipCaches();
    }
    revokeOptOutReview();
  }, [denied, evictMembershipCaches, revokeOptOutReview]);

  const retryReads = () => {
    if (retryRef.current) return;
    retryRef.current = true;
    setRetrying(true);
    void Promise.resolve(myStatus.refetch())
      .then((result) => {
        const code = (
          result?.error as { data?: { code?: string } } | null | undefined
        )?.data?.code;
        if (
          code === "FORBIDDEN" ||
          code === "UNAUTHORIZED" ||
          (denied && (result?.data === undefined || Boolean(result?.error)))
        ) {
          evictMembershipCaches();
        }
      })
      .catch(() => {
        if (denied) evictMembershipCaches();
      })
      .finally(() => {
        retryRef.current = false;
        setRetrying(false);
      });
  };

  const refetchStatus = () => utils.crew.myStatus.invalidate();
  const optOut = api.crew.requestOptOut.useMutation();
  const recall = api.crew.recallOptOut.useMutation({
    onSuccess: async () => {
      setRecallSaved(true);
      await refetchStatus();
    },
    onSettled: () => {
      membershipAdmission.current = false;
    },
  });
  const reentry = api.crew.requestReentry.useMutation({
    onSuccess: async () => {
      setReentrySaved(true);
      await refetchStatus();
    },
    onSettled: () => {
      membershipAdmission.current = false;
    },
  });

  const status = myStatus.data?.status ?? null;
  const pending = myStatus.data?.pendingRequest ?? null;
  const busy =
    optOut.isPending ||
    recall.isPending ||
    reentry.isPending ||
    optOutReview.busy;
  const optOutAllowed =
    !denied &&
    myStatus.data !== undefined &&
    status === "ACTIVE" &&
    !pending &&
    !myStatus.error &&
    !myStatus.isError &&
    !busy;
  const optOutAllowedNow = useRef(false);
  useLayoutEffect(() => {
    optOutAllowedNow.current = optOutAllowed;
  }, [optOutAllowed]);

  const hadOptOutDialog = useRef(false);
  const resetOptOut = optOut.reset;
  useEffect(() => {
    const isOpen = Boolean(optOutReview.dialog);
    if (hadOptOutDialog.current && !isOpen) {
      resetOptOut?.();
    }
    hadOptOutDialog.current = isOpen;
  }, [optOutReview.dialog, resetOptOut]);

  const optOutBlocked = !optOutAllowed || optOutReview.blocked(optOutKey);

  const reviewOptOut = () => {
    if (optOutBlocked || !optOutAllowedNow.current) return;
    const reason = optOutReason.trim();
    const cooldownDays = myStatus.data?.optOutCooldownDays;
    optOutReview.open({
      key: optOutKey,
      title: t("crew.patrol.optOut.request"),
      description:
        cooldownDays !== undefined
          ? t("tutor.settings.optOutReviewHelpWithCooldown", {
              days: cooldownDays,
            })
          : t("tutor.settings.optOutReviewHelp"),
      confirmLabel: t("crew.patrol.optOut.submit"),
      confirmVariant: "danger",
      confirmDelayMs: 3_000,
      successMessage: t("tutor.settings.optOutSubmitted"),
      details: reason ? (
        <div className="space-y-1">
          <p className="label">{t("crew.patrol.optOut.reasonLabel")}</p>
          <p className="text-sm wrap-anywhere whitespace-pre-wrap">{reason}</p>
        </div>
      ) : undefined,
      commit: () => {
        if (!optOutAllowedNow.current)
          throw new Error(t("participantRecovery.loadFailed"));
        return optOut.mutateAsync({ reason: reason || undefined });
      },
      refresh: () => invalidateAndReport(utils.crew.myStatus),
      renderResult: (result) => {
        const request = result as
          | RouterOutputs["crew"]["requestOptOut"]
          | undefined;
        return (
          <p>
            {request?.eligibleAt && request.cooldownActive !== false
              ? t("tutor.settings.optOutPending", {
                  date: programFormat.dateTime(new Date(request.eligibleAt), {
                    dateStyle: "medium",
                  }),
                })
              : t("crew.patrol.optOut.pending")}
          </p>
        );
      },
      repeatAfterRefresh: true,
    });
  };

  return (
    <>
      <div hidden={hidden} aria-hidden={hidden || undefined}>
        <section
          id="crew-membership"
          tabIndex={-1}
          data-tone={status === "ACTIVE" || status === "OPTED_OUT" ? "warning" : undefined}
          className={`card scroll-mt-6 space-y-4 p-5 sm:p-6 ${
            status === "ACTIVE" || status === "OPTED_OUT"
              ? "warning-surface"
              : ""
          }`}
          aria-labelledby={`${fieldId}-heading`}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 id={`${fieldId}-heading`} className="section-title">
              {t("crew.patrol.membership.title")}
            </h2>
            {!denied && status && (
              <span
                className={
                  status === "ACTIVE"
                    ? "badge-green"
                    : status === "OPTED_OUT"
                      ? "badge-amber"
                      : "badge-slate"
                }
              >
                {t(
                  status === "ACTIVE"
                    ? "crew.patrol.membership.statusActive"
                    : status === "OPTED_OUT"
                      ? "crew.patrol.membership.statusOptedOut"
                      : "crew.patrol.membership.statusInactive",
                )}
              </span>
            )}
          </div>

          {denied ? (
            <StatePanel
              kind="denied"
              title={recovery("accessDenied")}
              action={
                <Button
                  size="compact"
                  disabled={retrying || myStatus.isFetching}
                  onClick={retryReads}
                >
                  {recovery("retry")}
                </Button>
              }
            >
              {recovery("accessDeniedHelp")}
            </StatePanel>
          ) : (
            <>
              <QueryFeedback
                hasData={myStatus.data !== undefined}
                loading={myStatus.isLoading}
                error={Boolean(myStatus.error)}
                retrying={retrying || myStatus.isFetching}
                loadingTitle={recovery("loading")}
                errorTitle={recovery(
                  myStatus.data !== undefined ? "refreshFailed" : "loadFailed",
                )}
                retryLabel={recovery("retry")}
                onRetry={retryReads}
              />

              {status === "ACTIVE" && (
                <div className="space-y-3">
                  {pending?.kind === "OPT_OUT" ? (
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <p className="text-sm text-slate-700">
                        {pending.eligibleAt && pending.cooldownActive !== false
                          ? t("tutor.settings.optOutPending", {
                              date: programFormat.dateTime(
                                new Date(pending.eligibleAt),
                                { dateStyle: "medium" },
                              ),
                            })
                          : t("crew.patrol.optOut.pending")}
                      </p>
                      <Button
                        variant="secondary"
                        size="compact"
                        disabled={busy || Boolean(myStatus.error)}
                        onClick={() => {
                          if (
                            membershipAdmission.current ||
                            busy ||
                            myStatus.error
                          )
                            return;
                          membershipAdmission.current = true;
                          recall.mutate();
                        }}
                      >
                        {t("crew.patrol.optOut.recall")}
                      </Button>
                    </div>
                  ) : (
                    <div className="space-y-3">
                      <label
                        className="block text-sm font-medium text-slate-700"
                        htmlFor={`${fieldId}-reason`}
                      >
                        {t("crew.patrol.optOut.reasonLabel")}
                      </label>
                      <textarea
                        id={`${fieldId}-reason`}
                        disabled={optOutBlocked}
                        value={optOutReason}
                        onChange={(e) => setOptOutReason(e.target.value)}
                        placeholder={t("crew.patrol.optOut.reason")}
                        rows={2}
                        maxLength={500}
                        className="textarea"
                      />
                      <div>
                        <Button
                          variant="danger"
                          size="compact"
                          disabled={optOutBlocked}
                          onClick={reviewOptOut}
                        >
                          {t("crew.patrol.optOut.request")}
                        </Button>
                      </div>
                    </div>
                  )}
                </div>
              )}

              {status === "OPTED_OUT" && (
                <div className="space-y-3">
                  <p className="text-sm text-slate-700">
                    {t("crew.patrol.optedOut.body")}
                  </p>
                  {pending?.kind === "REENTRY" ? (
                    <p className="text-sm font-medium text-slate-800">
                      {t("crew.patrol.reentry.pending")}
                    </p>
                  ) : (
                    <div>
                      <Button
                        variant="primary"
                        size="compact"
                        disabled={busy || Boolean(myStatus.error)}
                        onClick={() => {
                          if (
                            membershipAdmission.current ||
                            busy ||
                            myStatus.error
                          )
                            return;
                          membershipAdmission.current = true;
                          reentry.mutate();
                        }}
                      >
                        {t("crew.patrol.reentry.request")}
                      </Button>
                    </div>
                  )}
                </div>
              )}

              {status === "INACTIVE" && (
                <p className="text-sm text-slate-700">
                  {t("crew.patrol.inactive.body")}
                </p>
              )}
            </>
          )}
        </section>
      </div>

      {recallSaved && (
        <StatusToast
          tone="success"
          announcement="status"
          onDismiss={() => setRecallSaved(false)}
        >
          {t("workflows.saved")}
        </StatusToast>
      )}
      {reentrySaved && (
        <StatusToast
          tone="success"
          announcement="status"
          onDismiss={() => setReentrySaved(false)}
        >
          {t("crew.patrol.reentry.pending")}
        </StatusToast>
      )}
      {optOut.error && !optOutReview.dialog && (
        <StatusToast
          tone="error"
          announcement="alert"
          onDismiss={() => optOut.reset?.()}
        >
          {localizeClientError(
            optOut.error,
            locale,
            formatClientError(optOut.error, t),
          )}
        </StatusToast>
      )}
      {recall.error && (
        <StatusToast
          tone="error"
          announcement="alert"
          onDismiss={() => recall.reset?.()}
        >
          {localizeClientError(
            recall.error,
            locale,
            formatClientError(recall.error, t),
          )}
        </StatusToast>
      )}
      {reentry.error && (
        <StatusToast
          key={reentry.error.message}
          tone="error"
          announcement="alert"
          autoDismiss={reentry.error.message !== "ACADEMIC_CONFIRMATION_REQUIRED"}
          onDismiss={() => reentry.reset?.()}
        >
          <AcademicError message={reentry.error.message} selfService />
        </StatusToast>
      )}
      {!denied && optOutReview.dialog}
    </>
  );
}
