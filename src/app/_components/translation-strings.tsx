"use client";

import {
  memo,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react";
import { QueryClientContext } from "@tanstack/react-query";
import { useLocale, useTranslations } from "next-intl";

import { api } from "~/trpc/react";
import { getQueryKey } from "@trpc/react-query";
import { DisclosureIcon } from "~/app/_components/icons";
import { translationAccess } from "~/lib/translation-access";
import {
  invalidateAndReport,
  refreshAndRead,
  resolveTrpcQueryKey,
} from "~/lib/invalidate-refresh";
import { settleRefreshes } from "~/lib/settle-refreshes";
import {
  localizeClientError,
  type LocalizableClientError,
} from "~/lib/account-error-message";
import {
  formatClientError,
  type ClientErrorLike,
} from "~/lib/client-error-message";
import { FilterToolbar, InlineNotice } from "~/app/_components/ui/patterns";
import { Button, ChoiceButton } from "~/app/_components/ui/button";
import { useSessionAccessDenied } from "./session-view-state";
import { QueryFeedback } from "./ui/query-feedback";
import { useTranslationIntent } from "./use-translation-intent";

type StringRowData = {
  key: string;
  en: string;
  base: string;
  override: string | null;
  source?: "override" | "bundled" | "untranslated";
  refs?: { locale: string; value: string }[];
};

type StringFilter = "all" | "untranslated" | "edited";

type StringDraft = {
  value?: string;
  submitted?: string | null;
  acceptedValue?: string;
  published?: boolean;
  pending?: boolean;
  error?: string | null;
  success?: boolean;
  refreshFailed?: boolean;
  readScope?: { locale: string; refLocales: string[] };
};

type StringDraftState = {
  revision: number;
  values: Record<string, StringDraft>;
};

// Safety cap on how many rows one expanded group renders at once (most groups are far smaller).
const MAX_ROWS_PER_GROUP = 300;

function draftKey(language: string, key: string) {
  return JSON.stringify([language, key]);
}

/** One editable string: seeded from its current value, saved on blur when changed. */
const StringRow = memo(function StringRow({
  draftId,
  locale,
  item,
  labelFor,
  onSaved,
  canPublish,
  draft,
  onDraftChange,
  saveHelpId,
  blocked,
  readScope,
  getDraft,
  onSubmit,
}: {
  draftId: string;
  locale: string;
  item: StringRowData;
  labelFor: (code: string) => string;
  onSaved: (scope: {
    locale: string;
    refLocales: string[];
  }) => Promise<unknown> | void;
  canPublish: boolean;
  draft: StringDraft | undefined;
  onDraftChange: (draftId: string, update: Partial<StringDraft>) => void;
  saveHelpId: string;
  blocked: boolean;
  readScope: { locale: string; refLocales: string[] };
  getDraft: (draftId: string) => StringDraft | undefined;
  onSubmit: (
    item: StringRowData,
    value: string,
    scope: { locale: string; refLocales: string[] },
  ) => void;
}) {
  const t = useTranslations();
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const resetButtonRef = useRef<HTMLButtonElement>(null);
  const returnFocusAfterReset = useRef(false);
  const current = item.override ?? item.base;
  const value = draft?.value ?? current;
  const submitted = draft?.submitted ?? null;
  const refreshSaved = async () => {
    if (getDraft(draftId)?.pending) return;
    onDraftChange(draftId, { pending: true });
    try {
      await onSaved(getDraft(draftId)?.readScope ?? readScope);
      onDraftChange(draftId, { refreshFailed: false });
    } catch {
      onDraftChange(draftId, { refreshFailed: true });
    } finally {
      onDraftChange(draftId, { pending: false });
    }
  };
  const pending = !!draft?.pending;
  const rowDisabled = blocked || pending || draft?.refreshFailed;
  useEffect(() => {
    if (!rowDisabled && returnFocusAfterReset.current) {
      returnFocusAfterReset.current = false;
      textareaRef.current?.focus();
    }
  }, [rowDisabled]);
  const submit = (nextValue: string) => {
    const currentDraft = getDraft(draftId);
    if (
      blocked ||
      currentDraft?.pending ||
      currentDraft?.refreshFailed ||
      nextValue === currentDraft?.acceptedValue
    )
      return;
    onSubmit(item, nextValue, readScope);
  };

  const overridden = item.override !== null;

  return (
    <div className="space-y-2 border-b border-slate-100 py-2.5 last:border-0">
      <div className="flex flex-wrap items-center gap-2">
        <code className="text-[11px] text-slate-600">{item.key}</code>
        {overridden && (
          <span className="badge-slate">{t("localization.overridden")}</span>
        )}
        {draft?.success && (
          <span role="status" className="text-xs text-green-700">
            {t(
              (draft.published ?? canPublish)
                ? "translationEditor.published"
                : "translationEditor.submitted",
            )}
          </span>
        )}
        {overridden && (
          <button
            ref={resetButtonRef}
            type="button"
            aria-label={t("localization.resetKey", { key: item.key })}
            className="link control-compact inline-flex items-center text-xs"
            disabled={rowDisabled}
            onClick={() => {
              if (
                blocked ||
                getDraft(draftId)?.pending ||
                getDraft(draftId)?.refreshFailed
              )
                return;
              returnFocusAfterReset.current = true;
              onDraftChange(draftId, { value: item.base });
              submit("");
              if (!getDraft(draftId)?.pending) {
                returnFocusAfterReset.current = false;
                textareaRef.current?.focus();
              }
            }}
          >
            {t("localization.reset")}
          </button>
        )}
      </div>
      <p className="muted mt-0.5 text-xs">
        <span className="font-medium">{t("localization.english")}:</span>{" "}
        <span lang="en">{item.en}</span>
      </p>
      {item.refs?.map((r) => (
        <p key={r.locale} className="muted text-xs">
          <span className="font-medium" lang={r.locale} translate="no">
            {labelFor(r.locale)}:
          </span>{" "}
          <span lang={r.locale}>{r.value}</span>
        </p>
      ))}
      <textarea
        ref={textareaRef}
        className="textarea mt-1 w-full text-base lg:text-sm"
        rows={2}
        value={value}
        disabled={rowDisabled}
        lang={locale}
        aria-label={item.key}
        aria-describedby={saveHelpId}
        onChange={(e) => {
          if (
            !blocked &&
            !getDraft(draftId)?.pending &&
            !getDraft(draftId)?.refreshFailed
          )
            onDraftChange(draftId, { value: e.target.value, success: false });
        }}
        onBlur={(e) => {
          if (e.relatedTarget && e.relatedTarget === resetButtonRef.current)
            return;
          if (value !== current && value !== submitted) submit(value);
        }}
      />
      {draft?.error && (
        <p role="alert" className="text-xs text-red-600">
          {draft.error}
        </p>
      )}
      {draft?.refreshFailed && (
        <InlineNotice
          tone="warning"
          announcement="alert"
          action={
            <Button
              size="compact"
              disabled={pending}
              onClick={() => void refreshSaved()}
            >
              {t("uiPatterns.retry")}
            </Button>
          }
        >
          {t("translationEditor.refreshFailed")}
        </InlineNotice>
      )}
    </div>
  );
});

export function TranslationStrings({
  concealed = false,
}: { concealed?: boolean } = {}) {
  const t = useTranslations();
  const ownerActive = useRef(false);
  useLayoutEffect(() => {
    ownerActive.current = true;
    return () => {
      ownerActive.current = false;
    };
  }, []);
  const scopeId = useId();
  const saveHelpId = `${scopeId}-save-help`;
  const me = api.account.me.useQuery();
  const access = translationAccess(me.data);
  const displayLocale = useLocale();
  const queryClient = useContext(QueryClientContext);
  const utils = api.useUtils();
  const languages = api.i18n.managedLanguages.useQuery(undefined, {
    enabled: !concealed && access.edit,
  });
  const [selectedLocale, setLocale] = useState<string>(displayLocale);
  const [refLocales, setRefLocales] = useState<string[]>([]);
  const [q, setQ] = useState("");
  const [statusFilter, setStatusFilter] = useState<StringFilter>("all");
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [collapsedWhileSearching, setCollapsedWhileSearching] = useState<
    Set<string>
  >(new Set());
  const searchInputRef = useRef<HTMLInputElement>(null);
  // Cache only interacted-with row state, not thousands of hidden DOM nodes.
  // Locale/key ownership survives namespace collapse, search and language changes;
  // the authorized feature owner releases this memory when it unmounts.
  const [draftState, setDraftState] = useState<StringDraftState>({
    revision: 0,
    values: {},
  });
  const draftsNow = useRef(draftState);
  const admissions = useRef(new Map<string, symbol>());
  const updateDraft = useCallback(
    (key: string, update: Partial<StringDraft>) => {
      const previous = draftsNow.current;
      const next = {
        revision: previous.revision + 1,
        values: {
          ...previous.values,
          [key]: { ...previous.values[key], ...update },
        },
      };
      draftsNow.current = next;
      setDraftState(next);
    },
    [],
  );
  const getDraft = useCallback(
    (key: string) => draftsNow.current.values[key],
    [],
  );
  // Capability revocation removes unsent edits, while admitted/accepted rows
  // retain their receipt and lease. This pure projection runs before commit;
  // abandoned renders never prune the imperative event/callback owner.
  let visibleDraftState = draftState;
  if (me.isSuccess && me.data && !me.error && !access.edit) {
    const retained: Record<string, StringDraft> = {};
    let changed = false;
    for (const [key, draft] of Object.entries(draftState.values)) {
      if (draft.pending) retained[key] = draft;
      else if (draft.submitted != null) {
        retained[key] = {
          ...draft,
          value: draft.submitted,
          error: null,
          success: true,
        };
        changed ||=
          draft.value !== draft.submitted || !!draft.error || !draft.success;
      } else changed = true;
    }
    if (changed) {
      visibleDraftState = {
        revision: draftState.revision + 1,
        values: retained,
      };
      setDraftState(visibleDraftState);
    }
  }
  const drafts = visibleDraftState.values;
  useLayoutEffect(() => {
    // A stale/equal-version render cannot overwrite a newer synchronous edit
    // or terminal callback derived independently from the same old snapshot.
    if (draftsNow.current.revision < visibleDraftState.revision)
      draftsNow.current = visibleDraftState;
  }, [visibleDraftState]);
  const langOptions = useMemo(() => languages.data ?? [], [languages.data]);
  const langLabels = useMemo(
    () => new Map(langOptions.map((l) => [l.code, l.label])),
    [langOptions],
  );
  const labelFor = useCallback(
    (code: string) => langLabels.get(code) ?? code,
    [langLabels],
  );
  // A removed language must not reach a query or reappear as a stale selection.
  // Row drafts remain separately owned by their language/key.
  const locale =
    langOptions.length > 0 &&
    !langOptions.some((language) => language.code === selectedLocale)
      ? displayLocale
      : selectedLocale;
  if (selectedLocale !== locale) setLocale(locale);

  const stringsInput = useMemo(
    () => ({ locale, refLocales }),
    [locale, refLocales],
  );
  // Static base catalogs are deployment-immutable: cache for the session and
  // refresh only tiny dynamic DB overrides + pending drafts on blur/save.
  const baseCatalog = api.localization.baseCatalog.useQuery(stringsInput, {
    enabled: !concealed && access.edit,
    staleTime: Infinity,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  const overrides = api.localization.overrides.useQuery(stringsInput, {
    enabled: !concealed && access.edit,
  });
  const denied = useSessionAccessDenied(
    ...[
      { ...me, queryKey: getQueryKey(api.account.me, undefined, "query") },
      {
        ...languages,
        queryKey: getQueryKey(api.i18n.managedLanguages, undefined, "query"),
      },
      {
        ...baseCatalog,
        denialKey: "interface-base-catalog",
        queryKey: getQueryKey(
          api.localization.baseCatalog,
          stringsInput,
          "query",
        ),
      },
      {
        ...overrides,
        denialKey: "interface-strings",
        queryKey: getQueryKey(
          api.localization.overrides,
          stringsInput,
          "query",
        ),
      },
    ].map((query) => ({
      ...query,
      isSuccess: query.isSuccess && query.data != null,
    })),
  );
  const missingRead = [me, languages, baseCatalog, overrides].some(
    (query) => query.isSuccess && query.data == null,
  );
  const readError =
    me.error ?? languages.error ?? baseCatalog.error ?? overrides.error;
  const ready =
    !concealed &&
    !denied &&
    access.edit &&
    !readError &&
    !missingRead &&
    !!languages.data &&
    !!baseCatalog.data &&
    !!overrides.data;
  const readyNow = useRef(ready);
  const synchronizationAllowed = useRef(false);
  const currentActor = useRef(me.data?.id);
  // These are event/callback guards; rendered availability uses query/state.
  useLayoutEffect(() => {
    readyNow.current = ready;
    synchronizationAllowed.current = !concealed && !denied && access.edit;
    currentActor.current = me.data?.id;
  });
  // The retained feature owner holds transport and exact retries even when a
  // namespace/search change removes the submitting row from the DOM.
  const setString = api.localization.setString.useMutation({ retry: false });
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
  const liveRef = useRef({
    t,
    displayLocale,
    utils,
    me,
    languages,
    setString,
    controller,
    canPublish: access.publish,
    actorId: me.data?.id,
  });
  useLayoutEffect(() => {
    liveRef.current = {
      t,
      displayLocale,
      utils,
      me,
      languages,
      setString,
      controller,
      canPublish: access.publish,
      actorId: me.data?.id,
    };
  });
  const [retrying, setRetrying] = useState(false);
  const retryLease = useRef(false);
  const retryReads = async () => {
    if (!ownerActive.current || retryLease.current || concealed) return;
    retryLease.current = true;
    setRetrying(true);
    try {
      await settleRefreshes([
        async () => {
          await me.refetch({ throwOnError: true });
        },
        async () => {
          await languages.refetch({ throwOnError: true });
        },
        async () => {
          await baseCatalog.refetch({ throwOnError: true });
        },
        async () => {
          await overrides.refetch({ throwOnError: true });
        },
      ]);
    } catch {
      // The originating queries retain their error/null recovery state.
    } finally {
      retryLease.current = false;
      setRetrying(false);
    }
  };
  const all = useMemo<StringRowData[]>(() => {
    if (!baseCatalog.data || !overrides.data) return [];
    const enFlat = baseCatalog.data.catalogs.en ?? {};
    const bundledLocal = baseCatalog.data.catalogs[baseCatalog.data.locale];
    const localFlat = bundledLocal ?? enFlat;
    const overrideMap = overrides.data.overrides;
    const refCodes = overrides.data.refLocales;
    const refOverrides = overrides.data.refOverrides;
    return Object.keys(enFlat)
      .sort()
      .map((key) => {
        const override = Object.hasOwn(overrideMap, key)
          ? overrideMap[key]!
          : null;
        const hasBundled =
          bundledLocal != null && Object.hasOwn(bundledLocal, key);
        const source: "override" | "bundled" | "untranslated" =
          override !== null
            ? "override"
            : hasBundled
              ? "bundled"
              : "untranslated";
        return {
          key,
          en: enFlat[key]!,
          base:
            (Object.hasOwn(localFlat, key) ? localFlat[key] : undefined) ??
            enFlat[key]!,
          override,
          source,
          refs: refCodes.map((rl) => {
            const rlOverrides = refOverrides[rl];
            const rlBase = baseCatalog.data.catalogs[rl] ?? enFlat;
            return {
              locale: rl,
              value:
                (rlOverrides && Object.hasOwn(rlOverrides, key)
                  ? rlOverrides[key]
                  : undefined) ??
                (Object.hasOwn(rlBase, key) ? rlBase[key] : undefined) ??
                enFlat[key]!,
            };
          }),
        };
      });
  }, [baseCatalog.data, overrides.data]);
  const needle = q.trim().toLowerCase();
  const filteringActive = !!needle || statusFilter !== "all";

  // Group keys by their top-level namespace (the part before the first dot).
  const groups = useMemo(() => {
    const m = new Map<string, StringRowData[]>();
    for (const s of all) {
      const ns = s.key.split(".")[0] ?? "";
      const arr = m.get(ns);
      if (arr) arr.push(s);
      else m.set(ns, [s]);
    }
    return [...m.entries()].map(([ns, rows]) => ({
      ns,
      rows,
      edited: rows.filter((r) => r.override !== null).length,
    }));
  }, [all]);

  const view = useMemo(() => {
    return groups
      .map(({ ns, rows, edited }) => {
        const byStatus =
          statusFilter === "edited"
            ? rows.filter((r) => r.override !== null)
            : statusFilter === "untranslated"
              ? rows.filter((r) => r.source === "untranslated")
              : rows;
        const shownRows = needle
          ? byStatus.filter(
              (s) =>
                s.key.toLowerCase().includes(needle) ||
                s.en.toLowerCase().includes(needle) ||
                (s.override ?? s.base).toLowerCase().includes(needle),
            )
          : byStatus;
        return { ns, rows, edited, shownRows };
      })
      .filter((g) => !filteringActive || g.shownRows.length > 0);
  }, [groups, needle, statusFilter, filteringActive]);

  const totalShown = useMemo(
    () => view.reduce((n, g) => n + g.shownRows.length, 0),
    [view],
  );
  const onSaved = useCallback(
    async (scope: { locale: string; refLocales: string[] }) => {
      const {
        t: translate,
        utils: currentUtils,
        me: currentMe,
        languages: currentLanguages,
      } = liveRef.current;
      if (!ownerActive.current || !synchronizationAllowed.current)
        throw new Error(translate("translationEditor.refreshFailed"));
      const scopeQueryKey =
        resolveTrpcQueryKey(api.localization.overrides, scope) ??
        getQueryKey(api.localization.overrides, scope, "query");
      const fresh = await refreshAndRead(
        currentUtils.localization.overrides,
        scope,
        [
          () =>
            invalidateAndReport(currentUtils.localization.overrides, {
              excludeKey: scopeQueryKey,
            }),
          () => invalidateAndReport(currentUtils.translationReview.list),
          ...(currentUtils.translationReview.pendingCount
            ? [
                () =>
                  invalidateAndReport(
                    currentUtils.translationReview.pendingCount,
                  ),
              ]
            : []),
          async () => {
            await currentMe.refetch({ throwOnError: true });
          },
          async () => {
            await currentLanguages.refetch({ throwOnError: true });
          },
        ],
        {
          queryClient,
          queryKey: resolveTrpcQueryKey(api.localization.overrides, scope),
        },
      );
      if (!ownerActive.current || !synchronizationAllowed.current)
        throw new Error(translate("translationEditor.refreshFailed"));
      if (
        !fresh ||
        typeof fresh !== "object" ||
        !fresh.overrides ||
        typeof fresh.overrides !== "object"
      ) {
        throw new Error(translate("translationEditor.readFailed"));
      }
    },
    [queryClient],
  );

  const submitString = useCallback(
    (
      item: StringRowData,
      value: string,
      scope: { locale: string; refLocales: string[] },
    ) => {
      const {
        t: translate,
        displayLocale: currentDisplayLocale,
        controller: currentController,
        setString: currentSetString,
        canPublish,
        actorId,
      } = liveRef.current;
      const frozenScope = {
        locale: scope.locale,
        refLocales: [...scope.refLocales],
      };
      const key = draftKey(frozenScope.locale, item.key);
      const draft = draftsNow.current.values[key];
      if (
        !ownerActive.current ||
        !readyNow.current ||
        currentController.blocked ||
        admissions.current.has(key) ||
        draft?.pending ||
        draft?.refreshFailed ||
        value === draft?.acceptedValue ||
        !actorId
      )
        return;
      const lease = Symbol(key);
      admissions.current.set(key, lease);
      const release = () => {
        if (admissions.current.get(key) !== lease) return;
        admissions.current.delete(key);
        updateDraft(key, { pending: false });
      };
      updateDraft(key, {
        pending: true,
        error: null,
        success: false,
        readScope: frozenScope,
        published: canPublish,
      });
      void currentController
        .submit(
          "localization.setString",
          { locale: frozenScope.locale, key: item.key, value },
          async (input) => {
            try {
              return await currentSetString.mutateAsync(input);
            } catch (error) {
              // A stopped old transport can finish after a new deliberate row edit.
              // Its error belongs only to the lease that originally sent it.
              if (admissions.current.get(key) === lease)
                updateDraft(key, {
                  error: localizeClientError(
                    error as LocalizableClientError,
                    currentDisplayLocale,
                    formatClientError(error as ClientErrorLike, translate),
                  ),
                });
              throw error;
            }
          },
          {
            onAccepted: async (receipt, { synchronize }) => {
              // Acceptance is historical metadata for this original row, never the
              // row/language that happens to be displayed when a late check finishes.
              updateDraft(key, {
                submitted: value || item.base,
                acceptedValue: value,
                published: receipt.mode === "PUBLISH",
                success: true,
                error: null,
              });
              try {
                if (
                  !synchronize ||
                  !ownerActive.current ||
                  !synchronizationAllowed.current ||
                  currentActor.current !== actorId
                )
                  throw new Error(translate("translationEditor.refreshFailed"));
                await onSaved(frozenScope);
                updateDraft(key, { refreshFailed: false });
              } catch {
                updateDraft(key, { refreshFailed: true });
              } finally {
                release();
              }
            },
            onStopped: () => {
              release();
              updateDraft(key, { error: null });
            },
          },
        )
        .then((result) => {
          if (result.status === "BLOCKED") release();
        });
    },
    [onSaved, updateDraft],
  );

  const toggle = (ns: string) =>
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(ns)) next.delete(ns);
      else next.add(ns);
      return next;
    });

  if (concealed) return null;
  if (denied || (me.data && !access.edit))
    return (
      <div className="space-y-2">
        <p role="alert">{t("translationEditor.noAccess")}</p>
        {denied && (
          <Button disabled={retrying} onClick={() => void retryReads()}>
            {t("common.retry")}
          </Button>
        )}
      </div>
    );
  return (
    <div className="space-y-5">
      <QueryFeedback
        hasData={
          baseCatalog.data != null &&
          overrides.data != null &&
          languages.data != null
        }
        loading={
          me.isLoading ||
          languages.isLoading ||
          baseCatalog.isLoading ||
          overrides.isLoading
        }
        error={!!readError || missingRead}
        retrying={retrying}
        loadingTitle={t("localization.loading")}
        errorTitle={t("translationEditor.readFailed")}
        errorDetail={readError?.message}
        retryLabel={t("common.retry")}
        onRetry={() => void retryReads()}
      />
      <div>
        <p className="muted">{t("localization.subtitle")}</p>
        <p id={saveHelpId} className="muted mt-2 text-sm">
          {t("saveBoundary.blur")}
        </p>
      </div>

      <div className="flex flex-wrap items-end gap-3">
        <label className="space-y-1 text-sm">
          <span className="label">{t("localization.targetLanguage")}</span>
          <select
            className="select field-auto min-w-40"
            value={locale}
            disabled={!!readError || missingRead || !languages.data || retrying}
            onChange={(e) => setLocale(e.target.value)}
          >
            {langOptions.map((l) => (
              <option
                key={l.code}
                value={l.code}
                lang={l.enabled ? l.code : undefined}
              >
                {l.label}
                {!l.enabled ? ` — ${t("localization.disabled")}` : ""}
              </option>
            ))}
          </select>
        </label>
        <div className="flex min-w-0 flex-1 items-end gap-2">
          <label className="min-w-0 flex-1 space-y-1 text-sm">
            <span className="label">{t("localization.searchLabel")}</span>
            <input
              ref={searchInputRef}
              type="search"
              className="input w-full"
              value={q}
              onChange={(e) => {
                setQ(e.target.value);
                setCollapsedWhileSearching(new Set());
              }}
              placeholder={t("localization.search")}
            />
          </label>
          {q && (
            <Button
              type="button"
              variant="secondary"
              size="compact"
              onClick={() => {
                setQ("");
                setCollapsedWhileSearching(new Set());
                searchInputRef.current?.focus();
              }}
            >
              {t("localization.clearSearch")}
            </Button>
          )}
        </div>
      </div>

      <FilterToolbar label={t("localization.filterLabel")}>
        {(
          [
            ["all", t("localization.filterAll")],
            ["untranslated", t("localization.filterUntranslated")],
            ["edited", t("localization.filterEdited")],
          ] as const
        ).map(([value, label]) => (
          <ChoiceButton
            key={value}
            selected={statusFilter === value}
            onClick={() => {
              setStatusFilter(value);
              setCollapsedWhileSearching(new Set());
            }}
          >
            {label}
          </ChoiceButton>
        ))}
      </FilterToolbar>

      {/* Optional reference languages: shown (read-only) under English in every row. */}
      {langOptions.some((l) => l.code !== locale && l.code !== "en") && (
        <FilterToolbar label={t("localization.reference")}>
          <span className="label mb-0 self-center">
            {t("localization.reference")}
          </span>
          {langOptions
            .filter((l) => l.code !== locale && l.code !== "en")
            .map((l) => {
              const on = refLocales.includes(l.code);
              return (
                <ChoiceButton
                  key={l.code}
                  selected={on}
                  onClick={() =>
                    setRefLocales((prev) =>
                      on ? prev.filter((c) => c !== l.code) : [...prev, l.code],
                    )
                  }
                >
                  <span lang={l.code} translate="no">
                    {l.label}
                  </span>
                </ChoiceButton>
              );
            })}
        </FilterToolbar>
      )}

      {baseCatalog.isLoading || overrides.isLoading ? (
        <p className="muted">{t("localization.loading")}</p>
      ) : (
        <>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <p role="status" className="muted text-xs">
              {t("localization.count", {
                shown: totalShown,
                total: all.length,
              })}
            </p>
            {!filteringActive && (
              <div className="flex gap-3">
                <button
                  type="button"
                  className="link control-compact inline-flex items-center text-xs"
                  onClick={() => setExpanded(new Set(groups.map((g) => g.ns)))}
                >
                  {t("localization.expandAll")}
                </button>
                <button
                  type="button"
                  className="link control-compact inline-flex items-center text-xs"
                  onClick={() => setExpanded(new Set())}
                >
                  {t("localization.collapseAll")}
                </button>
              </div>
            )}
          </div>

          {ready && view.length === 0 && (
            <p className="muted">{t("localization.empty")}</p>
          )}

          <div className="space-y-3">
            {view.map(({ ns, rows, edited, shownRows }) => {
              const open = filteringActive
                ? !collapsedWhileSearching.has(ns)
                : expanded.has(ns);
              const panelId = `${scopeId}-namespace-${encodeURIComponent(ns)}`;
              const rowBlocked = !ready || retrying || controller.blocked;
              return (
                <div key={ns} className="card overflow-hidden">
                  <button
                    type="button"
                    aria-expanded={open}
                    aria-controls={open ? panelId : undefined}
                    className="focus-visible:ring-accent-500 flex w-full items-center gap-2 px-4 py-3 text-left hover:bg-slate-50 focus-visible:ring-2 focus-visible:ring-inset focus-visible:outline-hidden"
                    onClick={() => {
                      if (filteringActive) {
                        setCollapsedWhileSearching((prev) => {
                          const next = new Set(prev);
                          if (next.has(ns)) next.delete(ns);
                          else next.add(ns);
                          return next;
                        });
                      } else {
                        toggle(ns);
                      }
                    }}
                  >
                    <DisclosureIcon open={open} />
                    <span className="font-semibold text-slate-900">
                      {ns.charAt(0).toUpperCase() + ns.slice(1)}
                    </span>
                    <span className="muted text-xs">
                      {filteringActive
                        ? `${shownRows.length} / ${rows.length}`
                        : rows.length}{" "}
                      {t("localization.keysLabel")}
                      {edited > 0
                        ? ` · ${edited} ${t("localization.overridden")}`
                        : ""}
                    </span>
                  </button>
                  {open && (
                    <div
                      id={panelId}
                      className="border-t border-slate-100 px-4 pb-1"
                    >
                      {shownRows.slice(0, MAX_ROWS_PER_GROUP).map((item) => {
                        const id = draftKey(locale, item.key);
                        return (
                          <StringRow
                            key={`${locale}:${item.key}`}
                            draftId={id}
                            locale={locale}
                            item={item}
                            labelFor={labelFor}
                            onSaved={onSaved}
                            canPublish={access.publish}
                            saveHelpId={saveHelpId}
                            blocked={rowBlocked}
                            readScope={stringsInput}
                            draft={drafts[id]}
                            getDraft={getDraft}
                            onDraftChange={updateDraft}
                            onSubmit={submitString}
                          />
                        );
                      })}
                      {shownRows.length > MAX_ROWS_PER_GROUP && (
                        <p className="muted py-2 text-xs">
                          {t("localization.tooManyMatches", {
                            shown: MAX_ROWS_PER_GROUP,
                            total: shownRows.length,
                          })}
                        </p>
                      )}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        </>
      )}
    </div>
  );
}
