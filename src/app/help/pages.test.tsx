// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import { APP_TITLE } from "~/server/branding";
import type * as ScreenshotsModule from "~/lib/help/screenshots";
import type { HelpArticle, HelpAudience } from "~/lib/help/types";
import HelpPage, { generateMetadata as generateHelpIndexMetadata } from "./page";
import HelpArticlePage, {
  generateMetadata as generateHelpArticleMetadata,
} from "./[slug]/page";
import HelpDownloadsPage, {
  generateMetadata as generateHelpDownloadsMetadata,
} from "~/app/(admin)/admin/help/page";
import { helpCopy } from "./copy";

const mock = vi.hoisted(() => {
  const t = (value: string) => ({ en: value, zh: value });
  const makeArticle = (
    slug: string,
    audience: HelpAudience,
    title: string,
    zhTitle = title,
  ): HelpArticle => ({
    slug,
    audience,
    title: { en: title, zh: zhTitle },
    summary: t(`Summary for ${title}`),
    route: "/signin",
    prerequisites: [t("A synthetic prerequisite")],
    steps: [
      {
        title: t("A synthetic step"),
        body: t(`Body available to ${audience}`),
        screenshot: `capture-${slug}`,
      },
    ],
    expected: t("Saved result"),
    explanation: [t("How the result works")],
    troubleshooting: [
      {
        problem: t("A recoverable problem"),
        solution: t("A recovery direction"),
      },
    ],
    related: ["head-only"],
    sources: ["synthetic.ts"],
    covers: ["synthetic action"],
  });
  return {
    locale: "en",
    access: {
      audiences: ["public"] as HelpAudience[],
      downloadableAudiences: ["public"] as HelpAudience[],
      canDownload: false,
    },
    screenshot: vi.fn(),
    connection: vi.fn(async () => undefined),
    articles: [
      makeArticle(
        "getting-started",
        "public",
        "Public starting guide",
        "公开入门指南",
      ),
      makeArticle("tutor-only", "tutor", "Tutoring training", "辅导培训指南"),
      makeArticle("staff-tasks", "staff", "Staff training", "工作人员指南"),
      makeArticle("admin-tasks", "admin", "Administrator training", "管理员指南"),
      makeArticle("head-only", "head", "Head authority training", "负责人权限指南"),
    ],
  };
});
vi.mock("next/server", () => ({ connection: mock.connection }));
vi.mock("next-intl/server", () => ({ getLocale: async () => mock.locale }));
vi.mock("next/navigation", () => ({
  notFound: () => {
    throw new Error("NOT_FOUND");
  },
}));
vi.mock("~/server/help/access", () => ({
  getHelpAccess: async () => mock.access,
}));
vi.mock("~/lib/help/catalogue", () => ({
  helpArticles: mock.articles,
  helpAudiences: ["public", "tutor", "staff", "admin", "head"],
  helpAudienceTitles: {
    public: { en: "Visitors", zh: "访客" },
    tutor: { en: "Tutoring training", zh: "辅导培训" },
    staff: { en: "Staff training", zh: "工作人员培训" },
    admin: { en: "Administrator training", zh: "管理员培训" },
    head: { en: "Head authority training", zh: "负责人培训" },
  },
}));
vi.mock("~/lib/help/screenshots", async (importOriginal) => ({
  ...(await importOriginal<typeof ScreenshotsModule>()),
  getHelpScreenshot: mock.screenshot,
  helpCaptureInfo: {
    sourceRevision: "synthetic-revision",
    capturedAt: "2026-11-15T16:00:00Z",
    baseUrl: "http://127.0.0.1:3017",
  },
}));

beforeEach(() => {
  vi.clearAllMocks();
  mock.locale = "en";
  mock.access = {
    audiences: ["public"],
    downloadableAudiences: ["public"],
    canDownload: false,
  };
  for (const article of mock.articles) {
    delete article.requiresPrivateLink;
    delete article.externalAction;
    article.route = "/signin";
  }
});
afterEach(cleanup);

it.each(["en", "zh"])(
  "links an external task directly in the %s guide",
  async (locale) => {
    mock.locale = locale;
    const article = mock.articles[0]!;
    article.route = "/help";
    article.externalAction = {
      href: "https://github.com/example/project/issues/new?template=bug.yml",
      label: { en: "Open bug report form", zh: "打开缺陷报告表单" },
    };
    render(
      await HelpArticlePage({ params: Promise.resolve({ slug: article.slug }) }),
    );
    const link = screen.getByRole("link", {
      name: article.externalAction.label[locale as "en" | "zh"],
    });
    expect(link.getAttribute("href")).toBe(article.externalAction.href);
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toBe("noopener noreferrer");
    expect(
      screen.queryByRole("link", {
        name: helpCopy[locale as "en" | "zh"].openPage,
      }),
    ).toBeNull();
  },
);

it("filters forbidden articles before serializing catalogue props or audience shortcuts", async () => {
  const page = await HelpPage();
  // Inspect serialized data props, excluding framework component identities
  // (Next's Link export contains a circular self-reference in the test runtime).
  const serialized = JSON.stringify(page, (key, value: unknown) =>
    key === "type" || key === "_owner" ? undefined : value,
  );
  expect(serialized).toContain("Public starting guide");
  expect(serialized).not.toContain("Head authority training");
  expect(serialized).not.toContain("Body available to tutor");
  expect(serialized).not.toContain("Body available to public");
  expect(serialized).not.toContain("A recovery direction");
  expect(serialized).not.toContain("searchText");
  expect(serialized).not.toContain("synthetic.ts");
  expect(serialized).not.toContain("访客");
  render(page);
  expect(screen.getByRole("heading", { name: "Help Center" })).toBeTruthy();
  expect(screen.getByRole("status").textContent).toBe("1 of 1 guides found");
  expect(
    screen.getByRole("link", { name: "Sign in" }).getAttribute("href"),
  ).toBe("/signin?callbackUrl=%2Fhelp");
  expect(
    screen.queryByRole("button", { name: "Tutoring training" }),
  ).toBeNull();
  // Visitors can jump to and download the cross-role Account Setup guide and
  // the public PDF handbook, never private editions.
  expect(
    screen.getByRole("link", { name: "PDF Handbooks" }).getAttribute("href"),
  ).toBe("#handbooks");
  expect(
    screen.getByRole("heading", { name: "Account Setup & Program Conventions" }),
  ).toBeTruthy();
  const enLinks = screen
    .getAllByRole("link", { name: "Download PDF · English" })
    .map((link) => link.getAttribute("href"));
  expect(enLinks).toEqual([
    "/api/help/pdf/account-setup?locale=en",
    "/api/help/pdf/public?locale=en",
  ]);
  const zhLinks = screen
    .getAllByRole("link", { name: "Download PDF · 中文" })
    .map((link) => link.getAttribute("href"));
  expect(zhLinks).toEqual([
    "/api/help/pdf/account-setup?locale=zh",
    "/api/help/pdf/public?locale=zh",
  ]);
  expect(
    screen.queryByRole("heading", { name: "Tutoring training" }),
  ).toBeNull();
});

it.each(["tutor-only", "head-only", "missing-article"])(
  "rejects direct unavailable article %s before rendering screenshot metadata or content",
  async (slug) => {
    await expect(
      HelpArticlePage({ params: Promise.resolve({ slug }) }),
    ).rejects.toThrow("NOT_FOUND");
    expect(mock.screenshot).not.toHaveBeenCalled();
  },
);

it("renders authorized steps, named recovery directions and only accessible related links", async () => {
  mock.access.audiences = ["public", "account", "student", "tutor"];
  render(
    await HelpArticlePage({ params: Promise.resolve({ slug: "tutor-only" }) }),
  );
  expect(
    screen.getByRole("heading", { name: "Tutoring training" }),
  ).toBeTruthy();
  expect(screen.getByText("Body available to tutor")).toBeTruthy();
  expect(screen.getByText("A recovery direction")).toBeTruthy();
  expect(
    screen.queryByRole("link", { name: "Head authority training" }),
  ).toBeNull();
  expect(mock.screenshot).toHaveBeenCalledWith("capture-tutor-only", "en");

  // Guide Contents sidebar uses in-page jump buttons instead of hash links so
  // clicking sections never mutates the URL or browser Back history.
  const contentsNav = screen.getByRole("navigation", {
    name: helpCopy.en.contents,
  });
  expect(within(contentsNav).queryAllByRole("link")).toHaveLength(0);
  const contentsButtons = within(
    within(contentsNav).getByRole("list"),
  ).getAllByRole("button");
  expect(contentsButtons).toHaveLength(5);
  for (const button of contentsButtons) {
    const id = button.getAttribute("data-section-target")!;
    expect(document.getElementById(id)?.textContent).toContain(
      button.textContent,
    );
  }
});

it("uses an explicit English reading language for other interface locales", async () => {
  mock.locale = "de";
  render(await HelpPage());
  expect(screen.getByRole("main").getAttribute("lang")).toBe("en");
  expect(
    screen.getByText(
      "This guide is shown in English. English and Chinese editions are currently available.",
    ),
  ).toBeTruthy();
});

it.each([
  ["en", "/request-appeal"],
  ["zh", "/request-appeal"],
  ["en", "/"],
  ["zh", "/"],
] as const)(
  "directs the %s reader to the emailed capability instead of the bare %s route",
  async (locale, route) => {
    mock.locale = locale;
    const article = mock.articles[0]!;
    article.requiresPrivateLink = true;
    article.route = route;
    render(
      await HelpArticlePage({
        params: Promise.resolve({ slug: article.slug }),
      }),
    );
    expect(screen.getByText(helpCopy[locale].privateLinkHint)).toBeTruthy();
    expect(
      screen.queryByRole("link", { name: helpCopy[locale].openPage }),
    ).toBeNull();
    expect(
      screen
        .getAllByRole("link")
        .some((link) => link.getAttribute("href") === route),
    ).toBe(false);
    expect(screen.getByText("Body available to public")).toBeTruthy();
  },
);

it("retains the working page CTA for an ordinary guide", async () => {
  render(
    await HelpArticlePage({
      params: Promise.resolve({ slug: "getting-started" }),
    }),
  );
  expect(
    screen.getByRole("link", { name: "Open this page" }).getAttribute("href"),
  ).toBe("/signin");
  expect(screen.queryByText(helpCopy.en.privateLinkHint)).toBeNull();
});

it("offers staff participant PDFs without granting participant guide access or admin/Head editions", async () => {
  mock.access = {
    audiences: [
      "public",
      "account",
      "student",
      "observer",
      "staff",
      "translator",
    ],
    downloadableAudiences: [
      "public",
      "account",
      "student",
      "tutor",
      "crew",
      "observer",
      "staff",
      "translator",
    ],
    canDownload: true,
  };
  render(await HelpDownloadsPage());
  expect(
    screen.getByRole("heading", { name: "Account Setup & Program Conventions" }),
  ).toBeTruthy();
  expect(
    screen.getByRole("heading", { name: "Tutoring training" }),
  ).toBeTruthy();
  expect(
    screen
      .getAllByRole("link", { name: "Download PDF · English" })
      .some(
        (link) =>
          link.getAttribute("href") === "/api/help/pdf/account-setup?locale=en",
      ),
  ).toBe(true);
  expect(
    screen.queryByRole("heading", { name: "Administrator training" }),
  ).toBeNull();
  expect(
    screen.queryByRole("heading", { name: "Head authority training" }),
  ).toBeNull();
});

it("keeps the Head handbook out of Admin downloads and rejects non-staff download pages", async () => {
  mock.access = {
    audiences: [
      "public",
      "account",
      "student",
      "observer",
      "staff",
      "admin",
      "translator",
    ],
    downloadableAudiences: [
      "public",
      "account",
      "student",
      "tutor",
      "crew",
      "observer",
      "staff",
      "admin",
      "translator",
    ],
    canDownload: true,
  };
  render(await HelpDownloadsPage());
  expect(
    screen.getByRole("heading", { name: "Administrator training" }),
  ).toBeTruthy();
  expect(
    screen.queryByRole("heading", { name: "Head authority training" }),
  ).toBeNull();
  mock.access.canDownload = false;
  await expect(HelpDownloadsPage()).rejects.toThrow("NOT_FOUND");
});

it("includes the Head edition only when the current allowlist contains Head authority", async () => {
  mock.access = {
    audiences: [
      "public",
      "account",
      "student",
      "observer",
      "staff",
      "admin",
      "head",
      "translator",
    ],
    downloadableAudiences: [
      "public",
      "account",
      "student",
      "tutor",
      "crew",
      "observer",
      "staff",
      "admin",
      "head",
      "translator",
    ],
    canDownload: true,
  };
  render(await HelpDownloadsPage());
  expect(
    screen.getByRole("heading", { name: "Head authority training" }),
  ).toBeTruthy();
  expect(
    screen
      .getAllByRole("link", { name: "Download PDF · 中文" })
      .some(
        (link) => link.getAttribute("href") === "/api/help/pdf/head?locale=zh",
      ),
  ).toBe(true);
});

it.each([
  ["en", "Help Center"],
  ["zh", "帮助中心"],
  ["de", "Help Center"],
] as const)(
  "generates localized runtime-branded metadata for /help in %s",
  async (locale, expectedHeading) => {
    mock.locale = locale;
    const meta = await generateHelpIndexMetadata();
    expect(mock.connection).toHaveBeenCalledTimes(1);
    expect(meta.title).toBe(`${expectedHeading} · ${APP_TITLE}`);
    expect(meta.title).not.toBe(APP_TITLE);
  },
);

it.each([
  ["en", "Public starting guide", "Help Center"],
  ["zh", "公开入门指南", "帮助中心"],
  ["de", "Public starting guide", "Help Center"],
] as const)(
  "generates localized runtime-branded metadata for an authorized Help article in %s",
  async (locale, articleTitle, helpTitle) => {
    mock.locale = locale;
    const meta = await generateHelpArticleMetadata({
      params: Promise.resolve({ slug: "getting-started" }),
    });
    expect(mock.connection).toHaveBeenCalledTimes(1);
    expect(meta.title).toBe(`${articleTitle} · ${helpTitle} · ${APP_TITLE}`);
  },
);

it.each(["en", "zh"] as const)(
  "generates localized metadata for role-restricted Help articles only when authorized in %s",
  async (locale) => {
    mock.locale = locale;
    const deniedTutor = await generateHelpArticleMetadata({
      params: Promise.resolve({ slug: "tutor-only" }),
    });
    const deniedHead = await generateHelpArticleMetadata({
      params: Promise.resolve({ slug: "head-only" }),
    });
    const missing = await generateHelpArticleMetadata({
      params: Promise.resolve({ slug: "missing-article" }),
    });
    const fallbackTitle = `${helpCopy[locale].title} · ${APP_TITLE}`;
    expect(deniedTutor.title).toBe(fallbackTitle);
    expect(deniedHead.title).toBe(fallbackTitle);
    expect(missing.title).toBe(fallbackTitle);
    expect(typeof deniedTutor.title === "string" ? deniedTutor.title : "").not.toMatch(
      /Tutoring training|辅导培训指南/,
    );
    expect(typeof deniedHead.title === "string" ? deniedHead.title : "").not.toMatch(
      /Head authority training|负责人权限指南/,
    );

    mock.access.audiences = ["public", "account", "tutor"];
    const allowedTutor = await generateHelpArticleMetadata({
      params: Promise.resolve({ slug: "tutor-only" }),
    });
    const expectedTutorTitle =
      locale === "zh" ? "辅导培训指南" : "Tutoring training";
    expect(allowedTutor.title).toBe(
      `${expectedTutorTitle} · ${helpCopy[locale].title} · ${APP_TITLE}`,
    );
  },
);

it.each([
  ["en", "PDF Handbooks"],
  ["zh", "PDF 操作手册"],
  ["de", "PDF Handbooks"],
] as const)(
  "generates localized runtime-branded metadata for /admin/help only when authorized in %s",
  async (locale, downloadsTitle) => {
    mock.locale = locale;
    mock.access.canDownload = false;
    const denied = await generateHelpDownloadsMetadata();
    expect(denied.title).toBe(APP_TITLE);
    expect(typeof denied.title === "string" ? denied.title : "").not.toContain(
      downloadsTitle,
    );

    mock.access.canDownload = true;
    const allowed = await generateHelpDownloadsMetadata();
    expect(allowed.title).toBe(`${downloadsTitle} · ${APP_TITLE}`);
    expect(mock.connection).toHaveBeenCalledTimes(2);
  },
);
