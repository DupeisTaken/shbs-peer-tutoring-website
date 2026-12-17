import type { Session } from "next-auth";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

// The callers below provide explicit sessions, so Auth.js request discovery is unnecessary.
vi.mock("~/server/auth", () => ({ auth: async () => null }));

import { createCaller } from "~/server/api/root";
import { db } from "~/server/db";
import { publishedPolicy } from "~/server/policy-acceptance";
import { assertIsolatedTestDatabase } from "~/test/database-guard";

const LANGUAGE = "zz";
const EXTRA_TEST_LANGUAGES = ["pt-br", "zh-hans", "en-1a", "xx-00", "en-abc"];
const TEST_NEWS_ID = "i18n-delete-cleanup-news";
const TEST_SECTION_ID = "i18n-delete-cleanup-section";
const TEST_PAGE_ID = "i18n-delete-cleanup-page";
const TEST_UNTOUCHED_PAGE_ID = "i18n-delete-untouched-page";
const TEST_LAYOUT_KEY = "page:i18n-delete-cleanup-page";
const TEST_UNTOUCHED_LAYOUT_KEY = "page:i18n-delete-untouched-page";
const COORDINATOR_ID = "test-language-coordinator";
const coordinatorSession: Session = {
  user: {
    id: COORDINATOR_ID,
    name: "Language Coordinator",
    email: "language-coordinator@example.com",
  },
  role: "COORDINATOR",
  tutorId: null,
  expires: new Date(Date.now() + 3_600_000).toISOString(),
};
const adminSession: Session = {
  user: {
    id: "test-language-admin",
    name: "Language Admin",
    email: "language-admin@example.com",
  },
  role: "ADMIN",
  tutorId: null,
  expires: new Date(Date.now() + 3_600_000).toISOString(),
};

const admin = () =>
  createCaller({ db, session: adminSession, headers: new Headers() });
const coordinator = () =>
  createCaller({ db, session: coordinatorSession, headers: new Headers() });
const publicCaller = () =>
  createCaller({ db, session: null, headers: new Headers() });

async function cleanup() {
  const testCodes = [LANGUAGE, ...EXTRA_TEST_LANGUAGES];
  await db.approvalRequest.deleteMany({
    where: { requesterId: { in: [adminSession.user.id, COORDINATOR_ID] } },
  });
  await db.messageOverride.deleteMany({ where: { locale: { in: testCodes } } });
  await db.homeContent.deleteMany({
    where: {
      OR: [
        { locale: { in: testCodes } },
        { key: "tagline", locale: "en", updatedByName: "i18n-test-fixture" },
      ],
    },
  });
  await db.newsPost.deleteMany({ where: { id: TEST_NEWS_ID } });
  await db.landingSection.deleteMany({ where: { id: TEST_SECTION_ID } });
  await db.customPage.deleteMany({
    where: { id: { in: [TEST_PAGE_ID, TEST_UNTOUCHED_PAGE_ID] } },
  });
  await db.pageLayout.deleteMany({
    where: { ownerKey: { in: [TEST_LAYOUT_KEY, TEST_UNTOUCHED_LAYOUT_KEY] } },
  });
  await db.policyDocument.deleteMany({
    where: {
      OR: [
        { locale: { in: testCodes } },
        { title: { startsWith: "i18n-test:" } },
      ],
    },
  });
  await db.policyArchive.deleteMany({
    where: {
      OR: [
        { locale: { in: testCodes } },
        { title: { startsWith: "i18n-test:" } },
      ],
    },
  });
  await db.language.deleteMany({ where: { code: { in: testCodes } } });
}

/** Structural catalogue controls apply directly for both Admin and Head;
 * language text editing continues to require the explicit Translator badge. */
async function applyStructural(operation: string, apply: () => Promise<unknown>) {
  const before = await db.approvalRequest.count({ where: { requesterId: adminSession.user.id, operation } });
  const result = await apply();
  expect(await db.approvalRequest.count({ where: { requesterId: adminSession.user.id, operation } })).toBe(before);
  return result;
}

beforeEach(async () => {
  assertIsolatedTestDatabase(process.env.DATABASE_URL);
  await cleanup();
  // Translation editing is an explicit membership, independent of management rank.
  await db.user.upsert({
    where: { id: adminSession.user.id },
    update: { role: "ADMIN", canTranslate: true },
    create: { emailVerifiedAt: new Date(),
      id: adminSession.user.id,
      email: adminSession.user.email!,
      name: adminSession.user.name,
      role: "ADMIN",
      canTranslate: true,
    },
  });
});

afterAll(async () => {
  try {
    assertIsolatedTestDatabase(process.env.DATABASE_URL);
    await cleanup();
    await db.user.deleteMany({
      where: { id: { in: [adminSession.user.id, COORDINATOR_ID] } },
    });
  } finally {
    await db.$disconnect();
  }
});

describe("language publishing", () => {
  it.each(["ADMIN", "HEAD"] as const)(
    "allows unassigned %s to manage visibility and order without text editing",
    async (role) => {
      await db.user.update({
        where: { id: adminSession.user.id },
        data: { role, canTranslate: false },
      });
      await db.language.create({
        data: {
          code: LANGUAGE,
          label: "Test Language",
          enabled: false,
          builtIn: false,
          sortOrder: 2000,
        },
      });
      expect(await admin().i18n.canManageLanguages()).toBe(true);
      expect(
        (await admin().i18n.managedLanguages()).some(
          (l) => l.code === LANGUAGE,
        ),
      ).toBe(true);
      await applyStructural("i18n.setLanguageEnabled", () => admin().i18n.setLanguageEnabled({ code: LANGUAGE, enabled: true }));
      await applyStructural("i18n.reorderLanguages", () => admin().i18n.reorderLanguages({ codes: [LANGUAGE] }));
      expect(
        await db.language.findUnique({ where: { code: LANGUAGE } }),
      ).toMatchObject({ enabled: true, sortOrder: 0 });
      expect(
        (await publicCaller().i18n.languages()).some(
          (l) => l.code === LANGUAGE,
        ),
      ).toBe(true);
      await applyStructural("i18n.setLanguageEnabled", () => admin().i18n.setLanguageEnabled({ code: LANGUAGE, enabled: false }));
      expect(
        (await publicCaller().i18n.languages()).some(
          (l) => l.code === LANGUAGE,
        ),
      ).toBe(false);
      await expect(
        admin().localization.strings({ locale: "zh" }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
      await expect(
        admin().i18n.addLanguage({ code: "zx", label: "Restricted" }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
    },
  );

  it("allows an unassigned Coordinator to inspect and propose catalog changes while denying direct publishing and text editing", async () => {
    // The stale Admin cookie cannot turn proposals or text edits into direct writes.
    await db.user.update({ where: { id: adminSession.user.id }, data: { role: "COORDINATOR", canTranslate: false } });
    const language = await db.language.create({ data: { code: LANGUAGE, label: "Coordinator review", enabled: true, builtIn: false, sortOrder: 2000 } });
    expect((await admin().i18n.managedLanguages()).some((item) => item.code === LANGUAGE)).toBe(true);
    expect(await admin().i18n.canManageLanguages()).toBe(true);
    await expect(admin().localization.strings({ locale: LANGUAGE })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(admin().localization.setString({ locale: LANGUAGE, key: "common.save", value: "Unauthorized text" })).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(admin().i18n.addLanguage({ code: "zx", label: "Unauthorized language" })).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(await db.approvalRequest.count({ where: { requesterId: adminSession.user.id } })).toBe(0);
    const coordinatorCodes = (await admin().i18n.managedLanguages()).map((item) => item.code);
    await expect(admin().i18n.setLanguageEnabled({ code: LANGUAGE, enabled: false })).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    await expect(admin().i18n.reorderLanguages({ codes: [LANGUAGE, ...coordinatorCodes.filter((code) => code !== LANGUAGE)] })).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    expect(await db.language.findUniqueOrThrow({ where: { code: LANGUAGE } })).toEqual(language);
    const requests = await db.approvalRequest.findMany({ where: { requesterId: adminSession.user.id, state: "PENDING" } });
    expect(requests.map((request) => request.operation).sort()).toEqual(["i18n.reorderLanguages", "i18n.setLanguageEnabled"]);
    await expect(admin().approval.decide({ id: requests[0]!.id, approve: true, note: "Coordinator cannot publish directly" })).rejects.toMatchObject({ code: "FORBIDDEN" });
    expect(await db.language.findUniqueOrThrow({ where: { code: LANGUAGE } })).toEqual(language);
  });

  it.each(["TUTOR", "STUDENT", "VIEWER"] as const)(
    "rejects catalog access and mutations after demotion to unassigned %s",
    async (role) => {
      // Keep the ADMIN session deliberately stale: live account permissions must win.
      await db.user.update({
        where: { id: adminSession.user.id },
        data: { role, canTranslate: false },
      });
      await expect(admin().i18n.managedLanguages()).rejects.toMatchObject({
        code: "FORBIDDEN",
      });
      await expect(admin().i18n.canManageLanguages()).rejects.toMatchObject({
        code: "FORBIDDEN",
      });
      await expect(
        admin().i18n.setLanguageEnabled({ code: "zh", enabled: false }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
      await expect(
        admin().i18n.reorderLanguages({ codes: ["zh", "en"] }),
      ).rejects.toMatchObject({ code: "FORBIDDEN" });
    },
  );

  it("lets assigned translators read hidden languages but not manage them", async () => {
    await db.user.update({
      where: { id: adminSession.user.id },
      data: { role: "TUTOR", canTranslate: true },
    });
    expect((await admin().i18n.managedLanguages()).length).toBeGreaterThan(0);
    expect(await admin().i18n.canManageLanguages()).toBe(false);
    await expect(
      admin().i18n.setLanguageEnabled({ code: "zh", enabled: false }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
    await expect(
      admin().i18n.reorderLanguages({ codes: ["zh", "en"] }),
    ).rejects.toMatchObject({ code: "FORBIDDEN" });
  });

  it("rejects anonymous and suspended catalog requests", async () => {
    await expect(publicCaller().i18n.managedLanguages()).rejects.toMatchObject({
      code: "UNAUTHORIZED",
    });
    await db.user.update({
      where: { id: adminSession.user.id },
      data: { suspendedAt: new Date() },
    });
    try {
      await expect(admin().i18n.managedLanguages()).rejects.toMatchObject({
        code: "FORBIDDEN",
      });
    } finally {
      await db.user.update({
        where: { id: adminSession.user.id },
        data: { suspendedAt: null },
      });
    }
  });

  it("keeps a newly added language hidden until a manager enables it", async () => {
    await admin().i18n.addLanguage({ code: LANGUAGE, label: "Test Language" });

    expect(
      (await publicCaller().i18n.languages()).some(
        (language) => language.code === LANGUAGE,
      ),
    ).toBe(false);
    expect(
      (await admin().i18n.managedLanguages()).find(
        (language) => language.code === LANGUAGE,
      ),
    ).toMatchObject({ enabled: false, builtIn: false });

    await applyStructural("i18n.setLanguageEnabled", () => admin().i18n.setLanguageEnabled({ code: LANGUAGE, enabled: true }));
    expect(
      (await publicCaller().i18n.languages()).find(
        (language) => language.code === LANGUAGE,
      ),
    ).toMatchObject({ enabled: true });
  });

  it.each([
    ["ja", "言語"],
    ["ko", "언어"],
    ["el", "Γλώσσες"],
    ["de", "Sprachen"],
    ["fr", "Langues"],
  ])(
    "loads the bundled %s catalog in the translation editor",
    async (locale, heading) => {
      const strings = await admin().localization.strings({ locale });
      expect(
        strings.find((item) => item.key === "localization.languagesHeading")
          ?.base,
      ).toBe(heading);
    },
  );

  it("does not allow the required English fallback to be hidden", async () => {
    await db.user.update({ where: { id: adminSession.user.id }, data: { role: "HEAD" } });
    await expect(
      admin().i18n.setLanguageEnabled({ code: "en", enabled: false }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });

  it("blocks reordering arbitrary unknown language codes without creating rows", async () => {
    await db.user.update({ where: { id: adminSession.user.id }, data: { role: "HEAD" } });
    await expect(
      admin().i18n.reorderLanguages({ codes: ["en", "arbitrary-code"] }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(
      await db.language.findUnique({ where: { code: "arbitrary-code" } }),
    ).toBeNull();
  });

  it.each(["en-1a", "xx-00", "en-abc"])(
    "rejects Intl-invalid custom language code %s in addLanguage without inserting a row",
    async (code) => {
      await expect(
        admin().i18n.addLanguage({ code, label: "Synthetic Invalid" }),
      ).rejects.toMatchObject({ code: "BAD_REQUEST" });
      expect(await db.language.findUnique({ where: { code } })).toBeNull();
    },
  );

  it.each([
    ["pt-BR", "pt-br", "Português (Brasil)"],
    ["zh-Hans", "zh-hans", "简体中文"],
  ])(
    "accepts valid custom BCP-47 locale %s and persists lowercase %s",
    async (inputCode, storedCode, label) => {
      await expect(
        admin().i18n.addLanguage({ code: inputCode, label }),
      ).resolves.toEqual({ ok: true });
      expect(
        await db.language.findUnique({ where: { code: storedCode } }),
      ).toMatchObject({
        code: storedCode,
        label,
        builtIn: false,
        enabled: false,
      });
    },
  );

  it("refuses to enable a pre-existing Intl-invalid language row while allowing disable and delete", async () => {
    await db.language.create({
      data: {
        code: "en-1a",
        label: "Legacy Invalid",
        builtIn: false,
        enabled: true,
        sortOrder: 2001,
      },
    });
    await db.user.update({
      where: { id: adminSession.user.id },
      data: { role: "HEAD" },
    });

    await expect(
      admin().i18n.setLanguageEnabled({ code: "en-1a", enabled: true }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    await applyStructural("i18n.setLanguageEnabled", () =>
      admin().i18n.setLanguageEnabled({ code: "en-1a", enabled: false }),
    );
    expect(
      await db.language.findUnique({ where: { code: "en-1a" } }),
    ).toMatchObject({ enabled: false });

    await applyStructural("i18n.deleteLanguage", () =>
      admin().i18n.deleteLanguage({ code: "en-1a" }),
    );
    expect(
      await db.language.findUnique({ where: { code: "en-1a" } }),
    ).toBeNull();
  });

  it("deleteLanguage cleans up custom-locale CMS and policy translations, archives removed policies, updates consent hashes, and prevents stale resurfacing on re-create (#1261)", async () => {
    await admin().i18n.addLanguage({ code: LANGUAGE, label: "Test Language" });
    await db.messageOverride.create({
      data: { locale: LANGUAGE, key: "common.save", value: "Save ZZ" },
    });
    await db.homeContent.upsert({
      where: { key_locale: { key: "tagline", locale: "en" } },
      update: { value: "English Tagline", updatedByName: "i18n-test-fixture" },
      create: {
        key: "tagline",
        locale: "en",
        value: "English Tagline",
        updatedByName: "i18n-test-fixture",
      },
    });
    await db.homeContent.create({
      data: { key: "tagline", locale: LANGUAGE, value: "ZZ Tagline" },
    });
    await db.newsPost.create({
      data: {
        id: TEST_NEWS_ID,
        translations: {
          create: [
            { locale: "en", title: "EN News", body: "EN Body" },
            { locale: LANGUAGE, title: "ZZ News", body: "ZZ Body" },
          ],
        },
      },
    });
    await db.landingSection.create({
      data: {
        id: TEST_SECTION_ID,
        translations: {
          create: [
            { locale: "en", title: "EN Section", body: "EN Body" },
            { locale: LANGUAGE, title: "ZZ Section", body: "ZZ Body" },
          ],
        },
      },
    });
    await db.customPage.create({
      data: {
        id: TEST_PAGE_ID,
        slug: "i18n-delete-cleanup-page",
        title: { en: "EN Page", zh: "中文页面", [LANGUAGE]: "ZZ Page" },
      },
    });
    const untouchedPage = await db.customPage.create({
      data: {
        id: TEST_UNTOUCHED_PAGE_ID,
        slug: "i18n-delete-untouched-page",
        title: { en: "Untouched EN Page" },
      },
    });
    await db.pageLayout.create({
      data: {
        ownerKey: TEST_LAYOUT_KEY,
        blocks: [
          {
            id: "rt-1",
            type: "RICH_TEXT",
            text: { en: "EN Body", [LANGUAGE]: "ZZ Body" },
          },
          {
            id: "img-1",
            type: "IMAGE",
            imageId: "img123",
            caption: { en: "EN Caption", [LANGUAGE]: "ZZ Caption" },
          },
          {
            id: "btns-1",
            type: "BUTTONS",
            buttons: [
              {
                label: { en: "EN Button", [LANGUAGE]: "ZZ Button" },
                href: "/help",
                style: "primary",
              },
            ],
          },
          {
            id: "cols-1",
            type: "COLUMNS",
            columns: [
              [
                {
                  id: "col-rt-1",
                  type: "RICH_TEXT",
                  text: { en: "EN Col", [LANGUAGE]: "ZZ Col" },
                },
                {
                  id: "col-img-1",
                  type: "IMAGE",
                  imageId: "img456",
                  caption: { en: "EN Col Cap", [LANGUAGE]: "ZZ Col Cap" },
                },
                {
                  id: "col-btn-1",
                  type: "BUTTONS",
                  buttons: [
                    {
                      label: { en: "EN Col Btn", [LANGUAGE]: "ZZ Col Btn" },
                      href: "/about",
                      style: "secondary",
                    },
                  ],
                },
              ],
            ],
          },
        ],
      },
    });
    const untouchedLayout = await db.pageLayout.create({
      data: {
        ownerKey: TEST_UNTOUCHED_LAYOUT_KEY,
        blocks: [{ id: "rt-keep", type: "RICH_TEXT", text: { en: "Keep EN" } }],
      },
    });
    await db.policyDocument.upsert({
      where: { slug_locale: { slug: "tutee-policy", locale: "en" } },
      update: { title: "i18n-test: EN Tutee", body: "EN tutee policy body", version: "1" },
      create: {
        slug: "tutee-policy",
        locale: "en",
        title: "i18n-test: EN Tutee",
        body: "EN tutee policy body",
        version: "1",
      },
    });
    await db.policyDocument.upsert({
      where: { slug_locale: { slug: "tutor-policy", locale: "en" } },
      update: { title: "i18n-test: EN Tutor", body: "EN tutor policy body", version: "1" },
      create: {
        slug: "tutor-policy",
        locale: "en",
        title: "i18n-test: EN Tutor",
        body: "EN tutor policy body",
        version: "1",
      },
    });
    const enOnlyTutee = await publishedPolicy(db, "tutee-policy");
    const enOnlyTutor = await publishedPolicy(db, "tutor-policy");
    expect(enOnlyTutee).not.toBeNull();
    expect(enOnlyTutor).not.toBeNull();

    await db.policyDocument.createMany({
      data: [
        {
          slug: "tutee-policy",
          locale: LANGUAGE,
          title: "i18n-test: ZZ Tutee",
          body: "ZZ tutee policy body",
          version: "1-zz",
        },
        {
          slug: "tutor-policy",
          locale: LANGUAGE,
          title: "i18n-test: ZZ Tutor",
          body: "ZZ tutor policy body",
          version: "1-zz",
        },
      ],
    });
    const withCustomTutee = await publishedPolicy(db, "tutee-policy");
    expect(withCustomTutee?.documents.some((d) => d.locale === LANGUAGE)).toBe(
      true,
    );
    expect(withCustomTutee?.revision).not.toBe(enOnlyTutee!.revision);

    await applyStructural("i18n.deleteLanguage", () =>
      admin().i18n.deleteLanguage({ code: LANGUAGE }),
    );

    // Every custom-locale CMS/policy row and CustomPage.title entry is removed.
    expect(await db.language.findUnique({ where: { code: LANGUAGE } })).toBeNull();
    expect(
      await db.messageOverride.count({ where: { locale: LANGUAGE } }),
    ).toBe(0);
    expect(await db.homeContent.count({ where: { locale: LANGUAGE } })).toBe(0);
    expect(
      await db.homeContent.findUnique({
        where: { key_locale: { key: "tagline", locale: "en" } },
      }),
    ).toMatchObject({ value: "English Tagline" });
    expect(
      await db.newsTranslation.findMany({
        where: { postId: TEST_NEWS_ID },
        select: { locale: true },
      }),
    ).toEqual([{ locale: "en" }]);
    expect(
      await db.landingSectionTranslation.findMany({
        where: { sectionId: TEST_SECTION_ID },
        select: { locale: true },
      }),
    ).toEqual([{ locale: "en" }]);
    expect(
      (
        await db.customPage.findUniqueOrThrow({
          where: { id: TEST_PAGE_ID },
        })
      ).title,
    ).toEqual({ en: "EN Page", zh: "中文页面" });
    expect(
      (
        await db.customPage.findUniqueOrThrow({
          where: { id: TEST_UNTOUCHED_PAGE_ID },
        })
      ).updatedAt.getTime(),
    ).toBe(untouchedPage.updatedAt.getTime());
    expect(
      (
        await db.pageLayout.findUniqueOrThrow({
          where: { ownerKey: TEST_LAYOUT_KEY },
        })
      ).blocks,
    ).toEqual([
      { id: "rt-1", type: "RICH_TEXT", text: { en: "EN Body" } },
      {
        id: "img-1",
        type: "IMAGE",
        imageId: "img123",
        caption: { en: "EN Caption" },
      },
      {
        id: "btns-1",
        type: "BUTTONS",
        buttons: [{ label: { en: "EN Button" }, href: "/help", style: "primary" }],
      },
      {
        id: "cols-1",
        type: "COLUMNS",
        columns: [
          [
            { id: "col-rt-1", type: "RICH_TEXT", text: { en: "EN Col" } },
            {
              id: "col-img-1",
              type: "IMAGE",
              imageId: "img456",
              caption: { en: "EN Col Cap" },
            },
            {
              id: "col-btn-1",
              type: "BUTTONS",
              buttons: [
                { label: { en: "EN Col Btn" }, href: "/about", style: "secondary" },
              ],
            },
          ],
        ],
      },
    ]);
    expect(
      (
        await db.pageLayout.findUniqueOrThrow({
          where: { ownerKey: TEST_UNTOUCHED_LAYOUT_KEY },
        })
      ).updatedAt.getTime(),
    ).toBe(untouchedLayout.updatedAt.getTime());
    expect(
      await db.policyDocument.count({ where: { locale: LANGUAGE } }),
    ).toBe(0);

    // Outgoing custom-locale policies were snapshotted into PolicyArchive before deletion.
    const archives = await db.policyArchive.findMany({
      where: { locale: LANGUAGE },
      orderBy: { slug: "asc" },
    });
    expect(archives).toHaveLength(2);
    expect(archives[0]).toMatchObject({
      slug: "tutee-policy",
      locale: LANGUAGE,
      title: "i18n-test: ZZ Tutee",
      body: "ZZ tutee policy body",
      version: "1-zz",
      archivedByName: "Language Admin",
    });
    expect(archives[1]).toMatchObject({
      slug: "tutor-policy",
      locale: LANGUAGE,
      title: "i18n-test: ZZ Tutor",
      body: "ZZ tutor policy body",
      version: "1-zz",
      archivedByName: "Language Admin",
    });

    // Consent hashes immediately match the clean non-custom set.
    expect((await publishedPolicy(db, "tutee-policy"))?.revision).toBe(
      enOnlyTutee!.revision,
    );
    expect((await publishedPolicy(db, "tutor-policy"))?.revision).toBe(
      enOnlyTutor!.revision,
    );

    // Re-creating the same language code does not resurface stale CMS or policy rows.
    await admin().i18n.addLanguage({ code: LANGUAGE, label: "Recreated Language" });
    expect(await db.homeContent.count({ where: { locale: LANGUAGE } })).toBe(0);
    expect(
      await db.newsTranslation.count({ where: { locale: LANGUAGE } }),
    ).toBe(0);
    expect(
      await db.landingSectionTranslation.count({ where: { locale: LANGUAGE } }),
    ).toBe(0);
    expect(
      await db.policyDocument.count({ where: { locale: LANGUAGE } }),
    ).toBe(0);
    expect((await publishedPolicy(db, "tutee-policy"))?.revision).toBe(
      enOnlyTutee!.revision,
    );
  });

  it("refuses to delete built-in locales without touching CMS or policy rows", async () => {
    await db.homeContent.upsert({
      where: { key_locale: { key: "tagline", locale: "en" } },
      update: { value: "Keep Builtin Tagline", updatedByName: "i18n-test-fixture" },
      create: {
        key: "tagline",
        locale: "en",
        value: "Keep Builtin Tagline",
        updatedByName: "i18n-test-fixture",
      },
    });
    await expect(
      admin().i18n.deleteLanguage({ code: "en" }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(
      admin().i18n.deleteLanguage({ code: "zh" }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(
      admin().i18n.deleteLanguage({ code: "EN" }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(
      admin().i18n.deleteLanguage({ code: " zh " }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(
      await db.homeContent.findUnique({
        where: { key_locale: { key: "tagline", locale: "en" } },
      }),
    ).toMatchObject({ value: "Keep Builtin Tagline" });
  });

  it("admin.upsertPolicy rejects deleted or unknown custom locales directly, at Coordinator proposal admission, and on pending approval replay (#1261)", async () => {
    await db.user.upsert({
      where: { id: COORDINATOR_ID },
      update: { role: "COORDINATOR", canTranslate: false },
      create: {
        id: COORDINATOR_ID,
        email: coordinatorSession.user.email!,
        name: coordinatorSession.user.name,
        emailVerifiedAt: new Date(),
        role: "COORDINATOR",
        canTranslate: false,
      },
    });
    await db.policyDocument.upsert({
      where: { slug_locale: { slug: "tutee-policy", locale: "en" } },
      update: {
        title: "i18n-test: EN Tutee",
        body: "English tutee policy body",
        version: "1",
      },
      create: {
        slug: "tutee-policy",
        locale: "en",
        title: "i18n-test: EN Tutee",
        body: "English tutee policy body",
        version: "1",
      },
    });
    const enOnly = await publishedPolicy(db, "tutee-policy");
    expect(enOnly).not.toBeNull();

    // Unknown custom locale rejected directly and at Coordinator proposal admission.
    await expect(
      admin().admin.upsertPolicy({
        slug: "tutee-policy",
        locale: LANGUAGE,
        title: "i18n-test: Missing Locale",
        body: "Must not persist",
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(
      coordinator().admin.upsertPolicy({
        slug: "tutee-policy",
        locale: LANGUAGE,
        title: "i18n-test: Missing Locale Proposal",
        body: "Must not queue",
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(
      await db.approvalRequest.count({ where: { requesterId: COORDINATOR_ID } }),
    ).toBe(0);
    expect(
      await db.policyDocument.count({ where: { locale: LANGUAGE } }),
    ).toBe(0);

    // Queue a valid Coordinator policy proposal while the custom language exists,
    // then delete the custom language before Admin reviews the queued proposal.
    await admin().i18n.addLanguage({ code: LANGUAGE, label: "Temp Language" });
    await expect(
      coordinator().admin.upsertPolicy({
        slug: "tutee-policy",
        locale: LANGUAGE,
        title: "i18n-test: Queued ZZ Policy",
        body: "Queued policy body for custom language",
      }),
    ).rejects.toMatchObject({ code: "PRECONDITION_FAILED" });
    const pendingProposal = await db.approvalRequest.findFirstOrThrow({
      where: {
        requesterId: COORDINATOR_ID,
        operation: "admin.upsertPolicy",
        state: "PENDING",
      },
    });

    await applyStructural("i18n.deleteLanguage", () =>
      admin().i18n.deleteLanguage({ code: LANGUAGE }),
    );

    // Direct write after deletion fails with BAD_REQUEST.
    await expect(
      admin().admin.upsertPolicy({
        slug: "tutee-policy",
        locale: LANGUAGE,
        title: "i18n-test: Stale Tab Write",
        body: "Stale policy tab write",
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });

    // Approving the pre-deletion Coordinator proposal fails with BAD_REQUEST and writes nothing.
    await expect(
      admin().approval.decide({
        id: pendingProposal.id,
        approve: true,
        note: "Attempt to publish after language deletion",
      }),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    expect(
      await db.policyDocument.count({ where: { locale: LANGUAGE } }),
    ).toBe(0);

    // Re-adding the same code later must not see any orphaned PolicyDocument or altered consent hash.
    await admin().i18n.addLanguage({ code: LANGUAGE, label: "Recreated" });
    expect(
      await db.policyDocument.count({ where: { locale: LANGUAGE } }),
    ).toBe(0);
    expect((await publishedPolicy(db, "tutee-policy"))?.revision).toBe(
      enOnly!.revision,
    );
  });
});
