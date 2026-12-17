import { withTranslationWrite } from "~/server/translation-destination";
import { inTransaction, lockEntity } from "~/server/transactions";
import { lockUsernameNamespace } from "~/server/auth/username-namespace";
import { expectedUpdatedAt, staleConflict } from "~/server/concurrency";
import { slugify, uniquePageSlug } from "~/server/home/slugs";
import { proposeTranslation } from "~/server/translation-drafts";
import { TRPCError } from "@trpc/server";
import { z } from "zod";

import {
  createTRPCRouter,
  translatorProcedure as baseTranslatorProcedure,
  adminProcedure as baseAdminProcedure,
} from "~/server/api/trpc";
import {
  deferUntilCommit,
  translationPublicationScope,
} from "~/server/db-scope";
import { invalidateHomeCache } from "~/server/home/cache";
import { invalidateHomeImageCache } from "~/server/home/image-cache";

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

const translatorProcedure = baseTranslatorProcedure.use(invalidateOnHomeMutation);
const adminProcedure = baseAdminProcedure.use(invalidateOnHomeMutation);
import {
  GLOBAL_LOCALE,
  HOME_FIELDS,
  isHomeFieldKey,
  storageLocale,
} from "~/server/home/content";
import { getAboutPageMode } from "~/server/home/about";
import {
  ABOUT_CUSTOM_MODE_KEY,
  ABOUT_PAGE_SLUG,
  buildStarterAboutBlocks,
  buildStarterAboutTitle,
} from "~/lib/about-content";
import { landingDefault } from "~/server/home/defaults";
import {
  DEFAULT_LAYOUT,
  layoutSchema,
} from "~/server/home/blocks";
import { pageOwnerKey } from "~/server/home/pages";
import { programDayStart } from "~/lib/program-time";
import { getProgramTimeZone } from "~/server/program/time-zone";
import { translationSetterInputs } from "~/lib/translation-intent";
import { dispatchTranslationWrite } from "~/server/translation-intents";

/** Parse a Program News publication date in the configured program timezone so date-only
 * picker strings round-trip identically across positive, negative, and UTC offsets. */
export function parseNewsPublishedAt(value: string, timeZone: string): Date {
  try {
    if (/^\d{4}-\d{2}-\d{2}$/.test(value)) {
      return programDayStart(value, timeZone);
    }
    const parsed = new Date(value);
    if (Number.isNaN(parsed.getTime())) {
      throw new Error("Invalid publish date.");
    }
    return parsed;
  } catch {
    throw new TRPCError({
      code: "BAD_REQUEST",
      message: "Invalid publish date.",
    });
  }
}

const NEWS_STATUS = z.enum(["DRAFT", "PUBLISHED", "ARCHIVED"]);

const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
/** Owner of a block layout: the landing page, or a custom page by id. */
const ownerInput = z.string().regex(/^(landing|page:[a-z0-9]+)$/);

/**
 * Editor API for the public landing page (/admin/landing). Gated by `translatorProcedure`
 * (elevated staff or a `canTranslate` user). Public rendering does NOT go through here — the
 * landing server component reads `src/server/home/{content,news}.ts` directly. Image upload is a
 * route handler (`/api/admin/home-images`); listing/deleting images lives here.
 */
export const homeRouter = createTRPCRouter({
  // ---- Fixed text slots -----------------------------------------------------

  /** Every landing slot for a locale: its bundled default + the current override (if any). */
  content: translatorProcedure
    .input(z.object({ locale: z.string().min(1) }))
    .query(async ({ ctx, input }) => {
      const rows = await ctx.db.homeContent.findMany({
        where: { locale: { in: Array.from(new Set([input.locale, "en"])) } },
        select: { key: true, locale: true, value: true },
      });
      return HOME_FIELDS.map((field) => {
        const want = storageLocale(field.key, input.locale);
        const override =
          rows.find((r) => r.key === field.key && r.locale === want)?.value ??
          null;
        return {
          key: field.key,
          kind: field.kind,
          global: Boolean(field.global),
          hasAppTitle: Boolean(field.hasAppTitle),
          default:
            field.kind === "image"
              ? null
              : landingDefault(input.locale, field.key),
          override,
        };
      });
    }),

  /** Set an override; blank — or text equal to the bundled default — clears it (revert). */
  setContent: translatorProcedure
    .input(translationSetterInputs["home.setContent"])
    .mutation(({ ctx, input: parsed }) => {
      const { intent, ...input } = parsed;
      return dispatchTranslationWrite({
        db: ctx.db,
        session: ctx.session,
        operation: "home.setContent",
        intent,
        business: input,
        work: async (tx, actorSession) => {
          const draftId = await proposeTranslation(
            tx,
            actorSession,
            "home.setContent",
            input,
          );
          if (draftId) return { result: { ok: true, cleared: false }, draftId };
          if (!isHomeFieldKey(input.key)) {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: "Unknown content key.",
            });
          }
          const locale = storageLocale(input.key, input.locale);
          const value = input.value;
          const def = landingDefault(input.locale, input.key);
          if (!value.trim() || value === def) {
            await tx.homeContent.deleteMany({
              where: { key: input.key, locale },
            });
            return { result: { ok: true, cleared: true } };
          }
          await tx.homeContent.upsert({
            where: { key_locale: { key: input.key, locale } },
            update: { value, updatedByName: actorSession.user.name },
            create: {
              key: input.key,
              locale,
              value,
              updatedByName: actorSession.user.name,
            },
          });
          return { result: { ok: true, cleared: false } };
        },
      });
    }),

  // ---- Program news ---------------------------------------------------------

  /** All posts (any status) with their translations, for the admin list. */
  news: translatorProcedure.query(async ({ ctx }) => {
    const posts = await ctx.db.newsPost.findMany({
      orderBy: [
        { pinned: "desc" },
        { publishedAt: "desc" },
        { createdAt: "desc" },
      ],
      select: {
        id: true,
        status: true,
        pinned: true,
        publishedAt: true,
        createdByName: true,
        createdAt: true,
        updatedAt: true,
        translations: { select: { locale: true, title: true, body: true } },
      },
    });
    return posts;
  }),

  /** Create a draft post with its required English translation. */
  createNews: adminProcedure
    .input(
      z.object({
        title: z.string().trim().min(1).max(200),
        body: z.string().max(20_000),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const post = await ctx.db.newsPost.create({
        data: {
          createdByName: ctx.session.user.name,
          translations: {
            create: { locale: "en", title: input.title, body: input.body },
          },
        },
        select: { id: true },
      });
      return post;
    }),

  /** Update lifecycle / ordering / date. Publishing stamps the date if not already set. */
  updateNews: adminProcedure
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
      inTransaction(ctx.db, async (tx) => {
        await lockUsernameNamespace(tx);
        await lockEntity(tx, `home:news:${input.id}`);
        const post = await tx.newsPost.findUnique({
          where: { id: input.id },
          select: { status: true, publishedAt: true, updatedAt: true },
        });
        if (!post) throw new TRPCError({ code: "NOT_FOUND" });
        if (
          input.expectedUpdatedAt !== undefined &&
          post.updatedAt.getTime() !== input.expectedUpdatedAt.getTime()
        ) {
          throw new TRPCError({
            code: "CONFLICT",
            message: "This news post changed. Reload before saving.",
          });
        }

        const data: {
          status?: "DRAFT" | "PUBLISHED" | "ARCHIVED";
          pinned?: boolean;
          publishedAt?: Date | null;
        } = {};
        if (input.status) data.status = input.status;
        if (input.pinned !== undefined) data.pinned = input.pinned;
        if (input.publishedAt !== undefined) {
          if (input.publishedAt) {
            const timeZone = await getProgramTimeZone(tx);
            data.publishedAt = parseNewsPublishedAt(input.publishedAt, timeZone);
          } else {
            data.publishedAt = null;
          }
        }
        // Stamp a publish date the first time it goes live and none was given.
        if (
          input.status === "PUBLISHED" &&
          !post.publishedAt &&
          data.publishedAt === undefined
        ) {
          data.publishedAt = new Date();
        }
        await tx.newsPost.update({ where: { id: input.id }, data });
        return { ok: true };
      }),
    ),

  /** Add or edit one locale's title + body. */
  setNewsTranslation: translatorProcedure
    .input(translationSetterInputs["home.setNewsTranslation"])
    .mutation(({ ctx, input: parsed }) => {
      const { intent, ...input } = parsed;
      return dispatchTranslationWrite({
        db: ctx.db,
        session: ctx.session,
        operation: "home.setNewsTranslation",
        intent,
        business: input,
        work: async (tx, actorSession) => {
          const draftId = await proposeTranslation(
            tx,
            actorSession,
            "home.setNewsTranslation",
            input,
          );
          if (draftId) return { result: { ok: true }, draftId };
          await tx.newsTranslation.upsert({
            where: {
              postId_locale: { postId: input.postId, locale: input.locale },
            },
            update: { title: input.title, body: input.body },
            create: {
              postId: input.postId,
              locale: input.locale,
              title: input.title,
              body: input.body,
            },
          });
          return { result: { ok: true } };
        },
      });
    }),

  /** Remove a translation. The `en` fallback can't be removed. */
  removeNewsTranslation: adminProcedure
    .input(z.object({ postId: z.string(), locale: z.string() }))
    .mutation(({ ctx, input }) =>
      withTranslationWrite(ctx.db, async (tx) => {
        if (input.locale === "en") {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message:
              "The English version is the fallback and can't be removed.",
          });
        }
        await tx.newsTranslation.deleteMany({
          where: { postId: input.postId, locale: input.locale },
        });
        return { ok: true };
      }),
    ),

  /** Hard-delete a post (and its translations). Archiving via updateNews is the reversible default. */
  deleteNews: adminProcedure
    .input(z.object({ id: z.string() }))
    .mutation(({ ctx, input }) =>
      withTranslationWrite(ctx.db, async (tx) => {
        await tx.newsPost.delete({ where: { id: input.id } });
        return { ok: true };
      }),
    ),

  // ---- Image library --------------------------------------------------------

  /** Uploaded images (metadata only — bytes are served from /api/images/[id]). */
  images: translatorProcedure.query(async ({ ctx }) => {
    const rows = await ctx.db.homeImage.findMany({
      orderBy: { createdAt: "desc" },
      select: {
        id: true,
        alt: true,
        mimeType: true,
        byteSize: true,
        createdByName: true,
        createdAt: true,
      },
    });
    return rows.map((r) => ({ ...r, url: `/api/images/${r.id}` }));
  }),

  setImageAlt: adminProcedure
    .input(
      z.object({
        id: z.string(),
        alt: z.string().max(300),
        expectedAlt: z.string().nullable().optional(),
      }),
    )
    .mutation(({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        await lockUsernameNamespace(tx);
        await lockEntity(tx, "home:images");
        if (input.expectedAlt !== undefined) {
          const current = await tx.homeImage.findUnique({
            where: { id: input.id },
            select: { alt: true },
          });
          if (!current || (current.alt ?? null) !== input.expectedAlt) {
            staleConflict();
          }
        }
        await tx.homeImage.update({
          where: { id: input.id },
          data: { alt: input.alt.trim() || null },
        });
        return { ok: true };
      }),
    ),

  deleteImage: adminProcedure
    .input(z.object({ id: z.string() }))
    .mutation(async ({ ctx, input }) => {
      const url = `/api/images/${input.id}`;
      // Draft and archived content still owns its images; deleting one would break later restore.
      const [fixed, news, sections, policies, layouts] = await Promise.all([
        ctx.db.homeContent.count({ where: { value: { contains: input.id } } }),
        ctx.db.newsTranslation.count({ where: { body: { contains: url } } }),
        ctx.db.landingSectionTranslation.count({
          where: { body: { contains: url } },
        }),
        ctx.db.policyDocument.count({ where: { body: { contains: url } } }),
        ctx.db.pageLayout.findMany({ select: { blocks: true } }),
      ]);
      if (
        fixed ||
        news ||
        sections ||
        policies ||
        layouts.some((row) => JSON.stringify(row.blocks).includes(input.id))
      ) {
        throw new TRPCError({
          code: "CONFLICT",
          message:
            "This image is used by website content. Replace its references before deleting it.",
        });
      }
      await ctx.db.homeImage.delete({ where: { id: input.id } });
      invalidateHomeImageCache(input.id);
      return { ok: true };
    }),

  // ---- Expandable landing sections (accordion panels) -----------------------

  /** All sections (any visibility) in display order, with their translations, for the admin list. */
  sections: translatorProcedure.query(async ({ ctx }) => {
    return ctx.db.landingSection.findMany({
      orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
      select: {
        id: true,
        sortOrder: true,
        published: true,
        openByDefault: true,
        mode: true,
        slug: true,
        createdByName: true,
        createdAt: true,
        updatedAt: true,
        translations: { select: { locale: true, title: true, body: true } },
      },
    });
  }),

  /** Create a hidden section with its required English translation, appended to the end. */
  createSection: adminProcedure
    .input(
      z.object({
        title: z.string().trim().min(1).max(200),
        body: z.string().max(20_000),
      }),
    )
    .mutation(async ({ ctx, input }) => {
      const max = await ctx.db.landingSection.aggregate({
        _max: { sortOrder: true },
      });
      const section = await ctx.db.landingSection.create({
        data: {
          sortOrder: (max._max.sortOrder ?? 0) + 1,
          createdByName: ctx.session.user.name,
          translations: {
            create: { locale: "en", title: input.title, body: input.body },
          },
        },
        select: { id: true },
      });
      return section;
    }),

  /** Toggle visibility / expanded-by-default / inline-vs-page mode (+ its detail-page slug). */
  updateSection: adminProcedure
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
      inTransaction(ctx.db, async (tx) => {
        await lockUsernameNamespace(tx);
        // The namespace is shared by custom pages and PAGE-mode landing sections.
        await lockEntity(tx, "home:page-slugs");
        const data: {
          published?: boolean;
          openByDefault?: boolean;
          mode?: "INLINE" | "PAGE";
          slug?: string;
        } = {};
        if (input.published !== undefined) data.published = input.published;
        if (input.openByDefault !== undefined)
          data.openByDefault = input.openByDefault;
        if (input.mode !== undefined) data.mode = input.mode;

        const current = await tx.landingSection.findUnique({
          where: { id: input.id },
          select: {
            slug: true,
            mode: true,
            updatedAt: true,
            translations: { select: { locale: true, title: true } },
          },
        });
        if (!current) throw new TRPCError({ code: "NOT_FOUND" });
        if (
          input.expectedUpdatedAt !== undefined &&
          current.updatedAt.getTime() !== input.expectedUpdatedAt.getTime()
        ) {
          throw new TRPCError({
            code: "CONFLICT",
            message: "This landing section changed. Reload before saving.",
          });
        }

        const goingToPage = (input.mode ?? current.mode) === "PAGE";
        // An explicit slug wins; otherwise a PAGE section without one gets a slug derived from its title.
        let desiredSlug: string | undefined;
        if (input.slug) desiredSlug = input.slug;
        else if (goingToPage && !current.slug) {
          const enTitle =
            current.translations.find((tr) => tr.locale === "en")?.title ??
            current.translations[0]?.title ??
            "section";
          desiredSlug = slugify(enTitle) || "section";
        }
        if (desiredSlug) {
          data.slug = await uniquePageSlug(tx, desiredSlug, {
            sectionId: input.id,
          });
        }

        await tx.landingSection.update({ where: { id: input.id }, data });
        return { ok: true };
      }),
    ),

  /** Persist a new display order (ids in the desired order). */
  reorderSections: adminProcedure
    .input(
      z.object({
        ids: z.array(z.string()).min(1).max(200),
        expectedIds: z.array(z.string()).max(200).optional(),
      }),
    )
    .mutation(({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        await lockEntity(tx, "home:sections");
        if (input.expectedIds !== undefined) {
          const rows = await tx.landingSection.findMany({
            orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
            select: { id: true },
          });
          const currentIds = rows.map((row) => row.id);
          if (
            JSON.stringify(currentIds) !== JSON.stringify(input.expectedIds) ||
            input.ids.length !== currentIds.length ||
            new Set(input.ids).size !== currentIds.length ||
            currentIds.some((id) => !input.ids.includes(id))
          ) {
            throw new TRPCError({
              code: "CONFLICT",
              message: "Landing sections changed. Reload before reordering.",
            });
          }
        }
        for (let i = 0; i < input.ids.length; i++) {
          await tx.landingSection.update({
            where: { id: input.ids[i]! },
            data: { sortOrder: i },
          });
        }
        return { ok: true };
      }),
    ),

  setSectionTranslation: translatorProcedure
    .input(translationSetterInputs["home.setSectionTranslation"])
    .mutation(({ ctx, input: parsed }) => {
      const { intent, ...input } = parsed;
      return dispatchTranslationWrite({
        db: ctx.db,
        session: ctx.session,
        operation: "home.setSectionTranslation",
        intent,
        business: input,
        work: async (tx, actorSession) => {
          const draftId = await proposeTranslation(
            tx,
            actorSession,
            "home.setSectionTranslation",
            input,
          );
          if (draftId) return { result: { ok: true }, draftId };
          await tx.landingSectionTranslation.upsert({
            where: {
              sectionId_locale: {
                sectionId: input.sectionId,
                locale: input.locale,
              },
            },
            update: { title: input.title, body: input.body },
            create: {
              sectionId: input.sectionId,
              locale: input.locale,
              title: input.title,
              body: input.body,
            },
          });
          return { result: { ok: true } };
        },
      });
    }),

  removeSectionTranslation: adminProcedure
    .input(z.object({ sectionId: z.string(), locale: z.string() }))
    .mutation(({ ctx, input }) =>
      withTranslationWrite(ctx.db, async (tx) => {
        if (input.locale === "en") {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message:
              "The English version is the fallback and can't be removed.",
          });
        }
        await tx.landingSectionTranslation.deleteMany({
          where: { sectionId: input.sectionId, locale: input.locale },
        });
        return { ok: true };
      }),
    ),

  deleteSection: adminProcedure
    .input(z.object({ id: z.string() }))
    .mutation(({ ctx, input }) =>
      withTranslationWrite(ctx.db, async (tx) => {
        await tx.landingSection.delete({ where: { id: input.id } });
        return { ok: true };
      }),
    ),

  // ---- Block layout (landing page or a custom page) -------------------------

  /** A container's block layout and revision timestamp. "landing" falls back to the default page; a page to an empty list. */
  layout: translatorProcedure
    .input(z.object({ owner: ownerInput.default("landing") }))
    .query(async ({ ctx, input }) => {
      const row = await ctx.db.pageLayout.findUnique({
        where: { ownerKey: input.owner },
        select: { blocks: true, updatedAt: true },
      });
      const fallback = input.owner === "landing" ? [...DEFAULT_LAYOUT] : [];
      if (!row) {
        return { blocks: fallback, updatedAt: null as Date | null };
      }
      const parsed = layoutSchema.safeParse(row.blocks);
      return {
        blocks: parsed.success ? parsed.data : fallback,
        updatedAt: row.updatedAt,
      };
    }),

  /** Persist the whole block array for a container (one document). First save creates the row. */
  setLayout: adminProcedure
    .input(
      z.object({
        owner: ownerInput,
        blocks: layoutSchema,
        expectedUpdatedAt: expectedUpdatedAt.nullable().optional(),
      }),
    )
    .mutation(({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        await lockUsernameNamespace(tx);
        await lockEntity(tx, `home:layout:${input.owner}`);
        if (input.expectedUpdatedAt !== undefined) {
          const existing = await tx.pageLayout.findUnique({
            where: { ownerKey: input.owner },
            select: { updatedAt: true },
          });
          const liveTime = existing ? existing.updatedAt.getTime() : null;
          const expectedTime = input.expectedUpdatedAt
            ? input.expectedUpdatedAt.getTime()
            : null;
          if (liveTime !== expectedTime) {
            throw new TRPCError({
              code: "CONFLICT",
              message: "The page layout changed. Reload before saving.",
            });
          }
        }
        const blocks = input.blocks as object;
        await tx.pageLayout.upsert({
          where: { ownerKey: input.owner },
          update: { blocks, updatedByName: ctx.session.user.name },
          create: {
            ownerKey: input.owner,
            blocks,
            updatedByName: ctx.session.user.name,
          },
        });
        return { ok: true };
      }),
    ),

  // ---- Custom pages (standalone /p/<slug> pages) ----------------------------

  /** All custom pages (any visibility), in nav order, for the admin list. */
  pages: translatorProcedure.query(({ ctx }) =>
    ctx.db.customPage.findMany({
      orderBy: [{ navOrder: "asc" }, { createdAt: "asc" }],
      select: {
        id: true,
        slug: true,
        title: true,
        published: true,
        showInNav: true,
        navOrder: true,
        createdByName: true,
        updatedAt: true,
      },
    }),
  ),

  /** Create an unpublished page with an English title and a slug derived from it. */
  createPage: adminProcedure
    .input(z.object({ title: z.string().trim().min(1).max(200) }))
    .mutation(({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        // The namespace is shared by custom pages and PAGE-mode landing sections.
        await lockEntity(tx, "home:page-slugs");
        const slug = await uniquePageSlug(
          tx,
          slugify(input.title) || "page",
          {},
        );
        const max = await tx.customPage.aggregate({
          _max: { navOrder: true },
        });
        const page = await tx.customPage.create({
          data: {
            slug,
            title: { en: input.title },
            navOrder: (max._max.navOrder ?? 0) + 1,
            createdByName: ctx.session.user.name,
          },
          select: { id: true },
        });
        return page;
      }),
    ),

  /** Update a page's flags / slug / nav order. */
  updatePage: adminProcedure
    .input(
      z.object({
        id: z.string(),
        published: z.boolean().optional(),
        showInNav: z.boolean().optional(),
        navOrder: z.number().int().optional(),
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
      inTransaction(ctx.db, async (tx) => {
        await lockUsernameNamespace(tx);
        // The namespace is shared by custom pages and PAGE-mode landing sections.
        await lockEntity(tx, "home:page-slugs");
        const data: {
          published?: boolean;
          showInNav?: boolean;
          navOrder?: number;
          slug?: string;
        } = {};
        if (input.published !== undefined) data.published = input.published;
        if (input.showInNav !== undefined) data.showInNav = input.showInNav;
        if (input.navOrder !== undefined) data.navOrder = input.navOrder;
        const current = await tx.customPage.findUnique({
          where: { id: input.id },
          select: { slug: true, updatedAt: true },
        });
        if (!current) throw new TRPCError({ code: "NOT_FOUND" });
        if (
          input.expectedUpdatedAt !== undefined &&
          current.updatedAt.getTime() !== input.expectedUpdatedAt.getTime()
        ) {
          throw new TRPCError({
            code: "CONFLICT",
            message: "This custom page changed. Reload before saving.",
          });
        }
        if (input.slug)
          data.slug = await uniquePageSlug(tx, input.slug, {
            pageId: input.id,
          });
        await tx.customPage.update({ where: { id: input.id }, data });
        if (
          current.slug === ABOUT_PAGE_SLUG &&
          data.slug &&
          data.slug !== ABOUT_PAGE_SLUG
        ) {
          await tx.homeContent.deleteMany({
            where: { key: ABOUT_CUSTOM_MODE_KEY, locale: GLOBAL_LOCALE },
          });
        }
        return { ok: true };
      }),
    ),

  /** Set one locale of a page's title (blank clears it; en is the fallback). */
  setPageTitle: translatorProcedure
    .input(translationSetterInputs["home.setPageTitle"])
    .mutation(({ ctx, input: parsed }) => {
      const { intent, ...input } = parsed;
      return dispatchTranslationWrite({
        db: ctx.db,
        session: ctx.session,
        operation: "home.setPageTitle",
        intent,
        business: input,
        work: async (tx, actorSession) => {
          const draftId = await proposeTranslation(
            tx,
            actorSession,
            "home.setPageTitle",
            input,
          );
          if (draftId) return { result: { ok: true }, draftId };
          const page = await tx.customPage.findUnique({
            where: { id: input.id },
            select: { title: true },
          });
          if (!page) throw new TRPCError({ code: "NOT_FOUND" });
          const title = { ...(page.title as Record<string, string>) };
          if (input.value.trim()) title[input.locale] = input.value.trim();
          else delete title[input.locale];
          await tx.customPage.update({
            where: { id: input.id },
            data: { title },
          });
          return { result: { ok: true } };
        },
      });
    }),

  /** Persist page order (ids in the desired order) — drives nav order. */
  reorderPages: adminProcedure
    .input(
      z.object({
        ids: z.array(z.string()).min(1).max(200),
        expectedIds: z.array(z.string()).max(200).optional(),
      }),
    )
    .mutation(({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        await lockUsernameNamespace(tx);
        await lockEntity(tx, "home:page-slugs");
        if (input.expectedIds !== undefined) {
          const rows = await tx.customPage.findMany({
            orderBy: [{ navOrder: "asc" }, { createdAt: "asc" }],
            select: { id: true },
          });
          const currentIds = rows.map((row) => row.id);
          if (
            JSON.stringify(currentIds) !== JSON.stringify(input.expectedIds) ||
            input.ids.length !== currentIds.length ||
            new Set(input.ids).size !== currentIds.length ||
            currentIds.some((id) => !input.ids.includes(id))
          ) {
            throw new TRPCError({
              code: "CONFLICT",
              message: "Custom pages changed. Reload before reordering.",
            });
          }
        }
        for (let i = 0; i < input.ids.length; i++) {
          await tx.customPage.update({
            where: { id: input.ids[i]! },
            data: { navOrder: i },
          });
        }
        return { ok: true };
      }),
    ),

  // ---- Dedicated About page alternative mode --------------------------------

  /** Current About page mode (built-in dedicated page vs. custom editor alternative). */
  aboutMode: translatorProcedure.query(({ ctx }) => getAboutPageMode(ctx.db)),

  /**
   * Toggle whether /about renders the custom editor-authored page (slug "about") instead of
   * the built-in dedicated About page. Enabling creates a starter bilingual custom page if
   * none exists yet; disabling restores the built-in page while preserving the custom draft.
   */
  setAboutMode: adminProcedure
    .input(
      z.object({
        useCustom: z.boolean(),
        expectedUseCustom: z.boolean().optional(),
      }),
    )
    .mutation(({ ctx, input }) =>
      inTransaction(ctx.db, async (tx) => {
        await lockUsernameNamespace(tx);
        await lockEntity(tx, "home:page-slugs");
        if (input.expectedUseCustom !== undefined) {
          const [toggleRow, existingPage] = await Promise.all([
            tx.homeContent.findUnique({
              where: {
                key_locale: {
                  key: ABOUT_CUSTOM_MODE_KEY,
                  locale: GLOBAL_LOCALE,
                },
              },
              select: { value: true },
            }),
            tx.customPage.findUnique({
              where: { slug: ABOUT_PAGE_SLUG },
              select: { id: true },
            }),
          ]);
          const currentUseCustom = toggleRow?.value === "true" && !!existingPage;
          if (currentUseCustom !== input.expectedUseCustom) {
            throw new TRPCError({
              code: "CONFLICT",
              message: "The About page mode changed. Reload before saving.",
            });
          }
        }
        if (!input.useCustom) {
          await tx.homeContent.deleteMany({
            where: { key: ABOUT_CUSTOM_MODE_KEY, locale: GLOBAL_LOCALE },
          });
          return {
            ok: true,
            useCustom: false,
            pageId: null as string | null,
            created: false,
          };
        }

        let page = await tx.customPage.findUnique({
          where: { slug: ABOUT_PAGE_SLUG },
          select: { id: true },
        });
        let created = false;
        if (!page) {
          const conflictingSection = await tx.landingSection.findFirst({
            where: { slug: ABOUT_PAGE_SLUG },
            select: { id: true },
          });
          if (conflictingSection) {
            throw new TRPCError({
              code: "CONFLICT",
              message:
                'A landing section already uses the "about" page address. Rename that section address first.',
            });
          }
          page = await tx.customPage.create({
            data: {
              slug: ABOUT_PAGE_SLUG,
              title: buildStarterAboutTitle(),
              published: true,
              showInNav: false,
              navOrder: 0,
              createdByName: ctx.session.user.name,
            },
            select: { id: true },
          });
          await tx.pageLayout.create({
            data: {
              ownerKey: pageOwnerKey(page.id),
              blocks: buildStarterAboutBlocks(),
              updatedByName: ctx.session.user.name,
            },
          });
          created = true;
        }
        await tx.homeContent.upsert({
          where: {
            key_locale: { key: ABOUT_CUSTOM_MODE_KEY, locale: GLOBAL_LOCALE },
          },
          update: { value: "true", updatedByName: ctx.session.user.name },
          create: {
            key: ABOUT_CUSTOM_MODE_KEY,
            locale: GLOBAL_LOCALE,
            value: "true",
            updatedByName: ctx.session.user.name,
          },
        });
        return { ok: true, useCustom: true, pageId: page.id, created };
      }),
    ),

  /** Delete a page and its block layout. */
  deletePage: adminProcedure
    .input(z.object({ id: z.string() }))
    .mutation(({ ctx, input }) =>
      withTranslationWrite(ctx.db, async (tx) => {
        const page = await tx.customPage.findUnique({
          where: { id: input.id },
          select: { slug: true },
        });
        await tx.pageLayout.deleteMany({
          where: { ownerKey: pageOwnerKey(input.id) },
        });
        await tx.customPage.delete({ where: { id: input.id } });
        if (page?.slug === ABOUT_PAGE_SLUG) {
          await tx.homeContent.deleteMany({
            where: { key: ABOUT_CUSTOM_MODE_KEY, locale: GLOBAL_LOCALE },
          });
        }
        return { ok: true };
      }),
    ),
});
