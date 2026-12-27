// @vitest-environment jsdom
import { Component, type ReactNode } from "react";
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

class TestErrorBoundary extends Component<
  { children: ReactNode; onError: (error: unknown) => void },
  { hasError: boolean }
> {
  state = { hasError: false };
  static getDerivedStateFromError() {
    return { hasError: true };
  }
  componentDidCatch(error: unknown) {
    this.props.onError(error);
  }
  render() {
    return this.state.hasError ? <div data-testid="caught" /> : this.props.children;
  }
}

it.each([
  { locale: "en" as const, messages: en },
  { locale: "zh" as const, messages: zh },
])(
  "recovers from Server Action network/503 failure while preserving identifier ($locale)",
  async ({ locale, messages }) => {
    mocks.action
      .mockReset()
      .mockRejectedValueOnce(new TypeError("Failed to fetch"));
    render(
      <NextIntlClientProvider locale={locale} messages={messages}>
        <ForgotPasswordForm />
      </NextIntlClientProvider>,
    );
    const input = screen.getByRole<HTMLInputElement>("textbox");
    input.value = "student@example.test";
    const submit = screen.getByRole<HTMLButtonElement>("button", {
      name: messages.auth.forgot.submit,
    });
    fireEvent.submit(submit.closest("form")!);

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe(messages.errorRecovery.network);
    expect(alert.className).toContain("text-red-700");
    expect(screen.getByRole<HTMLInputElement>("textbox").value).toBe(
      "student@example.test",
    );
    expect(
      screen.getByRole<HTMLButtonElement>("button", {
        name: messages.auth.forgot.submit,
      }).disabled,
    ).toBe(false);
  },
);

it("rethrows Next.js redirect errors from forgotPasswordAction", async () => {
  const redirectErr = Object.assign(new Error("NEXT_REDIRECT"), {
    digest: "NEXT_REDIRECT;replace;/signin;307;",
  });
  mocks.action.mockReset().mockRejectedValueOnce(redirectErr);
  const caught = vi.fn();
  const consoleError = vi
    .spyOn(console, "error")
    .mockImplementation(() => undefined);
  try {
    render(
      <NextIntlClientProvider locale="en" messages={en}>
        <TestErrorBoundary onError={caught}>
          <ForgotPasswordForm />
        </TestErrorBoundary>
      </NextIntlClientProvider>,
    );
    const input = screen.getByRole<HTMLInputElement>("textbox");
    input.value = "student@example.test";
    fireEvent.submit(input.closest("form")!);
    await screen.findByTestId("caught");
    expect(caught).toHaveBeenCalledWith(redirectErr);
  } finally {
    consoleError.mockRestore();
  }
});
