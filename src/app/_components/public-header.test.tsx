// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import Link from "next/link";
import { afterEach, expect, it, vi } from "vitest";
import { PublicHeader, PublicHeaderFrame } from "./public-header";
import { BrandingProvider } from "./branding-provider";
import { resolveBranding } from "~/lib/branding-config";
import { Markdown } from "./markdown";
import NotFound from "../not-found";
import en from "../../../messages/en.json";
import zh from "../../../messages/zh.json";
const state = vi.hoisted(() => ({ locale: "en" }));
vi.mock("./help-link", () => ({
  HelpLink: () => <Link href="/help">Help Center</Link>,
}));
vi.mock("./language-switcher", () => ({
  LanguageSwitcher: ({ compactAtDesktop }: { compactAtDesktop: boolean }) => (
    <select aria-label="Language" data-compact={compactAtDesktop}>
      <option>English</option>
    </select>
  ),
}));
vi.mock("./theme-switcher", () => ({
  ThemeSwitcher: ({ compactAtDesktop }: { compactAtDesktop: boolean }) => (
    <button data-compact={compactAtDesktop}>Theme</button>
  ),
}));
vi.mock("next-intl/server", () => ({
  getTranslations: async () => (key: string) => {
    let value: unknown = state.locale === "zh" ? zh : en;
    for (const part of key.split("."))
      value = (value as Record<string, unknown>)[part];
    return value;
  },
}));
afterEach(cleanup);
it("renders one set of compact utilities with a wrapping configured brand", () => {
  render(
    <BrandingProvider
      branding={resolveBranding({
        APP_TITLE: "Long translated programme title",
      })}
    >
      <PublicHeader navigation={<a href="/signup">Apply</a>} />
    </BrandingProvider>,
  );
  const brandLink = screen.getByRole("link", {
    name: "Long translated programme title",
  });
  expect(brandLink.getAttribute("href")).toBe("/");
  expect(
    brandLink.querySelector('span[translate="no"]')?.textContent,
  ).toBe("Long translated programme title");
  expect(
    brandLink
      .querySelector<HTMLImageElement>("[data-brand-mark] img")
      ?.getAttribute("src"),
  ).toBe("/icon.png");
  expect(screen.getAllByRole("combobox", { name: "Language" })).toHaveLength(1);
  expect(screen.getAllByRole("button", { name: "Theme" })).toHaveLength(1);
  expect(
    screen.getByRole("link", { name: "Help Center" }).getAttribute("href"),
  ).toBe("/help");
  expect(screen.getByRole("combobox").getAttribute("data-compact")).toBe(
    "true",
  );
  expect(screen.getByRole("banner").hasAttribute("data-sticky-header")).toBe(
    true,
  );
  // Mobile row 1 centers the brand + logo; desktop dissolves into the left-aligned bar.
  expect(brandLink.parentElement!.className).toContain("justify-center");
  expect(brandLink.parentElement!.className).toContain("lg:contents");
});

it.each([
  { label: "Program Home trailing menu", trailingAction: <button>Sign In & Join</button> },
  { label: "standalone public page", trailingAction: undefined },
])(
  "centers the logo + program title on mobile row 1 for $label while preserving desktop row order",
  ({ trailingAction }) => {
    const { container } = render(
      <BrandingProvider
        branding={resolveBranding({
          APP_TITLE: "SHBS Peer Tutoring",
        })}
      >
        <PublicHeader trailingAction={trailingAction} />
      </BrandingProvider>,
    );
    const brandLink = screen.getByRole("link", { name: "SHBS Peer Tutoring" });
    expect(brandLink.parentElement!.className).toContain("justify-center");
    expect(brandLink.parentElement!.className).toContain("lg:contents");

    const controls = [
      ...container.querySelectorAll("header a, header button, header select"),
    ];
    const helpIdx = controls.indexOf(
      screen.getByRole("link", { name: "Help Center" }),
    );
    const themeIdx = controls.indexOf(
      screen.getByRole("button", { name: "Theme" }),
    );
    const langIdx = controls.indexOf(
      screen.getByRole("combobox", { name: "Language" }),
    );
    expect(helpIdx).toBeGreaterThan(0);
    expect(themeIdx).toBeGreaterThan(helpIdx);
    expect(langIdx).toBeGreaterThan(themeIdx);
    if (trailingAction) {
      const actionIdx = controls.indexOf(
        screen.getByRole("button", { name: "Sign In & Join" }),
      );
      expect(actionIdx).toBeGreaterThan(langIdx);
    }
    expect(screen.queryByRole("button", { name: "Go back" })).toBeNull();
  },
);

it("unifies < [Logo] Title on desktop while keeping the symmetric circular back button on mobile when showBack is true", () => {
  const { container } = render(
    <BrandingProvider
      branding={resolveBranding({
        APP_TITLE: "SHBS Peer Tutoring",
      })}
    >
      <PublicHeader showBack title="Signup Forms" />
    </BrandingProvider>,
  );

  const backButton = screen.getByRole("button", { name: "Go back" });
  const brandLink = screen.getByRole("link", { name: /Signup Forms/ });
  const mobileBackSlot = backButton.parentElement!;
  const row1 = mobileBackSlot.parentElement!;
  expect(mobileBackSlot.className).toContain("lg:hidden");
  expect(row1.className).toContain(
    "grid-cols-[2.75rem_minmax(0,1fr)_2.75rem]",
  );
  expect(row1.className).toContain("lg:contents");
  expect(brandLink.className).toContain("lg:-ms-2");
  expect(brandLink.className).toContain("lg:py-1.5");
  expect(brandLink.className).toContain("lg:rounded-xl");
  expect(brandLink.querySelector("svg")).toBeTruthy();
  // Desktop-only sr-only Back context on the lockup; localized route title does NOT get translate="no".
  expect(
    brandLink.querySelector("span.sr-only.hidden.lg\\:inline")?.textContent,
  ).toContain("Go back");
  expect(brandLink.querySelector('[translate="no"]')).toBeNull();
  expect(brandLink.innerHTML).toContain(
    "motion-safe:group-hover/brand:-translate-x-0.5",
  );

  const controls = [
    ...container.querySelectorAll("header a, header button, header select"),
  ];
  expect(controls.indexOf(backButton)).toBe(0);
  expect(controls.indexOf(brandLink)).toBe(1);
});

it("triggers onDesktopBack on normal desktop clicks while preserving modified new-tab clicks", () => {
  const onDesktopBack = vi.fn();
  const originalMatchMedia = window.matchMedia;
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: query === "(min-width: 1024px)",
    media: query,
    onchange: null,
    addListener: vi.fn(),
    removeListener: vi.fn(),
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    dispatchEvent: vi.fn(),
  }));

  try {
    render(
      <PublicHeaderFrame
        title="About"
        back={<button type="button">Go back</button>}
        onDesktopBack={onDesktopBack}
        language={<select aria-label="Language" />}
        theme={<button type="button">Theme</button>}
      />,
    );

    const brandLink = screen.getByRole("link", { name: /About/ });
    fireEvent.click(brandLink, { ctrlKey: true });
    expect(onDesktopBack).not.toHaveBeenCalled();

    fireEvent.click(brandLink);
    expect(onDesktopBack).toHaveBeenCalledTimes(1);
  } finally {
    window.matchMedia = originalMatchMedia;
  }
});
it.each(["en", "zh"])(
  "provides localized branded not-found recovery with one page heading (%s)",
  async (locale) => {
    state.locale = locale;
    const copy = locale === "en" ? en : zh;
    render(await NotFound());
    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
    expect(screen.getByRole("heading", { level: 1 }).textContent).toBe(
      copy.pageRecovery.title,
    );
    expect(screen.queryByRole("link", { name: copy.common.backToMain })).toBeNull();
    expect(
      screen
        .getByRole("link", { name: copy.workflows.home })
        .getAttribute("href"),
    ).toBe("/");
    expect(
      document.querySelector("header a[href='/']")?.getAttribute("title"),
    ).toBe(copy.common.backToMain);
    expect(
      screen
        .getByRole("link", { name: copy.auth.register.done.signIn })
        .getAttribute("href"),
    ).toBe("/signin");
    expect(screen.getByText(copy.pageRecovery.body)).toBeTruthy();
  },
);
it("applies WorkspaceHeaderFrame scroll-padding-top only when sticky is true", () => {
  const rect = vi
    .spyOn(HTMLElement.prototype, "getBoundingClientRect")
    .mockImplementation(function (this: HTMLElement) {
      return this.tagName === "HEADER"
        ? new DOMRect(0, 0, 1280, 64)
        : new DOMRect(0, 0, 0, 0);
    });
  try {
    const view = render(
      <BrandingProvider branding={resolveBranding({})}>
        <PublicHeader sticky />
      </BrandingProvider>,
    );
    expect(document.documentElement.style.scrollPaddingTop).toBe("72px");

    view.rerender(
      <BrandingProvider branding={resolveBranding({})}>
        <PublicHeader sticky={false} />
      </BrandingProvider>,
    );
    expect(document.documentElement.style.scrollPaddingTop).toBe("");
    expect(screen.getByRole("banner").hasAttribute("data-sticky-header")).toBe(
      false,
    );
  } finally {
    rect.mockRestore();
    document.documentElement.style.removeProperty("scroll-padding-top");
  }
});

it("keeps embedded markdown titles below the owning page H1", () => {
  render(
    <>
      <h1>Policy page</h1>
      <Markdown>{"# Document title\n\nPolicy text"}</Markdown>
    </>,
  );
  expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
  expect(
    screen.getByRole("heading", { level: 2, name: "Document title" }),
  ).toBeTruthy();
});
