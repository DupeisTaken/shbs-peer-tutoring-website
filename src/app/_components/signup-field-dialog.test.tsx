// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import en from "../../../messages/en.json";
import { IdentityCurtainContext } from "./identity-curtain";
import { FieldDialog } from "./signup-field-dialog";
import * as topToast from "./ui/top-toast";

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

  it("cascades to #admin-content when an explicit returnFocusFallback is disabled or hidden", () => {
    const adminMain = document.createElement("main");
    adminMain.id = "admin-content";
    adminMain.tabIndex = 0;
    const trigger = document.createElement("button");
    trigger.type = "button";
    const disabledFallback = document.createElement("button");
    disabledFallback.type = "button";
    disabledFallback.disabled = true;
    adminMain.append(trigger, disabledFallback);
    document.body.append(adminMain);

    try {
      trigger.focus();
      const view = render(
        <NextIntlClientProvider locale="en" messages={en}>
          <FieldDialog
            {...defaultProps}
            returnFocusFallback={() => disabledFallback}
          />
        </NextIntlClientProvider>,
      );

      trigger.remove();
      view.unmount();

      expect(document.activeElement).toBe(adminMain);
    } finally {
      adminMain.remove();
    }
  });
});

describe("FieldDialog NativeDialog safeguards (#1026)", () => {
  it("uses generated useId() associations, focuses the checked radio, and promotes top notifications", () => {
    const promoteSpy = vi.spyOn(topToast, "promoteTopNotifications");
    render(
      <NextIntlClientProvider locale="en" messages={en}>
        <FieldDialog {...defaultProps} initial="optional" />
      </NextIntlClientProvider>,
    );

    expect(promoteSpy).toHaveBeenCalledTimes(1);
    const dialog = screen.getByRole("dialog", { name: "Phone" });
    const titleId = dialog.getAttribute("aria-labelledby");
    const helpId = dialog.getAttribute("aria-describedby");
    expect(titleId).toBeTruthy();
    expect(helpId).toBeTruthy();
    expect(titleId).not.toBe("signup-field-title");
    expect(helpId).not.toBe("signup-field-help");
    expect(document.getElementById(titleId!)?.textContent).toBe("Phone");
    expect(document.getElementById(helpId!)?.textContent).toBe(
      en.signupFields.popupHelp,
    );

    const optionalRadio = screen.getByRole<HTMLInputElement>("radio", {
      name: en.signupFields.optional,
    });
    expect(optionalRadio.checked).toBe(true);
    expect(document.activeElement).toBe(optionalRadio);
    promoteSpy.mockRestore();
  });

  it("blocks Escape/cancel and moves focus to dialog while pending, then restores radio focus when idle", () => {
    const onClose = vi.fn();
    const { rerender } = render(
      <NextIntlClientProvider locale="en" messages={en}>
        <FieldDialog {...defaultProps} pending={false} onClose={onClose} />
      </NextIntlClientProvider>,
    );

    const dialog = screen.getByRole("dialog", { name: "Phone" });
    expect(dialog.getAttribute("closedby")).toBe("closerequest");

    rerender(
      <NextIntlClientProvider locale="en" messages={en}>
        <FieldDialog {...defaultProps} pending={true} onClose={onClose} />
      </NextIntlClientProvider>,
    );

    expect(dialog.getAttribute("aria-busy")).toBe("true");
    expect(dialog.getAttribute("closedby")).toBe("none");
    expect(document.activeElement).toBe(dialog);

    const escapeEvent = new KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
    });
    dialog.dispatchEvent(escapeEvent);
    expect(escapeEvent.defaultPrevented).toBe(true);
    fireEvent(dialog, new Event("cancel", { cancelable: true }));
    expect(onClose).not.toHaveBeenCalled();

    rerender(
      <NextIntlClientProvider locale="en" messages={en}>
        <FieldDialog {...defaultProps} pending={false} onClose={onClose} />
      </NextIntlClientProvider>,
    );

    expect(dialog.getAttribute("closedby")).toBe("closerequest");
    const optionalRadio = screen.getByRole<HTMLInputElement>("radio", {
      name: en.signupFields.optional,
    });
    expect(document.activeElement).toBe(optionalRadio);

    fireEvent(dialog, new Event("cancel", { cancelable: true }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("conceals the dialog behind the identity-checking privacy curtain", () => {
    const onClose = vi.fn();
    render(
      <IdentityCurtainContext.Provider value={true}>
        <NextIntlClientProvider locale="en" messages={en}>
          <FieldDialog {...defaultProps} onClose={onClose} />
        </NextIntlClientProvider>
      </IdentityCurtainContext.Provider>,
    );

    const dialog = document.querySelector("dialog");
    expect(dialog).not.toBeNull();
    expect(dialog?.hasAttribute("data-identity-checking")).toBe(true);
    expect(dialog?.getAttribute("aria-hidden")).toBe("true");
    expect(dialog?.getAttribute("closedby")).toBe("none");
    expect(dialog?.style.visibility).toBe("hidden");

    fireEvent(dialog!, new Event("cancel", { cancelable: true }));
    expect(onClose).not.toHaveBeenCalled();
  });

  it("blocks duplicate submits across microtasks before pending flips to true for void onSave (#1218)", async () => {
    const onSave = vi.fn();
    const view = render(
      <NextIntlClientProvider locale="en" messages={en}>
        <FieldDialog {...defaultProps} pending={false} onSave={onSave} />
      </NextIntlClientProvider>,
    );

    const saveButton = screen.getByRole("button", {
      name: en.signupFields.save,
    });
    fireEvent.click(saveButton);
    // Flush microtasks before React commits `pending={true}` — must stay locked!
    await Promise.resolve();
    await Promise.resolve();
    fireEvent.click(saveButton);
    expect(onSave).toHaveBeenCalledTimes(1);

    // Once pending transitions true -> false, the lock releases cleanly.
    view.rerender(
      <NextIntlClientProvider locale="en" messages={en}>
        <FieldDialog {...defaultProps} pending={true} onSave={onSave} />
      </NextIntlClientProvider>,
    );
    view.rerender(
      <NextIntlClientProvider locale="en" messages={en}>
        <FieldDialog {...defaultProps} pending={false} onSave={onSave} />
      </NextIntlClientProvider>,
    );
    fireEvent.click(
      screen.getByRole("button", { name: en.signupFields.save }),
    );
    expect(onSave).toHaveBeenCalledTimes(2);
  });
});
