"use client";

import { useCallback, useEffect, useId, useRef, useState } from "react";
import { useTranslations } from "next-intl";

import { FieldRequirement } from "~/app/_components/field-requirement";
import { Button } from "~/app/_components/ui/button";
import { InlineNotice } from "~/app/_components/ui/patterns";
import { useSafeLocale } from "~/app/_components/use-safe-locale";
import { queuedApprovalId } from "~/lib/approval-outcome";
import { formatHomeImageUploadError } from "~/lib/home-image-upload-error";
import { invalidateAndReport } from "~/lib/invalidate-refresh";
import { api } from "~/trpc/react";
import {
  MutationFeedback,
  useLandingReview,
  type ImageInfo,
  type MutationErrorLike,
} from "./landing-context";

export function ImageLibrary({
  images,
  loading,
  loadError = false,
  readOnly,
  onChanged,
}: {
  images: ImageInfo[];
  loading: boolean;
  loadError?: boolean;
  readOnly: boolean;
  onChanged: () => Promise<unknown>;
}) {
  const t = useTranslations();
  const locale = useSafeLocale();
  const review = useLandingReview();
  const utils = api.useUtils();
  const fileRef = useRef<HTMLInputElement>(null);
  const [uploadRefreshFailed, setUploadRefreshFailed] = useState(false);
  const [uploadRefreshing, setUploadRefreshing] = useState(false);
  const fileId = useId();
  const hintId = useId();
  const altId = useId();
  const [alt, setAlt] = useState("");
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);
  const del = api.home.deleteImage.useMutation();
  const activeRef = useRef(true);
  useEffect(() => {
    activeRef.current = true;
    return () => {
      activeRef.current = false;
    };
  }, []);
  const editAltLock = useRef(false);
  const altRefreshLock = useRef(false);
  const [altRefreshing, setAltRefreshing] = useState(false);
  const [altRefreshError, setAltRefreshError] = useState<string | null>(null);
  const [altRefreshSeq, setAltRefreshSeq] = useState(0);
  const refreshAfterAlt = useCallback(async () => {
    if (!activeRef.current || altRefreshLock.current) return;
    altRefreshLock.current = true;
    setAltRefreshing(true);
    setAltRefreshError(null);
    try {
      await onChanged();
      if (!activeRef.current) return;
      setAltRefreshSeq((seq) => seq + 1);
    } catch (err) {
      if (!activeRef.current) return;
      setAltRefreshError(
        err instanceof Error ? err.message : t("uiPatterns.loadFailed"),
      );
    } finally {
      altRefreshLock.current = false;
      if (activeRef.current) setAltRefreshing(false);
    }
  }, [onChanged, t]);
  const editAlt = api.home.setImageAlt.useMutation({
    onSuccess: async () => {
      await refreshAfterAlt();
    },
    onSettled: () => {
      editAltLock.current = false;
    },
  });
  const { mutate: saveAlt } = editAlt;
  const handleReloadAlt = useCallback(async () => {
    if (editAltLock.current || altRefreshLock.current) return false;
    altRefreshLock.current = true;
    try {
      await onChanged();
      return true;
    } finally {
      altRefreshLock.current = false;
    }
  }, [onChanged]);
  const handleSaveAlt = useCallback(
    (
      id: string,
      nextAlt: string,
      expectedAlt: string | null,
      callbacks: {
        onSuccess: () => void;
        onError: (err: MutationErrorLike) => void;
      },
    ): boolean => {
      if (editAltLock.current || altRefreshLock.current) return false;
      editAltLock.current = true;
      saveAlt(
        { id, alt: nextAlt, expectedAlt },
        {
          onSuccess: () => {
            editAltLock.current = false;
            callbacks.onSuccess();
          },
          onError: (err) => {
            editAltLock.current = false;
            callbacks.onError(err);
          },
          onSettled: () => {
            editAltLock.current = false;
          },
        },
      );
      return true;
    },
    [saveAlt],
  );

  const upload = async () => {
    const file = fileRef.current?.files?.[0];
    if (!file) return;
    setUploading(true);
    setError(null);
    try {
      const form = new FormData();
      form.append("file", file);
      if (alt.trim()) form.append("alt", alt.trim());
      const res = await fetch("/api/admin/home-images", {
        method: "POST",
        body: form,
      });
      if (!res.ok) {
        const data = (await res.json().catch(() => ({}))) as {
          error?: string;
          code?: string;
        };
        setError(
          formatHomeImageUploadError(
            res.status,
            data.error,
            locale,
            t("admin.landing.images.uploadFailed"),
            data.code,
          ),
        );
        return;
      }
      if (fileRef.current) fileRef.current.value = "";
      setAlt("");
      setUploadRefreshing(true);
      try {
        await onChanged();
        setUploadRefreshFailed(false);
      } catch {
        setUploadRefreshFailed(true);
      } finally {
        setUploadRefreshing(false);
      }
    } catch (e) {
      setError(
        formatHomeImageUploadError(
          null,
          e instanceof Error ? e.message : null,
          locale,
          t("admin.landing.images.uploadFailed"),
        ),
      );
    } finally {
      setUploading(false);
    }
  };

  const copy = (text: string, id: string) => {
    void navigator.clipboard?.writeText(text);
    setCopied(id);
    window.setTimeout(() => setCopied((c) => (c === id ? null : c)), 1500);
  };

  return (
    <div className="space-y-5">
      {!readOnly && (
        <section className="card space-y-3 p-5">
          <h2 className="section-title">
            {t("admin.landing.images.upload.title")}
          </h2>
          <div className="space-y-1">
            <label htmlFor={fileId} className="label">
              {t("admin.landing.images.upload.fileLabel")}
            </label>
            <input
              id={fileId}
              ref={fileRef}
              type="file"
              accept="image/png,image/apng,image/jpeg,image/webp,image/gif"
              aria-describedby={hintId}
              className="block text-sm"
            />
          </div>
          <div className="space-y-1">
            <label htmlFor={altId} className="label">
              {t("admin.landing.images.upload.altLabel")}{" "}
              <FieldRequirement state="optional" />
            </label>
            <input
              id={altId}
              className="input w-full"
              value={alt}
              onChange={(e) => setAlt(e.target.value)}
            />
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <button
              type="button"
              className="btn-primary btn-sm"
              disabled={uploading}
              onClick={upload}
            >
              {uploading
                ? t("admin.landing.images.upload.uploading")
                : t("admin.landing.images.upload.button")}
            </button>
            <span id={hintId} className="muted text-xs">
              {t("admin.landing.images.upload.hint")}
            </span>
            {error && (
              <span role="alert" className="text-xs text-red-600">
                {error}
              </span>
            )}
          </div>
        </section>
      )}

      {uploadRefreshFailed && (
        <InlineNotice
          tone="warning"
          announcement="status"
          action={
            <Button
              size="compact"
              disabled={uploadRefreshing}
              onClick={async () => {
                setUploadRefreshing(true);
                try {
                  await onChanged();
                  setUploadRefreshFailed(false);
                } catch {
                  setUploadRefreshFailed(true);
                } finally {
                  setUploadRefreshing(false);
                }
              }}
            >
              {t("profileCompletion.retryRefresh")}
            </Button>
          }
        >
          {t("profileCompletion.refreshFailed")}
        </InlineNotice>
      )}
      <span role="status" className="sr-only">
        {copied ? t("admin.landing.images.copied") : ""}
      </span>

      {loading && (
        <p role="status" className="muted text-sm">
          {t("admin.landing.loading")}
        </p>
      )}
      {!loading && !loadError && images.length === 0 && (
        <p className="muted text-sm">{t("admin.landing.images.empty")}</p>
      )}

      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
        {images.map((img) => (
          <div key={img.id} className="card space-y-2 p-3">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              src={img.url}
              alt={img.alt ?? ""}
              className="h-36 w-full rounded-md border border-slate-200 object-cover"
            />
            <p className="text-xs text-slate-600 [overflow-wrap:anywhere]">
              {img.alt ?? img.id.slice(0, 8)}
            </p>
            {!readOnly && (
              <ImageAltField
                key={img.id}
                img={img}
                saving={editAlt.isPending || altRefreshing || !!altRefreshError}
                refreshSeq={altRefreshSeq}
                onSave={handleSaveAlt}
                onReload={handleReloadAlt}
              />
            )}
            <p className="muted text-[11px]">
              {new Intl.NumberFormat(locale, {
                style: "unit",
                unit: "kilobyte",
                unitDisplay: "short",
              }).format(Math.max(1, Math.round(img.byteSize / 1024)))}
              {img.createdByName ? ` · ${img.createdByName}` : ""}
            </p>
            <div className="flex flex-col gap-1.5 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between sm:gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  className="link text-xs"
                  onClick={() => copy(img.url, `u-${img.id}`)}
                >
                  {copied === `u-${img.id}`
                    ? t("admin.landing.images.copied")
                    : t("admin.landing.images.copyUrl")}
                </button>
                <button
                  type="button"
                  className="link text-xs"
                  onClick={() =>
                    copy(`![${img.alt ?? ""}](${img.url})`, `m-${img.id}`)
                  }
                >
                  {copied === `m-${img.id}`
                    ? t("admin.landing.images.copied")
                    : t("admin.landing.images.copyMarkdown")}
                </button>
              </div>
              {!readOnly && (
                <button
                  type="button"
                  className="link-danger self-start text-xs sm:ms-auto sm:self-center"
                  disabled={review.blocked("images:" + img.id)}
                  onClick={() =>
                    review.open({
                      key: "images:" + img.id,
                      title: t("admin.landing.images.confirmDelete"),
                      description: t("actionReview.imageHelp"),
                      details: <p>{img.alt?.trim() ? img.alt : img.id}</p>,
                      confirmLabel: t("common.delete"),
                      commit: () => del.mutateAsync({ id: img.id }),
                      refresh: () => invalidateAndReport(utils.home.images),
                      approvalId: queuedApprovalId,
                    })
                  }
                >
                  {t("common.delete")}
                </button>
              )}
            </div>
          </div>
        ))}
      </div>
      {altRefreshError && (
        <InlineNotice
          tone="warning"
          announcement="alert"
          action={
            <Button
              variant="secondary"
              size="compact"
              disabled={altRefreshing}
              onClick={() => void refreshAfterAlt()}
            >
              {t("profileCompletion.retryRefresh")}
            </Button>
          }
        >
          {t("profileCompletion.refreshFailed")}
        </InlineNotice>
      )}
    </div>
  );
}

function ImageAltField({
  img,
  saving,
  refreshSeq,
  onSave,
  onReload,
}: {
  img: ImageInfo;
  saving: boolean;
  refreshSeq: number;
  onSave: (
    id: string,
    alt: string,
    expectedAlt: string | null,
    callbacks: {
      onSuccess: () => void;
      onError: (err: MutationErrorLike) => void;
    },
  ) => boolean;
  onReload: () => Promise<boolean>;
}) {
  const t = useTranslations();
  const altInputId = useId();
  const serverAlt = img.alt ?? null;
  // `undefined` follows live `serverAlt`; `string | null` holds our committed value until refetch arrives.
  const [savedAlt, setSavedAlt] = useState<string | null | undefined>(
    undefined,
  );
  // Single state object keeps dirty draft + pinned pre-edit CAS baseline atomically paired.
  const [editState, setEditState] = useState<{
    draft: string;
    expectedAlt: string | null;
  } | null>(null);
  const [prevServerAlt, setPrevServerAlt] = useState(serverAlt);
  const [prevRefreshSeq, setPrevRefreshSeq] = useState(refreshSeq);
  const [cardError, setCardError] = useState<MutationErrorLike>(null);
  const [reloading, setReloading] = useState(false);
  const [reloadError, setReloadError] = useState<string | null>(null);
  const reloadLock = useRef(false);
  const activeRef = useRef(true);
  useEffect(() => {
    activeRef.current = true;
    return () => {
      activeRef.current = false;
    };
  }, []);

  if (prevServerAlt !== serverAlt || prevRefreshSeq !== refreshSeq) {
    setPrevServerAlt(serverAlt);
    setPrevRefreshSeq(refreshSeq);
    // Clearing savedAlt when a post-save refresh completes handles A -> B -> A round-trips cleanly.
    if (savedAlt !== undefined) setSavedAlt(undefined);
  }
  const baselineAlt = savedAlt !== undefined ? savedAlt : serverAlt;
  const baselineText = baselineAlt ?? "";
  const value = editState !== null ? editState.draft : baselineText;
  const isConflict =
    (cardError?.data?.code === "CONFLICT" ||
      cardError?.data?.code === "NOT_FOUND") &&
    !cardError.data.approvalId;

  const handleReload = async () => {
    if (reloading || saving || reloadLock.current) return;
    reloadLock.current = true;
    setReloading(true);
    setReloadError(null);
    try {
      const reloaded = await onReload();
      if (!activeRef.current || !reloaded) return;
      setEditState(null);
      setSavedAlt(undefined);
      setCardError(null);
    } catch (err) {
      if (!activeRef.current) return;
      setReloadError(
        err instanceof Error ? err.message : t("uiPatterns.loadFailed"),
      );
    } finally {
      reloadLock.current = false;
      if (activeRef.current) setReloading(false);
    }
  };

  return (
    <form
      className="space-y-1.5"
      onSubmit={(e) => {
        e.preventDefault();
        if (saving || reloading || reloadLock.current) return;
        const submitted = value;
        const expectedAlt =
          editState !== null ? editState.expectedAlt : baselineAlt;
        const admitted = onSave(img.id, submitted, expectedAlt, {
          onSuccess: () => {
            if (!activeRef.current) return;
            const committedAlt = submitted.trim() || null;
            setCardError(null);
            setReloadError(null);
            setSavedAlt(committedAlt);
            setEditState((current) =>
              current === null || current.draft === submitted
                ? null
                : { draft: current.draft, expectedAlt: committedAlt },
            );
          },
          onError: (err) => {
            if (!activeRef.current) return;
            setCardError(err);
          },
        });
        if (!admitted) return;
        setEditState((current) => current ?? { draft: submitted, expectedAlt });
        setReloadError(null);
      }}
    >
      <label htmlFor={altInputId} className="label text-xs">
        {t("admin.landing.images.upload.altLabel")}
      </label>
      <div className="flex flex-wrap items-center gap-2">
        <input
          id={altInputId}
          className="input min-w-0 flex-1"
          name="alt"
          value={value}
          disabled={reloading}
          onChange={(e) => {
            const next = e.target.value;
            if (next === baselineText && !isConflict) {
              setEditState(null);
            } else {
              setEditState((current) => ({
                draft: next,
                expectedAlt:
                  current !== null ? current.expectedAlt : baselineAlt,
              }));
            }
          }}
          maxLength={300}
        />
        <button className="btn-secondary btn-sm" disabled={saving || reloading}>
          {t("common.save")}
        </button>
      </div>
      <MutationFeedback
        error={cardError}
        onReload={() => void handleReload()}
        reloadLabel={t("academics.reload")}
        reloading={reloading}
        reloadError={reloadError}
        busy={saving}
      />
    </form>
  );
}
