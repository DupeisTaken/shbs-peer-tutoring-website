import { ABOUT_PAGE_SLUG } from "~/lib/about-content";
import type { TransactionDb } from "../transactions";

const MAX_SLUG_LENGTH = 60;

/** Slugs unconditionally redirected by /p/[slug] to dedicated app routes (never editable by CMS). */
export const ALWAYS_RESERVED_PAGE_SLUGS: ReadonlySet<string> = new Set(["faq"]);

/** All /p/[slug] slugs owned by dedicated app routes (/help and /about). */
export const RESERVED_PAGE_SLUGS: ReadonlySet<string> = new Set([
  ...ALWAYS_RESERVED_PAGE_SLUGS,
  ABOUT_PAGE_SLUG,
]);

/**
 * Returns true when `slug` collides with a dedicated `/p/[slug]` redirect route.
 * `"faq"` is always reserved (`/help`); `"about"` is reserved (`/about`) unless the caller
 * explicitly allows the existing system About custom page to retain its own `"about"` slug.
 */
export function isReservedPageSlug(
  slug: string,
  options: { allowAboutSlug?: boolean } = {},
): boolean {
  const normalized = slug.trim().toLowerCase();
  if (ALWAYS_RESERVED_PAGE_SLUGS.has(normalized)) return true;
  if (normalized === ABOUT_PAGE_SLUG) return !options.allowAboutSlug;
  return false;
}

/** Plain-language error message when an explicit CMS slug edit targets a reserved route. */
export function reservedPageSlugMessage(slug: string): string {
  const normalized = slug.trim().toLowerCase();
  if (normalized === ABOUT_PAGE_SLUG) {
    return 'The address "about" is reserved for the About page. Choose a different address.';
  }
  return `The address "${normalized}" is reserved by the site. Choose a different address.`;
}

/** Generated slugs must satisfy the same length and shape constraints as edited slugs. */
export function slugify(title: string): string {
  return title
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, MAX_SLUG_LENGTH)
    .replace(/-+$/g, "");
}

/** Caller holds home:page-slugs until its write commits. Both tables reserve /p/<slug>,
 * including unpublished pages, so publishing later cannot steal another document's URL.
 * Reserved dedicated-route slugs (/p/faq, /p/about) are skipped unless `allowAboutSlug` is set. */
export async function uniquePageSlug(
  tx: TransactionDb,
  base: string,
  self: {
    sectionId?: string;
    pageId?: string;
    allowAboutSlug?: boolean;
  } = {},
): Promise<string> {
  const normalizedBase = base.trim().toLowerCase();
  for (let n = 1; ; n++) {
    const suffix = n === 1 ? "" : `-${n}`;
    const prefix = normalizedBase
      .slice(0, MAX_SLUG_LENGTH - suffix.length)
      .replace(/-+$/g, "");
    const candidate = `${prefix}${suffix}`;
    if (
      isReservedPageSlug(candidate, { allowAboutSlug: self.allowAboutSlug })
    ) {
      continue;
    }
    const section = await tx.landingSection.findFirst({
      where: {
        slug: candidate,
        ...(self.sectionId ? { id: { not: self.sectionId } } : {}),
      },
      select: { id: true },
    });
    const page = await tx.customPage.findFirst({
      where: {
        slug: candidate,
        ...(self.pageId ? { id: { not: self.pageId } } : {}),
      },
      select: { id: true },
    });
    if (!section && !page) return candidate;
  }
}
