"use client";

import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { api } from "~/trpc/react";
import { invalidateAndReport } from "~/lib/invalidate-refresh";
import { PASSWORD_MAX_LENGTH } from "~/lib/password-contract";
import { settleRefreshes } from "~/lib/settle-refreshes";
import { trpcQueryKey } from "~/lib/trpc-query-key";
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
import { localizeAccountError } from "~/lib/account-error-message";

/** Primary replacement stays independent of optional alias binding. The server
 * owns password checks, destination ownership, mailbox proof and identity sync. */
export function EmailChange({ embedded = false }: { embedded?: boolean }) {
  const locale = useSafeLocale();
  const t = useTranslations("emailChange");
  const recovery = useTranslations("participantRecovery");
  const ui = useTranslations("uiPatterns");
  const validationText = useTranslations("formValidation");
  const {
    containerRef: requestFormRef,
    attempted: requestAttempted,
    markAttempted: markRequestAttempted,
    resetValidation: resetRequestValidation,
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
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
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
      setDestination(null);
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

  const request = api.account.requestEmailChange.useMutation({
    onSuccess: (_, input) => {
      setDestination(input.email.trim().toLowerCase());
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
      error: request.error ?? confirm.error,
      isSuccess: !request.error && !confirm.error,
      isFetching: refreshing,
    },
  );
  const busy = request.isPending || confirm.isPending;
  const blocked =
    denied ||
    !settings.data ||
    !!settings.error ||
    busy ||
    committed ||
    refreshing;
  const retry = () => {
    if (busy || admitted.current) return;
    if (accepted.current) void refreshSaved();
    else if (!refreshPending.current) {
      refreshPending.current = true;
      setRefreshing(true);
      void settings
        .refetch({ throwOnError: true, cancelRefetch: true })
        .then((result) => {
          if (!result.isSuccess || !result.data) return;
          // Mutation access failures remain concealed until a fresh settings read
          // authorizes this account again; a transport failure cannot release them.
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
            disabled={settings.isFetching || refreshing || busy}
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
        hasData={!!settings.data}
        loading={!settings.data && !settings.error}
        error={!!settings.error && !committed}
        retrying={settings.isFetching || refreshing || busy}
        loadingTitle={recovery("loading")}
        errorTitle={recovery(settings.data ? "refreshFailed" : "loadFailed")}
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
          {!destination ? (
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
                resetConfirmValidation();
                confirm.reset();
                request.mutate({
                  email: email.trim(),
                  currentPassword: password,
                });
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
                    disabled={!settings.data.deliveryAvailable}
                  >
                    {t("send")}
                  </button>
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
              <p className="text-sm break-all">
                {t("sentTo", { email: destination })}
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
      {(request.error ?? confirm.error) && !committed && (
        <StatusToast
          id="email-change-error"
          tone="error"
          announcement="alert"
          onDismiss={() => {
            request.reset?.();
            confirm.reset?.();
          }}
        >
          {localizeAccountError(
            request.error?.message ?? confirm.error?.message ?? "",
            locale,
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
