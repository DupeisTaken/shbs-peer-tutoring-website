"use client";

import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { useTranslations } from "next-intl";

import { useSafeLocale } from "~/app/_components/use-safe-locale";
import { localizeAccountErrorOrFallback } from "~/lib/account-error-message";
import { api } from "~/trpc/react";
import type { MutationErrorLike, SlugRecord } from "./landing-context";

/** An accepted slug can be collision-suffixed by the server. Only its owned fresh
 * read acknowledges that submission; an intervening edit keeps its own revision and
 * pins its captured updatedAt baseline across background refreshes and conflicts. */
function useSlugDraft(
  saved: string,
  savedUpdatedAt: Date,
  write: (slug: string, expectedUpdatedAt: Date) => Promise<unknown>,
  read: () => Promise<SlugRecord>,
  onResetError?: () => void,
) {
  const [draft, setDraft] = useState<{
    value: string;
    revision: number;
    expectedUpdatedAt: Date;
    acknowledged?: boolean;
  } | null>(null);
  const savedUpdatedAtRef = useRef(savedUpdatedAt);
  useLayoutEffect(() => {
    savedUpdatedAtRef.current = savedUpdatedAt;
  }, [savedUpdatedAt]);
  const activeRef = useRef(true);
  useEffect(() => {
    activeRef.current = true;
    return () => {
      activeRef.current = false;
    };
  }, []);
  const revision = useRef(0);
  const acknowledged = useRef<number | null>(null);
  const admitted = useRef(false);
  const accepted = useRef<{ revision: number; slug: string } | null>(null);
  const reading = useRef(false);
  const reloadingRef = useRef(false);
  const [busy, setBusy] = useState(false);
  const [needsRefresh, setNeedsRefresh] = useState(false);
  const [reloading, setReloading] = useState(false);
  const [reloadError, setReloadError] = useState<string | null>(null);
  if (
    draft?.acknowledged &&
    draft.value === saved &&
    savedUpdatedAt.getTime() >= draft.expectedUpdatedAt.getTime()
  ) {
    setDraft(null);
  }
  const value = draft?.value ?? saved;
  const change = (next: string) => {
    const nextRevision = ++revision.current;
    setDraft((current) => ({
      value: next,
      revision: nextRevision,
      expectedUpdatedAt: current?.expectedUpdatedAt ?? savedUpdatedAtRef.current,
    }));
  };
  const refresh = async () => {
    const receipt = accepted.current;
    if (!receipt || reading.current) return;
    reading.current = true;
    setBusy(true);
    try {
      const canonical = await read();
      if (!activeRef.current) return;
      if (revision.current === receipt.revision)
        acknowledged.current = receipt.revision;
      const matchesOwnSave =
        canonical.slug === receipt.slug ||
        canonical.slug.startsWith(`${receipt.slug}-`);
      setDraft((current) => {
        if (!current) return null;
        if (current.revision === receipt.revision) {
          return {
            value: canonical.slug,
            revision: receipt.revision,
            expectedUpdatedAt: canonical.updatedAt,
            acknowledged: true,
          };
        }
        // Only adopt the canonical post-save timestamp onto an intervening edit
        // if the server reflects our own save (exact or collision-suffixed);
        // otherwise keep the older baseline so the next blur detects CONFLICT.
        return matchesOwnSave
          ? {
              ...current,
              expectedUpdatedAt: canonical.updatedAt,
            }
          : current;
      });
      accepted.current = null;
      admitted.current = false;
      setNeedsRefresh(false);
    } catch {
      // The write already succeeded. Reblur and Retry may only recover its read.
    } finally {
      reading.current = false;
      if (activeRef.current) setBusy(false);
    }
  };
  const reload = async () => {
    if (admitted.current || reading.current || reloadingRef.current) return;
    reloadingRef.current = true;
    setReloading(true);
    setReloadError(null);
    try {
      await read();
      if (!activeRef.current) return;
      acknowledged.current = null;
      setDraft(null);
      setNeedsRefresh(false);
      onResetError?.();
    } catch (error) {
      if (!activeRef.current) return;
      setReloadError(error instanceof Error ? error.message : "");
    } finally {
      reloadingRef.current = false;
      if (activeRef.current) setReloading(false);
    }
  };
  const commit = async () => {
    if (
      admitted.current ||
      reloadingRef.current ||
      acknowledged.current === revision.current
    )
      return;
    const clean = value
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "");
    const submittedRevision = ++revision.current;
    const expectedAt = draft?.expectedUpdatedAt ?? savedUpdatedAtRef.current;
    setDraft({
      value: clean,
      revision: submittedRevision,
      expectedUpdatedAt: expectedAt,
    });
    if (clean === saved) {
      setDraft(null);
      return;
    }
    if (!clean) return;
    admitted.current = true;
    setBusy(true);
    setReloadError(null);
    try {
      await write(clean, expectedAt);
    } catch {
      admitted.current = false;
      if (activeRef.current) setBusy(false);
      return;
    }
    accepted.current = { revision: submittedRevision, slug: clean };
    if (activeRef.current) setNeedsRefresh(true);
    await refresh();
  };
  return {
    value,
    change,
    commit,
    refresh,
    reload,
    busy,
    needsRefresh,
    reloading,
    reloadError,
  };
}

/** Shared address slug presentation and refresh-recovery banner. */
function SlugFieldView({
  slug,
  error,
  inputClassName,
  placeholder,
  guidanceClassName,
  viewHref,
}: {
  slug: ReturnType<typeof useSlugDraft>;
  error: MutationErrorLike;
  inputClassName: string;
  placeholder?: string;
  guidanceClassName: string;
  viewHref?: string | null;
}) {
  const t = useTranslations();
  const locale = useSafeLocale();
  const inputId = useId();
  const guidanceId = useId();
  const recoveryId = useId();
  const reloadBtnRef = useRef<HTMLButtonElement>(null);
  const showRecovery = slug.needsRefresh && !slug.busy;
  const isConflict =
    error?.data?.code === "CONFLICT" && !error.data.approvalId;
  const isNotFound =
    error?.data?.code === "NOT_FOUND" && !error.data.approvalId;

  return (
    <span className="flex flex-wrap items-center gap-1.5">
      <label htmlFor={inputId} className="muted">
        {t("admin.landing.pageAddress")}
      </label>
      <span className="muted">/p/</span>
      <input
        id={inputId}
        className={inputClassName}
        value={slug.value}
        disabled={slug.reloading}
        placeholder={placeholder}
        onChange={(e) => slug.change(e.target.value)}
        aria-describedby={
          showRecovery ? `${guidanceId} ${recoveryId}` : guidanceId
        }
        onBlur={(e) => {
          if (reloadBtnRef.current && e.relatedTarget === reloadBtnRef.current)
            return;
          void slug.commit();
        }}
      />
      <span id={guidanceId} className={guidanceClassName}>
        {t("saveBoundary.blur")}
      </span>
      {viewHref && (
        <a
          href={viewHref}
          target="_blank"
          rel="noopener noreferrer"
          className="link"
        >
          {t("admin.landing.sections.viewPage")}{" "}
          <span aria-hidden="true">↗</span>
          <span className="sr-only"> ({t("common.opensInNewTab")})</span>
        </a>
      )}
      {showRecovery && (
        <span role="alert" className="text-xs">
          {/* This recovers the canonical read; the accepted write must stay distinct. */}
          <span id={recoveryId}>{t("admin.landing.addressRefreshFailed")}</span>{" "}
          <button
            type="button"
            className="link control-compact"
            onClick={() => void slug.refresh()}
          >
            {t("admin.landing.refreshAddress")}
          </button>
        </span>
      )}
      {error?.data?.approvalId && (
        <span role="status" className="text-amber-700">
          {t("approvals.queuedBody")}
        </span>
      )}
      {error && !error.data?.approvalId && (
        <span
          role={slug.reloadError !== null ? "status" : "alert"}
          className="flex flex-wrap items-center gap-2 text-red-600"
        >
          <span>
            {localizeAccountErrorOrFallback(
              error.message,
              locale,
              isNotFound
                ? t("errorRecovery.notFound")
                : isConflict
                  ? t("errorRecovery.conflict")
                  : t("errorRecovery.generic"),
            )}
          </span>
          {(isConflict || isNotFound) && (
            <button
              ref={reloadBtnRef}
              type="button"
              className="btn-secondary control-compact"
              disabled={slug.reloading || slug.busy}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => void slug.reload()}
            >
              {t("academics.reload")}
            </button>
          )}
        </span>
      )}
      {slug.reloadError !== null && (
        <span role="alert" className="text-red-600">
          {localizeAccountErrorOrFallback(
            slug.reloadError,
            locale,
            t("uiPatterns.loadFailed"),
          )}
        </span>
      )}
    </span>
  );
}

/** Slug editor for a PAGE-mode section (sanitizes on blur; links to the live detail page). */
export function SlugField({
  section,
  readSlug,
}: {
  section: { id: string; slug: string | null; updatedAt: Date };
  readSlug: (id: string) => Promise<SlugRecord>;
}) {
  const t = useTranslations();
  const update = api.home.updateSection.useMutation();
  const slug = useSlugDraft(
    section.slug ?? "",
    section.updatedAt,
    (value, expectedUpdatedAt) =>
      update.mutateAsync({ id: section.id, slug: value, expectedUpdatedAt }),
    () => readSlug(section.id),
    () => update.reset?.(),
  );

  return (
    <SlugFieldView
      slug={slug}
      error={update.error}
      inputClassName="input field-auto min-w-32"
      placeholder={t("admin.landing.sections.slug.placeholder")}
      guidanceClassName="muted text-xs"
      viewHref={section.slug ? `/p/${section.slug}` : null}
    />
  );
}

/** Slug editor for a standalone custom page. */
export function PageSlugField({
  page,
  readSlug,
}: {
  page: { id: string; slug: string; updatedAt: Date };
  readSlug: (id: string) => Promise<SlugRecord>;
}) {
  const update = api.home.updatePage.useMutation();
  const slug = useSlugDraft(
    page.slug,
    page.updatedAt,
    (value, expectedUpdatedAt) =>
      update.mutateAsync({ id: page.id, slug: value, expectedUpdatedAt }),
    () => readSlug(page.id),
    () => update.reset?.(),
  );

  return (
    <SlugFieldView
      slug={slug}
      error={update.error}
      inputClassName="input field-auto min-w-28"
      guidanceClassName="sr-only"
    />
  );
}
