// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import en from "../../../messages/en.json";
import zh from "../../../messages/zh.json";
import { ForgotPasswordForm } from "./forgot-password-form";

const mocks = vi.hoisted(() => ({
  action: vi.fn<
    (...args: unknown[]) => Promise<{ sent?: boolean; unavailable?: boolean } | undefined>
  >(),
}));
vi.mock("./actions", () => ({
  forgotPasswordAction: (...args: unknown[]) => mocks.action(...args),
}));

afterEach(cleanup);

it.each([
  { locale: "en" as const, messages: en },
  { locale: "zh" as const, messages: zh },
])(
  "keeps submit enabled for browser autofill and surfaces unavailable delivery with red-700 contrast ($locale)",
  async ({ locale, messages }) => {
    mocks.action.mockReset().mockResolvedValueOnce({ unavailable: true });
    render(
      <NextIntlClientProvider locale={locale} messages={messages}>
        <ForgotPasswordForm />
      </NextIntlClientProvider>,
    );
    const submit = screen.getByRole<HTMLButtonElement>("button", {
      name: messages.auth.forgot.submit,
    });
    expect(submit.disabled).toBe(false);
    // Submitting blank highlights the input without calling the action.
    fireEvent.submit(submit.closest("form")!);
    const input = screen.getByRole<HTMLInputElement>("textbox");
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(input.getAttribute("aria-describedby")).toBe(
      "forgot-identifier-error",
    );
    expect(input.closest("label")?.querySelector('[role="alert"]')).toBeNull();
    expect(mocks.action).not.toHaveBeenCalled();

    // Autofilled DOM value submits cleanly.
    input.value = "student@example.test";
    fireEvent.submit(submit.closest("form")!);
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe(messages.auth.forgot.unavailable);
    expect(alert.className).toContain("text-red-700");
  },
);
