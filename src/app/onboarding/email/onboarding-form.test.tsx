// @vitest-environment jsdom
import { Component, type ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import en from "../../../../messages/en.json";
import zh from "../../../../messages/zh.json";

const send = vi.hoisted(() => vi.fn());
vi.mock("./actions", () => ({ completeOnboardingAction: send }));
import { OnboardingForm } from "./onboarding-form";
beforeEach(() => { send.mockReset().mockResolvedValue({ sent: true }); });
afterEach(cleanup);

it.each(["en", "zh"])("explains mailbox proof and sends only the setup request in %s", async (locale) => {
  const messages = locale === "en" ? en : zh;
  render(<NextIntlClientProvider locale={locale} messages={messages}><OnboardingForm defaultEmail="owner@example.test" /></NextIntlClientProvider>);
  expect(screen.getByText(messages.auth.onboarding.proofRequired)).toBeTruthy();
  const address = screen.getByLabelText<HTMLInputElement>(messages.auth.onboarding.fields.email);
  expect(address.readOnly).toBe(true);
  expect(address.value).toBe("owner@example.test");
  expect(document.querySelector('input[type="password"]')).toBeNull();
  fireEvent.submit(screen.getByRole("button", { name: messages.auth.onboarding.sendLink }).closest("form")!);
  expect((await screen.findByRole("status")).textContent).toBe(messages.auth.onboarding.linkSent);
  expect(send).toHaveBeenCalledOnce();
});

it("explains delivery failure and rate-limit cooldown with accessible contrast", async () => {
  send.mockResolvedValueOnce({ sent: false }).mockResolvedValueOnce({
    sent: false,
    reason: "rate_limited",
    retryAfterSeconds: 42,
  });
  render(<NextIntlClientProvider locale="en" messages={en}><OnboardingForm defaultEmail="owner@example.test" /></NextIntlClientProvider>);
  const form = screen.getByRole("button", { name: en.auth.onboarding.sendLink }).closest("form")!;
  fireEvent.submit(form);
  const failedAlert = await screen.findByRole("alert");
  expect(failedAlert.textContent).toBe(en.auth.onboarding.linkFailed);
  expect(failedAlert.getAttribute("data-toast-tone")).toBe("error");
  expect(failedAlert.className).toContain("toast-tone-error");
  expect(screen.getByRole<HTMLButtonElement>("button", { name: en.auth.onboarding.sendLink }).disabled).toBe(false);

  fireEvent.submit(form);
  await waitFor(() =>
    expect(screen.getByRole("alert").textContent).toBe(
      "Please wait 42 seconds before requesting another setup link.",
    ),
  );
  expect(screen.getByRole("alert").getAttribute("data-toast-tone")).toBe("error");
  expect(screen.getByRole("alert").className).toContain("toast-tone-error");
});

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
  "recovers from Server Action 503/network errors cleanly and re-enables Submit ($locale)",
  async ({ locale, messages }) => {
    send.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    render(
      <NextIntlClientProvider locale={locale} messages={messages}>
        <OnboardingForm defaultEmail="owner@example.test" />
      </NextIntlClientProvider>,
    );
    const submit = screen.getByRole<HTMLButtonElement>("button", {
      name: messages.auth.onboarding.sendLink,
    });
    fireEvent.submit(submit.closest("form")!);

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe(messages.errorRecovery.network);
    expect(alert.getAttribute("data-toast-tone")).toBe("error");
    expect(submit.disabled).toBe(false);
    expect(
      screen.getByLabelText<HTMLInputElement>(
        messages.auth.onboarding.fields.email,
      ).value,
    ).toBe("owner@example.test");
  },
);

it("rethrows Next.js redirect errors from completeOnboardingAction", async () => {
  const redirectErr = Object.assign(new Error("NEXT_REDIRECT"), {
    digest: "NEXT_REDIRECT;replace;/suspended;307;",
  });
  send.mockRejectedValueOnce(redirectErr);
  const caught = vi.fn();
  const consoleError = vi
    .spyOn(console, "error")
    .mockImplementation(() => undefined);
  try {
    render(
      <NextIntlClientProvider locale="en" messages={en}>
        <TestErrorBoundary onError={caught}>
          <OnboardingForm defaultEmail="owner@example.test" />
        </TestErrorBoundary>
      </NextIntlClientProvider>,
    );
    const submit = screen.getByRole<HTMLButtonElement>("button", {
      name: en.auth.onboarding.sendLink,
    });
    fireEvent.submit(submit.closest("form")!);
    await screen.findByTestId("caught");
    expect(caught).toHaveBeenCalledWith(redirectErr);
  } finally {
    consoleError.mockRestore();
  }
});
