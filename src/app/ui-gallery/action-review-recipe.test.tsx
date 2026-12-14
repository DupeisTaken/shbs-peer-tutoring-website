/** @vitest-environment jsdom */
import {
  cleanup,
  act,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { NextIntlClientProvider } from "next-intl";
import messages from "../../../messages/en.json";
import { ActionReviewRecipe } from "./action-review-recipe";
beforeEach(() => {
  Object.defineProperty(HTMLDialogElement.prototype, "showModal", {
    configurable: true,
    value: function (this: HTMLDialogElement) {
      this.open = true;
    },
  });
  Object.defineProperty(HTMLDialogElement.prototype, "close", {
    configurable: true,
    value: function (this: HTMLDialogElement) {
      this.open = false;
    },
  });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});
it("shows a request receipt without claiming the eventual change was applied", async () => {
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  render(
    <NextIntlClientProvider locale="en" messages={messages}>
      <ActionReviewRecipe />
    </NextIntlClientProvider>,
  );
  fireEvent.click(
    screen.getByRole("button", { name: messages.tutor.settings.optOutBtn }),
  );
  const confirm = within(
    screen.getByRole("dialog"),
  ).getByRole<HTMLButtonElement>("button", {
    name: "Confirm in 3s",
  });
  expect(screen.getByRole("dialog").getAttribute("data-tone")).toBe("warning");
  expect(screen.getByRole("dialog").className).toContain("warning-surface");
  expect(confirm.disabled).toBe(true);
  expect(confirm.className).toContain("btn-danger");
  act(() => {
    now = 3_000;
    fireEvent.focus(window);
  });
  fireEvent.click(
    within(screen.getByRole("dialog")).getByRole("button", {
      name: messages.tutor.settings.optOutBtn,
    }),
  );
  await screen.findByText(messages.tutor.settings.optOutSubmitted);
  expect(screen.queryByText(messages.actionReview.applied)).toBeNull();
});
it("conceals revoked example evidence and permits a fresh review after restored access", () => {
  render(
    <NextIntlClientProvider locale="en" messages={messages}>
      <ActionReviewRecipe />
    </NextIntlClientProvider>,
  );
  const opener = screen.getByRole("button", {
    name: "Open Access Revocation Example",
  });
  opener.focus();
  fireEvent.click(opener);
  fireEvent.click(
    within(screen.getByRole("dialog")).getByRole("button", {
      name: "Simulate revoked access",
    }),
  );
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.queryByText(messages.actionReview.galleryRecord)).toBeNull();
  expect(document.activeElement).toBe(
    screen.getByRole("button", { name: "Restore example access" }),
  );
  expect(
    screen.getByRole<HTMLButtonElement>("button", {
      name: "Open Access Revocation Example",
    }).disabled,
  ).toBe(true);
  fireEvent.click(
    screen.getByRole("button", { name: "Restore example access" }),
  );
  fireEvent.click(
    screen.getByRole("button", { name: "Open Access Revocation Example" }),
  );
  expect(
    within(screen.getByRole("dialog")).getByText(
      messages.actionReview.galleryRecord,
    ),
  ).toBeTruthy();
});
it("gates a warning-toned intervention review on both deliberation pause and required reason", async () => {
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  render(
    <NextIntlClientProvider locale="en" messages={messages}>
      <ActionReviewRecipe />
    </NextIntlClientProvider>,
  );
  fireEvent.click(
    screen.getByRole("button", {
      name: messages.admin.interventions.confirmPairingOverrideTitle,
    }),
  );
  const dialog = screen.getByRole("dialog");
  expect(dialog.getAttribute("data-tone")).toBe("warning");
  expect(dialog.className).toContain("warning-surface");
  const confirm = within(dialog).getByRole<HTMLButtonElement>("button", {
    name: "Confirm in 3s",
  });
  expect(confirm.disabled).toBe(true);
  act(() => {
    now = 3_000;
    fireEvent.focus(window);
  });
  expect(confirm.disabled).toBe(true);
  expect(confirm.textContent).toBe(
    messages.admin.interventions.confirmWillingnessSave,
  );
  fireEvent.change(within(dialog).getByRole("textbox"), {
    target: { value: "Documented staff override reason" },
  });
  expect(confirm.disabled).toBe(false);
  fireEvent.click(confirm);
  await screen.findByText(messages.actionReview.applied);
  expect(within(dialog).queryByRole("textbox")).toBeNull();
});
