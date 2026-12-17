import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import superjson from "superjson";

vi.mock("~/server/auth", () => ({ auth: async () => null }));

import { ABOUT_PAGE_SLUG } from "~/lib/about-content";
import {
  isReservedPageSlug,
  reservedPageSlugMessage,
  slugify,
  uniquePageSlug,
} from "./slugs";
import {
  approvalRequestReferencesImage,
  homeContentReferencesImage,
  jsonReferencesImage,
  textReferencesImageUrl,
  translationDraftReferencesImage,
} from "~/server/api/routers/home";
import type { TransactionDb } from "~/server/transactions";

function makeSlugTx(
  existingSections: Array<{ id: string; slug: string }> = [],
  existingPages: Array<{ id: string; slug: string }> = [],
): TransactionDb {
  return {
    landingSection: {
      findFirst: async ({
        where,
      }: {
        where: { slug: string; id?: { not: string } };
      }) =>
        existingSections.find(
          (row) => row.slug === where.slug && row.id !== where.id?.not,
        ) ?? null,
    },
    customPage: {
      findFirst: async ({
        where,
      }: {
        where: { slug: string; id?: { not: string } };
      }) =>
        existingPages.find(
          (row) => row.slug === where.slug && row.id !== where.id?.not,
        ) ?? null,
    },
  } as unknown as TransactionDb;
}

describe("CMS page slug reservation and generation (#1262)", () => {
  it("treats faq as always reserved and about as reserved unless allowAboutSlug is set", () => {
    expect(isReservedPageSlug("faq")).toBe(true);
    expect(isReservedPageSlug("FAQ")).toBe(true);
    expect(isReservedPageSlug("  Faq  ")).toBe(true);
    expect(isReservedPageSlug("faq", { allowAboutSlug: true })).toBe(true);

    expect(isReservedPageSlug(ABOUT_PAGE_SLUG)).toBe(true);
    expect(isReservedPageSlug("ABOUT")).toBe(true);
    expect(isReservedPageSlug("  About ")).toBe(true);
    expect(isReservedPageSlug(ABOUT_PAGE_SLUG, { allowAboutSlug: true })).toBe(
      false,
    );
    expect(isReservedPageSlug("ABOUT", { allowAboutSlug: true })).toBe(false);

    expect(isReservedPageSlug("faq-2")).toBe(false);
    expect(isReservedPageSlug("about-2")).toBe(false);
    expect(isReservedPageSlug("about-us")).toBe(false);
  });

  it("formats clear user-facing reserved slug messages", () => {
    expect(reservedPageSlugMessage("faq")).toContain('"faq"');
    expect(reservedPageSlugMessage("about")).toContain('"about"');
    expect(reservedPageSlugMessage("ABOUT")).toContain('"about"');
  });

  it("skips reserved slugs in uniquePageSlug and normalizes case", async () => {
    const emptyTx = makeSlugTx();
    expect(await uniquePageSlug(emptyTx, "faq")).toBe("faq-2");
    expect(await uniquePageSlug(emptyTx, "FAQ")).toBe("faq-2");
    expect(await uniquePageSlug(emptyTx, "about")).toBe("about-2");
    expect(await uniquePageSlug(emptyTx, "About")).toBe("about-2");
    expect(await uniquePageSlug(emptyTx, slugify("  About! "))).toBe("about-2");
    expect(await uniquePageSlug(emptyTx, slugify("FAQ?"))).toBe("faq-2");

    // Existing collisions advance past -2 cleanly.
    const takenTx = makeSlugTx(
      [{ id: "sec-1", slug: "faq-2" }],
      [{ id: "page-1", slug: "about-2" }],
    );
    expect(await uniquePageSlug(takenTx, "faq")).toBe("faq-3");
    expect(await uniquePageSlug(takenTx, "about")).toBe("about-3");

    // Existing custom About page may retain "about" when allowAboutSlug is true.
    const aboutTx = makeSlugTx([], [{ id: "about-page", slug: "about" }]);
    expect(
      await uniquePageSlug(aboutTx, "about", {
        pageId: "about-page",
        allowAboutSlug: true,
      }),
    ).toBe("about");
    // Even with allowAboutSlug, "faq" stays forbidden.
    expect(
      await uniquePageSlug(aboutTx, "faq", {
        pageId: "about-page",
        allowAboutSlug: true,
      }),
    ).toBe("faq-2");
  });

  it("property: uniquePageSlug never emits reserved slugs or collides with existing rows", async () => {
    const slugWordArb = fc.oneof(
      fc.constantFrom("faq", "FAQ", "about", "About", "about-2", "faq-2"),
      fc.stringMatching(/^[a-z0-9]{1,12}(-[a-z0-9]{1,12}){0,2}$/),
    );
    await fc.assert(
      fc.asyncProperty(
        slugWordArb,
        fc.array(slugWordArb, { maxLength: 6 }),
        fc.array(slugWordArb, { maxLength: 6 }),
        fc.boolean(),
        async (base, sectionSlugs, pageSlugs, allowAboutSlug) => {
          const tx = makeSlugTx(
            sectionSlugs.map((slug, idx) => ({
              id: `s-${idx}`,
              slug: slug.toLowerCase(),
            })),
            pageSlugs.map((slug, idx) => ({
              id: `p-${idx}`,
              slug: slug.toLowerCase(),
            })),
          );
          const result = await uniquePageSlug(tx, base, { allowAboutSlug });
          expect(result.length).toBeGreaterThan(0);
          expect(result.length).toBeLessThanOrEqual(60);
          expect(result).toMatch(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
          expect(result).not.toBe("faq");
          if (!allowAboutSlug) {
            expect(result).not.toBe("about");
          }
          expect(sectionSlugs.map((s) => s.toLowerCase())).not.toContain(
            result,
          );
          expect(pageSlugs.map((s) => s.toLowerCase())).not.toContain(result);
        },
      ),
      { numRuns: 50 },
    );
  });
});

describe("CMS image reference matching (#1263)", () => {
  it("matches /api/images/<id> with exact ID boundaries and query/fragment/escaped forms", () => {
    expect(textReferencesImageUrl("![a](/api/images/img-1)", "img-1")).toBe(
      true,
    );
    expect(
      textReferencesImageUrl("![a](/api/images/img-1?v=2#top)", "img-1"),
    ).toBe(true);
    expect(
      textReferencesImageUrl('{"src":"\\/api\\/images\\/img-1"}', "img-1"),
    ).toBe(true);
    expect(
      textReferencesImageUrl("https://site.edu/api/images/img-1", "img-1"),
    ).toBe(true);

    // Prefix collisions must NOT false-match.
    expect(textReferencesImageUrl("![a](/api/images/img-10)", "img-1")).toBe(
      false,
    );
    expect(
      textReferencesImageUrl("![a](/api/images/img-1_copy)", "img-1"),
    ).toBe(false);
    expect(textReferencesImageUrl("![a](/api/images/img-1-b)", "img-1")).toBe(
      false,
    );
  });

  it("checks HomeContent image slots exactly without prefix collisions", () => {
    expect(homeContentReferencesImage("heroImageId", "img-1", "img-1")).toBe(
      true,
    );
    expect(homeContentReferencesImage("heroImage", "img-1", "img-1")).toBe(
      true,
    );
    expect(homeContentReferencesImage("heroImageId", " img-1 ", "img-1")).toBe(
      true,
    );
    expect(homeContentReferencesImage("heroImageId", "img-10", "img-1")).toBe(
      false,
    );
    expect(
      homeContentReferencesImage("intro", "See ![x](/api/images/img-1)", "img-1"),
    ).toBe(true);
    expect(
      homeContentReferencesImage("intro", "See img-1 in plain text", "img-1"),
    ).toBe(false);
  });

  it("checks nested block JSON, TranslationDraft, and ApprovalRequest payloads cleanly", () => {
    const blocks = [
      {
        id: "col-1",
        type: "COLUMNS",
        columns: [[{ id: "i-1", type: "IMAGE", imageId: "img-10" }]],
      },
    ];
    expect(jsonReferencesImage(blocks, "img-10")).toBe(true);
    expect(jsonReferencesImage(blocks, "img-1")).toBe(false);

    expect(
      translationDraftReferencesImage(
        "home.setContent",
        {
          key: "heroImageId",
          locale: "en",
          value: "img-1",
          _destinationBaseline: { version: 1, fingerprint: "abc" },
        },
        "img-1",
      ),
    ).toBe(true);
    expect(
      translationDraftReferencesImage(
        "home.setNewsTranslation",
        {
          postId: "p1",
          locale: "en",
          title: "News",
          body: "![pic](/api/images/img-1)",
        },
        "img-1",
      ),
    ).toBe(true);

    // ApprovalRequest: SuperJSON-wrapped setLayout matches; deleteImage never self-blocks.
    expect(
      approvalRequestReferencesImage(
        "home.setLayout",
        superjson.serialize({
          owner: "landing",
          blocks: [{ id: "b1", type: "IMAGE", imageId: "img-1" }],
        }),
        "img-1",
      ),
    ).toBe(true);
    expect(
      approvalRequestReferencesImage(
        "admin.upsertPolicy",
        superjson.serialize({
          slug: "tutor-policy",
          locale: "en",
          title: "Policy",
          body: "![pic](/api/images/img-1?w=400)",
        }),
        "img-1",
      ),
    ).toBe(true);
    expect(
      approvalRequestReferencesImage(
        "home.deleteImage",
        superjson.serialize({ id: "img-1" }),
        "img-1",
      ),
    ).toBe(false);
  });
});
