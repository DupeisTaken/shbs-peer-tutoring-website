"use client";

import { memo, useCallback, useId } from "react";
import { useTranslations } from "next-intl";

import {
  type Block,
  type LeafBlock,
  CONTENT_BLOCK_TYPES,
  isSystemBlock,
} from "~/lib/page-blocks";
import type { ImageInfo } from "./landing-context";
import { makeContentBlock, SYSTEM_BLOCK_TAB } from "./layout-blocks";

export const BlockCard = memo(function BlockCard({
  block,
  index,
  count,
  locale,
  images,
  readOnly,
  onChange,
  onMove,
  onRemove,
}: {
  block: Block;
  index: number;
  count: number;
  locale: string;
  images: ImageInfo[];
  readOnly: boolean;
  onChange: (index: number, b: Block) => void;
  onMove: (index: number, dir: "up" | "down") => void;
  onRemove: (index: number) => void;
}) {
  const t = useTranslations();
  const system = isSystemBlock(block.type);
  const handleChange = useCallback(
    (next: Block) => onChange(index, next),
    [onChange, index],
  );

  return (
    <section className="card p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <span className="badge-slate">
            {t(`admin.landing.layout.blockTypes.${block.type}`)}
          </span>
          {system && (
            <span className="muted text-xs">
              {t("admin.landing.layout.systemHint", {
                tab: t(`admin.landing.tabs.${SYSTEM_BLOCK_TAB[block.type]}`),
              })}
            </span>
          )}
        </div>
        {!readOnly && (
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              className="btn-secondary btn-sm"
              aria-label={`${t("admin.landing.sections.actions.moveUp")} (${t(`admin.landing.layout.blockTypes.${block.type}`)})`}
              disabled={index === 0}
              onClick={() => onMove(index, "up")}
            >
              ↑
            </button>
            <button
              type="button"
              className="btn-secondary btn-sm"
              aria-label={`${t("admin.landing.sections.actions.moveDown")} (${t(`admin.landing.layout.blockTypes.${block.type}`)})`}
              disabled={index === count - 1}
              onClick={() => onMove(index, "down")}
            >
              ↓
            </button>
            <button
              type="button"
              className="link-danger text-xs"
              onClick={() => onRemove(index)}
            >
              {t("admin.landing.layout.remove")}
            </button>
          </div>
        )}
      </div>

      {!system && !readOnly && (
        <div className="mt-3">
          {block.type === "RICH_TEXT" && (
            <RichTextBlockEditor
              block={block}
              locale={locale}
              onChange={handleChange}
            />
          )}
          {block.type === "IMAGE" && (
            <ImageBlockEditor
              block={block}
              locale={locale}
              images={images}
              onChange={handleChange}
            />
          )}
          {block.type === "BUTTONS" && (
            <ButtonsBlockEditor
              block={block}
              locale={locale}
              onChange={handleChange}
            />
          )}
          {block.type === "COLUMNS" && (
            <ColumnsBlockEditor
              block={block}
              locale={locale}
              images={images}
              onChange={handleChange}
            />
          )}
        </div>
      )}
    </section>
  );
});

/** Editor for one leaf block inside a column (reuses the same field editors as the top level). */
function LeafEditor({
  block,
  locale,
  images,
  onChange,
}: {
  block: LeafBlock;
  locale: string;
  images: ImageInfo[];
  onChange: (b: LeafBlock) => void;
}) {
  if (block.type === "RICH_TEXT")
    return (
      <RichTextBlockEditor
        block={block}
        locale={locale}
        onChange={(b) => onChange(b as LeafBlock)}
      />
    );
  if (block.type === "IMAGE")
    return (
      <ImageBlockEditor
        block={block}
        locale={locale}
        images={images}
        onChange={(b) => onChange(b as LeafBlock)}
      />
    );
  return (
    <ButtonsBlockEditor
      block={block}
      locale={locale}
      onChange={(b) => onChange(b as LeafBlock)}
    />
  );
}

function ColumnsBlockEditor({
  block,
  locale,
  images,
  onChange,
}: {
  block: Extract<Block, { type: "COLUMNS" }>;
  locale: string;
  images: ImageInfo[];
  onChange: (b: Block) => void;
}) {
  const t = useTranslations();
  const setColumn = (ci: number, col: LeafBlock[]) =>
    onChange({
      ...block,
      columns: block.columns.map((c, i) => (i === ci ? col : c)),
    });

  return (
    <div className="space-y-3">
      <label className="flex min-h-11 items-center gap-1.5 text-xs text-slate-600 lg:min-h-8">
        <input
          type="checkbox"
          checked={block.card ?? false}
          onChange={(e) => onChange({ ...block, card: e.target.checked })}
        />
        {t("admin.landing.layout.columns.card")}
      </label>

      {block.columns.map((col, ci) => (
        <div key={ci} className="rounded-md border border-slate-200 p-3">
          <div className="mb-2 flex items-center justify-between">
            <span className="text-xs font-semibold text-slate-500 uppercase">
              {t("admin.landing.layout.columns.columnLabel", { n: ci + 1 })}
            </span>
            {block.columns.length > 1 && (
              <button
                type="button"
                className="link-danger text-xs"
                onClick={() =>
                  onChange({
                    ...block,
                    columns: block.columns.filter((_, i) => i !== ci),
                  })
                }
              >
                {t("admin.landing.layout.columns.removeColumn")}
              </button>
            )}
          </div>

          <div className="space-y-2">
            {col.map((leaf, li) => (
              <div key={leaf.id} className="rounded bg-slate-50 p-2">
                <div className="mb-1.5 flex items-center justify-between">
                  <span className="badge-slate">
                    {t(`admin.landing.layout.blockTypes.${leaf.type}`)}
                  </span>
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      className="btn-secondary btn-sm"
                      aria-label={`${t("admin.landing.sections.actions.moveUp")} (${t(`admin.landing.layout.blockTypes.${leaf.type}`)})`}
                      disabled={li === 0}
                      onClick={() => {
                        const next = [...col];
                        const tmp = next[li]!;
                        next[li] = next[li - 1]!;
                        next[li - 1] = tmp;
                        setColumn(ci, next);
                      }}
                    >
                      ↑
                    </button>
                    <button
                      type="button"
                      className="btn-secondary btn-sm"
                      aria-label={`${t("admin.landing.sections.actions.moveDown")} (${t(`admin.landing.layout.blockTypes.${leaf.type}`)})`}
                      disabled={li === col.length - 1}
                      onClick={() => {
                        const next = [...col];
                        const tmp = next[li]!;
                        next[li] = next[li + 1]!;
                        next[li + 1] = tmp;
                        setColumn(ci, next);
                      }}
                    >
                      ↓
                    </button>
                    <button
                      type="button"
                      className="link-danger text-xs"
                      onClick={() =>
                        setColumn(
                          ci,
                          col.filter((_, i) => i !== li),
                        )
                      }
                    >
                      {t("admin.landing.layout.remove")}
                    </button>
                  </div>
                </div>
                <LeafEditor
                  block={leaf}
                  locale={locale}
                  images={images}
                  onChange={(b) =>
                    setColumn(
                      ci,
                      col.map((x, i) => (i === li ? b : x)),
                    )
                  }
                />
              </div>
            ))}
            <label className="flex flex-col gap-1 text-xs">
              <span className="muted">
                {t("admin.landing.layout.columns.addBlockLabel")}
              </span>
              <select
                value=""
                onChange={(e) => {
                  if (!e.target.value) return;
                  setColumn(ci, [
                    ...col,
                    makeContentBlock(
                      e.target.value as (typeof CONTENT_BLOCK_TYPES)[number],
                    ),
                  ]);
                }}
                className="select field-auto min-w-40 text-base lg:text-xs"
              >
                <option value="">
                  {t("admin.landing.layout.columns.addBlock")}
                </option>
                {CONTENT_BLOCK_TYPES.map((tp) => (
                  <option key={tp} value={tp}>
                    {t(`admin.landing.layout.blockTypes.${tp}`)}
                  </option>
                ))}
              </select>
            </label>
          </div>
        </div>
      ))}

      {block.columns.length < 4 && (
        <button
          type="button"
          className="btn-secondary btn-sm"
          onClick={() =>
            onChange({ ...block, columns: [...block.columns, []] })
          }
        >
          {t("admin.landing.layout.columns.addColumn")}
        </button>
      )}
    </div>
  );
}

function AlignSelect({
  value,
  onChange,
}: {
  value: "left" | "center";
  onChange: (a: "left" | "center") => void;
}) {
  const t = useTranslations();
  return (
    <label className="flex items-center gap-2 text-xs">
      <span className="muted">{t("admin.landing.layout.align.label")}</span>
      <select
        className="select field-auto"
        value={value}
        onChange={(e) => onChange(e.target.value as "left" | "center")}
      >
        <option value="left">{t("admin.landing.layout.align.left")}</option>
        <option value="center">{t("admin.landing.layout.align.center")}</option>
      </select>
    </label>
  );
}

function RichTextBlockEditor({
  block,
  locale,
  onChange,
}: {
  block: Extract<Block, { type: "RICH_TEXT" }>;
  locale: string;
  onChange: (b: Block) => void;
}) {
  const t = useTranslations();
  const fieldId = useId();
  return (
    <div className="space-y-2">
      <label className="label" htmlFor={fieldId}>
        {t("admin.landing.translation.bodyLabel")}
      </label>
      <textarea
        id={fieldId}
        className="textarea w-full font-mono text-base lg:text-xs"
        rows={4}
        value={block.text[locale] ?? ""}
        onChange={(e) =>
          onChange({
            ...block,
            text: { ...block.text, [locale]: e.target.value },
          })
        }
        placeholder={t("admin.landing.layout.richText.placeholder")}
      />
      <AlignSelect
        value={block.align ?? "left"}
        onChange={(a) => onChange({ ...block, align: a })}
      />
    </div>
  );
}

function ImageBlockEditor({
  block,
  locale,
  images,
  onChange,
}: {
  block: Extract<Block, { type: "IMAGE" }>;
  locale: string;
  images: ImageInfo[];
  onChange: (b: Block) => void;
}) {
  const t = useTranslations();
  const captionId = useId();
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-3">
        {block.imageId ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img
            src={`/api/images/${block.imageId}`}
            alt=""
            className="h-16 w-24 rounded border border-slate-200 object-cover"
          />
        ) : (
          <div className="flex h-16 w-24 items-center justify-center rounded border border-dashed border-slate-300 text-xs text-slate-600">
            {t("admin.landing.content.heroImage.none")}
          </div>
        )}
        <label className="flex items-center gap-2 text-xs">
          <span className="muted">
            {t("admin.landing.layout.blockTypes.IMAGE")}
          </span>
          <select
            className="select field-auto min-w-40"
            value={block.imageId}
            onChange={(e) => onChange({ ...block, imageId: e.target.value })}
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
        </label>
        <label className="flex items-center gap-2 text-xs">
          <span className="muted">{t("admin.landing.layout.image.width")}</span>
          <select
            className="select field-auto"
            value={block.width ?? "wide"}
            onChange={(e) =>
              onChange({
                ...block,
                width: e.target.value as "narrow" | "wide" | "full",
              })
            }
          >
            <option value="narrow">
              {t("admin.landing.layout.image.narrow")}
            </option>
            <option value="wide">{t("admin.landing.layout.image.wide")}</option>
            <option value="full">{t("admin.landing.layout.image.full")}</option>
          </select>
        </label>
      </div>
      <div className="space-y-1">
        <label htmlFor={captionId} className="label text-xs">
          {t("admin.landing.layout.image.caption")}
        </label>
        <input
          id={captionId}
          className="input w-full"
          value={block.caption?.[locale] ?? ""}
          onChange={(e) =>
            onChange({
              ...block,
              caption: { ...(block.caption ?? {}), [locale]: e.target.value },
            })
          }
        />
      </div>
    </div>
  );
}

function ButtonsBlockEditor({
  block,
  locale,
  onChange,
}: {
  block: Extract<Block, { type: "BUTTONS" }>;
  locale: string;
  onChange: (b: Block) => void;
}) {
  const t = useTranslations();
  const setButton = (i: number, b: (typeof block.buttons)[number]) =>
    onChange({
      ...block,
      buttons: block.buttons.map((x, idx) => (idx === i ? b : x)),
    });
  return (
    <div className="space-y-2">
      {block.buttons.map((b, i) => (
        <div key={i} className="flex flex-wrap items-end gap-2">
          <label className="flex flex-col gap-1 text-xs">
            <span className="muted">
              {t("admin.landing.layout.buttons.label")}
            </span>
            <input
              className="input field-auto min-w-32"
              value={b.label[locale] ?? ""}
              onChange={(e) =>
                setButton(i, {
                  ...b,
                  label: { ...b.label, [locale]: e.target.value },
                })
              }
            />
          </label>
          <label className="flex flex-col gap-1 text-xs">
            <span className="muted">
              {t("admin.landing.layout.buttons.href")}
            </span>
            <input
              className="input field-auto min-w-40"
              value={b.href}
              onChange={(e) => setButton(i, { ...b, href: e.target.value })}
            />
          </label>
          <label className="flex flex-col gap-1 text-xs">
            <span className="muted">
              {t("admin.landing.layout.buttons.style")}
            </span>
            <select
              className="select field-auto"
              value={b.style}
              onChange={(e) =>
                setButton(i, {
                  ...b,
                  style: e.target.value as "primary" | "secondary",
                })
              }
            >
              <option value="primary">
                {t("admin.landing.layout.buttons.primary")}
              </option>
              <option value="secondary">
                {t("admin.landing.layout.buttons.secondary")}
              </option>
            </select>
          </label>
          <button
            type="button"
            className="link-danger min-h-11 text-xs lg:min-h-10"
            onClick={() =>
              onChange({
                ...block,
                buttons: block.buttons.filter((_, idx) => idx !== i),
              })
            }
          >
            {t("admin.landing.layout.remove")}
          </button>
        </div>
      ))}
      <div className="flex items-center gap-3">
        <button
          type="button"
          className="btn-secondary btn-sm"
          onClick={() =>
            onChange({
              ...block,
              buttons: [
                ...block.buttons,
                { label: {}, href: "", style: "primary" },
              ],
            })
          }
        >
          {t("admin.landing.layout.buttons.add")}
        </button>
        <AlignSelect
          value={block.align ?? "left"}
          onChange={(a) => onChange({ ...block, align: a })}
        />
      </div>
    </div>
  );
}
