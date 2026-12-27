"use client";

import { useId, useRef, useState } from "react";
import { useTranslations } from "next-intl";

import { DisclosureIcon } from "~/app/_components/icons";
import { ABOUT_PAGE_SLUG } from "~/lib/about-constants";
import { queuedApprovalId } from "~/lib/approval-outcome";
import {
  invalidateAndReport,
  resolveTrpcQueryKey,
} from "~/lib/invalidate-refresh";
import { settleRefreshes } from "~/lib/settle-refreshes";
import { api } from "~/trpc/react";
import {
  MutationFeedback,
  synchronizeLandingText,
  useLandingIntent,
  useLandingReview,
  useSyncReloadGuard,
  type ImageInfo,
  type SlugRecord,
} from "./landing-context";
import { LayoutEditor } from "./layout-editor";
import { PageSlugField } from "./slug-field";

export type PageRow = {
  id: string;
  slug: string;
  title: Record<string, string>;
  published: boolean;
  showInNav: boolean;
  navOrder: number;
  createdByName: string | null;
  updatedAt: Date;
};

export function PageCard({
  page,
  aboutCustomActive,
  images,
  readOnly,
  readSlug,
  onChanged,
  onMove,
  canUp,
  canDown,
  moving,
}: {
  page: PageRow;
  aboutCustomActive: boolean;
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
  const contentPanelId = useId();
  const review = useLandingReview();
  const utils = api.useUtils();
  const languages = api.i18n.languages.useQuery();
  const [locale, setLocale] = useState("en");
  const [open, setOpen] = useState(false);
  const [opened, setOpened] = useState(false);
  const guard = useSyncReloadGuard(onChanged);
  const update = api.home.updatePage.useMutation({
    onSuccess: async () => {
      await guard.sync();
    },
    onSettled: () => {
      guard.releaseSubmit();
    },
  });
  const del = api.home.deletePage.useMutation();
  const owner = useLandingIntent();
  const setTitle = api.home.setPageTitle.useMutation({ retry: false });
  const updateBusy = guard.isBusy(update.isPending, update.error);
  const runUpdate = (patch: { published?: boolean; showInNav?: boolean }) => {
    guard.run(readOnly || updateBusy, () => {
      update.mutate({
        id: page.id,
        ...patch,
        expectedUpdatedAt: page.updatedAt,
      });
    });
  };

  const heading =
    page.title.en ??
    Object.values(page.title)[0] ??
    t("admin.landing.pages.untitled");

  const isAboutAlternative = page.slug === ABOUT_PAGE_SLUG;
  const viewHref = isAboutAlternative
    ? aboutCustomActive
      ? "/about"
      : "/about?preview=custom"
    : `/p/${page.slug}`;

  return (
    <section className="card space-y-3 p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="text-base font-semibold text-slate-900">{heading}</h3>
          <span className="muted text-xs">
            {isAboutAlternative ? "/about" : `/p/${page.slug}`}
          </span>
          {isAboutAlternative && (
            <span className="badge-slate">
              {t("admin.landing.pages.about.pageBadge")}
            </span>
          )}
          <span className={page.published ? "badge-green" : "badge-slate"}>
            {page.published
              ? t("admin.landing.sections.statusVisible")
              : t("admin.landing.sections.statusHidden")}
          </span>
          {/* Match public navigation; hidden pages retain their saved preference. */}
          {page.published && page.showInNav && !isAboutAlternative && (
            <span className="badge-slate">
              {t("admin.landing.pages.inNav")}
            </span>
          )}
        </div>
        {!readOnly && (
          <div className="flex flex-wrap items-center gap-2">
            <a
              href={viewHref}
              target="_blank"
              rel="noopener noreferrer"
              className="link text-xs"
            >
              {t("admin.landing.sections.viewPage")}{" "}
              <span aria-hidden="true">↗</span>
              <span className="sr-only"> ({t("common.opensInNewTab")})</span>
            </a>
            <button
              type="button"
              className="btn-secondary btn-sm"
              aria-label={`${t("admin.landing.sections.actions.moveUp")} (${heading})`}
              disabled={!canUp || moving}
              onClick={() => onMove(page.id, "up")}
            >
              ↑
            </button>
            <button
              type="button"
              className="btn-secondary btn-sm"
              aria-label={`${t("admin.landing.sections.actions.moveDown")} (${heading})`}
              disabled={!canDown || moving}
              onClick={() => onMove(page.id, "down")}
            >
              ↓
            </button>
            <button
              type="button"
              className="btn-secondary btn-sm"
              disabled={updateBusy}
              onClick={() => runUpdate({ published: !page.published })}
            >
              {page.published
                ? t("admin.landing.sections.actions.hide")
                : t("admin.landing.sections.actions.show")}
            </button>
            <button
              type="button"
              className="link-danger text-xs"
              disabled={review.blocked("pages:" + page.id)}
              onClick={() =>
                review.open({
                  key: "pages:" + page.id,
                  title: t("admin.landing.pages.confirmDelete"),
                  description: t("actionReview.pageHelp"),
                  details: <p>{heading}</p>,
                  confirmLabel: t("common.delete"),
                  commit: () => del.mutateAsync({ id: page.id }),
                  refresh: () =>
                    isAboutAlternative
                      ? settleRefreshes([
                          () => invalidateAndReport(utils.home.pages),
                          () => invalidateAndReport(utils.home.aboutMode),
                        ])
                      : invalidateAndReport(utils.home.pages),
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
              <span className="muted">{t("common.language")}</span>
              <select
                className="select field-auto"
                value={locale}
                onChange={(e) => setLocale(e.target.value)}
              >
                {(languages.data ?? []).map((l) => (
                  <option key={l.code} value={l.code}>
                    {l.label}
                  </option>
                ))}
              </select>
            </label>
            <PageTitleField
              page={page}
              locale={locale}
              setTitle={setTitle}
              onSaved={() =>
                synchronizeLandingText(
                  owner,
                  utils.home.pages,
                  undefined,
                  resolveTrpcQueryKey(api.home.pages, undefined),
                )
              }
            />
            <PageSlugField key={page.id} page={page} readSlug={readSlug} />
            <label className="flex min-h-11 items-center gap-1.5 lg:min-h-10">
              <input
                type="checkbox"
                checked={page.showInNav}
                disabled={updateBusy}
                onChange={(e) => runUpdate({ showInNav: e.target.checked })}
              />
              {t("admin.landing.pages.showInNav")}
            </label>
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

      {!readOnly && (
        <div className="border-t border-slate-100 pt-3">
          <button
            type="button"
            aria-expanded={open}
            aria-controls={open ? contentPanelId : undefined}
            onClick={() => {
              setOpened(true);
              setOpen((v) => !v);
            }}
            className="flex min-h-11 items-center gap-2 text-sm font-medium text-slate-600 lg:min-h-8"
          >
            <DisclosureIcon open={open} />
            {t("admin.landing.pages.editContent")}
          </button>
          {opened && (
            <div id={contentPanelId} hidden={!open} className="mt-3">
              <LayoutEditor
                images={images}
                readOnly={readOnly}
                owner={`page:${page.id}`}
                contentOnly
              />
            </div>
          )}
        </div>
      )}
    </section>
  );
}

function PageTitleField({
  page,
  locale,
  setTitle,
  onSaved,
}: {
  page: PageRow;
  locale: string;
  setTitle: ReturnType<typeof api.home.setPageTitle.useMutation>;
  onSaved: () => Promise<unknown>;
}) {
  const t = useTranslations();
  const guidanceId = useId();
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [prevTitles, setPrevTitles] = useState<Record<string, string>>(
    () => page.title,
  );
  const [editRevisions, setEditRevisions] = useState<Record<string, number>>(
    {},
  );
  const [acceptedRevisions, setAcceptedRevisions] = useState<
    Record<string, number>
  >({});
  const owner = useLandingIntent();
  const edits = useRef<Record<string, number>>({});
  const attempted = useRef<Record<string, number>>({});
  const serverVal = page.title[locale] ?? "";
  if ((prevTitles[locale] ?? "") !== serverVal) {
    setPrevTitles((previous) => ({ ...previous, [locale]: serverVal }));
    if (
      locale in drafts &&
      (editRevisions[locale] ?? 0) <= (acceptedRevisions[locale] ?? 0)
    ) {
      setDrafts((previous) => {
        const next = { ...previous };
        delete next[locale];
        return next;
      });
    }
  }
  const val = drafts[locale] ?? serverVal;
  return (
    <div className="space-y-1">
      {/* Save guidance describes the field without becoming part of its concise name. */}
      <label className="flex items-center gap-2">
        <span className="muted">{t("admin.landing.pages.titleLabel")}</span>
        <input
          aria-describedby={guidanceId}
          className="input field-auto min-w-40"
          value={val}
          disabled={owner.blocked}
          onChange={(e) => {
            if (owner.blocked) return;
            const nextRevision = (edits.current[locale] ?? 0) + 1;
            edits.current[locale] = nextRevision;
            setEditRevisions((previous) => ({
              ...previous,
              [locale]: nextRevision,
            }));
            setDrafts((previous) => ({
              ...previous,
              [locale]: e.target.value,
            }));
          }}
          onBlur={() => {
            const revision = edits.current[locale] ?? 0;
            if (
              owner.blocked ||
              val === serverVal ||
              revision <= (attempted.current[locale] ?? 0)
            )
              return;
            // Closing/refocusing recovery never turns the prior blur into a new
            // UUID. A later deliberate edit owns the next independent intent.
            attempted.current[locale] = revision;
            const submittedLocale = locale;
            void owner.submit(
              "home.setPageTitle",
              { id: page.id, locale: submittedLocale, value: val },
              (input) => setTitle.mutateAsync(input),
              {
                onAccepted: async (_receipt, { synchronize }) => {
                  setAcceptedRevisions((previous) => ({
                    ...previous,
                    [submittedLocale]: Math.max(
                      previous[submittedLocale] ?? 0,
                      revision,
                    ),
                  }));
                  if (synchronize) await onSaved();
                },
              },
            );
          }}
        />
      </label>
      <p id={guidanceId} className="muted text-xs">
        {t("saveBoundary.blur")}
      </p>
    </div>
  );
}
