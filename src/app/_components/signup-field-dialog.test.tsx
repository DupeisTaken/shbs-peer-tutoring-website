// @vitest-environment jsdom
import { cleanup, render } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import en from "../../../messages/en.json";
import { FieldDialog } from "./signup-field-dialog";

const defaultProps = {
  label: "Phone",
  initial: "optional" as const,
  pending: false,
  onClose: vi.fn(),
  onSave: vi.fn(),
  onReload: vi.fn(),
};

beforeEach(() => {
  vi.clearAllMocks();
  HTMLDialogElement.prototype.showModal = function () {
    this.setAttribute("open", "");
  };
  HTMLDialogElement.prototype.close = function () {
    this.removeAttribute("open");
  };
});

afterEach(cleanup);

describe("FieldDialog return-focus fallback", () => {
  it("falls back to #admin-content when the original trigger is detached inside AdminLayout", () => {
    const adminMain = document.createElement("main");
    adminMain.id = "admin-content";
    adminMain.tabIndex = 0;
    const trigger = document.createElement("button");
    trigger.type = "button";
    trigger.textContent = "Configure Phone";
    adminMain.append(trigger);
    document.body.append(adminMain);

    try {
      trigger.focus();
      const view = render(
        <NextIntlClientProvider locale="en" messages={en}>
          <FieldDialog {...defaultProps} />
        </NextIntlClientProvider>,
      );

      // Detach the trigger before closing so return-focus falls back to #admin-content.
      trigger.remove();
      view.unmount();

      expect(document.activeElement).toBe(adminMain);
    } finally {
      adminMain.remove();
    }
  });

  it("prefers #admin-content over #main-content and falls back to #main-content when #admin-content is absent", () => {
    const mainContent = document.createElement("main");
    mainContent.id = "main-content";
    mainContent.tabIndex = -1;
    const trigger = document.createElement("button");
    trigger.type = "button";
    trigger.textContent = "Configure Phone";
    mainContent.append(trigger);
    document.body.append(mainContent);

    try {
      trigger.focus();
      const view = render(
        <NextIntlClientProvider locale="en" messages={en}>
          <FieldDialog {...defaultProps} />
        </NextIntlClientProvider>,
      );

      trigger.remove();
      view.unmount();

      expect(document.activeElement).toBe(mainContent);
    } finally {
      mainContent.remove();
    }
  });

  it("prefers an explicit focusable returnFocusFallback over #admin-content", () => {
    const adminMain = document.createElement("main");
    adminMain.id = "admin-content";
    adminMain.tabIndex = 0;
    const trigger = document.createElement("button");
    trigger.type = "button";
    const fallbackButton = document.createElement("button");
    fallbackButton.type = "button";
    adminMain.append(trigger, fallbackButton);
    document.body.append(adminMain);

    try {
      trigger.focus();
      const view = render(
        <NextIntlClientProvider locale="en" messages={en}>
          <FieldDialog
            {...defaultProps}
            returnFocusFallback={() => fallbackButton}
          />
        </NextIntlClientProvider>,
      );

      trigger.remove();
      view.unmount();

      expect(document.activeElement).toBe(fallbackButton);
    } finally {
      adminMain.remove();
    }
  });
});
