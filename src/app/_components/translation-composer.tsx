"use client";
import { useContext, useId, useLayoutEffect, useRef, useState } from "react";
import { QueryClientContext } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";
import { localeDirection } from "~/i18n/config";
import { api } from "~/trpc/react";
import { getQueryKey } from "@trpc/react-query";
import { localizeAccountErrorOrFallback } from "~/lib/account-error-message";
import {
  errorRecoveryKey,
  type ClientErrorLike,
} from "~/lib/client-error-message";
import { translationAccess } from "~/lib/translation-access";
import {
  invalidateAndReport,
  refreshAndRead,
  resolveTrpcQueryKey,
} from "~/lib/invalidate-refresh";
import { settleRefreshes } from "~/lib/settle-refreshes";
import { useSessionAccessDenied } from "./session-view-state";
import { useUnsavedChangesGuard } from "./use-unsaved-changes-guard";
import { viewAccessDenied } from "~/lib/session-view-state";
import { FieldError, useFormValidation } from "./ui/form-validation";
import { Markdown } from "./markdown";
import {
  useTranslationIntent,
  type TranslationIntentHandlers,
} from "./use-translation-intent";

type SubmittedTranslation = {
  key: string;
  intent: string;
  actorId: string;
  published: boolean;
  refresh: () => Promise<unknown>;
};
/** A dedicated translator surface avoids granting access to structural publishing controls. */
export function TranslationComposer({
  concealed = false,
  onDirtyChange,
}: {
  concealed?: boolean;
  onDirtyChange?: (dirty: boolean) => void;
} = {}) {
  const t = useTranslations("workflows");
  const saveBoundary = useTranslations("saveBoundary");
  const editor = useTranslations("translationEditor");
  const errorRecovery = useTranslations("errorRecovery");
  const validationText = useTranslations("formValidation");
  const fieldIds = useId();
  const { formRef, attempted, markAttempted, resetValidation } =
    useFormValidation<HTMLFormElement>();
  const [previewMarkdown, setPreviewMarkdown] = useState(false);
  const me = api.account.me.useQuery();
  const access = translationAccess(me.data);
  const capabilityRevoked = useRef(false);
  const synchronizationAllowed = useRef(false);
  const ownerActive = useRef(false);
  useLayoutEffect(() => {
    ownerActive.current = true;
    return () => {
      ownerActive.current = false;
    };
  }, []);
  const initialLocale = useLocale();
  const [locale, setLocale] = useState(initialLocale);
  const [kind, setKind] = useState("content");
  const [target, setTarget] = useState("");
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const admission = useRef(false);
  const [admitted, setAdmitted] = useState(false);
  const submitted = useRef<SubmittedTranslation | null>(null);
  const currentActor = useRef(me.data?.id);
  const accepted = useRef(new Map<string, string>());
  const [receipts, setReceipts] = useState<
    Record<string, { intent: string; published: boolean }>
  >({});
  const [syncing, setSyncing] = useState(false);
  const [refreshError, setRefreshError] = useState<Error | null>(null);
  // Destination, language and content type form the draft identity. Moving to a
  // different context does not publish, copy into it, or discard the previous text.
  const drafts = useRef(new Map<string, { title: string; body: string }>());
  const destinations = useRef(new Map<string, string>());
  const [dirtyDraftKeys, setDirtyDraftKeys] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const capabilityPruned = useRef(false);
  const contextKey = (type: string, language: string) =>
    JSON.stringify([type, language]);
  const draftKey = (type: string, language: string, id: string) =>
    JSON.stringify([type, language, id]);
  // Callback guards follow committed authority. An abandoned render cannot
  // revoke another context's retained admitted/accepted input.
  useLayoutEffect(() => {
    capabilityRevoked.current = !!(
      me.isSuccess &&
      me.data &&
      !me.error &&
      !access.edit
    );
    currentActor.current = me.data?.id;
    if (
      me.isSuccess &&
      me.data &&
      !me.error &&
      !access.edit &&
      !capabilityPruned.current
    ) {
      capabilityPruned.current = true;
      const retained = new Map<string, { title: string; body: string }>();
      const retain = (key: string, value: string) => {
        const [savedTitle, savedBody] = JSON.parse(value) as [string, string];
        retained.set(key, { title: savedTitle, body: savedBody });
        const [type, language, id] = JSON.parse(key) as [
          string,
          string,
          string,
        ];
        destinations.current.set(contextKey(type, language), id);
      };
      destinations.current.clear();
      for (const [key, value] of accepted.current) retain(key, value);
      // A revoke may arrive after admission but before its response. Preserve the
      // captured payload and receipt ownership while discarding unrelated edits.
      if (admission.current && submitted.current)
        retain(submitted.current.key, submitted.current.intent);
      drafts.current = retained;
      setDirtyDraftKeys(new Set());
      const current = retained.get(draftKey(kind, locale, target));
      if (!current) setTarget("");
      setTitle(current?.title ?? "");
      setBody(current?.body ?? "");
    }
    if (me.isSuccess && access.edit && !me.error)
      capabilityPruned.current = false;
  }, [me.isSuccess, me.data, me.error, access.edit, kind, locale, target]);
  const languages = api.i18n.managedLanguages.useQuery(undefined, {
    enabled: !concealed && access.edit,
  });
  const contentInput = { locale };
  const content = api.home.content.useQuery(contentInput, {
    enabled: !concealed && access.edit && kind === "content",
  });
  const englishContentInput = { locale: "en" } as const;
  const englishContentEnabled =
    !concealed &&
    access.edit &&
    kind === "content" &&
    locale !== "en" &&
    Boolean(target);
  const englishContent = api.home.content.useQuery(englishContentInput, {
    enabled: englishContentEnabled,
  });
  const news = api.home.news.useQuery(undefined, {
    enabled: !concealed && access.edit && kind === "news",
  });
  const sections = api.home.sections.useQuery(undefined, {
    enabled: !concealed && access.edit && kind === "sections",
  });
  const pages = api.home.pages.useQuery(undefined, {
    enabled: !concealed && access.edit && kind === "pages",
  });
  const queryClient = useContext(QueryClientContext);
  const utils = api.useUtils();
  const refreshDestination = async () => {
    const data =
      kind === "content"
        ? await refreshAndRead(utils.home.content, { locale }, [], {
            queryClient,
            queryKey: resolveTrpcQueryKey(api.home.content, { locale }),
          })
        : kind === "news"
          ? await refreshAndRead(utils.home.news, undefined, [], {
              queryClient,
              queryKey: resolveTrpcQueryKey(api.home.news, undefined),
            })
          : kind === "sections"
            ? await refreshAndRead(utils.home.sections, undefined, [], {
                queryClient,
                queryKey: resolveTrpcQueryKey(api.home.sections, undefined),
              })
            : await refreshAndRead(utils.home.pages, undefined, [], {
                queryClient,
                queryKey: resolveTrpcQueryKey(api.home.pages, undefined),
              });
    if (data == null) throw new Error(editor("readFailed"));
  };
  const refreshAccepted = async (origin = submitted.current) => {
    setSyncing(true);
    try {
      if (
        !origin ||
        currentActor.current !== origin.actorId ||
        !ownerActive.current ||
        !synchronizationAllowed.current
      )
        throw new Error(editor("acceptedRefreshFailed"));
      // Wait for active `home` and review invalidations to settle before reading
      // the captured origin so active reads complete ahead of origin recovery.
      const invalidations = await Promise.allSettled([
        invalidateAndReport(utils.translationReview.list),
        ...(utils.translationReview.pendingCount
          ? [invalidateAndReport(utils.translationReview.pendingCount)]
          : []),
        invalidateAndReport(utils.home),
      ]);
      if (
        currentActor.current !== origin.actorId ||
        !ownerActive.current ||
        !synchronizationAllowed.current
      )
        throw new Error(editor("acceptedRefreshFailed"));
      for (const result of invalidations) {
        if (
          result.status === "rejected" &&
          viewAccessDenied(result.reason as { data?: { code?: string } })
        )
          throw result.reason as unknown;
      }
      await settleRefreshes([
        async () => {
          for (const result of invalidations)
            if (result.status === "rejected") throw result.reason as unknown;
        },
        async () => {
          await origin.refresh();
        },
        async () => {
          await me.refetch({ throwOnError: true });
        },
        async () => {
          await languages.refetch({ throwOnError: true });
        },
      ]);
      setRefreshError(null);
    } catch (error) {
      setRefreshError(
        error instanceof Error ? error : new Error(String(error)),
      );
    } finally {
      setSyncing(false);
    }
  };
  // Raw transport never releases admission: a lost response is still unknown.
  const saveContent = api.home.setContent.useMutation({ retry: false });
  const saveNews = api.home.setNewsTranslation.useMutation({ retry: false });
  const saveSection = api.home.setSectionTranslation.useMutation({
    retry: false,
  });
  const savePage = api.home.setPageTitle.useMutation({ retry: false });
  // Outcomes describe the submitted form only, never another language or destination.
  const resetOutcome = () => {
    saveContent.reset();
    saveNews.reset();
    saveSection.reset();
    savePage.reset();
  };
  const options =
    kind === "content"
      ? (content.data ?? [])
          .filter((x) => x.kind !== "image")
          .map((x) => ({
            id: x.key,
            label: x.default ?? x.key,
            title: "",
            body: x.override ?? x.default ?? "",
          }))
      : kind === "news"
        ? (news.data ?? []).map((x) => {
            const tr =
              x.translations.find((v) => v.locale === locale) ??
              x.translations.find((v) => v.locale === "en");
            return {
              id: x.id,
              label: tr?.title ?? x.id,
              title: tr?.title ?? "",
              body: tr?.body ?? "",
            };
          })
        : kind === "sections"
          ? (sections.data ?? []).map((x) => {
              const tr =
                x.translations.find((v) => v.locale === locale) ??
                x.translations.find((v) => v.locale === "en");
              return {
                id: x.id,
                label: tr?.title ?? x.id,
                title: tr?.title ?? "",
                body: tr?.body ?? "",
              };
            })
          : (pages.data ?? []).map((x) => {
              const titles = x.title as Record<string, string>;
              const localizedTitle = (titles[locale] ?? "").trim();
              const displayTitle =
                localizedTitle.length > 0
                  ? localizedTitle
                  : (titles.en ?? "").trim();
              return {
                id: x.id,
                label: displayTitle ? `${displayTitle} (${x.slug})` : x.slug,
                title: "",
                body: titles[locale] ?? "",
              };
            });
  const englishSource = (() => {
    if (locale === "en" || !target) return null;
    if (kind === "content") {
      const row = (englishContent.data ?? []).find((x) => x.key === target);
      return row ? { title: null, body: row.override ?? row.default ?? "" } : null;
    }
    if (kind === "news") {
      const row = (news.data ?? []).find((x) => x.id === target);
      const enTr = row?.translations.find((v) => v.locale === "en");
      return enTr ? { title: enTr.title, body: enTr.body } : null;
    }
    if (kind === "sections") {
      const row = (sections.data ?? []).find((x) => x.id === target);
      const enTr = row?.translations.find((v) => v.locale === "en");
      return enTr ? { title: enTr.title, body: enTr.body } : null;
    }
    const row = (pages.data ?? []).find((x) => x.id === target);
    const enTitle = row ? (row.title as Record<string, string>).en : undefined;
    return enTitle != null ? { title: null, body: enTitle } : null;
  })();
  const destinationRead =
    kind === "content"
      ? content
      : kind === "news"
        ? news
        : kind === "sections"
          ? sections
          : pages;
  const loading =
    me.isLoading || languages.isLoading || destinationRead.isLoading;
  const missingRead = [me, languages, destinationRead].some(
    (query) => query.isSuccess && query.data == null,
  );
  const readError =
    me.error ??
    languages.error ??
    destinationRead.error ??
    (missingRead ? new Error(editor("readFailed")) : null);
  // Bind only the selected destination; inactive branches cannot satisfy its read.
  const destinationKey =
    kind === "content"
      ? getQueryKey(api.home.content, contentInput, "query")
      : kind === "news"
        ? getQueryKey(api.home.news, undefined, "query")
        : kind === "sections"
          ? getQueryKey(api.home.sections, undefined, "query")
          : getQueryKey(api.home.pages, undefined, "query");
  const denied = useSessionAccessDenied(
    ...[
      { ...me, queryKey: getQueryKey(api.account.me, undefined, "query") },
      {
        ...languages,
        queryKey: getQueryKey(api.i18n.managedLanguages, undefined, "query"),
      },
      {
        ...destinationRead,
        denialKey: "destination",
        queryKey: destinationKey,
      },
      ...(englishContentEnabled
        ? [
            {
              ...englishContent,
              denialKey: "english-source",
              queryKey: getQueryKey(
                api.home.content,
                englishContentInput,
                "query",
              ),
            },
          ]
        : []),
    ].map((query) => ({
      ...query,
      isSuccess: query.isSuccess && query.data != null,
    })),
  );
  const englishSourceQuery =
    kind === "content" ? englishContent : destinationRead;
  const englishSourceMissing =
    englishSourceQuery.isSuccess && englishSourceQuery.data == null;
  const englishSourceError =
    englishSourceQuery.error ??
    (englishSourceMissing ? new Error(editor("readFailed")) : null);
  const englishSourceLoading =
    englishSourceQuery.isLoading ||
    (!englishSourceQuery.isSuccess && !englishSourceError);
  useLayoutEffect(() => {
    synchronizationAllowed.current = !concealed && !denied && access.edit;
  });
  const controller = useTranslationIntent({
    actorId: !me.error && !denied ? me.data?.id : null,
    mode: access.publish ? "PUBLISH" : "DRAFT",
    canSubmit: !concealed && !denied && !me.error && access.edit,
    refreshAuthority: async () => {
      const result = await me.refetch({ throwOnError: true });
      const fresh = translationAccess(result.data);
      return {
        actorId: result.data?.id ?? null,
        mode: fresh.publish ? ("PUBLISH" as const) : ("DRAFT" as const),
        canSubmit: !!result.data && fresh.edit,
      };
    },
  });
  // Logical admission can finish via GET/Stop while the old HTTP call hangs.
  const pending = syncing || controller.pending || admitted;
  const key = draftKey(kind, locale, target);
  const receipt = receipts[key];
  const intent = JSON.stringify([title, body]);
  const alreadyAccepted = receipt?.intent === intent;
  const selectedOption = options.find((o) => o.id === target);
  const currentDraftDirty = Boolean(
    target &&
      !alreadyAccepted &&
      (selectedOption
        ? title !== selectedOption.title || body !== selectedOption.body
        : dirtyDraftKeys.has(key) || title.trim() || body.trim()),
  );
  let hasOtherDirtyDraft = false;
  for (const dirtyKey of dirtyDraftKeys) {
    if (dirtyKey !== key) {
      hasOtherDirtyDraft = true;
      break;
    }
  }
  const hasUnsavedDraft = currentDraftDirty || hasOtherDirtyDraft;
  const unsavedGuardActive = !concealed && access.edit && hasUnsavedDraft;
  // When hosted inside `<Activity>` (TranslationEditor), lift dirty state to the
  // parent so `<Activity mode="hidden">` effect cleanups do not disarm `beforeunload`.
  useUnsavedChangesGuard(onDirtyChange ? false : unsavedGuardActive);
  useLayoutEffect(() => {
    onDirtyChange?.(unsavedGuardActive);
  }, [onDirtyChange, unsavedGuardActive]);
  const rememberDraft = () => {
    destinations.current.set(contextKey(kind, locale), target);
    if (target) {
      drafts.current.set(key, { title, body });
      setDirtyDraftKeys((previous) => {
        const hasKey = previous.has(key);
        if (currentDraftDirty === hasKey) return previous;
        const next = new Set(previous);
        if (currentDraftDirty) next.add(key);
        else next.delete(key);
        return next;
      });
    }
  };
  const changeContext = (nextKind: string, nextLocale: string) => {
    rememberDraft();
    resetOutcome();
    resetValidation();
    setPreviewMarkdown(false);
    const nextTarget =
      destinations.current.get(contextKey(nextKind, nextLocale)) ?? "";
    const draft = drafts.current.get(
      draftKey(nextKind, nextLocale, nextTarget),
    );
    setKind(nextKind);
    setLocale(nextLocale);
    setTarget(nextTarget);
    setTitle(draft?.title ?? "");
    setBody(draft?.body ?? "");
  };
  const blocked =
    concealed ||
    pending ||
    controller.blocked ||
    loading ||
    !!readError ||
    !!refreshError ||
    !access.edit;
  const retryRead = async () => {
    if (!ownerActive.current || concealed || admission.current || syncing)
      return;
    if (refreshError && !denied) {
      admission.current = true;
      setAdmitted(true);
      try {
        await refreshAccepted();
      } finally {
        admission.current = false;
        setAdmitted(false);
      }
      return;
    }
    setSyncing(true);
    try {
      await settleRefreshes([
        async () => {
          await me.refetch();
        },
        async () => {
          await languages.refetch();
        },
        async () => {
          await destinationRead.refetch();
        },
        ...(englishContentEnabled
          ? [
              async () => {
                await englishContent.refetch();
              },
            ]
          : []),
      ]);
    } catch {
      // Each query retains its own read failure and recovery state.
    } finally {
      setSyncing(false);
    }
  };
  const formatErrorMessage = (
    err: { message: string; data?: unknown } | null,
    defaultFallback: string,
  ) => {
    if (!err) return null;
    if (
      err.message === editor("readFailed") ||
      err.message === editor("acceptedRefreshFailed")
    ) {
      return err.message;
    }
    const clientError: ClientErrorLike = {
      message: err.message,
      data:
        "data" in err &&
        err.data &&
        typeof err.data === "object" &&
        "code" in err.data
          ? { code: (err.data as { code?: string | null }).code }
          : undefined,
    };
    const recoveryKey = errorRecoveryKey(clientError);
    const fallback =
      recoveryKey === "errorRecovery.generic"
        ? defaultFallback
        : errorRecovery(recoveryKey.replace(/^errorRecovery\./, ""));
    return localizeAccountErrorOrFallback(
      err.message,
      initialLocale,
      fallback,
    );
  };
  const error =
    saveContent.error ??
    saveNews.error ??
    saveSection.error ??
    savePage.error ??
    refreshError ??
    readError;
  const localizedError = formatErrorMessage(
    error,
    error === refreshError
      ? editor("acceptedRefreshFailed")
      : error === readError
        ? editor("readFailed")
        : errorRecovery("generic"),
  );
  const localizedEnglishSourceError = formatErrorMessage(
    englishSourceError,
    editor("readFailed"),
  );
  if (concealed) return null;
  if (denied || (me.data && !access.edit))
    return (
      <div className="space-y-2">
        <p role="alert">{editor("noAccess")}</p>
        {denied && (
          <button
            type="button"
            className="btn-secondary"
            disabled={pending}
            onClick={() => {
              void retryRead();
            }}
          >
            {editor("retryRead")}
          </button>
        )}
      </div>
    );
  const targetInvalid = !target || !options.some((option) => option.id === target);
  const titleRequired = kind === "news" || kind === "sections";
  const titleInvalid = titleRequired && !title.trim();
  const localeInvalid = !languages.data?.some(
    (language) => language.code === locale,
  );
  const targetErrorId = `${fieldIds}-target-err`;
  const titleErrorId = `${fieldIds}-title-err`;
  return (
    <form
      ref={formRef}
      noValidate
      className="card space-y-4 p-6"
      onSubmit={(e) => {
        e.preventDefault();
        if (
          !ownerActive.current ||
          admission.current ||
          blocked ||
          alreadyAccepted ||
          localeInvalid
        )
          return;
        if (targetInvalid || titleInvalid) {
          markAttempted();
          return;
        }
        resetValidation();
        admission.current = true;
        setAdmitted(true);
        const origin: SubmittedTranslation = {
          key,
          intent,
          actorId: me.data!.id,
          published: access.publish,
          refresh: refreshDestination,
        };
        submitted.current = origin;
        const release = () => {
          if (submitted.current === origin) {
            admission.current = false;
            setAdmitted(false);
          }
        };
        const handlers: TranslationIntentHandlers = {
          onAccepted: async (receipt, { synchronize }) => {
            // Record the original receipt before checking visibility/authority.
            const saved = { ...origin, published: receipt.mode === "PUBLISH" };
            accepted.current.set(origin.key, origin.intent);
            setReceipts((previous) => ({ ...previous, [origin.key]: saved }));
            setDirtyDraftKeys((previous) => {
              if (!previous.has(origin.key)) return previous;
              const next = new Set(previous);
              next.delete(origin.key);
              return next;
            });
            resetOutcome();
            try {
              if (
                synchronize &&
                ownerActive.current &&
                synchronizationAllowed.current &&
                currentActor.current === origin.actorId
              )
                await refreshAccepted(origin);
              else setRefreshError(new Error(editor("acceptedRefreshFailed")));
            } finally {
              release();
            }
          },
          onStopped: () => {
            release();
            resetOutcome();
            // Once a stopped write becomes unsent again, a verified revoke
            // applies the same pruning rule as it does to other unsent edits.
            if (capabilityRevoked.current) {
              drafts.current.delete(origin.key);
              setDirtyDraftKeys((previous) => {
                if (!previous.has(origin.key)) return previous;
                const next = new Set(previous);
                next.delete(origin.key);
                return next;
              });
              setTarget("");
              setTitle("");
              setBody("");
            }
          },
        };
        const attempt =
          kind === "content"
            ? controller.submit(
                "home.setContent",
                { locale, key: target, value: body },
                (input) => saveContent.mutateAsync(input),
                handlers,
              )
            : kind === "news"
              ? controller.submit(
                  "home.setNewsTranslation",
                  { locale, postId: target, title, body },
                  (input) => saveNews.mutateAsync(input),
                  handlers,
                )
              : kind === "sections"
                ? controller.submit(
                    "home.setSectionTranslation",
                    { locale, sectionId: target, title, body },
                    (input) => saveSection.mutateAsync(input),
                    handlers,
                  )
                : controller.submit(
                    "home.setPageTitle",
                    { locale, id: target, value: body },
                    (input) => savePage.mutateAsync(input),
                    handlers,
                  );
        void attempt.then((result) => {
          if (result.status === "BLOCKED") release();
        });
      }}
    >
      <p className="muted text-sm">{saveBoundary("form")}</p>
      <h2 className="section-title">{t("prepareTranslation")}</h2>
      <div className="grid gap-4 sm:grid-cols-2">
        <label>
          <span className="label">{t("contentType")}</span>
          <select
            className="select w-full"
            value={kind}
            aria-label={t("contentType")}
            disabled={pending || controller.blocked}
            onChange={(e) => {
              if (pending || controller.blocked) return;
              changeContext(e.target.value, locale);
            }}
          >
            {["content", "news", "sections", "pages"].map((k) => (
              <option key={k} value={k}>
                {t(k)}
              </option>
            ))}
          </select>
        </label>
        <label>
          <span className="label">{t("locale")}</span>
          <select
            className="select w-full"
            value={locale}
            aria-label={t("locale")}
            disabled={pending || controller.blocked}
            onChange={(e) => {
              if (pending || controller.blocked) return;
              changeContext(kind, e.target.value);
            }}
            required
          >
            {(languages.data ?? []).map((language) => (
              <option
                key={language.code}
                value={language.code}
                lang={language.code}
                translate="no"
              >
                {language.label}
              </option>
            ))}
          </select>
        </label>
      </div>
      <div className="space-y-1">
        <label className="block">
          <span className="label">{t("target")}</span>
          <select
            className="select w-full"
            required
            value={target}
            aria-label={t("target")}
            aria-invalid={attempted && targetInvalid ? true : undefined}
            aria-describedby={
              attempted && targetInvalid ? targetErrorId : undefined
            }
            disabled={pending || controller.blocked || loading || !!readError}
            onChange={(e) => {
              if (pending || controller.blocked || loading || readError) return;
              rememberDraft();
              resetOutcome();
              resetValidation();
              setTarget(e.target.value);
              const value =
                drafts.current.get(draftKey(kind, locale, e.target.value)) ??
                options.find((v) => v.id === e.target.value);
              setTitle(value?.title ?? "");
              setBody(value?.body ?? "");
            }}
          >
            <option value="">—</option>
            {options.map((o) => (
              <option key={o.id} value={o.id}>
                {o.label.slice(0, 100)}
              </option>
            ))}
          </select>
        </label>
        <FieldError id={targetErrorId}>
          {attempted && targetInvalid ? validationText("selectOption") : null}
        </FieldError>
      </div>
      {locale !== "en" && target && (
        <section
          aria-label={editor("englishSource")}
          className="space-y-1.5 rounded-lg border border-slate-200 bg-slate-50 p-3.5 text-sm"
        >
          <p className="text-xs font-semibold text-slate-600">
            {editor("englishSource")}
          </p>
          {englishSourceLoading ? (
            <p role="status" className="muted">
              {editor("loading")}
            </p>
          ) : englishSourceError ? (
            kind === "content" ? (
              <div className="space-y-2">
                <p role="alert" className="text-sm text-red-700">
                  {localizedEnglishSourceError}
                </p>
                <button
                  type="button"
                  className="btn-secondary control-compact text-xs"
                  disabled={englishContent.isFetching}
                  onClick={() => {
                    void englishContent.refetch();
                  }}
                >
                  {editor("retryRead")}
                </button>
              </div>
            ) : (
              <p className="muted">{localizedEnglishSourceError}</p>
            )
          ) : englishSource ? (
            <div lang="en" className="space-y-1 text-slate-800">
              {englishSource.title && (
                <p className="font-semibold [overflow-wrap:anywhere]">
                  {englishSource.title}
                </p>
              )}
              <p className="[overflow-wrap:anywhere] whitespace-pre-wrap">
                {englishSource.body || editor("notSet")}
              </p>
            </div>
          ) : (
            <p className="muted">{editor("notSet")}</p>
          )}
        </section>
      )}
      {titleRequired && (
        <div className="space-y-1">
          <label className="block">
            <span className="label">{t("title")}</span>
            <input
              className="input w-full"
              lang={locale}
              dir={localeDirection(locale)}
              value={title}
              aria-label={t("title")}
              aria-invalid={attempted && titleInvalid ? true : undefined}
              aria-describedby={
                attempted && titleInvalid ? titleErrorId : undefined
              }
              disabled={pending || controller.blocked}
              onChange={(e) => {
                if (pending || controller.blocked) return;
                resetOutcome();
                setTitle(e.target.value);
              }}
              required
              maxLength={200}
            />
          </label>
          <FieldError id={titleErrorId}>
            {attempted && titleInvalid ? validationText("requiredField") : null}
          </FieldError>
        </div>
      )}
      <div className="space-y-1.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <label
            htmlFor={`${fieldIds}-body`}
            className="label mb-0"
          >
            {t("translation")}
          </label>
          {titleRequired && (
            <button
              type="button"
              className="btn-secondary control-compact text-xs"
              aria-pressed={previewMarkdown}
              onClick={() => setPreviewMarkdown((current) => !current)}
            >
              {editor(previewMarkdown ? "editText" : "previewMarkdown")}
            </button>
          )}
        </div>
        {titleRequired && previewMarkdown ? (
          <div
            lang={locale}
            dir={localeDirection(locale)}
            className="min-h-40 rounded-lg border border-slate-200 bg-slate-50/70 p-3.5 text-sm text-slate-800"
          >
            {body.trim() ? (
              <Markdown>{body}</Markdown>
            ) : (
              <p className="muted">{editor("notSet")}</p>
            )}
          </div>
        ) : (
          <textarea
            id={`${fieldIds}-body`}
            className="input min-h-40 w-full"
            lang={locale}
            dir={localeDirection(locale)}
            value={body}
            aria-label={t("translation")}
            disabled={pending || controller.blocked}
            onChange={(e) => {
              if (pending || controller.blocked) return;
              resetOutcome();
              setBody(e.target.value);
            }}
            maxLength={kind === "pages" ? 200 : 20000}
          />
        )}
      </div>
      {loading && <p role="status">{editor("loading")}</p>}
      <button
        className="btn-primary"
        disabled={blocked || alreadyAccepted || localeInvalid}
      >
        {editor(access.publish ? "publishEdit" : "submitDraft")}
      </button>
      {localizedError && <p role="alert">{localizedError}</p>}
      {(readError != null || refreshError != null) && (
        <div className="space-y-2">
          <p className="text-sm">
            {editor(refreshError ? "acceptedRefreshFailed" : "readFailed")}
          </p>
          <button
            type="button"
            className="btn-secondary"
            disabled={pending}
            onClick={() => {
              void retryRead();
            }}
          >
            {editor("retryRead")}
          </button>
        </div>
      )}
      {receipt?.intent === intent && (
        <p role="status">
          {editor(receipt.published ? "published" : "submitted")}
        </p>
      )}
    </form>
  );
}
