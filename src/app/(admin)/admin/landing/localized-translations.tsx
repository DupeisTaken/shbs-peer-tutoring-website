"use client";

import { useId, useMemo, useRef, useState } from "react";
import { useTranslations } from "next-intl";

import { FieldError, useFormValidation } from "~/app/_components/ui/form-validation";
import { useSafeLocale } from "~/app/_components/use-safe-locale";
import { useUnsavedChangesGuard } from "~/app/_components/use-unsaved-changes-guard";
import { Markdown } from "~/app/_components/markdown";
import {
  localizeClientError,
  type LocalizableClientError,
} from "~/lib/account-error-message";
import { queuedApprovalId } from "~/lib/approval-outcome";
import { formatClientError } from "~/lib/client-error-message";
import { api } from "~/trpc/react";
import {
  useLandingReview,
  type ImageInfo,
  type TranslationRow,
} from "./landing-context";

/**
 * Per-locale title + markdown body editor shared by news posts and landing sections. The language
 * picker offers `en` (the fallback) plus any added languages; the parent owns the save/remove
 * mutations so the same UI drives different routers.
 */
export function LocalizedTranslations({
  recordKey,
  recordTitle,
  translations,
  images,
  readOnly,
  onSave,
  saving,
  saveError,
  onRemove,
  removing,
  onRemoved,
}: {
  recordKey: string;
  recordTitle: string;
  translations: TranslationRow[];
  images: ImageInfo[];
  readOnly: boolean;
  onSave: (locale: string, title: string, body: string) => void;
  saving: boolean;
  saveError: LocalizableClientError;
  onRemove: (locale: string) => Promise<unknown>;
  onRemoved: () => Promise<unknown>;
  removing: boolean;
}) {
  const t = useTranslations();
  const languageSelectId = useId();
  const review = useLandingReview();
  const languages = api.i18n.languages.useQuery();
  const langs = useMemo(
    () => (languages.data ?? []).map((l) => ({ code: l.code, label: l.label })),
    [languages.data],
  );
  const byLocale = useMemo(
    () => new Map(translations.map((tr) => [tr.locale, tr])),
    [translations],
  );
  const codes = langs.map((l) => l.code);
  const labelFor = (c: string) => langs.find((l) => l.code === c)?.label ?? c;

  const existing = [
    "en",
    ...codes.filter((c) => c !== "en" && byLocale.has(c)),
    ...[...byLocale.keys()].filter((c) => c !== "en" && !codes.includes(c)),
  ];
  const [drafts, setDrafts] = useState<string[]>([]);
  const available = [
    ...existing,
    ...drafts.filter((d) => !existing.includes(d)),
  ];
  const notAdded = codes.filter((c) => !available.includes(c));
  const [active, setActive] = useState("en");
  const [openedLocales, setOpenedLocales] = useState<ReadonlySet<string>>(
    () => new Set(["en"]),
  );
  const changeLocale = (locale: string) => {
    setOpenedLocales((previous) => new Set(previous).add(locale));
    setActive(locale);
  };
  const isDraft = !byLocale.has(active);

  return (
    <div className="border-t border-slate-100 pt-3">
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <label htmlFor={languageSelectId} className="muted text-sm">
          {t("admin.landing.translation.language")}
        </label>
        <select
          id={languageSelectId}
          value={active}
          onChange={(e) => changeLocale(e.target.value)}
          className="select field-auto min-w-32"
        >
          {available.map((c) => (
            <option key={c} value={c}>
              {labelFor(c)}
              {c === "en" ? ` (${t("admin.landing.defaultLang")})` : ""}
            </option>
          ))}
        </select>
        {!readOnly && notAdded.length > 0 && (
          <select
            value=""
            disabled={saving}
            aria-label={t("admin.landing.translation.add")}
            onChange={(e) => {
              const c = e.target.value;
              if (!c) return;
              setDrafts((d) => [...d, c]);
              changeLocale(c);
            }}
            className="select field-auto min-w-40"
          >
            <option value="">{t("admin.landing.translation.add")}</option>
            {notAdded.map((c) => (
              <option key={c} value={c}>
                {labelFor(c)}
              </option>
            ))}
          </select>
        )}
      </div>

      {available
        .filter((locale) => openedLocales.has(locale))
        .map((locale) => (
          <div key={locale} hidden={locale !== active}>
            <LocalizedBodyEditor
              locale={locale}
              row={byLocale.get(locale)}
              images={images}
              readOnly={readOnly}
              onSave={onSave}
              saving={saving}
              saveError={saveError}
            />
          </div>
        ))}

      {!readOnly && active !== "en" && (
        <div className="mt-2">
          {isDraft ? (
            <button
              type="button"
              className="link text-xs"
              disabled={saving}
              onClick={() => {
                setDrafts((d) => d.filter((x) => x !== active));
                setOpenedLocales(
                  (previous) =>
                    new Set(
                      [...previous].filter((locale) => locale !== active),
                    ),
                );
                setActive("en");
              }}
            >
              {t("admin.landing.translation.discard")}
            </button>
          ) : (
            <button
              type="button"
              className="link-danger text-xs"
              disabled={
                saving || removing || review.blocked(`${recordKey}:${active}`)
              }
              onClick={() =>
                review.open({
                  key: `${recordKey}:${active}`,
                  title: t("admin.landing.translation.confirmRemove", {
                    lang: labelFor(active),
                  }),
                  description: t("actionReview.translationHelp"),
                  details: (
                    <p>
                      {recordTitle} · {labelFor(active)}
                    </p>
                  ),
                  confirmLabel: t("common.delete"),
                  commit: () => onRemove(active),
                  refresh: async () => {
                    await onRemoved();
                    setActive("en");
                  },
                  approvalId: queuedApprovalId,
                  repeatAfterRefresh: true,
                })
              }
            >
              {t("admin.landing.translation.remove")}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

function LocalizedBodyEditor({
  locale,
  row,
  images,
  readOnly,
  onSave,
  saving,
  saveError,
}: {
  locale: string;
  row: TranslationRow | undefined;
  images: ImageInfo[];
  readOnly: boolean;
  onSave: (locale: string, title: string, body: string) => void;
  saving: boolean;
  saveError: LocalizableClientError;
}) {
  const t = useTranslations();
  const uiLocale = useSafeLocale();
  const validationText = useTranslations("formValidation");
  const fieldId = useId();
  const { formRef, attempted, markAttempted, resetValidation } =
    useFormValidation<HTMLFormElement>();
  const [title, setTitle] = useState(row?.title ?? "");
  const [body, setBody] = useState(row?.body ?? "");
  const [preview, setPreview] = useState(false);
  const bodyRef = useRef<HTMLTextAreaElement>(null);
  const dirty = title !== (row?.title ?? "") || body !== (row?.body ?? "");
  useUnsavedChangesGuard(dirty);
  const titleInvalid = attempted && !title.trim();
  const titleErrorId = `${fieldId}-title-error`;

  const insertImage = (img: ImageInfo) => {
    const snippet = `![${img.alt ?? ""}](${img.url})`;
    const el = bodyRef.current;
    if (el && typeof el.selectionStart === "number") {
      const start = el.selectionStart;
      const end = el.selectionEnd;
      setBody(body.slice(0, start) + snippet + body.slice(end));
    } else {
      setBody(body ? `${body}\n\n${snippet}` : snippet);
    }
  };

  return (
    <form
      ref={formRef}
      noValidate
      className="space-y-2"
      onSubmit={(e) => {
        e.preventDefault();
        if (readOnly || !dirty || saving) return;
        if (!title.trim()) {
          markAttempted();
          return;
        }
        resetValidation();
        onSave(locale, title.trim(), body);
      }}
    >
      <div>
        <label className="label" htmlFor={`${fieldId}-title`}>
          {t("admin.landing.translation.titleLabel")}
        </label>
        <input
          id={`${fieldId}-title`}
          className="input w-full font-semibold"
          aria-invalid={titleInvalid || undefined}
          aria-describedby={titleInvalid ? titleErrorId : undefined}
          value={title}
          readOnly={readOnly}
          disabled={saving}
          onChange={(e) => setTitle(e.target.value)}
          placeholder={t("admin.landing.translation.titlePlaceholder")}
        />
        <FieldError id={titleErrorId}>
          {titleInvalid ? validationText("titleRequired") : null}
        </FieldError>
      </div>
      {preview ? (
        <div className="min-h-[6rem] rounded-md border border-slate-200 px-3 py-2 text-sm text-slate-700">
          {body.trim() ? (
            <Markdown>{body}</Markdown>
          ) : (
            <span className="muted">
              {t("admin.landing.translation.previewEmpty")}
            </span>
          )}
        </div>
      ) : (
        <div>
          <label className="label" htmlFor={`${fieldId}-body`}>
            {t("admin.landing.translation.bodyLabel")}
          </label>
          <textarea
            id={`${fieldId}-body`}
            ref={bodyRef}
            className="textarea w-full font-mono text-base lg:text-xs"
            rows={6}
            value={body}
            readOnly={readOnly}
            disabled={saving}
            onChange={(e) => setBody(e.target.value)}
            placeholder={t("admin.landing.translation.bodyPlaceholder")}
          />
        </div>
      )}
      <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center sm:justify-between sm:gap-3">
        <div className="flex flex-wrap items-center gap-3">
          <button
            type="button"
            className="link text-xs"
            onClick={() => setPreview((v) => !v)}
          >
            {preview
              ? t("admin.landing.translation.edit")
              : t("admin.landing.translation.preview")}
          </button>
          {!readOnly && images.length > 0 && !preview && (
            <select
              value=""
              aria-label={t("admin.landing.translation.insertImage")}
              disabled={saving}
              onChange={(e) => {
                const img = images.find((i) => i.id === e.target.value);
                if (img) insertImage(img);
              }}
              className="select field-auto min-w-40 text-base lg:text-xs"
            >
              <option value="">
                {t("admin.landing.translation.insertImage")}
              </option>
              {images.map((img) => (
                <option key={img.id} value={img.id}>
                  {img.alt ?? img.id.slice(0, 8)}
                </option>
              ))}
            </select>
          )}
        </div>
        {!readOnly && (
          <div className="flex flex-wrap items-center gap-3 sm:ms-auto">
            {saveError && (
              <span role="alert" className="text-xs text-red-600">
                {localizeClientError(
                  saveError,
                  uiLocale,
                  formatClientError(
                    typeof saveError === "string"
                      ? { message: saveError }
                      : saveError,
                    (key) => t(key),
                  ),
                )}
              </span>
            )}
            <button
              type="submit"
              className="btn-primary btn-sm"
              disabled={!dirty || saving}
            >
              {t("common.save")}
            </button>
          </div>
        )}
      </div>
    </form>
  );
}
