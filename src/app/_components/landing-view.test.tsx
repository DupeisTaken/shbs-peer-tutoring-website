/** @vitest-environment jsdom */
import { cleanup, render, screen } from "@testing-library/react";
import { createTranslator } from "next-intl";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import zh from "../../../messages/zh.json";

const state = vi.hoisted(() => ({
  locale: "zh",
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
  getHomeOverrides: async () => ({}),
  applyHomeVars: (value: string) => value,
}));
vi.mock("~/server/home/blocks", () => ({
  getLandingLayout: async () => [
    { id: "blk-sections", type: "SECTIONS" },
    { id: "blk-news", type: "NEWS" },
  ],
}));
vi.mock("~/server/home/pages", () => ({
  getNavPages: async () => [],
}));
vi.mock("~/server/home/sections", () => ({
  getLandingSections: async () => [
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
}));
vi.mock("~/server/home/news", () => ({
  getLandingNews: async () => [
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
});
