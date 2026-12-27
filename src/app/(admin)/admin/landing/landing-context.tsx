"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { useTranslations } from "next-intl";
import type { QueryClient, QueryKey } from "@tanstack/react-query";

import { Button } from "~/app/_components/ui/button";
import { FieldError, useFormValidation } from "~/app/_components/ui/form-validation";
import { InlineNotice } from "~/app/_components/ui/patterns";
import type { useActionReview } from "~/app/_components/ui/action-review";
import type { useTranslationIntent } from "~/app/_components/use-translation-intent";
import { useSafeLocale } from "~/app/_components/use-safe-locale";
import { localizeAccountErrorOrFallback } from "~/lib/account-error-message";
import { formatClientError } from "~/lib/client-error-message";
import {
  refreshAndRead,
  type FetchRefreshTarget,
} from "~/lib/invalidate-refresh";

export type Tab = "layout" | "content" | "sections" | "pages" | "news" | "images";
export type LandingScene = { ready: boolean; denied: boolean; scope: string };

export const LandingViewContext = createContext<
  ((tab: Tab, scene: LandingScene) => void) | null
>(null);

/** Each lazy panel reports its own usable query, so unrelated image loading cannot
 * trigger viewport restoration before the selected editor is mounted. */
export function useLandingScene(
  tab: Tab,
  scene: LandingScene,
  active = true,
) {
  const report = useContext(LandingViewContext);
  const { ready, denied, scope } = scene;
  useEffect(() => {
    if (active) report?.(tab, { ready, denied, scope });
  }, [report, tab, ready, denied, scope, active]);
}

// The route owns destructive reviews, independently of a card or selected tab.
// Removing a record or switching tabs cannot discard an accepted write's recovery.
export const LandingReviewContext = createContext<ReturnType<
  typeof useActionReview
> | null>(null);

export function useLandingReview() {
  const review = useContext(LandingReviewContext);
  if (!review) throw new Error("Landing review requires its route owner.");
  return review;
}

export type LandingIntent = {
  submit: ReturnType<typeof useTranslationIntent>["submit"];
  blocked: boolean;
  maySynchronize: () => boolean;
  queryClient?: QueryClient;
};

export const LandingIntentContext = createContext<LandingIntent | null>(null);

export function useLandingIntent() {
  const owner = useContext(LandingIntentContext);
  if (!owner) throw new Error("Landing text writes require their route owner.");
  return owner;
}

export async function synchronizeLandingText<TData, TInput = undefined>(
  owner: LandingIntent,
  target: FetchRefreshTarget<TInput, TData>,
  input: TInput,
  queryKey?: QueryKey,
) {
  if (!owner.maySynchronize())
    throw new Error("Landing read authority is unavailable.");
  const rows = await refreshAndRead(target, input, [], {
    queryClient: owner.queryClient,
    queryKey,
  });
  if (!owner.maySynchronize())
    throw new Error("Landing read authority is unavailable.");
  if (!Array.isArray(rows))
    throw new Error("Landing text could not be refreshed.");
}

export type MutationErrorLike =
  | {
      message: string;
      data?: { code?: string | null; approvalId?: string | null } | null;
    }
  | null
  | undefined;

export function isStaleConflictError(error: MutationErrorLike): boolean {
  return (
    !!error &&
    !error.data?.approvalId &&
    (error.data?.code === "CONFLICT" || error.data?.code === "NOT_FOUND")
  );
}

export async function refreshFresh<T>(options: {
  fetch?: () => Promise<T>;
  refetch?: () => Promise<{ data?: T; error?: unknown }>;
  invalidate?: () => Promise<unknown>;
}): Promise<T | undefined> {
  if (options.fetch) {
    return await options.fetch();
  }
  if (options.refetch) {
    const result = await options.refetch();
    if (result?.error) {
      const msg =
        result.error instanceof Error
          ? result.error.message
          : typeof result.error === "object" &&
              "message" in result.error &&
              typeof result.error.message === "string"
            ? result.error.message
            : "Refresh failed.";
      throw result.error instanceof Error ? result.error : new Error(msg);
    }
    return result?.data;
  }
  if (options.invalidate) {
    await options.invalidate();
  }
  return undefined;
}

/** Shared pending/sync-lock/reload-lock guard for optimistic-CAS landing mutations. */
export function useSyncReloadGuard(onRefresh: () => Promise<unknown>) {
  const t = useTranslations();
  const onRefreshRef = useRef(onRefresh);
  useLayoutEffect(() => {
    onRefreshRef.current = onRefresh;
  }, [onRefresh]);
  const activeRef = useRef(true);
  useEffect(() => {
    activeRef.current = true;
    return () => {
      activeRef.current = false;
    };
  }, []);
  const submitLock = useRef(false);
  const syncLock = useRef(false);
  const reloadLock = useRef(false);
  const [syncing, setSyncing] = useState(false);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const [reloading, setReloading] = useState(false);
  const [reloadError, setReloadError] = useState<string | null>(null);

  const sync = useCallback(async () => {
    if (!activeRef.current || syncLock.current || reloadLock.current) return;
    syncLock.current = true;
    setSyncing(true);
    setRefreshError(null);
    try {
      await onRefreshRef.current();
    } catch (error) {
      if (!activeRef.current) return;
      setRefreshError(
        error instanceof Error && error.message
          ? error.message
          : t("uiPatterns.loadFailed"),
      );
    } finally {
      syncLock.current = false;
      if (activeRef.current) setSyncing(false);
    }
  }, [t]);

  const releaseSubmit = useCallback(() => {
    submitLock.current = false;
  }, []);

  const isBusy = useCallback(
    (isPending: boolean, error: MutationErrorLike) =>
      isPending ||
      syncing ||
      !!refreshError ||
      reloading ||
      isStaleConflictError(error),
    [syncing, refreshError, reloading],
  );

  const run = useCallback((disabled: boolean, action: () => void) => {
    if (
      disabled ||
      submitLock.current ||
      syncLock.current ||
      reloadLock.current
    )
      return;
    submitLock.current = true;
    setReloadError(null);
    action();
  }, []);

  const reload = useCallback(
    async (isPending: boolean, onReset?: () => void) => {
      if (
        isPending ||
        submitLock.current ||
        syncLock.current ||
        reloadLock.current
      )
        return;
      reloadLock.current = true;
      setReloading(true);
      setReloadError(null);
      try {
        await onRefreshRef.current();
        if (!activeRef.current) return;
        onReset?.();
        setRefreshError(null);
      } catch (error) {
        if (!activeRef.current) return;
        setReloadError(
          error instanceof Error && error.message
            ? error.message
            : t("uiPatterns.loadFailed"),
        );
      } finally {
        reloadLock.current = false;
        if (activeRef.current) setReloading(false);
      }
    },
    [t],
  );

  return {
    activeRef,
    syncing,
    refreshError,
    reloading,
    reloadError,
    sync,
    releaseSubmit,
    isBusy,
    run,
    reload,
  };
}

/** Shared mutation error, CONFLICT/NOT_FOUND reload, and post-save refresh recovery feedback. */
export function MutationFeedback({
  error,
  onReload,
  reloadLabel,
  reloading = false,
  reloadError,
  refreshError,
  refreshing = false,
  onRetryRefresh,
  busy = false,
}: {
  error?: MutationErrorLike;
  onReload?: () => void;
  reloadLabel?: string;
  reloading?: boolean;
  reloadError?: string | null;
  refreshError?: string | null;
  refreshing?: boolean;
  onRetryRefresh?: () => void;
  busy?: boolean;
}) {
  const t = useTranslations();
  const locale = useSafeLocale();
  const approvalId = error?.data?.approvalId;
  const isConflict = !approvalId && error?.data?.code === "CONFLICT";
  const isNotFound = !approvalId && error?.data?.code === "NOT_FOUND";
  const errorMessage = error
    ? localizeAccountErrorOrFallback(
        error.message,
        locale,
        isNotFound
          ? t("errorRecovery.notFound")
          : isConflict
            ? t("errorRecovery.conflict")
            : t("errorRecovery.generic"),
      )
    : null;
  return (
    <>
      {approvalId && (
        <InlineNotice tone="warning" announcement="status">
          {t("approvals.queuedBody")}
        </InlineNotice>
      )}
      {(isConflict || isNotFound) && errorMessage && (
        <InlineNotice
          tone="error"
          announcement={reloadError ? "status" : "alert"}
          action={
            onReload ? (
              <Button
                variant="secondary"
                size="compact"
                disabled={reloading || busy}
                onClick={onReload}
              >
                {reloadLabel ?? t("profileCompletion.reload")}
              </Button>
            ) : undefined
          }
        >
          {errorMessage}
        </InlineNotice>
      )}
      {errorMessage && !approvalId && !isConflict && !isNotFound && (
        <p role="alert" className="text-sm text-red-600">
          {errorMessage}
        </p>
      )}
      {reloadError && (
        <p role="alert" className="text-sm text-red-600">
          {localizeAccountErrorOrFallback(
            reloadError,
            locale,
            t("uiPatterns.loadFailed"),
          )}
        </p>
      )}
      {refreshError && (
        <InlineNotice
          tone="warning"
          announcement="alert"
          action={
            onRetryRefresh ? (
              <Button
                variant="secondary"
                size="compact"
                disabled={refreshing}
                onClick={onRetryRefresh}
              >
                {t("profileCompletion.retryRefresh")}
              </Button>
            ) : undefined
          }
        >
          {t("profileCompletion.refreshFailed")}
        </InlineNotice>
      )}
    </>
  );
}

/** Shared create-item card for news posts, expandable sections, and custom pages. */
export function CreateItemForm({
  heading,
  titleLabel,
  titlePlaceholder,
  titleErrorId,
  createLabel,
  title,
  onTitleChange,
  body,
  onBodyChange,
  bodyLabel,
  bodyPlaceholder,
  bodyRows = 4,
  pending,
  isBusy,
  error,
  resetSeq,
  onSubmit,
  refreshFailed = false,
  refreshing = false,
  onRetryRefresh,
}: {
  heading: string;
  titleLabel: string;
  titlePlaceholder: string;
  titleErrorId: string;
  createLabel: string;
  title: string;
  onTitleChange: (value: string) => void;
  body?: string;
  onBodyChange?: (value: string) => void;
  bodyLabel?: string;
  bodyPlaceholder?: string;
  bodyRows?: number;
  pending: boolean;
  isBusy?: () => boolean;
  error: MutationErrorLike;
  resetSeq: number;
  onSubmit: (trimmedTitle: string) => void;
  refreshFailed?: boolean;
  refreshing?: boolean;
  onRetryRefresh?: () => void;
}) {
  const t = useTranslations();
  const uiLocale = useSafeLocale();
  const validationText = useTranslations("formValidation");
  const newTitleId = useId();
  const newBodyId = useId();
  const {
    formRef: createSectionRef,
    attempted: createAttempted,
    markAttempted: markCreateAttempted,
    resetValidation: resetCreateValidation,
  } = useFormValidation<HTMLElement>();

  useEffect(() => {
    if (resetSeq > 0) resetCreateValidation();
  }, [resetSeq, resetCreateValidation]);

  const handleClick = () => {
    if (pending || isBusy?.()) return;
    if (!title.trim()) {
      markCreateAttempted();
      return;
    }
    resetCreateValidation();
    onSubmit(title.trim());
  };

  const titleInvalid = createAttempted && !title.trim();
  const hasBody = onBodyChange !== undefined && body !== undefined;

  if (!hasBody) {
    return (
      <section ref={createSectionRef} className="card space-y-3 p-5">
        <h2 className="section-title">{heading}</h2>
        <div className="space-y-1">
          <label htmlFor={newTitleId} className="label">
            {titleLabel}
          </label>
          <div className="flex flex-wrap items-start gap-3">
            <div className="min-w-48 flex-1">
              <input
                id={newTitleId}
                className="input w-full"
                value={title}
                aria-invalid={titleInvalid ? true : undefined}
                aria-describedby={titleInvalid ? titleErrorId : undefined}
                onChange={(e) => onTitleChange(e.target.value)}
                placeholder={titlePlaceholder}
              />
              <FieldError id={titleErrorId}>
                {titleInvalid ? validationText("titleRequired") : null}
              </FieldError>
            </div>
            <button
              type="button"
              className="btn-primary btn-sm"
              disabled={pending}
              onClick={handleClick}
            >
              {createLabel}
            </button>
          </div>
        </div>
        {error?.data?.approvalId && (
          <InlineNotice tone="warning" announcement="status">
            {t("approvals.queuedBody")}
          </InlineNotice>
        )}
        {error && !error.data?.approvalId && (
          <span role="alert" className="text-sm text-red-600">
            {localizeAccountErrorOrFallback(
              error.message,
              uiLocale,
              formatClientError(error, (key) => t(key)),
            )}
          </span>
        )}
        {refreshFailed && onRetryRefresh && (
          <InlineNotice
            tone="warning"
            announcement="status"
            action={
              <Button
                size="compact"
                disabled={refreshing}
                onClick={onRetryRefresh}
              >
                {t("profileCompletion.retryRefresh")}
              </Button>
            }
          >
            {t("profileCompletion.refreshFailed")}
          </InlineNotice>
        )}
      </section>
    );
  }

  return (
    <section ref={createSectionRef} className="card space-y-3 p-5">
      <h2 className="section-title">{heading}</h2>
      <div className="space-y-1">
        <label htmlFor={newTitleId} className="label">
          {titleLabel}
        </label>
        <input
          id={newTitleId}
          className="input w-full"
          value={title}
          aria-invalid={titleInvalid ? true : undefined}
          aria-describedby={titleInvalid ? titleErrorId : undefined}
          onChange={(e) => onTitleChange(e.target.value)}
          placeholder={titlePlaceholder}
        />
        <FieldError id={titleErrorId}>
          {titleInvalid ? validationText("titleRequired") : null}
        </FieldError>
      </div>
      <div className="space-y-1">
        <label htmlFor={newBodyId} className="label">
          {bodyLabel}
        </label>
        <textarea
          id={newBodyId}
          className="textarea w-full font-mono text-base lg:text-xs"
          rows={bodyRows}
          value={body}
          onChange={(e) => onBodyChange(e.target.value)}
          placeholder={bodyPlaceholder}
        />
      </div>
      <div className="flex items-center gap-3">
        <button
          type="button"
          className="btn-primary btn-sm"
          disabled={pending}
          onClick={handleClick}
        >
          {createLabel}
        </button>
        {error?.data?.approvalId && (
          <InlineNotice tone="warning" announcement="status">
            {t("approvals.queuedBody")}
          </InlineNotice>
        )}
        {error && !error.data?.approvalId && (
          <span role="alert" className="text-sm text-red-600">
            {localizeAccountErrorOrFallback(
              error.message,
              uiLocale,
              formatClientError(error, (key) => t(key)),
            )}
          </span>
        )}
      </div>
      {refreshFailed && onRetryRefresh && (
        <InlineNotice
          tone="warning"
          announcement="status"
          action={
            <Button
              size="compact"
              disabled={refreshing}
              onClick={onRetryRefresh}
            >
              {t("profileCompletion.retryRefresh")}
            </Button>
          }
        >
          {t("profileCompletion.refreshFailed")}
        </InlineNotice>
      )}
    </section>
  );
}

export type ImageInfo = {
  id: string;
  url: string;
  alt: string | null;
  mimeType: string;
  byteSize: number;
  createdByName: string | null;
  createdAt: Date;
};

export type TranslationRow = { locale: string; title: string; body: string };
export type SlugRecord = { slug: string; updatedAt: Date };
