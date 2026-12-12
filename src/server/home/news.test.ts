import { beforeEach, describe, expect, it, vi } from "vitest";
import type { db as DbClient } from "~/server/db";
import { invalidateHomeCache } from "./cache";
import { getLandingNews } from "./news";

beforeEach(() => {
  invalidateHomeCache();
});

describe("home news translation locale resolution (#1060)", () => {
  it("preserves resolved translation locale (exact, en fallback, first-row fallback) and filters drafts", async () => {
    const publishedAt = new Date("2026-04-15T10:00:00.000Z");
    const findMany = vi.fn().mockResolvedValue([
      {
        id: "post-zh",
        status: "PUBLISHED",
        pinned: true,
        publishedAt,
        translations: [
          { locale: "en", title: "EN News", body: "EN Body" },
          { locale: "zh", title: "中文新闻", body: "中文内容" },
        ],
      },
      {
        id: "post-en-fallback",
        status: "DRAFT",
        pinned: false,
        publishedAt: null,
        translations: [
          { locale: "en", title: "English Only News", body: "English Body" },
        ],
      },
      {
        id: "post-fr-fallback",
        status: "PUBLISHED",
        pinned: false,
        publishedAt: null,
        translations: [
          { locale: "fr", title: "Nouvelles", body: "Corps" },
        ],
      },
      {
        id: "post-empty",
        status: "PUBLISHED",
        pinned: false,
        publishedAt: null,
        translations: [],
      },
    ]);
    const mockDb = {
      newsPost: { findMany },
    } as unknown as typeof DbClient;

    const items = await getLandingNews(mockDb, "zh", { includeDrafts: true });

    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { status: { in: ["PUBLISHED", "DRAFT"] } },
      }),
    );
    expect(items).toEqual([
      {
        id: "post-zh",
        title: "中文新闻",
        body: "中文内容",
        locale: "zh",
        date: publishedAt.toISOString(),
        pinned: true,
        published: true,
      },
      {
        id: "post-en-fallback",
        title: "English Only News",
        body: "English Body",
        locale: "en",
        date: null,
        pinned: false,
        published: false,
      },
      {
        id: "post-fr-fallback",
        title: "Nouvelles",
        body: "Corps",
        locale: "fr",
        date: null,
        pinned: false,
        published: true,
      },
    ]);
  });
});
