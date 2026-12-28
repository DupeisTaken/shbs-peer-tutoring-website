// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it } from "vitest";
import { NextIntlClientProvider } from "next-intl";
import en from "../../../messages/en.json";
import zh from "../../../messages/zh.json";
import { AvailabilityPickerRecipe } from "./availability-picker-recipe";

afterEach(() => {
  cleanup();
});

it.each(["en", "zh"] as const)(
  "renders the mixed 2-block/3-block availability picker example and toggles slots in %s",
  (locale) => {
    render(
      <NextIntlClientProvider
        locale={locale}
        timeZone="Asia/Shanghai"
        messages={locale === "zh" ? zh : en}
      >
        <AvailabilityPickerRecipe locale={locale} />
      </NextIntlClientProvider>,
    );

    const fieldset = screen.getByRole("group", {
      name: locale === "zh" ? /可用时间/ : /Availability/,
    });
    const dayGroups = Array.from(fieldset.querySelectorAll('[role="group"]'));
    expect(dayGroups).toHaveLength(4);

    const monA = screen.getByRole<HTMLInputElement>("checkbox", {
      name: /Mon Block A/,
    });
    expect(monA.checked).toBe(false);
    fireEvent.click(monA);
    expect(monA.checked).toBe(true);
  },
);
