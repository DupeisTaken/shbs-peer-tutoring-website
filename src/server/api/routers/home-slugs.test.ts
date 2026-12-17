import { afterAll, beforeEach, expect, it, vi } from "vitest";
import type { Session } from "next-auth";
vi.mock("~/server/auth", () => ({ auth: async () => null }));
import { ABOUT_CUSTOM_MODE_KEY, ABOUT_PAGE_SLUG } from "~/lib/about-content";
import { createCaller } from "~/server/api/root";
import { db } from "~/server/db";
import { GLOBAL_LOCALE } from "~/server/home/content";
import { pageOwnerKey } from "~/server/home/pages";
import { assertIsolatedTestDatabase } from "~/test/database-guard";
import { slugify } from "~/server/home/slugs";
import { databaseScope } from "~/server/db-scope";

const actor = "slug-review-admin";
const coordinatorActor = "slug-review-coordinator";
const author = "Slug Review";
const session: Session = {
  user: { id: actor, name: author, email: "slug-review@example.test" },
  role: "ADMIN",
  tutorId: null,
  expires: "2099-01-01T00:00:00Z",
};
const coordinatorSession: Session = {
  user: {
    id: coordinatorActor,
    name: "Slug Review Coordinator",
    email: "slug-review-coordinator@example.test",
  },
  role: "COORDINATOR",
  tutorId: null,
  expires: "2099-01-01T00:00:00Z",
};
const caller = () => createCaller({ db, session, headers: new Headers() });
const coordinatorCaller = () =>
  createCaller({ db, session: coordinatorSession, headers: new Headers() });

/** Only remove this suite's synthetic content; never touch a running demonstration database. */
async function clean() {
  assertIsolatedTestDatabase(process.env.DATABASE_URL);
  await db.approvalRequest.deleteMany({
    where: { requesterId: coordinatorActor },
  });
  await db.auditLog.deleteMany({
    where: { userId: { in: [actor, coordinatorActor] } },
  });
  await db.notification.deleteMany({
    where: { userId: { in: [actor, coordinatorActor] } },
  });
  const ownedPages = await db.customPage.findMany({
    where: { createdByName: author },
    select: { id: true },
  });
  if (ownedPages.length > 0) {
    await db.pageLayout.deleteMany({
      where: { ownerKey: { in: ownedPages.map((p) => pageOwnerKey(p.id)) } },
    });
  }
  await db.homeContent.deleteMany({
    where: { key: ABOUT_CUSTOM_MODE_KEY, locale: GLOBAL_LOCALE },
  });
  await db.customPage.deleteMany({ where: { createdByName: author } });
  await db.landingSection.deleteMany({ where: { createdByName: author } });
}
beforeEach(async () => {
  await clean();
  await db.user.upsert({
    where: { id: actor },
    update: {},
    create: {
      id: actor,
      name: author,
      email: session.user.email!,
      role: "ADMIN",
      emailVerifiedAt: new Date(),
    },
  });
  await db.user.upsert({
    where: { id: coordinatorActor },
    update: {},
    create: {
      id: coordinatorActor,
      name: coordinatorSession.user.name,
      email: coordinatorSession.user.email!,
      role: "COORDINATOR",
      canTranslate: true,
      emailVerifiedAt: new Date(),
    },
  });
});
afterAll(async () => {
  await clean();
  await db.user.deleteMany({ where: { id: { in: [actor, coordinatorActor] } } });
  await db.$disconnect();
});

it("concurrent custom pages get separate stable URLs", async () => {
  const pages = await Promise.all([
    caller().home.createPage({ title: "Slug review shared" }),
    caller().home.createPage({ title: "Slug review shared" }),
  ]);
  const rows = await db.customPage.findMany({
    where: { id: { in: pages.map((p) => p.id) } },
  });
  expect(rows.map((p) => p.slug).sort()).toEqual([
    "slug-review-shared",
    "slug-review-shared-2",
  ]);
});

it("a page and a converted section cannot concurrently claim the same route", async () => {
  const section = await caller().home.createSection({
    title: "Slug review cross table",
    body: "Demonstration section",
  });
  const [page] = await Promise.all([
    caller().home.createPage({ title: "Slug review cross table" }),
    caller().home.updateSection({
      id: section.id,
      mode: "PAGE",
      published: true,
    }),
  ]);
  const pageRow = await db.customPage.findUniqueOrThrow({
    where: { id: page.id },
  });
  const sectionRow = await db.landingSection.findUniqueOrThrow({
    where: { id: section.id },
  });
  expect([pageRow.slug, sectionRow.slug].sort()).toEqual([
    "slug-review-cross-table",
    "slug-review-cross-table-2",
  ]);
});

it("simultaneous page and section renames preserve the shared namespace", async () => {
  const page = await caller().home.createPage({
    title: "Slug review initial page",
  });
  const section = await caller().home.createSection({
    title: "Slug review initial section",
    body: "Section",
  });
  await Promise.all([
    caller().home.updatePage({ id: page.id, slug: "slug-review-renamed" }),
    caller().home.updateSection({
      id: section.id,
      mode: "PAGE",
      slug: "slug-review-renamed",
    }),
  ]);
  const a = await db.customPage.findUniqueOrThrow({ where: { id: page.id } });
  const b = await db.landingSection.findUniqueOrThrow({
    where: { id: section.id },
  });
  expect([a.slug, b.slug].sort()).toEqual([
    "slug-review-renamed",
    "slug-review-renamed-2",
  ]);
});

it("long colliding titles remain editable under the 60-character slug validator", async () => {
  const title = "x".repeat(60);
  const pages = await Promise.all([
    caller().home.createPage({ title }),
    caller().home.createPage({ title }),
  ]);
  const rows = await db.customPage.findMany({
    where: { id: { in: pages.map((p) => p.id) } },
  });
  expect(new Set(rows.map((p) => p.slug)).size).toBe(2);
  for (const row of rows) {
    expect(row.slug.length).toBeLessThanOrEqual(60);
    await expect(
      caller().home.updatePage({ id: row.id, slug: row.slug }),
    ).resolves.toEqual({ ok: true });
    expect(
      (await db.customPage.findUniqueOrThrow({ where: { id: row.id } })).slug,
    ).toBe(row.slug);
  }
});

it("title truncation never creates a trailing hyphen", async () => {
  const title = "x".repeat(59) + " word";
  expect(slugify(title)).toBe("x".repeat(59));
  const page = await caller().home.createPage({ title });
  const row = await db.customPage.findUniqueOrThrow({ where: { id: page.id } });
  await expect(
    caller().home.updatePage({ id: page.id, slug: row.slug }),
  ).resolves.toEqual({ ok: true });
});

it("unpublished pages reserve URLs and self-renames keep their own URL", async () => {
  const page = await caller().home.createPage({
    title: "Slug review reserved",
  });
  const section = await caller().home.createSection({
    title: "Slug review reserved",
    body: "Section",
  });
  await caller().home.updateSection({ id: section.id, mode: "PAGE" });
  await caller().home.updatePage({ id: page.id, slug: "slug-review-reserved" });
  const row = await db.landingSection.findUniqueOrThrow({
    where: { id: section.id },
  });
  expect(row.slug).toBe("slug-review-reserved-2");
});

it("slug allocation rolls back with the enclosing approval transaction", async () => {
  // Coordinator approval replays install this database scope before calling the same routers.
  await expect(
    db.$transaction((tx) =>
      databaseScope.run(tx, async () => {
        await caller().home.createPage({
          title: "Slug review approval rollback",
        });
        throw new Error("later approval audit failed");
      }),
    ),
  ).rejects.toThrow("later approval audit failed");
  expect(
    await db.customPage.count({
      where: { slug: "slug-review-approval-rollback" },
    }),
  ).toBe(0);
  const created = await caller().home.createPage({
    title: "Slug review approval rollback",
  });
  expect(
    (await db.customPage.findUniqueOrThrow({ where: { id: created.id } })).slug,
  ).toBe("slug-review-approval-rollback");
});

it("derives reachable slugs for FAQ and About pages/sections and never blocks setAboutMode (#1262)", async () => {
  const faqPage1 = await caller().home.createPage({ title: "FAQ" });
  const faqPage2 = await caller().home.createPage({ title: "  faq! " });
  const aboutPage = await caller().home.createPage({ title: "About" });

  const faqSection = await caller().home.createSection({
    title: "FAQ",
    body: "Frequently asked questions",
  });
  await caller().home.updateSection({ id: faqSection.id, mode: "PAGE" });

  const aboutSection = await caller().home.createSection({
    title: "About",
    body: "About section",
  });
  await caller().home.updateSection({ id: aboutSection.id, mode: "PAGE" });

  const [p1, p2, pAbout, sFaq, sAbout] = await Promise.all([
    db.customPage.findUniqueOrThrow({ where: { id: faqPage1.id } }),
    db.customPage.findUniqueOrThrow({ where: { id: faqPage2.id } }),
    db.customPage.findUniqueOrThrow({ where: { id: aboutPage.id } }),
    db.landingSection.findUniqueOrThrow({ where: { id: faqSection.id } }),
    db.landingSection.findUniqueOrThrow({ where: { id: aboutSection.id } }),
  ]);

  expect(p1.slug).toBe("faq-2");
  expect(p2.slug).toBe("faq-3");
  expect(sFaq.slug).toBe("faq-4");
  expect(pAbout.slug).toBe("about-2");
  expect(sAbout.slug).toBe("about-3");

  // Neither the "About" page nor the "About" section stole the reserved "about" slug,
  // so enabling custom About mode succeeds cleanly.
  const enabled = await caller().home.setAboutMode({ useCustom: true });
  expect(enabled).toMatchObject({ ok: true, useCustom: true, created: true });
  const systemAbout = await db.customPage.findUniqueOrThrow({
    where: { id: enabled.pageId! },
  });
  expect(systemAbout.slug).toBe(ABOUT_PAGE_SLUG);
});

it("rejects explicit reserved slug edits with BAD_REQUEST while allowing existing custom about page edits (#1262)", async () => {
  const regularPage = await caller().home.createPage({ title: "Resources" });
  const section = await caller().home.createSection({
    title: "Resources Section",
    body: "Body",
  });

  await expect(
    caller().home.updatePage({ id: regularPage.id, slug: "faq" }),
  ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  await expect(
    caller().home.updatePage({ id: regularPage.id, slug: ABOUT_PAGE_SLUG }),
  ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  await expect(
    caller().home.updateSection({ id: section.id, mode: "PAGE", slug: "faq" }),
  ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  await expect(
    caller().home.updateSection({
      id: section.id,
      mode: "PAGE",
      slug: ABOUT_PAGE_SLUG,
    }),
  ).rejects.toMatchObject({ code: "BAD_REQUEST" });

  // Enable system custom About page and verify its own edits still work.
  const enabled = await caller().home.setAboutMode({ useCustom: true });
  const aboutId = enabled.pageId!;

  // Updating flags or keeping its own "about" slug continues to succeed.
  await expect(
    caller().home.updatePage({
      id: aboutId,
      published: false,
      slug: ABOUT_PAGE_SLUG,
    }),
  ).resolves.toEqual({ ok: true });
  expect(
    (await db.customPage.findUniqueOrThrow({ where: { id: aboutId } })).slug,
  ).toBe(ABOUT_PAGE_SLUG);
  expect(
    await db.homeContent.findUnique({
      where: {
        key_locale: { key: ABOUT_CUSTOM_MODE_KEY, locale: GLOBAL_LOCALE },
      },
    }),
  ).not.toBeNull();

  // Even the system About page cannot take "faq".
  await expect(
    caller().home.updatePage({ id: aboutId, slug: "faq" }),
  ).rejects.toMatchObject({ code: "BAD_REQUEST" });

  // Renaming the system About page away from "about" still works and disables custom about mode.
  await expect(
    caller().home.updatePage({ id: aboutId, slug: "our-story" }),
  ).resolves.toEqual({ ok: true });
  expect(
    await db.homeContent.findUnique({
      where: {
        key_locale: { key: ABOUT_CUSTOM_MODE_KEY, locale: GLOBAL_LOCALE },
      },
    }),
  ).toBeNull();

  // Once renamed away, reclaiming "about" directly via updatePage is rejected.
  await expect(
    caller().home.updatePage({ id: aboutId, slug: ABOUT_PAGE_SLUG }),
  ).rejects.toMatchObject({ code: "BAD_REQUEST" });
});

it("rejects reserved slugs at Coordinator proposal admission while allowing system about page proposals (#1262)", async () => {
  const regularPage = await caller().home.createPage({
    title: "Coordinator Resources",
  });
  const section = await caller().home.createSection({
    title: "Coordinator Section",
    body: "Body",
  });
  const enabled = await caller().home.setAboutMode({ useCustom: true });
  const aboutId = enabled.pageId!;

  const coordinator = coordinatorCaller();

  // Coordinator proposals targeting reserved slugs fail immediately with BAD_REQUEST and queue nothing.
  await expect(
    coordinator.home.updatePage({ id: regularPage.id, slug: "faq" }),
  ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  await expect(
    coordinator.home.updatePage({
      id: regularPage.id,
      slug: ABOUT_PAGE_SLUG,
    }),
  ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  await expect(
    coordinator.home.updateSection({
      id: section.id,
      mode: "PAGE",
      slug: "faq",
    }),
  ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  await expect(
    coordinator.home.updateSection({
      id: section.id,
      mode: "PAGE",
      slug: ABOUT_PAGE_SLUG,
    }),
  ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  await expect(
    coordinator.home.updatePage({ id: aboutId, slug: "faq" }),
  ).rejects.toMatchObject({ code: "BAD_REQUEST" });

  expect(
    await db.approvalRequest.count({
      where: { requesterId: coordinatorActor },
    }),
  ).toBe(0);

  // Keeping "about" on the existing system About page still queues cleanly for approval.
  await expect(
    coordinator.home.updatePage({
      id: aboutId,
      published: false,
      slug: ABOUT_PAGE_SLUG,
    }),
  ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });

  const queued = await db.approvalRequest.findMany({
    where: {
      requesterId: coordinatorActor,
      operation: "home.updatePage",
      state: "PENDING",
    },
  });
  expect(queued).toHaveLength(1);
});
