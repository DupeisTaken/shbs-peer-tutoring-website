"use client";

import { useId, useState } from "react";
import { useTranslations } from "next-intl";

import { Button } from "~/app/_components/ui/button";
import { InlineNotice, StatePanel } from "~/app/_components/ui/patterns";
import { useUnsavedChangesGuard } from "~/app/_components/use-unsaved-changes-guard";
import {
  useSessionAccessDenied,
  useSessionViewState,
} from "~/app/_components/session-view-state";
import { viewEnum } from "~/lib/session-view-state";
import { localizeAccountErrorOrFallback } from "~/lib/account-error-message";
import { formatClientError } from "~/lib/client-error-message";
import { resolveTrpcQueryKey } from "~/lib/invalidate-refresh";
import { trpcQueryKey } from "~/lib/trpc-query-key";
import { api } from "~/trpc/react";
import {
  synchronizeLandingText,
  useLandingIntent,
  useLandingScene,
  type ImageInfo,
} from "./landing-context";

/** field.key → the leaf under admin.landing.fields.* */
const FIELD_LABEL: Record<string, string> = {
  tagline: "tagline",
  heroTitle: "heroTitle",
  intro: "intro",
  ctaPrimary: "ctaPrimary",
  ctaSecondary: "ctaSecondary",
  heroImageId: "heroImage",
  "features.students.title": "studentsTitle",
  "features.students.body": "studentsBody",
  "features.tutors.title": "tutorsTitle",
  "features.tutors.body": "tutorsBody",
  "features.team.title": "teamTitle",
  "features.team.body": "teamBody",
  footer: "footer",
};

/**
 * The fixed slots, grouped so the editor mirrors the page's anatomy (top → bottom) rather than a
 * flat field dump. Keys map to HOME_FIELDS in src/server/home/content.ts.
 */
const CONTENT_GROUPS: { key: string; fields: string[] }[] = [
  { key: "hero", fields: ["tagline", "heroTitle", "intro", "heroImageId"] },
  { key: "buttons", fields: ["ctaPrimary", "ctaSecondary"] },
  {
    key: "features",
    fields: [
      "features.students.title",
      "features.students.body",
      "features.tutors.title",
      "features.tutors.body",
      "features.team.title",
      "features.team.body",
    ],
  },
  { key: "footer", fields: ["footer"] },
];

type ContentFieldData = {
  key: string;
  kind: "line" | "multiline" | "image";
  global: boolean;
  hasAppTitle: boolean;
  default: string | null;
  override: string | null;
};

export function ContentEditor({
  images,
  readOnly,
}: {
  images: ImageInfo[];
  readOnly: boolean;
}) {
  const t = useTranslations();
  const languages = api.i18n.languages.useQuery();
  const denied = useSessionAccessDenied({
    ...languages,
    denialKey: "landing-content-languages",
    queryKey: trpcQueryKey(api.i18n.languages, ["i18n", "languages"]),
  });
  const [locale, setLocale] = useSessionViewState({
    id: "landing.content.locale.v1",
    initialState: "en",
    parse: viewEnum((languages.data ?? []).map((language) => language.code)),
    enabled: !denied,
    restoreReady: !!languages.data,
  });
  useLandingScene(
    "content",
    { ready: false, denied, scope: locale },
    denied || !languages.data,
  );
  const [openedLocales, setOpenedLocales] = useState<ReadonlySet<string>>(
    () => new Set(["en"]),
  );

  if (denied) return <p role="alert">{t("uiPatterns.loadFailed")}</p>;
  return (
    <div className="space-y-5">
      <p className="muted text-sm">{t("saveBoundary.form")}</p>
      <label className="flex items-center gap-2 text-sm">
        <span className="muted">{t("common.language")}</span>
        <select
          value={locale}
          onChange={(e) => {
            setOpenedLocales((previous) =>
              new Set(previous).add(e.target.value),
            );
            setLocale(e.target.value);
          }}
          className="select field-auto min-w-32"
        >
          {(languages.data ?? []).map((l) => (
            <option key={l.code} value={l.code}>
              {l.label}
              {l.code === "en" ? ` (${t("admin.landing.defaultLang")})` : ""}
            </option>
          ))}
        </select>
      </label>

      {[...new Set([...openedLocales, locale])].map((language) => (
        <div key={language} hidden={language !== locale}>
          <ContentLocaleEditor
            locale={language}
            images={images}
            readOnly={readOnly}
            active={!!languages.data && language === locale && !denied}
          />
        </div>
      ))}
    </div>
  );
}

/** Each visited language owns its field drafts and query; a background update
 * cannot seed a different language into an already edited field. */
function ContentLocaleEditor({
  locale,
  images,
  readOnly,
  active,
}: {
  locale: string;
  images: ImageInfo[];
  readOnly: boolean;
  active: boolean;
}) {
  const t = useTranslations();
  const content = api.home.content.useQuery({ locale });
  const denied = useSessionAccessDenied({
    ...content,
    denialKey: `landing-content:${locale}`,
    queryKey: trpcQueryKey(api.home.content, ["home", "content"], { locale }),
  });
  useLandingScene(
    "content",
    { ready: !!content.data, denied, scope: locale },
    active,
  );
  const utils = api.useUtils();
  const owner = useLandingIntent();
  const refresh = () =>
    synchronizeLandingText(
      owner,
      utils.home.content,
      { locale },
      resolveTrpcQueryKey(api.home.content, { locale }),
    );
  const byKey = new Map(
    (content.data ?? []).map((field) => [field.key, field]),
  );
  if (denied) return <p role="alert">{t("uiPatterns.loadFailed")}</p>;
  return (
    <div className="space-y-5">
      {content.isLoading && (
        <p role="status" className="muted text-sm">
          {t("admin.landing.loading")}
        </p>
      )}
      {!content.isLoading && content.error && (
        <StatePanel
          kind="error"
          title={t("uiPatterns.loadFailed")}
          action={
            <Button onClick={() => void content.refetch()}>
              {t("uiPatterns.retry")}
            </Button>
          }
        />
      )}

      {!content.isLoading &&
        content.data &&
        CONTENT_GROUPS.map((group) => (
          <section key={group.key} className="card p-5">
            <h2 className="section-title">
              {t(`admin.landing.groups.${group.key}.title`)}
            </h2>
            {/* Retain placement guidance only where field labels do not explain the group. */}
            {group.key !== "buttons" && group.key !== "footer" && (
              <p className="muted mt-0.5 mb-3 text-sm">
                {t(`admin.landing.groups.${group.key}.desc`)}
              </p>
            )}
            <div className="mt-3 divide-y divide-slate-100">
              {group.fields.map((key) => {
                const field = byKey.get(key);
                if (!field) return null;
                return field.kind === "image" ? (
                  <ImageSlotField
                    key={key + locale}
                    locale={locale}
                    field={field}
                    images={images}
                    readOnly={readOnly}
                    onSaved={refresh}
                  />
                ) : (
                  <ContentField
                    key={key + locale}
                    locale={locale}
                    field={field}
                    readOnly={readOnly}
                    onSaved={refresh}
                  />
                );
              })}
            </div>
          </section>
        ))}
    </div>
  );
}

function ContentField({
  locale,
  field,
  readOnly,
  onSaved,
}: {
  locale: string;
  field: ContentFieldData;
  readOnly: boolean;
  onSaved: () => Promise<unknown>;
}) {
  const t = useTranslations();
  const baseline = field.override ?? field.default ?? "";
  const fieldId = useId();
  const [value, setValue] = useState(baseline);
  const owner = useLandingIntent();
  const save = api.home.setContent.useMutation({ retry: false });
  const submit = (next: string) =>
    owner.submit(
      "home.setContent",
      { locale, key: field.key, value: next },
      (input) => save.mutateAsync(input),
      {
        onAccepted: async (_receipt, { synchronize }) => {
          if (synchronize) await onSaved();
        },
      },
    );
  const dirty = value !== baseline;
  useUnsavedChangesGuard(dirty);
  const label = t(
    `admin.landing.fields.${FIELD_LABEL[field.key] ?? field.key}`,
  );

  return (
    <div className="py-4 first:pt-0">
      <div className="mb-1 flex items-center justify-between gap-2">
        <label className="label mb-0" htmlFor={fieldId}>
          {label}
        </label>
        <span
          className={field.override != null ? "badge-amber" : "badge-slate"}
        >
          {field.override != null
            ? t("admin.landing.badge.custom")
            : t("admin.landing.badge.default")}
        </span>
      </div>
      {field.kind === "multiline" ? (
        <textarea
          id={fieldId}
          className="textarea w-full"
          rows={3}
          value={value}
          readOnly={readOnly}
          disabled={owner.blocked}
          onChange={(e) => setValue(e.target.value)}
          placeholder={field.default ?? ""}
        />
      ) : (
        <input
          id={fieldId}
          className="input w-full"
          value={value}
          readOnly={readOnly}
          disabled={owner.blocked}
          onChange={(e) => setValue(e.target.value)}
          placeholder={field.default ?? ""}
        />
      )}
      <div className="mt-1.5 flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-center sm:gap-3">
        {field.hasAppTitle && (
          // The hint literally shows the `{appTitle}` token, but ICU reads it as a required
          // variable — feed it the literal string so it renders verbatim instead of throwing.
          <span className="muted text-xs">
            {t("admin.landing.appTitleHint", { appTitle: "{appTitle}" })}
          </span>
        )}
        {!readOnly && (
          <div className="flex flex-wrap items-center gap-3 sm:ms-auto">
            {save.error?.data?.approvalId && (
              <InlineNotice tone="warning" announcement="status">
                {t("approvals.queuedBody")}
              </InlineNotice>
            )}
            {save.error && !save.error.data?.approvalId && (
              <span role="alert" className="text-xs text-red-600">
                {localizeAccountErrorOrFallback(
                  save.error.message,
                  locale,
                  formatClientError(save.error, (key) => t(key)),
                )}
              </span>
            )}
            {field.override != null && (
              <button
                type="button"
                className="link text-xs"
                disabled={owner.blocked}
                onClick={() => {
                  if (owner.blocked) return;
                  setValue(field.default ?? "");
                  void submit("");
                }}
              >
                {t("admin.landing.revert")}
              </button>
            )}
            <button
              type="button"
              className="btn-primary btn-sm"
              disabled={!dirty || owner.blocked}
              onClick={() => {
                if (!owner.blocked) void submit(value);
              }}
            >
              {t("common.save")}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

/** The hero-image slot: pick from the uploaded library (stored globally, locale-agnostic). */
function ImageSlotField({
  locale,
  field,
  images,
  readOnly,
  onSaved,
}: {
  locale: string;
  field: ContentFieldData;
  images: ImageInfo[];
  readOnly: boolean;
  onSaved: () => Promise<unknown>;
}) {
  const t = useTranslations();
  const fieldId = useId();
  const owner = useLandingIntent();
  const save = api.home.setContent.useMutation({ retry: false });
  const [selection, setSelection] = useState<string>();
  const current = selection ?? field.override;
  const label = t(
    `admin.landing.fields.${FIELD_LABEL[field.key] ?? field.key}`,
  );

  return (
    <div className="py-4 first:pt-0">
      <label className="label" htmlFor={fieldId}>
        {label}
      </label>
      <div className="mt-2 flex flex-wrap items-center gap-4">
        {current ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img
            src={`/api/images/${current}`}
            alt=""
            className="h-20 w-32 rounded-md border border-slate-200 object-cover"
          />
        ) : (
          <div className="flex h-20 w-32 items-center justify-center rounded-md border border-dashed border-slate-300 text-xs text-slate-600">
            {t("admin.landing.content.heroImage.none")}
          </div>
        )}
        {!readOnly && (
          <div className="flex flex-col gap-2">
            <select
              id={fieldId}
              disabled={owner.blocked}
              className="select field-auto min-w-44"
              value={current ?? ""}
              onChange={(e) => {
                if (owner.blocked) return;
                const value = e.target.value;
                setSelection(value);
                void owner.submit(
                  "home.setContent",
                  { locale, key: field.key, value },
                  (input) => save.mutateAsync(input),
                  {
                    onAccepted: async (_receipt, { synchronize }) => {
                      if (!synchronize) return;
                      await onSaved();
                      if (owner.maySynchronize()) setSelection(undefined);
                    },
                  },
                );
              }}
            >
              <option value="">
                {t("admin.landing.content.heroImage.choose")}
              </option>
              {images.map((img) => (
                <option key={img.id} value={img.id}>
                  {img.alt ?? img.id.slice(0, 8)}
                </option>
              ))}
            </select>
            {images.length === 0 && (
              <span className="muted text-xs">
                {t("admin.landing.content.heroImage.uploadFirst")}
              </span>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
