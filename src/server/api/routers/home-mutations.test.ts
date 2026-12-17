import type { Session } from "next-auth";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("~/server/auth", () => ({ auth: async () => null }));

import { ABOUT_CUSTOM_MODE_KEY, ABOUT_PAGE_SLUG } from "~/lib/about-content";
import { createCaller } from "~/server/api/root";
import { db } from "~/server/db";
import { GLOBAL_LOCALE } from "~/server/home/content";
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

  it("refuses custom about mode with CONFLICT when a landing section already occupies the about slug", async () => {
    const admin = callerFor(translatorAdminSession);
    const section = await admin.home.createSection({
      title: "About Us",
      body: "Existing section",
    });
    await admin.home.updateSection({
      id: section.id,
      mode: "PAGE",
      slug: ABOUT_PAGE_SLUG,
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
