/** @vitest-environment jsdom */
import { cleanup, render, screen } from "@testing-library/react";
import { createTranslator } from "next-intl";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { isSafeImageId } from "~/lib/page-blocks";
import zh from "../../../messages/zh.json";

const state: {
  locale: string;
  overrides: Record<string, string>;
  layout: Array<Record<string, unknown>>;
  sections: Array<Record<string, unknown>>;
  news: Array<Record<string, unknown>>;
} = vi.hoisted(() => ({
  locale: "zh",
  overrides: {},
  layout: [
    { id: "blk-sections", type: "SECTIONS" },
    { id: "blk-news", type: "NEWS" },
  ],
  sections: [
    {
      id: "sec-en",
      title: "English Fallback Section",
      body: "English section body",
      locale: "en",
      openByDefault: true,
      mode: "INLINE",
      slug: null,
      published: false,
    },
    {
      id: "sec-zh",
      title: "中文章节",
      body: "中文章节正文",
      locale: "zh",
      openByDefault: true,
      mode: "INLINE",
      slug: null,
      published: true,
    },
  ],
  news: [
    {
      id: "news-en",
      title: "English Fallback News",
      body: "English news body",
      locale: "en",
      date: "2026-04-15T10:00:00.000Z",
      pinned: false,
      published: false,
    },
    {
      id: "news-zh",
      title: "中文新闻",
      body: "中文新闻正文",
      locale: "zh",
      date: "2026-04-16T10:00:00.000Z",
      pinned: false,
      published: true,
    },
  ],
}));

vi.mock("~/server/db", () => ({ db: {} }));
vi.mock("next-intl/server", () => ({
  getLocale: async () => state.locale,
  getTimeZone: async () => "Asia/Shanghai",
  getTranslations: async (namespace: "landing" | "common" | "helpNav") =>
    createTranslator({
      locale: state.locale,
      messages: zh,
      namespace,
    }),
}));
vi.mock("~/server/program/features", () => ({
  getFeatures: async () => ({ CREW: true, VIEWER_SIGNUP: true }),
}));
vi.mock("~/server/home/content", () => ({
  getHomeOverrides: async () => state.overrides,
  applyHomeVars: (value: string) => value,
}));
vi.mock("~/server/home/blocks", () => ({
  isSafeImageId: (id: string) => isSafeImageId(id),
  getLandingLayout: async () => state.layout,
}));
vi.mock("~/server/home/pages", () => ({
  getNavPages: async () => [],
}));
vi.mock("~/server/home/sections", () => ({
  getLandingSections: async () => state.sections,
}));
vi.mock("~/server/home/news", () => ({
  getLandingNews: async () => state.news,
}));
vi.mock("~/app/_components/public-header", () => ({
  PublicHeader: () => <header />,
}));
vi.mock("~/app/_components/header-menu", () => ({
  HeaderMenu: () => null,
  HeaderMenuGroup: ({ children }: { children: ReactNode }) => <>{children}</>,
}));
vi.mock("~/app/_components/server-markdown", () => ({
  ServerMarkdown: ({ children }: { children: string }) => <p>{children}</p>,
}));

import { LandingView } from "./landing-view";

afterEach(cleanup);

describe("LandingView fallback lang attributes (#1060)", () => {
  it("sets lang='en' on English-fallback inline sections and news items under zh while preserving UI chrome locale", async () => {
    render(await LandingView({ preview: true }));

    // Fallback inline section title + body get lang="en".
    expect(screen.getByText("English Fallback Section").getAttribute("lang")).toBe(
      "en",
    );
    expect(
      screen.getByText("English section body").parentElement?.getAttribute("lang"),
    ).toBe("en");

    // Exact zh section omits lang.
    expect(screen.getByText("中文章节").getAttribute("lang")).toBeNull();
    expect(
      screen.getByText("中文章节正文").parentElement?.getAttribute("lang"),
    ).toBeNull();

    // Fallback news heading + body get lang="en", while news section heading, draft badge, and time stay in zh.
    const enNewsHeading = screen.getByRole("heading", {
      level: 3,
      name: "English Fallback News",
    });
    expect(enNewsHeading.getAttribute("lang")).toBe("en");
    expect(
      screen.getByText("English news body").parentElement?.getAttribute("lang"),
    ).toBe("en");

    const newsSectionHeading = screen.getByRole("heading", {
      level: 2,
      name: zh.landing.news.title,
    });
    expect(newsSectionHeading.getAttribute("lang")).toBeNull();

    const draftBadges = screen.getAllByText(zh.landing.preview.draftBadge);
    expect(draftBadges.length).toBeGreaterThanOrEqual(2);
    for (const badge of draftBadges) {
      expect(badge.closest("[lang='en']")).toBeNull();
    }

    const times = document.querySelectorAll("time");
    expect(times.length).toBe(2);
    for (const timeEl of times) {
      expect(timeEl.closest("[lang='en']")).toBeNull();
    }

    // Exact zh news omits lang.
    const zhNewsHeading = screen.getByRole("heading", {
      level: 3,
      name: "中文新闻",
    });
    expect(zhNewsHeading.getAttribute("lang")).toBeNull();
    expect(
      screen.getByText("中文新闻正文").parentElement?.getAttribute("lang"),
    ).toBeNull();
  });

  it("marks hero image fetchPriority=high decoding=async and below-the-fold CMS images loading=lazy", async () => {
    state.overrides = { heroImageId: "hero-photo-1" };
    state.layout = [
      { id: "blk-hero", type: "HERO" },
      {
        id: "blk-img",
        type: "IMAGE",
        imageId: "below-photo-2",
        caption: { zh: "下方图片" },
      },
    ];
    try {
      const { container } = render(await LandingView({ preview: false }));
      const heroImg = container.querySelector('img[src="/api/images/hero-photo-1"]')!;
      expect(heroImg).toBeTruthy();
      expect(heroImg.getAttribute("fetchpriority")).toBe("high");
      expect(heroImg.getAttribute("decoding")).toBe("async");
      expect(heroImg.getAttribute("loading")).toBeNull();

      const belowImg = container.querySelector('img[src="/api/images/below-photo-2"]')!;
      expect(belowImg).toBeTruthy();
      expect(belowImg.getAttribute("loading")).toBe("lazy");
      expect(belowImg.getAttribute("decoding")).toBe("async");
    } finally {
      state.overrides = {};
      state.layout = [
        { id: "blk-sections", type: "SECTIONS" },
        { id: "blk-news", type: "NEWS" },
      ];
    }
  });

  it("keeps leading images eager on hero-less landing pages (including after empty SECTIONS/NEWS and empty column leaves)", async () => {
    const savedSections = state.sections;
    const savedNews = state.news;
    state.sections = [];
    state.news = [];
    try {
      // 1. Hero-less layout with empty SECTIONS + empty NEWS before a leading IMAGE block.
      state.layout = [
        { id: "empty-sec", type: "SECTIONS" },
        { id: "empty-news", type: "NEWS" },
        {
          id: "lead-img",
          type: "IMAGE",
          imageId: "lead-landing-photo",
          caption: { zh: "主图" },
        },
        {
          id: "second-img",
          type: "IMAGE",
          imageId: "second-landing-photo",
          caption: { zh: "次图" },
        },
      ];
      const first = render(await LandingView({ preview: false }));
      const leadImg = first.container.querySelector(
        'img[src="/api/images/lead-landing-photo"]',
      )!;
      expect(leadImg.getAttribute("loading")).toBeNull();
      expect(leadImg.getAttribute("fetchpriority")).toBe("high");
      expect(leadImg.getAttribute("decoding")).toBe("async");

      const secondImg = first.container.querySelector(
        'img[src="/api/images/second-landing-photo"]',
      )!;
      expect(secondImg.getAttribute("loading")).toBe("lazy");
      expect(secondImg.getAttribute("fetchpriority")).toBeNull();
      first.unmount();

      // 2. Hero-less layout starting with COLUMNS whose first column has an empty text leaf before an image.
      state.layout = [
        { id: "empty-sec", type: "SECTIONS" },
        {
          id: "lead-cols",
          type: "COLUMNS",
          columns: [
            [
              { id: "blank-text", type: "RICH_TEXT", text: { zh: "  " } },
              {
                id: "col-lead-img",
                type: "IMAGE",
                imageId: "col-lead-photo",
                caption: { zh: "分栏主图" },
              },
              {
                id: "col-second-img",
                type: "IMAGE",
                imageId: "col-second-photo",
                caption: { zh: "分栏次图" },
              },
            ],
          ],
        },
      ];
      const second = render(await LandingView({ preview: false }));
      const colLead = second.container.querySelector(
        'img[src="/api/images/col-lead-photo"]',
      )!;
      expect(colLead.getAttribute("loading")).toBeNull();
      expect(colLead.getAttribute("fetchpriority")).toBe("high");
      expect(colLead.getAttribute("decoding")).toBe("async");

      const colSecond = second.container.querySelector(
        'img[src="/api/images/col-second-photo"]',
      )!;
      expect(colSecond.getAttribute("loading")).toBe("lazy");
      expect(colSecond.getAttribute("fetchpriority")).toBeNull();
    } finally {
      state.sections = savedSections;
      state.news = savedNews;
      state.layout = [
        { id: "blk-sections", type: "SECTIONS" },
        { id: "blk-news", type: "NEWS" },
      ];
    }
  });

  it("guards heroImageId with isSafeImageId and encodes safe IDs in the hero img src", async () => {
    state.layout = [{ id: "blk-hero", type: "HERO" }];
    try {
      state.overrides = { heroImageId: "../evil/path?x=1" };
      render(await LandingView({ preview: false }));
      expect(document.querySelector("img")).toBeNull();
      cleanup();

      state.overrides = { heroImageId: "hero_img-42" };
      render(await LandingView({ preview: false }));
      const img = document.querySelector("img");
      expect(img).not.toBeNull();
      expect(img?.getAttribute("src")).toBe("/api/images/hero_img-42");
    } finally {
      state.overrides = {};
      state.layout = [
        { id: "blk-sections", type: "SECTIONS" },
        { id: "blk-news", type: "NEWS" },
      ];
    }
  });
});
