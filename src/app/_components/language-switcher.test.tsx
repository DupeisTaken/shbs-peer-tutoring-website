// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import en from "../../../messages/en.json";
import { EnabledLanguagesProvider } from "./intl-provider";
import { LanguageSwitcher } from "./language-switcher";

const mocks = vi.hoisted(() => ({
  refresh: vi.fn(),
  setLocale: vi.fn(async (_locale: string) => undefined),
  closeHeaderMenu: vi.fn(),
}));

vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: mocks.refresh }),
}));
vi.mock("~/app/_actions/locale", () => ({
  setLocale: (locale: string) => mocks.setLocale(locale),
}));
vi.mock("~/app/_components/header-menu", () => ({
  useHeaderMenuClose: () => mocks.closeHeaderMenu,
}));

beforeEach(() => {
  mocks.refresh.mockClear();
  mocks.setLocale.mockClear();
  mocks.closeHeaderMenu.mockClear();
});

afterEach(cleanup);

describe("LanguageSwitcher", () => {
  it("renders default locales while loading and switches locale with router refresh", async () => {
    render(
      <NextIntlClientProvider locale="en" timeZone="Asia/Shanghai" messages={en}>
        <LanguageSwitcher compactAtDesktop />
      </NextIntlClientProvider>,
    );

    const select = screen.getByRole<HTMLSelectElement>("combobox", {
      name: en.common.language,
    });
    expect(select.value).toBe("en");
    expect(select.className).toContain("h-11");
    expect(select.className).toContain("lg:h-8");
    expect([...select.options].map((option) => option.value)).toEqual([
      "en",
      "zh",
    ]);

    fireEvent.change(select, { target: { value: "zh" } });
    expect(mocks.closeHeaderMenu).toHaveBeenCalledTimes(1);
    await waitFor(() => {
      expect(mocks.setLocale).toHaveBeenCalledWith("zh");
      expect(mocks.refresh).toHaveBeenCalledTimes(1);
    });
  });

  it("renders dynamic enabled languages and embedded label wrapper", () => {
    const languages = [
      { code: "en", label: "English" },
      { code: "zh", label: "中文" },
      { code: "es", label: "Español" },
    ];

    render(
      <NextIntlClientProvider locale="en" timeZone="Asia/Shanghai" messages={en}>
        <EnabledLanguagesProvider languages={languages}>
          <LanguageSwitcher embedded />
        </EnabledLanguagesProvider>
      </NextIntlClientProvider>,
    );

    const select = screen.getByRole<HTMLSelectElement>("combobox", {
      name: en.common.language,
    });
    expect(select.closest("label")).toBeTruthy();
    expect(select.className).toContain("w-full");
    expect([...select.options].map((option) => option.value)).toEqual([
      "en",
      "zh",
      "es",
    ]);
  });
});
