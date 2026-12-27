import { TRPCError } from "@trpc/server";
import { isLocale } from "~/i18n/config";
import {
  ABOUT_CUSTOM_MODE_KEY,
  ABOUT_PAGE_SLUG,
  buildStarterAboutBlocks,
  buildStarterAboutTitle,
} from "~/lib/about-content";
import { lockUsernameNamespace } from "~/server/auth/username-namespace";
import { DEFAULT_LAYOUT, layoutSchema, type Block } from "~/server/home/blocks";
import { GLOBAL_LOCALE } from "~/server/home/content";
import { pageOwnerKey } from "~/server/home/pages";
import {
  isReservedPageSlug,
  reservedPageSlugMessage,
  slugify,
  uniquePageSlug,
} from "~/server/home/slugs";
import { inTransaction, lockEntity, type DomainDb } from "~/server/transactions";
import { withTranslationWrite } from "~/server/translation-destination";
import {
  HOME_ADMIN_ROLES,
  extractReferencedImageIds,
  lockActiveHomeAdmin,
} from "./manage-images";

/** Collects every locale key stored inside localized block fields (mirroring `stripLocaleFromBlock`). */
function collectBlockLocales(blocks: readonly Block[], out: Set<string>): void {
  for (const block of blocks) {
    if (block.type === "RICH_TEXT") {
      for (const locale of Object.keys(block.text)) out.add(locale);
    } else if (block.type === "IMAGE") {
      if (block.caption) {
        for (const locale of Object.keys(block.caption)) out.add(locale);
      }
    } else if (block.type === "BUTTONS") {
      for (const button of block.buttons) {
        for (const locale of Object.keys(button.label)) out.add(locale);
      }
    } else if (block.type === "COLUMNS") {
      for (const column of block.columns) {
        collectBlockLocales(column, out);
      }
    }
  }
}

// ---- Expandable landing sections (accordion panels) -------------------------

/** All sections (any visibility) in display order, with their translations, for the admin list. */
export function listLandingSections(db: DomainDb) {
  return db.landingSection.findMany({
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
}

/** Create a hidden section with its required English translation, appended to the end. */
export function createLandingSection(
  db: DomainDb,
  actor: { id: string; name?: string | null },
  input: { title: string; body: string },
) {
  return withTranslationWrite(
    db,
    async (tx, liveActor) => {
      await lockEntity(tx, "home:sections");
      const actorName = liveActor?.name ?? liveActor?.username ?? actor.name;
      const max = await tx.landingSection.aggregate({
        _max: { sortOrder: true },
      });
      const section = await tx.landingSection.create({
        data: {
          sortOrder: (max._max.sortOrder ?? 0) + 1,
          createdByName: actorName,
          translations: {
            create: { locale: "en", title: input.title, body: input.body },
          },
        },
        select: { id: true },
      });
      return section;
    },
    { id: actor.id, allowedRoles: HOME_ADMIN_ROLES },
  );
}

/** Toggle visibility / expanded-by-default / inline-vs-page mode (+ its detail-page slug). */
export function updateLandingSection(
  db: DomainDb,
  actorUserId: string,
  input: {
    id: string;
    published?: boolean;
    openByDefault?: boolean;
    mode?: "INLINE" | "PAGE";
    slug?: string;
    expectedUpdatedAt?: Date;
  },
) {
  return inTransaction(db, async (tx) => {
    await lockUsernameNamespace(tx);
    await lockActiveHomeAdmin(tx, actorUserId);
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
    if (input.slug) {
      if (isReservedPageSlug(input.slug)) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: reservedPageSlugMessage(input.slug),
        });
      }
      desiredSlug = input.slug;
    } else if (goingToPage && !current.slug) {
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
  });
}

/** Persist a new display order (ids in the desired order). */
export function reorderLandingSections(
  db: DomainDb,
  actorUserId: string,
  input: { ids: string[]; expectedIds?: string[] },
) {
  return inTransaction(db, async (tx) => {
    await lockUsernameNamespace(tx);
    await lockActiveHomeAdmin(tx, actorUserId);
    await lockEntity(tx, "home:sections");
    const uniqueIds = [...new Set(input.ids)];
    if (input.expectedIds !== undefined) {
      const rows = await tx.landingSection.findMany({
        orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
        select: { id: true },
      });
      const currentIds = rows.map((row) => row.id);
      if (
        JSON.stringify(currentIds) !== JSON.stringify(input.expectedIds) ||
        input.ids.length !== currentIds.length ||
        uniqueIds.length !== currentIds.length ||
        currentIds.some((id) => !input.ids.includes(id))
      ) {
        throw new TRPCError({
          code: "CONFLICT",
          message: "Landing sections changed. Reload before reordering.",
        });
      }
    } else {
      const existing = await tx.landingSection.findMany({
        where: { id: { in: uniqueIds } },
        select: { id: true },
      });
      if (Array.isArray(existing) && existing.length !== uniqueIds.length) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "One or more landing sections were not found.",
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
  });
}

export function removeLandingSectionTranslation(
  db: DomainDb,
  actorUserId: string,
  input: { sectionId: string; locale: string },
) {
  return withTranslationWrite(
    db,
    async (tx) => {
      if (input.locale === "en") {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: "The English version is the fallback and can't be removed.",
        });
      }
      await tx.landingSectionTranslation.deleteMany({
        where: { sectionId: input.sectionId, locale: input.locale },
      });
      return { ok: true };
    },
    { id: actorUserId, allowedRoles: HOME_ADMIN_ROLES },
  );
}

export function deleteLandingSection(
  db: DomainDb,
  actorUserId: string,
  id: string,
) {
  return withTranslationWrite(
    db,
    async (tx) => {
      await lockEntity(tx, "home:sections");
      const existing = await tx.landingSection.findUnique({
        where: { id },
        select: { id: true },
      });
      if (!existing) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Landing section not found.",
        });
      }
      await tx.landingSection.delete({ where: { id } });
      return { ok: true };
    },
    { id: actorUserId, allowedRoles: HOME_ADMIN_ROLES },
  );
}

// ---- Block layout (landing page or a custom page) ---------------------------

/** A container's block layout and revision timestamp. "landing" falls back to the default page; a page to an empty list. */
export async function getPageLayout(db: DomainDb, owner: string) {
  const row = await db.pageLayout.findUnique({
    where: { ownerKey: owner },
    select: { blocks: true, updatedAt: true },
  });
  const fallback = owner === "landing" ? [...DEFAULT_LAYOUT] : [];
  if (!row) {
    return { blocks: fallback, updatedAt: null as Date | null };
  }
  const parsed = layoutSchema.safeParse(row.blocks);
  return {
    blocks: parsed.success ? parsed.data : fallback,
    updatedAt: row.updatedAt,
  };
}

/** Persist the whole block array for a container (one document). First save creates the row. */
export function setPageLayout(
  db: DomainDb,
  actor: { id: string; name?: string | null },
  input: {
    owner: string;
    blocks: Block[];
    expectedUpdatedAt?: Date | null;
  },
) {
  return withTranslationWrite(
    db,
    async (tx, liveActor) => {
      // Canonical lock order: username-namespace -> translation:destinations
      // -> User FOR SHARE -> home:images -> home:layout:<owner>.
      // Serializes against home.deleteImage, i18n.deleteLanguage, and home.deletePage.
      await lockEntity(tx, "home:images");
      await lockEntity(tx, `home:layout:${input.owner}`);

      if (input.owner.startsWith("page:")) {
        const pageId = input.owner.slice("page:".length);
        const page = await tx.customPage.findUnique({
          where: { id: pageId },
          select: { id: true },
        });
        if (!page) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: "Custom page not found.",
          });
        }
      }

      const locales = new Set<string>();
      collectBlockLocales(input.blocks, locales);
      const customLocales = [...locales].filter((locale) => !isLocale(locale));
      if (customLocales.length > 0) {
        const existingLanguages = await tx.language.findMany({
          where: { code: { in: customLocales } },
          select: { code: true },
        });
        if (existingLanguages.length !== customLocales.length) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message:
              "This language is no longer available. Reload and choose an existing language.",
          });
        }
      }

      const referencedImageIds = extractReferencedImageIds(input.blocks);
      if (referencedImageIds.length > 0) {
        const existingImages = await tx.homeImage.findMany({
          where: { id: { in: referencedImageIds } },
          select: { id: true },
        });
        if (existingImages.length !== referencedImageIds.length) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message:
              "One or more referenced images no longer exist. Reload and choose an existing image.",
          });
        }
      }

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

      const actorName = liveActor?.name ?? liveActor?.username ?? actor.name;
      const blocks = input.blocks as object;
      await tx.pageLayout.upsert({
        where: { ownerKey: input.owner },
        update: { blocks, updatedByName: actorName },
        create: {
          ownerKey: input.owner,
          blocks,
          updatedByName: actorName,
        },
      });
      return { ok: true };
    },
    { id: actor.id, allowedRoles: HOME_ADMIN_ROLES },
  );
}

// ---- Custom pages (standalone /p/<slug> pages) ------------------------------

/** All custom pages (any visibility), in nav order, for the admin list. */
export function listCustomPages(db: DomainDb) {
  return db.customPage.findMany({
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
  });
}

/** Create an unpublished page with an English title and a slug derived from it. */
export function createCustomPage(
  db: DomainDb,
  actor: { id: string; name?: string | null },
  input: { title: string },
) {
  return inTransaction(db, async (tx) => {
    await lockUsernameNamespace(tx);
    const liveActor = await lockActiveHomeAdmin(tx, actor.id);
    // The namespace is shared by custom pages and PAGE-mode landing sections.
    await lockEntity(tx, "home:page-slugs");
    const slug = await uniquePageSlug(tx, slugify(input.title) || "page", {});
    const max = await tx.customPage.aggregate({
      _max: { navOrder: true },
    });
    const actorName = liveActor.name ?? liveActor.username ?? actor.name;
    const page = await tx.customPage.create({
      data: {
        slug,
        title: { en: input.title },
        navOrder: (max._max.navOrder ?? 0) + 1,
        createdByName: actorName,
      },
      select: { id: true },
    });
    return page;
  });
}

/** Update a page's flags / slug / nav order. */
export function updateCustomPage(
  db: DomainDb,
  actorUserId: string,
  input: {
    id: string;
    published?: boolean;
    showInNav?: boolean;
    navOrder?: number;
    slug?: string;
    expectedUpdatedAt?: Date;
  },
) {
  return inTransaction(db, async (tx) => {
    await lockUsernameNamespace(tx);
    await lockActiveHomeAdmin(tx, actorUserId);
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
    if (input.slug) {
      const allowAboutSlug = current.slug === ABOUT_PAGE_SLUG;
      if (isReservedPageSlug(input.slug, { allowAboutSlug })) {
        throw new TRPCError({
          code: "BAD_REQUEST",
          message: reservedPageSlugMessage(input.slug),
        });
      }
      data.slug = await uniquePageSlug(tx, input.slug, {
        pageId: input.id,
        allowAboutSlug,
      });
    }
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
  });
}

/** Persist page order (ids in the desired order) — drives nav order. */
export function reorderCustomPages(
  db: DomainDb,
  actorUserId: string,
  input: { ids: string[]; expectedIds?: string[] },
) {
  return inTransaction(db, async (tx) => {
    await lockUsernameNamespace(tx);
    await lockActiveHomeAdmin(tx, actorUserId);
    await lockEntity(tx, "home:page-slugs");
    const uniqueIds = [...new Set(input.ids)];
    if (input.expectedIds !== undefined) {
      const rows = await tx.customPage.findMany({
        orderBy: [{ navOrder: "asc" }, { createdAt: "asc" }],
        select: { id: true },
      });
      const currentIds = rows.map((row) => row.id);
      if (
        JSON.stringify(currentIds) !== JSON.stringify(input.expectedIds) ||
        input.ids.length !== currentIds.length ||
        uniqueIds.length !== currentIds.length ||
        currentIds.some((id) => !input.ids.includes(id))
      ) {
        throw new TRPCError({
          code: "CONFLICT",
          message: "Custom pages changed. Reload before reordering.",
        });
      }
    } else {
      const existing = await tx.customPage.findMany({
        where: { id: { in: uniqueIds } },
        select: { id: true },
      });
      if (Array.isArray(existing) && existing.length !== uniqueIds.length) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "One or more custom pages were not found.",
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
  });
}

/**
 * Toggle whether /about renders the custom editor-authored page (slug "about") instead of
 * the built-in dedicated About page. Enabling creates a starter bilingual custom page if
 * none exists yet; disabling restores the built-in page while preserving the custom draft.
 */
export function setAboutPageMode(
  db: DomainDb,
  actor: { id: string; name?: string | null },
  input: { useCustom: boolean; expectedUseCustom?: boolean },
) {
  return inTransaction(db, async (tx) => {
    await lockUsernameNamespace(tx);
    const liveActor = await lockActiveHomeAdmin(tx, actor.id);
    await lockEntity(tx, "home:page-slugs");
    const actorName = liveActor.name ?? liveActor.username ?? actor.name;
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
          createdByName: actorName,
        },
        select: { id: true },
      });
      await tx.pageLayout.create({
        data: {
          ownerKey: pageOwnerKey(page.id),
          blocks: buildStarterAboutBlocks(),
          updatedByName: actorName,
        },
      });
      created = true;
    }
    await tx.homeContent.upsert({
      where: {
        key_locale: { key: ABOUT_CUSTOM_MODE_KEY, locale: GLOBAL_LOCALE },
      },
      update: { value: "true", updatedByName: actorName },
      create: {
        key: ABOUT_CUSTOM_MODE_KEY,
        locale: GLOBAL_LOCALE,
        value: "true",
        updatedByName: actorName,
      },
    });
    return { ok: true, useCustom: true, pageId: page.id, created };
  });
}

/** Delete a page and its block layout. */
export function deleteCustomPage(
  db: DomainDb,
  actorUserId: string,
  id: string,
) {
  return withTranslationWrite(
    db,
    async (tx) => {
      // Canonical lock order: username-namespace -> translation:destinations
      // -> User FOR SHARE -> home:page-slugs -> home:layout:page:<id>.
      await lockEntity(tx, "home:page-slugs");
      await lockEntity(tx, `home:layout:${pageOwnerKey(id)}`);
      const page = await tx.customPage.findUnique({
        where: { id },
        select: { slug: true },
      });
      if (!page) {
        throw new TRPCError({
          code: "NOT_FOUND",
          message: "Custom page not found.",
        });
      }
      await tx.pageLayout.deleteMany({
        where: { ownerKey: pageOwnerKey(id) },
      });
      await tx.customPage.delete({ where: { id } });
      if (page.slug === ABOUT_PAGE_SLUG) {
        await tx.homeContent.deleteMany({
          where: { key: ABOUT_CUSTOM_MODE_KEY, locale: GLOBAL_LOCALE },
        });
      }
      return { ok: true };
    },
    { id: actorUserId, allowedRoles: HOME_ADMIN_ROLES },
  );
}
