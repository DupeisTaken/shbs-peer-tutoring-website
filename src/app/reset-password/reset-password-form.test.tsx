// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import en from "../../../messages/en.json";
import zh from "../../../messages/zh.json";
import { ResetPasswordForm } from "./reset-password-form";
import type { ResetState } from "./actions";

const mocks = vi.hoisted(() => ({
  action: vi.fn<(...args: unknown[]) => Promise<ResetState>>(),
}));
vi.mock("./actions", () => ({
  resetPasswordAction: (...args: unknown[]) => mocks.action(...args),
}));

afterEach(cleanup);

it.each([
  { locale: "en" as const, messages: en },
  { locale: "zh" as const, messages: zh },
])(
  "enforces 8–1024 client bounds, keeps submit enabled for autofill, and localizes all server error codes ($locale)",
  async ({ locale, messages }) => {
    mocks.action.mockReset();
    render(
      <NextIntlClientProvider locale={locale} messages={messages}>
        <ResetPasswordForm token="synthetic-token" />
      </NextIntlClientProvider>,
    );
    const password = screen.getByLabelText<HTMLInputElement>(
      new RegExp(`^${messages.auth.reset.fields.newPassword}`),
    );
    const confirm = screen.getByLabelText<HTMLInputElement>(
      messages.auth.reset.fields.confirmPassword,
    );
    const submit = screen.getByRole<HTMLButtonElement>("button", {
      name: messages.auth.reset.submit,
    });
    expect(submit.disabled).toBe(false);
    expect(password.minLength).toBe(8);
    expect(password.maxLength).toBe(1024);
    expect(confirm.minLength).toBe(8);
    expect(confirm.maxLength).toBe(1024);
    expect(password.getAttribute("aria-describedby")).toBe(
      "reset-password-length",
    );
    expect(screen.getByText(/8–1024/)).toBeTruthy();

    fireEvent.change(password, { target: { value: "a".repeat(1024) } });
    fireEvent.change(confirm, { target: { value: "a".repeat(1024) } });
    expect(submit.disabled).toBe(false);

    const cases: Array<[Exclude<ResetState, { ok: true } | undefined>, string]> = [
      [{ error: "raw", code: "invalid-link" }, messages.auth.reset.errors.invalidLink],
      [{ error: "raw", code: "mismatch" }, messages.auth.reset.errors.mismatch],
      [{ error: "raw", code: "rate-limited" }, messages.auth.reset.errors.rateLimited],
      [
        { error: "raw", code: "password-too-common" },
        messages.auth.reset.errors.passwordTooCommon,
      ],
      [
        { error: "raw", code: "password-matches-identity" },
        messages.auth.reset.errors.passwordMatchesIdentity,
      ],
      [
        { error: "raw", code: "password-policy" },
        messages.auth.reset.errors.passwordPolicy,
      ],
      [
        { error: "raw", code: "password-length" },
        messages.auth.reset.passwordLength
          .replace("{min}", "8")
          .replace("{max}", "1024"),
      ],
    ];
    for (const [returned, expectedText] of cases) {
      mocks.action.mockResolvedValueOnce(returned);
      fireEvent.submit(submit.closest("form")!);
      await waitFor(() => {
        const alert = screen.getByRole("alert");
        expect(alert.textContent).toBe(expectedText);
        expect(alert.className).toContain("text-red-700");
      });
    }
  },
);
