// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { LandingView } from "./landing-view";
import { isLocale, LOCALES } from "~/i18n/config";
import { getAboutContent } from "~/lib/about-content";
import { getPrivacyPolicy } from "~/lib/privacy-policy";

const mocks = vi.hoisted(() => {
  const overrides: Record<string, string> = {};
  return {
    locale: "en",
    timeZone: "Asia/Shanghai",
    features: { CREW: false, VIEWER_SIGNUP: false },
    overrides,
    blocks: [] as { id: string; type: "HERO" | "NEWS" }[],
    news: [] as {
      id: string;
      title: string;
      body: string;
      date: string | null;
      published: boolean;
    }[],
    navPages: [] as { slug: string; label: string; labelLocale: string }[],
  };
});
vi.mock("next-intl/server", () => ({
  getLocale: async () => mocks.locale,
  getTimeZone: async () => mocks.timeZone,
  getTranslations: async () => (key: string) => key,
}));
vi.mock("~/server/db", () => ({ db: {} }));
vi.mock("~/server/program/features", () => ({
  getFeatures: async () => mocks.features,
}));
vi.mock("~/server/home/content", () => ({
  getHomeOverrides: async () => mocks.overrides,
  applyHomeVars: (text: string) => text,
}));
vi.mock("~/server/home/news", () => ({
  getLandingNews: async () => mocks.news,
}));
vi.mock("~/server/home/sections", () => ({
  getLandingSections: async () => [],
}));
vi.mock("~/server/home/blocks", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    getLandingLayout: async () => mocks.blocks,
  };
});
vi.mock("~/server/home/pages", () => ({
  getNavPages: async () => mocks.navPages,
}));
vi.mock("~/app/_components/language-switcher", () => ({
  LanguageSwitcher: () => null,
}));
vi.mock("~/app/_components/theme-switcher", () => ({
  ThemeSwitcher: () => null,
}));
vi.mock("~/app/_components/landing-sections", () => ({
  LandingSections: () => null,
}));
vi.mock("~/app/_components/page-blocks", () => ({
  RichTextBlock: () => null,
  ImageBlock: () => null,
  ButtonsBlock: () => null,
  ColumnsBlock: () => null,
}));
afterEach(() => {
  cleanup();
  mocks.locale = "en";
  mocks.timeZone = "Asia/Shanghai";
  mocks.features = { CREW: false, VIEWER_SIGNUP: false };
  mocks.overrides = {};
  mocks.blocks = [];
  mocks.news = [];
  mocks.navPages = [];
});

it("carries each custom page label's language into the unified landing menu", async () => {
  mocks.locale = "zh";
  mocks.navPages = [
    {
      slug: "synthetic-english",
      label: "English navigation",
      labelLocale: "en",
    },
    { slug: "synthetic-chinese", label: "中文导航", labelLocale: "zh" },
  ];
  render(<div lang="zh">{await LandingView({})}</div>);
  const name = "nav.signInAndJoin";
  const trigger = screen.getByRole("button", { name });
  expect(trigger.closest("[lang]")?.getAttribute("lang")).toBe("zh");
  fireEvent.click(trigger);
  const menu = within(screen.getByRole("dialog", { name }));
  const english = menu.getByRole("link", { name: "English navigation" });
  expect(english.lang).toBe("en");
  expect(english.getAttribute("href")).toBe("/p/synthetic-english");
  expect(menu.getByRole("link", { name: "中文导航" }).lang).toBe("zh");
});

it.each([...LOCALES, "custom"])(
  "keeps the %s about and privacy links when landing content is empty without duplicating an about custom page",
  async (locale) => {
    mocks.locale = locale;
    const expectedLang = isLocale(locale) ? locale : "en";
    const aboutLabel = getAboutContent(locale).navTitle;
    const privacyLabel = getPrivacyPolicy(locale).title;
    mocks.navPages = [
      { slug: "about", label: "Duplicate seed about", labelLocale: "en" },
    ];
    render(await LandingView({}));
    const footer = within(screen.getByRole("contentinfo"));
    const footerAbout = footer.getByRole("link", { name: aboutLabel });
    expect(footerAbout.getAttribute("href")).toBe("/about");
    expect(footerAbout.lang).toBe(expectedLang);
    const footerPrivacy = footer.getByRole("link", { name: privacyLabel });
    expect(footerPrivacy.getAttribute("href")).toBe("/privacy");
    expect(footerPrivacy.lang).toBe(expectedLang);
    const menu = "nav.signInAndJoin";
    fireEvent.click(screen.getByRole("button", { name: menu }));
    const dialog = within(screen.getByRole("dialog", { name: menu }));
    const menuAbout = dialog.getByRole("link", { name: aboutLabel });
    expect(menuAbout.getAttribute("href")).toBe("/about");
    expect(menuAbout.lang).toBe(expectedLang);
    const menuPrivacy = dialog.getByRole("link", { name: privacyLabel });
    expect(menuPrivacy.getAttribute("href")).toBe("/privacy");
    expect(menuPrivacy.lang).toBe(expectedLang);
    expect(
      dialog.queryByRole("link", { name: "Duplicate seed about" }),
    ).toBeNull();
  },
);

it.each([0, 1, 2])(
  "keeps one page H1 with %s configured hero blocks",
  async (count) => {
    mocks.blocks = Array.from({ length: count }, (_, index) => ({
      id: `hero-${index}`,
      type: "HERO",
    }));
    render(await LandingView({}));
    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
  },
);

it.each([
  {
    timeZone: "Asia/Shanghai",
    date: "2026-11-20T16:30:00.000Z",
    expected: "Nov 21, 2026",
  },
  {
    timeZone: "America/Los_Angeles",
    date: "2026-11-22T07:30:00.000Z",
    expected: "Nov 21, 2026",
  },
])(
  "formats public Program News dates in the configured program timezone ($timeZone, #788)",
  async ({ timeZone, date, expected }) => {
    mocks.locale = "en";
    mocks.timeZone = timeZone;
    mocks.blocks = [{ id: "news-1", type: "NEWS" }];
    mocks.news = [
      {
        id: "post-1",
        title: "Fall Update",
        body: "Welcome back.",
        date,
        published: true,
      },
    ];
    render(await LandingView({}));
    expect(screen.getByText(expected)).toBeTruthy();
  },
);

it("replaces hero CTA links for signed-in roles on Program Home but leaves preview unchanged", async () => {
  mocks.blocks = [{ id: "hero-1", type: "HERO" }];
  const signedInLinks = {
    byPath: {
      "/tutee": { href: "/student", label: "Enter Tutee Page" },
      "/tutor": { href: "/dashboard", label: "Enter Tutor Page" },
    },
  };
  const { unmount } = render(
    await LandingView({
      signedInHeader: <header data-header="workspace" />,
      signedInLinks,
    }),
  );
  expect(
    screen.getByRole("link", { name: "Enter Tutee Page" }).getAttribute("href"),
  ).toBe("/student");
  expect(
    screen.getByRole("link", { name: "Enter Tutor Page" }).getAttribute("href"),
  ).toBe("/dashboard");
  unmount();

  render(await LandingView({ preview: true, signedInLinks }));
  expect(
    screen.getByRole("link", { name: "ctaPrimary" }).getAttribute("href"),
  ).toBe("/tutee");
  expect(
    screen.getByRole("link", { name: "ctaSecondary" }).getAttribute("href"),
  ).toBe("/tutor");
});

it("includes the viewer role background description under Follow the Program when viewer signup is enabled", async () => {
  mocks.features = { CREW: false, VIEWER_SIGNUP: true };
  render(await LandingView({}));
  const menuName = "nav.signInAndJoin";
  fireEvent.click(screen.getByRole("button", { name: menuName }));
  const menu = within(screen.getByRole("dialog", { name: menuName }));
  const link = menu.getByRole("link", { name: /nav\.viewerSignup/ });
  expect(link.getAttribute("href")).toBe("/viewer");
  expect(link.textContent).toContain("viewerSignupHelp");

  const allHrefs = menu
    .getAllByRole("link")
    .map((el) => el.getAttribute("href"));
  expect(allHrefs[0]).toBe("/tutee");
  expect(allHrefs[allHrefs.length - 1]).toBe("/signin");
});

it("renders hero participation buttons, Sign In, Program Information bar with fallback langs, and Viewer row", async () => {
  mocks.blocks = [{ id: "hero-1", type: "HERO" }];
  mocks.features = { CREW: true, VIEWER_SIGNUP: true };
  mocks.navPages = [
    { slug: "faq-guide", label: "FAQ Guide", labelLocale: "en" },
  ];
  render(await LandingView({}));

  const main = screen.getByRole("main");
  expect(
    within(main).getByRole("link", { name: "ctaPrimary" }).getAttribute("href"),
  ).toBe("/tutee");
  expect(
    within(main)
      .getByRole("link", { name: "ctaSecondary" })
      .getAttribute("href"),
  ).toBe("/tutor");
  expect(
    within(main)
      .getByRole("link", { name: "nav.becomeCrew" })
      .getAttribute("href"),
  ).toBe("/crew");
  expect(
    within(main)
      .getByRole("link", { name: "nav.teamSignin" })
      .getAttribute("href"),
  ).toBe("/signin");

  const infoNav = within(main).getByRole("navigation", {
    name: "nav.accessProgramInformation",
  });
  expect(within(infoNav).getByText("stage.programInfoLabel")).toBeTruthy();
  expect(
    within(infoNav)
      .getByRole("link", { name: "FAQ Guide" })
      .getAttribute("lang"),
  ).toBe("en");
  expect(
    within(infoNav).getByRole("link", { name: "title" }).getAttribute("href"),
  ).toBe("/help");
  expect(infoNav.querySelector('a[href="/privacy"]')).toBeTruthy();

  expect(
    within(main)
      .getByRole("link", { name: "nav.viewerSignup" })
      .getAttribute("href"),
  ).toBe("/viewer");
  expect(within(main).getByText("stage.viewerAudience")).toBeTruthy();
});

it("omits guest Sign In and Viewer row for signed-in accounts while promoting workspace links", async () => {
  mocks.blocks = [{ id: "hero-1", type: "HERO" }];
  mocks.features = { CREW: false, VIEWER_SIGNUP: true };
  const { unmount } = render(
    await LandingView({
      signedInHeader: <header data-header="workspace" />,
      signedInLinks: { byPath: {} },
    }),
  );

  const bareMain = screen.getByRole("main");
  expect(
    within(bareMain).queryByRole("link", { name: "nav.teamSignin" }),
  ).toBeNull();
  expect(
    within(bareMain).queryByRole("link", { name: "nav.viewerSignup" }),
  ).toBeNull();
  expect(
    within(bareMain)
      .getByRole("link", { name: "ctaPrimary" })
      .getAttribute("href"),
  ).toBe("/tutee");
  unmount();

  mocks.features = { CREW: true, VIEWER_SIGNUP: true };
  render(
    await LandingView({
      signedInHeader: <header data-header="workspace" />,
      signedInLinks: {
        byPath: {
          "/signin": { href: "/admin", label: "Enter Program Overview" },
        },
        viewer: true,
      },
    }),
  );
  const viewerMain = screen.getByRole("main");
  expect(
    within(viewerMain)
      .getByRole("link", { name: "Enter Program Overview" })
      .getAttribute("href"),
  ).toBe("/admin");
  expect(
    within(viewerMain).queryByRole("link", { name: "ctaPrimary" }),
  ).toBeNull();
  expect(
    within(viewerMain).queryByRole("link", { name: "ctaSecondary" }),
  ).toBeNull();
  expect(
    within(viewerMain).queryByRole("link", { name: "nav.becomeCrew" }),
  ).toBeNull();
  expect(
    within(viewerMain).queryByRole("link", { name: "nav.teamSignin" }),
  ).toBeNull();
  expect(
    within(viewerMain).queryByRole("link", { name: "nav.viewerSignup" }),
  ).toBeNull();
});

it("handles whitespace CTA overrides, heroImageId start alignment, preview stripping, and departed signed-in accounts", async () => {
  mocks.blocks = [{ id: "hero-1", type: "HERO" }];
  mocks.features = { CREW: true, VIEWER_SIGNUP: true };
  mocks.overrides = {
    ctaPrimary: "   ",
    ctaSecondary: "\t ",
    heroImageId: "hero-img-42",
  };
  const { container, unmount } = render(
    await LandingView({
      preview: true,
      signedInHeader: <header data-header="workspace" />,
      signedInLinks: {
        byPath: { "/signin": { href: "/admin", label: "Enter Admin Area" } },
      },
    }),
  );

  // Preview mode strips both signedInHeader and signedInLinks -> guest hero CTAs + fallback labels.
  expect(container.querySelector('[data-header="workspace"]')).toBeNull();
  const previewMain = screen.getByRole("main");
  expect(
    within(previewMain)
      .getByRole("link", { name: "ctaPrimary" })
      .getAttribute("href"),
  ).toBe("/tutee");
  expect(
    within(previewMain)
      .getByRole("link", { name: "ctaSecondary" })
      .getAttribute("href"),
  ).toBe("/tutor");
  expect(
    container.querySelector('img[src="/api/images/hero-img-42"]'),
  ).toBeTruthy();
  expect(container.querySelector(".justify-start")).toBeTruthy();
  unmount();

  // Departed signed-in account sees workspace links only, with zero join CTAs.
  mocks.overrides = {};
  render(
    await LandingView({
      signedInHeader: <header data-header="workspace" />,
      signedInLinks: {
        byPath: {
          "/signin": { href: "/admin", label: "Enter Program Overview" },
          "/tutee": { href: "/student", label: "Enter Tutee Page" },
        },
        departed: true,
      },
    }),
  );
  const departedMain = screen.getByRole("main");
  expect(
    within(departedMain)
      .getByRole("link", { name: "Enter Program Overview" })
      .getAttribute("href"),
  ).toBe("/admin");
  expect(
    within(departedMain)
      .getByRole("link", { name: "Enter Tutee Page" })
      .getAttribute("href"),
  ).toBe("/student");
  expect(
    within(departedMain).queryByRole("link", { name: "ctaPrimary" }),
  ).toBeNull();
  expect(
    within(departedMain).queryByRole("link", { name: "nav.becomeCrew" }),
  ).toBeNull();
});
