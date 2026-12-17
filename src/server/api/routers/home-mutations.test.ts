import type { Session } from "next-auth";
import superjson from "superjson";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Prisma } from "../../../../generated/prisma";

vi.mock("~/server/auth", () => ({ auth: async () => null }));

import { ABOUT_CUSTOM_MODE_KEY, ABOUT_PAGE_SLUG } from "~/lib/about-content";
import { createCaller } from "~/server/api/root";
import { db } from "~/server/db";
import {
  afterCommitScope,
  databaseScope,
  flushCommittedEffects,
} from "~/server/db-scope";
import { GLOBAL_LOCALE } from "~/server/home/content";
import {
  homeImageCacheStatsForTest,
  readHomeImageWithCache,
  setHomeImageCacheEnabledForTest,
} from "~/server/home/image-cache";
import { pageOwnerKey } from "~/server/home/pages";
import { resetTestDatabase } from "~/test/db-reset";

function makeSession(
  id: string,
  role: Session["role"],
  name: string,
  email: string,
): Session {
  return {
    user: { id, name, email },
    role,
    tutorId: null,
    sessionVersion: 0,
    historyAccessRevision: 0,
    expires: "2099-01-01T00:00:00.000Z",
  };
}

const translatorAdminSession = makeSession(
  "home-admin-translator",
  "ADMIN",
  "Home Admin Translator",
  "home-admin-translator@example.test",
);
const plainAdminSession = makeSession(
  "home-admin-plain",
  "ADMIN",
  "Home Admin Plain",
  "home-admin-plain@example.test",
);
const coordinatorSession = makeSession(
  "home-coordinator",
  "COORDINATOR",
  "Home Coordinator",
  "home-coordinator@example.test",
);
const tutorSession = makeSession(
  "home-tutor",
  "TUTOR",
  "Home Tutor",
  "home-tutor@example.test",
);

const callerFor = (session: Session) =>
  createCaller({ db, session, headers: new Headers() });

beforeEach(async () => {
  await resetTestDatabase(db);
  await db.user.createMany({
    data: [
      {
        id: translatorAdminSession.user.id,
        name: translatorAdminSession.user.name,
        email: translatorAdminSession.user.email!,
        role: "ADMIN",
        canTranslate: true,
        emailVerifiedAt: new Date(),
      },
      {
        id: plainAdminSession.user.id,
        name: plainAdminSession.user.name,
        email: plainAdminSession.user.email!,
        role: "ADMIN",
        canTranslate: false,
        emailVerifiedAt: new Date(),
      },
      {
        id: coordinatorSession.user.id,
        name: coordinatorSession.user.name,
        email: coordinatorSession.user.email!,
        role: "COORDINATOR",
        canTranslate: true,
        emailVerifiedAt: new Date(),
      },
      {
        id: tutorSession.user.id,
        name: tutorSession.user.name,
        email: tutorSession.user.email!,
        role: "TUTOR",
        canTranslate: false,
        emailVerifiedAt: new Date(),
      },
    ],
  });
});

afterAll(async () => {
  await db.$disconnect();
});

describe("home.setAboutMode and home.deletePage", () => {
  it("enables custom about mode by creating a starter page + layout, reuses it, disables cleanly, and clears flag when deleted", async () => {
    const admin = callerFor(translatorAdminSession);

    const enabled = await admin.home.setAboutMode({ useCustom: true });
    expect(enabled.ok).toBe(true);
    expect(enabled.useCustom).toBe(true);
    expect(enabled.created).toBe(true);
    expect(enabled.pageId).toBeTruthy();
    const pageId = enabled.pageId!;

    const page = await db.customPage.findUniqueOrThrow({
      where: { id: pageId },
    });
    expect(page.slug).toBe(ABOUT_PAGE_SLUG);
    expect(page.published).toBe(true);
    expect(page.showInNav).toBe(false);

    const layout = await db.pageLayout.findUnique({
      where: { ownerKey: pageOwnerKey(pageId) },
    });
    expect(layout).not.toBeNull();

    // Enabling a second time reuses the existing custom about page.
    const reenabled = await admin.home.setAboutMode({ useCustom: true });
    expect(reenabled).toEqual({
      ok: true,
      useCustom: true,
      pageId,
      created: false,
    });

    // Disabling removes the HomeContent flag while keeping the custom page draft intact.
    const disabled = await admin.home.setAboutMode({ useCustom: false });
    expect(disabled).toEqual({
      ok: true,
      useCustom: false,
      pageId: null,
      created: false,
    });
    expect(
      await db.homeContent.findUnique({
        where: {
          key_locale: { key: ABOUT_CUSTOM_MODE_KEY, locale: GLOBAL_LOCALE },
        },
      }),
    ).toBeNull();
    expect(
      await db.customPage.findUnique({ where: { id: pageId } }),
    ).not.toBeNull();

    // Re-enabling then deleting the "about" page deletes its layout AND clears the custom-mode flag.
    await admin.home.setAboutMode({ useCustom: true });
    await expect(admin.home.deletePage({ id: pageId })).resolves.toEqual({
      ok: true,
    });
    expect(await db.customPage.findUnique({ where: { id: pageId } })).toBeNull();
    expect(
      await db.pageLayout.findUnique({
        where: { ownerKey: pageOwnerKey(pageId) },
      }),
    ).toBeNull();
    expect(
      await db.homeContent.findUnique({
        where: {
          key_locale: { key: ABOUT_CUSTOM_MODE_KEY, locale: GLOBAL_LOCALE },
        },
      }),
    ).toBeNull();
  });

  it("refuses custom about mode with CONFLICT when a legacy landing section already occupies the about slug", async () => {
    const admin = callerFor(translatorAdminSession);
    const section = await admin.home.createSection({
      title: "About Us",
      body: "Existing section",
    });
    // Explicit edits to the reserved "about" slug are now rejected upfront with BAD_REQUEST.
    await expect(
      admin.home.updateSection({
        id: section.id,
        mode: "PAGE",
        slug: ABOUT_PAGE_SLUG,
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    // Pre-existing legacy rows occupying "about" still surface a clean CONFLICT in setAboutMode.
    await db.landingSection.update({
      where: { id: section.id },
      data: { mode: "PAGE", slug: ABOUT_PAGE_SLUG },
    });

    await expect(
      admin.home.setAboutMode({ useCustom: true }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
  });
});

describe("home.updateNews and home.removeNewsTranslation", () => {
  it("stamps publishedAt on first publish, supports explicit dates/null/pin/archive, and validates input", async () => {
    const admin = callerFor(translatorAdminSession);
    const post = await admin.home.createNews({
      title: "Spring Opening",
      body: "Welcome back",
    });

    await expect(
      admin.home.updateNews({ id: "missing-post", status: "PUBLISHED" }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });

    await expect(
      admin.home.updateNews({ id: post.id, publishedAt: "not-a-date" }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    await expect(
      admin.home.updateNews({
        id: post.id,
        status: "PUBLISHED",
        pinned: true,
      }),
    ).resolves.toEqual({ ok: true });
    const published = await db.newsPost.findUniqueOrThrow({
      where: { id: post.id },
    });
    expect(published.status).toBe("PUBLISHED");
    expect(published.pinned).toBe(true);
    expect(published.publishedAt).toBeInstanceOf(Date);

    // Explicit date-only string sets a Date; null clears publishedAt.
    await admin.home.updateNews({
      id: post.id,
      publishedAt: "2026-04-15",
    });
    const dated = await db.newsPost.findUniqueOrThrow({
      where: { id: post.id },
    });
    expect(dated.publishedAt).toBeInstanceOf(Date);

    await admin.home.updateNews({
      id: post.id,
      status: "ARCHIVED",
      pinned: false,
      publishedAt: null,
    });
    const archived = await db.newsPost.findUniqueOrThrow({
      where: { id: post.id },
    });
    expect(archived.status).toBe("ARCHIVED");
    expect(archived.pinned).toBe(false);
    expect(archived.publishedAt).toBeNull();
  });

  it("removes secondary news translations while protecting the English fallback", async () => {
    const admin = callerFor(translatorAdminSession);
    const post = await admin.home.createNews({
      title: "English Title",
      body: "English body",
    });
    await db.newsTranslation.create({
      data: {
        postId: post.id,
        locale: "zh",
        title: "中文标题",
        body: "中文正文",
      },
    });

    await expect(
      admin.home.removeNewsTranslation({ postId: post.id, locale: "en" }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    await expect(
      admin.home.removeNewsTranslation({ postId: post.id, locale: "zh" }),
    ).resolves.toEqual({ ok: true });

    const remaining = await db.newsTranslation.findMany({
      where: { postId: post.id },
    });
    expect(remaining.map((row) => row.locale)).toEqual(["en"]);
  });
});

describe("home sections, translations, layouts, and page ordering", () => {
  it("gates home.sections behind translatorProcedure, reorders sections, removes non-en translations, and deletes sections", async () => {
    const admin = callerFor(translatorAdminSession);
    const first = await admin.home.createSection({
      title: "First Section",
      body: "Body 1",
    });
    const second = await admin.home.createSection({
      title: "Second Section",
      body: "Body 2",
    });
    await db.landingSectionTranslation.create({
      data: {
        sectionId: first.id,
        locale: "zh",
        title: "第一节",
        body: "内容一",
      },
    });

    // An admin without canTranslate cannot call translatorProcedure queries.
    await expect(
      callerFor(plainAdminSession).home.sections(),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    const beforeOrder = await admin.home.sections();
    expect(beforeOrder.map((s) => s.id)).toEqual([first.id, second.id]);
    expect(beforeOrder[0]?.translations.map((t) => t.locale).sort()).toEqual([
      "en",
      "zh",
    ]);

    await expect(
      admin.home.reorderSections({ ids: [second.id, first.id] }),
    ).resolves.toEqual({ ok: true });
    const afterOrder = await admin.home.sections();
    expect(afterOrder.map((s) => s.id)).toEqual([second.id, first.id]);
    expect(afterOrder.map((s) => s.sortOrder)).toEqual([0, 1]);

    await expect(
      admin.home.removeSectionTranslation({ sectionId: first.id, locale: "en" }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(
      admin.home.removeSectionTranslation({ sectionId: first.id, locale: "zh" }),
    ).resolves.toEqual({ ok: true });
    expect(
      await db.landingSectionTranslation.count({
        where: { sectionId: first.id, locale: "zh" },
      }),
    ).toBe(0);

    await expect(admin.home.deleteSection({ id: first.id })).resolves.toEqual({
      ok: true,
    });
    expect(
      await db.landingSection.findUnique({ where: { id: first.id } }),
    ).toBeNull();
  });

  it("persists block layouts via setLayout, reorders custom pages via reorderPages, and enforces role boundaries", async () => {
    const admin = callerFor(translatorAdminSession);
    const pageA = await admin.home.createPage({ title: "Guide Alpha" });
    const pageB = await admin.home.createPage({ title: "Guide Beta" });

    // Reorder pages and verify persisted navOrder.
    await expect(
      admin.home.reorderPages({ ids: [pageB.id, pageA.id] }),
    ).resolves.toEqual({ ok: true });
    const pages = await admin.home.pages();
    expect(pages.map((p) => [p.id, p.navOrder])).toEqual([
      [pageB.id, 0],
      [pageA.id, 1],
    ]);

    // Save layout for both "landing" and a custom page owner key.
    await expect(
      admin.home.setLayout({
        owner: "landing",
        blocks: [
          { id: "hero-1", type: "HERO" },
          {
            id: "text-1",
            type: "RICH_TEXT",
            align: "center",
            text: { en: "Hello world" },
          },
        ],
      }),
    ).resolves.toEqual({ ok: true });

    const emptyPageLayout = await admin.home.layout({
      owner: pageOwnerKey(pageA.id),
    });
    expect(emptyPageLayout).toEqual({ blocks: [], updatedAt: null });

    await expect(
      admin.home.setLayout({
        owner: pageOwnerKey(pageA.id),
        blocks: [
          {
            id: "btn-1",
            type: "BUTTONS",
            buttons: [
              {
                label: { en: "Sign up" },
                href: "/signup",
                style: "primary",
              },
            ],
          },
        ],
        expectedUpdatedAt: null,
      }),
    ).resolves.toEqual({ ok: true });

    const savedPageLayout = await admin.home.layout({
      owner: pageOwnerKey(pageA.id),
    });
    expect(savedPageLayout.blocks).toHaveLength(1);
    expect(savedPageLayout.blocks[0]?.type).toBe("BUTTONS");
    expect(savedPageLayout.updatedAt).toBeInstanceOf(Date);

    // Stale expectedUpdatedAt is rejected with CONFLICT.
    await expect(
      admin.home.setLayout({
        owner: pageOwnerKey(pageA.id),
        blocks: [],
        expectedUpdatedAt: null,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    // Unsafe javascript: button hrefs are rejected by layoutSchema.
    await expect(
      admin.home.setLayout({
        owner: "landing",
        blocks: [
          {
            id: "bad-btn",
            type: "BUTTONS",
            buttons: [
              {
                label: { en: "Bad" },
                href: "javascript:alert(1)",
                style: "primary",
              },
            ],
          },
        ],
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    // Non-admins cannot mutate layouts or delete pages; coordinators queue proposals.
    await expect(
      callerFor(tutorSession).home.setAboutMode({ useCustom: true }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      callerFor(coordinatorSession).home.deletePage({ id: pageB.id }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
  });
});

describe("home.deleteImage (#1263)", () => {
  const sampleBytes = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10]);

  afterEach(() => {
    setHomeImageCacheEnabledForTest(false);
  });

  async function seedImage(id: string) {
    return db.homeImage.create({
      data: {
        id,
        mimeType: "image/png",
        data: sampleBytes,
        byteSize: sampleBytes.byteLength,
        alt: "Sample image",
        createdByName: translatorAdminSession.user.name,
      },
    });
  }

  it("throws NOT_FOUND instead of raw P2025 for missing or already-deleted images", async () => {
    const admin = callerFor(translatorAdminSession);
    await expect(
      admin.home.deleteImage({ id: "missing-image-id" }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });

    await seedImage("img-delete-twice");
    await expect(
      admin.home.deleteImage({ id: "img-delete-twice" }),
    ).resolves.toEqual({ ok: true });
    await expect(
      admin.home.deleteImage({ id: "img-delete-twice" }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  it("blocks deletion on live references without false-matching prefix IDs", async () => {
    const admin = callerFor(translatorAdminSession);
    await seedImage("img-1");
    await seedImage("img-10");

    await db.newsPost.create({
      data: {
        status: "DRAFT",
        translations: {
          create: {
            locale: "en",
            title: "Draft post",
            body: "Uses ![pic](/api/images/img-10?v=2)",
          },
        },
      },
    });

    // img-10 is referenced by the draft news post -> CONFLICT.
    await expect(
      admin.home.deleteImage({ id: "img-10" }),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    // img-1 is only a prefix of img-10 -> NOT referenced, deletion succeeds.
    await expect(
      admin.home.deleteImage({ id: "img-1" }),
    ).resolves.toEqual({ ok: true });
    expect(
      await db.homeImage.findUnique({ where: { id: "img-1" } }),
    ).toBeNull();
    expect(
      await db.homeImage.findUnique({ where: { id: "img-10" } }),
    ).not.toBeNull();
  });

  it("blocks deletion while a PENDING TranslationDraft references the image and allows after rejection", async () => {
    const admin = callerFor(translatorAdminSession);
    await seedImage("img-draft-hero");
    await seedImage("img-draft-news");

    const heroDraft = await db.translationDraft.create({
      data: {
        authorId: coordinatorSession.user.id,
        operation: "home.setContent",
        state: "PENDING",
        payload: {
          key: "heroImageId",
          locale: "en",
          value: "img-draft-hero",
        },
      },
    });
    const newsDraft = await db.translationDraft.create({
      data: {
        authorId: coordinatorSession.user.id,
        operation: "home.setNewsTranslation",
        state: "PENDING",
        payload: {
          postId: "post-1",
          locale: "en",
          title: "News",
          body: "See ![banner](/api/images/img-draft-news)",
        },
      },
    });

    await expect(
      admin.home.deleteImage({ id: "img-draft-hero" }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(
      admin.home.deleteImage({ id: "img-draft-news" }),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    // Once rejected, the drafts no longer block deletion.
    await db.translationDraft.updateMany({
      where: { id: { in: [heroDraft.id, newsDraft.id] } },
      data: { state: "REJECTED" },
    });
    await expect(
      admin.home.deleteImage({ id: "img-draft-hero" }),
    ).resolves.toEqual({ ok: true });
    await expect(
      admin.home.deleteImage({ id: "img-draft-news" }),
    ).resolves.toEqual({ ok: true });
  });

  it("blocks deletion while a PENDING ApprovalRequest references the image and respects role/self-exclusion rules", async () => {
    const admin = callerFor(translatorAdminSession);
    const coordinator = callerFor(coordinatorSession);
    await seedImage("img-proposal-layout");
    await seedImage("img-proposal-policy");
    await seedImage("img-proposal-self");

    const layoutProposal = await db.approvalRequest.create({
      data: {
        requesterId: coordinatorSession.user.id,
        requesterName: coordinatorSession.user.name!,
        operation: "home.setLayout",
        state: "PENDING",
        fingerprint: "fp-layout",
        targets: {},
        payload: superjson.serialize({
          owner: "landing",
          blocks: [
            { id: "blk-1", type: "IMAGE", imageId: "img-proposal-layout" },
          ],
        }) as unknown as Prisma.InputJsonValue,
      },
    });
    const policyProposal = await db.approvalRequest.create({
      data: {
        requesterId: coordinatorSession.user.id,
        requesterName: coordinatorSession.user.name!,
        operation: "admin.upsertPolicy",
        state: "PENDING",
        fingerprint: "fp-policy",
        targets: {},
        payload: superjson.serialize({
          slug: "tutor-policy",
          locale: "en",
          title: "Tutor Policy",
          body: "Handbook ![diagram](/api/images/img-proposal-policy)",
        }) as unknown as Prisma.InputJsonValue,
      },
    });

    await expect(
      admin.home.deleteImage({ id: "img-proposal-layout" }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(
      admin.home.deleteImage({ id: "img-proposal-policy" }),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    // Once rejected, deletion succeeds.
    await db.approvalRequest.updateMany({
      where: { id: { in: [layoutProposal.id, policyProposal.id] } },
      data: { state: "REJECTED" },
    });
    await expect(
      admin.home.deleteImage({ id: "img-proposal-layout" }),
    ).resolves.toEqual({ ok: true });
    await expect(
      admin.home.deleteImage({ id: "img-proposal-policy" }),
    ).resolves.toEqual({ ok: true });

    // Coordinators cannot directly queue or execute home.deleteImage (not in APPROVAL_OPERATIONS).
    await expect(
      coordinator.home.deleteImage({ id: "img-proposal-self" }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });

    // A real Coordinator-queued home.setImageAlt proposal blocks deletion until rejected.
    await expect(
      coordinator.home.setImageAlt({
        id: "img-proposal-self",
        alt: "Proposed alt text",
      }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    const altReq = await db.approvalRequest.findFirstOrThrow({
      where: { operation: "home.setImageAlt", state: "PENDING" },
      orderBy: { createdAt: "desc" },
    });
    await expect(
      admin.home.deleteImage({ id: "img-proposal-self" }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(
      admin.approval.decide({
        id: altReq.id,
        approve: false,
        note: "No longer needed",
      }),
    ).resolves.toMatchObject({ state: "REJECTED" });

    // Even if a PENDING home.deleteImage ApprovalRequest row exists, deleteImage never self-blocks.
    await db.approvalRequest.create({
      data: {
        requesterId: coordinatorSession.user.id,
        requesterName: coordinatorSession.user.name!,
        operation: "home.deleteImage",
        state: "PENDING",
        fingerprint: "fp-self-delete",
        targets: {},
        payload: superjson.serialize({
          id: "img-proposal-self",
        }) as unknown as Prisma.InputJsonValue,
      },
    });
    await expect(
      admin.home.deleteImage({ id: "img-proposal-self" }),
    ).resolves.toEqual({ ok: true });
    expect(
      await db.homeImage.findUnique({ where: { id: "img-proposal-self" } }),
    ).toBeNull();
  });

  it("invalidates HomeImageCache strictly post-commit and preserves cache on CONFLICT, NOT_FOUND, or tx rollback", async () => {
    const admin = callerFor(translatorAdminSession);
    setHomeImageCacheEnabledForTest(true);

    await seedImage("img-cache-1");
    const loader = vi.fn(async () => ({
      data: sampleBytes,
      mimeType: "image/png",
    }));
    await readHomeImageWithCache("img-cache-1", loader);
    expect(homeImageCacheStatsForTest().entries).toBe(1);

    // Reference it so deleteImage throws CONFLICT -> cache must stay warm.
    await db.homeContent.create({
      data: { key: "heroImageId", locale: GLOBAL_LOCALE, value: "img-cache-1" },
    });
    await expect(
      admin.home.deleteImage({ id: "img-cache-1" }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(homeImageCacheStatsForTest().entries).toBe(1);

    // Deleting a missing ID must not invalidate cached entries either.
    await expect(
      admin.home.deleteImage({ id: "img-missing" }),
    ).rejects.toMatchObject({ code: "NOT_FOUND" });
    expect(homeImageCacheStatsForTest().entries).toBe(1);

    // Clear reference, then simulate an enclosing transaction that rolls back after deleteImage.
    await db.homeContent.deleteMany({ where: { key: "heroImageId" } });
    const rollbackQueue = {
      effects: [] as Array<() => Promise<void>>,
      committed: false,
      onFailure: async () => undefined,
    };
    await expect(
      afterCommitScope.run(rollbackQueue, () =>
        db.$transaction((tx) =>
          databaseScope.run(tx, async () => {
            await admin.home.deleteImage({ id: "img-cache-1" });
            // Pre-commit: effect is deferred, cache is still warm.
            expect(homeImageCacheStatsForTest().entries).toBe(1);
            throw new Error("Simulated enclosing rollback");
          }),
        ),
      ),
    ).rejects.toThrow("Simulated enclosing rollback");
    expect(homeImageCacheStatsForTest().entries).toBe(1);
    expect(
      await db.homeImage.findUnique({ where: { id: "img-cache-1" } }),
    ).not.toBeNull();

    // Real committed deletion inside afterCommitScope keeps cache warm until flush, then evicts.
    const commitQueue = {
      effects: [] as Array<() => Promise<void>>,
      committed: false,
      onFailure: async () => undefined,
    };
    await afterCommitScope.run(commitQueue, async () => {
      await db.$transaction((tx) =>
        databaseScope.run(tx, async () => {
          await admin.home.deleteImage({ id: "img-cache-1" });
          expect(homeImageCacheStatsForTest().entries).toBe(1);
        }),
      );
      await flushCommittedEffects();
    });
    expect(homeImageCacheStatsForTest().entries).toBe(0);
    expect(
      await db.homeImage.findUnique({ where: { id: "img-cache-1" } }),
    ).toBeNull();

    // Direct top-level committed deletion (no manual afterCommitScope) also evicts cache post-commit.
    await seedImage("img-cache-direct");
    await readHomeImageWithCache("img-cache-direct", loader);
    expect(homeImageCacheStatsForTest().entries).toBe(1);
    await expect(
      admin.home.deleteImage({ id: "img-cache-direct" }),
    ).resolves.toEqual({ ok: true });
    expect(homeImageCacheStatsForTest().entries).toBe(0);
    expect(
      await db.homeImage.findUnique({ where: { id: "img-cache-direct" } }),
    ).toBeNull();
  });
});

describe("home.* translation setters enforce requireTranslationLocale (#1261)", () => {
  it("rejects unknown or deleted custom locales on keyless calls for all four home setters", async () => {
    const admin = callerFor(translatorAdminSession);
    const post = await admin.home.createNews({ title: "News", body: "Body" });
    const section = await admin.home.createSection({
      title: "Section",
      body: "Body",
    });
    const page = await admin.home.createPage({ title: "Page" });

    for (const call of [
      () =>
        admin.home.setContent({
          locale: "pt-br",
          key: "heroTitle",
          value: "Olá",
        }),
      () =>
        admin.home.setContent({
          locale: "pt-br",
          key: "heroImageId",
          value: "img-1",
        }),
      () =>
        admin.home.setNewsTranslation({
          postId: post.id,
          locale: "pt-br",
          title: "Notícia",
          body: "Corpo",
        }),
      () =>
        admin.home.setSectionTranslation({
          sectionId: section.id,
          locale: "pt-br",
          title: "Seção",
          body: "Corpo",
        }),
      () =>
        admin.home.setPageTitle({
          id: page.id,
          locale: "pt-br",
          value: "Página",
        }),
    ]) {
      await expect(call()).rejects.toMatchObject({ code: "BAD_REQUEST" });
    }

    // Adding the custom language enables all four setters cleanly.
    await db.language.create({
      data: { code: "pt-br", label: "Português", builtIn: false, enabled: false },
    });
    await expect(
      admin.home.setContent({
        locale: "pt-br",
        key: "heroTitle",
        value: "Olá",
      }),
    ).resolves.toMatchObject({ ok: true });
    await expect(
      admin.home.setNewsTranslation({
        postId: post.id,
        locale: "pt-br",
        title: "Notícia",
        body: "Corpo",
      }),
    ).resolves.toMatchObject({ ok: true });
    await expect(
      admin.home.setSectionTranslation({
        sectionId: section.id,
        locale: "pt-br",
        title: "Seção",
        body: "Corpo",
      }),
    ).resolves.toMatchObject({ ok: true });
    await expect(
      admin.home.setPageTitle({
        id: page.id,
        locale: "pt-br",
        value: "Página",
      }),
    ).resolves.toMatchObject({ ok: true });
  });
});
