import { beforeEach, describe, expect, it, vi } from "vitest";
import type { db as DbClient } from "~/server/db";
import { invalidateHomeCache } from "./cache";
import { getLandingSections, getSectionBySlug } from "./sections";

beforeEach(() => {
  invalidateHomeCache();
});

describe("home sections translation locale resolution (#1060)", () => {
  it("preserves exact, English-fallback, and first-row fallback locales in getLandingSections", async () => {
    const findMany = vi.fn().mockResolvedValue([
      {
        id: "sec-zh",
        published: true,
        openByDefault: false,
        mode: "INLINE",
        slug: null,
        translations: [
          { locale: "en", title: "EN Title", body: "EN Body" },
          { locale: "zh", title: "中文标题", body: "中文正文" },
        ],
      },
      {
        id: "sec-fallback",
        published: true,
        openByDefault: true,
        mode: "PAGE",
        slug: "fallback-page",
        translations: [
          { locale: "en", title: "Fallback EN", body: "Fallback Body" },
        ],
      },
      {
        id: "sec-first-row",
        published: true,
        openByDefault: false,
        mode: "INLINE",
        slug: null,
        translations: [
          { locale: "fr", title: "Titre FR", body: "Texte FR" },
        ],
      },
      {
        id: "sec-empty",
        published: true,
        openByDefault: false,
        mode: "INLINE",
        slug: null,
        translations: [],
      },
    ]);
    const mockDb = {
      landingSection: { findMany },
    } as unknown as typeof DbClient;

    const sections = await getLandingSections(mockDb, "zh");

    expect(sections).toEqual([
      {
        id: "sec-zh",
        title: "中文标题",
        body: "中文正文",
        locale: "zh",
        openByDefault: false,
        mode: "INLINE",
        slug: null,
        published: true,
      },
      {
        id: "sec-fallback",
        title: "Fallback EN",
        body: "Fallback Body",
        locale: "en",
        openByDefault: true,
        mode: "PAGE",
        slug: "fallback-page",
        published: true,
      },
      {
        id: "sec-first-row",
        title: "Titre FR",
        body: "Texte FR",
        locale: "fr",
        openByDefault: false,
        mode: "INLINE",
        slug: null,
        published: true,
      },
    ]);
  });

  it("preserves resolved translation locale in getSectionBySlug and rejects non-PAGE sections", async () => {
    const findUnique = vi
      .fn()
      .mockResolvedValueOnce({
        published: true,
        mode: "PAGE",
        translations: [
          { locale: "en", title: "EN Page", body: "EN Body" },
        ],
      })
      .mockResolvedValueOnce({
        published: true,
        mode: "PAGE",
        translations: [
          { locale: "en", title: "EN Page", body: "EN Body" },
          { locale: "zh", title: "中文页", body: "中文内容" },
        ],
      })
      .mockResolvedValueOnce({
        published: true,
        mode: "INLINE",
        translations: [{ locale: "en", title: "Inline", body: "Body" }],
      });
    const mockDb = {
      landingSection: { findUnique },
    } as unknown as typeof DbClient;

    expect(await getSectionBySlug(mockDb, "fallback-slug", "zh")).toEqual({
      title: "EN Page",
      body: "EN Body",
      locale: "en",
      published: true,
    });
    expect(await getSectionBySlug(mockDb, "zh-slug", "zh")).toEqual({
      title: "中文页",
      body: "中文内容",
      locale: "zh",
      published: true,
    });
    expect(await getSectionBySlug(mockDb, "inline-slug", "zh")).toBeNull();
  });
});
