"use client";

import { useRef, useState } from "react";
import { useTranslations } from "next-intl";

import { Button } from "~/app/_components/ui/button";
import { StatePanel } from "~/app/_components/ui/patterns";
import { useSessionAccessDenied } from "~/app/_components/session-view-state";
import { queuedApprovalId } from "~/lib/approval-outcome";
import {
  invalidateAndReport,
  resolveTrpcQueryKey,
} from "~/lib/invalidate-refresh";
import { trpcQueryKey } from "~/lib/trpc-query-key";
import { api } from "~/trpc/react";
import {
  CreateItemForm,
  MutationFeedback,
  refreshFresh,
  synchronizeLandingText,
  useLandingIntent,
  useLandingReview,
  useLandingScene,
  useSyncReloadGuard,
  type ImageInfo,
  type SlugRecord,
  type TranslationRow,
} from "./landing-context";
import { LocalizedTranslations } from "./localized-translations";
import { SlugField } from "./slug-field";

type SectionRow = {
  id: string;
  sortOrder: number;
  published: boolean;
  openByDefault: boolean;
  mode: "INLINE" | "PAGE";
  slug: string | null;
  createdByName: string | null;
  createdAt: Date;
  updatedAt: Date;
  translations: TranslationRow[];
};

export function SectionsManager({
  images,
  readOnly,
}: {
  images: ImageInfo[];
  readOnly: boolean;
}) {
  const t = useTranslations();
  const sections = api.home.sections.useQuery();
  const denied = useSessionAccessDenied({
    ...sections,
    denialKey: "landing-sections",
    queryKey: trpcQueryKey(api.home.sections, ["home", "sections"]),
  });
  useLandingScene("sections", { ready: !!sections.data, denied, scope: "" });
  const utils = api.useUtils();
  const refresh = () =>
    refreshFresh({
      fetch:
        typeof utils.home.sections.fetch === "function"
          ? () => utils.home.sections.fetch(undefined, { staleTime: 0 })
          : undefined,
      refetch:
        typeof sections.refetch === "function"
          ? () => sections.refetch({ throwOnError: true })
          : undefined,
      invalidate: () => invalidateAndReport(utils.home.sections),
    });

  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [resetSeq, setResetSeq] = useState(0);
  const [createRefreshFailed, setCreateRefreshFailed] = useState(false);
  const [createRefreshing, setCreateRefreshing] = useState(false);
  const createAdmittedRef = useRef(false);
  const recoverSectionCreateRefresh = async () => {
    setCreateRefreshing(true);
    try {
      await refresh();
      setCreateRefreshFailed(false);
    } catch {
      setCreateRefreshFailed(true);
    } finally {
      setCreateRefreshing(false);
    }
  };
  const create = api.home.createSection.useMutation({
    onSuccess: async () => {
      try {
        setTitle("");
        setBody("");
        setResetSeq((seq) => seq + 1);
        await recoverSectionCreateRefresh();
      } finally {
        createAdmittedRef.current = false;
      }
    },
    onError: () => {
      createAdmittedRef.current = false;
    },
    onSettled: () => {
      createAdmittedRef.current = false;
    },
  });
  const reorderGuard = useSyncReloadGuard(refresh);
  const reorder = api.home.reorderSections.useMutation({
    onSuccess: async () => {
      await reorderGuard.sync();
    },
    onSettled: () => {
      reorderGuard.releaseSubmit();
    },
  });

  const list = (sections.data ?? []) as SectionRow[];
  const reorderBusy = reorderGuard.isBusy(reorder.isPending, reorder.error);
  const move = (id: string, dir: "up" | "down") => {
    const expectedIds = list.map((s) => s.id);
    const ids = [...expectedIds];
    const i = ids.indexOf(id);
    const j = dir === "up" ? i - 1 : i + 1;
    if (i < 0 || j < 0 || j >= ids.length) return;
    const swap = ids[i]!;
    ids[i] = ids[j]!;
    ids[j] = swap;
    reorderGuard.run(readOnly || reorderBusy, () => {
      reorder.mutate({ ids, expectedIds });
    });
  };

  if (denied) return <p role="alert">{t("uiPatterns.loadFailed")}</p>;
  return (
    <div className="space-y-5">
      {!readOnly && (
        <CreateItemForm
          heading={t("admin.landing.sections.new.title")}
          titleLabel={t("admin.landing.sections.new.titleLabel")}
          titlePlaceholder={t("admin.landing.sections.new.titlePlaceholder")}
          titleErrorId="landing-section-title-error"
          bodyLabel={t("admin.landing.sections.new.bodyLabel")}
          bodyPlaceholder={t("admin.landing.sections.new.bodyPlaceholder")}
          bodyRows={4}
          createLabel={t("admin.landing.sections.new.create")}
          title={title}
          onTitleChange={setTitle}
          body={body}
          onBodyChange={setBody}
          pending={create.isPending}
          isBusy={() => createAdmittedRef.current || create.isPending}
          error={create.error}
          resetSeq={resetSeq}
          refreshFailed={createRefreshFailed}
          refreshing={createRefreshing}
          onRetryRefresh={() => void recoverSectionCreateRefresh()}
          onSubmit={(trimmedTitle) => {
            if (createAdmittedRef.current || create.isPending) return;
            createAdmittedRef.current = true;
            create.mutate({ title: trimmedTitle, body });
          }}
        />
      )}

      {!readOnly && (
        <MutationFeedback
          error={reorder.error}
          onReload={() =>
            void reorderGuard.reload(reorder.isPending, () => reorder.reset?.())
          }
          reloading={reorderGuard.reloading}
          reloadError={reorderGuard.reloadError}
          refreshError={reorderGuard.refreshError}
          refreshing={reorderGuard.syncing}
          onRetryRefresh={() => void reorderGuard.sync()}
          busy={reorder.isPending}
        />
      )}
      {sections.isLoading && (
        <p role="status" className="muted text-sm">
          {t("admin.landing.loading")}
        </p>
      )}
      {!sections.isLoading && sections.error && (
        <StatePanel
          kind="error"
          title={t("uiPatterns.loadFailed")}
          action={
            <Button onClick={() => void sections.refetch()}>
              {t("uiPatterns.retry")}
            </Button>
          }
        />
      )}
      {!sections.isLoading && !sections.error && list.length === 0 && (
        <p className="muted text-sm">{t("admin.landing.sections.empty")}</p>
      )}
      {list.map((section, i) => (
        <SectionCard
          key={section.id}
          section={section}
          images={images}
          readOnly={readOnly}
          readSlug={async (id) => {
            const data = await refreshFresh({
              fetch:
                typeof utils.home.sections.fetch === "function"
                  ? () => utils.home.sections.fetch(undefined, { staleTime: 0 })
                  : undefined,
              refetch:
                typeof sections.refetch === "function"
                  ? () => sections.refetch({ throwOnError: true })
                  : undefined,
            });
            const record = data?.find((item) => item.id === id);
            if (!record || typeof record.slug !== "string") {
              throw new Error("The saved page address could not be read.");
            }
            return { slug: record.slug, updatedAt: record.updatedAt };
          }}
          onChanged={refresh}
          onMove={move}
          canUp={i > 0}
          canDown={i < list.length - 1}
          moving={reorderBusy}
        />
      ))}
    </div>
  );
}

function SectionCard({
  section,
  images,
  readOnly,
  readSlug,
  onChanged,
  onMove,
  canUp,
  canDown,
  moving,
}: {
  section: SectionRow;
  images: ImageInfo[];
  readOnly: boolean;
  readSlug: (id: string) => Promise<SlugRecord>;
  onChanged: () => Promise<unknown>;
  onMove: (id: string, dir: "up" | "down") => void;
  canUp: boolean;
  canDown: boolean;
  moving: boolean;
}) {
  const t = useTranslations();
  const review = useLandingReview();
  const utils = api.useUtils();
  const guard = useSyncReloadGuard(onChanged);
  const update = api.home.updateSection.useMutation({
    onSuccess: async () => {
      await guard.sync();
    },
    onSettled: () => {
      guard.releaseSubmit();
    },
  });
  const del = api.home.deleteSection.useMutation();
  const owner = useLandingIntent();
  const saveTr = api.home.setSectionTranslation.useMutation({ retry: false });
  const removeTr = api.home.removeSectionTranslation.useMutation();
  const updateBusy = guard.isBusy(update.isPending, update.error);
  const runUpdate = (patch: {
    published?: boolean;
    openByDefault?: boolean;
    mode?: "INLINE" | "PAGE";
  }) => {
    guard.run(readOnly || updateBusy, () => {
      update.mutate({
        id: section.id,
        ...patch,
        expectedUpdatedAt: section.updatedAt,
      });
    });
  };

  const en = section.translations.find((tr) => tr.locale === "en");
  const heading =
    en?.title ??
    section.translations[0]?.title ??
    t("admin.landing.sections.untitled");

  return (
    <section className="card space-y-4 p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="text-base font-semibold text-slate-900">{heading}</h3>
          <span className={section.published ? "badge-green" : "badge-slate"}>
            {section.published
              ? t("admin.landing.sections.statusVisible")
              : t("admin.landing.sections.statusHidden")}
          </span>
        </div>
        {!readOnly && (
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              className="btn-secondary btn-sm"
              aria-label={`${t("admin.landing.sections.actions.moveUp")} (${heading})`}
              disabled={!canUp || moving}
              onClick={() => onMove(section.id, "up")}
            >
              ↑
            </button>
            <button
              type="button"
              className="btn-secondary btn-sm"
              aria-label={`${t("admin.landing.sections.actions.moveDown")} (${heading})`}
              disabled={!canDown || moving}
              onClick={() => onMove(section.id, "down")}
            >
              ↓
            </button>
            <button
              type="button"
              className="btn-secondary btn-sm"
              disabled={updateBusy}
              onClick={() => runUpdate({ published: !section.published })}
            >
              {section.published
                ? t("admin.landing.sections.actions.hide")
                : t("admin.landing.sections.actions.show")}
            </button>
            {section.mode === "INLINE" && (
              <label className="flex min-h-11 items-center gap-1.5 text-xs text-slate-600 lg:min-h-8">
                <input
                  type="checkbox"
                  checked={section.openByDefault}
                  disabled={updateBusy}
                  onChange={(e) =>
                    runUpdate({ openByDefault: e.target.checked })
                  }
                />
                {t("admin.landing.sections.actions.expanded")}
              </label>
            )}
            <button
              type="button"
              className="link-danger text-xs"
              disabled={review.blocked("sections:" + section.id)}
              onClick={() =>
                review.open({
                  key: "sections:" + section.id,
                  title: t("admin.landing.sections.actions.confirmDelete"),
                  description: t("actionReview.contentHelp"),
                  details: <p>{heading}</p>,
                  confirmLabel: t("common.delete"),
                  commit: () => del.mutateAsync({ id: section.id }),
                  refresh: () => invalidateAndReport(utils.home.sections),
                  approvalId: queuedApprovalId,
                })
              }
            >
              {t("common.delete")}
            </button>
          </div>
        )}
      </div>

      {!readOnly && (
        <div className="space-y-2 border-t border-slate-100 pt-3 text-xs">
          <div className="flex flex-wrap items-center gap-3">
            <label className="flex items-center gap-2">
              <span className="muted">
                {t("admin.landing.sections.mode.label")}
              </span>
              <select
                className="select field-auto"
                value={section.mode}
                disabled={updateBusy}
                onChange={(e) =>
                  runUpdate({ mode: e.target.value as "INLINE" | "PAGE" })
                }
              >
                <option value="INLINE">
                  {t("admin.landing.sections.mode.inline")}
                </option>
                <option value="PAGE">
                  {t("admin.landing.sections.mode.page")}
                </option>
              </select>
            </label>
            {section.mode === "PAGE" && (
              <SlugField
                key={section.id}
                section={section}
                readSlug={readSlug}
              />
            )}
          </div>
          <MutationFeedback
            error={update.error}
            onReload={() =>
              void guard.reload(update.isPending, () => update.reset?.())
            }
            reloading={guard.reloading}
            reloadError={guard.reloadError}
            refreshError={guard.refreshError}
            refreshing={guard.syncing}
            onRetryRefresh={() => void guard.sync()}
            busy={update.isPending}
          />
        </div>
      )}

      <LocalizedTranslations
        recordKey={`sections:${section.id}`}
        recordTitle={heading}
        translations={section.translations}
        images={images}
        readOnly={readOnly}
        onSave={(locale, title, body) => {
          if (owner.blocked) return;
          void owner.submit(
            "home.setSectionTranslation",
            { sectionId: section.id, locale, title, body },
            (input) => saveTr.mutateAsync(input),
            {
              onAccepted: async (_receipt, { synchronize }) => {
                if (synchronize)
                  await synchronizeLandingText(
                    owner,
                    utils.home.sections,
                    undefined,
                    resolveTrpcQueryKey(api.home.sections, undefined),
                  );
              },
            },
          );
        }}
        saving={owner.blocked}
        saveError={saveTr.error}
        onRemove={(locale) =>
          removeTr.mutateAsync({ sectionId: section.id, locale })
        }
        onRemoved={() => invalidateAndReport(utils.home.sections)}
        removing={removeTr.isPending}
      />
    </section>
  );
}
