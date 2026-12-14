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
import { FieldError, useFormValidation } from "./ui/form-validation";
import { InlineNotice, StatePanel } from "./ui/patterns";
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
  const me = api.account.me.useQuery(undefined, { enabled: !deniedState });
  const features = api.program.features.useQuery(undefined, {
    enabled: !deniedState,
  });
  const [currentPassword, setCurrentPassword] = useState("");
  const [committed, setCommitted] = useState(false);
  const [saved, setSaved] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [syncFailed, setSyncFailed] = useState(false);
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

  const refreshReads = async (accepted = committed) => {
    if (reading.current) return;
    reading.current = true;
    setRefreshing(true);
    try {
      // Replace older cached requests: a pre-write read must not release the
      // accepted-write fence. Retry always reads; it never repeats the toggle.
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
      setSyncFailed(false);
      if (accepted) setCommitted(false);
      update.reset();
    } catch {
      if (deniedState) evictDeniedCaches();
      if (accepted) setSyncFailed(true);
    } finally {
      reading.current = false;
      setRefreshing(false);
    }
  };

  const update = api.account.setTwoFactorEnabled.useMutation({
    onSuccess: async () => {
      setCurrentPassword("");
      setSaved(true);
      setCommitted(true);
      await refreshReads(true);
    },
    onSettled: () => {
      admitted.current = false;
    },
  });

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
      error: update.error,
      isSuccess: !update.error,
      isFetching: refreshing,
    },
  );
  // Reconcile denial before committing children so eviction cannot trigger
  // an immediate auto-refetch loop and denial stays latched until explicit Retry.
  if (deniedState !== denied) setDeniedState(denied);
  useEffect(() => {
    if (!denied) return;
    evictDeniedCaches();
  }, [denied, evictDeniedCaches]);
  const hasData = !!me.data && !!features.data;
  const readError = !!me.error || !!features.error;
  const loading = me.isFetching || features.isFetching || refreshing;
  const enabled = me.data?.twoFactorEnabled;
  const programEnabled = features.data?.EMAIL_2FA;
  const deliveryAvailable = features.data?.EMAIL_DELIVERY_AVAILABLE;
  const canEnable = programEnabled && deliveryAvailable;
  const canToggle = enabled === true || canEnable === true;
  const blocked =
    !hasData || readError || refreshing || denied || update.isPending || committed;
  const validationText = useTranslations("formValidation");
  const { containerRef, attempted, markAttempted, resetValidation } =
    useFormValidation<HTMLFormElement>();
  const passwordMissing = !currentPassword;
  const canSubmit = !blocked && canToggle;
  const retryBlocked = loading || update.isPending;
  const retry = () => {
    // A pending write owns the next post-write read. An earlier user retry must
    // not occupy its read lease and swallow accepted-write synchronization.
    if (admitted.current || update.isPending) return;
    void refreshReads();
  };

  const showUpdateError = hasData && Boolean(update.error);
  const showReadError = readError && !syncFailed;
  const alertOwner = suppressAllAlerts
    ? null
    : syncFailed
      ? "sync"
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
        {!denied && me.data && !me.error && (
          <span className={enabled ? "badge-green" : "badge-slate"}>
            {enabled ? t("enabled") : t("disabled")}
          </span>
        )}
      </div>

      {denied ? (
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
              {!enabled &&
                programEnabled &&
                !deliveryAvailable &&
                !readError && (
                  <p className="rounded-lg bg-amber-50 p-3 text-sm text-amber-800">
                    {t("unavailable")}
                  </p>
                )}

              {canToggle && (
                <form
                  ref={containerRef}
                  noValidate
                  aria-busy={update.isPending || refreshing}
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
                    setSaved(false);
                    resetValidation();
                    update.mutate({ enabled: !enabled, currentPassword });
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
                          setSaved(false);
                          if (update.error) update.reset?.();
                        }}
                        disabled={blocked}
                        type="password"
                        autoComplete="current-password"
                        maxLength={PASSWORD_MAX_LENGTH}
                        aria-invalid={
                          Boolean(update.error) ||
                          (attempted && passwordMissing)
                        }
                        aria-describedby={
                          [
                            update.error ? "two-factor-error" : null,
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
                      {update.isPending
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
              {update.error && (
                <StatusToast
                  id="two-factor-error"
                  tone="error"
                  announcement={alertOwner === "update" ? "alert" : "none"}
                  onDismiss={() => update.reset?.()}
                >
                  {localizeAccountErrorOrFallback(
                    update.error.message,
                    locale,
                    actionReview("failed"),
                  )}
                </StatusToast>
              )}
            </>
          )}
          {saved && (
            <StatusToast
              tone="success"
              announcement="status"
              onDismiss={() => setSaved(false)}
            >
              {t("saved")}
            </StatusToast>
          )}
          {syncFailed && (
            <InlineNotice
              tone="warning"
              announcement={alertOwner === "sync" ? "alert" : undefined}
              action={
                <Button disabled={retryBlocked} onClick={retry}>
                  {ui("retry")}
                </Button>
              }
            >
              {t("savedRefreshFailed")}
            </InlineNotice>
          )}
        </>
      )}
    </section>
  );
}
