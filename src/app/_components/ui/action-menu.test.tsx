// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { ActionMenu } from "./action-menu";

afterEach(cleanup);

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
});
