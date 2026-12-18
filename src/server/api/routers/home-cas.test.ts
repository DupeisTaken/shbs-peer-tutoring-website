import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Session } from "next-auth";
import type { db as DbClient } from "~/server/db";
import { DEFAULT_LAYOUT } from "~/lib/page-blocks";

vi.mock("~/server/auth", () => ({ auth: async () => null }));
vi.mock("~/server/home/cache", () => ({ invalidateHomeCache: vi.fn() }));
vi.mock("~/server/home/image-cache", () => ({
  invalidateHomeImageCache: vi.fn(),
}));
vi.mock("~/server/auth/username-namespace", () => ({
  lockUsernameNamespace: vi.fn(),
}));
vi.mock("~/server/transactions", () => ({
  inTransaction: async <T,>(
    db: unknown,
    fn: (tx: unknown) => Promise<T>,
  ) => fn(db),
  lockEntity: vi.fn(),
}));
vi.mock("~/server/program/time-zone", () => ({
  getProgramTimeZone: vi.fn(async () => "UTC"),
}));

import { extractReferencedImageIds, homeRouter } from "./home";
import { lockUsernameNamespace } from "~/server/auth/username-namespace";
import { lockEntity } from "~/server/transactions";

const headSession: Session = {
  user: { id: "head-1", name: "Head", email: "head@example.test" },
  role: "HEAD",
  tutorId: null,
  expires: "2099-01-01T00:00:00.000Z",
};

const mocks = vi.hoisted(() => ({
  queryRaw: vi.fn(),
  findUser: vi.fn(),
  newsFindUnique: vi.fn(),
  newsUpdate: vi.fn(),
  imageFindUnique: vi.fn(),
  imageFindMany: vi.fn(),
  imageUpdate: vi.fn(),
  sectionFindUnique: vi.fn(),
  sectionFindMany: vi.fn(),
  sectionUpdate: vi.fn(),
  layoutFindUnique: vi.fn(),
  layoutUpsert: vi.fn(),
  pageFindUnique: vi.fn(),
  pageFindMany: vi.fn(),
  pageUpdate: vi.fn(),
  homeContentFindUnique: vi.fn(),
  homeContentUpsert: vi.fn(),
  homeContentDeleteMany: vi.fn(),
  languageFindMany: vi.fn(),
}));

function makeCaller() {
  const db = {
    $queryRaw: mocks.queryRaw,
    user: { findUnique: mocks.findUser },
    auditLog: { create: vi.fn().mockResolvedValue({ id: "audit-1" }) },
    newsPost: {
      findUnique: mocks.newsFindUnique,
      update: mocks.newsUpdate,
    },
    homeImage: {
      findUnique: mocks.imageFindUnique,
      findMany: mocks.imageFindMany,
      update: mocks.imageUpdate,
    },
    landingSection: {
      findUnique: mocks.sectionFindUnique,
      findMany: mocks.sectionFindMany,
      findFirst: vi.fn().mockResolvedValue(null),
      update: mocks.sectionUpdate,
    },
    pageLayout: {
      findUnique: mocks.layoutFindUnique,
      upsert: mocks.layoutUpsert,
      create: vi.fn(),
    },
    customPage: {
      findUnique: mocks.pageFindUnique,
      findMany: mocks.pageFindMany,
      update: mocks.pageUpdate,
      create: vi.fn(),
    },
    homeContent: {
      findUnique: mocks.homeContentFindUnique,
      upsert: mocks.homeContentUpsert,
      deleteMany: mocks.homeContentDeleteMany,
    },
    language: {
      findMany: mocks.languageFindMany,
    },
  } as unknown as typeof DbClient;

  return homeRouter.createCaller({
    db,
    session: headSession,
    headers: new Headers(),
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.queryRaw.mockResolvedValue([]);
  mocks.imageFindMany.mockResolvedValue([]);
  mocks.languageFindMany.mockResolvedValue([]);
  mocks.findUser.mockResolvedValue({
    id: "head-1",
    role: "HEAD",
    canTranslate: true,
    suspendedAt: null,
    mergedIntoId: null,
    recoveryVoidedAt: null,
    sessionVersion: 0,
    historyAccessRevision: 0,
    emailVerifiedAt: new Date(),
    mustChangePassword: false,
    passwordHash: "hash",
  });
});

describe("home.layout metadata & CAS across all 8 home mutations (#1280)", () => {
  it("returns { blocks, updatedAt: null } when unconfigured and { blocks, updatedAt: Date } when persisted (including corrupt JSON fallback)", async () => {
    mocks.layoutFindUnique.mockResolvedValueOnce(null);
    expect(await makeCaller().layout({ owner: "landing" })).toEqual({
      blocks: DEFAULT_LAYOUT,
      updatedAt: null,
    });

    mocks.layoutFindUnique.mockResolvedValueOnce(null);
    expect(await makeCaller().layout({ owner: "page:abc123" })).toEqual({
      blocks: [],
      updatedAt: null,
    });

    const updatedAt = new Date("2026-07-01T12:00:00.000Z");
    mocks.layoutFindUnique.mockResolvedValueOnce({
      blocks: [{ id: "h1", type: "HERO" }],
      updatedAt,
    });
    expect(await makeCaller().layout({ owner: "landing" })).toEqual({
      blocks: [{ id: "h1", type: "HERO" }],
      updatedAt,
    });

    // Even if stored JSON fails validation, updatedAt must still match the live row so repair save succeeds.
    mocks.layoutFindUnique.mockResolvedValueOnce({
      blocks: "corrupt-json",
      updatedAt,
    });
    expect(await makeCaller().layout({ owner: "landing" })).toEqual({
      blocks: DEFAULT_LAYOUT,
      updatedAt,
    });
  });

  it("rejects stale expectedUpdatedAt on home.setLayout (both null vs existing row and stale Date)", async () => {
    const t1 = new Date("2026-07-01T10:00:00.000Z");
    const t2 = new Date("2026-07-01T11:00:00.000Z");

    // Row now exists (t1) while caller expects null (uncreated).
    mocks.layoutFindUnique.mockResolvedValueOnce({ updatedAt: t1 });
    await expect(
      makeCaller().setLayout({
        owner: "landing",
        blocks: [],
        expectedUpdatedAt: null,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(mocks.layoutUpsert).not.toHaveBeenCalled();

    // Row updated to t2 while caller expects t1.
    mocks.layoutFindUnique.mockResolvedValueOnce({ updatedAt: t2 });
    await expect(
      makeCaller().setLayout({
        owner: "landing",
        blocks: [],
        expectedUpdatedAt: t1,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(mocks.layoutUpsert).not.toHaveBeenCalled();

    // Row deleted (null) while caller expects Date t1.
    mocks.layoutFindUnique.mockResolvedValueOnce(null);
    await expect(
      makeCaller().setLayout({
        owner: "landing",
        blocks: [],
        expectedUpdatedAt: t1,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(mocks.layoutUpsert).not.toHaveBeenCalled();

    // Matching null when no row exists succeeds.
    mocks.layoutFindUnique.mockResolvedValueOnce(null);
    await expect(
      makeCaller().setLayout({
        owner: "landing",
        blocks: [],
        expectedUpdatedAt: null,
      }),
    ).resolves.toEqual({ ok: true });
    expect(mocks.layoutUpsert).toHaveBeenCalledOnce();

    // Matching Date succeeds.
    mocks.layoutFindUnique.mockResolvedValueOnce({ updatedAt: t2 });
    await expect(
      makeCaller().setLayout({
        owner: "landing",
        blocks: [{ id: "h1", type: "HERO" }],
        expectedUpdatedAt: t2,
      }),
    ).resolves.toEqual({ ok: true });
    expect(mocks.layoutUpsert).toHaveBeenCalledTimes(2);
  });

  it("rejects stale tokens with CONFLICT and succeeds on matching tokens for updateNews, setImageAlt, updateSection, and reorderSections", async () => {
    const caller = makeCaller();
    const t1 = new Date("2026-07-01T10:00:00.000Z");
    const t2 = new Date("2026-07-01T11:00:00.000Z");

    // 1. updateNews (stale CONFLICT + matching success)
    mocks.newsFindUnique.mockResolvedValueOnce({
      status: "DRAFT",
      publishedAt: null,
      updatedAt: t2,
    });
    await expect(
      caller.updateNews({
        id: "n1",
        status: "PUBLISHED",
        expectedUpdatedAt: t1,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(mocks.newsUpdate).not.toHaveBeenCalled();

    mocks.newsFindUnique.mockResolvedValueOnce({
      status: "DRAFT",
      publishedAt: null,
      updatedAt: t2,
    });
    await expect(
      caller.updateNews({
        id: "n1",
        status: "PUBLISHED",
        expectedUpdatedAt: t2,
      }),
    ).resolves.toEqual({ ok: true });
    expect(mocks.newsUpdate).toHaveBeenCalledOnce();

    // 2. setImageAlt (stale CONFLICT, deleted-row null -> CONFLICT, matching success)
    mocks.imageFindUnique.mockResolvedValueOnce({ alt: "Live alt" });
    await expect(
      caller.setImageAlt({
        id: "img1",
        alt: "Draft alt",
        expectedAlt: null,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    mocks.imageFindUnique.mockResolvedValueOnce(null);
    await expect(
      caller.setImageAlt({
        id: "img1",
        alt: "Draft alt",
        expectedAlt: null,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(mocks.imageUpdate).not.toHaveBeenCalled();

    mocks.imageFindUnique.mockResolvedValueOnce({ alt: null });
    await expect(
      caller.setImageAlt({
        id: "img1",
        alt: "  New alt  ",
        expectedAlt: null,
      }),
    ).resolves.toEqual({ ok: true });
    expect(mocks.imageUpdate).toHaveBeenCalledWith({
      where: { id: "img1" },
      data: { alt: "New alt" },
    });

    // 3. updateSection (stale CONFLICT + matching success)
    mocks.sectionFindUnique.mockResolvedValueOnce({
      slug: "sec",
      mode: "INLINE",
      updatedAt: t2,
      translations: [{ locale: "en", title: "Sec" }],
    });
    await expect(
      caller.updateSection({
        id: "s1",
        published: true,
        expectedUpdatedAt: t1,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(mocks.sectionUpdate).not.toHaveBeenCalled();

    mocks.sectionFindUnique.mockResolvedValueOnce({
      slug: "sec",
      mode: "INLINE",
      updatedAt: t2,
      translations: [{ locale: "en", title: "Sec" }],
    });
    await expect(
      caller.updateSection({
        id: "s1",
        published: true,
        expectedUpdatedAt: t2,
      }),
    ).resolves.toEqual({ ok: true });
    expect(mocks.sectionUpdate).toHaveBeenCalledOnce();

    // 4. reorderSections (stale order CONFLICT, permutation mismatch CONFLICT, matching success)
    mocks.sectionUpdate.mockClear();
    mocks.sectionFindMany.mockResolvedValueOnce([{ id: "s2" }, { id: "s1" }]);
    await expect(
      caller.reorderSections({
        ids: ["s2", "s1"],
        expectedIds: ["s1", "s2"],
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    mocks.sectionFindMany.mockResolvedValueOnce([{ id: "s1" }, { id: "s2" }]);
    await expect(
      caller.reorderSections({
        ids: ["s1"],
        expectedIds: ["s1", "s2"],
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(mocks.sectionUpdate).not.toHaveBeenCalled();

    mocks.sectionFindMany.mockResolvedValueOnce([{ id: "s1" }, { id: "s2" }]);
    await expect(
      caller.reorderSections({
        ids: ["s2", "s1"],
        expectedIds: ["s1", "s2"],
      }),
    ).resolves.toEqual({ ok: true });
    expect(mocks.sectionUpdate).toHaveBeenCalledTimes(2);
  });

  it("rejects stale tokens with CONFLICT and succeeds on matching tokens for updatePage, reorderPages, and setAboutMode", async () => {
    const caller = makeCaller();
    const t1 = new Date("2026-07-01T10:00:00.000Z");
    const t2 = new Date("2026-07-01T11:00:00.000Z");

    // 5. updatePage (stale CONFLICT + matching success)
    mocks.pageFindUnique.mockResolvedValueOnce({
      slug: "alpha",
      updatedAt: t2,
    });
    await expect(
      caller.updatePage({
        id: "p1",
        published: true,
        expectedUpdatedAt: t1,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(mocks.pageUpdate).not.toHaveBeenCalled();

    mocks.pageFindUnique.mockResolvedValueOnce({
      slug: "alpha",
      updatedAt: t2,
    });
    await expect(
      caller.updatePage({
        id: "p1",
        published: true,
        expectedUpdatedAt: t2,
      }),
    ).resolves.toEqual({ ok: true });
    expect(mocks.pageUpdate).toHaveBeenCalledOnce();

    // 6. reorderPages (stale order CONFLICT, permutation mismatch CONFLICT, matching success)
    mocks.pageUpdate.mockClear();
    mocks.pageFindMany.mockResolvedValueOnce([{ id: "p2" }, { id: "p1" }]);
    await expect(
      caller.reorderPages({
        ids: ["p2", "p1"],
        expectedIds: ["p1", "p2"],
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    mocks.pageFindMany.mockResolvedValueOnce([{ id: "p1" }, { id: "p2" }]);
    await expect(
      caller.reorderPages({
        ids: ["p1"],
        expectedIds: ["p1", "p2"],
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(mocks.pageUpdate).not.toHaveBeenCalled();

    mocks.pageFindMany.mockResolvedValueOnce([{ id: "p1" }, { id: "p2" }]);
    await expect(
      caller.reorderPages({
        ids: ["p2", "p1"],
        expectedIds: ["p1", "p2"],
      }),
    ).resolves.toEqual({ ok: true });
    expect(mocks.pageUpdate).toHaveBeenCalledTimes(2);

    // 7. setAboutMode (stale CONFLICT, toggleRow="true" with customPage=null => effective false, matching success)
    mocks.homeContentFindUnique.mockResolvedValueOnce({ value: "true" });
    mocks.pageFindUnique.mockResolvedValueOnce({ id: "about-page" });
    await expect(
      caller.setAboutMode({
        useCustom: true,
        expectedUseCustom: false,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    // toggleRow="true" but customPage=null means live useCustom is false -> expecting true must CONFLICT!
    mocks.homeContentFindUnique.mockResolvedValueOnce({ value: "true" });
    mocks.pageFindUnique.mockResolvedValueOnce(null);
    await expect(
      caller.setAboutMode({
        useCustom: false,
        expectedUseCustom: true,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(mocks.homeContentUpsert).not.toHaveBeenCalled();

    // Matching expectedUseCustom=true disabling custom mode succeeds.
    mocks.homeContentFindUnique.mockResolvedValueOnce({ value: "true" });
    mocks.pageFindUnique.mockResolvedValueOnce({ id: "about-page" });
    await expect(
      caller.setAboutMode({
        useCustom: false,
        expectedUseCustom: true,
      }),
    ).resolves.toEqual({
      ok: true,
      useCustom: false,
      pageId: null,
      created: false,
    });
    expect(mocks.homeContentDeleteMany).toHaveBeenCalledOnce();
  });

  it("extracts referenced image IDs across IMAGE blocks, nested COLUMNS, and /api/images URLs (#1381)", () => {
    expect(
      extractReferencedImageIds([
        { id: "empty-img", type: "IMAGE", imageId: "" },
        {
          id: "top-img",
          type: "IMAGE",
          imageId: "img-top",
          caption: { en: "See /api/images/img-cap?v=1" },
        },
        {
          id: "rt",
          type: "RICH_TEXT",
          text: { en: "![a](/api/images/img-10) and \\/api\\/images\\/img%2Denc" },
        },
        {
          id: "btns",
          type: "BUTTONS",
          buttons: [
            {
              label: { en: "Open /api/images/img-lbl" },
              href: "/api/images/img-href",
              style: "primary",
            },
          ],
        },
        {
          id: "cols",
          type: "COLUMNS",
          columns: [
            [
              { id: "col-img", type: "IMAGE", imageId: "img-nested" },
              { id: "col-empty", type: "IMAGE", imageId: "" },
            ],
          ],
        },
      ]).sort(),
    ).toEqual([
      "img-10",
      "img-cap",
      "img-enc",
      "img-href",
      "img-lbl",
      "img-nested",
      "img-top",
    ]);
  });

  it("acquires canonical locks in order for home.setLayout and home.reorderSections (#1381, #1382)", async () => {
    const order: string[] = [];
    vi.mocked(lockUsernameNamespace).mockImplementation(async () => {
      order.push("identity:username-namespace");
    });
    vi.mocked(lockEntity).mockImplementation(async (_tx, key) => {
      order.push(key);
    });
    mocks.queryRaw.mockImplementation(async () => {
      order.push("user:FOR SHARE");
      return [{ id: "head-1" }];
    });

    await makeCaller().setLayout({ owner: "landing", blocks: [] });
    expect(order).toEqual([
      "identity:username-namespace",
      "translation:destinations",
      "user:FOR SHARE",
      "home:images",
      "home:layout:landing",
    ]);

    order.length = 0;
    await makeCaller().reorderSections({ ids: ["s1"] });
    expect(order).toEqual([
      "identity:username-namespace",
      "user:FOR SHARE",
      "home:sections",
    ]);
  });
});
