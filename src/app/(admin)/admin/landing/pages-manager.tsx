"use client";

import { useEffect, useId, useRef, useState } from "react";
import { useTranslations } from "next-intl";

import { Button } from "~/app/_components/ui/button";
import { InlineNotice, StatePanel } from "~/app/_components/ui/patterns";
import { useSessionAccessDenied } from "~/app/_components/session-view-state";
import { ABOUT_PAGE_SLUG } from "~/lib/about-constants";
import { invalidateAndReport } from "~/lib/invalidate-refresh";
import { settleRefreshes } from "~/lib/settle-refreshes";
import { trpcQueryKey } from "~/lib/trpc-query-key";
import { api } from "~/trpc/react";
import {
  CreateItemForm,
  MutationFeedback,
  refreshFresh,
  useLandingScene,
  useSyncReloadGuard,
  type ImageInfo,
} from "./landing-context";
import { PageCard, type PageRow } from "./page-card";

export function PagesManager({
  images,
  readOnly,
}: {
  images: ImageInfo[];
  readOnly: boolean;
}) {
  const t = useTranslations();
  const aboutToggleId = useId();
  const aboutHelpId = useId();
  const pages = api.home.pages.useQuery();
  const aboutMode = api.home.aboutMode.useQuery();
  const denied = useSessionAccessDenied(
    {
      ...pages,
      denialKey: "landing-pages",
      queryKey: trpcQueryKey(api.home.pages, ["home", "pages"]),
    },
    {
      ...aboutMode,
      denialKey: "landing-about-mode",
      queryKey: trpcQueryKey(api.home.aboutMode, ["home", "aboutMode"]),
    },
  );
  useLandingScene("pages", { ready: !!pages.data, denied, scope: "" });
  const utils = api.useUtils();
  const activeRef = useRef(true);
  useEffect(() => {
    activeRef.current = true;
    return () => {
      activeRef.current = false;
    };
  }, []);
  const refreshPagesOnly = () =>
    refreshFresh({
      fetch:
        typeof utils.home.pages.fetch === "function"
          ? () => utils.home.pages.fetch(undefined, { staleTime: 0 })
          : undefined,
      refetch:
        typeof pages.refetch === "function"
          ? () => pages.refetch({ throwOnError: true })
          : undefined,
      invalidate: () => invalidateAndReport(utils.home.pages),
    });
  const refreshAboutOnly = () =>
    refreshFresh({
      fetch:
        typeof utils.home.aboutMode.fetch === "function"
          ? () => utils.home.aboutMode.fetch(undefined, { staleTime: 0 })
          : undefined,
      refetch:
        typeof aboutMode.refetch === "function"
          ? () => aboutMode.refetch({ throwOnError: true })
          : undefined,
      invalidate: () => invalidateAndReport(utils.home.aboutMode),
    });
  const refresh = () =>
    settleRefreshes([
      async () => {
        await refreshPagesOnly();
      },
      async () => {
        await refreshAboutOnly();
      },
    ]);

  const [title, setTitle] = useState("");
  const [resetSeq, setResetSeq] = useState(0);
  const [createRefreshFailed, setCreateRefreshFailed] = useState(false);
  const [createRefreshing, setCreateRefreshing] = useState(false);
  const createAdmittedRef = useRef(false);
  const recoverPageCreateRefresh = async () => {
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
  const create = api.home.createPage.useMutation({
    onSuccess: async () => {
      try {
        setTitle("");
        setResetSeq((seq) => seq + 1);
        await recoverPageCreateRefresh();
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
  const aboutGuard = useSyncReloadGuard(refresh);
  const aboutRetryLock = useRef(false);
  const [aboutRetrying, setAboutRetrying] = useState(false);
  const setAboutMode = api.home.setAboutMode.useMutation({
    onSuccess: async () => {
      await aboutGuard.sync();
    },
    onSettled: () => {
      aboutGuard.releaseSubmit();
    },
  });
  const retryAboutLoad = async () => {
    if (aboutRetrying || aboutRetryLock.current) return;
    aboutRetryLock.current = true;
    setAboutRetrying(true);
    try {
      await refreshAboutOnly();
    } catch {
      // Query error state remains visible on retry failure.
    } finally {
      aboutRetryLock.current = false;
      if (activeRef.current) setAboutRetrying(false);
    }
  };

  const reorderGuard = useSyncReloadGuard(refresh);
  const reorder = api.home.reorderPages.useMutation({
    onSuccess: async () => {
      await reorderGuard.sync();
    },
    onSettled: () => {
      reorderGuard.releaseSubmit();
    },
  });

  const list = pages.data ?? [];
  const aboutReady =
    aboutMode.data !== undefined && !aboutMode.error && !aboutMode.isLoading;
  const useCustomAbout = aboutMode.data?.useCustom ?? false;
  const customAboutPage = aboutMode.data?.customPage ?? null;
  const customAboutActive = useCustomAbout && !!customAboutPage?.published;
  const customAboutHidden =
    useCustomAbout && !!customAboutPage && !customAboutPage.published;
  const aboutDisabled =
    !aboutReady || aboutGuard.isBusy(setAboutMode.isPending, setAboutMode.error);
  const reorderBusy = reorderGuard.isBusy(reorder.isPending, reorder.error);
  const move = (id: string, dir: "up" | "down") => {
    const expectedIds = list.map((p) => p.id);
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
      <section className="card space-y-3 p-5">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="section-title">
                {t("admin.landing.pages.about.title")}
              </h2>
              <span className="muted text-xs">/about</span>
              <span
                className={
                  customAboutActive
                    ? "badge-green"
                    : customAboutHidden
                      ? "badge-amber"
                      : "badge-slate"
                }
              >
                {customAboutActive
                  ? t("admin.landing.pages.about.statusCustom")
                  : customAboutHidden
                    ? t("admin.landing.pages.about.statusCustomHidden")
                    : t("admin.landing.pages.about.statusBuiltIn")}
              </span>
            </div>
            <p id={aboutHelpId} className="muted text-sm">
              {t("admin.landing.pages.about.help")}
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <a
              href="/about"
              target="_blank"
              rel="noopener noreferrer"
              className="link inline-flex min-h-11 items-center text-xs lg:min-h-8"
            >
              {t("admin.landing.pages.about.viewLive")}{" "}
              <span aria-hidden="true">↗</span>
              <span className="sr-only"> ({t("common.opensInNewTab")})</span>
            </a>
            {customAboutPage && !customAboutActive && (
              <a
                href="/about?preview=custom"
                target="_blank"
                rel="noopener noreferrer"
                className="link inline-flex min-h-11 items-center text-xs lg:min-h-8"
              >
                {t("admin.landing.pages.about.previewCustom")}{" "}
                <span aria-hidden="true">↗</span>
                <span className="sr-only"> ({t("common.opensInNewTab")})</span>
              </a>
            )}
          </div>
        </div>
        {!readOnly && (
          <div className="border-t border-slate-100 pt-3">
            <label
              htmlFor={aboutToggleId}
              className="inline-flex min-h-11 cursor-pointer items-center gap-2.5 text-sm font-medium text-slate-800 lg:min-h-9"
            >
              <input
                id={aboutToggleId}
                type="checkbox"
                checked={useCustomAbout}
                disabled={aboutDisabled}
                aria-describedby={aboutHelpId}
                onChange={(e) => {
                  if (aboutMode.data === undefined) return;
                  const expectedUseCustom = aboutMode.data.useCustom;
                  aboutGuard.run(aboutDisabled, () => {
                    setAboutMode.mutate({
                      useCustom: e.target.checked,
                      expectedUseCustom,
                    });
                  });
                }}
              />
              <span>
                {customAboutPage
                  ? t("admin.landing.pages.about.toggleLabel")
                  : t("admin.landing.pages.about.createAndToggleLabel")}
              </span>
            </label>
          </div>
        )}
        {aboutMode.error && (
          <InlineNotice
            tone="error"
            announcement="alert"
            action={
              <Button
                variant="secondary"
                size="compact"
                disabled={aboutRetrying}
                onClick={() => void retryAboutLoad()}
              >
                {t("uiPatterns.retry")}
              </Button>
            }
          >
            {t("uiPatterns.loadFailed")}
          </InlineNotice>
        )}
        {customAboutHidden && (
          <InlineNotice tone="warning" announcement="status">
            {t("admin.landing.pages.about.hiddenFallbackNote")}
          </InlineNotice>
        )}
        {!readOnly && (
          <MutationFeedback
            error={setAboutMode.error}
            onReload={() =>
              void aboutGuard.reload(setAboutMode.isPending, () =>
                setAboutMode.reset?.(),
              )
            }
            reloading={aboutGuard.reloading}
            reloadError={aboutGuard.reloadError}
            refreshError={aboutGuard.refreshError}
            refreshing={aboutGuard.syncing}
            onRetryRefresh={() => void aboutGuard.sync()}
            busy={setAboutMode.isPending}
          />
        )}
      </section>

      {!readOnly && (
        <CreateItemForm
          heading={t("admin.landing.pages.new.title")}
          titleLabel={t("admin.landing.pages.new.titleLabel")}
          titlePlaceholder={t("admin.landing.pages.new.placeholder")}
          titleErrorId="landing-page-title-error"
          createLabel={t("admin.landing.pages.new.create")}
          title={title}
          onTitleChange={setTitle}
          pending={create.isPending}
          isBusy={() => createAdmittedRef.current || create.isPending}
          error={create.error}
          resetSeq={resetSeq}
          refreshFailed={createRefreshFailed}
          refreshing={createRefreshing}
          onRetryRefresh={() => void recoverPageCreateRefresh()}
          onSubmit={(trimmedTitle) => {
            if (createAdmittedRef.current || create.isPending) return;
            createAdmittedRef.current = true;
            create.mutate({ title: trimmedTitle });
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
      {pages.isLoading && (
        <p role="status" className="muted text-sm">
          {t("admin.landing.loading")}
        </p>
      )}
      {!pages.isLoading && pages.error && (
        <StatePanel
          kind="error"
          title={t("uiPatterns.loadFailed")}
          action={
            <Button onClick={() => void pages.refetch()}>
              {t("uiPatterns.retry")}
            </Button>
          }
        />
      )}
      {!pages.isLoading && !pages.error && list.length === 0 && (
        <p className="muted text-sm">{t("admin.landing.pages.empty")}</p>
      )}
      {list.map((p, i) => (
        <PageCard
          key={p.id}
          page={
            {
              ...p,
              title: (p.title ?? {}) as Record<string, string>,
            } satisfies PageRow
          }
          aboutCustomActive={p.slug === ABOUT_PAGE_SLUG && customAboutActive}
          images={images}
          readOnly={readOnly}
          readSlug={async (id) => {
            const data = await refreshPagesOnly();
            const record = data?.find((item) => item.id === id);
            if (
              p.slug === ABOUT_PAGE_SLUG ||
              record?.slug === ABOUT_PAGE_SLUG
            ) {
              await invalidateAndReport(utils.home.aboutMode).catch(
                () => undefined,
              );
            }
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
