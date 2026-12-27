"use client";

import { InlineNotice } from "./ui/patterns";
import { StatusToast } from "./ui/top-toast";
import { FieldError, useFormValidation } from "./ui/form-validation";
import { QueryFeedback } from "./ui/query-feedback";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";
import { api } from "~/trpc/react";
import { useDialog } from "./confirm-dialog";
import { invalidateAndReport } from "~/lib/invalidate-refresh";
import { settleRefreshes } from "~/lib/settle-refreshes";
import { useSessionAccessDenied } from "./session-view-state";
import { translationAccess } from "~/lib/translation-access";
import { localizeAccountErrorOrFallback } from "~/lib/account-error-message";
import { useSafeLocale } from "./use-safe-locale";

/** This lifetime ends on catalogue denial, settling any open confirmation as cancelled. */
function LanguageRemoval({
  label,
  disabled,
  onRemove,
}: {
  label: string;
  disabled: boolean;
  onRemove: () => void;
}) {
  const t = useTranslations();
  const { confirm, dialog } = useDialog();
  return (
    <>
      <button
        type="button"
        className="link-danger control-compact text-xs"
        aria-label={`${t("localization.removeLanguage")}: ${label}`}
        disabled={disabled}
        onClick={async () => {
          if (disabled) return;
          if (
            await confirm({
              title: t("localization.confirmRemoveLanguage", { label }),
              confirmLabel: t("common.delete"),
              cancelLabel: t("common.cancel"),
              danger: true,
            })
          )
            onRemove();
        }}
      >
        {t("localization.removeLanguage")}
      </button>
      {dialog}
    </>
  );
}

/** Separate catalog administration from translator-only text editing and catalog creation. */
export function LanguagesPanel({
  canAdd,
  concealed = false,
}: {
  canAdd: boolean;
  concealed?: boolean;
}) {
  const t = useTranslations();
  const validationText = useTranslations("formValidation");
  const { formRef, attempted, markAttempted, resetValidation } =
    useFormValidation<HTMLFormElement>();
  const locale = useSafeLocale();
  const identity = api.account.me.useQuery();
  const eligible =
    !identity.error &&
    ["HEAD", "ADMIN", "COORDINATOR"].includes(identity.data?.role ?? "");
  const utils = api.useUtils();
  const languages = api.i18n.managedLanguages.useQuery(undefined, {
    enabled: !concealed,
  });
  const canManage = api.i18n.canManageLanguages.useQuery(undefined, {
    enabled: !concealed,
  });
  const list = languages.data ?? [];
  const [refreshError, setRefreshError] = useState<Error | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [savedToastKey, setSavedToastKey] = useState(0);
  const admission = useRef(false);
  const readLock = useRef(false);
  const synchronizationAllowed = useRef(false);
  const ownerActive = useRef(false);
  useEffect(() => {
    ownerActive.current = true;
    return () => {
      ownerActive.current = false;
    };
  }, []);
  const settled = () => {
    admission.current = false;
  };

  const invalidate = async () => {
    setRefreshing(true);
    try {
      if (!ownerActive.current || !synchronizationAllowed.current)
        throw new Error(t("localization.languagesReadFailed"));
      await settleRefreshes([
        () => invalidateAndReport(utils.i18n.managedLanguages),
        () => invalidateAndReport(utils.i18n.languages),
        async () => {
          await canManage.refetch({ throwOnError: true });
        },
        async () => {
          await identity.refetch({ throwOnError: true });
        },
      ]);
      reorder.reset?.();
      setEnabled.reset?.();
      del.reset?.();
      setRefreshError(null);
    } catch (error) {
      setRefreshError(
        error instanceof Error ? error : new Error(String(error)),
      );
    } finally {
      setRefreshing(false);
    }
  };
  const add = api.i18n.addLanguage.useMutation({
    onSettled: settled,
    onSuccess: async () => {
      setCode("");
      setLabel("");
      setSavedToastKey((value) => value + 1);
      await invalidate();
    },
  });
  const reorder = api.i18n.reorderLanguages.useMutation({
    onSuccess: async () => {
      setSavedToastKey((value) => value + 1);
      await invalidate();
    },
    onSettled: settled,
  });
  const del = api.i18n.deleteLanguage.useMutation({
    onSuccess: async () => {
      setSavedToastKey((value) => value + 1);
      await invalidate();
    },
    onSettled: settled,
  });
  const setEnabled = api.i18n.setLanguageEnabled.useMutation({
    onSuccess: async () => {
      setSavedToastKey((value) => value + 1);
      await invalidate();
    },
    onSettled: settled,
  });

  const missingRead = [languages, canManage, identity].some(
    (query) => query.isSuccess && query.data == null,
  );
  const readError =
    languages.error ??
    canManage.error ??
    identity.error ??
    (missingRead ? new Error(t("localization.languagesReadFailed")) : null);
  const denied = useSessionAccessDenied(
    ...[languages, canManage, identity].map((query) => ({
      ...query,
      isSuccess: query.isSuccess && query.data != null,
    })),
  );
  useLayoutEffect(() => {
    synchronizationAllowed.current =
      !concealed && !denied && translationAccess(identity.data).enter;
  }, [concealed, denied, identity.data]);
  const busy =
    concealed ||
    add.isPending ||
    reorder.isPending ||
    del.isPending ||
    setEnabled.isPending ||
    refreshing ||
    !!readError ||
    !!refreshError ||
    languages.isLoading ||
    canManage.isLoading ||
    identity.isLoading ||
    !languages.data ||
    canManage.data === undefined ||
    !identity.data;
  const catalogError = [reorder.error, del.error, setEnabled.error].find(
    (error) => error && !error.data?.approvalId,
  );
  const catalogConflict =
    catalogError?.data?.code === "CONFLICT" ||
    catalogError?.data?.code === "NOT_FOUND";
  const catalogBusy = busy || catalogConflict;
  const canRemove = useRef<(code: string) => boolean>(() => false);
  useLayoutEffect(() => {
    // Deferred confirmations consult only the latest committed authority.
    canRemove.current = (code) =>
      ownerActive.current &&
      !catalogBusy &&
      !denied &&
      eligible &&
      canManage.data === true &&
      !!languages.data?.some(
        (language) => language.code === code && !language.builtIn,
      );
  }, [catalogBusy, denied, eligible, canManage.data, languages.data]);

  const [code, setCode] = useState("");
  const [label, setLabel] = useState("");

  const reloadOnConflict = async () => {
    if (
      !ownerActive.current ||
      refreshing ||
      readLock.current ||
      admission.current
    )
      return;
    readLock.current = true;
    setRefreshing(true);
    try {
      if (!synchronizationAllowed.current)
        throw new Error(t("localization.languagesReadFailed"));
      await settleRefreshes([
        async () => {
          const result = await languages.refetch({ throwOnError: true });
          if (result?.error) {
            throw result.error instanceof Error
              ? result.error
              : new Error(result.error.message);
          }
        },
        async () => {
          const result = await canManage.refetch({ throwOnError: true });
          if (result?.error) {
            throw result.error instanceof Error
              ? result.error
              : new Error(result.error.message);
          }
        },
        async () => {
          const result = await identity.refetch({ throwOnError: true });
          if (result?.error) {
            throw result.error instanceof Error
              ? result.error
              : new Error(result.error.message);
          }
        },
        () => invalidateAndReport(utils.i18n.languages),
      ]);
      if (!ownerActive.current) return;
      reorder.reset?.();
      setEnabled.reset?.();
      del.reset?.();
      setRefreshError(null);
    } catch (error) {
      if (!ownerActive.current) return;
      setRefreshError(
        error instanceof Error ? error : new Error(String(error)),
      );
    } finally {
      readLock.current = false;
      if (ownerActive.current) setRefreshing(false);
    }
  };

  const move = (index: number, dir: -1 | 1) => {
    const next = [...list];
    const j = index + dir;
    if (
      !ownerActive.current ||
      !eligible ||
      catalogBusy ||
      readLock.current ||
      admission.current ||
      j < 0 ||
      j >= next.length
    )
      return;
    const expectedCodes = list.map((l) => l.code);
    [next[index], next[j]] = [next[j]!, next[index]!];
    reorder.reset?.();
    setEnabled.reset?.();
    del.reset?.();
    admission.current = true;
    reorder.mutate({ codes: next.map((l) => l.code), expectedCodes });
  };
  const retryRead = () => {
    if (
      !ownerActive.current ||
      refreshing ||
      readLock.current ||
      admission.current
    )
      return;
    if (refreshError && !denied) {
      readLock.current = true;
      void invalidate().finally(() => {
        readLock.current = false;
      });
      return;
    }
    readLock.current = true;
    setRefreshing(true);
    void settleRefreshes([
      async () => {
        await languages.refetch();
      },
      async () => {
        await canManage.refetch();
      },
      async () => {
        await identity.refetch();
      },
    ])
      .catch(() => undefined)
      .finally(() => {
        readLock.current = false;
        setRefreshing(false);
      });
  };

  if (concealed) return null;
  if (denied)
    return (
      <div className="space-y-2">
        <p role="alert">{t("translationEditor.noAccess")}</p>
        <button
          type="button"
          className="btn-secondary"
          disabled={refreshing}
          onClick={retryRead}
        >
          {t("uiPatterns.retry")}
        </button>
      </div>
    );
  const feedback = (
    <QueryFeedback
      hasData={languages.data != null}
      loading={languages.isLoading || canManage.isLoading || identity.isLoading}
      error={!!(readError ?? refreshError)}
      retrying={refreshing}
      loadingTitle={t("translationEditor.loading")}
      errorTitle={t("localization.languagesReadFailed")}
      errorDetail={(readError ?? refreshError)?.message}
      retryLabel={t("uiPatterns.retry")}
      onRetry={retryRead}
    />
  );
  // An unavailable initial catalogue is not an empty, editable configuration.
  // Cached rows and unfinished fields stay mounted beside read-only recovery.
  if (languages.data == null) return feedback;

  return (
    <section className="card space-y-3 p-5">
      {savedToastKey > 0 && !refreshError && (
        <StatusToast
          key={savedToastKey}
          tone="success"
          announcement="status"
          onDismiss={() => setSavedToastKey(0)}
        >
          {t("localization.languageSaved")}
        </StatusToast>
      )}
      <h2 className="section-title">{t("localization.languagesHeading")}</h2>
      {feedback}
      <div className="rounded-lg border border-sky-100 bg-sky-50 px-3 py-2 text-sm text-sky-900">
        {t("localization.languagesHelp")}
      </div>

      <p className="muted text-sm">{t("approvals.sensitiveHelp")}</p>
      <ul className="divide-y divide-slate-100 border-t border-slate-100">
        {list.map((l, i) => (
          <li
            key={l.code}
            className="flex flex-col gap-2 py-3 last:pb-0 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between"
          >
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <span
                className="font-medium text-slate-800"
                lang={l.code}
                translate="no"
              >
                {l.label}
              </span>
              <code className="text-xs text-slate-600">{l.code}</code>
              {l.builtIn && (
                <span className="badge-slate">{t("localization.builtIn")}</span>
              )}
              <span
                className={
                  l.enabled ? "badge-green" : "badge-slate"
                }
              >
                {l.enabled
                  ? t("localization.enabled")
                  : t("localization.disabled")}
              </span>
              {l.code === "en" && (
                <span className="text-xs text-slate-600">
                  {t("localization.required")}
                </span>
              )}
            </div>
            {canManage.data && eligible && (
              <div className="flex flex-wrap items-center gap-1 sm:ms-auto">
                <button
                  type="button"
                  className="btn-secondary control-compact min-w-11 lg:min-w-9"
                  aria-label={`${l.enabled ? t("localization.disableLanguage") : t("localization.enableLanguage")}: ${l.label}`}
                  disabled={l.code === "en" || catalogBusy}
                  onClick={() => {
                    if (
                      !ownerActive.current ||
                      catalogBusy ||
                      readLock.current ||
                      admission.current
                    )
                      return;
                    reorder.reset?.();
                    setEnabled.reset?.();
                    del.reset?.();
                    admission.current = true;
                    setEnabled.mutate({
                      code: l.code,
                      enabled: !l.enabled,
                      expectedEnabled: l.enabled,
                    });
                  }}
                >
                  {l.enabled
                    ? t("localization.disableLanguage")
                    : t("localization.enableLanguage")}
                </button>
                <button
                  type="button"
                  className="btn-secondary control-compact min-w-11 lg:min-w-9"
                  aria-label={`${t("localization.moveUp")}: ${l.label}`}
                  disabled={i === 0 || catalogBusy}
                  onClick={() => move(i, -1)}
                >
                  ↑
                </button>
                <button
                  type="button"
                  className="btn-secondary control-compact min-w-11 lg:min-w-9"
                  aria-label={`${t("localization.moveDown")}: ${l.label}`}
                  disabled={i === list.length - 1 || catalogBusy}
                  onClick={() => move(i, 1)}
                >
                  ↓
                </button>
                {!l.builtIn && (
                  <LanguageRemoval
                    label={l.label}
                    disabled={catalogBusy}
                    onRemove={() => {
                      // Confirmation can outlive the render that opened it.
                      if (
                        !canRemove.current(l.code) ||
                        readLock.current ||
                        admission.current
                      )
                        return;
                      reorder.reset?.();
                      setEnabled.reset?.();
                      del.reset?.();
                      admission.current = true;
                      del.mutate({ code: l.code });
                    }}
                  />
                )}
              </div>
            )}
          </li>
        ))}
      </ul>

      {/* Adding catalogs remains an explicit translator capability. */}
      {canAdd && translationAccess(identity.data).edit && (
        <>
          <form
            ref={formRef}
            noValidate
            className="flex flex-wrap items-start gap-2 border-t border-slate-100 pt-3"
            onSubmit={(e) => {
              e.preventDefault();
              if (
                !ownerActive.current ||
                busy ||
                readLock.current ||
                admission.current
              )
                return;
              if (!code.trim() || !label.trim()) {
                markAttempted();
                return;
              }
              resetValidation();
              admission.current = true;
              add.mutate({ code: code.trim(), label: label.trim() });
            }}
          >
            {/* Names stay visible after typing; the row aligns the actual input boxes. */}
            <div className="w-36 max-w-full">
              <label className="block space-y-1">
                <span className="label">{t("localization.addLanguageCode")}</span>
                <input
                  className="input lg:min-h-10"
                  autoComplete="off"
                  spellCheck={false}
                  value={code}
                  disabled={busy}
                  aria-invalid={attempted && !code.trim() ? true : undefined}
                  aria-describedby={
                    attempted && !code.trim() ? "lang-code-error" : undefined
                  }
                  onChange={(e) => setCode(e.target.value)}
                />
              </label>
              <FieldError id="lang-code-error">
                {attempted && !code.trim()
                  ? validationText("requiredField")
                  : null}
              </FieldError>
            </div>
            <div className="w-56 max-w-full">
              <label className="block space-y-1">
                <span className="label">{t("localization.addLanguageName")}</span>
                <input
                  className="input lg:min-h-10"
                  value={label}
                  disabled={busy}
                  aria-invalid={attempted && !label.trim() ? true : undefined}
                  aria-describedby={
                    attempted && !label.trim() ? "lang-name-error" : undefined
                  }
                  onChange={(e) => setLabel(e.target.value)}
                />
              </label>
              <FieldError id="lang-name-error">
                {attempted && !label.trim()
                  ? validationText("enterName")
                  : null}
              </FieldError>
            </div>
            <button
              className="btn-secondary control-standard mt-6"
              disabled={busy}
            >
              {t("localization.addLanguageBtn")}
            </button>
          </form>
          <p className="muted text-xs">{t("localization.newLanguageHint")}</p>
        </>
      )}
      {[add.error, reorder.error, del.error, setEnabled.error].some(
        (error) => error?.data?.approvalId,
      ) && (
        <InlineNotice tone="warning" announcement="status">
          {t("approvals.queuedBody")}
        </InlineNotice>
      )}
      {add.error && !add.error.data?.approvalId && (
        <p role="alert" className="text-sm text-red-600">
          {localizeAccountErrorOrFallback(
            add.error.message,
            locale,
            t("errorRecovery.generic"),
          )}
        </p>
      )}
      {(() => {
        if (!catalogError) return null;
        const isConflict = catalogError.data?.code === "CONFLICT";
        const isNotFound = catalogError.data?.code === "NOT_FOUND";
        const message = localizeAccountErrorOrFallback(
          catalogError.message,
          locale,
          isNotFound
            ? t("errorRecovery.notFound")
            : isConflict
              ? t("errorRecovery.conflict")
              : t("errorRecovery.generic"),
        );
        if (isConflict || isNotFound) {
          return (
            <InlineNotice
              tone="error"
              announcement={readError || refreshError ? "status" : "alert"}
              action={
                <button
                  type="button"
                  className="btn-secondary control-compact"
                  disabled={
                    refreshing ||
                    add.isPending ||
                    reorder.isPending ||
                    del.isPending ||
                    setEnabled.isPending
                  }
                  onClick={() => void reloadOnConflict()}
                >
                  {t("profileCompletion.reload")}
                </button>
              }
            >
              {message}
            </InlineNotice>
          );
        }
        return (
          <p role="alert" className="text-sm text-red-600">
            {message}
          </p>
        );
      })()}
    </section>
  );
}
