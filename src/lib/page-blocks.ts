import { z } from "zod";

/**
 * Landing-page block model — the schema, types, and pure helpers. **Client-safe:** no `~/server`
 * import, so the in-browser editor can use these directly (the server loader `getLandingLayout`
 * lives in `~/server/home/blocks.ts`).
 *
 * The page is an ordered list of blocks:
 *   • System blocks (HERO / FEATURES / SECTIONS / NEWS) carry no inline data — they render the
 *     curated pieces whose content is edited in their own tabs. The block only controls position.
 *   • Content blocks (RICH_TEXT / IMAGE / BUTTONS / COLUMNS) store their own data inline; localized
 *     text is a `{ locale: value }` map with `en` fallback; non-text props are shared across locales.
 */

export const LANDING_OWNER = "landing";

export const IMAGE_ID_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;
export const MAX_LOCALIZED_KEYS = 50;
export const MAX_LOCALE_KEY_LENGTH = 32;
export const MAX_LOCALIZED_TEXT_LENGTH = 20_000;
export const MAX_LOCALIZED_LABEL_LENGTH = 500;
export const MAX_LOCALIZED_CAPTION_LENGTH = 1_000;
export const MAX_COLUMN_LEAVES = 20;

const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/;

/** Allow ONLY root-relative paths (`/foo`, rejecting `//evil` and `/\evil`) or parsed
 *  `https:`, `http:`, or `mailto:` URLs. Rejects `javascript:`, `data:`, `vbscript:`, etc. */
export function isSafeBlockHref(href: string): boolean {
  const trimmed = href.trim();
  if (
    trimmed.length === 0 ||
    trimmed.length > 2000 ||
    trimmed !== href ||
    CONTROL_CHARS.test(trimmed)
  ) {
    return false;
  }
  if (trimmed.startsWith("/")) {
    if (!/^\/(?![/\\])/.test(trimmed) || trimmed.includes("\\")) return false;
    try {
      const normalized = new URL(trimmed, "https://internal.invalid");
      return (
        normalized.origin === "https://internal.invalid" &&
        !normalized.pathname.startsWith("//")
      );
    } catch {
      return false;
    }
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "mailto:") return true;
    if (parsed.protocol === "https:" || parsed.protocol === "http:") {
      return (
        /^https?:\/\//i.test(trimmed) && !parsed.username && !parsed.password
      );
    }
    return false;
  } catch {
    return false;
  }
}

export function isSafeImageId(id: string): boolean {
  return IMAGE_ID_PATTERN.test(id);
}

function localizedRecord(maxValueLength: number) {
  return z
    .record(
      z.string().min(1).max(MAX_LOCALE_KEY_LENGTH),
      z.string().max(maxValueLength),
    )
    .refine(
      (record) => Object.keys(record).length <= MAX_LOCALIZED_KEYS,
      `At most ${MAX_LOCALIZED_KEYS} locale entries are allowed.`,
    );
}

const localizedText = localizedRecord(MAX_LOCALIZED_TEXT_LENGTH);
const localizedLabel = localizedRecord(MAX_LOCALIZED_LABEL_LENGTH);
const localizedCaption = localizedRecord(MAX_LOCALIZED_CAPTION_LENGTH);

const blockIdSchema = z.string().min(1).max(100);

const buttonSchema = z.object({
  label: localizedLabel,
  href: z
    .string()
    .max(2000)
    .refine(
      (value) => value === "" || isSafeBlockHref(value),
      "Button URL must be a root-relative path or an https/http/mailto URL.",
    ),
  style: z.enum(["primary", "secondary"]),
});

// Leaf (content) blocks — valid both at the top level and inside a COLUMNS block.
const richTextSchema = z.object({
  id: blockIdSchema,
  type: z.literal("RICH_TEXT"),
  align: z.enum(["left", "center"]).optional(),
  text: localizedText,
});
const imageSchema = z.object({
  id: blockIdSchema,
  type: z.literal("IMAGE"),
  imageId: z
    .string()
    .refine(
      (value) => value === "" || isSafeImageId(value),
      "Invalid image ID.",
    ),
  width: z.enum(["narrow", "wide", "full"]).optional(),
  caption: localizedCaption.optional(),
});
const buttonsSchema = z.object({
  id: blockIdSchema,
  type: z.literal("BUTTONS"),
  align: z.enum(["left", "center"]).optional(),
  buttons: z.array(buttonSchema).max(6),
});

const leafSchema = z.discriminatedUnion("type", [
  richTextSchema,
  imageSchema,
  buttonsSchema,
]);

// COLUMNS lays leaf blocks out in 2–4 columns (one level of nesting; no columns-in-columns).
const columnsSchema = z.object({
  id: blockIdSchema,
  type: z.literal("COLUMNS"),
  /** Render each column as a card (for a card-grid look). */
  card: z.boolean().optional(),
  columns: z
    .array(z.array(leafSchema).max(MAX_COLUMN_LEAVES))
    .min(1)
    .max(4),
});

const blockSchema = z.discriminatedUnion("type", [
  z.object({ id: blockIdSchema, type: z.literal("HERO") }),
  z.object({ id: blockIdSchema, type: z.literal("FEATURES") }),
  z.object({ id: blockIdSchema, type: z.literal("SECTIONS") }),
  z.object({ id: blockIdSchema, type: z.literal("NEWS") }),
  richTextSchema,
  imageSchema,
  buttonsSchema,
  columnsSchema,
]);

export const layoutSchema = z.array(blockSchema).max(100);
export type Block = z.infer<typeof blockSchema>;
/** A leaf content block (no system blocks, no nested columns). */
export type LeafBlock = z.infer<typeof leafSchema>;
export type BlockType = Block["type"];

export const SYSTEM_BLOCK_TYPES = [
  "HERO",
  "FEATURES",
  "SECTIONS",
  "NEWS",
] as const;
export const CONTENT_BLOCK_TYPES = ["RICH_TEXT", "IMAGE", "BUTTONS"] as const;

export function isSystemBlock(type: BlockType): boolean {
  return (SYSTEM_BLOCK_TYPES as readonly string[]).includes(type);
}

/** The out-of-the-box page: the curated pieces in their original order. */
export const DEFAULT_LAYOUT: Block[] = [
  { id: "hero", type: "HERO" },
  { id: "features", type: "FEATURES" },
  { id: "sections", type: "SECTIONS" },
  { id: "news", type: "NEWS" },
];

/** Resolve each text field independently, retaining the chosen language for its markup. */
export function resolveLocalized(
  map: Record<string, string> | undefined,
  locale: string,
): { value: string; locale: string | undefined } {
  if (!map) return { value: "", locale: undefined };
  if (Object.hasOwn(map, locale) && map[locale] != null) {
    return { value: map[locale], locale };
  }
  if (Object.hasOwn(map, "en") && map.en != null) {
    return { value: map.en, locale: "en" };
  }
  const first = Object.entries(map)[0];
  return { value: first?.[1] ?? "", locale: first?.[0] };
}

/** A localized text field resolved for a locale (en fallback, then any value). */
export function pickLocalized(
  map: Record<string, string> | undefined,
  locale: string,
): string {
  return resolveLocalized(map, locale).value;
}
