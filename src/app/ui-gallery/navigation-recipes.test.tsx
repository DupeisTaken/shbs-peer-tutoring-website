/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import en from "../../../messages/en.json";
import zh from "../../../messages/zh.json";
import { BrandingProvider } from "~/app/_components/branding-provider";
import { resolveBranding } from "~/lib/branding-config";
import { NavigationRecipes } from "./navigation-recipes";

beforeEach(() => {
  vi.spyOn(window, "scrollBy").mockImplementation(() => undefined);
  vi.spyOn(window, "scrollTo").mockImplementation(() => undefined);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it.each(["en", "zh"] as const)(
  "renders BrandMark, skip link, section links and step heading focus in %s",
  (locale) => {
    const messages = locale === "zh" ? zh : en;
    const { container } = render(
      <NextIntlClientProvider
        locale={locale}
        timeZone="Asia/Shanghai"
        messages={messages}
      >
        <BrandingProvider branding={resolveBranding({})}>
          <NavigationRecipes locale={locale} />
        </BrandingProvider>
      </NextIntlClientProvider>,
    );

    const skipLink = screen.getByRole("link", {
      name: locale === "zh" ? "跳到主要内容" : "Skip to main content",
    });
    expect(skipLink.getAttribute("href")).toBe("#ui-gallery-main");
    expect(skipLink.className).toContain("skip-link");
    const brandMark = container.querySelector<HTMLImageElement>(
      "header [data-brand-mark] img",
    );
    expect(brandMark?.getAttribute("src")).toBe("/icon.png");
    expect(brandMark?.getAttribute("alt")).toBe("");

    const themeButton = screen.getByRole("button", {
      name: locale === "zh" ? "示例主题" : "Example theme",
    });
    const section = themeButton.closest("section")!;
    expect(section.dataset.theme).toBeUndefined();
    fireEvent.click(themeButton);
    expect(section.dataset.theme).toBe("emerald");

    const currentLink = screen.getByRole("link", {
      name: locale === "zh" ? "组件展示" : "UI gallery",
    });
    expect(currentLink.getAttribute("aria-current")).toBe("page");

    // Circular ? HelpLink renders inside both the public header and workspace preview.
    const helpLinks = screen.getAllByRole("link", {
      name: locale === "zh" ? "帮助中心" : "Help Center",
    });
    expect(helpLinks.length).toBeGreaterThanOrEqual(2);
    expect(helpLinks[0]!.className).toContain("rounded-full");

    // Signed-in WorkspaceSwitcher showcase renders authorized workspace links.
    const switcherNav = screen.getByRole("navigation", {
      name:
        locale === "zh"
          ? "切换工作区（示例）"
          : "Switch workspace (example)",
    });
    expect(
      within(switcherNav).getByRole("link", {
        name: locale === "zh" ? "管理区" : "Management",
      }),
    ).toBeTruthy();

    const contentsNav = screen.getByRole("navigation", {
      name: locale === "zh" ? "目录示例" : "Contents Example",
    });
    expect(within(contentsNav).queryAllByRole("link")).toHaveLength(0);
    const walkthroughButton = within(contentsNav).getByRole("button", {
      name: locale === "zh" ? "操作步骤" : "Walkthrough",
    });
    fireEvent.click(walkthroughButton);
    expect(walkthroughButton.getAttribute("aria-current")).toBe("location");
    expect(document.activeElement).toBe(
      document.getElementById("ui-gallery-contents-steps"),
    );
    expect(window.location.hash).toBe("");

    fireEvent.click(
      screen.getByRole("button", {
        name: locale === "zh" ? "下一步（示例）" : "Next step (example)",
      }),
    );
    expect(document.activeElement).toBe(
      screen.getByRole("heading", { name: messages.registrationFlow.verifyTitle }),
    );
  },
);
