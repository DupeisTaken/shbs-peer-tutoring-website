// @vitest-environment jsdom
import { useState } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { NextIntlClientProvider } from "next-intl";
import { afterEach, describe, expect, it, vi } from "vitest";

import en from "../../../messages/en.json";
import zh from "../../../messages/zh.json";
import { BrandingProvider } from "./branding-provider";
import { resolveBranding } from "~/lib/branding-config";
import { NavLink } from "./nav-link";
import { ThemeSwitcher } from "./theme-switcher";
import { WorkspaceHeader } from "./workspace-header";
import { ActionMenu } from "./ui/action-menu";
import { DisclosureSection } from "./ui/disclosure-section";
import { Modal } from "./ui/modal";
import { InlineNotice } from "./ui/patterns";
import { NotificationViewport, StatusToast } from "./ui/top-toast";
import RouteError from "../error";

const navState = vi.hoisted(() => ({ pathname: "/admin/users" }));

vi.mock("next/navigation", () => ({
  usePathname: () => navState.pathname,
}));
vi.mock("./language-switcher", () => ({
  LanguageSwitcher: () => <select aria-label="Language" />,
}));
vi.mock("./notification-bell", () => ({
  NotificationBell: () => <button type="button">Notifications</button>,
}));

afterEach(cleanup);

describe("shared accessibility fixes (#843, #844, #845)", () => {
  it("exposes aria-current=page only on the active NavLink", () => {
    navState.pathname = "/admin/users";
    render(
      <nav aria-label="Admin Navigation">
        <NavLink href="/admin" label="Dashboard" exact />
        <NavLink href="/admin/users" label="Users & Roles" />
      </nav>,
    );
    expect(
      screen.getByRole("link", { name: "Users & Roles" }).getAttribute("aria-current"),
    ).toBe("page");
    expect(
      screen.getByRole("link", { name: "Dashboard" }).getAttribute("aria-current"),
    ).toBeNull();
  });

  it("renders a skip-to-content link, brand mark, and desktop-aligned DOM Tab order", () => {
    const { container } = render(
      <NextIntlClientProvider locale="en" messages={en} timeZone="Asia/Shanghai">
        <WorkspaceHeader
          href="/admin"
          title="Management"
          switcherItems={[
            { id: "tutee", href: "/student", label: "Tutee", group: "workspaces" },
          ]}
          identity={<span>Admin</span>}
          account={<button type="button">Account</button>}
          skipLabel={en.common.skipToContent}
          skipToId="admin-content"
          containerClassName="mx-auto max-w-6xl"
        />
      </NextIntlClientProvider>,
    );
    const skip = screen.getByRole("link", { name: en.common.skipToContent });
    expect(skip.getAttribute("href")).toBe("#admin-content");
    const brandMark = container.querySelector<HTMLImageElement>(
      "header [data-brand-mark] img",
    );
    expect(brandMark?.getAttribute("src")).toBe("/icon.png");
    expect(brandMark?.getAttribute("alt")).toBe("");
    const controls = [
      ...container.querySelectorAll("header a, header button, header select"),
    ];
    const tuteeIndex = controls.indexOf(
      screen.getByRole("link", { name: "Tutee" }),
    );
    const languageIndex = controls.indexOf(
      screen.getByRole("combobox", { name: "Language" }),
    );
    // Language switcher follows workspace navigation in DOM/Tab order on desktop.
    expect(tuteeIndex).toBeGreaterThan(0);
    expect(languageIndex).toBeGreaterThan(tuteeIndex);
  });

  it("supports accent tone, title, and green semantic success on InlineNotice", () => {
    render(
      <>
        <InlineNotice tone="accent" title="Program update" announcement="status">
          <p>Details here.</p>
        </InlineNotice>
        <InlineNotice tone="success" announcement="status">
          <p>Saved.</p>
        </InlineNotice>
      </>,
    );
    const notices = screen.getAllByRole("status");
    expect(notices[0]?.className).toContain("bg-accent-50");
    expect(screen.getByText("Program update")).toBeTruthy();
    expect(notices[1]?.className).toContain("bg-green-50");
  });

  it("returns keyboard focus to the ThemeSwitcher trigger after selecting a swatch or pressing Escape", () => {
    render(
      <NextIntlClientProvider locale="en" messages={en} timeZone="Asia/Shanghai">
        <ThemeSwitcher />
      </NextIntlClientProvider>,
    );
    const trigger = screen.getByRole("button", { name: en.components.theme.label });
    fireEvent.click(trigger);
    const emerald = screen.getByRole("button", {
      name: en.components.theme.names.emerald,
    });
    emerald.focus();
    fireEvent.click(emerald);
    expect(document.activeElement).toBe(trigger);

    fireEvent.click(trigger);
    fireEvent.keyDown(document, { key: "Escape" });
    expect(document.activeElement).toBe(trigger);
  });

  it.each(["en", "zh"] as const)(
    "renders localized route error recovery with retry and home links (%s)",
    (locale) => {
      const messages = locale === "zh" ? zh : en;
      const reset = vi.fn();
      render(
        <NextIntlClientProvider
          locale={locale}
          messages={messages}
          timeZone="Asia/Shanghai"
        >
          <BrandingProvider branding={resolveBranding({})}>
            <RouteError error={new Error("Boom")} reset={reset} />
          </BrandingProvider>
        </NextIntlClientProvider>,
      );
      expect(screen.getByRole("alert")).toBeTruthy();
      expect(screen.getByText(messages.pageRecovery.errorTitle)).toBeTruthy();
      expect(screen.getByText(messages.pageRecovery.errorBody)).toBeTruthy();
      expect(
        screen.getByRole("link", { name: messages.workflows.home }).getAttribute("href"),
      ).toBe("/");
      fireEvent.click(screen.getByRole("button", { name: messages.uiPatterns.retry }));
      expect(reset).toHaveBeenCalledOnce();
    },
  );

  it.each([
    ["en", en, "Dismiss notification"],
    ["zh", zh, "关闭通知"],
  ] as const)(
    "renders StatusToast live-region roles and localized dismiss labels inside NotificationViewport (%s)",
    (locale, messages, expectedDismissLabel) => {
      const onDismissSuccess = vi.fn();
      const onDismissError = vi.fn();
      render(
        <NextIntlClientProvider
          locale={locale}
          messages={messages}
          timeZone="Asia/Shanghai"
        >
          <NotificationViewport>
            <StatusToast
              tone="success"
              autoDismiss={false}
              onDismiss={onDismissSuccess}
            >
              Saved changes
            </StatusToast>
            <StatusToast
              tone="error"
              autoDismiss={false}
              onDismiss={onDismissError}
            >
              Could not save
            </StatusToast>
          </NotificationViewport>
        </NextIntlClientProvider>,
      );

      const statusToast = screen.getByRole("status");
      expect(statusToast.textContent).toContain("Saved changes");
      expect(statusToast.getAttribute("aria-live")).not.toBe("assertive");

      const alertToast = screen.getByRole("alert");
      expect(alertToast.textContent).toContain("Could not save");
      expect(alertToast.getAttribute("aria-live")).not.toBe("polite");

      const dismissButtons = screen.getAllByRole("button", {
        name: expectedDismissLabel,
      });
      expect(dismissButtons).toHaveLength(2);
      fireEvent.click(dismissButtons[0]!);
      expect(onDismissSuccess).toHaveBeenCalledOnce();
    },
  );

  it("exposes an accessible dialog name on Modal, closes on Escape, and restores focus to the opener", () => {
    function ModalHarness() {
      const [open, setOpen] = useState(false);
      return (
        <div>
          <button type="button" onClick={() => setOpen(true)}>
            Open confirmation
          </button>
          {open && (
            <Modal
              title="Confirm archive"
              description="Archive this entry from the active list."
              onClose={() => setOpen(false)}
              footer={
                <button
                  type="button"
                  data-dialog-autofocus
                  onClick={() => setOpen(false)}
                >
                  Cancel
                </button>
              }
            />
          )}
        </div>
      );
    }

    render(
      <NextIntlClientProvider locale="en" messages={en} timeZone="Asia/Shanghai">
        <ModalHarness />
      </NextIntlClientProvider>,
    );

    const opener = screen.getByRole("button", { name: "Open confirmation" });
    opener.focus();
    fireEvent.click(opener);

    const dialog = screen.getByRole("dialog", { name: "Confirm archive" });
    const labelledBy = dialog.getAttribute("aria-labelledby");
    expect(labelledBy).toBeTruthy();
    expect(document.getElementById(labelledBy!)?.textContent).toBe(
      "Confirm archive",
    );

    expect(fireEvent.keyDown(dialog, { key: "Escape" })).toBe(true);
    fireEvent(dialog, new Event("cancel", { cancelable: true }));

    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.activeElement).toBe(opener);
  });

  it("exposes native DisclosureSection toggling and ActionMenu aria-expanded / aria-controls linkage", () => {
    render(
      <div>
        <DisclosureSection title="Advanced details" lifetime="lazy">
          <p>Hidden details content</p>
        </DisclosureSection>
        <ActionMenu
          label="More"
          ariaLabel="More row actions"
          items={[{ id: "inspect", label: "Inspect entry", onSelect: vi.fn() }]}
        />
      </div>,
    );

    const summary = screen.getByText("Advanced details");
    const details = summary.closest("details")!;
    expect(details.open).toBe(false);
    expect(screen.queryByText("Hidden details content")).toBeNull();

    details.open = true;
    fireEvent(details, new Event("toggle"));
    expect(details.open).toBe(true);
    expect(screen.getByText("Hidden details content")).toBeTruthy();

    details.open = false;
    fireEvent(details, new Event("toggle"));
    expect(details.open).toBe(false);
    expect(screen.queryByText("Hidden details content")).toBeNull();

    const trigger = screen.getByRole("button", { name: "More row actions" });
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(trigger.getAttribute("aria-controls")).toBeNull();

    fireEvent.click(trigger);
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    const controlledId = trigger.getAttribute("aria-controls");
    expect(controlledId).toBeTruthy();
    const menu = screen.getByRole("menu", { name: "More row actions" });
    expect(menu.id).toBe(controlledId);

    fireEvent.keyDown(menu, { key: "Escape" });
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(trigger);
  });
});
