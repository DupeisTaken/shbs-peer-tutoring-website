"use client";

import { useRef, useState } from "react";
import { useTimeZone, useTranslations } from "next-intl";

import { Button } from "~/app/_components/ui/button";
import { StatePanel } from "~/app/_components/ui/patterns";
import { useSessionAccessDenied } from "~/app/_components/session-view-state";
import {
  invalidateAndReport,
  resolveTrpcQueryKey,
} from "~/lib/invalidate-refresh";
import { trpcQueryKey } from "~/lib/trpc-query-key";
import { queuedApprovalId } from "~/lib/approval-outcome";
import { programDateKey } from "~/lib/program-time";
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
  type TranslationRow,
} from "./landing-context";
import { LocalizedTranslations } from "./localized-translations";

type NewsPostRow = {
  id: string;
  status: "DRAFT" | "PUBLISHED" | "ARCHIVED";
  pinned: boolean;
  publishedAt: Date | null;
  createdByName: string | null;
  createdAt: Date;
  updatedAt: Date;
  translations: TranslationRow[];
};

const STATUS_BADGE: Record<string, string> = {
  DRAFT: "badge-slate",
  PUBLISHED: "badge-green",
  ARCHIVED: "badge-amber",
};

export function NewsManager({
  images,
  readOnly,
}: {
  images: ImageInfo[];
  readOnly: boolean;
}) {
  const t = useTranslations();
  const news = api.home.news.useQuery();
  const denied = useSessionAccessDenied({
    ...news,
    denialKey: "landing-news",
    queryKey: trpcQueryKey(api.home.news, ["home", "news"]),
  });
  useLandingScene("news", { ready: !!news.data, denied, scope: "" });
  const utils = api.useUtils();
  const refresh = () =>
    refreshFresh({
      fetch:
        typeof utils.home.news.fetch === "function"
          ? () => utils.home.news.fetch(undefined, { staleTime: 0 })
          : undefined,
      refetch:
        typeof news.refetch === "function"
          ? () => news.refetch({ throwOnError: true })
          : undefined,
      invalidate: () => invalidateAndReport(utils.home.news),
    });

  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [resetSeq, setResetSeq] = useState(0);
  const [createRefreshFailed, setCreateRefreshFailed] = useState(false);
  const [createRefreshing, setCreateRefreshing] = useState(false);
  const createAdmittedRef = useRef(false);
  const recoverNewsRefresh = async () => {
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
  const create = api.home.createNews.useMutation({
    onSuccess: async () => {
      try {
        setTitle("");
        setBody("");
        setResetSeq((seq) => seq + 1);
        await recoverNewsRefresh();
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

  if (denied) return <p role="alert">{t("uiPatterns.loadFailed")}</p>;
  return (
    <div className="space-y-5">
      {!readOnly && (
        <CreateItemForm
          heading={t("admin.landing.news.new.title")}
          titleLabel={t("admin.landing.news.new.titleLabel")}
          titlePlaceholder={t("admin.landing.news.new.titlePlaceholder")}
          titleErrorId="landing-news-title-error"
          bodyLabel={t("admin.landing.news.new.bodyLabel")}
          bodyPlaceholder={t("admin.landing.news.new.bodyPlaceholder")}
          bodyRows={5}
          createLabel={t("admin.landing.news.new.create")}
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
          onRetryRefresh={() => void recoverNewsRefresh()}
          onSubmit={(trimmedTitle) => {
            if (createAdmittedRef.current || create.isPending) return;
            createAdmittedRef.current = true;
            create.mutate({ title: trimmedTitle, body });
          }}
        />
      )}

      {news.isLoading && (
        <p role="status" className="muted text-sm">
          {t("admin.landing.loading")}
        </p>
      )}
      {!news.isLoading && news.error && (
        <StatePanel
          kind="error"
          title={t("uiPatterns.loadFailed")}
          action={
            <Button onClick={() => void news.refetch()}>
              {t("uiPatterns.retry")}
            </Button>
          }
        />
      )}
      {!news.isLoading && !news.error && (news.data ?? []).length === 0 && (
        <p className="muted text-sm">{t("admin.landing.news.empty")}</p>
      )}
      {(news.data ?? []).map((post) => (
        <NewsPostCard
          key={post.id}
          post={post}
          images={images}
          readOnly={readOnly}
          onChanged={refresh}
        />
      ))}
    </div>
  );
}

function NewsPostCard({
  post,
  images,
  readOnly,
  onChanged,
}: {
  post: NewsPostRow;
  images: ImageInfo[];
  readOnly: boolean;
  onChanged: () => Promise<unknown>;
}) {
  const t = useTranslations();
  const timeZone = useTimeZone();
  const review = useLandingReview();
  const utils = api.useUtils();
  const guard = useSyncReloadGuard(onChanged);
  const update = api.home.updateNews.useMutation({
    onSuccess: async () => {
      await guard.sync();
    },
    onSettled: () => {
      guard.releaseSubmit();
    },
  });
  const del = api.home.deleteNews.useMutation();
  const owner = useLandingIntent();
  const saveTr = api.home.setNewsTranslation.useMutation({ retry: false });
  const removeTr = api.home.removeNewsTranslation.useMutation();
  const updateBusy = guard.isBusy(update.isPending, update.error);
  const runUpdate = (patch: {
    status?: "DRAFT" | "PUBLISHED" | "ARCHIVED";
    pinned?: boolean;
    publishedAt?: string | null;
  }) => {
    guard.run(readOnly || updateBusy, () => {
      update.mutate({
        id: post.id,
        ...patch,
        expectedUpdatedAt: post.updatedAt,
      });
    });
  };

  const en = post.translations.find((tr) => tr.locale === "en");
  const heading =
    en?.title ??
    post.translations[0]?.title ??
    t("admin.landing.news.untitled");
  const dateValue = post.publishedAt
    ? programDateKey(new Date(post.publishedAt), timeZone)
    : "";

  return (
    <section className="card space-y-4 p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-base font-semibold text-slate-900">
              {heading}
            </h3>
            <span className={STATUS_BADGE[post.status]}>
              {t(`admin.landing.news.status.${post.status}`)}
            </span>
            {post.pinned && (
              <span className="badge-slate">
                {t("admin.landing.news.pinnedBadge")}
              </span>
            )}
          </div>
          {post.createdByName && (
            <p className="muted mt-1 text-xs">
              {t("admin.landing.news.byline", { who: post.createdByName })}
            </p>
          )}
        </div>
        {!readOnly && (
          <div className="flex flex-wrap items-center gap-2">
            {post.status !== "PUBLISHED" && (
              <button
                type="button"
                className="btn-primary btn-sm"
                disabled={updateBusy}
                onClick={() => runUpdate({ status: "PUBLISHED" })}
              >
                {t("admin.landing.news.actions.publish")}
              </button>
            )}
            {post.status === "PUBLISHED" && (
              <button
                type="button"
                className="btn-secondary btn-sm"
                disabled={updateBusy}
                onClick={() => runUpdate({ status: "DRAFT" })}
              >
                {t("admin.landing.news.actions.unpublish")}
              </button>
            )}
            <button
              type="button"
              className="btn-secondary btn-sm"
              disabled={updateBusy}
              onClick={() => runUpdate({ pinned: !post.pinned })}
            >
              {post.pinned
                ? t("admin.landing.news.actions.unpin")
                : t("admin.landing.news.actions.pin")}
            </button>
            {post.status !== "ARCHIVED" ? (
              <button
                type="button"
                className="btn-secondary btn-sm"
                disabled={updateBusy}
                onClick={() => runUpdate({ status: "ARCHIVED" })}
              >
                {t("admin.landing.news.actions.archive")}
              </button>
            ) : (
              <button
                type="button"
                className="btn-secondary btn-sm"
                disabled={updateBusy}
                onClick={() => runUpdate({ status: "DRAFT" })}
              >
                {t("admin.landing.news.actions.restore")}
              </button>
            )}
            <button
              type="button"
              className="link-danger text-xs"
              disabled={review.blocked("news:" + post.id)}
              onClick={() =>
                review.open({
                  key: "news:" + post.id,
                  title: t("admin.landing.news.actions.confirmDelete"),
                  description: t("actionReview.contentHelp"),
                  details: <p>{heading}</p>,
                  confirmLabel: t("common.delete"),
                  commit: () => del.mutateAsync({ id: post.id }),
                  refresh: () => invalidateAndReport(utils.home.news),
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
        <MutationFeedback
          error={update.error}
          onReload={() => void guard.reload(update.isPending, () => update.reset?.())}
          reloading={guard.reloading}
          reloadError={guard.reloadError}
          refreshError={guard.refreshError}
          refreshing={guard.syncing}
          onRetryRefresh={() => void guard.sync()}
          busy={update.isPending}
        />
      )}
      {!readOnly && (
        <label className="flex items-center gap-2 text-sm">
          <span className="muted">{t("admin.landing.news.dateLabel")}</span>
          <input
            type="date"
            className="input field-auto"
            value={dateValue}
            disabled={updateBusy}
            onChange={(e) =>
              runUpdate({ publishedAt: e.target.value || null })
            }
          />
        </label>
      )}

      <LocalizedTranslations
        recordKey={`news:${post.id}`}
        recordTitle={heading}
        translations={post.translations}
        images={images}
        readOnly={readOnly}
        onSave={(locale, title, body) => {
          if (owner.blocked) return;
          void owner.submit(
            "home.setNewsTranslation",
            { postId: post.id, locale, title, body },
            (input) => saveTr.mutateAsync(input),
            {
              onAccepted: async (_receipt, { synchronize }) => {
                if (synchronize)
                  await synchronizeLandingText(
                    owner,
                    utils.home.news,
                    undefined,
                    resolveTrpcQueryKey(api.home.news, undefined),
                  );
              },
            },
          );
        }}
        saving={owner.blocked}
        saveError={saveTr.error}
        onRemove={(locale) => removeTr.mutateAsync({ postId: post.id, locale })}
        onRemoved={() => invalidateAndReport(utils.home.news)}
        removing={removeTr.isPending}
      />
    </section>
  );
}
