"use client";

import { useCallback, useContext, useEffect, useRef, useState } from "react";
import { QueryClientContext } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";

import { localizeAccountErrorOrFallback } from "~/lib/account-error-message";
import { PASSWORD_MAX_LENGTH } from "~/lib/password-contract";
import { trpcProcedureKey, trpcQueryKey } from "~/lib/trpc-query-key";
import { api } from "~/trpc/react";
import { useSessionAccessDenied } from "./session-view-state";
import { Button } from "./ui/button";
import { CodeInput } from "./ui/code-field";
import { FieldError, useFormValidation } from "./ui/form-validation";
import { FormActions, InlineNotice, StatePanel } from "./ui/patterns";
import { StatusToast } from "./ui/top-toast";
import { QueryFeedback } from "./ui/query-feedback";

function settleRefetch<T>(
  fn: (() => T) | undefined,
): Promise<Awaited<T> | undefined> {
  try {
    const pending: unknown = fn?.();
    if (
      (typeof pending !== "object" && typeof pending !== "function") ||
      pending === null ||
      !("then" in pending) ||
      typeof (pending as { then?: unknown }).then !== "function"
    ) {
      return Promise.reject(new Error("Refetch did not return a promise"));
    }
    return Promise.resolve(pending as PromiseLike<Awaited<T>>);
  } catch (error) {
    return Promise.reject(
      error instanceof Error ? error : new Error(String(error)),
    );
  }
}

/** Shared self-service control used by both tutor and administrative account settings. */
export function TwoFactorSettings({
  suppressReadAlert = false,
  suppressAllAlerts = false,
}: {
  suppressReadAlert?: boolean;
  /** Omit role="alert" on read, sync, and mutation errors when an upper card owns the sole alert. */
  suppressAllAlerts?: boolean;
} = {}) {
  const t = useTranslations("auth.twoFactor.settings");
  const ui = useTranslations("uiPatterns");
  const actionReview = useTranslations("actionReview");
  const locale = useLocale();
  const queryClient = useContext(QueryClientContext);
  const [deniedState, setDeniedState] = useState(false);
  const [reauthRequired, setReauthRequired] = useState(false);
  const me = api.account.me.useQuery(undefined, {
    enabled: !deniedState && !reauthRequired,
  });
  const features = api.program.features.useQuery(undefined, {
    enabled: !deniedState && !reauthRequired,
  });
  const [currentPassword, setCurrentPassword] = useState("");
  const [stepUpSentTo, setStepUpSentTo] = useState<string | null>(null);
  const [stepUpCode, setStepUpCode] = useState("");
  const [refreshing, setRefreshing] = useState(false);
  const admitted = useRef(false);
  const reading = useRef(false);

  const evictDeniedCaches = useCallback(() => {
    if (!queryClient) return;
    queryClient.removeQueries({
      queryKey: trpcProcedureKey(api.account.me, ["account", "me"]),
      exact: false,
    });
    queryClient.removeQueries({
      queryKey: trpcProcedureKey(api.program.features, ["program", "features"]),
      exact: false,
    });
  }, [queryClient]);

  const validationText = useTranslations("formValidation");
  const { containerRef, attempted, markAttempted, resetValidation } =
    useFormValidation<HTMLFormElement>();

  const requestStepUp = api.account.requestSecurityStepUpCode.useMutation({
    onSuccess: (data) => {
      setStepUpSentTo(data.email);
      setStepUpCode("");
      update.reset?.();
      resetValidation();
    },
    onSettled: () => {
      admitted.current = false;
    },
  });

  const update = api.account.setTwoFactorEnabled.useMutation({
    onSuccess: () => {
      // Toggling twoFactorEnabled advances User.sessionVersion via DB trigger,
      // revoking the current JWT immediately. Transition cleanly to /signin
      // instead of firing doomed protected refreshes.
      setCurrentPassword("");
      setStepUpSentTo(null);
      setStepUpCode("");
      setReauthRequired(true);
      evictDeniedCaches();
      requestStepUp.reset?.();
      update.reset?.();
      resetValidation();
    },
    onSettled: () => {
      admitted.current = false;
    },
  });

  const refreshReads = async () => {
    if (reading.current || reauthRequired) return;
    reading.current = true;
    setRefreshing(true);
    try {
      const results = await Promise.allSettled([
        settleRefetch(() =>
          me.refetch({ throwOnError: true, cancelRefetch: true }),
        ),
        settleRefetch(() =>
          features.refetch({ throwOnError: true, cancelRefetch: true }),
        ),
      ]);
      if (
        results.some(
          (result) =>
            result.status === "rejected" ||
            !result.value ||
            result.value.isSuccess === false ||
            !result.value.data ||
            Boolean(result.value.error),
        )
      )
        throw new Error("Two-factor settings refresh failed");
      requestStepUp.reset?.();
      update.reset?.();
    } catch {
      if (deniedState) evictDeniedCaches();
    } finally {
      reading.current = false;
      setRefreshing(false);
    }
  };

  const mutationError = requestStepUp.error ?? update.error;
  const mutationPending = requestStepUp.isPending || update.isPending;

  const denied = useSessionAccessDenied(
    {
      ...me,
      denialKey: "two-factor-account",
      queryKey: trpcQueryKey(api.account.me, ["account", "me"]),
    },
    {
      ...features,
      denialKey: "two-factor-program",
      queryKey: trpcQueryKey(api.program.features, ["program", "features"]),
    },
    {
      error: mutationError,
      isSuccess: !mutationError,
      isFetching: refreshing,
    },
  );
  // Reconcile denial before committing children so eviction cannot trigger
  // an immediate auto-refetch loop and denial stays latched until explicit Retry.
  if (!reauthRequired && deniedState !== denied) setDeniedState(denied);
  useEffect(() => {
    if (!denied || reauthRequired) return;
    evictDeniedCaches();
  }, [denied, reauthRequired, evictDeniedCaches]);

  const hasData = !!me.data && !!features.data;
  const readError = !!me.error || !!features.error;
  const loading = me.isFetching || features.isFetching || refreshing;
  const enabled = me.data?.twoFactorEnabled;
  const programEnabled = features.data?.EMAIL_2FA;
  const deliveryAvailable = features.data?.EMAIL_DELIVERY_AVAILABLE;
  const requiresStepUp = enabled === true && programEnabled === true;
  const canEnable = programEnabled && deliveryAvailable;
  const canDisable =
    enabled === true && (!programEnabled || deliveryAvailable === true);
  const canToggle = enabled === true ? canDisable : canEnable === true;
  const blocked =
    !hasData ||
    readError ||
    refreshing ||
    denied ||
    mutationPending ||
    reauthRequired;
  const passwordMissing = !currentPassword;
  const codeMissing = Boolean(stepUpSentTo) && !stepUpCode.trim();
  const canSubmit = !blocked && canToggle;
  const retryBlocked = loading || mutationPending;
  const retry = () => {
    if (admitted.current || mutationPending) return;
    void refreshReads();
  };

  const clearMutationErrors = () => {
    if (requestStepUp.error) requestStepUp.reset?.();
    if (update.error) update.reset?.();
  };

  const cancelStepUp = () => {
    if (blocked || admitted.current || reading.current) return;
    setStepUpSentTo(null);
    setStepUpCode("");
    resetValidation();
    requestStepUp.reset?.();
    update.reset?.();
  };

  const showUpdateError = hasData && Boolean(mutationError);
  const showReadError = readError;
  const alertOwner = suppressAllAlerts
    ? null
    : showUpdateError
      ? "update"
      : showReadError && !suppressReadAlert
        ? "read"
        : null;

  return (
    <section
      id="account-twofactor"
      className="card scroll-mt-24 space-y-4 p-4 sm:p-5"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="section-title">{t("title")}</h2>
          <p className="muted mt-1 text-sm">{t("description")}</p>
        </div>
        {!reauthRequired && !denied && me.data && !me.error && (
          <span className={enabled ? "badge-green" : "badge-slate"}>
            {enabled ? t("enabled") : t("disabled")}
          </span>
        )}
      </div>

      {reauthRequired ? (
        <InlineNotice
          tone="success"
          announcement="status"
          action={
            <a
              href="/signin?reason=session-expired"
              className="btn-primary inline-flex min-h-11 items-center lg:min-h-10"
            >
              {t("signInAgain")}
            </a>
          }
        >
          <p className="font-medium">{t("savedReauth")}</p>
        </InlineNotice>
      ) : denied ? (
        <StatePanel
          kind="denied"
          as="h3"
          title={t("accessDenied")}
          action={
            <Button disabled={retryBlocked} onClick={retry}>
              {ui("retry")}
            </Button>
          }
        />
      ) : (
        <>
          {showReadError && alertOwner !== "read" ? (
            <InlineNotice
              tone="warning"
              action={
                <Button size="compact" disabled={retryBlocked} onClick={retry}>
                  {ui("retry")}
                </Button>
              }
            >
              <p className="font-medium">
                {t(hasData ? "refreshFailed" : "loadFailed")}
              </p>
            </InlineNotice>
          ) : (
            <QueryFeedback
              hasData={hasData}
              loading={!hasData && !readError}
              error={showReadError}
              retrying={retryBlocked}
              loadingTitle={t("loading")}
              errorTitle={t(hasData ? "refreshFailed" : "loadFailed")}
              retryLabel={ui("retry")}
              onRetry={retry}
            />
          )}
          {hasData && loading && !readError && (
            <InlineNotice announcement="status">{t("refreshing")}</InlineNotice>
          )}
          {hasData && (
            <>
              {!enabled && !programEnabled && !readError && (
                <p className="rounded-lg bg-slate-50 p-3 text-sm text-slate-600">
                  {t("featureOff")}
                </p>
              )}
              {programEnabled && !deliveryAvailable && !readError && (
                <p className="rounded-lg bg-amber-50 p-3 text-sm text-amber-800">
                  {t("unavailable")}
                </p>
              )}

              {canToggle && !stepUpSentTo && (
                <form
                  ref={containerRef}
                  noValidate
                  aria-busy={mutationPending || refreshing}
                  className="border-t border-slate-100 pt-4"
                  onSubmit={(event) => {
                    event.preventDefault();
                    // The ref also closes the same-turn gap before mutation state renders.
                    if (!canSubmit || admitted.current || reading.current)
                      return;
                    if (passwordMissing) {
                      markAttempted();
                      return;
                    }
                    admitted.current = true;
                    resetValidation();
                    if (requiresStepUp) {
                      requestStepUp.mutate({
                        operation: "disable_2fa",
                        currentPassword,
                      });
                    } else {
                      update.mutate({ enabled: !enabled, currentPassword });
                    }
                  }}
                >
                  <div className="flex flex-col gap-3 sm:flex-row sm:items-end">
                    <label className="block min-w-0 flex-1 space-y-1 sm:max-w-sm">
                      <span className="label">{t("currentPassword")}</span>
                      <input
                        value={currentPassword}
                        onChange={(event) => {
                          if (blocked || admitted.current || reading.current)
                            return;
                          setCurrentPassword(event.target.value);
                          clearMutationErrors();
                        }}
                        disabled={blocked}
                        type="password"
                        autoComplete="current-password"
                        maxLength={PASSWORD_MAX_LENGTH}
                        aria-invalid={
                          Boolean(mutationError) ||
                          (attempted && passwordMissing)
                        }
                        aria-describedby={
                          [
                            mutationError ? "two-factor-error" : null,
                            attempted && passwordMissing
                              ? "two-factor-password-error"
                              : null,
                          ]
                            .filter(Boolean)
                            .join(" ") || undefined
                        }
                        className="input min-h-11 lg:min-h-10"
                      />
                    </label>
                    <Button
                      type="submit"
                      variant={enabled ? "secondary" : "primary"}
                      className="shrink-0"
                      disabled={!canSubmit}
                    >
                      {requestStepUp.isPending
                        ? t("sendingCode")
                        : update.isPending
                          ? t("saving")
                          : enabled
                            ? t("disable")
                            : t("enable")}
                    </Button>
                  </div>
                  <FieldError id="two-factor-password-error">
                    {attempted && passwordMissing
                      ? validationText("enterPassword")
                      : null}
                  </FieldError>
                </form>
              )}

              {canToggle && stepUpSentTo && (
                <form
                  ref={containerRef}
                  noValidate
                  aria-busy={mutationPending || refreshing}
                  className="border-accent-200 bg-accent-50/50 space-y-3 rounded-lg border p-4"
                  onSubmit={(event) => {
                    event.preventDefault();
                    if (!canSubmit || admitted.current || reading.current)
                      return;
                    if (codeMissing) {
                      markAttempted();
                      return;
                    }
                    admitted.current = true;
                    resetValidation();
                    update.mutate({
                      enabled: false,
                      currentPassword,
                      stepUpCode: stepUpCode.trim(),
                    });
                  }}
                >
                  <p className="text-sm font-medium [overflow-wrap:anywhere] text-slate-900">
                    {t("stepUpSent", { email: stepUpSentTo })}
                  </p>
                  <div>
                    <CodeInput
                      purpose="email"
                      value={stepUpCode}
                      disabled={blocked}
                      onValueChange={(next) => {
                        if (blocked || admitted.current || reading.current)
                          return;
                        setStepUpCode(next);
                        clearMutationErrors();
                      }}
                      aria-invalid={
                        Boolean(mutationError) || (attempted && codeMissing)
                      }
                      aria-describedby={
                        [
                          mutationError ? "two-factor-error" : null,
                          attempted && codeMissing
                            ? "two-factor-code-error"
                            : null,
                        ]
                          .filter(Boolean)
                          .join(" ") || undefined
                      }
                    />
                    <FieldError id="two-factor-code-error">
                      {attempted && codeMissing
                        ? validationText("enterCode")
                        : null}
                    </FieldError>
                  </div>
                  <FormActions>
                    <Button
                      type="submit"
                      variant="primary"
                      disabled={!canSubmit}
                    >
                      {update.isPending ? t("saving") : t("confirmDisable")}
                    </Button>
                    <Button
                      type="button"
                      variant="secondary"
                      disabled={!canSubmit || passwordMissing}
                      onClick={() => {
                        if (
                          !canSubmit ||
                          passwordMissing ||
                          admitted.current ||
                          reading.current
                        )
                          return;
                        admitted.current = true;
                        clearMutationErrors();
                        requestStepUp.mutate({
                          operation: "disable_2fa",
                          currentPassword,
                        });
                      }}
                    >
                      {requestStepUp.isPending
                        ? t("sendingCode")
                        : t("resendCode")}
                    </Button>
                    <Button
                      type="button"
                      variant="secondary"
                      disabled={blocked}
                      onClick={cancelStepUp}
                    >
                      {ui("cancel")}
                    </Button>
                  </FormActions>
                </form>
              )}

              {mutationError && (
                <StatusToast
                  id="two-factor-error"
                  tone="error"
                  announcement={alertOwner === "update" ? "alert" : "none"}
                  onDismiss={() => {
                    requestStepUp.reset?.();
                    update.reset?.();
                  }}
                >
                  {localizeAccountErrorOrFallback(
                    mutationError.message,
                    locale,
                    actionReview("failed"),
                  )}
                </StatusToast>
              )}
            </>
          )}
        </>
      )}
    </section>
  );
}
