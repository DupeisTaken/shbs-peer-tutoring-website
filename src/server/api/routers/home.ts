import { z } from "zod";
import {
  MAX_TRANSLATION_LOCALE_LENGTH,
  translationSetterInputs,
} from "~/lib/translation-intent";
import {
  adminProcedure as baseAdminProcedure,
  createTRPCRouter,
  translatorProcedure as baseTranslatorProcedure,
} from "~/server/api/trpc";
import { expectedUpdatedAt } from "~/server/concurrency";
import { deferUntilCommit, translationPublicationScope } from "~/server/db-scope";
import { getAboutPageMode } from "~/server/home/about";
import { layoutSchema } from "~/server/home/blocks";
import { invalidateHomeCache } from "~/server/home/cache";
import {
  createHomeNews,
  deleteHomeNews,
  listHomeContent,
  listHomeNews,
  parseNewsPublishedAt,
  removeHomeNewsTranslation,
  updateHomeNews,
} from "~/server/home/manage-content";
import {
  approvalRequestReferencesImage,
  deleteHomeImage,
  extractReferencedImageIds,
  homeContentReferencesImage,
  jsonReferencesImage,
  listHomeImages,
  setHomeImageAlt,
  textReferencesImageUrl,
  translationDraftReferencesImage,
} from "~/server/home/manage-images";
import {
  createCustomPage,
  createLandingSection,
  deleteCustomPage,
  deleteLandingSection,
  getPageLayout,
  listCustomPages,
  listLandingSections,
  removeLandingSectionTranslation,
  reorderCustomPages,
  reorderLandingSections,
  setAboutPageMode,
  setPageLayout,
  updateCustomPage,
  updateLandingSection,
} from "~/server/home/manage-pages-sections";
import {
  applyHomeContentTranslation,
  applyHomeNewsTranslation,
  applyHomePageTitleTranslation,
  applyHomeSectionTranslation,
} from "~/server/home/translation-apply";

export {
  parseNewsPublishedAt,
  extractReferencedImageIds,
  textReferencesImageUrl,
  homeContentReferencesImage,
  jsonReferencesImage,
  translationDraftReferencesImage,
  approvalRequestReferencesImage,
};

const invalidateOnHomeMutation = async <T extends { ok: boolean }>({
  next,
  type,
}: {
  next: () => Promise<T>;
  type: string;
}) => {
  const result = await next();
  if (
    type === "mutation" &&
    result.ok &&
    !translationPublicationScope.getStore()
  ) {
    if (
      !deferUntilCommit(async () => {
        invalidateHomeCache();
      })
    ) {
      invalidateHomeCache();
    }
  }
  return result;
};

const homeTranslatorProcedure = baseTranslatorProcedure.use(
  invalidateOnHomeMutation,
);
const homeAdminProcedure = baseAdminProcedure.use(invalidateOnHomeMutation);

const NEWS_STATUS = z.enum(["DRAFT", "PUBLISHED", "ARCHIVED"]);
const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
/** Owner of a block layout: the landing page, or a custom page by id. */
const ownerInput = z.string().regex(/^(landing|page:[a-z0-9]+)$/);

/**
 * Editor API for the public landing page (/admin/landing). Gated by `homeTranslatorProcedure`
 * (elevated staff or a `canTranslate` user). Public rendering does NOT go through here — the
 * landing server component reads `src/server/home/{content,news}.ts` directly. Image upload is a
 * route handler (`/api/admin/home-images`); listing/deleting images lives here.
 */
export const homeRouter = createTRPCRouter({
  // ---- Fixed text slots -----------------------------------------------------

  /** Every landing slot for a locale: its bundled default + the current override (if any). */
  content: homeTranslatorProcedure
    .input(z.object({ locale: z.string().min(1).max(MAX_TRANSLATION_LOCALE_LENGTH) }))
    .query(({ ctx, input }) => listHomeContent(ctx.db, input.locale)),

  /** Set an override; blank — or text equal to the bundled default — clears it (revert). */
  setContent: homeTranslatorProcedure
    .input(translationSetterInputs["home.setContent"])
    .mutation(({ ctx, input: parsed }) => {
      const { intent, ...input } = parsed;
      return applyHomeContentTranslation({
        db: ctx.db,
        session: ctx.session,
        input,
        intent,
      });
    }),

  // ---- Program news ---------------------------------------------------------

  /** All posts (any status) with their translations, for the admin list. */
  news: homeTranslatorProcedure.query(({ ctx }) => listHomeNews(ctx.db)),

  /** Create a draft post with its required English translation. */
  createNews: homeAdminProcedure
    .input(
      z.object({
        title: z.string().trim().min(1).max(200),
        body: z.string().max(20_000),
      }),
    )
    .mutation(({ ctx, input }) =>
      createHomeNews(ctx.db, ctx.session.user, input),
    ),

  /** Update lifecycle / ordering / date. Publishing stamps the date if not already set. */
  updateNews: homeAdminProcedure
    .input(
      z.object({
        id: z.string(),
        status: NEWS_STATUS.optional(),
        pinned: z.boolean().optional(),
        // Date string (yyyy-mm-dd or ISO) or null to clear.
        publishedAt: z.string().nullable().optional(),
        expectedUpdatedAt: expectedUpdatedAt.optional(),
      }),
    )
    .mutation(({ ctx, input }) =>
      updateHomeNews(ctx.db, ctx.session.user.id, input),
    ),

  /** Add or edit one locale's title + body. */
  setNewsTranslation: homeTranslatorProcedure
    .input(translationSetterInputs["home.setNewsTranslation"])
    .mutation(({ ctx, input: parsed }) => {
      const { intent, ...input } = parsed;
      return applyHomeNewsTranslation({
        db: ctx.db,
        session: ctx.session,
        input,
        intent,
      });
    }),

  /** Remove a translation. The `en` fallback can't be removed. */
  removeNewsTranslation: homeAdminProcedure
    .input(
      z.object({
        postId: z.string(),
        locale: z.string().max(MAX_TRANSLATION_LOCALE_LENGTH),
      }),
    )
    .mutation(({ ctx, input }) =>
      removeHomeNewsTranslation(ctx.db, ctx.session.user.id, input),
    ),

  /** Hard-delete a post (and its translations). Archiving via updateNews is the reversible default. */
  deleteNews: homeAdminProcedure
    .input(z.object({ id: z.string() }))
    .mutation(({ ctx, input }) =>
      deleteHomeNews(ctx.db, ctx.session.user.id, input.id),
    ),

  // ---- Image library --------------------------------------------------------

  /** Uploaded images (metadata only — bytes are served from /api/images/[id]). */
  images: homeTranslatorProcedure.query(({ ctx }) => listHomeImages(ctx.db)),

  setImageAlt: homeAdminProcedure
    .input(
      z.object({
        id: z.string(),
        alt: z.string().max(300),
        expectedAlt: z.string().nullable().optional(),
      }),
    )
    .mutation(({ ctx, input }) =>
      setHomeImageAlt(ctx.db, ctx.session.user.id, input),
    ),

  deleteImage: homeAdminProcedure
    .input(z.object({ id: z.string() }))
    .mutation(({ ctx, input }) =>
      deleteHomeImage(ctx.db, ctx.session.user.id, input.id),
    ),

  // ---- Expandable landing sections (accordion panels) -----------------------

  /** All sections (any visibility) in display order, with their translations, for the admin list. */
  sections: homeTranslatorProcedure.query(({ ctx }) =>
    listLandingSections(ctx.db),
  ),

  /** Create a hidden section with its required English translation, appended to the end. */
  createSection: homeAdminProcedure
    .input(
      z.object({
        title: z.string().trim().min(1).max(200),
        body: z.string().max(20_000),
      }),
    )
    .mutation(({ ctx, input }) =>
      createLandingSection(ctx.db, ctx.session.user, input),
    ),

  /** Toggle visibility / expanded-by-default / inline-vs-page mode (+ its detail-page slug). */
  updateSection: homeAdminProcedure
    .input(
      z.object({
        id: z.string(),
        published: z.boolean().optional(),
        openByDefault: z.boolean().optional(),
        mode: z.enum(["INLINE", "PAGE"]).optional(),
        // Lowercase letters/digits/hyphens; blank lets the server derive one from the title.
        slug: z
          .string()
          .trim()
          .max(60)
          .regex(
            /^[a-z0-9]+(?:-[a-z0-9]+)*$/,
            "Use lowercase letters, numbers and hyphens.",
          )
          .or(z.literal(""))
          .optional(),
        expectedUpdatedAt: expectedUpdatedAt.optional(),
      }),
    )
    .mutation(({ ctx, input }) =>
      updateLandingSection(ctx.db, ctx.session.user.id, input),
    ),

  /** Persist a new display order (ids in the desired order). */
  reorderSections: homeAdminProcedure
    .input(
      z.object({
        ids: z.array(z.string()).min(1).max(200),
        expectedIds: z.array(z.string()).max(200).optional(),
      }),
    )
    .mutation(({ ctx, input }) =>
      reorderLandingSections(ctx.db, ctx.session.user.id, input),
    ),

  setSectionTranslation: homeTranslatorProcedure
    .input(translationSetterInputs["home.setSectionTranslation"])
    .mutation(({ ctx, input: parsed }) => {
      const { intent, ...input } = parsed;
      return applyHomeSectionTranslation({
        db: ctx.db,
        session: ctx.session,
        input,
        intent,
      });
    }),

  removeSectionTranslation: homeAdminProcedure
    .input(
      z.object({
        sectionId: z.string(),
        locale: z.string().max(MAX_TRANSLATION_LOCALE_LENGTH),
      }),
    )
    .mutation(({ ctx, input }) =>
      removeLandingSectionTranslation(ctx.db, ctx.session.user.id, input),
    ),

  deleteSection: homeAdminProcedure
    .input(z.object({ id: z.string() }))
    .mutation(({ ctx, input }) =>
      deleteLandingSection(ctx.db, ctx.session.user.id, input.id),
    ),

  // ---- Block layout (landing page or a custom page) -------------------------

  /** A container's block layout and revision timestamp. "landing" falls back to the default page; a page to an empty list. */
  layout: homeTranslatorProcedure
    .input(z.object({ owner: ownerInput.default("landing") }))
    .query(({ ctx, input }) => getPageLayout(ctx.db, input.owner)),

  /** Persist the whole block array for a container (one document). First save creates the row. */
  setLayout: homeAdminProcedure
    .input(
      z.object({
        owner: ownerInput,
        blocks: layoutSchema,
        expectedUpdatedAt: expectedUpdatedAt.nullable().optional(),
      }),
    )
    .mutation(({ ctx, input }) =>
      setPageLayout(ctx.db, ctx.session.user, input),
    ),

  // ---- Custom pages (standalone /p/<slug> pages) ----------------------------

  /** All custom pages (any visibility), in nav order, for the admin list. */
  pages: homeTranslatorProcedure.query(({ ctx }) => listCustomPages(ctx.db)),

  /** Create an unpublished page with an English title and a slug derived from it. */
  createPage: homeAdminProcedure
    .input(z.object({ title: z.string().trim().min(1).max(200) }))
    .mutation(({ ctx, input }) =>
      createCustomPage(ctx.db, ctx.session.user, input),
    ),

  /** Update a page's flags / slug / nav order. */
  updatePage: homeAdminProcedure
    .input(
      z.object({
        id: z.string(),
        published: z.boolean().optional(),
        showInNav: z.boolean().optional(),
        navOrder: z.number().int().min(-100_000).max(100_000).optional(),
        slug: z
          .string()
          .trim()
          .max(60)
          .regex(SLUG_RE, "Use lowercase letters, numbers and hyphens.")
          .optional(),
        expectedUpdatedAt: expectedUpdatedAt.optional(),
      }),
    )
    .mutation(({ ctx, input }) =>
      updateCustomPage(ctx.db, ctx.session.user.id, input),
    ),

  /** Set one locale of a page's title (blank clears it; en is the fallback). */
  setPageTitle: homeTranslatorProcedure
    .input(translationSetterInputs["home.setPageTitle"])
    .mutation(({ ctx, input: parsed }) => {
      const { intent, ...input } = parsed;
      return applyHomePageTitleTranslation({
        db: ctx.db,
        session: ctx.session,
        input,
        intent,
      });
    }),

  /** Persist page order (ids in the desired order) — drives nav order. */
  reorderPages: homeAdminProcedure
    .input(
      z.object({
        ids: z.array(z.string()).min(1).max(200),
        expectedIds: z.array(z.string()).max(200).optional(),
      }),
    )
    .mutation(({ ctx, input }) =>
      reorderCustomPages(ctx.db, ctx.session.user.id, input),
    ),

  // ---- Dedicated About page alternative mode --------------------------------

  /** Current About page mode (built-in dedicated page vs. custom editor alternative). */
  aboutMode: homeTranslatorProcedure.query(({ ctx }) =>
    getAboutPageMode(ctx.db),
  ),

  /**
   * Toggle whether /about renders the custom editor-authored page (slug "about") instead of
   * the built-in dedicated About page. Enabling creates a starter bilingual custom page if
   * none exists yet; disabling restores the built-in page while preserving the custom draft.
   */
  setAboutMode: homeAdminProcedure
    .input(
      z.object({
        useCustom: z.boolean(),
        expectedUseCustom: z.boolean().optional(),
      }),
    )
    .mutation(({ ctx, input }) =>
      setAboutPageMode(ctx.db, ctx.session.user, input),
    ),

  /** Delete a page and its block layout. */
  deletePage: homeAdminProcedure
    .input(z.object({ id: z.string() }))
    .mutation(({ ctx, input }) =>
      deleteCustomPage(ctx.db, ctx.session.user.id, input.id),
    ),
});
