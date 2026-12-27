"use client";

import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { useTranslations } from "next-intl";

import { Button } from "~/app/_components/ui/button";
import { FormActions, StatePanel } from "~/app/_components/ui/patterns";
import { useSafeLocale } from "~/app/_components/use-safe-locale";
import { useUnsavedChangesGuard } from "~/app/_components/use-unsaved-changes-guard";
import {
  useSessionAccessDenied,
  useSessionViewState,
} from "~/app/_components/session-view-state";
import { localizeClientError } from "~/lib/account-error-message";
import { formatClientError } from "~/lib/client-error-message";
import { viewEnum } from "~/lib/session-view-state";
import { trpcQueryKey } from "~/lib/trpc-query-key";
import {
  type Block,
  CONTENT_BLOCK_TYPES,
  SYSTEM_BLOCK_TYPES,
} from "~/lib/page-blocks";
import { api } from "~/trpc/react";
import {
  MutationFeedback,
  refreshFresh,
  useLandingScene,
  type ImageInfo,
} from "./landing-context";
import {
  jsonValuesEqual,
  makeColumnsBlock,
  makeContentBlock,
  makePreset,
  newBlockId,
} from "./layout-blocks";
import { BlockCard } from "./layout-block-editors";

export type LayoutEditorProps = {
  images: ImageInfo[];
  readOnly: boolean;
  /** Block container: "landing" or "page:<id>". */
  owner?: string;
  /** Hide the system blocks for custom pages. */
  contentOnly?: boolean;
};

export function LayoutEditor(props: LayoutEditorProps) {
  // A different document cannot inherit an old draft or late save callback.
  return <LayoutEditorSession key={props.owner ?? "landing"} {...props} />;
}

function LayoutEditorSession({
  images,
  readOnly,
  owner = "landing",
  contentOnly = false,
}: LayoutEditorProps) {
  const t = useTranslations();
  const uiLocale = useSafeLocale();
  const addBlockId = useId();
  const languages = api.i18n.languages.useQuery();
  const layout = api.home.layout.useQuery({ owner });
  const denied = useSessionAccessDenied(
    {
      ...layout,
      denialKey: `landing-layout:${owner}`,
      queryKey: trpcQueryKey(api.home.layout, ["home", "layout"], { owner }),
    },
    {
      ...languages,
      denialKey: `landing-layout-languages:${owner}`,
      queryKey: trpcQueryKey(api.i18n.languages, ["i18n", "languages"]),
    },
  );
  const utils = api.useUtils();
  const save = api.home.setLayout.useMutation();
  const saveLock = useRef(false);
  const refreshLock = useRef(false);
  const reloadLock = useRef(false);
  const activeRef = useRef(true);
  useEffect(() => {
    activeRef.current = true;
    return () => {
      activeRef.current = false;
    };
  }, []);
  const pendingSubmittedRef = useRef<Block[] | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [needsRefresh, setNeedsRefresh] = useState(false);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const [reloading, setReloading] = useState(false);
  const [reloadError, setReloadError] = useState<string | null>(null);
  const saveConflictRef = useRef(false);
  const needsRefreshRef = useRef(false);
  useLayoutEffect(() => {
    saveConflictRef.current =
      !!save.error &&
      !save.error.data?.approvalId &&
      (save.error.data?.code === "CONFLICT" ||
        save.error.data?.code === "NOT_FOUND");
    needsRefreshRef.current = needsRefresh;
  }, [save.error, needsRefresh]);
  const [locale, setLocale] = useSessionViewState({
    id: "landing.layout.locale.v1",
    scope: owner,
    initialState: "en",
    parse: viewEnum((languages.data ?? []).map((language) => language.code)),
    enabled: !denied,
    restoreReady: !!languages.data,
  });
  useLandingScene(
    "layout",
    { ready: !!layout.data && !!languages.data, denied, scope: locale },
    owner === "landing",
  );

  // Untouched content follows the read. The first edit captures both its baseline blocks
  // and its exact expectedUpdatedAt (including null when unconfigured); background refreshes
  // cannot replace that draft, redefine dirty state, or overwrite the pinned timestamp.
  const savedBlocks = useMemo(
    () => layout.data?.blocks ?? [],
    [layout.data?.blocks],
  );
  const savedUpdatedAt = layout.data?.updatedAt ?? null;
  const savedRef = useRef<{ blocks: Block[]; updatedAt: Date | null }>({
    blocks: savedBlocks,
    updatedAt: savedUpdatedAt,
  });
  useLayoutEffect(() => {
    savedRef.current = { blocks: savedBlocks, updatedAt: savedUpdatedAt };
  }, [savedBlocks, savedUpdatedAt]);
  const [draft, setDraft] = useState<{
    blocks: Block[];
    baseline: Block[];
    expectedUpdatedAt: Date | null;
  } | null>(null);
  const blocks = draft?.blocks ?? layout.data?.blocks;
  const setBlocks = useCallback(
    (updater: (prev: Block[]) => Block[]) => {
      setDraft((current) => {
        const prev = current?.blocks ?? savedRef.current.blocks;
        const baseline = current?.baseline ?? savedRef.current.blocks;
        const expectedUpdatedAt =
          current !== null
            ? current.expectedUpdatedAt
            : savedRef.current.updatedAt;
        const next = updater(prev);
        if (next === prev) return current;
        if (
          jsonValuesEqual(next, baseline) &&
          jsonValuesEqual(next, savedRef.current.blocks) &&
          !saveConflictRef.current &&
          !needsRefreshRef.current
        ) {
          return null;
        }
        return { blocks: next, baseline, expectedUpdatedAt };
      });
    },
    [setDraft],
  );
  const dirty = useMemo(
    () => draft !== null && !jsonValuesEqual(draft.baseline, draft.blocks),
    [draft],
  );
  useUnsavedChangesGuard(dirty);
  const updateAt = useCallback(
    (i: number, block: Block) =>
      setBlocks((prev) => prev.map((b, idx) => (idx === i ? block : b))),
    [setBlocks],
  );
  const removeAt = useCallback(
    (i: number) => setBlocks((prev) => prev.filter((_, idx) => idx !== i)),
    [setBlocks],
  );
  const moveAt = useCallback(
    (i: number, dir: "up" | "down") =>
      setBlocks((prev) => {
        const j = dir === "up" ? i - 1 : i + 1;
        if (j < 0 || j >= prev.length) return prev;
        const next = [...prev];
        const tmp = next[i]!;
        next[i] = next[j]!;
        next[j] = tmp;
        return next;
      }),
    [setBlocks],
  );
  const append = useCallback(
    (b: Block | Block[]) =>
      setBlocks((prev) => [...prev, ...(Array.isArray(b) ? b : [b])]),
    [setBlocks],
  );

  if (layout.error) {
    return (
      <StatePanel
        kind={layout.error.data?.code === "FORBIDDEN" ? "denied" : "error"}
        title={t(
          layout.error.data?.code === "FORBIDDEN"
            ? "uiPatterns.editorDenied"
            : "uiPatterns.loadFailed",
        )}
        action={
          <Button onClick={() => void layout.refetch()}>
            {t("uiPatterns.retry")}
          </Button>
        }
      >
        {localizeClientError(
          layout.error,
          uiLocale,
          formatClientError(layout.error, (key) => t(key)),
        )}
      </StatePanel>
    );
  }
  if (layout.isLoading || blocks === undefined) {
    return (
      <p role="status" className="muted text-sm">
        {t("admin.landing.loading")}
      </p>
    );
  }

  const fetchFreshLayout = () =>
    refreshFresh({
      fetch:
        typeof utils.home.layout.fetch === "function"
          ? () => utils.home.layout.fetch({ owner }, { staleTime: 0 })
          : undefined,
      refetch:
        typeof layout.refetch === "function"
          ? () => layout.refetch({ throwOnError: true })
          : undefined,
      invalidate: () => utils.home.layout.invalidate({ owner }),
    });

  const refreshLayoutAfterSave = async (submitted: Block[]) => {
    if (!activeRef.current || refreshLock.current || reloadLock.current) return;
    refreshLock.current = true;
    pendingSubmittedRef.current = submitted;
    setRefreshing(true);
    setRefreshError(null);
    try {
      const fresh = await fetchFreshLayout();
      if (!activeRef.current) return;
      setNeedsRefresh(false);
      pendingSubmittedRef.current = null;
      if (fresh) {
        setDraft((current) => {
          if (!current) return null;
          if (jsonValuesEqual(current.blocks, submitted)) {
            return null;
          }
          // Only adopt the refreshed timestamp onto an intervening edit if the server
          // matches what we just saved; otherwise preserve the older token so Save flags CONFLICT.
          return jsonValuesEqual(fresh.blocks, submitted)
            ? {
                blocks: current.blocks,
                baseline: submitted,
                expectedUpdatedAt: fresh.updatedAt,
              }
            : current;
        });
      } else {
        setDraft((current) =>
          current && jsonValuesEqual(current.blocks, submitted)
            ? null
            : current,
        );
      }
    } catch (error) {
      if (!activeRef.current) return;
      setNeedsRefresh(true);
      setRefreshError(
        error instanceof Error ? error.message : t("uiPatterns.loadFailed"),
      );
    } finally {
      refreshLock.current = false;
      saveLock.current = false;
      if (activeRef.current) setRefreshing(false);
    }
  };

  const reloadLayout = async () => {
    if (
      reloading ||
      save.isPending ||
      saveLock.current ||
      refreshing ||
      refreshLock.current ||
      reloadLock.current
    )
      return;
    reloadLock.current = true;
    setReloading(true);
    setReloadError(null);
    try {
      await fetchFreshLayout();
      if (!activeRef.current) return;
      setDraft(null);
      setNeedsRefresh(false);
      setRefreshError(null);
      pendingSubmittedRef.current = null;
      save.reset?.();
    } catch (error) {
      if (!activeRef.current) return;
      setReloadError(
        error instanceof Error ? error.message : t("uiPatterns.loadFailed"),
      );
    } finally {
      reloadLock.current = false;
      if (activeRef.current) setReloading(false);
    }
  };

  const saveDisabled =
    !dirty || save.isPending || refreshing || needsRefresh || reloading;

  // Both save locations share a same-tick guard and the exact submitted snapshot + CAS token.
  const saveLayout = () => {
    if (
      readOnly ||
      saveDisabled ||
      !draft ||
      saveLock.current ||
      refreshLock.current ||
      reloadLock.current
    )
      return;
    saveLock.current = true;
    setReloadError(null);
    const submitted = draft.blocks;
    const submittedExpectedUpdatedAt = draft.expectedUpdatedAt;
    let succeeded = false;
    save.mutate(
      {
        owner,
        blocks: submitted,
        expectedUpdatedAt: submittedExpectedUpdatedAt,
      },
      {
        onSuccess: () => {
          succeeded = true;
          if (!activeRef.current) return;
          setDraft((current) =>
            current ? { ...current, baseline: submitted } : current,
          );
          void refreshLayoutAfterSave(submitted);
        },
        onSettled: () => {
          if (!succeeded) {
            saveLock.current = false;
          }
        },
      },
    );
  };
  const present = new Set(blocks.map((b) => b.type));
  const missingSystem = SYSTEM_BLOCK_TYPES.filter((tp) => !present.has(tp));

  const addByValue = (value: string) => {
    if (value.startsWith("system:")) {
      append({
        id: newBlockId(),
        type: value.slice(7) as Block["type"],
      } as Block);
    } else if (value.startsWith("content:")) {
      append(
        makeContentBlock(
          value.slice(8) as (typeof CONTENT_BLOCK_TYPES)[number],
        ),
      );
    } else if (value.startsWith("columns:")) {
      append(makeColumnsBlock(Number(value.slice(8))));
    } else if (value.startsWith("preset:")) {
      append(
        makePreset(
          value.slice(7),
          locale,
          {
            ctaHeading: t("admin.landing.layout.presetDefaults.ctaHeading"),
            ctaButton: t("admin.landing.layout.presetDefaults.ctaButton"),
            cardOne: t("admin.landing.layout.presetDefaults.cardOne"),
            cardTwo: t("admin.landing.layout.presetDefaults.cardTwo"),
            cardThree: t("admin.landing.layout.presetDefaults.cardThree"),
          },
          uiLocale,
        ),
      );
    }
  };

  if (denied) return <p role="alert">{t("uiPatterns.loadFailed")}</p>;
  return (
    <div className="space-y-4">
      <p className="muted text-sm">{t("saveBoundary.layout")}</p>
      {/* Save bar (no heading — the tab description / page card provides context). */}
      <div className="flex flex-wrap items-center justify-end gap-3">
        <div className="flex flex-wrap items-center gap-3">
          <label className="flex items-center gap-2 text-sm">
            <span className="muted">{t("common.language")}</span>
            <select
              value={locale}
              onChange={(e) => setLocale(e.target.value)}
              className="select field-auto min-w-28"
            >
              {(languages.data ?? []).map((l) => (
                <option key={l.code} value={l.code}>
                  {l.label}
                </option>
              ))}
            </select>
          </label>
          {!readOnly && (
            <>
              {dirty && (
                <span className="muted text-xs">
                  {t("admin.landing.layout.unsaved")}
                </span>
              )}
              <button
                type="button"
                className="btn-primary btn-sm"
                disabled={saveDisabled}
                onClick={saveLayout}
              >
                {t("admin.landing.layout.save")}
              </button>
            </>
          )}
        </div>
      </div>
      {!readOnly && (
        <MutationFeedback
          error={save.error}
          onReload={() => void reloadLayout()}
          reloadLabel={t("academics.reload")}
          reloading={reloading}
          reloadError={reloadError}
          refreshError={needsRefresh ? refreshError : null}
          refreshing={refreshing}
          onRetryRefresh={() =>
            void refreshLayoutAfterSave(pendingSubmittedRef.current ?? blocks)
          }
          busy={save.isPending}
        />
      )}

      <div className="space-y-3">
        {blocks.map((block, i) => (
          <BlockCard
            key={block.id}
            block={block}
            index={i}
            count={blocks.length}
            locale={locale}
            images={images}
            readOnly={readOnly}
            onChange={updateAt}
            onMove={moveAt}
            onRemove={removeAt}
          />
        ))}
        {blocks.length === 0 && (
          <p className="muted text-sm">{t("admin.landing.layout.empty")}</p>
        )}
      </div>

      {!readOnly && (
        <div className="space-y-1">
          <label htmlFor={addBlockId} className="label">
            {t("admin.landing.layout.addBlockLabel")}
          </label>
          <select
            id={addBlockId}
            value=""
            onChange={(e) => addByValue(e.target.value)}
            className="select field-auto min-w-48"
          >
            <option value="">{t("admin.landing.layout.addBlock")}</option>
            <optgroup label={t("admin.landing.layout.groupContent")}>
              {CONTENT_BLOCK_TYPES.map((tp) => (
                <option key={tp} value={`content:${tp}`}>
                  {t(`admin.landing.layout.blockTypes.${tp}`)}
                </option>
              ))}
              <option value="columns:2">
                {t("admin.landing.layout.blockTypes.COLUMNS")}
              </option>
            </optgroup>
            <optgroup label={t("admin.landing.layout.groupPresets")}>
              <option value="preset:cta">
                {t("admin.landing.layout.presets.cta")}
              </option>
              <option value="preset:cards3">
                {t("admin.landing.layout.presets.cards3")}
              </option>
            </optgroup>
            {!contentOnly && missingSystem.length > 0 && (
              <optgroup label={t("admin.landing.layout.groupSystem")}>
                {missingSystem.map((tp) => (
                  <option key={tp} value={`system:${tp}`}>
                    {t(`admin.landing.layout.blockTypes.${tp}`)}
                  </option>
                ))}
              </optgroup>
            )}
          </select>
        </div>
      )}
      {!readOnly && (
        <FormActions>
          <Button disabled={saveDisabled} onClick={saveLayout}>
            {t("admin.landing.layout.save")}
          </Button>
        </FormActions>
      )}
    </div>
  );
}
