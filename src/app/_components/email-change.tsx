"use client";

import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { api } from "~/trpc/react";
import { invalidateAndReport } from "~/lib/invalidate-refresh";
import { PASSWORD_MAX_LENGTH } from "~/lib/password-contract";
import { settleRefreshes } from "~/lib/settle-refreshes";
import { trpcQueryKey } from "~/lib/trpc-query-key";
import { localizeClientError } from "~/lib/account-error-message";
import { formatClientError } from "~/lib/client-error-message";
import { CodeInput } from "./ui/code-field";
import { Button } from "./ui/button";
import {
  FieldError,
  useFormValidation,
} from "./ui/form-validation";
import { isValidEmailAddress } from "~/lib/email-validation";
import { FormActions, InlineNotice, StatePanel } from "./ui/patterns";
import { StatusToast } from "./ui/top-toast";
import { QueryFeedback } from "./ui/query-feedback";
import { useSessionAccessDenied } from "./session-view-state";
import { useSafeLocale } from "./use-safe-locale";

/** Primary replacement stays independent of optional alias binding. The server
 * owns password checks, destination ownership, mailbox proof and identity sync. */
export function EmailChange({ embedded = false }: { embedded?: boolean }) {
  const locale = useSafeLocale();
  const t = useTranslations("emailChange");
  const recovery = useTranslations("participantRecovery");
  const ui = useTranslations("uiPatterns");
  const validationText = useTranslations("formValidation");
  const errorRecovery = useTranslations("errorRecovery");
  const {
    containerRef: requestFormRef,
    attempted: requestAttempted,
    markAttempted: markRequestAttempted,
    resetValidation: resetRequestValidation,
  } = useFormValidation<HTMLFormElement>();
  const {
    containerRef: stepUpFormRef,
    attempted: stepUpAttempted,
    markAttempted: markStepUpAttempted,
    resetValidation: resetStepUpValidation,
  } = useFormValidation<HTMLFormElement>();
  const {
    containerRef: confirmFormRef,
    attempted: confirmAttempted,
    markAttempted: markConfirmAttempted,
    resetValidation: resetConfirmValidation,
  } = useFormValidation<HTMLFormElement>();
  const router = useRouter();
  const utils = api.useUtils();
  const settings = api.account.emailSettings.useQuery();
  const me = api.account.me.useQuery();
  const features = api.program.features.useQuery();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [stepUpSentTo, setStepUpSentTo] = useState<string | null>(null);
  const [stepUpCode, setStepUpCode] = useState("");
  const [code, setCode] = useState("");
  const [destination, setDestination] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [committed, setCommitted] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshFailed, setRefreshFailed] = useState(false);
  const admitted = useRef(false);
  const accepted = useRef(false);
  const refreshPending = useRef(false);

  const refreshSaved = async () => {
    if (refreshPending.current) return;
    refreshPending.current = true;
    setRefreshing(true);
    try {
      await settleRefreshes([
        async () => {
          const result = await settings.refetch({
            throwOnError: true,
            cancelRefetch: true,
          });
          if (!result.isSuccess || !result.data)
            throw new Error("Account email refresh failed");
        },
        () => invalidateAndReport(utils.account.me),
        () => invalidateAndReport(utils.tutor.myProfile),
      ]);
      setEmail("");
      setCode("");
      setStepUpSentTo(null);
      setStepUpCode("");
      setDestination(null);
      requestStepUp.reset?.();
      request.reset();
      confirm.reset();
      setCommitted(false);
      accepted.current = false;
      setRefreshFailed(false);
      router.refresh();
    } catch {
      // A consumed code must never be resubmitted to recover a saved change.
      setRefreshFailed(true);
    } finally {
      refreshPending.current = false;
      setRefreshing(false);
    }
  };

  const requestStepUp = api.account.requestSecurityStepUpCode.useMutation({
    onSuccess: (data) => {
      setStepUpSentTo(data.email);
      setStepUpCode("");
      request.reset?.();
      resetStepUpValidation();
    },
    onSettled: () => {
      admitted.current = false;
    },
  });

  const request = api.account.requestEmailChange.useMutation({
    onSuccess: (_, input) => {
      setDestination(input.email.trim().toLowerCase());
      setStepUpSentTo(null);
      setStepUpCode("");
      setPassword("");
      setCode("");
    },
    onSettled: () => {
      admitted.current = false;
    },
  });

  const confirm = api.account.confirmEmailChange.useMutation({
    onSuccess: async () => {
      accepted.current = true;
      setCommitted(true);
      setSaved(true);
      setPassword("");
      await refreshSaved();
    },
    onSettled: () => {
      admitted.current = false;
    },
  });

  const hasAllData = Boolean(settings.data && me.data && features.data);
  const hasReadError = Boolean(settings.error ?? me.error ?? features.error);
  const anyFetching =
    settings.isFetching || me.isFetching || features.isFetching;
  const requiresStepUp = Boolean(
    me.data?.twoFactorEnabled && features.data?.EMAIL_2FA,
  );
  const activeError = requestStepUp.error ?? request.error ?? confirm.error;

  const denied = useSessionAccessDenied(
    {
      ...settings,
      denialKey: "primary-email-settings",
      queryKey: trpcQueryKey(api.account.emailSettings, [
        "account",
        "emailSettings",
      ]),
    },
    {
      ...me,
      denialKey: "primary-email-account",
      queryKey: trpcQueryKey(api.account.me, ["account", "me"]),
    },
    {
      ...features,
      denialKey: "primary-email-features",
      queryKey: trpcQueryKey(api.program.features, ["program", "features"]),
    },
    {
      error: activeError,
      isSuccess: !activeError,
      isFetching: refreshing,
    },
  );
  const busy =
    requestStepUp.isPending || request.isPending || confirm.isPending;
  const blocked =
    denied ||
    !hasAllData ||
    hasReadError ||
    busy ||
    committed ||
    refreshing;
  const retry = () => {
    if (busy || admitted.current) return;
    if (accepted.current) void refreshSaved();
    else if (!refreshPending.current) {
      refreshPending.current = true;
      setRefreshing(true);
      void Promise.allSettled([
        settings.refetch({ throwOnError: true, cancelRefetch: true }),
        me.refetch({ throwOnError: true, cancelRefetch: true }),
        features.refetch({ throwOnError: true, cancelRefetch: true }),
      ])
        .then((results) => {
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
            return;
          // Mutation access failures remain concealed until fresh settings and
          // security reads authorize this account again; transport failures cannot release them.
          requestStepUp.reset?.();
          request.reset();
          confirm.reset();
        })
        .catch(() => undefined)
        .finally(() => {
          refreshPending.current = false;
          setRefreshing(false);
        });
    }
  };

  if (denied)
    return (
      <StatePanel
        kind="denied"
        title={recovery("accessDenied")}
        action={
          <Button
            disabled={anyFetching || refreshing || busy}
            onClick={retry}
          >
            {ui("retry")}
          </Button>
        }
      />
    );

  return (
    <section
      aria-label={t("title")}
      className={embedded ? "space-y-3" : "card space-y-3 p-5 sm:p-6"}
    >
      {!embedded && <h2 className="section-title">{t("title")}</h2>}
      <p className="muted text-sm">{t("help")}</p>
      <QueryFeedback
        hasData={hasAllData}
        loading={!hasAllData && !hasReadError}
        error={hasReadError && !committed}
        retrying={anyFetching || refreshing || busy}
        loadingTitle={recovery("loading")}
        errorTitle={recovery(hasAllData ? "refreshFailed" : "loadFailed")}
        retryLabel={ui("retry")}
        onRetry={retry}
      />
      {settings.data && (
        <>
          {!settings.data.deliveryAvailable && (
            <p className="rounded-lg bg-amber-50 p-3 text-sm text-amber-800">
              {t("unavailable")}
            </p>
          )}
          {!destination && !stepUpSentTo ? (
            <form
              ref={requestFormRef}
              noValidate
              className="space-y-3"
              onSubmit={(event) => {
                event.preventDefault();
                if (
                  blocked ||
                  admitted.current ||
                  refreshPending.current ||
                  accepted.current ||
                  !settings.data?.deliveryAvailable
                )
                  return;
                const emailInvalid = !isValidEmailAddress(email);
                if (emailInvalid || !password) {
                  markRequestAttempted();
                  return;
                }
                admitted.current = true;
                setSaved(false);
                resetRequestValidation();
                resetStepUpValidation();
                resetConfirmValidation();
                confirm.reset();
                if (requiresStepUp) {
                  requestStepUp.mutate({
                    operation: "request_email_change",
                    currentPassword: password,
                  });
                } else {
                  request.mutate({
                    email: email.trim(),
                    currentPassword: password,
                  });
                }
              }}
            >
              <fieldset
                disabled={blocked}
                className="space-y-3 disabled:opacity-60"
              >
                <div>
                  <label className="block space-y-1">
                    <span className="label">{t("email")}</span>
                    <input
                      className="input min-h-11 lg:min-h-10"
                      type="email"
                      autoComplete="email"
                      spellCheck={false}
                      maxLength={254}
                      required
                      aria-invalid={
                        requestAttempted && !isValidEmailAddress(email)
                          ? true
                          : undefined
                      }
                      aria-describedby={
                        requestAttempted && !isValidEmailAddress(email)
                          ? "email-change-email-error"
                          : undefined
                      }
                      value={email}
                      onChange={(event) => setEmail(event.target.value)}
                    />
                  </label>
                  <FieldError id="email-change-email-error">
                    {requestAttempted && !isValidEmailAddress(email)
                      ? validationText("enterValidEmail")
                      : null}
                  </FieldError>
                </div>
                <div>
                  <label className="block space-y-1">
                    <span className="label">{t("password")}</span>
                    <input
                      className="input min-h-11 lg:min-h-10"
                      type="password"
                      autoComplete="current-password"
                      maxLength={PASSWORD_MAX_LENGTH}
                      required
                      aria-invalid={
                        requestAttempted && !password ? true : undefined
                      }
                      aria-describedby={
                        requestAttempted && !password
                          ? "email-change-password-error"
                          : undefined
                      }
                      value={password}
                      onChange={(event) => setPassword(event.target.value)}
                    />
                  </label>
                  <FieldError id="email-change-password-error">
                    {requestAttempted && !password
                      ? validationText("enterPassword")
                      : null}
                  </FieldError>
                </div>
                <FormActions>
                  <button
                    className="btn-primary min-h-11 lg:min-h-10"
                    disabled={blocked || !settings.data.deliveryAvailable}
                  >
                    {requestStepUp.isPending ? t("sendingCode") : t("send")}
                  </button>
                </FormActions>
              </fieldset>
            </form>
          ) : !destination && stepUpSentTo ? (
            <form
              ref={stepUpFormRef}
              noValidate
              className="border-accent-200 bg-accent-50/50 space-y-3 rounded-lg border p-4"
              onSubmit={(event) => {
                event.preventDefault();
                if (
                  blocked ||
                  admitted.current ||
                  refreshPending.current ||
                  accepted.current
                )
                  return;
                if (!stepUpCode.trim()) {
                  markStepUpAttempted();
                  return;
                }
                admitted.current = true;
                resetStepUpValidation();
                request.mutate({
                  email: email.trim(),
                  currentPassword: password,
                  stepUpCode: stepUpCode.trim(),
                });
              }}
            >
              <p className="text-sm font-medium [overflow-wrap:anywhere]">
                {t("stepUpSent", { email: stepUpSentTo })}
              </p>
              <fieldset
                disabled={blocked}
                className="space-y-3 disabled:opacity-60"
              >
                <div>
                  <CodeInput
                    purpose="email"
                    value={stepUpCode}
                    onValueChange={(next) => {
                      setStepUpCode(next);
                      if (requestStepUp.error) requestStepUp.reset?.();
                      if (request.error) request.reset?.();
                    }}
                    aria-invalid={
                      Boolean(requestStepUp.error ?? request.error) ||
                      (stepUpAttempted && !stepUpCode.trim())
                    }
                    aria-describedby={
                      [
                        requestStepUp.error ?? request.error
                          ? "email-change-error"
                          : null,
                        stepUpAttempted && !stepUpCode.trim()
                          ? "email-change-stepup-code-error"
                          : null,
                      ]
                        .filter(Boolean)
                        .join(" ") || undefined
                    }
                  />
                  <FieldError id="email-change-stepup-code-error">
                    {stepUpAttempted && !stepUpCode.trim()
                      ? validationText("enterCode")
                      : null}
                  </FieldError>
                </div>
                <FormActions>
                  <button className="btn-primary min-h-11 lg:min-h-10">
                    {t("stepUpConfirm")}
                  </button>
                  <Button
                    disabled={blocked || !password}
                    onClick={() => {
                      if (
                        blocked ||
                        !password ||
                        admitted.current ||
                        accepted.current
                      )
                        return;
                      admitted.current = true;
                      requestStepUp.reset?.();
                      request.reset?.();
                      requestStepUp.mutate({
                        operation: "request_email_change",
                        currentPassword: password,
                      });
                    }}
                  >
                    {requestStepUp.isPending
                      ? t("sendingCode")
                      : t("resendStepUp")}
                  </Button>
                  <Button
                    onClick={() => {
                      if (blocked || admitted.current || accepted.current)
                        return;
                      setStepUpSentTo(null);
                      setStepUpCode("");
                      resetStepUpValidation();
                      requestStepUp.reset?.();
                      request.reset();
                    }}
                  >
                    {ui("cancel")}
                  </Button>
                </FormActions>
              </fieldset>
            </form>
          ) : (
            <form
              ref={confirmFormRef}
              noValidate
              className="space-y-3"
              onSubmit={(event) => {
                event.preventDefault();
                if (
                  blocked ||
                  admitted.current ||
                  refreshPending.current ||
                  accepted.current
                )
                  return;
                if (!code.trim()) {
                  markConfirmAttempted();
                  return;
                }
                admitted.current = true;
                confirm.mutate({ code });
              }}
            >
              {/* Confirmation consumes the server's latest challenge, so its
               * displayed destination cannot follow an editable email draft. */}
              <p className="text-sm [overflow-wrap:anywhere]">
                {t("sentTo", { email: destination! })}
              </p>
              <fieldset
                disabled={blocked}
                className="space-y-3 disabled:opacity-60"
              >
                <div>
                  <CodeInput
                    purpose="email"
                    value={code}
                    onValueChange={setCode}
                    aria-invalid={
                      Boolean(confirm.error) ||
                      (confirmAttempted && !code.trim())
                    }
                    aria-describedby={
                      [
                        confirm.error ? "email-change-error" : null,
                        confirmAttempted && !code.trim()
                          ? "email-change-code-error"
                          : null,
                      ]
                        .filter(Boolean)
                        .join(" ") || undefined
                    }
                  />
                  <FieldError id="email-change-code-error">
                    {confirmAttempted && !code.trim()
                      ? validationText("enterCode")
                      : null}
                  </FieldError>
                </div>
                <FormActions>
                  <button className="btn-primary min-h-11 lg:min-h-10">
                    {t("confirm")}
                  </button>
                  <Button
                    onClick={() => {
                      if (blocked || admitted.current || accepted.current)
                        return;
                      setDestination(null);
                      setCode("");
                      resetConfirmValidation();
                      requestStepUp.reset?.();
                      request.reset();
                      confirm.reset();
                    }}
                  >
                    {t("changeAddress")}
                  </Button>
                </FormActions>
              </fieldset>
            </form>
          )}
        </>
      )}
      {activeError && !committed && (
        <StatusToast
          id="email-change-error"
          tone="error"
          announcement="alert"
          onDismiss={() => {
            requestStepUp.reset?.();
            request.reset?.();
            confirm.reset?.();
          }}
        >
          {localizeClientError(
            activeError,
            locale,
            formatClientError(activeError, (key) =>
              errorRecovery(key.replace(/^errorRecovery\./, "")),
            ),
          )}
        </StatusToast>
      )}
      {saved && (
        <StatusToast
          tone="success"
          announcement="status"
          onDismiss={() => setSaved(false)}
        >
          {t("success")}
        </StatusToast>
      )}
      {refreshFailed && (
        <InlineNotice
          tone="warning"
          announcement="alert"
          action={
            <Button disabled={refreshing || busy} onClick={retry}>
              {ui("retry")}
            </Button>
          }
        >
          {t("savedRefreshFailed")}
        </InlineNotice>
      )}
    </section>
  );
}
