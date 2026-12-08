/** @vitest-environment jsdom */
import { afterEach, beforeEach, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import en from "../../../messages/en.json";
import zh from "../../../messages/zh.json";
import { NotificationViewport } from "~/app/_components/ui/top-toast";
import { TopToastRecipe } from "./top-toast-recipe";

beforeEach(() => {
  Object.defineProperties(HTMLDialogElement.prototype, {
    showModal: {
      configurable: true,
      value: function (this: HTMLDialogElement) {
        this.open = true;
      },
    },
    close: {
      configurable: true,
      value: function (this: HTMLDialogElement) {
        this.open = false;
      },
    },
  });
});

afterEach(cleanup);

it.each([
  ["en", en, "Show saved popup", "Show error popup", "Changes saved.", "Dismiss notification"],
  ["zh", zh, "显示保存提示", "显示错误提示", "更改已保存。", "关闭通知"],
] as const)(
  "demonstrates %s top-layer saved and error popups inside the shared NotificationViewport",
  (locale, catalog, savedBtn, errorBtn, savedText, dismissLabel) => {
    render(
      <NextIntlClientProvider locale={locale} messages={catalog}>
        <TopToastRecipe locale={locale} />
        <NotificationViewport />
      </NextIntlClientProvider>,
    );

    fireEvent.click(screen.getByRole("button", { name: savedBtn }));
    expect(screen.getByRole("status").textContent).toBe(savedText);
    fireEvent.click(screen.getByRole("button", { name: errorBtn }));
    expect(screen.getByRole("alert")).toBeTruthy();

    const dismissButtons = screen.getAllByRole("button", {
      name: dismissLabel,
    });
    expect(dismissButtons).toHaveLength(2);
    fireEvent.click(dismissButtons[0]!);
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.getByRole("alert")).toBeTruthy();
  },
);
