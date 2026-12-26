// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import AboutPage, { generateMetadata } from "./page";
import { isLocale, LOCALES } from "~/i18n/config";
import {
  buildStarterAboutBlocks,
  buildStarterAboutTitle,
  getAboutContent,
} from "~/lib/about-content";
import { layoutSchema, type Block } from "~/lib/page-blocks";
import type { SignedInLinkMap } from "~/lib/signed-in-landing-links";
import type * as PageBlocksModule from "~/app/_components/page-blocks";

const mocks = vi.hoisted(() => ({
  locale: "en",
  supportEmail: "",
  headEmail: null as string | null,
  stats: { totalSessions: 128, totalMinutesTutored: 5760 },
  features: { CREW: true, VIEWER_SIGNUP: true },
  custom: null as {
    title: string;
    titleLocale: string | undefined;
    blocks: Block[];
    isPreview: boolean;
  } | null,
  authorize: { ok: false },
  getSignedInLandingLinks: vi.fn<() => Promise<SignedInLinkMap | undefined>>(),
}));

vi.mock("next-intl/server", () => ({
  getLocale: async () => mocks.locale,
  getTranslations: async () => (key: string) => key,
}));
vi.mock("~/server/db", () => ({ db: {} }));
vi.mock("~/server/program/features", () => ({
  getFeatures: async () => mocks.features,
}));
vi.mock("~/server/home/about", () => ({
  getAboutLiveStats: async () => mocks.stats,
  getCurrentHeadEmail: async () => mocks.headEmail,
  getCustomAboutRender: async (
    _db: unknown,
    _locale: string,
    opts: { allowPreview: boolean },
  ) => {
    if (!mocks.custom) return null;
    if (mocks.custom.isPreview && !opts.allowPreview) return null;
    return mocks.custom;
  },
}));
vi.mock("~/server/home/images", () => ({
  authorizeHomeEditor: async () => mocks.authorize,
}));
vi.mock("~/server/branding", () => ({
  APP_TITLE: "SHBS Peer Tutoring",
  ORG_NAME: "SHBS Peer Tutoring",
  get SUPPORT_EMAIL() {
    return mocks.supportEmail;
  },
}));
vi.mock("~/app/_components/signed-in-workspace-header", () => ({
  getSignedInWorkspaceHeader: async () => null,
  getSignedInLandingLinks: mocks.getSignedInLandingLinks,
}));
vi.mock("~/app/_components/language-switcher", () => ({
  LanguageSwitcher: () => <select aria-label="Language" />,
}));
vi.mock("~/app/_components/theme-switcher", () => ({
  ThemeSwitcher: () => <button>Theme</button>,
}));
vi.mock("~/app/_components/page-blocks", async (importOriginal) => {
  const actual = await importOriginal<typeof PageBlocksModule>();
  return {
    ...actual,
    PageBlocks: (props: Parameters<typeof actual.PageBlocks>[0]) => (
      <div
        data-testid="custom-about-blocks"
        data-count={props.blocks.length}
        lang={props.locale}
      >
        <actual.PageBlocks {...props} />
      </div>
    ),
  };
});

afterEach(() => {
  cleanup();
  mocks.locale = "en";
  mocks.supportEmail = "";
  mocks.headEmail = null;
  mocks.stats = { totalSessions: 128, totalMinutesTutored: 5760 };
  mocks.features = { CREW: true, VIEWER_SIGNUP: true };
  mocks.custom = null;
  mocks.authorize = { ok: false };
  mocks.getSignedInLandingLinks.mockReset().mockResolvedValue(undefined);
});

it.each([...LOCALES, "custom"])(
  "renders the dedicated localized About page with aligned anchors and single full school name for %s",
  async (locale) => {
    mocks.locale = locale;
    mocks.headEmail = "head@shbs.example";
    const content = getAboutContent(locale);
    const formatter = new Intl.NumberFormat(content.lang);
    render(await AboutPage());

    const article = screen.getByRole("article", { name: content.title });
    expect(article.lang).toBe(isLocale(locale) ? locale : "en");
    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe(
      content.title,
    );

    // Every in-page TOC control resolves to a section containing the heading without hash links.
    const tocNav = screen.getByRole("navigation", { name: content.contentsLabel });
    expect(within(tocNav).queryAllByRole("link")).toHaveLength(0);
    const tocButtons = within(within(tocNav).getByRole("list")).getAllByRole(
      "button",
    );
    expect(tocButtons).toHaveLength(5);
    for (const button of tocButtons) {
      const id = button.getAttribute("data-section-target")!;
      expect(document.getElementById(id)?.textContent).toContain(
        button.textContent,
      );
    }

    // Spell out the full school name only once across the rendered article.
    const fullName =
      locale === "zh"
        ? "上海青浦区宏润博源高级中学"
        : "Shanghai Hongrun Boyuan School";
    const matches = (article.textContent ?? "").match(
      new RegExp(fullName, "g"),
    );
    expect(matches).toHaveLength(1);

    // Counting-only live stats (total sessions held + total minutes tutored).
    expect(screen.getByTestId("about-stat-sessions").textContent).toBe(
      formatter.format(128),
    );
    expect(screen.getByTestId("about-stat-minutes").textContent).toBe(
      formatter.format(5760),
    );

    // Header uses the Program Information / About location title with a compact back button and no redundant text return link.
    expect(screen.getByRole("button", { name: "Go back" })).toBeTruthy();
    expect(
      screen
        .getByRole("link", {
          name: (accessibleName) =>
            accessibleName === content.headerTitle ||
            accessibleName.endsWith(`:${content.headerTitle}`) ||
            accessibleName.endsWith(`: ${content.headerTitle}`),
        })
        .getAttribute("href"),
    ).toBe("/");
    expect(screen.queryByRole("link", { name: "backToMain" })).toBeNull();

    // Current Head login email attached to the Management Team card.
    expect(
      screen.getByRole("link", { name: "head@shbs.example" }).getAttribute("href"),
    ).toBe("mailto:head@shbs.example");

    expect(await generateMetadata()).toMatchObject({
      title: `${content.headerTitle} | SHBS Peer Tutoring`,
    });
  },
);

it("falls back to SUPPORT_EMAIL and neutral contact text without empty mailto links", async () => {
  mocks.headEmail = null;
  mocks.supportEmail = "";
  render(await AboutPage());
  expect(
    screen.getByText(getAboutContent("en").team.headContactFallback),
  ).toBeTruthy();
  expect(document.querySelector('a[href^="mailto:"]')).toBeNull();

  cleanup();
  mocks.supportEmail = "support@shbs.example";
  render(await AboutPage());
  expect(
    screen
      .getByRole("link", { name: "support@shbs.example" })
      .getAttribute("href"),
  ).toBe("mailto:support@shbs.example");
});

it("hides Crew and Viewer links when their optional modules are disabled", async () => {
  mocks.features = { CREW: false, VIEWER_SIGNUP: false };
  render(await AboutPage());
  expect(screen.queryByRole("link", { name: "Join the Crew" })).toBeNull();
  expect(screen.queryByRole("link", { name: "Follow the Program" })).toBeNull();
});

it("renders the custom editor-authored About page when enabled and gates unpublished preview to editors", async () => {
  mocks.custom = {
    title: "Custom About Title",
    titleLocale: "en",
    blocks: buildStarterAboutBlocks(),
    isPreview: false,
  };
  render(await AboutPage());
  expect(screen.getByRole("heading", { level: 1 }).textContent).toBe(
    "Custom About Title",
  );
  expect(screen.getByTestId("custom-about-blocks")).toBeTruthy();
  expect(screen.queryByTestId("about-stat-sessions")).toBeNull();

  // Unpublished custom draft stays hidden from non-editors even with ?preview=custom.
  cleanup();
  mocks.custom = {
    title: "Draft About",
    titleLocale: "en",
    blocks: buildStarterAboutBlocks(),
    isPreview: true,
  };
  mocks.authorize = { ok: false };
  render(await AboutPage({ searchParams: Promise.resolve({ preview: "custom" }) }));
  expect(screen.queryByTestId("custom-about-blocks")).toBeNull();
  expect(screen.getByTestId("about-stat-sessions")).toBeTruthy();

  // Authorized editors can preview the unpublished custom alternative.
  cleanup();
  mocks.authorize = { ok: true };
  render(await AboutPage({ searchParams: Promise.resolve({ preview: "custom" }) }));
  expect(screen.getByTestId("custom-about-blocks")).toBeTruthy();
  expect(
    screen
      .getByRole("link", { name: "preview.ribbon.back" })
      .getAttribute("href"),
  ).toBe("/admin/landing?view=pages");
});

it("keeps translated section anchors aligned and starter blocks valid across all bundled locales", () => {
  const en = getAboutContent("en");
  const zh = getAboutContent("zh");
  const ids = (c: typeof en) => [
    c.story.id,
    c.howItWorks.id,
    c.team.id,
    c.audiences.id,
    c.getInvolved.id,
  ];
  expect(new Set(ids(en)).size).toBe(5);
  for (const locale of LOCALES) {
    const content = getAboutContent(locale);
    expect(content.lang).toBe(locale);
    expect(ids(content)).toEqual(ids(en));
    expect(content.team.roles.map((r) => r.id)).toEqual(
      en.team.roles.map((r) => r.id),
    );
    if (locale !== "en") {
      expect(content.navTitle).not.toBe(en.navTitle);
      expect(content.headerTitle).not.toBe(en.headerTitle);
      expect(content.introduction).not.toBe(en.introduction);
    }
  }
  expect(JSON.stringify(zh)).not.toContain("SHBS");
  expect(zh.title).toContain("宏润博源");
  const starterTitles = buildStarterAboutTitle();
  for (const locale of LOCALES) {
    expect(starterTitles[locale]).toBe(getAboutContent(locale).title);
  }
  expect(layoutSchema.safeParse(buildStarterAboutBlocks()).success).toBe(true);
});

it("passes signedInLinks to PageBlocks on live custom /about and omits them in draft preview and built-in mode (#1057)", async () => {
  mocks.getSignedInLandingLinks.mockResolvedValue({
    byPath: {
      "/tutee": { href: "/student", label: "Enter Tutee Page" },
      "/tutor": { href: "/dashboard", label: "Enter Tutor Page" },
    },
  });

  // Live custom About rewrites signup CTAs to workspace links.
  mocks.custom = {
    title: "Custom About Live",
    titleLocale: "en",
    blocks: buildStarterAboutBlocks(),
    isPreview: false,
  };
  render(await AboutPage());
  expect(mocks.getSignedInLandingLinks).toHaveBeenCalledTimes(1);
  expect(
    screen
      .getByRole("link", { name: "Enter Tutee Page" })
      .getAttribute("href"),
  ).toBe("/student");
  expect(
    screen
      .getByRole("link", { name: "Enter Tutor Page" })
      .getAttribute("href"),
  ).toBe("/dashboard");
  expect(document.querySelector('a[href="/tutee"]')).toBeNull();
  expect(document.querySelector('a[href="/tutor"]')).toBeNull();

  // Draft preview omits signedInLinks so editors see raw public visitor links.
  cleanup();
  mocks.getSignedInLandingLinks.mockClear();
  mocks.custom = {
    title: "Custom About Draft",
    titleLocale: "en",
    blocks: buildStarterAboutBlocks(),
    isPreview: true,
  };
  mocks.authorize = { ok: true };
  render(
    await AboutPage({ searchParams: Promise.resolve({ preview: "custom" }) }),
  );
  expect(mocks.getSignedInLandingLinks).not.toHaveBeenCalled();
  expect(document.querySelector('a[href="/tutee"]')).toBeTruthy();
  expect(document.querySelector('a[href="/tutor"]')).toBeTruthy();
  expect(screen.queryByRole("link", { name: "Enter Tutee Page" })).toBeNull();

  // Built-in About skips getSignedInLandingLinks.
  cleanup();
  mocks.getSignedInLandingLinks.mockClear();
  mocks.custom = null;
  render(await AboutPage());
  expect(mocks.getSignedInLandingLinks).not.toHaveBeenCalled();
});
