/** @vitest-environment jsdom */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { AdminMobileNavigation } from "./admin-mobile-navigation";
import { IdentityCurtainContext } from "./identity-curtain";
import * as topToast from "./ui/top-toast";

vi.mock("next/navigation", () => ({ usePathname: () => "/admin" }));

const sections = [
  {
    key: "admin",
    title: "Administration",
    items: [
      { href: "/admin/audit", label: "Audit log" },
      { href: "/admin/users", label: "Users & roles" },
    ],
  },
];

const labels = {
  title: "Admin navigation",
  open: "Menu",
  close: "Close",
  collapse: "Collapse all",
  expand: "Expand all",
};

beforeEach(() => {
  HTMLDialogElement.prototype.showModal = function () {
    this.setAttribute("open", "");
  };
  HTMLDialogElement.prototype.close = function () {
    this.removeAttribute("open");
  };
  localStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it("opens an accessible drawer via NativeDialog, promotes top notifications, and closes on link navigation", () => {
  const promoteSpy = vi.spyOn(topToast, "promoteTopNotifications");
  render(<AdminMobileNavigation sections={sections} labels={labels} />);
  const button = screen.getByRole<HTMLButtonElement>("button", { name: "Menu" });
  expect(button.type).toBe("button");

  button.focus();
  fireEvent.click(button);

  expect(promoteSpy).toHaveBeenCalledTimes(1);
  const dialog = screen.getByRole("dialog", { name: "Admin navigation" });
  const labelledBy = dialog.getAttribute("aria-labelledby");
  expect(labelledBy).toBeTruthy();
  expect(document.getElementById(labelledBy!)?.textContent).toBe(
    "Admin navigation",
  );
  expect(button.getAttribute("aria-expanded")).toBe("true");

  const closeButton = screen.getByRole<HTMLButtonElement>("button", {
    name: "Close",
  });
  expect(closeButton.type).toBe("button");

  fireEvent.click(screen.getByRole("link", { name: "Users & roles" }));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(button.getAttribute("aria-expanded")).toBe("false");
  expect(document.activeElement).toBe(button);
});

it("retains the close control while sections collapse and closes explicitly", () => {
  render(<AdminMobileNavigation sections={sections} labels={labels} />);
  fireEvent.click(screen.getByRole("button", { name: "Menu" }));
  fireEvent.click(screen.getByRole("button", { name: "Collapse all" }));
  expect(screen.queryByRole("link", { name: "Users & roles" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Close" }));
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("closes on backdrop click or Escape and restores focus to the trigger button (#1026)", () => {
  render(<AdminMobileNavigation sections={sections} labels={labels} />);
  const trigger = screen.getByRole<HTMLButtonElement>("button", {
    name: "Menu",
  });
  trigger.focus();
  fireEvent.click(trigger);

  const dialog = screen.getByRole("dialog", { name: "Admin navigation" });
  // Clicking inside the drawer content does not dismiss it.
  fireEvent.click(screen.getByText("Admin navigation"));
  expect(screen.getByRole("dialog", { name: "Admin navigation" })).toBeTruthy();

  // Clicking the dialog backdrop (event.target === dialog) closes the drawer.
  fireEvent.click(dialog);
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(document.activeElement).toBe(trigger);

  // Reopen and close via native cancel (Escape).
  fireEvent.click(trigger);
  const reopened = screen.getByRole("dialog", { name: "Admin navigation" });
  fireEvent(reopened, new Event("cancel", { cancelable: true }));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(document.activeElement).toBe(trigger);
});

it("conceals the open drawer and blocks dismissal under the identity-checking curtain (#1026)", () => {
  const { rerender } = render(
    <IdentityCurtainContext.Provider value={false}>
      <AdminMobileNavigation sections={sections} labels={labels} />
    </IdentityCurtainContext.Provider>,
  );
  fireEvent.click(screen.getByRole("button", { name: "Menu" }));

  rerender(
    <IdentityCurtainContext.Provider value={true}>
      <AdminMobileNavigation sections={sections} labels={labels} />
    </IdentityCurtainContext.Provider>,
  );

  const dialog = document.querySelector("dialog");
  expect(dialog).not.toBeNull();
  expect(dialog?.hasAttribute("data-identity-checking")).toBe(true);
  expect(dialog?.getAttribute("aria-hidden")).toBe("true");
  expect(dialog?.getAttribute("closedby")).toBe("none");
  expect(dialog?.style.visibility).toBe("hidden");

  // Backdrop click and cancel are suppressed while identity is being verified.
  fireEvent.click(dialog!);
  fireEvent(dialog!, new Event("cancel", { cancelable: true }));
  expect(document.querySelector("dialog")).not.toBeNull();
});
