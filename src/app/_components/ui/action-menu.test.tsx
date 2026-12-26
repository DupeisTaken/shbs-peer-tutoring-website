// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { ActionMenu } from "./action-menu";
import { Modal } from "./modal";
import { IdentityCurtainContext } from "../identity-curtain";

beforeEach(() => {
  Object.defineProperty(HTMLDialogElement.prototype, "showModal", {
    configurable: true,
    value: function (this: HTMLDialogElement) {
      this.setAttribute("open", "");
    },
  });
  Object.defineProperty(HTMLDialogElement.prototype, "close", {
    configurable: true,
    value: function (this: HTMLDialogElement) {
      this.removeAttribute("open");
    },
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function tabbableButtons(root: ParentNode = document.body): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLButtonElement>("button")).filter(
    (button) => !button.disabled && button.tabIndex >= 0,
  );
}

describe("ActionMenu", () => {
  it("opens a portal-mounted menu, runs the selected action, and closes", () => {
    const onView = vi.fn();
    const onDecline = vi.fn();

    render(
      <div className="overflow-hidden">
        <ActionMenu
          label="Actions"
          ariaLabel="Actions: Aaron Webb"
          items={[
            {
              id: "view",
              label: "View account",
              onSelect: onView,
              opensDialog: true,
            },
            {
              id: "decline",
              label: "Decline",
              tone: "danger",
              separatorBefore: true,
              onSelect: onDecline,
            },
          ]}
        />
      </div>,
    );

    const trigger = screen.getByRole("button", { name: "Actions: Aaron Webb" });
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(screen.queryByRole("menu")).toBeNull();

    fireEvent.click(trigger);

    const menu = screen.getByRole("menu", { name: "Actions: Aaron Webb" });
    expect(menu.parentElement).toBe(document.body);
    expect(trigger.getAttribute("aria-expanded")).toBe("true");

    const declineItem = screen.getByRole("menuitem", { name: "Decline" });
    expect(declineItem.className).toContain("text-red-700");

    fireEvent.click(screen.getByRole("menuitem", { name: "View account" }));
    expect(onView).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("supports WAI-ARIA ArrowDown, ArrowUp (last item), open-trigger ArrowDown, and Escape focus restoration", () => {
    render(
      <ActionMenu
        label="Actions"
        items={[
          { id: "first", label: "First action", onSelect: vi.fn() },
          {
            id: "disabled",
            label: "Disabled action",
            disabled: true,
            onSelect: vi.fn(),
          },
          { id: "second", label: "Second action", onSelect: vi.fn() },
        ]}
      />,
    );

    const trigger = screen.getByRole("button", { name: "Actions" });
    trigger.focus();

    // ArrowUp on closed trigger focuses the last enabled item
    fireEvent.keyDown(trigger, { key: "ArrowUp" });
    const first = screen.getByRole("menuitem", { name: "First action" });
    const second = screen.getByRole("menuitem", { name: "Second action" });
    expect(document.activeElement).toBe(second);

    // ArrowUp skips the disabled item
    fireEvent.keyDown(second, { key: "ArrowUp" });
    expect(document.activeElement).toBe(first);

    // Escape closes and returns focus to trigger
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(trigger);

    // Mouse click opens menu with focus still on trigger, then ArrowDown enters menu
    fireEvent.click(trigger, { detail: 1 });
    expect(screen.getByRole("menu")).toBeTruthy();
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    expect(document.activeElement).toBe(
      screen.getByRole("menuitem", { name: "First action" }),
    );
  });

  it("closes cleanly when items become empty and does not reopen spontaneously", () => {
    const item = { id: "only", label: "Only action", onSelect: vi.fn() };
    const view = render(<ActionMenu label="Actions" items={[item]} />);

    fireEvent.click(screen.getByRole("button", { name: "Actions" }));
    expect(screen.getByRole("menu")).toBeTruthy();

    view.rerender(<ActionMenu label="Actions" items={[]} />);
    expect(screen.queryByRole("menu")).toBeNull();

    view.rerender(<ActionMenu label="Actions" items={[item]} />);
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("restores focus synchronously to the trigger on Tab and Shift+Tab without preventing default so native tab order stays anchored to the trigger", () => {
    render(
      <div>
        <button type="button">Before actions</button>
        <ActionMenu
          label="Actions"
          items={[
            { id: "view", label: "View account", onSelect: vi.fn() },
            { id: "edit", label: "Edit answers", onSelect: vi.fn() },
          ]}
        />
        <button type="button">After actions</button>
      </div>,
    );

    const beforeBtn = screen.getByRole("button", { name: "Before actions" });
    const trigger = screen.getByRole("button", { name: "Actions" });
    const afterBtn = screen.getByRole("button", { name: "After actions" });

    // Open via keyboard ArrowDown -> focus moves into document.body portal
    trigger.focus();
    fireEvent.keyDown(trigger, { key: "ArrowDown" });

    const menu = screen.getByRole("menu", { name: "Actions" });
    const viewItem = screen.getByRole("menuitem", { name: "View account" });
    const editItem = screen.getByRole("menuitem", { name: "Edit answers" });
    expect(menu.parentElement).toBe(document.body);
    expect(document.activeElement).toBe(viewItem);
    // Menuitems stay out of the sequential Tab order per WAI-ARIA APG
    expect(viewItem.tabIndex).toBe(-1);
    expect(editItem.tabIndex).toBe(-1);
    expect(tabbableButtons()).toEqual([beforeBtn, trigger, afterBtn]);

    // Spy on trigger.focus to prove synchronous restoration BEFORE menu unmounts
    let menuConnectedWhenTriggerFocused: boolean | null = null;
    const originalFocus = trigger.focus.bind(trigger);
    const focusSpy = vi
      .spyOn(trigger, "focus")
      .mockImplementation((options?: FocusOptions) => {
        menuConnectedWhenTriggerFocused = menu.isConnected;
        originalFocus(options);
      });

    // Forward Tab from focused menuitem
    const tabEvent = new KeyboardEvent("keydown", {
      key: "Tab",
      bubbles: true,
      cancelable: true,
    });
    const tabNotCanceled = fireEvent(viewItem, tabEvent);

    expect(tabNotCanceled).toBe(true);
    expect(tabEvent.defaultPrevented).toBe(false);
    expect(focusSpy).toHaveBeenCalledTimes(1);
    expect(focusSpy).toHaveBeenCalledWith({ preventScroll: true });
    expect(menuConnectedWhenTriggerFocused).toBe(true);
    expect(document.activeElement).toBe(trigger);
    expect(screen.queryByRole("menu")).toBeNull();
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    // Native browser Tab from document.activeElement (trigger) advances to afterBtn
    const forwardStops = tabbableButtons();
    expect(forwardStops[forwardStops.indexOf(trigger) + 1]).toBe(afterBtn);

    // Reopen and move to second item, then Shift+Tab
    focusSpy.mockClear();
    menuConnectedWhenTriggerFocused = null;
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    const reopenedMenu = screen.getByRole("menu", { name: "Actions" });
    const secondItem = screen.getByRole("menuitem", { name: "Edit answers" });
    fireEvent.keyDown(screen.getByRole("menuitem", { name: "View account" }), {
      key: "ArrowDown",
    });
    expect(document.activeElement).toBe(secondItem);

    focusSpy.mockImplementation((options?: FocusOptions) => {
      menuConnectedWhenTriggerFocused = reopenedMenu.isConnected;
      originalFocus(options);
    });

    const shiftTabEvent = new KeyboardEvent("keydown", {
      key: "Tab",
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    const shiftTabNotCanceled = fireEvent(secondItem, shiftTabEvent);

    expect(shiftTabNotCanceled).toBe(true);
    expect(shiftTabEvent.defaultPrevented).toBe(false);
    expect(focusSpy).toHaveBeenCalledTimes(1);
    expect(focusSpy).toHaveBeenCalledWith({ preventScroll: true });
    expect(menuConnectedWhenTriggerFocused).toBe(true);
    expect(document.activeElement).toBe(trigger);
    expect(screen.queryByRole("menu")).toBeNull();
    // Native browser Shift+Tab from document.activeElement (trigger) retreats to beforeBtn
    const backwardStops = tabbableButtons();
    expect(backwardStops[backwardStops.indexOf(trigger) - 1]).toBe(beforeBtn);
  });

  it("supports Home, End, ArrowDown wrap, ArrowUp from the menu container, and Tab when all items are disabled", () => {
    const view = render(
      <ActionMenu
        label="Actions"
        items={[
          { id: "first", label: "First", onSelect: vi.fn() },
          { id: "mid", label: "Disabled", disabled: true, onSelect: vi.fn() },
          { id: "last", label: "Last", onSelect: vi.fn() },
        ]}
      />,
    );

    const trigger = screen.getByRole("button", { name: "Actions" });
    trigger.focus();
    fireEvent.keyDown(trigger, { key: "ArrowDown" });

    const menu = screen.getByRole("menu", { name: "Actions" });
    const first = screen.getByRole("menuitem", { name: "First" });
    const last = screen.getByRole("menuitem", { name: "Last" });
    expect(document.activeElement).toBe(first);

    fireEvent.keyDown(first, { key: "End" });
    expect(document.activeElement).toBe(last);

    fireEvent.keyDown(last, { key: "ArrowDown" });
    expect(document.activeElement).toBe(first);

    fireEvent.keyDown(last, { key: "Home" });
    expect(document.activeElement).toBe(first);

    // ArrowUp when focus is on the menu container (currentIndex === -1) picks the last enabled item
    menu.focus();
    expect(document.activeElement).toBe(menu);
    fireEvent.keyDown(menu, { key: "ArrowUp" });
    expect(document.activeElement).toBe(last);

    // Tab when all menu items are disabled still closes and restores focus to trigger
    view.rerender(
      <ActionMenu
        label="Actions"
        items={[
          { id: "only", label: "Pending", disabled: true, onSelect: vi.fn() },
        ]}
      />,
    );
    const disabledMenu = screen.getByRole("menu", { name: "Actions" });
    disabledMenu.focus();
    const tabEvent = new KeyboardEvent("keydown", {
      key: "Tab",
      bubbles: true,
      cancelable: true,
    });
    fireEvent(disabledMenu, tabEvent);
    expect(tabEvent.defaultPrevented).toBe(false);
    expect(document.activeElement).toBe(trigger);
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("portals into an enclosing Modal <dialog>, isolates Escape, and integrates cleanly with dialog Tab containment", () => {
    const onClose = vi.fn();

    render(
      <Modal
        title="Review request"
        onClose={onClose}
        footer={<button type="button">Save changes</button>}
      >
        <button type="button">Before actions</button>
        <ActionMenu
          label="More"
          items={[
            { id: "inspect", label: "Inspect", onSelect: vi.fn() },
            { id: "flag", label: "Flag", tone: "danger", onSelect: vi.fn() },
          ]}
        />
      </Modal>,
    );

    const dialog = document.querySelector("dialog");
    expect(dialog).not.toBeNull();
    const beforeBtn = screen.getByRole("button", { name: "Before actions" });
    const trigger = screen.getByRole("button", { name: "More" });
    const saveBtn = screen.getByRole("button", { name: "Save changes" });

    trigger.focus();
    fireEvent.keyDown(trigger, { key: "ArrowDown" });

    const menu = screen.getByRole("menu", { name: "More" });
    const inspectItem = screen.getByRole("menuitem", { name: "Inspect" });
    expect(menu.parentElement).toBe(dialog);
    expect(document.activeElement).toBe(inspectItem);

    // Escape closes only the ActionMenu, restores focus to trigger, and keeps the Modal open
    fireEvent.keyDown(inspectItem, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(trigger);
    expect(onClose).not.toHaveBeenCalled();

    // Reopen in the middle of the dialog: Tab restores focus to trigger without preventing default
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    const reopenedInspect = screen.getByRole("menuitem", { name: "Inspect" });
    const midTab = new KeyboardEvent("keydown", {
      key: "Tab",
      bubbles: true,
      cancelable: true,
    });
    fireEvent(reopenedInspect, midTab);
    expect(midTab.defaultPrevented).toBe(false);
    expect(document.activeElement).toBe(trigger);
    expect(screen.queryByRole("menu")).toBeNull();
    expect(tabbableButtons(dialog!)).toEqual([beforeBtn, trigger, saveBtn]);

    // Shift+Tab in the middle of the dialog also restores focus to trigger without preventing default
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    const shiftTabItem = screen.getByRole("menuitem", { name: "Inspect" });
    const midShiftTab = new KeyboardEvent("keydown", {
      key: "Tab",
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    fireEvent(shiftTabItem, midShiftTab);
    expect(midShiftTab.defaultPrevented).toBe(false);
    expect(document.activeElement).toBe(trigger);
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("wraps Tab inside Modal <dialog> when ActionMenu is the last focusable control in the dialog", () => {
    render(
      <Modal title="Record actions" onClose={vi.fn()} footer={null}>
        <button type="button">First control</button>
        <ActionMenu
          label="More"
          items={[
            { id: "inspect", label: "Inspect", onSelect: vi.fn() },
            { id: "flag", label: "Flag", onSelect: vi.fn() },
          ]}
        />
      </Modal>,
    );

    const firstControl = screen.getByRole("button", { name: "First control" });
    const trigger = screen.getByRole("button", { name: "More" });

    trigger.focus();
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    const inspectItem = screen.getByRole("menuitem", { name: "Inspect" });
    expect(document.activeElement).toBe(inspectItem);

    // Because menuitems have tabIndex=-1 and ActionMenu restores focus to trigger
    // before bubbling, Modal's containFocus sees trigger as the last stop and wraps to First control.
    const wrapTab = new KeyboardEvent("keydown", {
      key: "Tab",
      bubbles: true,
      cancelable: true,
    });
    fireEvent(inspectItem, wrapTab);

    expect(wrapTab.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(firstControl);
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("closes on Escape inside a non-dismissible Modal <dialog> without closing the modal", () => {
    const onClose = vi.fn();

    render(
      <Modal
        title="Mandatory review"
        onClose={onClose}
        dismissible={false}
        footer={null}
      >
        <ActionMenu
          label="More"
          items={[
            { id: "inspect", label: "Inspect", onSelect: vi.fn() },
            { id: "flag", label: "Flag", onSelect: vi.fn() },
          ]}
        />
      </Modal>,
    );

    const dialog = document.querySelector("dialog");
    const trigger = screen.getByRole("button", { name: "More" });

    // Keyboard-opened menu (focus inside menuitem): Escape closes menu directly
    // before NativeDialog's blockClose handler can swallow the key.
    trigger.focus();
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    const inspectItem = screen.getByRole("menuitem", { name: "Inspect" });
    expect(document.activeElement).toBe(inspectItem);

    const menuEscape = new KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
    });
    fireEvent(inspectItem, menuEscape);

    expect(menuEscape.defaultPrevented).toBe(true);
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(trigger);
    expect(onClose).not.toHaveBeenCalled();
    expect(dialog?.hasAttribute("open")).toBe(true);

    // Mouse-opened menu (focus stays on trigger): Escape also closes menu cleanly.
    fireEvent.click(trigger, { detail: 1 });
    expect(screen.getByRole("menu", { name: "More" })).toBeTruthy();
    const triggerEscape = new KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
    });
    fireEvent(trigger, triggerEscape);

    expect(triggerEscape.defaultPrevented).toBe(true);
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(trigger);
    expect(onClose).not.toHaveBeenCalled();
    expect(dialog?.hasAttribute("open")).toBe(true);
  });

  it("restores focus to trigger before invoking onSelect and does not steal focus on outside pointerdown", () => {
    let activeDuringSelect: Element | null = null;
    const onSelect = vi.fn(() => {
      activeDuringSelect = document.activeElement;
    });

    render(
      <div>
        <ActionMenu
          label="Actions"
          items={[{ id: "open", label: "Open dialog", onSelect }]}
        />
        <button type="button">Outside target</button>
      </div>,
    );

    const trigger = screen.getByRole("button", { name: "Actions" });
    const outsideBtn = screen.getByRole("button", { name: "Outside target" });

    trigger.focus();
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    fireEvent.click(screen.getByRole("menuitem", { name: "Open dialog" }));
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(activeDuringSelect).toBe(trigger);
    expect(screen.queryByRole("menu")).toBeNull();

    // Outside pointerdown closes the menu without stealing focus back to trigger
    fireEvent.click(trigger, { detail: 1 });
    expect(screen.getByRole("menu")).toBeTruthy();
    outsideBtn.focus();
    fireEvent.pointerDown(outsideBtn);
    expect(screen.queryByRole("menu")).toBeNull();
    expect(document.activeElement).toBe(outsideBtn);
  });

  it("conceals and blocks body-portaled menu interaction during IdentityCurtain verification and bounds narrow min-width", () => {
    const onSelect = vi.fn();
    const tree = (checking: boolean) => (
      <IdentityCurtainContext.Provider value={checking}>
        <ActionMenu
          label="Actions"
          items={[
            { id: "a", label: "First", onSelect },
            { id: "b", label: "Second", onSelect },
          ]}
        />
      </IdentityCurtainContext.Provider>
    );

    const view = render(tree(false));
    const trigger = screen.getByRole("button", { name: "Actions" });
    trigger.focus();
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    const menu = screen.getByRole("menu", { name: "Actions" });
    expect(menu.className).toContain("min-w-[min(13.5rem,calc(100vw-1.5rem))]");
    expect(menu.hasAttribute("inert")).toBe(false);

    // Identity curtain activates: body-portaled menu becomes inert/hidden and blocks selection & keys.
    view.rerender(tree(true));
    expect(menu.hasAttribute("data-identity-checking")).toBe(true);
    expect(menu.hasAttribute("inert")).toBe(true);
    expect(menu.getAttribute("aria-hidden")).toBe("true");
    expect(menu.style.visibility).toBe("hidden");

    const firstItem = menu.querySelector<HTMLButtonElement>(
      'button[role="menuitem"]',
    )!;
    fireEvent.click(firstItem);
    fireEvent.keyDown(menu, { key: "Escape" });
    fireEvent.pointerDown(document.body);
    expect(onSelect).not.toHaveBeenCalled();
    expect(menu.isConnected).toBe(true);

    // Curtain lifts: menu becomes interactive again.
    view.rerender(tree(false));
    expect(menu.hasAttribute("inert")).toBe(false);
    expect(menu.style.visibility).toBe("");
    fireEvent.click(screen.getByRole("menuitem", { name: "First" }));
    expect(onSelect).toHaveBeenCalledTimes(1);
  });

  it("ignores modified, composing, and defaultPrevented navigation key events while preserving Shift+Tab trigger restoration", () => {
    render(
      <ActionMenu
        label="Actions"
        items={[
          { id: "first", label: "First", onSelect: vi.fn() },
          { id: "second", label: "Second", onSelect: vi.fn() },
        ]}
      />,
    );

    const trigger = screen.getByRole("button", { name: "Actions" });
    trigger.focus();

    // Modified or composing ArrowDown on trigger does not open the menu.
    fireEvent.keyDown(trigger, { key: "ArrowDown", ctrlKey: true });
    fireEvent.keyDown(trigger, { key: "ArrowDown", altKey: true });
    fireEvent.keyDown(trigger, { key: "ArrowDown", metaKey: true });
    fireEvent.keyDown(trigger, { key: "ArrowDown", isComposing: true });
    expect(screen.queryByRole("menu")).toBeNull();

    // Plain ArrowDown opens and focuses First.
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    const first = screen.getByRole("menuitem", { name: "First" });
    expect(document.activeElement).toBe(first);

    // Modified / composing navigation keys inside menu are ignored.
    fireEvent.keyDown(first, { key: "ArrowDown", ctrlKey: true });
    fireEvent.keyDown(first, { key: "ArrowDown", altKey: true });
    fireEvent.keyDown(first, { key: "ArrowDown", metaKey: true });
    fireEvent.keyDown(first, { key: "ArrowDown", isComposing: true });
    fireEvent.keyDown(first, { key: "Escape", metaKey: true });
    expect(document.activeElement).toBe(first);
    expect(screen.getByRole("menu")).toBeTruthy();

    // Shift+Tab still restores trigger focus synchronously and closes menu.
    const shiftTab = new KeyboardEvent("keydown", {
      key: "Tab",
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    fireEvent(first, shiftTab);
    expect(shiftTab.defaultPrevented).toBe(false);
    expect(document.activeElement).toBe(trigger);
    expect(screen.queryByRole("menu")).toBeNull();
  });
});
