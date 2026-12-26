// @vitest-environment jsdom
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
