"use client";
import { CodeInput } from "~/app/_components/ui/code-field";

import { useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { api } from "~/trpc/react";
import { PASSWORD_MAX_LENGTH } from "~/lib/password-contract";
import { QueryFeedback } from "./ui/query-feedback";
import { Button } from "./ui/button";
import { FieldError, useFormValidation } from "./ui/form-validation";
import { isValidEmailAddress } from "~/lib/email-validation";
import { DisclosureSection } from "./ui/disclosure-section";
import { FormActions, InlineNotice, StatePanel } from "./ui/patterns";
import { StatusToast } from "./ui/top-toast";
import { useSessionAccessDenied } from "./session-view-state";
import { EmailChange } from "./email-change";
import { useSafeLocale } from "./use-safe-locale";
import { localizeAccountError } from "~/lib/account-error-message";
import {
  buildSetNotificationPreferencesPayload,
  editEmailLocale,
  editNotificationCategoryBatch,
  editNotificationCategoryChoice,
  editSecondaryRecipients,
  resolveDisplayedNotificationPreferences,
  type NotificationPreferencePatchDraft,
} from "~/lib/notification-preference-draft";
import { NotificationPreferenceFields } from "./notification-preference-fields";

/** One shared address manager for account and tutor settings. Passwords remain local to the form.
 * Form actions retain 44px touch targets; compact desktop address actions share 32px rows. */
export function AccountEmails() {
  const locale = useSafeLocale();
  const t = useTranslations("accountEmails");
  const primary = useTranslations("emailChange");
  const recovery = useTranslations("participantRecovery");
  const ui = useTranslations("uiPatterns");
  const validationText = useTranslations("formValidation");
  // Span the prerequisite Current password field and the add-email form so
  // validation focus reaches whichever invalid input needs attention.
  const {
    containerRef: addValidationRef,
    attempted: addAttempted,
    markAttempted: markAddAttempted,
    resetValidation: resetAddValidation,
  } = useFormValidation<HTMLDivElement>();
  const {
    containerRef: verifyFormRef,
    attempted: verifyAttempted,
    markAttempted: markVerifyAttempted,
    resetValidation: resetVerifyValidation,
  } = useFormValidation<HTMLFormElement>();
  const router = useRouter();
  const utils = api.useUtils();
  const settings = api.account.emailSettings.useQuery();
  const denied = useSessionAccessDenied(settings);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [selected, setSelected] = useState("");
  const [code, setCode] = useState("");
  const [notice, setNotice] = useState("");
  const [committed, setCommitted] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshFailed, setRefreshFailed] = useState(false);
  const passwordInputRef = useRef<HTMLInputElement>(null);
  const admitted = useRef(false);
  const refreshSaved = async () => {
    setRefreshing(true);
    try {
      const result = await settings.refetch({ throwOnError: true });
      if (!result.data || !result.isSuccess)
        throw new Error("Email settings refresh failed");
      void Promise.allSettled([
        utils.account.me.invalidate(),
        utils.tutor.myProfile.invalidate(),
      ]);
      router.refresh();
      setCommitted(false);
      setRefreshFailed(false);
      return true;
    } catch {
      setRefreshFailed(true);
      return false;
    } finally {
      setRefreshing(false);
    }
  };
  const request = api.account.requestSecondaryEmail.useMutation({
    onSuccess: async (_, input) => {
      setSelected(input.email.trim().toLowerCase());
      setCode("");
      setEmail("");
      setPassword("");
      setNotice(t("sent"));
      setCommitted(true);
      await refreshSaved();
    },
    onSettled: () => {
      admitted.current = false;
    },
  });
  const confirm = api.account.confirmSecondaryEmail.useMutation({
    onSuccess: async () => {
      setSelected("");
      setCode("");
      setNotice(t("verifiedNotice"));
      setCommitted(true);
      await refreshSaved();
    },
    onSettled: () => {
      admitted.current = false;
    },
  });
  const manage = api.account.manageSecondaryEmail.useMutation({
    onSuccess: async () => {
      setPassword("");
      setSelected("");
      setCode("");
      setNotice(t("saved"));
      setCommitted(true);
      await refreshSaved();
    },
    onSettled: () => {
      admitted.current = false;
    },
  });
  const retry = () => {
    if (committed) void refreshSaved();
    else void settings.refetch();
  };
  const feedback = (
    <QueryFeedback
      hasData={!!settings.data}
      loading={!settings.data && !settings.error}
      error={!!settings.error && !committed}
      retrying={settings.isFetching}
      loadingTitle={recovery("loading")}
      errorTitle={recovery(settings.data ? "refreshFailed" : "loadFailed")}
      retryLabel={ui("retry")}
      onRetry={retry}
    />
  );
  if (denied || !settings.data) {
    return (
      <section
        id="associated-emails"
        className="card scroll-mt-24 overflow-hidden"
        aria-labelledby="account-emails-heading"
      >
        <div className="border-b border-slate-100 bg-slate-50/70 px-4 py-3.5 sm:px-5">
          <h2 id="account-emails-heading" className="section-title">
            {t("title")}
          </h2>
          <p className="muted mt-1 text-sm">{t("help")}</p>
        </div>
        <div className="p-4 sm:p-5">
          {denied ? (
            <StatePanel
              kind="denied"
              title={recovery("accessDenied")}
              action={
                <Button
                  onClick={retry}
                  disabled={settings.isFetching || refreshing}
                >
                  {ui("retry")}
                </Button>
              }
            />
          ) : (
            feedback
          )}
        </div>
      </section>
    );
  }
  const busy =
    request.isPending ||
    confirm.isPending ||
    manage.isPending ||
    committed ||
    refreshing ||
    refreshFailed ||
    !!settings.error;
  const error = request.error ?? confirm.error ?? manage.error;
  const clearErrors = () => {
    request.reset?.();
    confirm.reset?.();
    manage.reset?.();
  };
  const clear = () => {
    clearErrors();
    setNotice("");
  };
  const data = settings.data;

  return (
    <section
      id="associated-emails"
      className="card scroll-mt-24 overflow-hidden"
      aria-labelledby="account-emails-heading"
    >
      <div className="border-b border-slate-100 bg-slate-50/70 px-4 py-3.5 sm:px-5">
        <h2 id="account-emails-heading" className="section-title">
          {t("title")}
        </h2>
        <p className="muted mt-1 text-sm">{t("help")}</p>
      </div>
      <div className="space-y-4 p-4 sm:p-5">
        {feedback}
        <>
            <p className="muted text-sm">{t("optional")}</p>
            {!data.secondaryEmailBindingEnabled && (
              <p
                className="rounded-lg bg-slate-50 p-3 text-sm text-slate-600"
                role="status"
              >
                {t("bindingDisabled")}
              </p>
            )}
            <div ref={addValidationRef} className="space-y-4">
              {(data.secondaryEmailBindingEnabled ||
                data.emails.some((address) => address.email !== data.email)) && (
                <div className="space-y-1 border-b border-slate-100 pb-4">
                  <label className="block space-y-1">
                    <span className="label">{t("password")}</span>
                    <input
                      ref={passwordInputRef}
                      type="password"
                      aria-label={t("password")}
                      aria-invalid={addAttempted && !password ? true : undefined}
                      aria-describedby={
                        addAttempted && !password
                          ? "associated-email-password-help associated-email-password-error"
                          : "associated-email-password-help"
                      }
                      autoComplete="current-password"
                      maxLength={PASSWORD_MAX_LENGTH}
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      className="input min-h-11 sm:max-w-sm lg:min-h-10"
                    />
                  </label>
                <span
                  id="associated-email-password-help"
                  className="muted block text-xs"
                >
                  {t("passwordHelp")}
                </span>
                <FieldError id="associated-email-password-error">
                  {addAttempted && !password
                    ? validationText("enterPassword")
                    : null}
                </FieldError>
              </div>
            )}
            <ul className="divide-y divide-slate-100">
              {data.emails.map((address) => (
                <li
                  key={address.email}
                  className="flex flex-wrap items-center justify-between gap-3 py-3 first:pt-0"
                >
                  <div className="min-w-0 flex-1 basis-52">
                    <p className="text-sm font-medium break-all text-slate-900">
                      {address.email}
                    </p>
                    <div className="mt-1.5 flex flex-wrap gap-2">
                      {address.email === data.email && (
                        <span className="badge-green">{t("primary")}</span>
                      )}
                      <span
                        className={
                          address.verifiedAt ? "badge-slate" : "badge-amber"
                        }
                      >
                        {t(address.verifiedAt ? "verified" : "pending")}
                      </span>
                    </div>
                  </div>
                  {address.email !== data.email && (
                    <div className="flex flex-wrap gap-2">
                      {address.verifiedAt ? (
                        <button
                          type="button"
                          className="btn-secondary min-h-11 text-xs lg:min-h-8"
                          disabled={busy || !password}
                          onClick={() => {
                            if (admitted.current || busy || !password) return;
                            admitted.current = true;
                            clear();
                            manage.mutate({
                              email: address.email,
                              currentPassword: password,
                              action: "primary",
                            });
                          }}
                        >
                          {t("makePrimary")}
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="btn-secondary min-h-11 text-xs lg:min-h-8"
                          disabled={busy || !data.secondaryEmailBindingEnabled}
                          onClick={() => {
                            clear();
                            setSelected(address.email);
                            setCode("");
                          }}
                        >
                          {t("verify")}
                        </button>
                      )}
                      <button
                        type="button"
                        className="btn-danger min-h-11 text-xs lg:min-h-8"
                        disabled={busy || !password}
                        onClick={() => {
                          if (admitted.current || busy || !password) return;
                          admitted.current = true;
                          clear();
                          manage.mutate({
                            email: address.email,
                            currentPassword: password,
                            action: "remove",
                          });
                        }}
                      >
                        {t(address.verifiedAt ? "remove" : "cancel")}
                      </button>
                    </div>
                  )}
                </li>
              ))}
            </ul>
            {!data.deliveryAvailable && (
              <p className="text-sm text-amber-800">{t("unavailable")}</p>
            )}
            {data.secondaryEmailBindingEnabled &&
              (() => {
                const emailInvalid = !isValidEmailAddress(email);
                const showEmailError = addAttempted && emailInvalid;
                return (
                  <form
                    noValidate
                    className="space-y-1.5"
                    onSubmit={(e) => {
                      e.preventDefault();
                      if (
                        admitted.current ||
                        busy ||
                        !data.deliveryAvailable ||
                        data.emails.length >= 6
                      )
                        return;
                      if (!password || emailInvalid) {
                        markAddAttempted();
                        return;
                      }
                      admitted.current = true;
                      clear();
                      resetAddValidation();
                      request.mutate({
                        email: email.trim(),
                        currentPassword: password,
                      });
                    }}
                  >
                    <div className="flex flex-col gap-2 sm:flex-row sm:items-end">
                      <label className="block min-w-0 flex-1 space-y-1 sm:max-w-sm">
                        <span className="label">{t("addLabel")}</span>
                        <input
                          type="email"
                          autoComplete="email"
                          spellCheck={false}
                          aria-invalid={showEmailError ? true : undefined}
                          aria-describedby={
                            showEmailError
                              ? "associated-email-add-limit associated-email-add-error"
                              : "associated-email-add-limit"
                          }
                          value={email}
                          onChange={(e) => setEmail(e.target.value)}
                          maxLength={254}
                          required
                          className="input min-h-11 lg:min-h-10"
                        />
                      </label>
                      <button
                        className="btn-primary min-h-11 shrink-0 lg:min-h-10"
                        disabled={
                          busy ||
                          !data.deliveryAvailable ||
                          data.emails.length >= 6
                        }
                      >
                        {t(busy ? "working" : "add")}
                      </button>
                    </div>
                    <FieldError id="associated-email-add-error">
                      {showEmailError
                        ? validationText("enterValidEmail")
                        : null}
                    </FieldError>
                    <p
                      id="associated-email-add-limit"
                      className="muted text-xs"
                    >
                      {t("limit")}
                    </p>
                  </form>
                );
              })()}
            </div>
            {selected && data.secondaryEmailBindingEnabled && (
              <form
                ref={verifyFormRef}
                noValidate
                className="border-accent-200 bg-accent-50/50 space-y-3 rounded-lg border p-4"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (admitted.current || busy) return;
                  if (!code.trim()) {
                    markVerifyAttempted();
                    return;
                  }
                  admitted.current = true;
                  clear();
                  resetVerifyValidation();
                  confirm.mutate({ email: selected, code });
                }}
              >
                <p className="text-sm font-medium break-all">
                  {t("verifyAddress", { email: selected })}
                </p>
                <div>
                  <CodeInput
                    purpose="email"
                    value={code}
                    onValueChange={setCode}
                    aria-invalid={
                      Boolean(error) || (verifyAttempted && !code.trim())
                    }
                    aria-describedby={
                      [
                        error ? "account-emails-error" : null,
                        verifyAttempted && !code.trim()
                          ? "account-emails-code-error"
                          : null,
                      ]
                        .filter(Boolean)
                        .join(" ") || undefined
                    }
                  />
                  <FieldError id="account-emails-code-error">
                    {verifyAttempted && !code.trim()
                      ? validationText("enterCode")
                      : null}
                  </FieldError>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    className="btn-primary min-h-11 lg:min-h-10"
                    disabled={busy}
                  >
                    {t("verify")}
                  </button>
                  <button
                    type="button"
                    className="btn-secondary min-h-11 lg:min-h-10"
                    disabled={busy || !password || !data.deliveryAvailable}
                    onClick={() => {
                      if (
                        admitted.current ||
                        busy ||
                        !password ||
                        !data.deliveryAvailable
                      )
                        return;
                      admitted.current = true;
                      clear();
                      request.mutate({
                        email: selected,
                        currentPassword: password,
                      });
                    }}
                  >
                    {t("resend")}
                  </button>
                  {!password && data.deliveryAvailable && (
                    <button
                      type="button"
                      className="link inline-flex min-h-11 items-center text-xs lg:min-h-8"
                      onClick={() => passwordInputRef.current?.focus()}
                    >
                      {t("focusPassword")}
                    </button>
                  )}
                </div>
                {!password && data.deliveryAvailable && (
                  <p className="muted text-xs">
                    {t("passwordRequiredToResend")}
                  </p>
                )}
              </form>
            )}
        </>
        {/* Primary replacement has independent password/mailbox proof and does
         * not depend on the optional secondary-address binding gate. */}
        <DisclosureSection title={primary("title")} lifetime="retained">
          <EmailChange embedded />
        </DisclosureSection>
        {notice && (
          <StatusToast
            tone="success"
            announcement="status"
            onDismiss={() => setNotice("")}
          >
            {notice}
          </StatusToast>
        )}
        {refreshFailed && (
          <InlineNotice
            tone="warning"
            announcement="alert"
            action={
              <Button disabled={refreshing} onClick={() => void refreshSaved()}>
                {ui("retry")}
              </Button>
            }
          >
            {recovery("refreshFailed")}
          </InlineNotice>
        )}
        {error && (
          <StatusToast
            id="account-emails-error"
            tone="error"
            announcement="alert"
            onDismiss={clearErrors}
          >
            {localizeAccountError(error.message, locale)}
          </StatusToast>
        )}
      </div>
    </section>
  );
}

/** A dirty draft owns only the fields edited in this tab. Background reads can
 * update untouched choices and availability, while only Cancel or a successful
 * post-save read clears the active edits. */
export function EmailPreferences() {
  const locale = useSafeLocale();
  const t = useTranslations("notificationPreferences");
  const emailText = useTranslations("emailPreferences");
  const recovery = useTranslations("participantRecovery");
  const ui = useTranslations("uiPatterns");
  const settings = api.account.notificationPreferences.useQuery();
  const utils = api.useUtils();
  const denied = useSessionAccessDenied(settings);
  const [saved, setSaved] = useState(false);
  const [draft, setDraft] = useState<NotificationPreferencePatchDraft | null>(
    null,
  );
  const [committed, setCommitted] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [refreshFailed, setRefreshFailed] = useState(false);
  const admitted = useRef(false);
  const refreshSaved = async () => {
    setRefreshing(true);
    try {
      const result = await settings.refetch({ throwOnError: true });
      if (!result.data || !result.isSuccess)
        throw new Error("Preference refresh failed");
      setDraft(null);
      setCommitted(false);
      setRefreshFailed(false);
      return true;
    } catch {
      setRefreshFailed(true);
      return false;
    } finally {
      setRefreshing(false);
    }
  };
  const save = api.account.setNotificationPreferences.useMutation({
    onSuccess: async () => {
      setSaved(true);
      setCommitted(true);
      void Promise.allSettled([
        utils.notification.unreadCount.invalidate(),
        utils.notification.list.invalidate(),
      ]);
      await refreshSaved();
    },
    onSettled: () => {
      admitted.current = false;
    },
  });
  const retrySaved = () => {
    void refreshSaved().then((refreshed) => {
      if (refreshed) save.reset?.();
    });
  };
  const retry = () => {
    if (committed) void refreshSaved();
    else void settings.refetch();
  };
  const feedback = (
    <QueryFeedback
      hasData={!!settings.data}
      loading={!settings.data && !settings.error}
      error={!!settings.error && !committed}
      retrying={settings.isFetching}
      loadingTitle={recovery("loading")}
      errorTitle={recovery(settings.data ? "refreshFailed" : "loadFailed")}
      retryLabel={ui("retry")}
      onRetry={retry}
    />
  );
  if (denied || !settings.data) {
    return (
      <section
        id="notification-preferences"
        className="card scroll-mt-24 space-y-4 p-4 sm:p-5"
      >
        <div>
          <h2 className="section-title">{t("title")}</h2>
          <p className="muted mt-1 text-sm">{t("help")}</p>
        </div>
        {denied ? (
          <StatePanel
            kind="denied"
            title={recovery("accessDenied")}
            action={
              <Button
                onClick={retry}
                disabled={settings.isFetching || refreshing}
              >
                {ui("retry")}
              </Button>
            }
          />
        ) : (
          feedback
        )}
      </section>
    );
  }
  const data = settings.data;
  const preferences = resolveDisplayedNotificationPreferences(data, draft);
  const blocked =
    !!settings.error ||
    save.isPending ||
    committed ||
    refreshing ||
    refreshFailed;
  return (
    <section
      id="notification-preferences"
      className="card scroll-mt-24 space-y-4 p-4 sm:p-5"
    >
      <div>
        <h2 className="section-title">{t("title")}</h2>
        <p className="muted mt-1 text-sm">{t("help")}</p>
      </div>
      {feedback}
      {!data.emailEnabled && (
        <p className="rounded-lg bg-slate-50 p-3 text-sm text-slate-600">
          {t("disabled")}
        </p>
      )}
      <form
        className="space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          if (blocked || admitted.current) return;
          admitted.current = true;
          setSaved(false);
          // Submit only the fields edited in this draft alongside their baseline
          // values and policy locks captured when editing started, so saving one
          // field (such as email language) cannot overwrite another tab's opt-out.
          save.mutate(buildSetNotificationPreferencesPayload(data, draft));
        }}
      >
        <fieldset
          disabled={blocked}
          className="space-y-5 disabled:opacity-60"
        >
          <label className="block space-y-1">
            <span id="email-language-label" className="label">
              {emailText("language")}
            </span>
            <select
              className="select min-h-11 w-full sm:max-w-xs lg:min-h-10"
              value={preferences.emailLocale}
              aria-labelledby="email-language-label"
              aria-describedby="email-language-help"
              onChange={(event) => {
                setSaved(false);
                setDraft((current) =>
                  editEmailLocale(data, current, event.target.value),
                );
              }}
            >
              <option value="en">{emailText("english")}</option>
              <option value="zh">{emailText("chinese")}</option>
            </select>
            <span id="email-language-help" className="muted block text-xs">
              {emailText("languageHelp")}
            </span>
          </label>
          <NotificationPreferenceFields
            rows={data.categories}
            choices={preferences.categories}
            disabled={blocked}
            emailEnabled={data.emailEnabled}
            onChange={(choice) => {
              setSaved(false);
              setDraft((current) =>
                editNotificationCategoryChoice(data, current, choice),
              );
            }}
            onBatchChange={(categories) => {
              setSaved(false);
              setDraft((current) =>
                editNotificationCategoryBatch(data, current, categories),
              );
            }}
          />
          <label
            className={`flex min-h-11 items-start gap-3 rounded-xl border border-slate-200 bg-white px-4 py-3.5 ${!data.emailEnabled ? "cursor-not-allowed" : "cursor-pointer"}`}
          >
            <input
              type="checkbox"
              className="accent-accent-600 mt-0.5 h-4 w-4 shrink-0"
              disabled={!data.emailEnabled}
              checked={
                data.emailEnabled
                  ? preferences.emailSecondaryRecipients
                  : data.emailSecondaryRecipients
              }
              onChange={(event) => {
                setSaved(false);
                setDraft((current) =>
                  editSecondaryRecipients(data, current, event.target.checked),
                );
              }}
            />
            <span>
              <span className="block text-sm font-medium text-slate-900">
                {emailText("emailSecondaryRecipients")}
              </span>
              <span className="mt-0.5 block text-xs text-slate-600">
                {emailText("emailSecondaryRecipientsHelp")}
              </span>
            </span>
          </label>
        </fieldset>
        <p className="muted text-xs">{t("essential")}</p>
        <FormActions>
          <Button type="submit" variant="primary" disabled={blocked}>
            {t(save.isPending ? "saving" : "save")}
          </Button>
          <Button
            disabled={blocked}
            onClick={() => {
              setDraft(null);
              setSaved(false);
            }}
          >
            {ui("cancel")}
          </Button>
        </FormActions>
        {save.error && (
          <StatusToast
            tone="error"
            announcement="alert"
            autoDismiss={save.error.data?.code !== "CONFLICT"}
            onDismiss={
              save.error.data?.code === "CONFLICT"
                ? undefined
                : () => save.reset?.()
            }
          >
            {localizeAccountError(save.error.message, locale)}
          </StatusToast>
        )}
        {save.error?.data?.code === "CONFLICT" && (
          <Button
            disabled={blocked}
            onClick={() => {
              setSaved(false);
              retrySaved();
            }}
          >
            {t("reload")}
          </Button>
        )}
      </form>
      {saved && (
        <StatusToast
          tone="success"
          announcement="status"
          onDismiss={() => setSaved(false)}
        >
          {t("saved")}
        </StatusToast>
      )}
      {refreshFailed && (
        <InlineNotice
          tone="warning"
          announcement="alert"
          action={
            <Button disabled={refreshing} onClick={retrySaved}>
              {ui("retry")}
            </Button>
          }
        >
          {committed ? recovery("refreshFailed") : t("reloadFailed")}
        </InlineNotice>
      )}
    </section>
  );
}
