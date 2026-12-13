// @vitest-environment jsdom
import fs from "node:fs";
import path from "node:path";
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WorkspaceHeaderFrame } from "./workspace-header-frame";
import { PublicHeader } from "./public-header";
import { PublicFormPage } from "./public-form-page";
import RouteError from "../error";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: vi.fn(), back: vi.fn(), refresh: vi.fn() }),
  usePathname: () => "/tutee-signup",
}));
vi.mock("next-intl", () => ({
  useLocale: () => "en",
  useTranslations: () => (key: string) => key,
}));
const brandingMock = vi.hoisted(() => ({
  shouldThrow: false,
}));

vi.mock("./branding-provider", () => ({
  useBranding: () => {
    if (brandingMock.shouldThrow) {
      throw new Error("branding unavailable");
    }
    return {
      APP_TITLE: "SHBS Peer Tutoring",
      logoUrl: null,
    };
  },
}));
vi.mock("./help-link", () => ({
  HelpLink: () => <span>Help</span>,
}));
vi.mock("./theme-switcher", () => ({
  ThemeSwitcher: () => <button type="button">Theme</button>,
}));
vi.mock("./language-switcher", () => ({
  LanguageSwitcher: () => <button type="button">Language</button>,
}));
vi.mock("./header-menu", () => ({
  HeaderMenu: ({ label }: { label: string }) => (
    <button type="button">{label}</button>
  ),
}));
vi.mock("./back-button", () => ({
  BackButton: () => <button type="button">Back</button>,
  useBackNavigation: () => vi.fn(),
}));

afterEach(cleanup);

describe("print styles and app chrome headers (#1024)", () => {
  it("does not hide bare <header> elements in @media print while hiding aside and .no-print", () => {
    const cssPath = path.resolve(process.cwd(), "src/styles/globals.css");
    const css = fs.readFileSync(cssPath, "utf8");

    // Extract the top-level @media print block that hides app chrome.
    const printBlockStart = css.lastIndexOf("@media print {");
    expect(printBlockStart).toBeGreaterThan(-1);
    const printSection = css.slice(printBlockStart);

    // Must hide aside and .no-print with display: none !important.
    expect(printSection).toMatch(
      /aside,\s*\.no-print\s*\{\s*display:\s*none\s*!important;\s*\}/,
    );
    // Must NOT contain a bare `header` selector hiding every <header> in the document.
    expect(printSection).not.toMatch(/(^|[,{\s])header\s*[,{]/m);
  });

  it("marks WorkspaceHeaderFrame and non-sticky PublicHeader app chrome headers with no-print", () => {
    const { container, unmount } = render(
      <WorkspaceHeaderFrame>
        <div>Workspace bar</div>
      </WorkspaceHeaderFrame>,
    );
    const stickyHeader = container.querySelector("header");
    expect(stickyHeader).not.toBeNull();
    expect(stickyHeader?.classList.contains("no-print")).toBe(true);
    unmount();

    const nonSticky = render(<PublicHeader sticky={false} />);
    const nonStickyHeader = nonSticky.container.querySelector("header");
    expect(nonStickyHeader).not.toBeNull();
    expect(nonStickyHeader?.classList.contains("no-print")).toBe(true);
    nonSticky.unmount();

    const stickyPublic = render(<PublicHeader sticky />);
    const stickyPublicHeader = stickyPublic.container.querySelector("header");
    expect(stickyPublicHeader).not.toBeNull();
    expect(stickyPublicHeader?.classList.contains("no-print")).toBe(true);
  });

  it("preserves content <header> elements wrapping page <h1> titles without no-print", () => {
    const { container } = render(
      <PublicFormPage
        header={<header className="no-print">App chrome</header>}
        title="Tutee Signup"
        description="Sign up for peer tutoring."
      >
        <div>Form body</div>
      </PublicFormPage>,
    );

    const heading = screen.getByRole("heading", {
      level: 1,
      name: "Tutee Signup",
    });
    const contentHeader = heading.closest("header");
    expect(contentHeader).not.toBeNull();
    expect(contentHeader?.classList.contains("no-print")).toBe(false);

    const main = container.querySelector("main");
    expect(main?.contains(contentHeader)).toBe(true);
  });

  it("marks RouteError header chrome (both PublicHeader and minimalHeader fallback) with no-print", () => {
    const { container, unmount } = render(
      <RouteError error={new Error("Boom")} reset={vi.fn()} />,
    );
    const header = container.querySelector("header");
    expect(header).not.toBeNull();
    expect(header?.classList.contains("no-print")).toBe(true);
    unmount();

    // Force PublicHeader to throw so ErrorHeaderBoundary renders minimalHeader.
    const consoleError = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    try {
      brandingMock.shouldThrow = true;
      const fallbackView = render(
        <RouteError error={new Error("Boom")} reset={vi.fn()} />,
      );
      const fallbackHeader = fallbackView.container.querySelector("header");
      expect(fallbackHeader).not.toBeNull();
      expect(fallbackHeader?.classList.contains("no-print")).toBe(true);
    } finally {
      brandingMock.shouldThrow = false;
      consoleError.mockRestore();
    }
  });
});
