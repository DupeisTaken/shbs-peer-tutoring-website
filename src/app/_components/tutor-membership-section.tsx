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
import { settleRefreshes } from "~/lib/settle-refreshes";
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
 * Self-service Tutor membership controls (opt-out with 3-second named review,
 * pending-request recall, and reentry). Mounted inside unified AccountSettings
 * only when the signed-in account has an eligible linked Tutor record.
 */
export function TutorMembershipSection({
  hidden = false,
}: {
  hidden?: boolean;
}) {
  const programFormat = useFormatter();
  const locale = useSafeLocale();
  const t = useTranslations();
  const recovery = useTranslations("participantRecovery");
  const optOutFieldId = useId();
  const utils = api.useUtils();
  const queryClient = useContext(QueryClientContext);

  const [accessDenied, setAccessDenied] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const retryRef = useRef(false);
  const membershipAdmission = useRef(false);
  const [optOutReason, setOptOutReason] = useState("");
  const optOutReview = useActionReview();

  const me = api.tutor.me.useQuery(undefined, { enabled: !accessDenied });
  const statusReq = api.tutor.myStatusRequest.useQuery(undefined, {
    enabled: !accessDenied,
  });

  const denied = useSessionAccessDenied(
    {
      ...me,
      queryKey: trpcQueryKey(api.tutor.me, ["tutor", "me"]),
      denialKey: "tutor-membership-me",
    },
    {
      ...statusReq,
      queryKey: trpcQueryKey(api.tutor.myStatusRequest, [
        "tutor",
        "myStatusRequest",
      ]),
      denialKey: "tutor-membership-status-request",
    },
  );
  if (accessDenied !== denied) setAccessDenied(denied);

  const evictMembershipCaches = useCallback(() => {
    if (!queryClient) return;
    queryClient.removeQueries({
      queryKey: trpcProcedureKey(api.tutor.me, ["tutor", "me"]),
      exact: false,
    });
    queryClient.removeQueries({
      queryKey: trpcProcedureKey(api.tutor.myStatusRequest, [
        "tutor",
        "myStatusRequest",
      ]),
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
    const settleRefetch = <T,>(
      fn: (() => T) | undefined,
    ): Promise<Awaited<T> | undefined> => {
      try {
        return Promise.resolve(fn?.());
      } catch (error) {
        return Promise.reject(
          error instanceof Error ? error : new Error(String(error)),
        );
      }
    };
    void Promise.allSettled([
      settleRefetch(me.refetch),
      settleRefetch(statusReq.refetch),
    ])
      .then((results) => {
        const isAccessDenialCode = (error: unknown) => {
          const code = (error as { data?: { code?: string } } | undefined)?.data
            ?.code;
          return code === "FORBIDDEN" || code === "UNAUTHORIZED";
        };
        const hasAccessDenial = results.some((settled) =>
          settled.status === "rejected"
            ? isAccessDenialCode(settled.reason)
            : isAccessDenialCode(settled.value?.error),
        );
        if (
          hasAccessDenial ||
          (denied &&
            results.some(
              (settled) =>
                settled.status === "rejected" ||
                settled.value?.data === undefined ||
                Boolean(settled.value?.error),
            ))
        ) {
          evictMembershipCaches();
        }
      })
      .finally(() => {
        retryRef.current = false;
        setRetrying(false);
      });
  };

  const refreshMembership = async () => {
    await Promise.all([
      utils.tutor.me.invalidate(),
      utils.tutor.myStatusRequest.invalidate(),
    ]);
  };

  const [recallSaved, setRecallSaved] = useState(false);
  const [reentrySaved, setReentrySaved] = useState(false);
  // The review owns synchronization: an accepted request must never become a
  // retryable write merely because the following membership reads fail.
  const optOut = api.tutor.requestOptOut.useMutation();
  const reentry = api.tutor.requestReentry.useMutation({
    onSuccess: async () => {
      setReentrySaved(true);
      await refreshMembership();
    },
    onSettled: () => {
      membershipAdmission.current = false;
    },
  });
  const recall = api.tutor.recallStatusRequest.useMutation({
    onSuccess: async () => {
      setRecallSaved(true);
      await refreshMembership();
    },
    onSettled: () => {
      membershipAdmission.current = false;
    },
  });

  const optOutKey = `tutor-membership:${me.data?.id ?? "unknown"}:opt-out`;
  const membershipBusy =
    optOut.isPending || reentry.isPending || recall.isPending;
  const membershipBlocked =
    denied ||
    membershipBusy ||
    optOutReview.blocked(optOutKey) ||
    !!me.error ||
    !!statusReq.error ||
    !me.data ||
    statusReq.data === undefined;

  const optOutAllowedNow = useRef(false);
  const membershipIdentity = me.data?.id;
  const membershipIdentityNow = useRef(membershipIdentity);
  const optOutAllowed =
    !denied &&
    !membershipBusy &&
    !me.error &&
    !statusReq.error &&
    !me.isFetching &&
    !statusReq.isFetching &&
    me.data?.status === "ACTIVE" &&
    statusReq.data === null;
  useLayoutEffect(() => {
    // Retained review callbacks read the latest committed authorization before
    // browser interaction; an abandoned render must not change their admission.
    membershipIdentityNow.current = membershipIdentity;
    optOutAllowedNow.current = optOutAllowed;
  }, [membershipIdentity, optOutAllowed]);

  const reviewOptOut = () => {
    if (
      membershipBlocked ||
      membershipAdmission.current ||
      !optOutAllowedNow.current
    )
      return;
    const tutor = me.data;
    if (!tutor) return;
    const reason = optOutReason.trim();
    const cooldownDays = tutor.optOutCooldownDays;
    optOutReview.open({
      key: optOutKey,
      title: t("tutor.settings.optOutBtn"),
      description:
        cooldownDays !== undefined
          ? t("tutor.settings.optOutReviewHelpWithCooldown", {
              days: cooldownDays,
            })
          : t("tutor.settings.optOutReviewHelp"),
      confirmLabel: t("tutor.settings.optOutBtn"),
      confirmVariant: "danger",
      confirmDelayMs: 3_000,
      successMessage: t("tutor.settings.optOutSubmitted"),
      details: (
        <div className="space-y-1">
          <p className="font-medium text-slate-900">{tutor.englishName}</p>
          {reason && (
            <>
              <p className="label">{t("tutor.settings.optOutReasonLabel")}</p>
              <p className="text-sm wrap-anywhere whitespace-pre-wrap">
                {reason}
              </p>
            </>
          )}
        </div>
      ),
      // The opening captures the reviewed reason, while final admission uses
      // current reads so a status/error change cannot submit a stale review.
      commit: async () => {
        if (
          !optOutAllowedNow.current ||
          membershipIdentityNow.current !== tutor.id ||
          membershipAdmission.current
        )
          throw new Error(recovery("loadFailed"));
        membershipAdmission.current = true;
        try {
          return await optOut.mutateAsync({ reason: reason || undefined });
        } finally {
          membershipAdmission.current = false;
        }
      },
      refresh: () =>
        settleRefreshes([
          () => invalidateAndReport(utils.tutor.me),
          () => invalidateAndReport(utils.tutor.myStatusRequest),
        ]),
      renderResult: (result) => {
        const request = result as RouterOutputs["tutor"]["requestOptOut"];
        return (
          <p>
            {request.eligibleAt && request.cooldownActive !== false
              ? t("tutor.settings.optOutPending", {
                  date: programFormat.dateTime(new Date(request.eligibleAt), {
                    dateStyle: "medium",
                  }),
                })
              : t("tutor.settings.optOutPendingNoDate")}
          </p>
        );
      },
      // A fresh request may be meaningful after the existing recall flow.
      repeatAfterRefresh: true,
    });
  };

  const showWarningSurface =
    !denied && !statusReq.data && me.data?.status === "ACTIVE";

  return (
    <>
      <section
        id="tutor-membership"
        hidden={hidden}
        data-tone={showWarningSurface ? "warning" : undefined}
        className={`card scroll-mt-24 space-y-3 p-4 sm:p-5 ${showWarningSurface ? "warning-surface" : ""}`}
      >
        <h2 className="section-title">
          {t("tutor.settings.membershipHeading")}
        </h2>
        {denied ? (
          <StatePanel
            kind="denied"
            title={recovery("accessDenied")}
            action={
              <Button
                disabled={retrying || me.isFetching || statusReq.isFetching}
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
              hasData={!!me.data && statusReq.data !== undefined}
              loading={!me.data || statusReq.data === undefined}
              error={!!me.error || !!statusReq.error}
              retrying={me.isFetching || statusReq.isFetching}
              loadingTitle={recovery("loading")}
              errorTitle={recovery("loadFailed")}
              retryLabel={recovery("retry")}
              onRetry={() => {
                if (me.error) void me.refetch();
                if (statusReq.error) void statusReq.refetch();
              }}
            />

            {statusReq.data === undefined || !me.data ? null : statusReq.data ? (
              // There's an open request — show its state + a recall control.
              <div className="space-y-3">
                <p className="text-sm text-slate-700">
                  {statusReq.data.kind === "OPT_OUT"
                    ? statusReq.data.eligibleAt &&
                      statusReq.data.cooldownActive !== false
                      ? t("tutor.settings.optOutPending", {
                          date: programFormat.dateTime(
                            new Date(statusReq.data.eligibleAt),
                            { dateStyle: "medium" },
                          ),
                        })
                      : t("tutor.settings.optOutPendingNoDate")
                    : t("tutor.settings.reentryPending")}
                </p>
                <button
                  type="button"
                  className="btn-secondary control-standard"
                  disabled={membershipBlocked}
                  onClick={() => {
                    if (
                      membershipBlocked ||
                      membershipAdmission.current ||
                      !statusReq.data
                    )
                      return;
                    membershipAdmission.current = true;
                    recall.mutate({ requestId: statusReq.data.id });
                  }}
                >
                  {t("tutor.settings.recall")}
                </button>
              </div>
            ) : me.data.status === "ACTIVE" ? (
              // Active tutor — offer opt-out (with optional reason).
              <div className="space-y-3">
                <p
                  id={`${optOutFieldId}-help`}
                  className="muted max-w-prose text-sm"
                >
                  {me.data.optOutCooldownDays !== undefined
                    ? t("tutor.settings.optOutHelpWithCooldown", {
                        days: me.data.optOutCooldownDays,
                      })
                    : t("tutor.settings.optOutHelp")}
                </p>
                <label
                  className="block max-w-xl space-y-1"
                  htmlFor={`${optOutFieldId}-reason`}
                >
                  <span className="label">
                    {t("tutor.settings.optOutReasonLabel")}
                  </span>
                  <textarea
                    id={`${optOutFieldId}-reason`}
                    aria-describedby={`${optOutFieldId}-help`}
                    disabled={membershipBlocked}
                    value={optOutReason}
                    onChange={(e) => setOptOutReason(e.target.value)}
                    className="textarea w-full"
                    rows={2}
                    maxLength={1000}
                  />
                </label>
                <button
                  type="button"
                  className="btn-danger control-standard"
                  disabled={membershipBlocked}
                  onClick={reviewOptOut}
                >
                  {t("tutor.settings.optOutBtn")}
                </button>
              </div>
            ) : me.data.status === "OPTED_OUT" ? (
              // Opted out — offer reentry.
              <div className="space-y-3">
                <p className="muted max-w-prose text-sm">
                  {t("tutor.settings.reentryHelp")}
                </p>
                <button
                  type="button"
                  className="btn-primary control-standard"
                  disabled={membershipBlocked}
                  onClick={() => {
                    if (membershipBlocked || membershipAdmission.current)
                      return;
                    membershipAdmission.current = true;
                    reentry.mutate({});
                  }}
                >
                  {t("tutor.settings.reentryBtn")}
                </button>
              </div>
            ) : (
              // Graduated / archived / pending — informational only.
              <p className="muted text-sm">
                {t("tutor.settings.statusNote", {
                  status: t(`tutor.status.${me.data.status}`),
                })}
              </p>
            )}
          </>
        )}
      </section>
      {/* Keep active reviews and closed-dialog refresh recovery outside hideable panels. */}
      {!denied && recallSaved && (
        <StatusToast
          tone="success"
          announcement="status"
          onDismiss={() => setRecallSaved(false)}
        >
          {t("workflows.saved")}
        </StatusToast>
      )}
      {!denied && reentrySaved && (
        <StatusToast
          tone="success"
          announcement="status"
          onDismiss={() => setReentrySaved(false)}
        >
          {t("tutor.settings.reentryPending")}
        </StatusToast>
      )}
      {!denied && recall.error && (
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
      {!denied && reentry.error && (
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
