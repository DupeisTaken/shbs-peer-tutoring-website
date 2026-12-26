// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import en from "../../../messages/en.json";
import { THEME_COOKIE } from "~/lib/theme";
import { ThemeSwitcher } from "./theme-switcher";

function renderSwitcher(props?: {
  embedded?: boolean;
  compact?: boolean;
  compactAtDesktop?: boolean;
}) {
  return render(
    <NextIntlClientProvider locale="en" timeZone="Asia/Shanghai" messages={en}>
      <ThemeSwitcher {...props} />
    </NextIntlClientProvider>,
  );
}

beforeEach(() => {
  delete document.documentElement.dataset.theme;
  document.cookie = `${THEME_COOKIE}=; path=/; max-age=0`;
});

afterEach(() => {
  cleanup();
  delete document.documentElement.dataset.theme;
  vi.restoreAllMocks();
});

describe("ThemeSwitcher", () => {
  it("opens swatch dialog, persists chosen theme, closes, and restores focus", () => {
    renderSwitcher({ compactAtDesktop: true });

    const trigger = screen.getByRole("button", {
      name: en.components.theme.label,
    });
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(trigger.innerHTML).toContain("forced-colors:border-[ButtonText]");

    fireEvent.click(trigger);
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(
      screen.getByRole("dialog", { name: en.components.theme.label }),
    ).toBeTruthy();

    const indigo = screen.getByRole("button", {
      name: en.components.theme.names.indigo,
    });
    const emerald = screen.getByRole("button", {
      name: en.components.theme.names.emerald,
    });
    expect(indigo.getAttribute("aria-pressed")).toBe("true");
    expect(indigo.className).toContain("forced-colors:border-[Highlight]");
    expect(indigo.className).toContain("forced-colors:bg-[Highlight]");
    expect(emerald.getAttribute("aria-pressed")).toBe("false");
    expect(emerald.className).toContain("forced-colors:border-[ButtonText]");

    fireEvent.click(emerald);
    expect(document.documentElement.dataset.theme).toBe("emerald");
    expect(document.cookie).toContain(`${THEME_COOKIE}=emerald`);
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(trigger);
  });

  it("closes on outside pointerdown and Escape with preventDefault/stopPropagation", () => {
    renderSwitcher();
    const trigger = screen.getByRole("button", {
      name: en.components.theme.label,
    });

    fireEvent.click(trigger);
    fireEvent.pointerDown(document.body);
    expect(trigger.getAttribute("aria-expanded")).toBe("false");

    fireEvent.click(trigger);
    const escape = new KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
    });
    const stopPropagation = vi.spyOn(escape, "stopPropagation");
    fireEvent(document, escape);

    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(escape.defaultPrevented).toBe(true);
    expect(stopPropagation).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(trigger);
  });

  it("ignores Escape when an open dialog sits above it or when defaultPrevented is already set", () => {
    render(
      <NextIntlClientProvider locale="en" timeZone="Asia/Shanghai" messages={en}>
        <ThemeSwitcher />
        <dialog open>
          <button type="button">Dialog action</button>
        </dialog>
      </NextIntlClientProvider>,
    );

    const trigger = screen.getByRole("button", {
      name: en.components.theme.label,
    });
    fireEvent.click(trigger);
    expect(trigger.getAttribute("aria-expanded")).toBe("true");

    const dialogButton = screen.getByRole("button", { name: "Dialog action" });
    dialogButton.focus();
    const escape = new KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
    });
    fireEvent(dialogButton, escape);
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(escape.defaultPrevented).toBe(false);
  });

  it("renders fieldset legend directly when embedded", () => {
    renderSwitcher({ embedded: true });

    expect(
      screen.getByRole("group", { name: en.components.theme.label }),
    ).toBeTruthy();
    expect(
      screen.getByRole("button", { name: en.components.theme.names.violet }),
    ).toBeTruthy();
  });

  it("appends ; secure to the theme cookie when served over https: and omits it over http:", () => {
    const cookieWrites: string[] = [];
    const cookieSpy = vi
      .spyOn(document, "cookie", "set")
      .mockImplementation((value: string) => {
        cookieWrites.push(value);
      });
    const originalLocation = window.location;
    try {
      Object.defineProperty(window, "location", {
        configurable: true,
        value: { ...originalLocation, protocol: "http:" },
      });
      renderSwitcher({ embedded: true });
      act(() => {
        fireEvent.click(
          screen.getByRole("button", { name: en.components.theme.names.rose }),
        );
      });
      expect(cookieWrites.at(-1)).toBe(
        `${THEME_COOKIE}=rose; path=/; max-age=31536000; samesite=lax`,
      );

      Object.defineProperty(window, "location", {
        configurable: true,
        value: { ...originalLocation, protocol: "https:" },
      });
      act(() => {
        fireEvent.click(
          screen.getByRole("button", { name: en.components.theme.names.sky }),
        );
      });
      expect(cookieWrites.at(-1)).toBe(
        `${THEME_COOKIE}=sky; path=/; max-age=31536000; samesite=lax; secure`,
      );
    } finally {
      Object.defineProperty(window, "location", {
        configurable: true,
        value: originalLocation,
      });
      cookieSpy.mockRestore();
    }
  });
});
